import { describe, it, expect } from "vitest";
import {
  zonedStartOfDay,
  zonedEndOfDay,
  zonedMonthRange,
  zonedDayDiff,
  zonedDateTimeLabel,
  safeTimeZone,
} from "../../src/utils/tzRange.js";
import {
  resolveRange,
  buildExecutionsWhere,
  buildMovementsWhere,
  activityKind,
  toCsv,
  filterFailures,
} from "../../src/routes/history.routes.js";
import {
  executionOfEquipment,
  attendedEquipmentIds,
  displayEquipment,
  movementShares,
  monthSpan,
  summarizeConsumption,
  summarizeFailures,
  toFailures,
  dateOnlyFilter,
  consumptionWhere,
  reportsWhere,
} from "../../src/services/equipmentHistory.js";

const MX = "America/Mexico_City";

describe("tzRange", () => {
  it("calcula el inicio y fin del día en hora de México (UTC-6)", () => {
    expect(zonedStartOfDay("2026-11-01", MX).toISOString()).toBe("2026-11-01T06:00:00.000Z");
    expect(zonedEndOfDay("2026-11-30", MX).toISOString()).toBe("2026-12-01T05:59:59.999Z");
  });

  it("rango de mes completo", () => {
    const r = zonedMonthRange("2026-02", MX);
    expect(r.from.toISOString()).toBe("2026-02-01T06:00:00.000Z");
    expect(r.to.toISOString()).toBe("2026-03-01T05:59:59.999Z");
    expect(zonedMonthRange("2026-13", MX)).toBeNull();
  });

  it("respeta zonas con horario de verano", () => {
    // Nueva York en julio: UTC-4
    expect(zonedStartOfDay("2026-07-10", "America/New_York").toISOString()).toBe("2026-07-10T04:00:00.000Z");
  });

  it("una actividad a las 19:00 del 31 de octubre (México) cuenta en octubre", () => {
    const executedAt = new Date("2026-11-01T01:00:00.000Z"); // 31-oct 19:00 CDMX
    const oct = zonedMonthRange("2026-10", MX);
    const nov = zonedMonthRange("2026-11", MX);
    expect(executedAt >= oct.from && executedAt <= oct.to).toBe(true);
    expect(executedAt >= nov.from && executedAt <= nov.to).toBe(false);
  });

  it("días de retraso contados en la zona de la planta", () => {
    expect(zonedDayDiff("2026-11-10T18:00:00Z", "2026-11-12T03:00:00Z", MX)).toBe(1);
    expect(zonedDayDiff("2026-11-10T18:00:00Z", "2026-11-10T20:00:00Z", MX)).toBe(0);
  });

  it("formato de fecha y zona inválida", () => {
    expect(zonedDateTimeLabel("2026-11-01T01:30:00Z", MX)).toBe("31/10/2026 19:30");
    expect(safeTimeZone("Mars/Base")).toBe(MX);
    expect(zonedStartOfDay("no-fecha", MX)).toBeNull();
  });
});

describe("resolveRange", () => {
  it("usa from/to y, si no vienen, el mes", () => {
    expect(resolveRange({ from: "2026-11-01", to: "2026-11-30" }, MX).from.toISOString()).toBe("2026-11-01T06:00:00.000Z");
    expect(resolveRange({ month: "2026-10" }, MX).to.toISOString()).toBe("2026-11-01T05:59:59.999Z");
    expect(resolveRange({}, MX)).toEqual({ from: null, to: null });
  });
  it("rechaza fechas inválidas o invertidas", () => {
    expect(resolveRange({ from: "xx" }, MX).error).toBeTruthy();
    expect(resolveRange({ from: "2026-11-30", to: "2026-11-01" }, MX).error).toBeTruthy();
  });
});

describe("buildExecutionsWhere", () => {
  const range = { from: new Date("2026-11-01T06:00:00Z"), to: null };

  it("solo completadas de la planta", () => {
    const w = buildExecutionsWhere({ plantId: 3, query: {}, range, techScope: null });
    expect(w.AND).toContainEqual({ plantId: 3 });
    expect(w.AND).toContainEqual({ status: "COMPLETED" });
    expect(w.AND).toContainEqual({ executedAt: { gte: range.from } });
  });

  it("el técnico solo ve lo suyo aunque pida otro técnico", () => {
    const w = buildExecutionsWhere({ plantId: 1, query: { technicianId: "9" }, range, techScope: 4 });
    expect(w.AND).toContainEqual({ technicianId: 4 });
    expect(w.AND).not.toContainEqual({ technicianId: 9 });
  });

  it("filtros de condición, mala condición, evidencia y equipo", () => {
    const c = buildExecutionsWhere({ plantId: 1, query: { condition: "critico" }, range, techScope: null });
    expect(c.AND).toContainEqual({ condition: "CRITICO" });

    const bad = buildExecutionsWhere({ plantId: 1, query: { filter: "bad-condition" }, range, techScope: null });
    expect(bad.AND).toContainEqual({ condition: { in: ["MALO", "CRITICO"] } });

    const noCond = buildExecutionsWhere({ plantId: 1, query: { condition: "MALO" }, range, techScope: null, withCondition: false });
    expect(JSON.stringify(noCond)).not.toContain("MALO");

    const ev = buildExecutionsWhere({ plantId: 1, query: { evidence: "1", equipmentId: "7" }, range, techScope: null });
    expect(ev.AND).toContainEqual({ evidenceImage: { not: null } });
    expect(ev.AND).toContainEqual(executionOfEquipment(7));
  });

  it("buscar por folio", () => {
    const w = buildExecutionsWhere({ plantId: 1, query: { q: "#152" }, range, techScope: null });
    expect(w.AND.at(-1).OR[0]).toEqual({ id: 152 });
  });
});

