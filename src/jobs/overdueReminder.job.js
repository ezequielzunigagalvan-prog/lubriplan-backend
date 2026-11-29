// src/jobs/overdueReminder.job.js
// Recordatorio diario de actividades atrasadas, configurable por planta en Ajustes:
//  - Encendido/apagado, hora local de la planta, sin fines de semana.
//  - Destinatarios: cada técnico (sus atrasadas) y/o supervisores y administradores (resumen de la planta).
// Una vez por usuario, planta y día; la propia notificación sirve de control (sin tablas extra).
//
// Cambios respecto a la versión anterior:
//  - Antes era fijo para todas las plantas (7:00 por variable de entorno) y no se podía apagar por planta.
//  - Incluía plantas desactivadas.
//  - El mensaje ahora dice cuáles son (las más atrasadas) y no solo cuántas.
//  - Log solo cuando se envía algo (antes, cada 15 min).

import { logger } from "../config/logger.js";
import { notifyUser } from "../notifications/notify.js";
import { safeTimeZone, zonedStartOfDay, zonedYmd } from "../utils/tzRange.js";
import { getPlantSettings } from "../services/plantSettings.js";

const OPEN = ["PENDING", "OVERDUE"];
const HIGH = new Set(["ALTA", "CRITICA", "CRÍTICA"]);
const up = (v) => String(v || "").trim().toUpperCase();

function localParts(now, tz) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(now);
  return {
    hour: Number(parts.find((p) => p.type === "hour")?.value || 0),
    weekday: parts.find((p) => p.type === "weekday")?.value || "",
  };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const dayDiff = (a, b) => Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 86_400_000);

/** "Ruta X (EQ-1) · 3 d" para las más atrasadas. */
function topLine(items, max = 3) {
  const list = items.slice(0, max).map((i) => `${i.name}${i.code ? ` (${i.code})` : ""} · ${i.daysLate} d`);
  const rest = items.length - list.length;
  return list.join("; ") + (rest > 0 ? `; y ${rest} más` : "");
}

export function technicianMessage({ items, today }) {
  const parts = [plural(items.length, "actividad atrasada", "actividades atrasadas")];
  if (today) parts.push(`${today} para hoy`);
  return `${parts.join(" · ")}: ${topLine(items)}. Complétalas o avisa a tu supervisor si no se pueden hacer.`;
}

export function managerMessage({ items, critical, unassigned }) {
  const parts = [plural(items.length, "actividad atrasada", "actividades atrasadas")];
  if (critical) parts.push(`${critical} en equipo crítico`);
  if (unassigned) parts.push(`${unassigned} sin técnico`);
  return `${parts.join(" · ")}. Más atrasadas: ${topLine(items)}.`;
}

async function alreadyNotified(prisma, { userId, plantId, since }) {
  const found = await prisma.notification.findFirst({
    where: { userId, plantId, type: "EXEC_OVERDUE", createdAt: { gte: since } },
    select: { id: true },
  });
  return Boolean(found);
}

