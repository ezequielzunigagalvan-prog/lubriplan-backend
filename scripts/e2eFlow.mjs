// Prueba de punta a punta de LubriPlan contra el backend local (base de pruebas).
// Crea un cliente nuevo desde la consola del dueño y recorre todo el flujo con admin, supervisor y técnico.
// Al final borra todo lo creado. Solo para bases de prueba.
// Uso: node -r dotenv/config scripts/e2eFlow.mjs --confirm-test-db   (con el backend corriendo en localhost:5000)
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const dbUrl = String(process.env.DATABASE_URL || "");
if (!process.argv.includes("--confirm-test-db") || /rlwy|railway/i.test(dbUrl)) {
  console.error("Abortado: corre solo contra una base de pruebas y con --confirm-test-db (nunca producción).");
  process.exit(1);
}
const API = process.env.E2E_API || "http://localhost:5000/api";
const tok = (sub, role) => jwt.sign({ sub, role }, process.env.JWT_SECRET, { expiresIn: "2h" });
const results = [];
let ctx = {};

async function call(who, method, path, body, { expect = [200, 201], plant } = {}) {
  const headers = { Authorization: `Bearer ${who.token}`, "Content-Type": "application/json" };
  const pid = plant === undefined ? who.plant : plant;
  if (pid) headers["x-plant-id"] = String(pid);
  const t0 = Date.now();
  const r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const ms = Date.now() - t0;
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { j = text.slice(0, 200); }
  const ok = (Array.isArray(expect) ? expect : [expect]).includes(r.status);
  results.push({ ok, who: who.name, method, path, status: r.status, ms, err: ok ? null : (j?.error || j?.message || String(text).slice(0, 160)) });
  return { s: r.status, j, ms };
}
const check = (name, cond, detail = "") => results.push({ ok: Boolean(cond), who: "check", method: "", path: name, status: cond ? "OK" : "FALLA", err: cond ? null : detail });
const ymd = (d = new Date()) => new Date(d.getTime() - 6 * 3600e3).toISOString().slice(0, 10); // hora de CDMX
const addDays = (s, n) => { const d = new Date(`${s}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const today = ymd();

try {
  // ── 1. Alta de cliente (consola del dueño) ──
  const owner = { name: "dueño", token: tok(1, "ADMIN"), plant: 1 };
  const stamp = Date.now().toString(36);
  const c = await call(owner, "POST", "/owner/clients", { plantName: `E2E Planta ${stamp}`, adminName: "E2E Admin", adminEmail: `e2e.admin.${stamp}@example.test`, adminPassword: "E2eAdmin123", sendInvite: false, createBaseArea: true, baseAreaName: "Molienda" }, { expect: 201 });
  ctx.plantId = c.j?.plant?.id;
  ctx.adminId = c.j?.user?.id;
  check("Alta de cliente crea planta y admin", ctx.plantId && ctx.adminId, JSON.stringify(c.j));
  const admin = { name: "admin", token: tok(ctx.adminId, "ADMIN"), plant: ctx.plantId };

  // ── 2. Login real del admin ──
  const login = await fetch(API + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `e2e.admin.${stamp}@example.test`, password: "E2eAdmin123" }) });
  const lj = await login.json();
  check("Login del admin nuevo", login.status === 200 && lj.token && lj.defaultPlantId == ctx.plantId, `status ${login.status} ${JSON.stringify(lj).slice(0, 160)}`);

  // ── 3. Catálogos: áreas, equipos, lubricantes, técnico, usuarios ──
  const areas = await call(admin, "GET", "/equipment-areas");
  ctx.areaId = (areas.j?.result || areas.j?.items || (Array.isArray(areas.j) ? areas.j : []))[0]?.id;
  check("Área base creada en el alta", ctx.areaId, JSON.stringify(areas.j).slice(0, 200));
  const eqs = [];
  for (const [i, crit] of ["ALTA", "MEDIA", "BAJA"].entries()) {
    const e = await call(admin, "POST", "/equipment", { name: `E2E Equipo ${i + 1}`, code: `E2E-${stamp}-${i + 1}`, location: "Nave 1", status: "ACTIVO", criticality: crit, areaId: ctx.areaId }, { expect: 201 });
    eqs.push(e.j?.id ?? e.j?.item?.id ?? e.j?.equipment?.id ?? e.j?.result?.id);
  }
  ctx.eqs = eqs;
  check("3 equipos creados", eqs.every(Boolean), JSON.stringify(eqs));
  const grease = await call(admin, "POST", "/lubricants", { name: `E2E Grasa EP2 ${stamp}`, code: `G-${stamp}`, type: "Grasa", unit: "kg", stock: 20, minStock: 5, unitCost: 120 }, { expect: [200, 201] });
  const oil = await call(admin, "POST", "/lubricants", { name: `E2E Aceite 220 ${stamp}`, code: `A-${stamp}`, type: "Aceite", unit: "L", stock: 10, minStock: 8, unitCost: 90 }, { expect: [200, 201] });
  ctx.greaseId = grease.j?.id ?? grease.j?.item?.id ?? grease.j?.lubricant?.id;
  ctx.oilId = oil.j?.id ?? oil.j?.item?.id ?? oil.j?.lubricant?.id;
  check("Lubricantes creados", ctx.greaseId && ctx.oilId, JSON.stringify([grease.j, oil.j]).slice(0, 200));
  const tech = await call(admin, "POST", "/technicians", { name: "E2E Técnico", code: `T-${stamp}`, specialty: "Lubricación", status: "Activo" }, { expect: [200, 201] });
  ctx.techId = tech.j?.id ?? tech.j?.item?.id ?? tech.j?.technician?.id;
  check("Técnico creado", ctx.techId, JSON.stringify(tech.j).slice(0, 200));
  const tu = await call(admin, "POST", "/users", { name: "E2E Técnico", email: `e2e.tec.${stamp}@example.test`, role: "TECHNICIAN", password: "E2eTecnico123", plants: [{ plantId: ctx.plantId, isDefault: true }], technicians: { [ctx.plantId]: { technicianId: ctx.techId } } }, { expect: 201 });
  ctx.techUserId = tu.j?.user?.id;
  const su = await call(admin, "POST", "/users", { name: "E2E Supervisor", email: `e2e.sup.${stamp}@example.test`, role: "SUPERVISOR", password: "E2eSuper123", plants: [{ plantId: ctx.plantId, isDefault: true }] }, { expect: 201 });
  ctx.supId = su.j?.user?.id;
  check("Usuarios técnico y supervisor creados", ctx.techUserId && ctx.supId, JSON.stringify([tu.j, su.j]).slice(0, 200));
  const sup = { name: "supervisor", token: tok(ctx.supId, "SUPERVISOR"), plant: ctx.plantId };
  const tec = { name: "técnico", token: tok(ctx.techUserId, "TECHNICIAN"), plant: ctx.plantId };

  // ── 4. Rutas (vencida, hoy, futura; semanal, mensual, días) ──
  const mk = (name, eq, lub, qty, unit, points, freq, next, extra = {}) =>
    call(admin, "POST", "/routes", { name, equipmentId: eq, lubricantId: lub, lubricantType: lub === ctx.oilId ? "Aceite" : "Grasa", quantity: qty, unit, points, ...freq, nextDate: next, method: "Pistola manual", technicianId: ctx.techId, ...extra }, { expect: 201 });
  const lateDay = addDays(today, -3);
  const isoDow = ((new Date(`${lateDay}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
  const r1 = await mk("E2E Chumaceras", eqs[0], ctx.greaseId, 50, "g", 4, { frequencyType: "WEEKLY", weeklyDays: [isoDow] }, lateDay);
  const r2 = await mk("E2E Reductor", eqs[1], ctx.oilId, 0.5, "L", 1, { frequencyType: "MONTHLY" }, today);
  const r3 = await mk("E2E Banda", eqs[2], ctx.greaseId, 20, "g", 2, { frequencyDays: 15 }, addDays(today, 5));
  ctx.routes = [r1, r2, r3].map((r) => r.j?.id ?? r.j?.route?.id ?? r.j?.item?.id);
  check("3 rutas creadas", ctx.routes.every(Boolean), JSON.stringify([r1.j, r2.j, r3.j]).slice(0, 300));

  // ── 5. Actividades generadas y vista del técnico ──
  const exAdmin = await call(admin, "GET", "/executions");
  const list = Array.isArray(exAdmin.j) ? exAdmin.j : exAdmin.j?.items || exAdmin.j?.data || [];
  const mine = list.filter((e) => ctx.routes.includes(e.routeId ?? e.route?.id));
  const openAll = await prisma.execution.findMany({ where: { routeId: { in: ctx.routes }, status: { in: ["PENDING", "OVERDUE"] } } });
  check("Cada ruta tiene su actividad abierta", openAll.length === 3 && mine.length >= 2, `abiertas ${openAll.length}, en la lista del mes ${mine.length}`);
  const late = mine.find((e) => (e.routeId ?? e.route?.id) === ctx.routes[0]);
  if (!late) throw new Error("sin actividad de la ruta vencida");
  check("La actividad de la ruta vencida aparece como atrasada", /OVERDUE|Atrasad|vencid/i.test(JSON.stringify([late?.status, late?.computedStatus, late?.statusUi, late?.uiStatus])), JSON.stringify(late).slice(0, 300));
  const exTech = await call(tec, "GET", "/executions");
  const techList = Array.isArray(exTech.j) ? exTech.j : exTech.j?.items || exTech.j?.data || [];
  check("El técnico ve sus actividades", techList.length >= 2, `ve ${techList.length}`);
  const future = openAll.find((e) => e.routeId === ctx.routes[2]);

  // ── 6. Ejecutar como técnico: inventario, siguiente fecha, historial ──
  const stockBefore = (await prisma.lubricant.findUnique({ where: { id: ctx.greaseId } })).stock;
  const done = await call(tec, "PATCH", `/executions/${late.id}/complete`, { condition: "REGULAR", observations: "Grasera 2 con fuga leve", usedQuantity: 50 });
  const stockAfter = (await prisma.lubricant.findUnique({ where: { id: ctx.greaseId } })).stock;
  check("Completar descuenta 50 g × 4 puntos = 0.2 kg", Math.abs(stockBefore - stockAfter - 0.2) < 0.001, `antes ${stockBefore} después ${stockAfter} (${JSON.stringify(done.j).slice(0, 160)})`);
  const route1 = await prisma.route.findUnique({ where: { id: ctx.routes[0] } });
  check("La ruta semanal reprograma al mismo día de la semana, en el futuro", route1.nextDate && route1.nextDate.toISOString().slice(0, 10) > today && ((route1.nextDate.getUTCDay() + 6) % 7) + 1 === isoDow, String(route1.nextDate));
  const openR1 = await prisma.execution.count({ where: { routeId: ctx.routes[0], status: { in: ["PENDING", "OVERDUE"] } } });
  check("Queda exactamente 1 actividad abierta para la ruta", openR1 === 1, `abiertas ${openR1}`);
  const again = await call(tec, "PATCH", `/executions/${late.id}/complete`, { condition: "REGULAR", usedQuantity: 50 }, { expect: [200, 400] });
  const stockAgain = (await prisma.lubricant.findUnique({ where: { id: ctx.greaseId } })).stock;
  check("Completar dos veces no descuenta dos veces", Math.abs(stockAgain - stockAfter) < 0.001, `status ${again.s}`);
  await call(tec, "PATCH", `/executions/${future.id}/complete`, { condition: "BUENO", usedQuantity: 20 }, { expect: 400 });
  check("No deja completar una actividad futura", results.at(-1).status === 400, `status ${results.at(-1).status}`);

  // ── 7. Supervisor: reprogramar, actividad manual, emergente, reporte de condición ──
  const today2 = mine.find((e) => (e.routeId ?? e.route?.id) === ctx.routes[1]);
  await call(sup, "PATCH", `/executions/${today2.id}/reschedule`, { scheduledAt: addDays(today, 2), reason: "Paro de línea programado" });
  const manual = await call(sup, "POST", "/executions", { manualTitle: "E2E Revisión de nivel", equipmentId: eqs[1], scheduledAt: today, technicianId: ctx.techId }, { expect: 201 });
  check("Actividad manual creada", manual.j?.id, JSON.stringify(manual.j).slice(0, 160));
  await call(tec, "POST", "/emergency-activities", { equipmentId: eqs[2], emergencyReason: "Ruido anormal en rodamiento", executedAt: new Date().toISOString(), lubricantId: ctx.greaseId, quantity: 30, unit: "g", condition: "MALO", observations: "Se lubricó de emergencia" }, { expect: [200, 201] });
  const cr = await call(tec, "POST", "/condition-reports", { equipmentId: eqs[0], condition: "CRITICO", category: "FUGA", description: "Fuga de aceite en sello", detectedAt: today }, { expect: [200, 201] });
  ctx.reportId = cr.j?.id ?? cr.j?.item?.id ?? cr.j?.report?.id;
  check("Reporte de condición creado", ctx.reportId, JSON.stringify(cr.j).slice(0, 200));
  if (ctx.reportId) {
    const corr = await call(sup, "POST", `/condition-reports/${ctx.reportId}/corrective-execution`, { scheduledAt: today, technicianId: ctx.techId, instructions: "Cambiar sello" }, { expect: [200, 201] });
    ctx.corrId = corr.j?.execution?.id ?? corr.j?.item?.id ?? corr.j?.id ?? corr.j?.correctiveExecution?.id;
    if (ctx.corrId) {
      await call(tec, "PATCH", `/executions/${ctx.corrId}/complete`, { condition: "BUENO", observations: "Sello cambiado" });
      const rep = await prisma.conditionReport.findUnique({ where: { id: ctx.reportId } });
      check("Al completar la correctiva el reporte queda resuelto", rep?.status === "RESOLVED", rep?.status);
    } else check("Correctiva creada", false, JSON.stringify(corr.j).slice(0, 200));
  }

  // ── 8. Inventario: entrada, orden de compra completa ──
  await call(admin, "POST", `/lubricants/${ctx.oilId}/movements`, { type: "IN", quantity: 5, reason: "Compra", reference: "Factura 123" }, { expect: [200, 201] });
  const po = await call(sup, "POST", "/purchase-orders", { notes: "E2E", items: [{ lubricantId: ctx.oilId, requestedQty: 20, unit: "L", unitCost: 90 }] }, { expect: 201 });
  ctx.poId = po.j?.id ?? po.j?.item?.id ?? po.j?.order?.id;
  if (ctx.poId) {
    await call(sup, "PATCH", `/purchase-orders/${ctx.poId}/request`, {});
    await call(admin, "PATCH", `/purchase-orders/${ctx.poId}/approve`, {});
    const before = (await prisma.lubricant.findUnique({ where: { id: ctx.oilId } })).stock;
    await call(sup, "PATCH", `/purchase-orders/${ctx.poId}/receive`, {});
    const after = (await prisma.lubricant.findUnique({ where: { id: ctx.oilId } })).stock;
    check("Recibir la orden de compra suma 20 L", Math.abs(after - before - 20) < 0.001, `antes ${before} después ${after}`);
  } else check("Orden de compra creada", false, JSON.stringify(po.j).slice(0, 200));

  // ── 9. Carta de lubricación y QR ──
  await call(admin, "GET", `/lubrication-cards/${eqs[0]}`);
  await call(admin, "GET", `/equipment/${eqs[0]}/qr`);

  // ── 10. Orden preventiva (OLP) con todas las rutas del equipo 2 ──
  const olp = await call(sup, "POST", "/preventive-orders", { equipmentId: eqs[1], scheduledDate: today, allRoutes: true, assignedTo: ctx.techId, release: true }, { expect: 201 });
  if (olp.j?.id) {
    const all = await call(tec, "POST", `/preventive-orders/${olp.j.id}/items/complete-all`, { condition: "BUENO" });
    check("OLP: completar todas ejecuta la ruta del equipo", all.j?.completed === 1 && all.j?.orderStatus === "COMPLETED", JSON.stringify(all.j).slice(0, 200));
    await call(tec, "PUT", `/preventive-orders/${olp.j.id}/complete`, { signatureImage: "data:image/png;base64,iVBORw0KGgo=" });
  }

  // ── 11. Plan de acción: de planta y general ──
  const ap = await call(admin, "POST", "/action-plan", { category: "SAFETY", title: "E2E Guardas en transportador", dueDate: addDays(today, 7), ownerUserId: ctx.supId }, { expect: 201 });
  if (ap.j?.item?.id) await call(sup, "POST", `/action-plan/${ap.j.item.id}/progress`, { progress: 50, comment: "Medidas tomadas" });
  const apg = await call(sup, "POST", "/action-plan", { category: "AUDIT", title: "E2E Auditoría general", dueDate: addDays(today, 3), plantId: "general" }, { expect: 201 });
  check("Pendiente general queda sin planta", apg.j?.item && apg.j.item.plantId === null, JSON.stringify(apg.j).slice(0, 200));
  const ms = await call(sup, "GET", "/action-plan/my-summary");
  check("Mis pendientes del supervisor: planta + general", ms.j?.total === 2 && ms.j?.byPlant?.some((p) => p.plantId === null), JSON.stringify(ms.j?.byPlant));

  // ── 12. Tableros, análisis, historial, exportación, notificaciones, IA ──
  for (const [who, path] of [
    [admin, "/dashboard/summary"], [admin, "/dashboard/alerts"], [admin, "/dashboard/alerts/predictive"], [admin, "/dashboard/priority-queue"],
    [admin, "/dashboard/plants-overview"], [sup, "/dashboard/plants-overview"], [admin, "/dashboard/activities/monthly"], [tec, "/dashboard/activities/monthly/me"],
    [admin, "/alerts/technician-overload"], [admin, "/analysis/overview?period=month"], [admin, `/analysis/monthly-report?month=${today.slice(0, 7)}`],
    [admin, "/history/executions?limit=20"], [admin, "/history/lubricant-movements?limit=20"], [admin, "/export/catalog"],
    [admin, "/notifications"], [sup, "/notifications"], [tec, "/notifications"], [admin, "/settings"], [admin, "/settings/overdue-reminder/preview"],
    [admin, "/users"], [admin, "/technicians"], [admin, "/audit-log"], [admin, "/ai/summary?period=" + today.slice(0, 7)],
    [admin, "/analytics/summary"], [admin, "/condition-reports"], [admin, "/purchase-orders"], [admin, "/preventive-orders"],
  ]) await call(who, "GET", path);
  await call(sup, "POST", "/ai/chat", { messages: [{ role: "user", content: "¿Qué toca hoy?" }] });
  const sent = await call(admin, "POST", "/settings/overdue-reminder/send", {});
  check("Recordatorio de atrasadas se puede enviar", sent.s === 200, JSON.stringify(sent.j));
  const tn = await prisma.notification.count({ where: { userId: ctx.techUserId } });
  check("El técnico tiene notificaciones (asignación/recordatorio)", tn > 0, `notificaciones ${tn}`);

  // ── 12b. Resto de módulos ──
  for (const [who, path] of [
    [admin, `/equipment/${ctx.eqs[0]}/tech`], [admin, `/lubrication-cards/${ctx.eqs[0]}/sync-preview`], [admin, "/notifications/count"], [admin, "/oil-samples"],
    [admin, "/export/xlsx"], [admin, "/export/pdf"], [admin, "/import/template"], [admin, "/history/executions/export"], [admin, "/plants"], [admin, "/plants/current"],
    [admin, "/users/options"], [admin, `/executions/${today2.id}/reschedules`], [admin, "/equipment/move-targets"], [sup, "/technicians/other-plants"],
    [admin, "/integrations"], [admin, "/webhooks"], [tec, "/dashboard/summary"], [tec, "/lubricants/available-for-execution"], [admin, "/routes"], [admin, `/routes/${ctx.routes[0]}`],
  ]) await call(who, "GET", path);
  await call(admin, "POST", `/lubrication-cards/${ctx.eqs[0]}/sync-from-routes`, {}, { expect: [200, 201] });
  const card = await call(admin, "GET", `/lubrication-cards/${ctx.eqs[0]}`);
  check("La carta de lubricación carga los puntos de la ruta", (card.j?.points || card.j?.card?.points || []).length >= 1, JSON.stringify(card.j).slice(0, 200));
  await call(admin, "PATCH", "/settings", { overdueReminderHour: 8 });
  await call(admin, "PATCH", "/notifications/read-all", {});
  await call(admin, "PUT", "/executions/check-overdue", {});
  await call(admin, "POST", `/users/${ctx.techUserId}/password`, { password: "OtraClave123" });

  // ── 13. Aislamiento entre clientes ──
  const leak1 = await call(admin, "GET", "/equipment", null, { plant: 1, expect: 403 });
  const leak2 = await call(admin, "PATCH", "/users/1", { name: "x" }, { expect: 404 });
  const leak3 = await call(admin, "GET", "/owner/overview", null, { expect: 404 });
  check("Admin del cliente no ve otras plantas, ni al dueño, ni la consola", leak1.s === 403 && leak2.s === 404 && leak3.s === 404, `${leak1.s}/${leak2.s}/${leak3.s}`);

  // ── 14. Análisis cuadra con lo ejecutado ──
  const ov = await call(admin, "GET", "/analysis/overview?period=month");
  check("Análisis cuenta las ejecuciones del mes", (ov.j?.executed?.total ?? 0) >= 3, JSON.stringify(ov.j?.executed));
} catch (e) {
  results.push({ ok: false, who: "script", path: "excepción", status: "ERR", err: e.stack?.slice(0, 400) });
} finally {
  // ── Limpieza ──
  try {
    if (ctx.plantId) {
      const pid = ctx.plantId;
      await prisma.actionItem.deleteMany({ where: { OR: [{ plantId: pid }, { title: { startsWith: "E2E" } }] } });
      const ex = (await prisma.execution.findMany({ where: { plantId: pid }, select: { id: true } })).map((x) => x.id);
      await prisma.lubricantMovement.deleteMany({ where: { OR: [{ executionId: { in: ex } }, { lubricant: { plantId: pid } }] } });
      await prisma.plant.delete({ where: { id: pid } }).catch(async (e) => {
        console.log("borrado en cascada falló, se intenta por partes:", e.message.slice(0, 200));
      });
    }
    const ids = [ctx.adminId, ctx.techUserId, ctx.supId].filter(Boolean);
    if (ids.length) {
      await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
      await prisma.auditLog.deleteMany({ where: { userId: { in: ids } } }).catch(() => {});
      await prisma.userPlant.deleteMany({ where: { userId: { in: ids } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } }).catch((e) => console.log("usuarios:", e.message.slice(0, 200)));
    }
  } catch (e) {
    console.log("limpieza:", e.message);
  }
  const bad = results.filter((r) => !r.ok);
  const slow = results.filter((r) => r.ms > 3000).map((r) => `${r.method} ${r.path} ${r.ms}ms`);
  console.log(`\nLlamadas/validaciones: ${results.length} · fallas: ${bad.length}`);
  for (const b of bad) console.log(` ✗ [${b.who}] ${b.method} ${b.path} → ${b.status} ${b.err || ""}`);
  if (slow.length) console.log("Lentas (>3 s):", slow.join(" · "));
  console.log("limpieza:", JSON.stringify(ctx));
  await prisma.$disconnect();
}