describe("buildMovementsWhere", () => {
  it("scope de planta, tipo y técnico", () => {
    const w = buildMovementsWhere({ plantId: 2, query: { type: "out" }, range: {}, techScope: 5 });
    expect(w.AND[0]).toEqual({ OR: [{ lubricant: { plantId: 2 } }, { execution: { is: { plantId: 2 } } }] });
    expect(w.AND).toContainEqual({ type: "OUT" });
    expect(w.AND).toContainEqual({ execution: { is: { plantId: 2, technicianId: 5 } } });
  });
});

describe("activityKind", () => {
  it("distingue ruta, inspección, emergencia, OLP, manual y ruta eliminada", () => {
    expect(activityKind({ route: { routeKind: "LUBRICATION" } })).toBe("ROUTE");
    expect(activityKind({ route: { routeKind: "INSPECTION" } })).toBe("INSPECTION");
    expect(activityKind({ manualTitle: "EMERGENTE · Bomba" })).toBe("EMERGENCY");
    expect(activityKind({ sourceType: "OLP", route: {} })).toBe("OLP");
    expect(activityKind({ origin: "MANUAL", manualTitle: "Limpieza" })).toBe("MANUAL");
    expect(activityKind({ origin: "ROUTE", route: null, manualTitle: "Ruta X" })).toBe("DELETED_ROUTE");
  });
});

describe("toCsv", () => {
  it("escapa comas, comillas y saltos, y neutraliza fórmulas", () => {
    const csv = toCsv(["A", "B"], [["x, y", 'di "hola"'], ["=SUMA(1)", -5], ["línea\nnueva", null]]);
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv).toContain('"x, y","di ""hola"""');
    expect(csv).toContain("'=SUMA(1),-5");
    expect(csv).toContain('"línea\nnueva",');
  });
});

describe("equipos atendidos", () => {
  it("usa la lista de atendidos en rutas compartidas y el equipo de la ruta en las demás", () => {
    const shared = { equipmentId: 1, route: { equipmentId: 1 }, equipmentChecklist: [{ equipmentId: 1, done: false }, { equipmentId: 2, done: true }, { equipmentId: 3, done: true }] };
    expect(attendedEquipmentIds(shared)).toEqual([2, 3]);
    expect(attendedEquipmentIds({ equipmentId: 9, route: { equipmentId: 4 } })).toEqual([4]);
    expect(attendedEquipmentIds({ equipmentId: 9, route: null })).toEqual([9]);
    expect(attendedEquipmentIds({})).toEqual([]);
  });
  it("muestra el equipo realmente atendido", () => {
    const ex = { equipment: { id: 2 }, route: { equipment: { id: 1 } }, equipmentChecklist: [{ equipmentId: 1, done: false }, { equipmentId: 2, done: true }] };
    expect(displayEquipment(ex).id).toBe(2);
    expect(displayEquipment({ equipment: { id: 2 }, route: { equipment: { id: 1 } } }).id).toBe(1);
  });
});