/** Atrasadas de la planta con lo necesario para los mensajes. */
async function loadOverdue(prisma, plant, now) {
  const tz = safeTimeZone(plant.timezone);
  const ymd = zonedYmd(now, tz);
  const dayStart = zonedStartOfDay(ymd, tz);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000 - 1);
  const [rows, todayByTech] = await Promise.all([
    prisma.execution.findMany({
      where: { plantId: plant.id, status: { in: OPEN }, scheduledAt: { lt: dayStart } },
      select: {
        scheduledAt: true,
        technicianId: true,
        manualTitle: true,
        equipment: { select: { name: true, code: true, criticality: true } },
        route: { select: { name: true, equipment: { select: { name: true, code: true, criticality: true } } } },
      },
      orderBy: { scheduledAt: "asc" },
      take: 1000,
    }),
    prisma.execution.groupBy({
      by: ["technicianId"],
      where: { plantId: plant.id, status: { in: OPEN }, scheduledAt: { gte: dayStart, lte: dayEnd } },
      _count: { _all: true },
    }),
  ]);
  const items = rows.map((r) => {
    const eq = r.route?.equipment || r.equipment || null;
    return {
      name: r.route?.name || r.manualTitle || "Actividad",
      code: eq?.code || null,
      critical: HIGH.has(up(eq?.criticality)),
      technicianId: r.technicianId,
      daysLate: dayDiff(zonedYmd(r.scheduledAt, tz), ymd),
    };
  });
  // las más atrasadas primero; a igual atraso, las de equipo crítico
  items.sort((a, b) => b.daysLate - a.daysLate || Number(b.critical) - Number(a.critical));
  return {
    tz,
    ymd,
    dayStart,
    items,
    todayCounts: new Map(todayByTech.filter((r) => r.technicianId != null).map((r) => [r.technicianId, r._count._all])),
  };
}

/** Cuentas de técnico que deben recibir el aviso de cada perfil con atrasadas. */
async function technicianRecipients(prisma, techIds) {
  if (!techIds.length) return [];
  const profiles = await prisma.technician.findMany({ where: { id: { in: techIds } }, select: { id: true, userId: true } });
  const ownerIds = profiles.map((x) => x.userId).filter(Boolean);
  const users = await prisma.user.findMany({
    where: { active: true, role: "TECHNICIAN", OR: [{ technicianId: { in: techIds } }, ...(ownerIds.length ? [{ id: { in: ownerIds } }] : [])] },
    select: { id: true, technicianId: true },
  });
  return users
    .map((u) => ({ userId: u.id, techId: profiles.find((x) => x.userId === u.id)?.id ?? (techIds.includes(u.technicianId) ? u.technicianId : null) }))
    .filter((x) => x.techId);
}

async function managerRecipients(prisma, plantId) {
  return prisma.user.findMany({
    where: { active: true, role: { in: ["ADMIN", "SUPERVISOR"] }, userPlants: { some: { plantId, active: true } } },
    select: { id: true, name: true },
  });
}

/** Qué se enviaría hoy en una planta (para la vista previa de Ajustes). */
export async function previewOverdueReminder(prisma, plantId, now = new Date()) {
  const plant = await prisma.plant.findUnique({ where: { id: Number(plantId) }, select: { id: true, name: true, timezone: true } });
  if (!plant) return null;
  const settings = await getPlantSettings(prisma, plant.id);
  const data = await loadOverdue(prisma, plant, now);
  const byTech = new Map();
  for (const i of data.items) if (i.technicianId != null) byTech.set(i.technicianId, (byTech.get(i.technicianId) || 0) + 1);
  const techs = await technicianRecipients(prisma, [...byTech.keys()]);
  const managers = data.items.length ? await managerRecipients(prisma, plant.id) : [];
  return {
    enabled: settings.overdueReminderEnabled,
    hour: settings.overdueReminderHour,
    today: data.ymd,
    overdue: data.items.length,
    critical: data.items.filter((i) => i.critical).length,
    unassigned: data.items.filter((i) => i.technicianId == null).length,
    top: data.items.slice(0, 5),
    recipients: {
      technicians: settings.overdueReminderTechnicians ? techs.length : 0,
      managers: settings.overdueReminderManagers ? managers.length : 0,
      email: settings.overdueSummaryEmailEnabled && data.items.length > 0,
    },
    managerMessage: data.items.length ? managerMessage({ items: data.items, critical: data.items.filter((i) => i.critical).length, unassigned: data.items.filter((i) => i.technicianId == null).length }) : null,
  };
}

/**
 * Envía los recordatorios.
 * force = true (botón "Enviar ahora" de Ajustes): ignora la hora y el fin de semana, y vuelve a enviar
 * aunque ya se haya enviado hoy. Solo para la planta indicada.
 */
