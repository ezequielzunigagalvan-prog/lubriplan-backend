// src/services/equipmentHistory.js
// Expediente del equipo: actividades, consumos, fallas, análisis de aceite, órdenes preventivas,
// pendientes y cambios del equipo en una sola historia.
//
// Reglas (las mismas en toda la pantalla de Historial):
//  - Ruta con varios equipos: la actividad cuenta para los equipos marcados como atendidos y su
//    consumo se reparte en partes iguales entre ellos.
//  - Consumo = salidas de inventario (lo realmente descontado) en L (aceite) o kg (grasa).
//  - Falla = reporte de condición no descartado, o actividad con condición mala o crítica.
//  - Fechas en la zona horaria de la planta. El reporte de condición solo tiene día (sin hora).

import { Prisma } from "@prisma/client";
import { lubricantKind, toDisplayQty } from "../routes/analysis.routes.js";
import { zonedYmd } from "../utils/tzRange.js";

const DAY = 86400000;
const up = (v) => String(v || "").trim().toUpperCase();
const r1 = (n) => Math.round(Number(n || 0) * 10) / 10;
const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const r3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;
const ms = (v) => (v ? new Date(v).getTime() : 0);

const BAD_CONDITIONS = ["MALO", "CRITICO"];
export const TIMELINE_TYPES = new Set(["all", "activity", "consumption", "failure", "oil", "olp", "action", "change"]);

/** where de Execution: actividades en las que se atendió al equipo. */
export function executionOfEquipment(equipmentId) {
  return {
    OR: [
      { equipmentChecklist: { array_contains: [{ equipmentId, done: true }] } },
      {
        AND: [
          { equipmentChecklist: { equals: Prisma.AnyNull } },
          { OR: [{ route: { is: { equipmentId } } }, { routeId: null, equipmentId }] },
        ],
      },
    ],
  };
}

/** Ids de los equipos atendidos en una actividad. */
export function attendedEquipmentIds(ex) {
  if (!ex) return [];
  if (Array.isArray(ex.equipmentChecklist) && ex.equipmentChecklist.length) {
    return [...new Set(ex.equipmentChecklist.filter((x) => x?.done === true).map((x) => Number(x.equipmentId)).filter(Number.isInteger))];
  }
  const id = ex.route?.equipmentId ?? ex.equipmentId ?? null;
  return id ? [id] : [];
}

/** Día (YYYY-MM-DD) de un campo de solo fecha. */
const dateOnly = (v) => (v ? new Date(v).toISOString().slice(0, 10) : null);

/** Filtro para campos de solo fecha a partir de un rango de instantes. */
export function dateOnlyFilter(range, tz) {
  if (!range?.from && !range?.to) return undefined;
  return {
    ...(range.from ? { gte: new Date(`${zonedYmd(range.from, tz)}T00:00:00Z`) } : {}),
    ...(range.to ? { lte: new Date(`${zonedYmd(range.to, tz)}T00:00:00Z`) } : {}),
  };
}

const instantFilter = (range) =>
  range?.from || range?.to ? { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } : undefined;

const withRange = (key, filter) => (filter ? { [key]: filter } : {});

/** Consumo de un movimiento de salida repartido entre los equipos atendidos. */
export function movementShares(m) {
  const lub = m?.lubricant;
  if (!lub) return null;
  const kind = lubricantKind(lub);
  const { qty, unit } = toDisplayQty(m.quantity, lub.unit, kind);
  const cost = lub.unitCost != null ? Number(m.quantity) * Number(lub.unitCost) : null;
  const ids = m.execution ? attendedEquipmentIds(m.execution) : [];
  const n = Math.max(1, ids.length);
  return {
    kind,
    unit,
    qty,
    cost,
    shares: (ids.length ? ids : [null]).map((equipmentId) => ({ equipmentId, qty: qty / n, cost: cost == null ? null : cost / n })),
  };
}

