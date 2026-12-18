import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
const { parseWarehouseLocationsReadQuery: parse, getWarehouseLocations: get, mapWarehouseLocationRow: map } = await import("../lib/warehouse-locations-read.ts");
const permissions = ["inventory.read"];
const query = (extra = {}) => parse(new URLSearchParams({ companyId: "7", ...extra }));
const node = { id: 3, company_id: 7, warehouse_id: 1, warehouse_code: "WH", warehouse_name: "仓库", warehouse_status: "active", parent_id: 2, kind: "bin", code: "B", name: "货位", status: "active", notes: "说明", sort_order: 0, revision: 4, custom_values: { custom_rank: "优先" }, created_by_user_id: 1, updated_by_user_id: 2, created_by: "初建人", updated_by: "修改人", created_at: "2026-11-01 12:00:00+08", updated_at: "2026-11-02 12:00:00+08", parent_id_actual: 2, parent_code: "R", parent_name: "货架", parent_kind: "rack", parent_status: "active", grandparent_id: 1, grandparent_id_actual: 1, grandparent_code: "Z", grandparent_name: "货区", grandparent_kind: "zone", grandparent_status: "active", ancestor_overflow: null, direct_child_count: 0 };
function fake({ ready = true, total = 1, rows = [node], exact = node, reference = true, warehouseStatus = "active" } = {}) {
  const calls = [], db = { transaction: async fn => fn(db), prepare(sql) { let values = []; const statement = { bind(...v) { values = v; return statement; }, async run() { calls.push({ sql, values }); }, async first() {
    calls.push({ sql, values });
    if (sql.includes("to_regclass")) return { ready };
    if (sql.includes("COUNT(*)::integer AS total")) return { total };
    if (sql.startsWith("SELECT status FROM warehouses")) return reference ? { status: warehouseStatus } : null;
    if (sql.startsWith("SELECT id FROM warehouse_locations")) return reference ? { id: 2 } : null;
    return exact;
  }, async all() { calls.push({ sql, values }); return { results: rows }; } }; return statement; } };
  return { db, calls };
}

