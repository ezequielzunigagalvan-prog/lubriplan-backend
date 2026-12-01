// src/routes/history.routes.js
// Historial (auditoría): actividades completadas y movimientos de inventario.
//
// Antes vivía en index.js. Correcciones respecto a esa versión:
//  - Los rangos de fecha se calculan en la zona horaria de la planta (el servidor corre en UTC
//    y las actividades de la tarde caían en el día o mes siguiente).
//  - Las actividades manuales y de emergencia traen su equipo (antes salían "sin equipo").
//  - Los totales por condición cubren todo el rango, no solo la página visible.
//  - Filtros en el servidor: técnico, equipo, con evidencia; ya no se filtra en el navegador.
//  - Exportación CSV para auditoría con los mismos filtros.

import { Router } from "express";
import { logger } from "../config/logger.js";
import {
  DEFAULT_TZ,
  safeTimeZone,
  zonedStartOfDay,
  zonedEndOfDay,
  zonedMonthRange,
  zonedDateTimeLabel,
  zonedDayDiff,
  zonedYmd,
} from "../utils/tzRange.js";
import {
  TIMELINE_TYPES,
  executionOfEquipment,
  attendedEquipmentIds,
  displayEquipment,
  movementShares,
  monthSpan,
  summarizeConsumption,
  summarizeFailures,
  loadConsumption,
  loadFailures,
  equipmentSummaries,
  equipmentExpediente,
  equipmentTimeline,
} from "../services/equipmentHistory.js";

const CONDITIONS = new Set(["BUENO", "REGULAR", "MALO", "CRITICO"]);
const MOVE_TYPES = new Set(["IN", "OUT", "ADJUST"]);
const EXPORT_LIMIT = 10000;

const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const ci = (q) => ({ contains: q, mode: "insensitive" });

function pageParams(query, maxSize = 200) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const pageSize = Math.min(Math.max(1, Number.parseInt(query.pageSize, 10) || 20), maxSize);
  return { page, pageSize, skip: (page - 1) * pageSize };
}

async function plantTimeZone(prisma, plantId) {
  try {
    const plant = await prisma.plant.findFirst({ where: { id: plantId }, select: { timezone: true } });
    return safeTimeZone(plant?.timezone || DEFAULT_TZ);
  } catch {
    return DEFAULT_TZ;
  }
}

/** Rango de fechas (from/to YYYY-MM-DD o month YYYY-MM) en la zona de la planta. */
export function resolveRange(query, tz) {
  const fromStr = String(query.from || "").trim();
  const toStr = String(query.to || "").trim();
  const monthStr = String(query.month || "").trim();

  let from = fromStr ? zonedStartOfDay(fromStr, tz) : null;
  let to = toStr ? zonedEndOfDay(toStr, tz) : null;
  if (fromStr && !from) return { error: "Fecha 'desde' inválida" };
  if (toStr && !to) return { error: "Fecha 'hasta' inválida" };

  if (!fromStr && !toStr && monthStr) {
    const r = zonedMonthRange(monthStr, tz);
    if (!r) return { error: "Mes inválido" };
    ({ from, to } = r);
  }
  if (from && to && from > to) return { error: "La fecha 'desde' es posterior a 'hasta'" };
  return { from, to };
}

function technicianScope(req) {
  const role = String(req.user?.role || "").toUpperCase();
  if (role !== "TECHNICIAN") return null;
  const id = req.user?.technicianId != null ? Number(req.user.technicianId) : NaN;
  return Number.isFinite(id) ? id : -1; // sin técnico vinculado no ve nada
}

/* ─────────── Actividades ─────────── */

/**
 * where de actividades completadas.
 * `withCondition: false` deja fuera el filtro de condición (para los totales por condición).
 */
export function buildExecutionsWhere({ plantId, query, range, techScope, withCondition = true }) {
  const and = [{ plantId }, { status: "COMPLETED" }];

  if (range.from || range.to) {
    and.push({
      executedAt: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) },
    });
  }

  if (techScope != null) and.push({ technicianId: techScope });
  else {
    const techId = toId(query.technicianId);
    if (techId) and.push({ technicianId: techId });
  }

  const equipmentId = toId(query.equipmentId);
  if (equipmentId) and.push(executionOfEquipment(equipmentId));

  if (String(query.evidence || "") === "1") and.push({ evidenceImage: { not: null } }, { NOT: { evidenceImage: "" } });

  if (withCondition) {
    const condition = String(query.condition || "").toUpperCase().trim();
    if (CONDITIONS.has(condition)) and.push({ condition });
    else if (String(query.filter || "").toLowerCase() === "bad-condition") {
      and.push({ condition: { in: ["MALO", "CRITICO"] } });
    }
  }

  const q = String(query.q || "").trim();
  if (q) {
    const asId = /^#?\d+$/.test(q) ? Number(q.replace("#", "")) : null;
    and.push({
      OR: [
        ...(asId ? [{ id: asId }] : []),
        { observations: ci(q) },
        { manualTitle: ci(q) },
        { equipment: { is: { name: ci(q) } } },
        { equipment: { is: { code: ci(q) } } },
        { route: { is: { name: ci(q) } } },
        { route: { is: { equipment: { is: { name: ci(q) } } } } },
        { route: { is: { equipment: { is: { code: ci(q) } } } } },
        { route: { is: { equipments: { some: { equipment: { is: { OR: [{ name: ci(q) }, { code: ci(q) }] } } } } } } },
        { route: { is: { lubricant: { is: { name: ci(q) } } } } },
        { route: { is: { lubricant: { is: { code: ci(q) } } } } },
        { technician: { is: { name: ci(q) } } },
        { technician: { is: { code: ci(q) } } },
      ],
    });
  }

  return { AND: and };
}

