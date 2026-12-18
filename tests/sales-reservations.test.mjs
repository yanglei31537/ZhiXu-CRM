import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
const { parseSalesReservationsQuery: parse, salesReservationLike } = await import("../lib/sales-reservations-input.ts");
const { reservationQuantities, reservationQuantityUnits, reservationQuantityString, SALES_RESERVATION_STATUS_LABELS } = await import("../lib/sales-reservations-model.ts");
const { getSalesReservations } = await import("../lib/sales-reservations-service.ts");
const query = extra => parse(new URLSearchParams({ companyId: "7", ...extra }));
const permissions = ["orders.read", "inventory.read"];

test("reservation list has explicit bounded filters and pagination", () => {
  assert.deepEqual(query(), { companyId: 7, id: null, section: "", page: 1, pageSize: 20, filters: { q: "", orderId: null, orderItemId: null, warehouseId: null, productId: null, status: "" } });
  assert.equal(query({ page: "1000000", pageSize: "100" }).page, 1000000);
});
test("all identity and page inputs fail closed on invalid, unsafe or non-int4 values", () => {
  for (const key of ["companyId", "id", "orderId", "orderItemId", "warehouseId", "productId"]) for (const value of ["", "0", "01", "-1", "1e3", "1.1", "2147483648", "9007199254740992"]) assert.throws(() => query({ [key]: value }), e => e.status === 400);
  for (const extra of [{ page: "1000001" }, { page: "0" }, { pageSize: "0" }, { pageSize: "101" }, { pageSize: "5000" }]) assert.throws(() => query(extra));
});
test("unknown or duplicated keys never silently widen the reservation query", () => {
  for (const suffix of ["&companyId=8", "&status=active&status=released", "&action=release_stock", "&dateFrom=2016-01-01", "&warehouse=3", "&q=A&q=B", "&quantity=1"]) assert.throws(() => parse(new URLSearchParams(`companyId=7${suffix}`)));
});
test("exact headers and separate event pages cannot be combined with list filters", () => {
  assert.equal(query({ id: "1" }).id, 1);
  assert.equal(query({ id: "1", section: "events", page: "2", pageSize: "50" }).section, "events");
  for (const extra of [{ id: "1", page: "1" }, { id: "1", q: "" }, { id: "1", orderId: "2" }, { section: "events" }, { id: "1", section: "" }, { id: "1", section: "all" }, { id: "1", section: "events", status: "active" }]) assert.throws(() => query(extra));
});
test("literal search preserves percent underscore slash and rejects control characters before trimming", () => {
  assert.equal(salesReservationLike("A%_\\B"), "%A\\%\\_\\\\B%");
  assert.equal(query({ q: "  原商品  " }).filters.q, "原商品");
  for (const q of ["x".repeat(121), "\n", "\u0000A", "\u007f"]) assert.throws(() => query({ q }));
});
for (const [released, consumed, status] of [["0", "0", "active"], ["1", "0", "partial"], ["0", "1", "partial"], ["2", "3", "partial"], ["10", "0", "released"], ["0", "10", "consumed"], ["4", "6", "closed"]]) test(`mutually exclusive status ${status} for release ${released} and consume ${consumed}`, () => {
  const value = reservationQuantities("10", released, consumed);
  assert.equal(value.status, status); assert.equal(query({ status }).filters.status, status);
  assert.ok(SALES_RESERVATION_STATUS_LABELS[status]);
});
test("exact six-place quantities do not lose a micro-unit beyond JS safe integer range", () => {
  const value = reservationQuantities("90071992547409.999999", "0.000001", "90071992547409.999997");
  assert.equal(value.remainingQuantity, "0.000001");
  assert.equal(reservationQuantityString(reservationQuantityUnits("000123.45")), "123.450000");
  for (const value of [1, "1.0000001", "1e6", "-1", "NaN", "Infinity", ".1", " 1", ""]) assert.throws(() => reservationQuantityUnits(value));
  for (const values of [["0", "0", "0"], ["1", "1", "0.000001"], ["1", "0", "2"]]) assert.throws(() => reservationQuantities(...values));
});
test("historical cancellation and returns are not invented reservation states", () => {
  for (const status of ["cancelled", "returned", "shipped", "expired", "all"]) assert.throws(() => query({ status }));
});