test("all location query modes are explicit and bounded, root is not absence of a filter", () => {
  assert.equal(query().mode, "list"); assert.equal(query().filters.parentId, null);
  assert.equal(query({ warehouseId: "1", parentId: "0" }).filters.parentId, 0);
  assert.equal(query({ mode: "children", warehouseId: "1", parentId: "0" }).filters.includeDescendants, false);
  assert.equal(query({ mode: "parents", warehouseId: "1", kind: "bin" }).filters.kind, "bin");
  assert.equal(query({ mode: "history", id: "3", page: "2", pageSize: "100" }).page, 2);
});
test("unsafe identifiers, unknown/duplicate filters and mixed modes fail closed", () => {
  for (const key of ["companyId", "warehouseId", "parentId"]) for (const value of ["01", "-1", "1.1", "1e3", "2147483648", "9007199254740992", ""]) assert.throws(() => query({ [key]: value }));
  for (const suffix of ["&companyId=8", "&q=A&q=B", "&action=create", "&stock=true", "&quantity=1"]) assert.throws(() => parse(new URLSearchParams(`companyId=7${suffix}`)));
  for (const options of [{ mode: "unknown" }, { mode: "detail" }, { mode: "detail", id: "3", q: "" }, { mode: "history", id: "3", status: "" }, { mode: "warehouses", kind: "bin" }, { mode: "children", warehouseId: "1" }, { mode: "parents", warehouseId: "1" }, { parentId: "0" }, { includeDescendants: "1" }, { warehouseId: "1", parentId: "0", includeDescendants: "true" }, { page: "1000001" }, { pageSize: "500" }]) assert.throws(() => query(options));
});
test("raw control characters are rejected, literal percent/underscore search is preserved", () => {
  for (const q of ["\n", "x\u0000", "\u007f", "x".repeat(121)]) assert.throws(() => query({ q }));
  assert.equal(query({ q: "  货位%_  " }).filters.q, "货位%_");
});
test("read permission precedes every schema probe and transaction", async () => {
  for (const p of [[], ["inventory.write"], ["reports.read"], ["orders.read"]]) await assert.rejects(get({ transaction() { assert.fail("no DB read"); } }, query(), p), e => e.status === 403);
});
test("unregistered schema is an explicit upgrade conflict, never an empty success", async () => {
  const h = fake({ ready: false }); await assert.rejects(get(h.db, query(), permissions), e => e.status === 409 && e.code === "warehouse_locations_upgrade_required"); assert.equal(h.calls.length, 3);
});
test("path is real same-warehouse hierarchy including self, and never a stock position quantity", async () => {
  const result = await map(node); assert.deepEqual(result.path.map(p => p.kind), ["zone", "rack", "bin"]); assert.equal(result.effectiveActive, true); assert.equal(result.directChildCount, 0); assert.equal(result.hasChildren, false);
  assert.equal(result.quantity, undefined); assert.equal(result.quantityOnHand, undefined); assert.equal(result.availableQuantity, undefined);
  assert.equal((await map({ ...node, warehouse_status: "archived" })).effectiveActive, false);
  assert.equal((await map({ ...node, grandparent_status: "archived" })).effectiveActive, false);
  const rootBin = { ...node, parent_id: null, parent_id_actual: null, grandparent_id: null, grandparent_id_actual: null }; assert.deepEqual((await map(rootBin)).path.map(p => p.kind), ["bin"]);
  const zoneBin = { ...node, parent_kind: "zone", grandparent_id: null, grandparent_id_actual: null }; assert.deepEqual((await map(zoneBin)).path.map(p => p.kind), ["zone", "bin"]);
});
test("broken missing/foreign parents, cycles and extra depth are rejected rather than fabricated", async () => {
  for (const changes of [{ parent_id_actual: null }, { grandparent_id_actual: null }, { ancestor_overflow: 9 }, { parent_id: 3, parent_id_actual: 3 }, { kind: "zone" }, { parent_kind: "bin" }, { grandparent_kind: "rack" }, { sort_order: -1 }, { direct_child_count: -1 }]) await assert.rejects(map({ ...node, ...changes }), e => e.code === "warehouse_location_data_inconsistent");
});
test("children and descendants use bound parent identity and literal search with no recursive unbounded tree", async () => {
  const h = fake(); const result = await get(h.db, query({ warehouseId: "1", parentId: "1", includeDescendants: "1", q: "%_" }), permissions);
  assert.equal(result.mode, "list"); assert.equal(result.basis, "location_master_data_only");
  assert.match(h.calls[0].sql, /REPEATABLE READ READ ONLY/);
  const sql = h.calls.at(-1); assert.match(sql.sql, /n\.parent_id=\? OR p\.parent_id=\?/); assert.match(sql.sql, /strpos\(lower\(n\.code\)/); assert.ok(sql.values.includes("%_")); assert.doesNotMatch(sql.sql, /inventory_balances|inventory_movements|WITH RECURSIVE/);
});
test("warehouse roots include all children or all descendants only when explicitly requested", async () => {
  const direct = fake(); await get(direct.db, query({ mode: "children", warehouseId: "1", parentId: "0" }), permissions); assert.match(direct.calls.at(-1).sql, /n\.parent_id IS NULL/);
  const all = fake(); await get(all.db, query({ warehouseId: "1", parentId: "0", includeDescendants: "1" }), permissions); assert.doesNotMatch(all.calls.at(-1).sql, /n\.parent_id IS NULL/);
});
test("foreign warehouse, parent and exact locations fail without widening the list", async () => {
  await assert.rejects(get(fake({ reference: false }).db, query({ warehouseId: "1" }), permissions), e => e.status === 404);
  await assert.rejects(get(fake({ exact: null }).db, query({ mode: "detail", id: "3" }), permissions), e => e.status === 404);
});
test("parent choices reflect target kind and current effective status, including root-bin support", async () => {
  const h = fake({ rows: [] }); const bins = await get(h.db, query({ mode: "parents", warehouseId: "1", kind: "bin" }), permissions);
  assert.equal(bins.rootAllowed, true); assert.match(h.calls.at(-1).sql, /n\.kind IN \('zone','rack'\)/);
  const rack = await get(fake({ rows: [] }).db, query({ mode: "parents", warehouseId: "1", kind: "rack" }), permissions); assert.equal(rack.rootAllowed, false);
  const archived = await get(fake({ rows: [], warehouseStatus: "archived" }).db, query({ mode: "parents", warehouseId: "1", kind: "bin" }), permissions); assert.equal(archived.rootAllowed, false);
});
test("archived warehouse candidates remain visible but cannot be used for creation", async () => {
  const rows = [{ id: 1, code: "WH1", name: "活动仓", status: "active" }, { id: 2, code: "WH2", name: "历史仓", status: "archived" }];
  const result = await get(fake({ rows, total: 2 }).db, query({ mode: "warehouses" }), permissions); assert.equal(result.rows[1].selectable, false); assert.equal(result.rows[0].selectable, true);
});
test("all paginated modes reject out-of-range pages rather than silently clamp or truncate", async () => {
  for (const options of [{}, { mode: "warehouses" }, { mode: "children", warehouseId: "1", parentId: "0" }, { mode: "parents", warehouseId: "1", kind: "bin" }, { mode: "history", id: "3" }]) await assert.rejects(get(fake({ total: 1 }).db, query({ ...options, page: "2" }), permissions), e => e.code === "warehouse_locations_page_out_of_range");
  assert.equal((await get(fake({ total: 0, rows: [] }).db, query(), permissions)).total, 0);
});
test("immutable version pages expose their own snapshot names/path, not live renamed references", async () => {
  const snapshot = await map({ ...node, revision: 2, name: "当时货位", warehouse_name: "当时仓库", updated_by: "当时操作人", custom_values: { example: "当时" } });
  const rows = [{ id: 11, revision: 2, action: "update", reason: "修改名称说明", actor_user_id: 2, request_id: "version-request-11", created_at: "2026-11-01 00:00:00+08", snapshot_json: { ...snapshot, ignoredSecret: "not returned" } }];
  const h = fake({ rows }); const result = await get(h.db, query({ mode: "history", id: "3" }), permissions);
  assert.equal(result.currentRevision, 4); assert.equal(result.rows[0].snapshot.name, "当时货位"); assert.equal(result.rows[0].snapshot.warehouseName, "当时仓库"); assert.equal(result.rows[0].actorDisplayName, "当时操作人"); assert.equal(result.rows[0].snapshot.ignoredSecret, undefined);
  assert.match(h.calls.at(-1).sql, /company_id=\? AND location_id=\?.*ORDER BY revision DESC,id DESC LIMIT \? OFFSET \?/);
});
test("corrupt, cross-company and mismatched historical snapshots cannot fall back to current details", async () => {
  const snapshot = await map(node);
  for (const bad of ["{bad", { ...snapshot, companyId: 8 }, { ...snapshot, warehouseId: 2 }, { ...snapshot, revision: 5 }, { ...snapshot, updatedByUserId: 4 }, { ...snapshot, path: [] }, { ...snapshot, kind: "zone" }]) {
    const rows = [{ id: 11, revision: 4, action: "update", reason: "说明", actor_user_id: 2, request_id: "request-11", created_at: "2026-11-01", snapshot_json: bad }];
    await assert.rejects(get(fake({ rows }).db, query({ mode: "history", id: "3" }), permissions), e => e.code === "warehouse_location_data_inconsistent");
  }
});
test("read product sources never query stock or financial balances and have only bound company scopes", async () => {
  const source = await readFile(new URL("../lib/warehouse-locations-read.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\s+(?:INTO|FROM|TABLE)?\s*(?:warehouse_|inventory_|settlement_)/i);
  assert.doesNotMatch(source, /FROM inventory_|JOIN inventory_|FROM settlement_/); assert.match(source, /p\.company_id=n\.company_id AND p\.warehouse_id=n\.warehouse_id/);
});
