import { sendOverdueSummaryEmail } from "../services/email/email.service.js";
import { logger } from "../config/logger.js";
import { getPlantSettings } from "../services/plantSettings.js";
import { safeTimeZone, zonedStartOfDay, zonedYmd } from "../utils/tzRange.js";

// Correo diario de atrasadas a supervisores y administradores.
// Usa los mismos ajustes por planta que el recordatorio de la campana (encendido, hora, fines de semana)
// más el interruptor del correo. "Hoy" se calcula en la zona horaria de la planta
// (antes se usaba la medianoche del servidor: de noche contaba las de hoy como atrasadas).

const DEFAULT_HOUR = Number(process.env.OVERDUE_SUMMARY_HOUR || 8);

function up(v) {
  return String(v || "").trim().toUpperCase();
}

function getLocalParts(date = new Date(), timezone = "America/Mexico_City") {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return {
    dateKey: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour") || 0),
  };
}

async function wasSentToday({ prisma, plantId, dateKey }) {
  const existing = await prisma.scheduledJobRun.findFirst({
    where: {
      jobType: "OVERDUE_SUMMARY",
      plantId: Number(plantId),
      period: dateKey,
      status: "SENT",
    },
    select: { id: true },
  });
  return existing != null;
}

async function markSentToday({ prisma, plantId, dateKey }) {
  await prisma.scheduledJobRun.upsert({
    where: {
      jobType_plantId_period: {
        jobType: "OVERDUE_SUMMARY",
        plantId: Number(plantId),
        period: dateKey,
      },
    },
    create: {
      jobType: "OVERDUE_SUMMARY",
      plantId: Number(plantId),
      period: dateKey,
      status: "SENT",
      startedAt: new Date(),
      finishedAt: new Date(),
    },
    update: {
      status: "SENT",
      finishedAt: new Date(),
    },
  });
}

async function canSendToday({ prisma, plantId, timezone }) {
  const now = new Date();
  const { dateKey, hour: localHour } = getLocalParts(now, timezone);
  const s = await getPlantSettings(prisma, plantId);
  if (!s.overdueReminderEnabled || !s.overdueSummaryEmailEnabled) return { ok: false, dateKey, reason: "DISABLED" };
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }).format(now);
  if (s.overdueReminderSkipWeekends && (weekday === "Sat" || weekday === "Sun")) return { ok: false, dateKey, reason: "WEEKEND" };
  if (localHour < Number(s.overdueReminderHour ?? DEFAULT_HOUR)) return { ok: false, dateKey, reason: "BEFORE_WINDOW" };

  const alreadySent = await wasSentToday({ prisma, plantId, dateKey });
  if (alreadySent) return { ok: false, dateKey, reason: "ALREADY_SENT_TODAY" };

  return { ok: true, dateKey, reason: "OK" };
}