function fakeDb({ ready = true, row, rows = [], count = 0, foreign = false, events = [] } = {}) {
  const calls = [];
  const db = { transaction: async fn => fn(db), prepare(sql) {
    let values = []; const statement = { bind(...input) { values = input; return statement; }, async run() { calls.push({ sql, values }); return {}; }, async first() {
      calls.push({ sql, values });
      if (sql.includes("to_regclass")) return { ready };
      if (sql.startsWith("SELECT id FROM")) return foreign ? null : { id: 1 };
      if (sql.includes("COUNT(*)::integer AS total FROM filtered")) return { total: count };
      return row ?? null;
    }, async all() { calls.push({ sql, values }); return { results: sql.includes("all_events AS MATERIALIZED") ? events : rows }; } }; return statement;
  } };
  return { db, calls };
}
const row = { id: 9, company_id: 7, order_id: 10, order_item_id: 11, order_number: "SO-10", order_line_number: 3,
  customer_id: 12, customer_name: "当前客户", warehouse_id: 13, warehouse_code: "W-13", warehouse_name: "当前仓库", warehouse_status: "archived",
  product_id: 14, balance_id: 15, batch_number: "B-1", product_code: "ORIGINAL", product_name: "原快照名", unit: "个",
  current_product_code: "CURRENT", current_product_name: "当前名", current_product_unit: "个", current_product_status: "inactive",
  quantity: "10.000000", released_quantity: "2.000000", consumed_quantity: "3.000000", status: "partial", event_count: 27, last_event_id: 41,
  reason: "测试预占说明", request_id: "reservation-9", actor_user_id: 1, created_by: "当前操作人", created_at: "2026-01-01 00:00:00+00" };
