import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/realtime/sseHub.js", () => {
  const hub = { send: vi.fn(), broadcast: vi.fn(), add: vi.fn(), remove: vi.fn() };
  return { sseHub: hub, default: hub };
});
vi.mock("../../src/services/webhooks.service.js", () => ({ fireWebhookEvent: vi.fn() }));

const { notificationScope, parseTypes } = await import("../../src/routes/notifications.routes.js");
const { notifyTechnicianAssignee, notifyManagers, notifyConditionReporter } = await import("../../src/notifications/notify.js");
const { runOverdueReminders, technicianMessage, managerMessage } = await import("../../src/jobs/overdueReminder.job.js");

function fakePrisma(overrides = {}) {
  const created = [];
  return {
    created,
    notification: {
      create: vi.fn(async ({ data }) => {
        const row = { id: created.length + 1, createdAt: new Date(), ...data };
        created.push(row);
        return row;
      }),
      findFirst: vi.fn(async () => null),
    },
    user: {
      findFirst: vi.fn(async () => ({ id: 50 })),
      findMany: vi.fn(async () => []),
    },
    technician: {
      findFirst: vi.fn(async () => ({ userId: null })),
      findMany: vi.fn(async () => []),
    },
    ...overrides,
  };
}

describe("notificationScope / parseTypes", () => {
  it("cada usuario solo ve las suyas de la planta activa", () => {
    expect(notificationScope(7, 3)).toEqual({ userId: 7, OR: [{ plantId: 3 }, { plantId: null }] });
    expect(notificationScope(7, null)).toEqual({ userId: 7 });
  });
  it("solo acepta tipos válidos", () => {
    expect(parseTypes("low_stock, EXEC_OVERDUE,HACK")).toEqual(["LOW_STOCK", "EXEC_OVERDUE"]);
    expect(parseTypes("")).toBeNull();
  });
});

describe("notifyTechnicianAssignee", () => {
  it("notifica al usuario del técnico en la planta", async () => {
    const prisma = fakePrisma();
    const r = await notifyTechnicianAssignee(prisma, { plantId: 1, technicianId: 4, type: "EXEC_ASSIGNED", title: "Ruta asignada" });
    expect(r.notified).toBe(1);
    expect(prisma.created[0]).toMatchObject({ userId: 50, plantId: 1, type: "EXEC_ASSIGNED" });
  });
  it("no se notifica a sí mismo quien asigna", async () => {
    const prisma = fakePrisma();
    const r = await notifyTechnicianAssignee(prisma, { plantId: 1, technicianId: 4, actorUserId: 50, type: "EXEC_ASSIGNED", title: "x" });
    expect(r.notified).toBe(0);
    expect(prisma.created).toHaveLength(0);
  });
});

describe("notifyManagers", () => {
  it("solo supervisores/admins de la planta y excluye a quien hizo la acción", async () => {
    const prisma = fakePrisma();
    prisma.user.findMany = vi.fn(async () => [{ id: 1 }, { id: 2 }, { id: 3 }]);
    const r = await notifyManagers(prisma, { plantId: 9, excludeUserId: 2, type: "LOW_STOCK", title: "Stock bajo" });
    const where = prisma.user.findMany.mock.calls[0][0].where;
    expect(where.role).toEqual({ in: ["ADMIN", "SUPERVISOR"] });
    expect(where.userPlants).toEqual({ some: { plantId: 9, active: true } });
    expect(r.notified).toBe(2);
    expect(prisma.created.map((n) => n.userId)).toEqual([1, 3]);
  });
});

describe("notifyConditionReporter", () => {
  it("avisa a quien reportó, salvo que sea quien resolvió", async () => {
    const prisma = fakePrisma();
    expect((await notifyConditionReporter(prisma, { plantId: 1, reportedById: 50, type: "CONDITION_RESOLVED", title: "ok" })).notified).toBe(1);
    expect((await notifyConditionReporter(prisma, { plantId: 1, reportedById: 50, actorUserId: 50, type: "CONDITION_RESOLVED", title: "ok" })).notified).toBe(0);
  });
});

