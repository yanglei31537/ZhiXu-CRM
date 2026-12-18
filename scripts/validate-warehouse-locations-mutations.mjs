/** All data below is synthetic and scoped to an exact random PostgreSQL database. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-warehouse-locations")) throw new Error("Requires --confirm-isolated-warehouse-locations");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local PostgreSQL 55432 is permitted");
const name = `zhixu_validation_locations_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_locations_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
const oldFetch = globalThis.fetch; globalThis.fetch = async () => { throw new Error("External network is forbidden in validation"); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 10 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const candidate = await readFile(new URL("../drizzle-postgres/0061_warehouse_locations.sql", import.meta.url), "utf8");
  if (!(await pool.query("SELECT to_regclass('public.warehouse_locations') AS t")).rows[0].t) {
    const blocker = await pool.connect(), runner = await pool.connect();
    try {
      await blocker.query("BEGIN"); await blocker.query("LOCK operation_request_fences IN ACCESS SHARE MODE"); await runner.query("BEGIN");
      await assert.rejects(runner.query(candidate), e => e.code === "P0061"); await runner.query("ROLLBACK");
      assert.equal((await runner.query("SELECT to_regclass('public.warehouse_locations') AS t")).rows[0].t, null);
      assert.ok(!(await runner.query("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname='operation_request_fences_module_check'")).rows[0].d.includes("warehouse_locations"));
      pass("busy upgrade refuses immediately and retains every pre-existing definition");
      await blocker.query("ROLLBACK"); await runner.query("BEGIN"); await runner.query(candidate); await runner.query("COMMIT");
    } finally { await blocker.query("ROLLBACK"); await runner.query("ROLLBACK"); blocker.release(); runner.release(); }
  }
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutateWarehouseLocations: mutate } = await import("../lib/warehouse-locations-mutations.ts");
  const { getWarehouseLocations, parseWarehouseLocationsReadQuery: parseRead } = await import("../lib/warehouse-locations-read.ts");
  const { lookupOperationReceipt: lookup, stopOperationRequest: stop } = await import("../lib/operation-recovery-service.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('位置合成验证','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('位置异公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('location-owner','位置操作人',0)"), displayName: "位置操作人" };
  const other = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('location-other','其他操作人',0)"), displayName: "其他操作人" };
  const operator = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('location-operator','位置录入人员',0)"), displayName: "位置录入人员" };
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'owner'),($1,$4,'operator'),($5,$2,'owner')", [companyId, actor.id, other.id, operator.id, foreignCompany]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W1','合成仓库')", [companyId]);
  const warehouse2 = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W2','第二仓库')", [companyId]);
  const foreignWarehouse = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W1','异公司仓库')", [foreignCompany]);
  const request = (action, extra = {}) => ({ companyId, action, requestId: randomUUID(), reason: "现场核对位置结构", ...extra });
  const create = (extra = {}) => request("create", { warehouseId, parentId: null, kind: "zone", code: `Z-${randomUUID()}`, name: "合成位置", ...extra });
  const run = (body, who = actor, database = db) => mutate(database, body.companyId, who, body);
  const read = params => getWarehouseLocations(db, parseRead(new URLSearchParams({ companyId: String(companyId), ...params })), ["inventory.read"]);
  const update = (location, extra = {}) => request("update", { id: location.id, revision: location.revision, parentId: location.parentId, code: location.code, name: location.name, notes: location.notes, sortOrder: location.sortOrder, customValues: {}, ...extra });
  const status = (action, l) => request(action, { id: l.id, revision: l.revision });
  const identity = (body, cid = companyId) => ({ companyId: cid, module: "warehouse_locations", requestId: body.requestId });
  const sqlRejected = async (sql, params = [], code = "23514") => {
    const client = await pool.connect(); try { await client.query("BEGIN"); await assert.rejects((async () => { await client.query(sql, params); await client.query("SET CONSTRAINTS ALL IMMEDIATE"); })(), e => e.code === code); }
    finally { await client.query("ROLLBACK"); client.release(); }
  };
  const businessCounts = async () => Object.fromEntries(await Promise.all(["inventory_balances", "inventory_documents", "inventory_document_lines", "inventory_movements", "sales_stock_reservations", "settlement_payments", "settlement_bills", "invoice_requests"].map(async table => [table, (await pool.query(`SELECT count(*)::integer AS n FROM ${table}`)).rows[0].n])));
  const beforeBusiness = await businessCounts();
  const originalBody = create({ code: " zone-a " });
  let zone = (await run(originalBody)).location;
  const zone2 = (await run(create({ code: "ZONE-B" }))).location;
  let rack = (await run(create({ kind: "rack", parentId: zone.id, code: "RACK-A" }))).location;
  let bin = (await run(create({ kind: "bin", parentId: rack.id, code: "BIN-A" }))).location;
  const floor = (await run(create({ kind: "bin", code: "FLOOR-A" }))).location;
  assert.equal(zone.code, "ZONE-A"); assert.equal(bin.path.length, 3); assert.equal(floor.path.length, 1);
  assert.equal((await read({ mode: "detail", id: String(zone.id) })).location.directChildCount, 1);
  assert.equal((await read({ mode: "history", id: String(zone.id) })).rows[0].snapshot.directChildCount, 0);
  pass("real create supports zone/rack/bin and small-warehouse direct bin without inventing stock");
  const replay = await run(originalBody); assert.equal(replay.replayed, true); assert.equal(replay.location.id, zone.id); assert.equal(replay.location.directChildCount, 0);
  await assert.rejects(run({ ...originalBody, name: "另一次内容" }), e => e.code === "warehouse_location_request_conflict");
  await assert.rejects(run(originalBody, other), e => e.code === "warehouse_location_request_conflict");
  pass("same actor and payload replay the exact original result; changes and other actors cannot reuse a key");
  for (const extra of [{ warehouseId: foreignWarehouse }, { kind: "bin", warehouseId: warehouse2, parentId: rack.id }, { kind: "rack", parentId: bin.id }, { kind: "bin", parentId: bin.id }]) await assert.rejects(run(create(extra)), e => [400, 404].includes(e.status));
  await assert.rejects(run(create({ code: "zone-a" })), e => e.code === "warehouse_location_code_conflict");
  await assert.rejects(run(update(bin, { revision: 9 })), e => e.code === "warehouse_location_revision_conflict");
  pass("cross-company/cross-warehouse/wrong-parent/duplicate-code/stale-version mutations are rejected atomically");
  zone = (await run(update(zone, { name: "改名后的库区" }))).location;
  const currentBin = (await read({ mode: "detail", id: String(bin.id) })).location;
  assert.equal(currentBin.path[0].name, zone.name);
  assert.equal((await read({ mode: "history", id: String(bin.id) })).rows[0].snapshot.path[0].name, "合成位置");
  rack = (await run(update(rack, { parentId: zone2.id }))).location;
  assert.equal((await read({ mode: "detail", id: String(bin.id) })).location.path[0].id, zone2.id);
  assert.equal((await read({ mode: "history", id: String(rack.id) })).rows[1].snapshot.path[0].id, zone.id);
  pass("parent rename and same-warehouse reparent change current paths but never rewrite historical paths or child versions");
  await assert.rejects(run(status("archive", rack)), e => e.code === "warehouse_location_active_children");
  bin = (await run(status("archive", bin))).location; rack = (await run(status("archive", rack))).location;
  await assert.rejects(run(status("restore", bin)), e => e.code === "warehouse_location_parent_inactive");
  bin = (await run(update(bin, { name: "停用位置可核对名称" }))).location;
  assert.equal(bin.status, "archived");
  rack = (await run(status("restore", rack))).location; bin = (await run(status("restore", bin))).location;
  assert.equal(bin.effectiveActive, true);
  pass("archive never cascades over active children; restore requires active ancestors and archived names remain editable");
  const opCreated = (await run(create(), operator)).location;
  await assert.rejects(run(status("archive", opCreated), operator), e => e.code === "permission_denied");
  await pool.query("UPDATE company_members SET role='viewer' WHERE company_id=$1 AND user_id=$2", [companyId, operator.id]);
  await assert.rejects(run(create(), operator), e => e.code === "permission_denied");
  pass("permissions are rechecked inside the transaction, including approval for archive and restore");
  await insert("INSERT INTO custom_field_definitions(company_id,entity_type,field_key,label,data_type,required) VALUES ($1,'warehouse_location','secret_note','完整原值','text',1)", [companyId]);
  await assert.rejects(run(create()), e => e.code === "required_custom_field_missing" && Boolean(e.fieldErrors.customValues));
  let custom = (await run(create({ customValues: { secret_note: "私有文本".repeat(2400) } }))).location;
  const raw = (await pool.query("SELECT custom_values FROM warehouse_locations WHERE id=$1", [custom.id])).rows[0].custom_values;
  assert.ok(raw.__zhixuProtectedV1); assert.ok(!JSON.stringify(raw).includes("私有文本"));
  const snap = (await pool.query("SELECT snapshot_json FROM warehouse_location_versions WHERE location_id=$1", [custom.id])).rows[0].snapshot_json;
  assert.deepEqual(snap.customValues, raw); assert.ok(Buffer.byteLength(JSON.stringify(custom), "utf8") > 24 * 1024); assert.equal((await read({ mode: "history", id: String(custom.id) })).rows[0].snapshot.customValues.secret_note.length, 9600);
  await pool.query("UPDATE custom_field_definitions SET status='archived' WHERE company_id=$1 AND entity_type='warehouse_location'", [companyId]);
  custom = (await run(update(custom, { name: "保留归档自定义列" }))).location; assert.equal(custom.customValues.secret_note.length, 9600);
  custom = (await run(status("archive", custom))).location; custom = (await run(status("restore", custom))).location; assert.equal(custom.customValues.secret_note.length, 9600);
  pass("required custom fields validate; full protected values survive versions, replay, and definition archival without audit truncation");
  for (const sql of ["UPDATE warehouse_locations SET name='无版本更改' WHERE id=$1", "UPDATE warehouse_locations SET revision=revision+1,name='缺回执更改',updated_at=now() WHERE id=$1", "DELETE FROM warehouse_locations WHERE id=$1", "TRUNCATE warehouse_locations CASCADE"]) await sqlRejected(sql, sql.includes("$1") ? [zone.id] : [], sql.startsWith("UPDATE") ? "23514" : "55000");
  for (const table of ["warehouse_location_versions", "warehouse_location_requests"]) {
    await sqlRejected(`UPDATE ${table} SET action='update' WHERE location_id=$1`, [zone.id], "55000"); await sqlRejected(`DELETE FROM ${table} WHERE location_id=$1`, [zone.id], "55000"); await sqlRejected(`TRUNCATE ${table} CASCADE`, [], "55000");
  }
  pass("direct SQL cannot mutate master without versions, delete history, or truncate any of the three protected tables");
  for (const [column, value] of [["warehouse_id", warehouse2], ["company_id", foreignCompany], ["kind", "bin"]]) await sqlRejected(`UPDATE warehouse_locations SET ${column}=$2,revision=revision+1,updated_at=now() WHERE id=$1`, [zone.id, value]);
  await sqlRejected("INSERT INTO warehouse_location_versions(company_id,location_id,revision,action,reason,actor_user_id,request_id,snapshot_json) SELECT company_id,location_id,999,'update',reason,actor_user_id,'fake-future-version',jsonb_set(snapshot_json,'{revision}','999') FROM warehouse_location_versions WHERE location_id=$1 LIMIT 1", [zone.id]);
  pass("stable company/warehouse/kind identities and future-version injection are protected in PostgreSQL");
  await sqlRejected("UPDATE warehouse_locations SET parent_id=$2,revision=revision+1,updated_at=now() WHERE id=$1", [floor.id, bin.id]);
  await sqlRejected("UPDATE warehouse_locations SET status='archived',revision=revision+1,updated_at=now() WHERE id=$1", [rack.id]);
  const foreignZone = (await run(create({ companyId: foreignCompany, warehouseId: foreignWarehouse }))).location;
  await sqlRejected("UPDATE warehouse_locations SET parent_id=$2,revision=revision+1,updated_at=now() WHERE id=$1", [floor.id, foreignZone.id], "23503");
  pass("PostgreSQL rejects invalid parent kind, live-child archive, and foreign-warehouse parent independently of API validation");
  const corrupt = change => ({ transaction: work => db.transaction(tx => work(new Proxy(tx, { get(target, property) {
    if (property !== "prepare") { const v = Reflect.get(target, property); return typeof v === "function" ? v.bind(target) : v; }
    return sql => {
      const stmt = target.prepare(sql);
      if (!sql.startsWith("INSERT INTO warehouse_location_")) return stmt;
      return new Proxy(stmt, { get(prepared, method) {
        if (method === "bind") return (...values) => { change(sql, values); return prepared.bind(...values); };
        const v = Reflect.get(prepared, method); return typeof v === "function" ? v.bind(prepared) : v;
      } });
    };
  } }))) , prepare: sql => db.prepare(sql) });
  for (const [label, change] of [
    ["missing version identity", (sql, values) => { if (sql.includes("_versions")) { const s = JSON.parse(values[7]); delete s.revision; values[7] = JSON.stringify(s); } }],
    ["forged path", (sql, values) => { if (sql.includes("_versions")) { const s = JSON.parse(values[7]); s.path[0].name = "伪造路径"; values[7] = JSON.stringify(s); } }],
    ["forged custom value", (sql, values) => { if (sql.includes("_versions")) { const s = JSON.parse(values[7]); s.customValues = { forged: true }; values[7] = JSON.stringify(s); } }],
    ["empty receipt", (sql, values) => { if (sql.includes("_requests")) values[7] = "{}"; }],
    ["wrong receipt revision", (sql, values) => { if (sql.includes("_requests")) { const r = JSON.parse(values[7]); r.location.revision = 999; values[7] = JSON.stringify(r); } }],
    ["wrong receipt actor", (sql, values) => { if (sql.includes("_requests")) { const r = JSON.parse(values[7]); r.actorUserId = other.id; values[7] = JSON.stringify(r); } }],
  ]) {
    const body = create(); await assert.rejects(run(body, actor, corrupt(change))); assert.equal((await pool.query("SELECT count(*)::int AS n FROM warehouse_locations WHERE code=$1", [body.code])).rows[0].n, 0); pass(`${label} rejects and rolls back master, version, request, and audit together`);
  }
  const stoppedBody = create(); assert.equal((await lookup(db, actor, identity(stoppedBody))).state, "unresolved");
  assert.equal((await stop(db, actor, identity(stoppedBody))).state, "stopped");
  await assert.rejects(run(stoppedBody), e => e.code === "operation_request_stopped");
  const finished = await lookup(db, actor, identity(originalBody)); assert.equal(finished.state, "committed"); assert.equal(finished.target.id, zone.id);
  assert.equal((await stop(db, actor, identity(originalBody))).state, "committed"); assert.equal((await lookup(db, other, identity(originalBody))).state, "unresolved");
  await assert.rejects(lookup(db, other, identity(originalBody, foreignCompany)), e => e.status === 403);
  await sqlRejected("INSERT INTO operation_request_fences(company_id,module,actor_user_id,request_id) VALUES ($1,'warehouse_locations',$2,$3)", [companyId, actor.id, originalBody.requestId]);
  pass("lookup/stop are actor-bound; stop-before-create fences late requests and committed-before-stop cannot fabricate a fence");
  await pool.query("UPDATE company_members SET role='maintainer' WHERE company_id=$1 AND user_id=$2", [companyId, actor.id]);
  const noRead = await lookup(db, actor, identity(originalBody)); assert.equal(noRead.state, "committed"); assert.equal(noRead.canReadTarget, false); assert.equal(noRead.target, undefined);
  await assert.rejects(run(originalBody), e => e.status === 403);
  await pool.query("UPDATE company_members SET role='owner' WHERE company_id=$1 AND user_id=$2", [companyId, actor.id]);
  pass("revoked business permissions do not expose a target or replay business data, but own recovery stays usable");
  const concurrentBody = create(); const duplicates = await Promise.all([run(concurrentBody), run(concurrentBody)]);
  assert.deepEqual(duplicates.map(x => x.replayed).sort(), [false, true]); assert.equal(duplicates[0].location.id, duplicates[1].location.id);
  pass("concurrent identical mutations create one fact and one durable receipt");
  const conflict = duplicates[0].location;
  const edits = await Promise.allSettled([run(update(conflict, { name: "并发一" })), run(update(conflict, { name: "并发二" }))]);
  assert.equal(edits.filter(x => x.status === "fulfilled").length, 1); assert.equal(edits.find(x => x.status === "rejected").reason.code, "warehouse_location_revision_conflict");
  pass("concurrent distinct edits cannot overwrite the same expected version");
  for (const archiveFirst of [true, false]) {
    const parent = (await run(create())).location; let release, signal;
    const gate = new Promise(r => release = r), ready = new Promise(r => signal = r);
    const childBody = create({ kind: "bin", parentId: parent.id });
    const first = db.transaction(async tx => { const result = await run(archiveFirst ? status("archive", parent) : childBody, actor, tx); signal(); await gate; return result; });
    await ready; let settled = false;
    const second = run(archiveFirst ? childBody : status("archive", parent)).then(value => ({ value }), error => ({ error })).finally(() => { settled = true; });
    await pause(50); assert.equal(settled, false); release(); await first;
    assert.equal((await second).error.code, archiveFirst ? "warehouse_location_parent_inactive" : "warehouse_location_active_children");
  }
  pass("real child-create versus parent-archive races are safe in both lock acquisition orders");
  const race = async stopFirst => {
    const body = create(); let release, ready; const held = new Promise(r => release = r), acquired = new Promise(r => ready = r);
    const first = db.transaction(async tx => { const result = stopFirst ? await stop(tx, actor, identity(body)) : await run(body, actor, tx); ready(); await held; return result; });
    await acquired; let settled = false;
    const second = (stopFirst ? run(body) : stop(db, actor, identity(body))).then(value => ({ value }), error => ({ error })).finally(() => { settled = true; });
    await pause(50); assert.equal(settled, false); release(); await first; const next = await second;
    if (stopFirst) assert.equal(next.error.code, "operation_request_stopped"); else assert.equal(next.value.state, "committed");
  };
  await race(true); await race(false); pass("real inventory advisory lock serializes both stop-first and commit-first races");
  assert.deepEqual(await businessCounts(), beforeBusiness);
  pass("all location mutations preserve inventory quantities, movements, reservations, payments, bills and invoices");
  // Both existing recovery modules must still enter their original database branch.
  for (const moduleName of ["sales_fulfillment", "settlements"]) {
    const key = randomUUID(); const result = await stop(db, actor, { companyId, module: moduleName, requestId: key }); assert.equal(result.state, "stopped"); assert.equal((await lookup(db, actor, { companyId, module: moduleName, requestId: key })).state, "stopped");
  }
  pass("existing sales and settlement recovery fences remain compatible with the third module");
  const { mutateSettlements } = await import("../lib/settlement-service.ts");
  const accountBody = { companyId, action: "create_account", requestId: randomUUID(), code: "LOCATION-RECOVERY-TEST", name: "只验证原资金恢复分支", accountType: "bank" };
  const account = await mutateSettlements(db, companyId, actor, accountBody);
  assert.equal((await lookup(db, actor, { companyId, module: "settlements", requestId: accountBody.requestId })).target.id, account.account.id);
  assert.equal((await stop(db, actor, { companyId, module: "settlements", requestId: accountBody.requestId })).state, "committed");
  pass("existing genuine settlement receipt remains readable and cannot be fenced after commit");
  await sqlRejected(`INSERT INTO warehouse_location_requests(company_id,actor_user_id,request_id,request_hash,action,location_id,revision,response_json)
    SELECT company_id,actor_user_id,$2,request_hash,action,location_id,revision,jsonb_set(response_json,'{requestId}',to_jsonb($2::text)) FROM warehouse_location_requests WHERE company_id=$1 LIMIT 1`, [companyId, stoppedBody.requestId], "P0058");
  pass("direct request INSERT is blocked by the location recovery fence without relying on service checks");
  const sessionToken = randomBytes(32).toString("base64url");
  await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [createHash("sha256").update(sessionToken).digest("hex"), actor.id]);
  const { POST, GET } = await import("../app/api/warehouse-locations/route.ts");
  const httpBody = create(), cookie = `zhixu_session=${sessionToken}`;
  const httpRequest = (body, session = cookie) => new Request("http://localhost:3001/api/warehouse-locations", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3001", cookie: session }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const success = await POST(httpRequest(httpBody)); assert.equal(success.status, 201); const response = await success.json(); assert.equal(response.requestId, httpBody.requestId); assert.equal(response.actorUserId, actor.id);
  assert.equal((await POST(httpRequest(httpBody))).status, 200); assert.equal((await POST(httpRequest(httpBody, ""))).status, 401);
  assert.equal((await POST(httpRequest("{bad"))).status, 400);
  assert.equal((await GET(new Request(`http://localhost:3001/api/warehouse-locations?companyId=${companyId}&mode=detail&id=${response.location.id}`, { headers: { cookie } }))).status, 200);
  pass("actual authenticated GET/POST handlers preserve 201/200 replay, invalid JSON 400 and login boundaries");
  console.log(JSON.stringify({ checks, database: "isolated-only", userBusinessWrites: false }));
} catch (error) {
  console.error("Location mutation validation failed:", error.code, error.message, error.stack?.split("\n").slice(1, 5).join("\n")); process.exitCode = 1;
} finally {
  globalThis.fetch = oldFetch;
  if (pool) await pool.end(); delete globalThis.__systemManagementPool; delete globalThis.__systemManagementDatabase;
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end(); console.log("Removed only the exact isolated warehouse-locations validation database.");
}