/** Meses (YYYY-MM) a graficar: del periodo o de los datos; como máximo los últimos 24. */
export function monthSpan(range, tz, dataYmds, now = new Date()) {
  const today = zonedYmd(now, tz);
  const ymds = dataYmds.filter(Boolean).sort();
  let first = range?.from ? zonedYmd(range.from, tz) : ymds[0] || today;
  let last = range?.to ? zonedYmd(range.to, tz) : today;
  if (last > today) last = [today, ymds.at(-1) || ""].sort().at(-1);
  if (first > last) first = last;
  const idx = (s) => Number(s.slice(0, 4)) * 12 + Number(s.slice(5, 7)) - 1;
  const b = idx(last);
  const a = Math.max(idx(first), b - 23);
  return Array.from({ length: b - a + 1 }, (_, i) => `${Math.floor((a + i) / 12)}-${String(((a + i) % 12) + 1).padStart(2, "0")}`);
}

/** Totales de consumo. `only` limita a un equipo. */
export function summarizeConsumption(movements, { tz, only = null, costs = true } = {}) {
  const t = { oilL: 0, greaseKg: 0, cost: 0, moves: 0, withoutActivity: 0 };
  const other = new Map();
  const lubs = new Map();
  const eqs = new Map();
  const months = new Map();
  const missing = new Set();
  for (const m of movements) {
    const s = movementShares(m);
    if (!s) continue;
    const shares = only ? s.shares.filter((x) => x.equipmentId === only) : s.shares;
    if (!shares.length) continue;
    t.moves += 1;
    if (s.shares[0].equipmentId == null) t.withoutActivity += 1;
    if (s.cost == null) missing.add(m.lubricant.name);
    const month = zonedYmd(m.createdAt, tz).slice(0, 7);
    if (!months.has(month)) months.set(month, { oilL: 0, greaseKg: 0, cost: 0 });
    const mm = months.get(month);

    const lid = m.lubricant.id;
    if (!lubs.has(lid)) {
      lubs.set(lid, { lubricantId: lid, name: m.lubricant.name, code: m.lubricant.code || null, kind: s.kind, unit: s.unit, qty: 0, cost: s.cost == null ? null : 0, moves: 0, lastAt: null });
    }
    const l = lubs.get(lid);
    l.moves += 1;
    if (ms(m.createdAt) > ms(l.lastAt)) l.lastAt = m.createdAt;

    // Solo se suma si quedó en L o kg; una unidad que no se pudo convertir no se mezcla.
    const key = s.unit === "L" ? "oilL" : s.unit === "kg" ? "greaseKg" : null;
    for (const x of shares) {
      if (key) {
        t[key] += x.qty;
        mm[key] += x.qty;
      } else {
        other.set(s.unit, (other.get(s.unit) || 0) + x.qty);
      }
      t.cost += x.cost || 0;
      mm.cost += x.cost || 0;
      l.qty += x.qty;
      if (x.cost != null) l.cost += x.cost;

      const ek = x.equipmentId ?? 0;
      if (!eqs.has(ek)) eqs.set(ek, { equipmentId: x.equipmentId, oilL: 0, greaseKg: 0, cost: 0, moves: 0, lastAt: null });
      const e = eqs.get(ek);
      if (key) e[key] += x.qty;
      e.cost += x.cost || 0;
      e.moves += 1;
      if (ms(m.createdAt) > ms(e.lastAt)) e.lastAt = m.createdAt;
    }
  }
  const money = (v) => (costs ? (v == null ? null : r2(v)) : undefined);
  return {
    totals: {
      oilL: r3(t.oilL),
      greaseKg: r3(t.greaseKg),
      cost: money(t.cost),
      moves: t.moves,
      withoutActivity: t.withoutActivity,
      other: [...other].map(([unit, qty]) => ({ unit, qty: r3(qty) })),
    },
    byLubricant: [...lubs.values()]
      .map((l) => ({ ...l, qty: r3(l.qty), cost: money(l.cost) }))
      .sort((a, b) => (b.cost || 0) - (a.cost || 0) || b.moves - a.moves),
    byEquipment: [...eqs.values()]
      .map((e) => ({ ...e, oilL: r3(e.oilL), greaseKg: r3(e.greaseKg), cost: money(e.cost) }))
      .sort((a, b) => (b.cost || 0) - (a.cost || 0) || b.oilL + b.greaseKg - (a.oilL + a.greaseKg)),
    byMonth: Object.fromEntries([...months].map(([k, v]) => [k, { oilL: r3(v.oilL), greaseKg: r3(v.greaseKg), cost: money(v.cost) }])),
    missingCost: costs ? [...missing] : [],
  };
}