export async function runOverdueReminders({ prisma, now = new Date(), plantId = null, force = false } = {}) {
  const plants = await prisma.plant.findMany({
    where: { active: true, ...(plantId ? { id: Number(plantId) } : {}) },
    select: { id: true, name: true, timezone: true },
  });
  const results = [];

  for (const plant of plants) {
    try {
      const s = await getPlantSettings(prisma, plant.id);
      const tz = safeTimeZone(plant.timezone);
      const { hour, weekday } = localParts(now, tz);
      if (!force) {
        if (!s.overdueReminderEnabled) { results.push({ plantId: plant.id, skipped: "DISABLED" }); continue; }
        if (s.overdueReminderSkipWeekends && (weekday === "Sat" || weekday === "Sun")) { results.push({ plantId: plant.id, skipped: "WEEKEND" }); continue; }
        if (hour < Number(s.overdueReminderHour ?? 7)) { results.push({ plantId: plant.id, skipped: "BEFORE_HOUR" }); continue; }
      }

      const data = await loadOverdue(prisma, plant, now);
      if (!data.items.length) { results.push({ plantId: plant.id, overdue: 0, sent: 0 }); continue; }
      let sent = 0;

      if (s.overdueReminderTechnicians) {
        const byTech = new Map();
        for (const i of data.items) {
          if (i.technicianId == null) continue;
          if (!byTech.has(i.technicianId)) byTech.set(i.technicianId, []);
          byTech.get(i.technicianId).push(i);
        }
        for (const r of await technicianRecipients(prisma, [...byTech.keys()])) {
          if (!force && (await alreadyNotified(prisma, { userId: r.userId, plantId: plant.id, since: data.dayStart }))) continue;
          const items = byTech.get(r.techId) || [];
          await notifyUser(prisma, r.userId, {
            plantId: plant.id,
            type: "EXEC_OVERDUE",
            title: items.length === 1 ? "Tienes 1 actividad atrasada" : `Tienes ${items.length} actividades atrasadas`,
            message: technicianMessage({ items, today: data.todayCounts.get(r.techId) || 0 }),
            link: "/activities?filter=overdue",
          });
          sent++;
        }
      }

      if (s.overdueReminderManagers) {
        const critical = data.items.filter((i) => i.critical).length;
        const unassigned = data.items.filter((i) => i.technicianId == null).length;
        for (const m of await managerRecipients(prisma, plant.id)) {
          if (!force && (await alreadyNotified(prisma, { userId: m.id, plantId: plant.id, since: data.dayStart }))) continue;
          await notifyUser(prisma, m.id, {
            plantId: plant.id,
            type: "EXEC_OVERDUE",
            title: `Atrasadas en ${plant.name}: ${data.items.length}`,
            message: managerMessage({ items: data.items, critical, unassigned }),
            link: "/activities?filter=overdue",
          });
          sent++;
        }
      }

      results.push({ plantId: plant.id, overdue: data.items.length, sent });
    } catch (e) {
      logger.error("[Recordatorio atrasadas] error en planta", { plantId: plant.id, error: e?.message });
      results.push({ plantId: plant.id, error: e?.message });
    }
  }

  return results;
}

export function startOverdueReminderScheduler({ prisma }) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const results = await runOverdueReminders({ prisma });
      const sent = results.filter((r) => r.sent);
      if (sent.length) logger.info("[Recordatorio atrasadas] enviados", { plantas: sent.map((r) => ({ plantId: r.plantId, atrasadas: r.overdue, avisos: r.sent })) });
    } catch (e) {
      logger.error("[Recordatorio atrasadas] error", { error: e?.message });
    } finally {
      running = false;
    }
  };
  setTimeout(run, 45_000);
  const interval = setInterval(run, 15 * 60 * 1000);
  logger.info("[Recordatorio atrasadas] programado (hora configurable por planta en Ajustes)");
  return interval;
}