test("dual read permissions are checked before any DB transaction or schema probe", async () => {
  const db = { transaction() { throw new Error("must not query"); } };
  for (const p of [[], ["orders.read"], ["inventory.read"], ["inventory.write", "orders.write"], ["reports.read"]]) await assert.rejects(getSalesReservations(db, query(), p), e => e.status === 403);
});
test("old schema returns explicit upgrade requirement without interpreting missing rows as empty", async () => {
  const h = fakeDb({ ready: false }); await assert.rejects(getSalesReservations(h.db, query(), permissions), e => e.status === 409 && e.code === "sales_reservation_upgrade_required");
  assert.equal(h.calls.length, 3);
});
test("header preserves product snapshot alongside explicitly named current references and no financial fields", async () => {
  const h = fakeDb({ row }), result = await getSalesReservations(h.db, query({ id: "9" }), permissions);
  assert.equal(result.reservation.remainingQuantity, "5.000000"); assert.equal(result.reservation.lastEventId, 41);
  assert.equal(result.reservation.productName, "原快照名"); assert.equal(result.reservation.currentProductName, "当前名");
  assert.equal("events" in result.reservation, false); assert.equal("unitCost" in result.reservation, false);
  assert.match(h.calls[0].sql, /REPEATABLE READ READ ONLY/);
});
test("missing or foreign exact ids fail while empty list page one remains valid", async () => {
  await assert.rejects(getSalesReservations(fakeDb().db, query({ id: "9" }), permissions), e => e.status === 404);
  await assert.rejects(getSalesReservations(fakeDb({ foreign: true }).db, query({ productId: "9" }), permissions), e => e.status === 404);
  const result = await getSalesReservations(fakeDb().db, query(), permissions); assert.equal(result.total, 0); assert.deepEqual(result.rows, []);
  await assert.rejects(getSalesReservations(fakeDb().db, query({ page: "2" }), permissions), e => e.code === "sales_reservations_page_out_of_range");
});
test("status filtering sees complete per-reservation events before pagination and binds literal search", async () => {
  const h = fakeDb({ rows: [row], count: 1 }); const result = await getSalesReservations(h.db, query({ status: "partial", q: "A%_" }), permissions);
  assert.equal(result.rows[0].remainingQuantity, "5.000000");
  const sql = h.calls.at(-1); assert.match(sql.sql, /SUM\(e.quantity\).*FILTER/); assert.match(sql.sql, /e.company_id=r.company_id AND e.reservation_id=r.id/);
  assert.ok(sql.sql.indexOf("totals ON true") < sql.sql.indexOf("filtered AS"));
  assert.match(sql.sql, /ORDER BY filtered.created_at DESC,filtered.id DESC LIMIT \? OFFSET \?/);
  assert.ok(sql.values.includes("%A\\%\\_%")); assert.equal(sql.values.at(-2), 20);
});
test("event pagination retains full-timeline running quantities and genuine source identities", async () => {
  const event = { id: 40, reservation_id: 9, event_type: "consume", quantity: "3.000000", original_quantity: "10.000000", released_after: "2.000000", consumed_after: "3.000000",
    reason: "发货消耗", request_id: "shipment-40", actor_user_id: 1, created_by: "用户", created_at: "2026-01-02", shipment_line_id: 101, shipment_id: 100, inventory_document_id: 200, inventory_document_line_id: 201, movement_id: 300, movement_count: 1, document_number: "SOI-200", shipment_business_date: "2026-01-01" };
  const h = fakeDb({ row, events: [event] }), result = await getSalesReservations(h.db, query({ id: "9", section: "events", page: "2" }), permissions);
  assert.equal(result.lastEventId, 41); assert.equal(result.events[0].remainingQuantityAfter, "5.000000"); assert.equal(result.events[0].shipmentLineId, 101); assert.equal(result.events[0].movementId, 300);
  const sql = h.calls.at(-1).sql; assert.ok(sql.indexOf("ROWS UNBOUNDED PRECEDING") < sql.indexOf("LIMIT ? OFFSET ?")); assert.match(sql, /s.warehouse_id=r.warehouse_id/); assert.match(sql, /sl.company_id=e.company_id/);
  for (const overrides of [{ movement_count: 2 }, { shipment_id: null }, { event_type: "release" }, { document_number: null }, { shipment_business_date: null }, { quantity: "0.000000" }]) await assert.rejects(getSalesReservations(fakeDb({ row, events: [{ ...event, ...overrides }] }).db, query({ id: "9", section: "events" }), permissions), e => e.code === "sales_reservation_data_inconsistent");
});
test("corrupt cumulative quantities never render a fake released or negative balance", async () => {
  await assert.rejects(getSalesReservations(fakeDb({ row: { ...row, consumed_quantity: "9.000000" } }).db, query({ id: "9" }), permissions), e => e.status === 409);
});
test("real HTTP handler checks both permissions before querying reservation data and always disables caching", async () => {
  const source = await readFile(new URL("../lib/sales-reservations-http.ts", import.meta.url), "utf8");
  let calls = 0, scope, p = ["orders.read"], allowed = true;
  class AuthError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
  const exports = {}, deps = {
    "../db/runtime": { ensureDatabase: async () => { calls++; return {}; }, jsonError: e => Response.json({ error: e.message, code: e.code }, { status: e.status ?? 500 }) },
    "./auth": { AuthError, requireCompanyPermission: async (_req, companyId, permission) => { scope = [companyId, permission]; if (!allowed) throw new AuthError("拒绝", 403, "company_access_denied"); return { permissions: p }; } },
    "./enterprise-api-security": { noStore: response => { response.headers.set("Cache-Control", "no-store"); return response; } },
    "./sales-reservations-input": { parseSalesReservationsQuery: parse }, "./sales-reservations-service": { getSalesReservations: async () => ({ companyId: 7, rows: [] }) },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports, URL, Response, require: name => deps[name] });
  const req = new Request("http://localhost/api/sales-reservations?companyId=7");
  let result = await exports.salesReservationsGet(req); assert.equal(result.status, 403); assert.equal(calls, 0); assert.equal(result.headers.get("Cache-Control"), "no-store"); assert.deepEqual(scope, [7, "orders.read"]);
  p = permissions; result = await exports.salesReservationsGet(req); assert.equal(result.status, 200); assert.equal(calls, 1);
  allowed = false; result = await exports.salesReservationsGet(req); assert.equal(result.status, 403); assert.equal(calls, 1);
  const route = await readFile(new URL("../app/api/sales-reservations/route.ts", import.meta.url), "utf8"); assert.match(route, /salesReservationsGet as GET/); assert.doesNotMatch(route, /POST|PATCH|DELETE/);
});
