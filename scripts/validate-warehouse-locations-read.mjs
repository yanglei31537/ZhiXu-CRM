/** Read-only API validation; all fixtures are built in one exact disposable database. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-warehouse-locations-read")) throw new Error("Requires --confirm-isolated-warehouse-locations-read");
const original = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(original.hostname) && original.port === "55432", "Only local development PostgreSQL 55432 is allowed");
const name = `zhixu_validation_location_read_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_location_read_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External HTTP is forbidden during isolated validation"); };
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 8 }); globalThis.__systemManagementPool = pool;
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool); globalThis.__systemManagementDatabase = db;
  const { getWarehouseLocations, parseWarehouseLocationsReadQuery: parse } = await import("../lib/warehouse-locations-read.ts");
  const { mutateWarehouseLocations } = await import("../lib/warehouse-locations-mutations.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('位置读取隔离账套','TESTCOMPANY0000001')");
  const foreignId = await insert("INSERT INTO companies(name,tax_number) VALUES ('异公司位置隔离账套','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('location-read-owner','原操作人',0)"), displayName: "原操作人" };
  const foreignActor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('location-read-foreign','异公司操作人',0)"), displayName: "异公司操作人" };
  const viewer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('location-read-viewer','查看人员',0)");
  const maintainer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('location-read-maintainer','运维人员',0)");
  await insert("INSERT INTO users(username,display_name,must_change_password,global_role) VALUES ('location-read-bootstrap','隔离初始化',0,'platform_admin')");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'viewer'),($1,$4,'maintainer'),($5,$6,'owner')", [companyId, actor.id, viewer, maintainer, foreignId, foreignActor.id]);
  const input = (extra = {}) => parse(new URLSearchParams({ companyId: String(companyId), ...extra }));
  const query = (extra = {}) => getWarehouseLocations(db, input(extra), ["inventory.read"]);
  const exact = id => query({ mode: "detail", id: String(id) });
  const ready = (await pool.query("SELECT to_regclass('public.warehouse_locations') IS NOT NULL AS ready")).rows[0].ready;
  if (!ready) {
    await assert.rejects(query(), e => e.code === "warehouse_locations_upgrade_required" && e.status === 409);
    assert.ok(process.argv.includes("--candidate-0061"), "Unregistered SQL requires --candidate-0061 inside this disposable database");
    const client = await pool.connect();
    try { await client.query("BEGIN"); await client.query(await readFile(new URL("../drizzle-postgres/0061_warehouse_locations.sql", import.meta.url), "utf8")); await client.query("COMMIT"); }
    catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    pass("unregistered schema fails explicitly before candidate SQL is applied only to this disposable database");
  }
  const { ensureDatabase } = await import("../db/runtime.ts"); await ensureDatabase();
  const warehouse = async (cid, code, label = code) => insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,$2,$3)", [cid, code, label]);
  const wh = await warehouse(companyId, "WH-ONE", "主仓库"), secondWh = await warehouse(companyId, "WH-TWO", "第二仓库"), historyWh = await warehouse(companyId, "WH-HISTORY", "历史仓库"), foreignWh = await warehouse(foreignId, "WH-ONE", "异公司仓库");
  const mutate = (payload, cid = companyId, who = actor) => mutateWarehouseLocations(db, cid, who, { companyId: cid, requestId: randomUUID(), reason: "隔离验证位置档案操作", ...payload });
  const create = async (kind, parentId, code, warehouseId = wh, extra = {}) => (await mutate({ action: "create", warehouseId, kind, parentId, code, name: code, notes: "", sortOrder: 0, customValues: {}, ...extra })).location;
  let zone = await create("zone", null, "Z-ONE"), rack = await create("rack", zone.id, "R-ONE"), bin = await create("bin", rack.id, "B-ONE");
  const rootBin = await create("bin", null, "B-ROOT"), zoneBin = await create("bin", zone.id, "B-ZONE"), secondBin = await create("bin", null, "B-ONE", secondWh);
  const foreign = (await mutate({ action: "create", warehouseId: foreignWh, kind: "bin", parentId: null, code: "B-ONE", name: "异公司同名货位" }, foreignId, foreignActor)).location;
  const detail = (await exact(bin.id)).location;
  assert.deepEqual(detail.path.map(p => p.id), [zone.id, rack.id, bin.id]); assert.equal(detail.effectiveActive, true);
  assert.deepEqual((await exact(rootBin.id)).location.path.map(p => p.kind), ["bin"]);
  assert.deepEqual((await exact(zoneBin.id)).location.path.map(p => p.kind), ["zone", "bin"]);
  assert.equal((await exact(zone.id)).location.directChildCount, 2); assert.equal((await exact(rack.id)).location.hasChildren, true);
  assert.equal(detail.quantity, undefined); assert.equal(detail.availableQuantity, undefined);
  pass("real mutations produce three-level, zone-bin and direct-bin paths without inventing inventory quantities");

  const roots = await query({ mode: "children", warehouseId: String(wh), parentId: "0" }); assert.deepEqual(roots.rows.map(n => n.id).sort((a,b) => a-b), [zone.id, rootBin.id].sort((a,b) => a-b));
  const direct = await query({ mode: "children", warehouseId: String(wh), parentId: String(zone.id) }); assert.deepEqual(direct.rows.map(n => n.id).sort((a,b) => a-b), [rack.id, zoneBin.id].sort((a,b) => a-b));
  const subtree = await query({ warehouseId: String(wh), parentId: String(zone.id), includeDescendants: "1" }); assert.deepEqual(subtree.rows.map(n => n.id).sort((a,b) => a-b), [rack.id, bin.id, zoneBin.id].sort((a,b) => a-b));
  assert.equal(subtree.rows.some(n => n.id === zone.id), false);
  pass("root, direct-child and complete descendant filters have distinct exact semantics");

  const pages = [];
  for (let n = 0; n < 125; n++) pages.push((await create("bin", null, `PAGE-${String(n).padStart(3,"0")}`, wh, { sortOrder: n % 3 })).id);
  const expected = (await pool.query("SELECT id FROM warehouse_locations WHERE company_id=$1 AND code LIKE 'PAGE-%' ORDER BY sort_order,code,id", [companyId])).rows.map(r => r.id);
  const seen = [];
  for (let page = 1; page <= 7; page++) { const result = await query({ q: "PAGE-", page: String(page) }); assert.equal(result.total, 125); seen.push(...result.rows.map(r => r.id)); }
  assert.deepEqual(seen, expected); assert.equal(new Set(seen).size, 125); assert.equal((await query({ q: "PAGE-", page: "2", pageSize: "100" })).rows.length, 25);
  await assert.rejects(query({ q: "PAGE-", page: "8" }), e => e.code === "warehouse_locations_page_out_of_range");
  pass("125 location records are genuinely paginated and completely accessible after the first 100");

  const literal = await create("bin", null, "LITERAL", wh, { name: "位置%_\\精准" });
  assert.deepEqual((await query({ q: "%_\\" })).rows.map(r => r.id), [literal.id]); assert.equal((await query({ q: "位置___" })).total, 0);
  pass("percent, underscore and backslash keywords are literal not SQL wildcard expansion");

  for (let n = 0; n < 105; n++) await warehouse(companyId, `OPTION-${String(n).padStart(3,"0")}`);
  await pool.query("UPDATE warehouses SET status='archived' WHERE company_id=$1 AND id=$2", [companyId, historyWh]);
  const allWarehouses = []; const whTotal = Number((await pool.query("SELECT count(*)::integer AS total FROM warehouses WHERE company_id=$1", [companyId])).rows[0].total);
  for (let page = 1; page <= Math.ceil(whTotal / 20); page++) { const result = await query({ mode: "warehouses", page: String(page) }); assert.equal(result.total, whTotal); allWarehouses.push(...result.rows); }
  assert.equal(new Set(allWarehouses.map(w => w.id)).size, whTotal); assert.equal(allWarehouses.find(w => w.id === historyWh).selectable, false); assert.equal(allWarehouses.some(w => w.id === foreignWh), false);
  pass("warehouse selectors include archived references, paginate beyond 100 and never include another company");

  const binParents = await query({ mode: "parents", warehouseId: String(wh), kind: "bin" }); assert.equal(binParents.rootAllowed, true); assert.deepEqual(binParents.rows.map(r => r.id).sort((a,b) => a-b), [zone.id,rack.id].sort((a,b) => a-b));
  const rackParents = await query({ mode: "parents", warehouseId: String(wh), kind: "rack" }); assert.equal(rackParents.rootAllowed, false); assert.deepEqual(rackParents.rows.map(r => r.id), [zone.id]);
  assert.equal((await query({ mode: "parents", warehouseId: String(wh), kind: "zone" })).total, 0);
  assert.equal((await query({ mode: "parents", warehouseId: String(historyWh), kind: "bin" })).rootAllowed, false);
  const inactiveZone = await create("zone", null, "Z-OFF"); await mutate({ action: "archive", id: inactiveZone.id, revision: inactiveZone.revision });
  const inactiveOption = (await query({ mode: "parents", warehouseId: String(wh), kind: "bin" })).rows.find(r => r.id === inactiveZone.id); assert.equal(inactiveOption.selectable, false); assert.equal(inactiveOption.effectiveActive, false);
  pass("parent selectors follow actual child-kind rules and distinguish visible archived choices from usable parents");

  for (const opts of [{ mode: "detail", id: String(foreign.id) }, { mode: "history", id: String(foreign.id) }, { warehouseId: String(foreignWh) }, { mode: "parents", warehouseId: String(foreignWh), kind: "bin" }, { warehouseId: String(wh), parentId: String(secondBin.id) }]) await assert.rejects(query(opts), e => e.status === 404);
  assert.equal((await query({ q: "异公司" })).total, 0);
  pass("company and warehouse identity is enforced for exact records, versions, trees and selectors");

  await pool.query("INSERT INTO custom_field_definitions(company_id,entity_type,field_key,label,data_type) VALUES ($1,'warehouse_location','location_note','位置补充','text')", [companyId]);
  for (let n = 1; n <= 25; n++) bin = (await mutate({ action: "update", id: bin.id, revision: bin.revision, parentId: bin.parentId, code: bin.code, name: `变更货位-${n}`, notes: `版本说明-${n}`, sortOrder: 0, customValues: { location_note: `原版本-${n}` } })).location;
  const beforeHistory = await query({ mode: "history", id: String(bin.id), page: "1" }); assert.equal(beforeHistory.total, 26); assert.equal(beforeHistory.currentRevision, 26); assert.equal(beforeHistory.rows.length, 20);
  const historyLast = await query({ mode: "history", id: String(bin.id), page: "2" }); assert.equal(historyLast.rows.length, 6); assert.equal(historyLast.rows.at(-1).snapshot.name, "B-ONE");
  assert.equal(beforeHistory.rows[0].snapshot.customValues.location_note, "原版本-25");
  const stored = (await pool.query("SELECT snapshot_json FROM warehouse_location_versions WHERE company_id=$1 AND location_id=$2 AND revision=26", [companyId,bin.id])).rows[0].snapshot_json;
  assert.equal(typeof stored.customValues.__zhixuProtectedV1, "string"); assert.equal(JSON.stringify(stored.customValues).includes("原版本-25"), false);
  await pool.query("UPDATE users SET display_name='当前操作人改名' WHERE id=$1", [actor.id]);
  zone = (await mutate({ action: "update", id: zone.id, revision: zone.revision, parentId: null, code: zone.code, name: "当前更名货区", notes: "", sortOrder: 0, customValues: {} })).location;
  assert.equal((await exact(bin.id)).location.path[0].name, "当前更名货区");
  const historical = await query({ mode: "history", id: String(bin.id) }); assert.equal(historical.rows[0].snapshot.path[0].name, "Z-ONE"); assert.equal(historical.rows[0].actorDisplayName, "原操作人");
  pass("26 complete versions preserve original names, actor and path while protected custom values decrypt only in authorized output");

  const request = randomUUID(); const reparentInput = { action: "update", requestId: request, id: bin.id, revision: bin.revision, parentId: null, code: bin.code, name: bin.name, notes: bin.notes, sortOrder: 0, customValues: {} };
  bin = (await mutate(reparentInput)).location; assert.equal(bin.path.length, 1); assert.equal(bin.parentId, null);
  assert.equal((await mutate(reparentInput)).replayed, true);
  const reparentHistory = await query({ mode: "history", id: String(bin.id) }); assert.equal(reparentHistory.total, 27); assert.deepEqual(reparentHistory.rows[1].snapshot.path.map(p => p.kind), ["zone","rack","bin"]);
  pass("same-warehouse parent changes retain old paths and request replay does not duplicate history");

  const tables = ["companies","warehouses","products","customers","customer_groups","suppliers","orders","order_items","purchase_orders","purchase_order_lines","purchase_receipts","purchase_receipt_lines","sales_shipments","sales_shipment_lines","inventory_documents","inventory_document_lines","inventory_movements","inventory_balances","settlement_bills","settlement_payments","settlement_return_credits","settlement_credit_allocations","cash_accounts","sales_stock_reservations","sales_stock_reservation_events","warehouse_locations","warehouse_location_versions","warehouse_location_requests"];
  const fingerprint = async () => { const result = {}; for (const table of tables) result[table] = (await pool.query(`SELECT md5(COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.id)::text,'[]')) AS value FROM ${table} t`)).rows[0].value; return result; };
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '30 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), viewerCookie = await session(viewer), maintainerCookie = await session(maintainer);
  const { GET } = await import("../app/api/warehouse-locations/route.ts");
  const req = (extra = {}, cookie = ownerCookie) => new Request(`http://localhost:3001/api/warehouse-locations?${new URLSearchParams({ companyId: String(companyId), ...extra })}`, { headers: { cookie } });
  const beforeRead = await fingerprint();
  let response = await GET(req({ mode: "detail", id: String(bin.id) })); assert.equal(response.status, 200); assert.match(response.headers.get("cache-control"), /no-store/); assert.equal((await response.json()).location.id, bin.id);
  assert.equal((await GET(req({}, viewerCookie))).status, 200); assert.equal((await GET(req({}, maintainerCookie))).status, 403);
  assert.equal((await GET(req({}, ""))).status, 401); assert.equal((await GET(req({ companyId: String(foreignId) }))).status, 403);
  assert.equal((await GET(req({ mode: "detail", id: String(foreign.id) }))).status, 404);
  for (const extra of [{ companyId: "2147483648" }, { q: "\n" }, { includeDescendants: "1" }, { mode: "history", id: String(bin.id), page: "999" }]) assert.equal((await GET(req(extra))).status, 400);
  await assert.rejects(getWarehouseLocations(db, input(), []), e => e.status === 403);
  for (const extra of [{}, { mode: "detail", id: String(bin.id) }, { mode: "history", id: String(bin.id), page: "2" }, { mode: "warehouses", page: "2" }, { mode: "parents", warehouseId: String(wh), kind: "bin" }, { mode: "children", warehouseId: String(wh), parentId: "0" }]) await query(extra);
  assert.deepEqual(await fingerprint(), beforeRead);
  pass("real HTTP enforces authentication, inventory.read, tenant and strict-query rules; all six read modes preserve 28 business-table fingerprints");

  const beforeConcurrent = await query({ q: "PAGE-" }); let committed = false;
  const interleave = { transaction: work => db.transaction(tx => work(new Proxy(tx, { get(target, property) {
    if (property !== "prepare") { const v = Reflect.get(target, property); return typeof v === "function" ? v.bind(target) : v; }
    return sql => { const statement = target.prepare(sql); if (!sql.includes("ORDER BY n.sort_order,n.code,n.id LIMIT")) return statement;
      const wrap = current => new Proxy(current, { get(prepared, method) {
        if (method === "bind") return (...values) => wrap(prepared.bind(...values));
        if (method === "all") return async (...args) => { if (!committed) { committed = true; await create("bin", null, "PAGE-CONCURRENT", wh, { sortOrder: 0 }); } return prepared.all(...args); };
        const v = Reflect.get(prepared, method); return typeof v === "function" ? v.bind(prepared) : v;
      } }); return wrap(statement);
    };
  } }))) };
  const consistent = await getWarehouseLocations(interleave, input({ q: "PAGE-" }), ["inventory.read"]); assert.ok(committed); assert.deepEqual(consistent, beforeConcurrent); assert.equal((await query({ q: "PAGE-" })).total, beforeConcurrent.total + 1);
  pass("concurrent committed inserts between count and page cannot split the read-only repeatable-read snapshot");
  assert.equal(Number((await pool.query("SELECT COUNT(*)::integer AS total FROM inventory_movements")).rows[0].total), 0);
  assert.equal(Number((await pool.query("SELECT COUNT(*)::integer AS total FROM inventory_balances")).rows[0].total), 0);
  assert.equal(Number((await pool.query("SELECT COUNT(*)::integer AS total FROM sales_stock_reservations")).rows[0].total), 0);
  assert.equal(Number((await pool.query("SELECT COUNT(*)::integer AS total FROM sales_stock_reservation_events")).rows[0].total), 0);
  assert.equal(Number((await pool.query("SELECT COUNT(*)::integer AS total FROM settlement_payments")).rows[0].total), 0);
  pass("master hierarchy construction and every read leave inventory, reservation and cash activity untouched");
} catch (error) {
  console.error(`VALIDATION FAILED ${error?.code ?? error?.name ?? "Error"}: ${error?.message ?? "unknown"}`); throw error;
} finally {
  globalThis.fetch = originalFetch;
  if (pool) await pool.end();
  delete globalThis.__systemManagementPool; delete globalThis.__systemManagementDatabase;
  if (created) { await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [name]); await admin.query(`DROP DATABASE "${name}"`); }
  await admin.end();
}
console.log(`Completed ${checks} isolated warehouse-location read checks; exact temporary database deleted; no user database writes.`);