describe("consumo por equipo", () => {
  const oil = { id: 1, name: "Aceite ISO 220", unit: "ml", type: "Aceite", unitCost: 0.1 };
  const grease = { id: 2, name: "Grasa EP2", unit: "kg", type: "Grasa", unitCost: null };
  const shared = { id: 1, createdAt: "2026-11-10T18:00:00Z", quantity: 3000, lubricant: oil, execution: { route: { equipmentId: 1 }, equipmentChecklist: [1, 2, 3].map((equipmentId) => ({ equipmentId, done: true })) } };
  const single = { id: 2, createdAt: "2026-11-01T01:00:00Z", quantity: 0.5, lubricant: grease, execution: { route: { equipmentId: 2 } } };
  const manual = { id: 3, createdAt: "2026-11-12T18:00:00Z", quantity: 1000, lubricant: oil, execution: null };

  it("reparte la salida entre los equipos atendidos, en L o kg", () => {
    const s = movementShares(shared);
    expect(s.unit).toBe("L");
    expect(s.shares.map((x) => x.qty)).toEqual([1, 1, 1]);
    expect(s.shares[0].cost).toBeCloseTo(100);
  });
  it("el total de la planta no se duplica y el del equipo es solo su parte", () => {
    const all = summarizeConsumption([shared, single, manual], { tz: MX });
    expect(all.totals).toMatchObject({ oilL: 4, greaseKg: 0.5, cost: 400, moves: 3, withoutActivity: 1 });
    expect(all.byMonth["2026-10"].greaseKg).toBe(0.5); // 31-oct en hora de la planta
    expect(all.missingCost).toEqual(["Grasa EP2"]);
    const one = summarizeConsumption([shared, single, manual], { tz: MX, only: 2 });
    expect(one.totals).toMatchObject({ oilL: 1, greaseKg: 0.5, moves: 2 });
    expect(one.byEquipment).toHaveLength(1);
  });
  it("no incluye costos para técnicos", () => {
    const s = summarizeConsumption([shared], { tz: MX, costs: false });
    expect(JSON.stringify(s)).not.toContain("cost\"");
  });
  it("filtra salidas por planta, equipo y técnico", () => {
    const w = consumptionWhere({ plantId: 3, range: {}, techScope: 5, equipmentId: 7, technicianId: 9 });
    expect(w.type).toBe("OUT");
    expect(w.execution.is.AND).toEqual([{ plantId: 3 }, { technicianId: 5 }, executionOfEquipment(7)]);
  });
});

describe("fallas", () => {
  const reports = [
    { id: 1, equipmentId: 1, detectedAt: new Date("2026-11-01T00:00:00Z"), condition: "CRITICO", category: "FUGA", status: "RESOLVED", resolvedAt: new Date("2026-11-04T02:00:00Z"), description: "Fuga en retén" },
    { id: 2, equipmentId: 1, detectedAt: new Date("2026-11-11T00:00:00Z"), condition: "MALO", category: "RUIDO", status: "OPEN", description: "Ruido" },
    { id: 3, equipmentId: 1, detectedAt: new Date("2026-11-12T00:00:00Z"), condition: "MALO", category: "RUIDO", status: "DISMISSED", description: "Falso" },
  ];
  const executions = [{ id: 8, executedAt: new Date("2026-11-21T18:00:00Z"), condition: "MALO", equipmentId: 1, route: { name: "Ruta A", equipmentId: 1 } }];
  const list = toFailures({ reports, executions, tz: MX });

  it("une reportes y actividades, de lo más reciente a lo más antiguo", () => {
    expect(list.map((f) => f.key)).toEqual(["A8", "R3", "R2", "R1"]);
    expect(list.at(-1)).toMatchObject({ ymd: "2026-11-01", dateOnly: true, resolutionDays: 2 }); // resuelto el 3-nov en la planta
  });
  it("los descartados no cuentan como falla", () => {
    const s = summarizeFailures(list, { tz: MX, now: new Date("2026-11-21T18:00:00Z") });
    expect(s.totals).toMatchObject({ total: 3, critical: 1, bad: 2, reports: 2, activities: 1, open: 1, resolved: 1, dismissed: 1, avgResolutionDays: 2, avgOpenDays: 10, avgDaysBetween: 10 });
    expect(s.byCategory).toEqual([{ category: "FUGA", count: 1 }, { category: "RUIDO", count: 1 }]);
    expect(s.byEquipment[0]).toMatchObject({ equipmentId: 1, total: 3, open: 1 });
  });
  it("filtros de la lista", () => {
    expect(filterFailures(list, { source: "activity" }).map((f) => f.key)).toEqual(["A8"]);
    expect(filterFailures(list, { status: "pending" }).map((f) => f.key)).toEqual(["R2"]);
    expect(filterFailures(list, { q: "reten" }).map((f) => f.key)).toEqual(["R1"]);
  });
  it("el día del reporte se compara como fecha y el técnico solo ve los suyos", () => {
    const range = resolveRange({ from: "2026-11-01", to: "2026-11-30" }, MX);
    expect(dateOnlyFilter(range, MX)).toEqual({ gte: new Date("2026-11-01T00:00:00Z"), lte: new Date("2026-11-30T00:00:00Z") });
    expect(reportsWhere({ plantId: 1, range: {}, tz: MX, techScope: 4, userId: 22 })).toEqual({ plantId: 1, reportedById: 22 });
  });
});

describe("monthSpan", () => {
  const now = new Date("2026-11-20T18:00:00Z");
  it("meses del periodo, sin meses futuros y con tope de 24", () => {
    expect(monthSpan(resolveRange({ from: "2026-10-01", to: "2026-12-31" }, MX), MX, [], now)).toEqual(["2026-10", "2026-11"]);
    expect(monthSpan({}, MX, ["2020-01-01"], now)).toHaveLength(24);
    expect(monthSpan({}, MX, [], now)).toEqual(["2026-11"]);
  });
});