export async function runOverdueSummaryJob({
  prisma,
  baseUrl = "",
  forcePlantId = null,
}) {
  if (!prisma) throw new Error("runOverdueSummaryJob: prisma is required");

  const now = new Date();

  const plants = await prisma.plant.findMany({
    where: {
      active: true,
      ...(forcePlantId ? { id: Number(forcePlantId) } : {}),
    },
    select: {
      id: true,
      name: true,
      timezone: true,
    },
  });

  const results = [];

  for (const plant of plants) {
    try {
      const tz = safeTimeZone(plant.timezone || "America/Mexico_City");
      const plantYmd = zonedYmd(now, tz);
      const plantToday = zonedStartOfDay(plantYmd, tz);
      const plantMonth = plantYmd.slice(0, 7);
      const overdueItems = await prisma.execution.findMany({
        where: {
          plantId: plant.id,
          scheduledAt: { lt: plantToday },
          status: { in: ["PENDING", "OVERDUE"] },
        },
        select: {
          id: true,
          scheduledAt: true,
          status: true,
          technicianId: true,
          route: {
            select: {
              id: true,
              name: true,
              equipment: {
                select: {
                  id: true,
                  name: true,
                  code: true,
                  location: true,
                  criticality: true,
                },
              },
            },
          },
          equipment: {
            select: {
              id: true,
              name: true,
              code: true,
              location: true,
              criticality: true,
            },
          },
        },
        orderBy: { scheduledAt: "asc" },
      });

      const totalOverdue = overdueItems.length;

      if (totalOverdue <= 0) {
        results.push({
          plantId: plant.id,
          plantName: plant.name,
          sent: false,
          reason: "NO_OVERDUE",
          totalOverdue: 0,
          criticalOverdue: 0,
          unassignedOverdue: 0,
          recipients: 0,
        });
        continue;
      }

      const criticalOverdue = overdueItems.filter((item) => {
        const eq = item?.equipment || item?.route?.equipment || null;
        const crit = up(eq?.criticality);
        return ["ALTA", "CRITICA", "CRÍTICA"].includes(crit);
      }).length;

      const unassignedOverdue = overdueItems.filter(
        (item) => item?.technicianId == null
      ).length;

      const topOverdue = overdueItems.slice(0, 10).map((item) => {
        const eq = item?.equipment || item?.route?.equipment || null;

        return {
          executionId: item.id,
          scheduledAt: item.scheduledAt,
          routeName: item?.route?.name || "Actividad",
          equipmentName: eq?.name || "Equipo",
          equipmentCode: eq?.code || "",
          location: eq?.location || "",
          criticality: eq?.criticality || "",
          technicianId: item?.technicianId ?? null,
          status: item?.status || "PENDING",
        };
      });

      const dashboardUrl = baseUrl
        ? `${String(baseUrl).replace(/\/$/, "")}/activities?filter=overdue`
        : `/activities?filter=overdue`;

      const sendResult = await sendOverdueSummaryEmail({
        prisma,
        payload: {
          plantId: plant.id,
          plantName: plant.name,
          totalOverdue,
          criticalOverdue,
          unassignedOverdue,
          generatedAt: new Date(),
          month: plantMonth,
          topOverdue,
          link: dashboardUrl,
        },
      });

      results.push({
        plantId: plant.id,
        plantName: plant.name,
        sent: !!sendResult?.ok,
        reason: sendResult?.ok ? "OK" : sendResult?.reason || "SEND_FAILED",
        totalOverdue,
        criticalOverdue,
        unassignedOverdue,
        recipients: Array.isArray(sendResult?.recipients)
          ? sendResult.recipients.length
          : 0,
      });
    } catch (error) {
      logger.error("[Correo atrasadas] error en planta", { plantId: plant?.id, error: error?.message });

      results.push({
        plantId: plant?.id ?? null,
        plantName: plant?.name ?? "—",
        sent: false,
        reason: "ERROR",
        error: error?.message || "Unknown error",
      });
    }
  }

  return {
    ok: true,
    ranAt: new Date().toISOString(),
    plantsProcessed: plants.length,
    results,
  };
}

export async function runScheduledOverdueSummaryJob({
  prisma,
  baseUrl = process.env.APP_BASE_URL || "http://localhost:5173",
  sendHour = DEFAULT_HOUR,
}) {
  if (!prisma) throw new Error("runScheduledOverdueSummaryJob: prisma is required");

  const plants = await prisma.plant.findMany({
    where: { active: true },
    select: { id: true, name: true, timezone: true },
    orderBy: { id: "asc" },
  });

  const results = [];

  for (const plant of plants) {
    const gate = await canSendToday({
      prisma,
      plantId: plant.id,
      timezone: plant.timezone || "America/Mexico_City",
    });

    if (!gate.ok) {
      results.push({ plantId: plant.id, plantName: plant.name, sent: false, reason: gate.reason });
      continue;
    }

    const result = await runOverdueSummaryJob({ prisma, baseUrl, forcePlantId: plant.id });
    const plantResult = Array.isArray(result?.results) ? result.results[0] : null;

    results.push(plantResult || { plantId: plant.id, plantName: plant.name, sent: false, reason: "UNKNOWN" });

    if (plantResult?.sent) {
      await markSentToday({ prisma, plantId: plant.id, dateKey: gate.dateKey });
    }
  }

  return {
    ok: true,
    ranAt: new Date().toISOString(),
    plantsProcessed: plants.length,
    results,
  };
}

export function startOverdueSummaryScheduler({
  prisma,
  baseUrl = process.env.APP_BASE_URL || "http://localhost:5173",
  sendHour = DEFAULT_HOUR,
}) {
  // Evita que una corrida se encime con la siguiente si tarda más que el intervalo.
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const result = await runScheduledOverdueSummaryJob({
        prisma,
        baseUrl,
        sendHour,
      });
      const sent = (result?.results || []).filter((r) => r.sent);
      if (sent.length) logger.info("[Correo atrasadas] enviado", { plantas: sent.map((r) => ({ plantId: r.plantId, atrasadas: r.totalOverdue, destinatarios: r.recipients })) });
    } catch (e) {
      logger.error("[Correo atrasadas] error", { error: e?.message });
    } finally {
      running = false;
    }
  };

  setTimeout(run, 20_000);
  const interval = setInterval(run, 15 * 60 * 1000);

  logger.info("[Correo atrasadas] programado (hora configurable por planta en Ajustes)");
  return interval;
}