describe("overdueReminder", () => {
  const item = (name, code, daysLate) => ({ name, code, daysLate });

  it("mensajes con las más atrasadas", () => {
    expect(technicianMessage({ items: [item("Ruta A", "EQ-1", 4)], today: 2 })).toMatch(/^1 actividad atrasada · 2 para hoy: Ruta A \(EQ-1\) · 4 d\./);
    const many = [item("A", null, 9), item("B", "B-1", 5), item("C", null, 3), item("D", null, 1)];
    expect(managerMessage({ items: many, critical: 2, unassigned: 1 })).toBe(
      "4 actividades atrasadas · 2 en equipo crítico · 1 sin técnico. Más atrasadas: A · 9 d; B (B-1) · 5 d; C · 3 d; y 1 más."
    );
  });

  // Planta en CDMX; ajustes configurables por planta
  const basePrisma = (settings = {}) => {
    const prisma = fakePrisma();
    prisma.plant = { findMany: vi.fn(async () => [{ id: 1, name: "Planta Norte", timezone: "America/Mexico_City" }]) };
    prisma.appSettings = {
      findUnique: vi.fn(async () => ({ plantId: 1, overdueReminderEnabled: true, overdueReminderHour: 7, overdueReminderTechnicians: true, overdueReminderManagers: true, overdueReminderSkipWeekends: false, ...settings })),
      findFirst: vi.fn(async () => null),
    };
    const eq = (code, crit) => ({ name: "Equipo", code, criticality: crit });
    prisma.execution = {
      findMany: vi.fn(async () => [
        { scheduledAt: new Date("2026-11-18T12:00:00Z"), technicianId: 4, manualTitle: null, equipment: null, route: { name: "Ruta 1", equipment: eq("EQ-1", "ALTA") } },
        { scheduledAt: new Date("2026-11-20T12:00:00Z"), technicianId: 4, manualTitle: null, equipment: null, route: { name: "Ruta 2", equipment: eq("EQ-2", "MEDIA") } },
        { scheduledAt: new Date("2026-11-21T12:00:00Z"), technicianId: 4, manualTitle: null, equipment: null, route: { name: "Ruta 3", equipment: eq("EQ-3", "Crítica") } },
        { scheduledAt: new Date("2026-11-22T12:00:00Z"), technicianId: null, manualTitle: "Manual", equipment: eq("EQ-4", "BAJA"), route: null },
      ]),
      groupBy: vi.fn(async () => [{ technicianId: 4, _count: { _all: 1 } }]),
    };
    prisma.technician = { findMany: vi.fn(async () => [{ id: 4, userId: null }]) };
    prisma.user.findMany = vi.fn(async ({ where }) => (where.role === "TECHNICIAN" ? [{ id: 40, technicianId: 4 }] : [{ id: 1, name: "Sup" }]));
    return prisma;
  };
  const nine = new Date("2026-11-23T15:00:00Z"); // lunes 9:00 en CDMX

  it("técnico recibe sus atrasadas y el supervisor el resumen de la planta", async () => {
    const prisma = basePrisma();
    const r = await runOverdueReminders({ prisma, now: nine });
    expect(r[0]).toMatchObject({ plantId: 1, overdue: 4, sent: 2 });
    const [tech, mgr] = prisma.created;
    expect(tech).toMatchObject({ userId: 40, plantId: 1, type: "EXEC_OVERDUE", title: "Tienes 3 actividades atrasadas" });
    expect(tech.message).toMatch(/Ruta 1 \(EQ-1\) · 5 d; Ruta 2 \(EQ-2\) · 3 d; Ruta 3 \(EQ-3\) · 2 d/);
    expect(mgr).toMatchObject({ userId: 1, title: "Atrasadas en Planta Norte: 4" });
    expect(mgr.message).toMatch(/^4 actividades atrasadas · 2 en equipo crítico · 1 sin técnico\./);
    // el día en hora de México empieza a las 06:00 UTC
    expect(prisma.execution.findMany.mock.calls[0][0].where.scheduledAt.lt.toISOString()).toBe("2026-11-23T06:00:00.000Z");
  });

  it("respeta la hora, el apagado, los fines de semana y no repite el mismo día", async () => {
    expect((await runOverdueReminders({ prisma: basePrisma({ overdueReminderHour: 10 }), now: nine }))[0].skipped).toBe("BEFORE_HOUR");
    expect((await runOverdueReminders({ prisma: basePrisma({ overdueReminderEnabled: false }), now: nine }))[0].skipped).toBe("DISABLED");
    const sunday = new Date("2026-11-22T15:00:00Z");
    expect((await runOverdueReminders({ prisma: basePrisma({ overdueReminderSkipWeekends: true }), now: sunday }))[0].skipped).toBe("WEEKEND");
    const prisma = basePrisma();
    prisma.notification.findFirst = vi.fn(async () => ({ id: 99 }));
    expect((await runOverdueReminders({ prisma, now: nine }))[0].sent).toBe(0);
  });

  it("solo a supervisores si así está configurado; 'enviar ahora' ignora hora y repetición", async () => {
    const onlyMgr = basePrisma({ overdueReminderTechnicians: false });
    expect((await runOverdueReminders({ prisma: onlyMgr, now: nine }))[0].sent).toBe(1);
    const forced = basePrisma({ overdueReminderHour: 23 });
    forced.notification.findFirst = vi.fn(async () => ({ id: 99 }));
    expect((await runOverdueReminders({ prisma: forced, now: nine, plantId: 1, force: true }))[0].sent).toBe(2);
  });
});