const EQUIPMENT_SELECT = {
  id: true,
  name: true,
  code: true,
  location: true,
  criticality: true,
  area: { select: { id: true, name: true } },
};

const EXECUTION_INCLUDE = {
  equipment: { select: EQUIPMENT_SELECT },
  route: {
    select: {
      id: true,
      name: true,
      routeKind: true,
      isEmergency: true,
      unit: true,
      quantity: true,
      points: true,
      method: true,
      instructions: true,
      imageUrl: true,
      lubricantType: true,
      lubricantName: true,
      equipmentId: true,
      equipment: { select: EQUIPMENT_SELECT },
      equipments: { select: { equipment: { select: EQUIPMENT_SELECT } }, orderBy: { position: "asc" } },
      lubricant: { select: { id: true, name: true, code: true, unit: true } },
    },
  },
  technician: { select: { id: true, name: true, code: true } },
  lubricantMovements: {
    select: {
      id: true,
      type: true,
      quantity: true,
      stockBefore: true,
      stockAfter: true,
      createdAt: true,
      lubricant: { select: { id: true, name: true, code: true, unit: true } },
    },
    orderBy: { createdAt: "desc" },
  },
};

/** Tipo de actividad para la UI y la exportación. */
export function activityKind(ex) {
  if (String(ex?.sourceType || "").toUpperCase() === "OLP") return "OLP";
  if (ex?.route?.isEmergency || /^EMERGENTE\b/i.test(String(ex?.manualTitle || ""))) return "EMERGENCY";
  if (ex?.route) return String(ex.route.routeKind || "").toUpperCase() === "INSPECTION" ? "INSPECTION" : "ROUTE";
  if (String(ex?.origin || "").toUpperCase() === "ROUTE") return "DELETED_ROUTE";
  return "MANUAL";
}

const KIND_LABEL = {
  ROUTE: "Ruta de lubricación",
  INSPECTION: "Ruta de inspección",
  EMERGENCY: "Emergencia",
  OLP: "Orden preventiva",
  MANUAL: "Actividad manual",
  DELETED_ROUTE: "Ruta eliminada",
};

function serializeExecution(ex, tz) {
  const delayDays = ex.scheduledAt && ex.executedAt ? zonedDayDiff(ex.scheduledAt, ex.executedAt, tz) : null;
  // Ruta compartida: equipos atendidos (con su nota) además del principal.
  const ids = attendedEquipmentIds(ex);
  const names = new Map((ex.route?.equipments || []).map((l) => [l.equipment.id, l.equipment]));
  const notes = new Map((Array.isArray(ex.equipmentChecklist) ? ex.equipmentChecklist : []).map((x) => [Number(x?.equipmentId), x?.note || null]));
  const attended = ids.length > 1 ? ids.map((id) => ({ ...(names.get(id) || { id, name: `Equipo ${id}`, code: null }), note: notes.get(id) || null })) : [];
  const main = displayEquipment(ex);
  // Si el equipo principal de la ruta no se atendió, se muestra el primero que sí.
  const equipment = ids.length && !ids.includes(main?.id) ? names.get(ids[0]) || main : main;
  return {
    ...ex,
    equipment,
    attended,
    kind: activityKind(ex),
    delayDays,
  };
}

/* ─────────── Movimientos ─────────── */