/** Días calendario entre la detección y la solución de un reporte. */
export function resolutionDays(report, tz) {
  if (up(report?.status) !== "RESOLVED") return null;
  const end = report.resolvedAt || report.correctiveExecution?.executedAt;
  const a = dateOnly(report.detectedAt);
  const b = end ? zonedYmd(end, tz) : null;
  if (!a || !b) return null;
  return Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / DAY));
}

const byRecent = (a, b) =>
  a.ymd < b.ymd ? 1 : a.ymd > b.ymd ? -1 : ms(b.at) - ms(a.at) || String(b.key).localeCompare(String(a.key));

/** Reportes de condición y actividades con mala condición, en el mismo formato. */
export function toFailures({ reports = [], executions = [], tz }) {
  const out = [];
  for (const r of reports) {
    const ymd = dateOnly(r.detectedAt);
    const status = up(r.status);
    out.push({
      key: `R${r.id}`,
      source: "REPORT",
      id: r.id,
      at: `${ymd}T12:00:00.000Z`,
      dateOnly: true,
      ymd,
      equipmentIds: [r.equipmentId],
      shared: false,
      equipment: r.equipment || null,
      condition: up(r.condition),
      category: r.category || "OTRO",
      status,
      dismissed: status === "DISMISSED",
      title: null,
      text: r.description || "",
      by: r.reportedBy?.name || null,
      evidenceImage: r.evidenceImage || null,
      resolvedAt: status === "RESOLVED" ? r.resolvedAt || r.correctiveExecution?.executedAt || null : null,
      resolutionDays: resolutionDays(r, tz),
      correctiveExecutionId: r.correctiveExecutionId || null,
      correctiveStatus: r.correctiveExecution?.status || null,
      correctiveNotes: r.correctiveNotes || null,
    });
  }
  for (const x of executions) {
    const ids = attendedEquipmentIds(x);
    out.push({
      key: `A${x.id}`,
      source: "ACTIVITY",
      id: x.id,
      at: x.executedAt,
      dateOnly: false,
      ymd: zonedYmd(x.executedAt, tz),
      equipmentIds: ids,
      shared: ids.length > 1,
      equipment: x.equipment || null,
      condition: up(x.condition),
      category: null,
      status: null,
      dismissed: false,
      title: x.route?.name || x.manualTitle || "Actividad",
      text: x.observations || "",
      by: x.technician?.name || null,
      evidenceImage: x.evidenceImage || null,
      resolvedAt: null,
      resolutionDays: null,
      correctiveExecutionId: null,
    });
  }
  return out.sort(byRecent);
}

const isOpen = (f) => f.status === "OPEN" || f.status === "IN_PROGRESS";