export function buildMovementsWhere({ plantId, query, range, techScope }) {
  const and = [{ OR: [{ lubricant: { plantId } }, { execution: { is: { plantId } } }] }];

  if (range.from || range.to) {
    and.push({
      createdAt: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) },
    });
  }

  const type = String(query.type || "").toUpperCase().trim();
  if (MOVE_TYPES.has(type)) and.push({ type });

  const lubricantId = toId(query.lubricantId);
  if (lubricantId) and.push({ lubricantId });

  if (techScope != null) and.push({ execution: { is: { plantId, technicianId: techScope } } });

  const equipmentId = toId(query.equipmentId);
  if (equipmentId) and.push({ execution: { is: { AND: [{ plantId }, executionOfEquipment(equipmentId)] } } });

  const q = String(query.q || "").trim();
  if (q) {
    and.push({
      OR: [
        { reason: ci(q) },
        { note: ci(q) },
        { lubricant: { name: ci(q) } },
        { lubricant: { code: ci(q) } },
        { execution: { is: { manualTitle: ci(q) } } },
        { execution: { is: { route: { is: { name: ci(q) } } } } },
        { execution: { is: { equipment: { is: { name: ci(q) } } } } },
        { execution: { is: { route: { is: { equipment: { is: { name: ci(q) } } } } } } },
      ],
    });
  }

  return { AND: and };
}

const MOVEMENT_INCLUDE = {
  lubricant: { select: { id: true, name: true, code: true, unit: true } },
  execution: {
    select: {
      id: true,
      manualTitle: true,
      executedAt: true,
      technicianId: true,
      equipmentChecklist: true,
      equipment: { select: { id: true, name: true, code: true } },
      technician: { select: { id: true, name: true, code: true } },
      route: { select: { id: true, name: true, equipment: { select: { id: true, name: true, code: true } } } },
    },
  },
};

function serializeMovement(m) {
  const ex = m.execution;
  return {
    ...m,
    execution: ex ? { ...ex, equipment: displayEquipment(ex), sharedBy: attendedEquipmentIds({ ...ex, equipmentId: ex.equipment?.id, route: ex.route ? { equipmentId: ex.route.equipment?.id } : null }).length } : null,
  };
}

/* ─────────── CSV ─────────── */

export function toCsv(headers, rows) {
  const cell = (v) => {
    if (v == null) return "";
    let s = String(v);
    // Evita que Excel interprete fórmulas en texto capturado por usuarios (los números se dejan igual).
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.map(cell).join(",")];
  for (const r of rows) lines.push(r.map(cell).join(","));
  return `﻿${lines.join("\r\n")}\r\n`;
}

const CONDITION_LABEL = { BUENO: "Buena", REGULAR: "Regular", MALO: "Mala", CRITICO: "Crítica" };
const MOVE_LABEL = { IN: "Entrada", OUT: "Salida", ADJUST: "Ajuste" };
const REASON_LABEL = { EXECUTION: "Consumo por actividad", EMERGENCY: "Actividad de emergencia" };
const reasonLabel = (r) => REASON_LABEL[String(r || "").trim().toUpperCase()] || r || "";

function sendCsv(res, filename, csv) {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "no-store");
  return res.send(csv);
}

const CATEGORY_LABEL = { FUGA: "Fuga", RUIDO: "Ruido", VIBRACION: "Vibración", TEMPERATURA: "Temperatura", CONTAMINACION: "Contaminación", OTRO: "Otro" };
const REPORT_STATUS_LABEL = { OPEN: "Abierto", IN_PROGRESS: "En proceso", RESOLVED: "Resuelto", DISMISSED: "Descartado" };
const OIL_STATUS_LABEL = { PENDING: "Pendiente de resultado", NORMAL: "Normal", CAUTION: "Precaución", CRITICAL: "Crítico" };
const EVENT_LABEL = { activity: "Actividad", consumption: "Consumo", failure: "Falla reportada", oil: "Análisis de aceite", olp: "Orden preventiva", action: "Plan de acción", change: "Cambio del equipo" };

const ymdLabel = (ymd) => (ymd ? ymd.split("-").reverse().join("/") : "");
const fold = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Filtros de la lista de fallas (en memoria: el periodo ya viene acotado). */
export function filterFailures(list, query = {}) {
  const source = String(query.source || "").toUpperCase();
  const status = String(query.status || "").toUpperCase();
  const condition = String(query.condition || "").toUpperCase();
  const category = String(query.category || "").toUpperCase();
  const q = fold(String(query.q || "").trim());
  return list.filter(
    (f) =>
      (!source || f.source === source) &&
      (!condition || f.condition === condition) &&
      (!category || f.category === category) &&
      (!status || (status === "PENDING" ? f.status === "OPEN" || f.status === "IN_PROGRESS" : f.status === status)) &&
      (!q || [`#${f.id}`, ...(f.equipmentNames || []), f.equipment?.name, f.equipment?.code, f.title, f.text, f.by].some((s) => fold(s).includes(q)))
  );
}

const fileStamp = (range, tz) => {
  const a = range.from ? zonedDateTimeLabel(range.from, tz).slice(0, 10).split("/").reverse().join("-") : "inicio";
  const b = range.to ? zonedDateTimeLabel(range.to, tz).slice(0, 10).split("/").reverse().join("-") : "hoy";
  return `${a}_${b}`;
};

/* ─────────── Router ─────────── */