export function summarizeFailures(list, { tz, now = new Date() } = {}) {
  const valid = list.filter((f) => !f.dismissed);
  const reports = valid.filter((f) => f.source === "REPORT");
  const today = zonedYmd(now, tz);
  const avg = (a) => (a.length ? r1(a.reduce((x, y) => x + y, 0) / a.length) : null);

  const cats = new Map();
  for (const f of reports) cats.set(f.category, (cats.get(f.category) || 0) + 1);

  const months = {};
  for (const f of valid) {
    const k = f.ymd.slice(0, 7);
    months[k] = months[k] || { reports: 0, activities: 0 };
    months[k][f.source === "REPORT" ? "reports" : "activities"] += 1;
  }

  const eqs = new Map();
  for (const f of valid) {
    for (const id of f.equipmentIds) {
      if (!eqs.has(id)) eqs.set(id, { equipmentId: id, total: 0, critical: 0, open: 0, lastYmd: null });
      const e = eqs.get(id);
      e.total += 1;
      if (f.condition === "CRITICO") e.critical += 1;
      if (isOpen(f)) e.open += 1;
      if (!e.lastYmd || f.ymd > e.lastYmd) e.lastYmd = f.ymd;
    }
  }

  // Días promedio entre días distintos con falla.
  const ds = [...new Set(valid.map((f) => f.ymd))].sort();
  return {
    totals: {
      total: valid.length,
      critical: valid.filter((f) => f.condition === "CRITICO").length,
      bad: valid.filter((f) => f.condition === "MALO").length,
      reports: reports.length,
      activities: valid.length - reports.length,
      open: reports.filter(isOpen).length,
      resolved: reports.filter((f) => f.status === "RESOLVED").length,
      dismissed: list.length - valid.length,
      avgResolutionDays: avg(reports.map((f) => f.resolutionDays).filter((d) => d != null)),
      avgOpenDays: avg(reports.filter(isOpen).map((f) => Math.max(0, Math.round((Date.parse(today) - Date.parse(f.ymd)) / DAY)))),
      avgDaysBetween: ds.length > 1 ? r1((Date.parse(ds.at(-1)) - Date.parse(ds[0])) / DAY / (ds.length - 1)) : null,
      lastYmd: ds.at(-1) || null,
    },
    byCategory: [...cats].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category)),
    byMonth: months,
    byEquipment: [...eqs.values()].sort((a, b) => b.total - a.total || b.critical - a.critical),
  };
}

/* ─────────── Consultas ─────────── */

export function consumptionWhere({ plantId, range, techScope, equipmentId, lubricantId, technicianId }) {
  const ex = [];
  if (techScope != null) ex.push({ technicianId: techScope });
  else if (technicianId) ex.push({ technicianId });
  if (equipmentId) ex.push(executionOfEquipment(equipmentId));
  return {
    type: "OUT",
    OR: [{ lubricant: { plantId } }, { execution: { is: { plantId } } }],
    ...withRange("createdAt", instantFilter(range)),
    ...(lubricantId ? { lubricantId } : {}),
    ...(ex.length ? { execution: { is: { AND: [{ plantId }, ...ex] } } } : {}),
  };
}

export function reportsWhere({ plantId, range, tz, techScope, userId, equipmentId }) {
  return {
    plantId,
    ...withRange("detectedAt", dateOnlyFilter(range, tz)),
    ...(techScope != null ? { reportedById: userId } : {}),
    ...(equipmentId ? { equipmentId } : {}),
  };
}

const ownExecutions = (techScope) => (techScope != null ? [{ technicianId: techScope }] : []);

function badExecutionsWhere({ plantId, range, techScope, equipmentId }) {
  return {
    AND: [
      { plantId },
      { status: "COMPLETED" },
      { condition: { in: BAD_CONDITIONS } },
      { executedAt: instantFilter(range) || { not: null } },
      ...ownExecutions(techScope),
      ...(equipmentId ? [executionOfEquipment(equipmentId)] : []),
    ],
  };
}

const EQ_MIN = { id: true, name: true, code: true, area: { select: { id: true, name: true } } };

const FAILURE_REPORT_INCLUDE = {
  equipment: { select: EQ_MIN },
  reportedBy: { select: { id: true, name: true } },
  correctiveExecution: { select: { id: true, status: true, executedAt: true } },
};

const FAILURE_EXECUTION_SELECT = {
  id: true,
  executedAt: true,
  condition: true,
  observations: true,
  evidenceImage: true,
  manualTitle: true,
  equipmentId: true,
  equipmentChecklist: true,
  equipment: { select: EQ_MIN },
  technician: { select: { id: true, name: true } },
  route: { select: { id: true, name: true, equipmentId: true, equipment: { select: EQ_MIN } } },
};

export async function loadFailures(prisma, args) {
  const [reports, raw] = await Promise.all([
    prisma.conditionReport.findMany({ where: reportsWhere(args), include: FAILURE_REPORT_INCLUDE }),
    prisma.execution.findMany({ where: badExecutionsWhere(args), select: FAILURE_EXECUTION_SELECT }),
  ]);
  const executions = raw.map((x) => ({ ...x, equipment: displayEquipment(x) }));
  return toFailures({ reports, executions, tz: args.tz });
}

/** Equipo a mostrar: el de la ruta, salvo que la lista de atendidos diga que fue otro. */
export function displayEquipment(ex) {
  const routeEq = ex?.route?.equipment || null;
  if (routeEq && ex.equipment && Array.isArray(ex.equipmentChecklist)) {
    const ids = attendedEquipmentIds(ex);
    if (!ids.includes(routeEq.id) && ids.includes(ex.equipment.id)) return ex.equipment;
  }
  return routeEq || ex?.equipment || null;
}

export function loadConsumption(prisma, args) {
  return prisma.lubricantMovement.findMany({
    where: consumptionWhere(args),
    select: {
      id: true,
      quantity: true,
      createdAt: true,
      reason: true,
      note: true,
      lubricant: { select: { id: true, name: true, code: true, unit: true, type: true, unitCost: true } },
      execution: {
        select: {
          id: true,
          manualTitle: true,
          equipmentId: true,
          equipmentChecklist: true,
          technician: { select: { id: true, name: true } },
          route: { select: { id: true, name: true, equipmentId: true } },
        },
      },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
}

const EQ_SELECT = { id: true, name: true, code: true, location: true, criticality: true, status: true, area: { select: { id: true, name: true } } };

/** Resumen por equipo en el periodo. */
export async function equipmentSummaries(prisma, args) {
  const { plantId, range, tz, techScope, costs } = args;
  const [equipment, execs, movements, failures] = await Promise.all([
    prisma.equipment.findMany({ where: { plantId }, select: EQ_SELECT, orderBy: { name: "asc" } }),
    prisma.execution.findMany({
      where: { plantId, AND: [{ status: "COMPLETED" }, { executedAt: instantFilter(range) || { not: null } }, ...ownExecutions(techScope)] },
      select: { id: true, executedAt: true, scheduledAt: true, equipmentId: true, equipmentChecklist: true, route: { select: { equipmentId: true } } },
    }),
    loadConsumption(prisma, args),
    loadFailures(prisma, args),
  ]);

  const rows = new Map(
    equipment.map((e) => [e.id, { ...e, activities: 0, onTime: 0, lastAt: null, failures: 0, critical: 0, open: 0, oilL: 0, greaseKg: 0, cost: costs ? 0 : undefined }])
  );
  for (const x of execs) {
    const onTime = x.scheduledAt && zonedYmd(x.executedAt, tz) <= zonedYmd(x.scheduledAt, tz);
    for (const id of attendedEquipmentIds(x)) {
      const r = rows.get(id);
      if (!r) continue;
      r.activities += 1;
      if (onTime) r.onTime += 1;
      if (ms(x.executedAt) > ms(r.lastAt)) r.lastAt = x.executedAt;
    }
  }
  for (const c of summarizeConsumption(movements, { tz, costs }).byEquipment) {
    const r = rows.get(c.equipmentId);
    if (r) Object.assign(r, { oilL: c.oilL, greaseKg: c.greaseKg, cost: c.cost });
  }
  for (const f of summarizeFailures(failures, { tz }).byEquipment) {
    const r = rows.get(f.equipmentId);
    if (r) Object.assign(r, { failures: f.total, critical: f.critical, open: f.open });
  }
  return [...rows.values()];
}

// Los pendientes del plan de acción: el administrador ve todos los de la planta; el supervisor, los suyos.
const actionScope = ({ role, userId }) => (up(role) === "ADMIN" ? {} : { OR: [{ ownerUserId: userId }, { createdById: userId }] });

/** Indicadores y gráficas del expediente de un equipo. */
export async function equipmentExpediente(prisma, args) {
  const { plantId, range, tz, techScope, equipmentId, costs, now = new Date() } = args;
  const isTech = techScope != null;
  const inst = instantFilter(range);
  const todayStart = new Date(`${zonedYmd(now, tz)}T00:00:00Z`);
  const [execs, movements, failures, pending, oil, oilLast, olp, actionsOpen, actionsClosed, openReports] = await Promise.all([
    prisma.execution.findMany({
      where: { AND: [{ plantId }, { status: "COMPLETED" }, { executedAt: inst || { not: null } }, ...ownExecutions(techScope), executionOfEquipment(equipmentId)] },
      select: { id: true, executedAt: true, scheduledAt: true, condition: true },
    }),
    loadConsumption(prisma, args),
    loadFailures(prisma, args),
    prisma.execution.findMany({
      where: {
        AND: [
          { plantId },
          { status: { in: ["PENDING", "OVERDUE"] } },
          ...ownExecutions(techScope),
          { OR: [{ route: { is: { equipmentId } } }, { route: { is: { equipments: { some: { equipmentId } } } } }, { routeId: null, equipmentId }] },
        ],
      },
      select: { id: true, scheduledAt: true },
    }),
    prisma.oilSample.count({ where: { plantId, equipmentId, ...withRange("sampledAt", inst) } }),
    prisma.oilSample.findFirst({ where: { plantId, equipmentId }, orderBy: { sampledAt: "desc" }, select: { id: true, sampledAt: true, status: true } }),
    prisma.preventiveOrder.count({
      where: { plantId, equipmentId, status: "COMPLETED", ...withRange("completedAt", inst), ...(isTech ? { assignedTo: techScope } : {}) },
    }),
    isTech ? 0 : prisma.actionItem.count({ where: { plantId, equipmentId, status: { notIn: ["DONE", "CANCELLED"] }, ...actionScope(args) } }),
    isTech ? 0 : prisma.actionItem.count({ where: { plantId, equipmentId, status: "DONE", ...withRange("closedAt", inst), ...actionScope(args) } }),
    prisma.conditionReport.count({ where: { ...reportsWhere({ ...args, range: {} }), status: { in: ["OPEN", "IN_PROGRESS"] } } }),
  ]);

  const activities = { total: execs.length, onTime: 0, late: 0, BUENO: 0, REGULAR: 0, MALO: 0, CRITICO: 0, SIN_DATO: 0, lastAt: null };
  const actMonths = {};
  for (const x of execs) {
    const ymd = zonedYmd(x.executedAt, tz);
    if (x.scheduledAt) activities[ymd <= zonedYmd(x.scheduledAt, tz) ? "onTime" : "late"] += 1;
    const c = up(x.condition);
    activities[["BUENO", "REGULAR", "MALO", "CRITICO"].includes(c) ? c : "SIN_DATO"] += 1;
    if (ms(x.executedAt) > ms(activities.lastAt)) activities.lastAt = x.executedAt;
    actMonths[ymd.slice(0, 7)] = (actMonths[ymd.slice(0, 7)] || 0) + 1;
  }
  const measured = activities.onTime + activities.late;
  activities.onTimeRate = measured ? r1((activities.onTime / measured) * 100) : null;

  const consumption = summarizeConsumption(movements, { tz, only: equipmentId, costs });
  const fail = summarizeFailures(failures, { tz, now });
  const ymds = [...execs.map((x) => zonedYmd(x.executedAt, tz)), ...movements.map((m) => zonedYmd(m.createdAt, tz)), ...failures.map((f) => f.ymd)];
  const months = monthSpan(range, tz, ymds, now).map((m) => ({
    month: m,
    activities: actMonths[m] || 0,
    oilL: consumption.byMonth[m]?.oilL || 0,
    greaseKg: consumption.byMonth[m]?.greaseKg || 0,
    cost: costs ? consumption.byMonth[m]?.cost || 0 : undefined,
    failures: (fail.byMonth[m]?.reports || 0) + (fail.byMonth[m]?.activities || 0),
  }));
  const future = pending.filter((p) => new Date(p.scheduledAt) >= todayStart).sort((a, b) => ms(a.scheduledAt) - ms(b.scheduledAt));
  return {
    activities,
    consumption: { totals: consumption.totals, byLubricant: consumption.byLubricant, missingCost: consumption.missingCost },
    failures: { ...fail.totals, openNow: openReports, byCategory: fail.byCategory },
    pending: { total: pending.length, overdue: pending.length - future.length, nextAt: future[0]?.scheduledAt || null },
    oil: { count: oil, last: oilLast },
    olp: { completed: olp },
    actions: { open: actionsOpen, closed: actionsClosed },
    months,
  };
}

/** Línea de tiempo del equipo: todos los eventos del periodo, del más reciente al más antiguo. */
export async function equipmentTimeline(prisma, args) {
  const { plantId, range, tz, techScope, equipmentId, type = "all", costs, executionInclude, serialize } = args;
  const isTech = techScope != null;
  const inst = instantFilter(range);
  const want = (k) => type === "all" || type === k;
  const inRange = (d) => d && (!range.from || new Date(d) >= range.from) && (!range.to || new Date(d) <= range.to);

  const [execs, reports, moves, oil, olp, actions, changes] = await Promise.all([
    want("activity") || type === "failure"
      ? prisma.execution.findMany({
          where:
            type === "failure"
              ? badExecutionsWhere(args)
              : { AND: [{ plantId }, { status: "COMPLETED" }, { executedAt: inst || { not: null } }, ...ownExecutions(techScope), executionOfEquipment(equipmentId)] },
          include: executionInclude,
        })
      : [],
    want("failure") ? prisma.conditionReport.findMany({ where: reportsWhere(args), include: FAILURE_REPORT_INCLUDE }) : [],
    // En "todo" el consumo ya viene dentro de cada actividad; aquí sería un renglón repetido.
    type === "consumption" ? loadConsumption(prisma, args) : [],
    want("oil")
      ? prisma.oilSample.findMany({ where: { plantId, equipmentId, ...withRange("sampledAt", inst) }, include: { lubricant: { select: { id: true, name: true } } } })
      : [],
    want("olp")
      ? prisma.preventiveOrder.findMany({
          where: { plantId, equipmentId, status: "COMPLETED", completedAt: inst || { not: null }, ...(isTech ? { assignedTo: techScope } : {}) },
          select: { id: true, title: true, completedAt: true, scheduledDate: true, assignedToUser: { select: { name: true } }, _count: { select: { items: true } } },
        })
      : [],
    want("action") && !isTech
      ? prisma.actionItem.findMany({
          where: { AND: [{ plantId, equipmentId }, actionScope(args), ...(inst ? [{ OR: [{ createdAt: inst }, { closedAt: inst }] }] : [])] },
          select: { id: true, title: true, category: true, status: true, progress: true, dueDate: true, createdAt: true, closedAt: true, owner: { select: { name: true } } },
        })
      : [],
    want("change") ? equipmentChanges(prisma, args) : [],
  ]);

  const ev = [];
  for (const raw of execs) {
    const ex = serialize(raw, tz);
    ev.push({ key: `A${ex.id}`, type: "activity", at: ex.executedAt, id: ex.id, execution: ex });
  }
  for (const f of toFailures({ reports, tz })) ev.push({ ...f, type: "failure" });
  for (const m of moves) {
    const s = movementShares(m);
    const mine = s?.shares.find((x) => x.equipmentId === equipmentId);
    if (!mine) continue;
    ev.push({
      key: `M${m.id}`,
      type: "consumption",
      at: m.createdAt,
      id: m.id,
      lubricant: { id: m.lubricant.id, name: m.lubricant.name, code: m.lubricant.code },
      qty: r3(mine.qty),
      unit: s.unit,
      cost: costs ? (mine.cost == null ? null : r2(mine.cost)) : undefined,
      sharedBy: s.shares.length,
      executionId: m.execution?.id || null,
      title: m.execution?.route?.name || m.execution?.manualTitle || "Salida de inventario",
      by: m.execution?.technician?.name || null,
    });
  }
  for (const o of oil) {
    const { id, sampledAt, status, lubricant, labReference, labReportUrl, particleIso, viscosity40, viscosity100, waterPct, tan, ironPpm, copperPpm, siliconPpm, notes } = o;
    ev.push({ key: `O${id}`, type: "oil", at: sampledAt, id, status, lubricant, labReference, labReportUrl, values: { viscosity40, viscosity100, waterPct, tan, particleIso, ironPpm, copperPpm, siliconPpm }, text: notes || "" });
  }
  for (const o of olp) {
    ev.push({ key: `P${o.id}`, type: "olp", at: o.completedAt, id: o.id, title: o.title, by: o.assignedToUser?.name || null, items: o._count?.items ?? null, scheduledAt: o.scheduledDate });
  }
  for (const a of actions) {
    const base = { type: "action", id: a.id, title: a.title, category: a.category, status: a.status, progress: a.progress, dueDate: a.dueDate, by: a.owner?.name || null };
    if (inRange(a.createdAt)) ev.push({ ...base, key: `T${a.id}`, at: a.createdAt, phase: "CREATED" });
    if (inRange(a.closedAt)) ev.push({ ...base, key: `T${a.id}c`, at: a.closedAt, phase: "CLOSED" });
  }
  ev.push(...changes);

  return ev.map((e) => ({ ...e, ymd: e.ymd || zonedYmd(e.at, tz) })).sort(byRecent);
}

/** Cambios del equipo: alta, traslados, rutas, documentos, diagramas y datos técnicos. */
async function equipmentChanges(prisma, { plantId, range, equipmentId, techScope }) {
  const inst = instantFilter(range);
  const created = withRange("createdAt", inst);
  const [eq, routes, docs, diagrams, logs] = await Promise.all([
    prisma.equipment.findFirst({ where: { AND: [{ id: equipmentId, plantId }, created] }, select: { createdAt: true } }),
    prisma.route.findMany({ where: { AND: [{ plantId }, { OR: [{ equipmentId }, { equipments: { some: { equipmentId } } }] }, created] }, select: { id: true, name: true, createdAt: true } }),
    prisma.equipmentDocument.findMany({ where: { plantId, equipmentId, ...created }, select: { id: true, name: true, url: true, createdAt: true } }),
    prisma.lubricationDiagram.findMany({ where: { plantId, equipmentId, ...created }, select: { id: true, name: true, createdAt: true } }),
    techScope != null
      ? []
      : prisma.auditLog.findMany({
          where: { model: "Equipment", recordId: String(equipmentId), ...created },
          select: { id: true, changes: true, createdAt: true, user: { select: { name: true } } },
        }),
  ]);

  const ev = [];
  if (eq) ev.push({ key: "Cnew", kind: "CREATED", title: "Equipo dado de alta", at: eq.createdAt });
  for (const r of routes) ev.push({ key: `Cr${r.id}`, kind: "ROUTE", id: r.id, title: `Ruta creada: ${r.name}`, at: r.createdAt });
  for (const d of docs) ev.push({ key: `Cd${d.id}`, kind: "DOCUMENT", id: d.id, title: `Documento agregado: ${d.name}`, url: d.url, at: d.createdAt });
  for (const d of diagrams) ev.push({ key: `Cg${d.id}`, kind: "DIAGRAM", id: d.id, title: `Diagrama de lubricación: ${d.name}`, at: d.createdAt });

  const isMove = (l) => Boolean(l.changes?.moved && l.changes?.after?.plantId);
  const plantIds = [...new Set(logs.filter(isMove).flatMap((l) => [l.changes.before?.plantId, l.changes.after.plantId]).filter(Boolean))];
  const plants = plantIds.length ? await prisma.plant.findMany({ where: { id: { in: plantIds } }, select: { id: true, name: true } }) : [];
  const nameOf = (id) => plants.find((p) => p.id === id)?.name || "otra planta";
  for (const l of logs) {
    const base = { key: `Cl${l.id}`, by: l.user?.name || null, at: l.createdAt };
    if (isMove(l)) ev.push({ ...base, kind: "MOVED", title: `Trasladado de ${nameOf(l.changes.before?.plantId)} a ${nameOf(l.changes.after.plantId)}` });
    else if (l.changes?.after?.techSpecs != null) ev.push({ ...base, kind: "SPECS", title: "Datos técnicos actualizados" });
  }
  return ev.map((e) => ({ ...e, type: "change" }));
}