export default function historyRoutes({ prisma, auth }) {
  const router = Router();

  async function context(req, res) {
    const plantId = req.currentPlantId;
    if (!plantId) {
      res.status(400).json({ error: "PLANT_REQUIRED" });
      return null;
    }
    const tz = await plantTimeZone(prisma, plantId);
    const range = resolveRange(req.query, tz);
    if (range.error) {
      res.status(400).json({ error: range.error });
      return null;
    }
    return { plantId, tz, range, techScope: technicianScope(req) };
  }

  // GET /api/history/executions
  router.get("/executions", auth, async (req, res) => {
    try {
      const ctx = await context(req, res);
      if (!ctx) return;
      const { page, pageSize, skip } = pageParams(req.query);
      const where = buildExecutionsWhere({ ...ctx, query: req.query });
      const totalsWhere = buildExecutionsWhere({ ...ctx, query: req.query, withCondition: false });

      const [items, total, grouped, withEvidence] = await Promise.all([
        prisma.execution.findMany({
          where,
          include: EXECUTION_INCLUDE,
          orderBy: [{ executedAt: "desc" }, { id: "desc" }],
          skip,
          take: pageSize,
        }),
        prisma.execution.count({ where }),
        prisma.execution.groupBy({ by: ["condition"], where: totalsWhere, _count: { _all: true } }),
        prisma.execution.count({
          where: { AND: [totalsWhere, { evidenceImage: { not: null } }, { NOT: { evidenceImage: "" } }] },
        }),
      ]);

      const totals = { all: 0, BUENO: 0, REGULAR: 0, MALO: 0, CRITICO: 0, SIN_CONDICION: 0, withEvidence };
      for (const row of grouped) {
        const k = String(row.condition || "").toUpperCase();
        totals.all += row._count._all;
        if (CONDITIONS.has(k)) totals[k] += row._count._all;
        else totals.SIN_CONDICION += row._count._all;
      }

      return res.json({
        ok: true,
        items: items.map((ex) => serializeExecution(ex, ctx.tz)),
        meta: { page, pageSize, total, pages: Math.max(1, Math.ceil(total / pageSize)), totals, timezone: ctx.tz },
      });
    } catch (e) {
      logger.error("Error history executions:", e);
      return res.status(500).json({ error: "Error obteniendo historial" });
    }
  });

  // GET /api/history/executions/export  (CSV)
  router.get("/executions/export", auth, async (req, res) => {
    try {
      const ctx = await context(req, res);
      if (!ctx) return;
      const where = buildExecutionsWhere({ ...ctx, query: req.query });
      const items = await prisma.execution.findMany({
        where,
        include: EXECUTION_INCLUDE,
        orderBy: [{ executedAt: "desc" }, { id: "desc" }],
        take: EXPORT_LIMIT,
      });

      const headers = [
        "Folio", "Fecha de ejecución", "Fecha programada", "Días de retraso", "Tipo", "Actividad",
        "Equipo", "Código de equipo", "Área", "Ubicación", "Criticidad", "Técnico", "Código de técnico",
        "Lubricante", "Cantidad registrada", "Unidad registrada", "Descontado de inventario", "Unidad de inventario",
        "Stock antes", "Stock después", "Condición", "Observaciones", "Evidencia (URL)", "Nota de evidencia",
      ];
      const rows = items.map((raw) => {
        const ex = serializeExecution(raw, ctx.tz);
        const eq = ex.equipment || {};
        const mv = ex.lubricantMovements?.[0] || null;
        const lub = ex.route?.lubricant || mv?.lubricant || null;
        return [
          ex.id,
          zonedDateTimeLabel(ex.executedAt, ctx.tz),
          zonedDateTimeLabel(ex.scheduledAt, ctx.tz).slice(0, 10),
          ex.delayDays != null ? Math.max(0, ex.delayDays) : "",
          KIND_LABEL[ex.kind] || ex.kind,
          ex.route?.name || ex.manualTitle || "",
          eq.name || "",
          eq.code || "",
          eq.area?.name || "",
          eq.location || "",
          eq.criticality || "",
          ex.technician?.name || "",
          ex.technician?.code || "",
          lub ? `${lub.name}${lub.code ? ` (${lub.code})` : ""}` : ex.route?.lubricantName || ex.route?.lubricantType || "",
          ex.usedInputQuantity ?? ex.usedQuantity ?? "",
          ex.usedInputUnit || ex.route?.unit || "",
          // Lo realmente descontado es el movimiento de inventario (en la unidad del lubricante).
          mv ? mv.quantity : ex.usedConvertedQuantity ?? "",
          mv ? mv.lubricant?.unit || "" : ex.usedConvertedUnit || "",
          mv?.stockBefore ?? "",
          mv?.stockAfter ?? "",
          CONDITION_LABEL[String(ex.condition || "").toUpperCase()] || ex.condition || "",
          ex.observations || "",
          ex.evidenceImage || "",
          ex.evidenceNote || "",
        ];
      });

      return sendCsv(res, `historial-actividades_${fileStamp(ctx.range, ctx.tz)}.csv`, toCsv(headers, rows));
    } catch (e) {
      logger.error("Error history executions export:", e);
      return res.status(500).json({ error: "Error exportando historial" });
    }
  });

  // GET /api/history/lubricant-movements
  router.get("/lubricant-movements", auth, async (req, res) => {
    try {
      const ctx = await context(req, res);
      if (!ctx) return;
      const { page, pageSize, skip } = pageParams(req.query);
      const where = buildMovementsWhere({ ...ctx, query: req.query });
      const totalsWhere = buildMovementsWhere({ ...ctx, query: { ...req.query, type: "" } });

      const [items, total, grouped] = await Promise.all([
        prisma.lubricantMovement.findMany({
          where,
          include: MOVEMENT_INCLUDE,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip,
          take: pageSize,
        }),
        prisma.lubricantMovement.count({ where }),
        prisma.lubricantMovement.groupBy({ by: ["type"], where: totalsWhere, _count: { _all: true } }),
      ]);

      const totals = { all: 0, IN: 0, OUT: 0, ADJUST: 0 };
      for (const row of grouped) {
        const k = String(row.type || "").toUpperCase();
        totals.all += row._count._all;
        if (k in totals) totals[k] += row._count._all;
      }

      return res.json({
        ok: true,
        items: items.map(serializeMovement),
        meta: { page, pageSize, total, pages: Math.max(1, Math.ceil(total / pageSize)), totals, timezone: ctx.tz },
      });
    } catch (e) {
      logger.error("Error history lubricant-movements:", e);
      return res.status(500).json({ error: "Error obteniendo movimientos" });
    }
  });

  // GET /api/history/lubricant-movements/export  (CSV)
  router.get("/lubricant-movements/export", auth, async (req, res) => {
    try {
      const ctx = await context(req, res);
      if (!ctx) return;
      const where = buildMovementsWhere({ ...ctx, query: req.query });
      const items = await prisma.lubricantMovement.findMany({
        where,
        include: MOVEMENT_INCLUDE,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: EXPORT_LIMIT,
      });

      const headers = [
        "Folio", "Fecha", "Tipo", "Lubricante", "Código de lubricante", "Cantidad", "Unidad",
        "Cantidad capturada", "Unidad capturada", "Stock antes", "Stock después", "Motivo", "Nota",
        "Actividad (folio)", "Actividad", "Equipo", "Técnico",
      ];
      const rows = items.map((raw) => {
        const m = serializeMovement(raw);
        const ex = m.execution;
        return [
          m.id,
          zonedDateTimeLabel(m.createdAt, ctx.tz),
          MOVE_LABEL[String(m.type || "").toUpperCase()] || m.type,
          m.lubricant?.name || "",
          m.lubricant?.code || "",
          m.quantity,
          m.lubricant?.unit || "",
          m.inputQuantity ?? "",
          m.inputUnit || "",
          m.stockBefore ?? "",
          m.stockAfter ?? "",
          reasonLabel(m.reason),
          m.note || "",
          ex?.id ?? "",
          ex ? ex.route?.name || ex.manualTitle || "" : "",
          ex?.equipment?.name || "",
          ex?.technician?.name || "",
        ];
      });

      return sendCsv(res, `historial-movimientos_${fileStamp(ctx.range, ctx.tz)}.csv`, toCsv(headers, rows));
    } catch (e) {
      logger.error("Error history movements export:", e);
      return res.status(500).json({ error: "Error exportando movimientos" });
    }
  });

  /* ─────────── Por equipo, consumos y fallas ─────────── */

  const argsOf = (ctx, req) => {
    const role = String(req.user?.role || "").toUpperCase();
    return {
      ...ctx,
      role,
      userId: req.user.id,
      costs: role !== "TECHNICIAN", // el costo del inventario no es para técnicos
      equipmentId: toId(req.query.equipmentId),
      lubricantId: toId(req.query.lubricantId),
      technicianId: toId(req.query.technicianId),
    };
  };

  const equipmentNames = async (plantId) => {
    const rows = await prisma.equipment.findMany({ where: { plantId }, select: { id: true, name: true, code: true, area: { select: { name: true } } } });
    return new Map(rows.map((e) => [e.id, e]));
  };

  // Rutas compartidas: se nombran los equipos realmente atendidos.
  const withEquipmentNames = (list, names) =>
    list.map((f) => {
      const eqs = f.equipmentIds.map((id) => names.get(id)).filter(Boolean);
      return { ...f, equipment: eqs[0] || f.equipment, equipmentNames: eqs.map((e) => e.name) };
    });

  const paged = (list, query) => {
    const { page, pageSize, skip } = pageParams(query);
    return { items: list.slice(skip, skip + pageSize), meta: { page, pageSize, total: list.length, pages: Math.max(1, Math.ceil(list.length / pageSize)) } };
  };

  const guarded = (label, error, fn) => async (req, res) => {
    try {
      const ctx = await context(req, res);
      if (!ctx) return undefined;
      return await fn(req, res, argsOf(ctx, req));
    } catch (e) {
      logger.error(label, e);
      return res.status(500).json({ error });
    }
  };

  const currentEquipment = (plantId, id) =>
    id ? prisma.equipment.findFirst({ where: { id, plantId }, select: { ...EQUIPMENT_SELECT, status: true, brand: true, model: true, createdAt: true } }) : null;

  // GET /api/history/equipment-options  (para el filtro de equipo)
  router.get(
    "/equipment-options",
    auth,
    guarded("Error history equipment-options:", "Error obteniendo equipos", async (req, res, a) => {
      const items = await prisma.equipment.findMany({ where: { plantId: a.plantId }, select: { id: true, name: true, code: true }, orderBy: { name: "asc" } });
      return res.json({ ok: true, items });
    })
  );

  const summaryRows = async (a, query) => {
    let rows = await equipmentSummaries(prisma, { ...a, equipmentId: null, lubricantId: null, technicianId: null });
    const q = fold(String(query.q || "").trim());
    if (q) rows = rows.filter((r) => [r.name, r.code, r.location, r.area?.name].some((s) => fold(s).includes(q)));
    const all = rows;
    if (String(query.withRecords || "") === "1") rows = rows.filter((r) => r.activities || r.failures || r.oilL || r.greaseKg || r.cost);
    if (String(query.withFailures || "") === "1") rows = rows.filter((r) => r.failures);
    const time = (d) => (d ? new Date(d).getTime() : 0);
    const sorts = {
      failures: (x, y) => y.failures - x.failures || y.critical - x.critical || y.activities - x.activities,
      activities: (x, y) => y.activities - x.activities,
      cost: (x, y) => (y.cost || 0) - (x.cost || 0) || y.oilL + y.greaseKg - (x.oilL + x.greaseKg),
      last: (x, y) => time(y.lastAt) - time(x.lastAt),
      name: () => 0,
    };
    rows = [...rows].sort((x, y) => (sorts[query.sort] || sorts.failures)(x, y) || x.name.localeCompare(y.name, "es"));
    const round = (n) => Math.round(n * 1000) / 1000;
    const sum = (k) => round(all.reduce((s, r) => s + (r[k] || 0), 0));
    return {
      rows,
      totals: {
        equipment: all.length,
        withRecords: all.filter((r) => r.activities || r.failures || r.oilL || r.greaseKg || r.cost).length,
        withFailures: all.filter((r) => r.failures).length,
        oilL: sum("oilL"),
        greaseKg: sum("greaseKg"),
        cost: a.costs ? sum("cost") : undefined,
      },
    };
  };

  // GET /api/history/equipment  (resumen por equipo)
  router.get(
    "/equipment",
    auth,
    guarded("Error history equipment:", "Error obteniendo el historial por equipo", async (req, res, a) => {
      const { rows, totals } = await summaryRows(a, req.query);
      const { items, meta } = paged(rows, req.query);
      return res.json({ ok: true, items, meta: { ...meta, totals, timezone: a.tz } });
    })
  );

  router.get(
    "/equipment/export",
    auth,
    guarded("Error history equipment export:", "Error exportando el historial por equipo", async (req, res, a) => {
      const { rows } = await summaryRows(a, req.query);
      const headers = ["Equipo", "Código", "Área", "Ubicación", "Criticidad", "Actividades", "A tiempo", "Última actividad", "Aceite (L)", "Grasa (kg)", ...(a.costs ? ["Costo"] : []), "Fallas", "Críticas", "Reportes abiertos"];
      const out = rows.map((r) => [
        r.name, r.code || "", r.area?.name || "", r.location || "", r.criticality || "", r.activities, r.onTime,
        zonedDateTimeLabel(r.lastAt, a.tz), r.oilL, r.greaseKg, ...(a.costs ? [r.cost] : []), r.failures, r.critical, r.open,
      ]);
      return sendCsv(res, `historial-equipos_${fileStamp(a.range, a.tz)}.csv`, toCsv(headers, out));
    })
  );

  // GET /api/history/equipment/:id  (expediente)
  router.get(
    "/equipment/:id",
    auth,
    guarded("Error history equipment detail:", "Error obteniendo el expediente", async (req, res, a) => {
      const equipment = await currentEquipment(a.plantId, toId(req.params.id));
      if (!equipment) return res.status(404).json({ error: "Equipo no encontrado en esta planta" });
      const data = await equipmentExpediente(prisma, { ...a, equipmentId: equipment.id, lubricantId: null, technicianId: null });
      return res.json({ ok: true, equipment, ...data, timezone: a.tz });
    })
  );

  const timelineOf = (a, req, equipmentId) => {
    const type = String(req.query.type || "all").toLowerCase();
    return equipmentTimeline(prisma, {
      ...a,
      equipmentId,
      lubricantId: null,
      technicianId: null,
      type: TIMELINE_TYPES.has(type) ? type : "all",
      executionInclude: EXECUTION_INCLUDE,
      serialize: serializeExecution,
    });
  };

  // GET /api/history/equipment/:id/timeline?type=&page=
  router.get(
    "/equipment/:id/timeline",
    auth,
    guarded("Error history timeline:", "Error obteniendo la línea de tiempo", async (req, res, a) => {
      const equipment = await currentEquipment(a.plantId, toId(req.params.id));
      if (!equipment) return res.status(404).json({ error: "Equipo no encontrado en esta planta" });
      const events = await timelineOf(a, req, equipment.id);
      return res.json({ ok: true, ...paged(events, req.query) });
    })
  );

  router.get(
    "/equipment/:id/export",
    auth,
    guarded("Error history timeline export:", "Error exportando el expediente", async (req, res, a) => {
      const equipment = await currentEquipment(a.plantId, toId(req.params.id));
      if (!equipment) return res.status(404).json({ error: "Equipo no encontrado en esta planta" });
      const events = await timelineOf(a, req, equipment.id);
      const headers = ["Fecha", "Tipo", "Folio", "Descripción", "Responsable", "Condición / estado", "Lubricante", "Cantidad", "Unidad", "Costo", "Detalle"].filter((h) => a.costs || h !== "Costo");
      const row = (when, kind, folio, title, by, state, lub, qty, unit, cost, detail) => [when, kind, folio, title, by, state, lub, qty, unit, ...(a.costs ? [cost] : []), detail];
      const out = events.slice(0, EXPORT_LIMIT).map((e) => {
        const when = e.dateOnly ? ymdLabel(e.ymd) : zonedDateTimeLabel(e.at, a.tz);
        const kind = EVENT_LABEL[e.type] || e.type;
        if (e.type === "activity") {
          const x = e.execution;
          const mv = (x.lubricantMovements || []).find((m) => m.type === "OUT") || null;
          const n = Math.max(1, x.attended.length);
          return row(when, KIND_LABEL[x.kind] || kind, x.id, x.route?.name || x.manualTitle || "", x.technician?.name || "", CONDITION_LABEL[String(x.condition || "").toUpperCase()] || "", mv?.lubricant?.name || "", mv ? Math.round((mv.quantity / n) * 1000) / 1000 : "", mv?.lubricant?.unit || "", "", x.observations || "");
        }
        if (e.type === "failure") {
          const detail = [e.text, e.resolutionDays != null ? `Resuelto en ${e.resolutionDays} día(s)` : "", e.correctiveNotes].filter(Boolean).join(" · ");
          return row(when, kind, e.id, CATEGORY_LABEL[e.category] || "Falla", e.by || "", `${CONDITION_LABEL[e.condition] || e.condition} / ${REPORT_STATUS_LABEL[e.status] || e.status}`, "", "", "", "", detail);
        }
        if (e.type === "consumption") return row(when, kind, e.id, e.title, e.by || "", "", e.lubricant.name, e.qty, e.unit, e.cost ?? "", e.sharedBy > 1 ? `Parte de este equipo (ruta con ${e.sharedBy} equipos)` : "");
        if (e.type === "oil") return row(when, kind, e.id, e.labReference || "Muestra de aceite", "", OIL_STATUS_LABEL[e.status] || e.status, e.lubricant?.name || "", "", "", "", e.text);
        if (e.type === "olp") return row(when, kind, e.id, e.title, e.by || "", "Completada", "", "", "", "", e.items != null ? `${e.items} puntos` : "");
        if (e.type === "action") return row(when, kind, e.id, e.title, e.by || "", e.phase === "CLOSED" ? "Cerrado" : "Creado", "", "", "", "", "");
        return row(when, kind, e.id || "", e.title, e.by || "", "", "", "", "", "", "");
      });
      const slug = fold(equipment.code || equipment.name).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || equipment.id;
      return sendCsv(res, `expediente-${slug}_${fileStamp(a.range, a.tz)}.csv`, toCsv(headers, out));
    })
  );

  // GET /api/history/consumption
  router.get(
    "/consumption",
    auth,
    guarded("Error history consumption:", "Error obteniendo consumos", async (req, res, a) => {
      const [movements, names] = await Promise.all([loadConsumption(prisma, a), equipmentNames(a.plantId)]);
      const s = summarizeConsumption(movements, { tz: a.tz, only: a.equipmentId, costs: a.costs });
      const months = monthSpan(a.range, a.tz, movements.map((m) => zonedYmd(m.createdAt, a.tz))).map((m) => ({ month: m, oilL: 0, greaseKg: 0, ...s.byMonth[m] }));
      const byEquipment = s.byEquipment.map((e) => {
        const eq = names.get(e.equipmentId);
        return { ...e, name: e.equipmentId == null ? null : eq?.name || `Equipo ${e.equipmentId}`, code: eq?.code || null, area: eq?.area?.name || null };
      });
      return res.json({ ok: true, totals: s.totals, byLubricant: s.byLubricant, byEquipment, months, missingCost: s.missingCost, timezone: a.tz });
    })
  );

  router.get(
    "/consumption/export",
    auth,
    guarded("Error history consumption export:", "Error exportando consumos", async (req, res, a) => {
      const [movements, names] = await Promise.all([loadConsumption(prisma, a), equipmentNames(a.plantId)]);
      const headers = ["Fecha", "Equipo", "Código de equipo", "Área", "Lubricante", "Código de lubricante", "Cantidad", "Unidad", ...(a.costs ? ["Costo"] : []), "Actividad (folio)", "Actividad", "Técnico", "Equipos de la actividad"];
      const out = [];
      for (const m of movements) {
        const s = movementShares(m);
        if (!s) continue;
        for (const x of s.shares) {
          if (a.equipmentId && x.equipmentId !== a.equipmentId) continue;
          const eq = names.get(x.equipmentId);
          out.push([
            zonedDateTimeLabel(m.createdAt, a.tz),
            x.equipmentId == null ? "Sin actividad (salida manual)" : eq?.name || `Equipo ${x.equipmentId}`,
            eq?.code || "", eq?.area?.name || "", m.lubricant.name, m.lubricant.code || "",
            Math.round(x.qty * 1000) / 1000, s.unit, ...(a.costs ? [x.cost == null ? "" : Math.round(x.cost * 100) / 100] : []),
            m.execution?.id ?? "", m.execution ? m.execution.route?.name || m.execution.manualTitle || "" : reasonLabel(m.reason),
            m.execution?.technician?.name || "", s.shares.length,
          ]);
        }
      }
      return sendCsv(res, `historial-consumos_${fileStamp(a.range, a.tz)}.csv`, toCsv(headers, out.slice(0, EXPORT_LIMIT)));
    })
  );

  // GET /api/history/failures
  router.get(
    "/failures",
    auth,
    guarded("Error history failures:", "Error obteniendo fallas", async (req, res, a) => {
      const [raw, names] = await Promise.all([loadFailures(prisma, a), equipmentNames(a.plantId)]);
      const all = withEquipmentNames(raw, names);
      const s = summarizeFailures(all, { tz: a.tz });
      const { items, meta } = paged(filterFailures(all, req.query), req.query);
      const months = monthSpan(a.range, a.tz, all.map((f) => f.ymd)).map((m) => ({ month: m, reports: 0, activities: 0, ...s.byMonth[m] }));
      const byEquipment = s.byEquipment.slice(0, 10).map((e) => ({ ...e, name: names.get(e.equipmentId)?.name || `Equipo ${e.equipmentId}`, code: names.get(e.equipmentId)?.code || null }));
      return res.json({ ok: true, items, meta: { ...meta, totals: s.totals, byCategory: s.byCategory, byEquipment, months, timezone: a.tz } });
    })
  );

  router.get(
    "/failures/export",
    auth,
    guarded("Error history failures export:", "Error exportando fallas", async (req, res, a) => {
      const [raw, names] = await Promise.all([loadFailures(prisma, a), equipmentNames(a.plantId)]);
      const list = filterFailures(withEquipmentNames(raw, names), req.query);
      const headers = ["Origen", "Folio", "Fecha", "Equipo", "Código de equipo", "Área", "Condición", "Categoría", "Estado", "Descripción", "Reportó / ejecutó", "Solución", "Días para resolver", "Actividad correctiva (folio)", "Notas de la corrección", "Evidencia (URL)"];
      const out = list.slice(0, EXPORT_LIMIT).map((f) => [
        f.source === "REPORT" ? "Reporte de condición" : "Actividad", f.id, f.dateOnly ? ymdLabel(f.ymd) : zonedDateTimeLabel(f.at, a.tz),
        (f.equipmentNames || []).join(" / ") || f.equipment?.name || "", f.equipment?.code || "", f.equipment?.area?.name || "", CONDITION_LABEL[f.condition] || f.condition,
        CATEGORY_LABEL[f.category] || "", REPORT_STATUS_LABEL[f.status] || "", [f.title, f.text].filter(Boolean).join(" · "), f.by || "",
        zonedDateTimeLabel(f.resolvedAt, a.tz), f.resolutionDays ?? "", f.correctiveExecutionId ?? "", f.correctiveNotes || "", f.evidenceImage || "",
      ]);
      return sendCsv(res, `historial-fallas_${fileStamp(a.range, a.tz)}.csv`, toCsv(headers, out));
    })
  );

  return router;
}
