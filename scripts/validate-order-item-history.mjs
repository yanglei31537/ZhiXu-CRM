import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-order-history-validation")) throw new Error("Requires --confirm-isolated-order-history-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is accepted");
const name = `zhixu_validation_history_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_history_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("VALIDATION FORBIDS EXTERNAL HTTP"); };
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 6 });
  pool.on("error", error => console.error(`Isolated history database error: ${error.code ?? "unknown"}`));
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { GET: getOrder } = await import("../app/api/orders/[id]/route.ts");
  const { GET: getHistory } = await import("../app/api/orders/[id]/history/[auditId]/route.ts");
  const { loadOrderAuditSummaries, MAX_ORDER_HISTORY_BYTES } = await import("../lib/order-item-history.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('历史只读隔离验证','TESTCOMPANY0000001')");
  const otherCompanyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('历史其他公司','TESTCOMPANY0000002')");
  const owner = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('history-owner','历史审核人',0)");
  const operator = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('history-operator','业务操作员',0)");
  const foreignOwner = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('history-foreign','其他公司管理员',0)");
  await insert("INSERT INTO users(username,display_name,must_change_password,global_role) VALUES ('validation-platform','隔离初始化管理员',0,'platform_admin')");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'operator'),($4,$5,'owner')", [companyId, owner, operator, otherCompanyId, foreignOwner]);
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'H-G','历史客户集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'H-C','历史采购主体')", [companyId, groupId]);
  const makeOrder = async suffix => insert(`INSERT INTO orders (company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,payment_status,migration_mode,invoice_status)
    VALUES ($1,$2,$3,$4,'2016-01-02',617250,0,617250,0,'stored','paid','archive_only','issued')`, [companyId, `HISTORY-${suffix}`, groupId, customerId]);
  const orderId = await makeOrder("PRIMARY"), secondOrderId = await makeOrder("SECOND");
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '20 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(owner), operatorCookie = await session(operator), foreignCookie = await session(foreignOwner);
  const audit = async (detail, options = {}) => insert("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES ($1,$2,'历史审核人','correct',$3,$4,$5)",
    [options.companyId ?? companyId, owner, options.entityType ?? "order", String(options.orderId ?? orderId), typeof detail === "string" ? detail : JSON.stringify(detail)]);
  const item = (id, patch = {}) => ({ id, lineNumber: id, productCode: `H-${id}`, productName: "历史商品", specification: "原规格", quantity: "1.2345", unit: "件", unitPrice: "100.0000", amountExcludingTax: "123.45", taxAmount: "0.00", amountIncludingTax: "123.45", taxRate: "0.000000", sourceDocumentId: "OLD-SOURCE", sourceRowNumber: id + 1, ...patch });
  const call = async ({ auditId, id = orderId, query = "", expected = 200, cookie = ownerCookie } = {}) => {
    const path = `/api/orders/${id}${auditId === undefined ? "" : `/history/${auditId}`}`;
    const request = new Request(`http://127.0.0.1:3001${path}${query ? `?${query}` : ""}`, { headers: { Cookie: cookie } });
    const errorLog = console.error; let response;
    try { console.error = () => {}; response = await (auditId === undefined ? getOrder : getHistory)(request, { params: Promise.resolve({ id: String(id), auditId: String(auditId) }) }); }
    finally { console.error = errorLog; }
    const text = await response.text(), body = JSON.parse(text); assert.equal(response.status, expected, body.code ?? body.error ?? "unexpected response");
    return { body, bytes: Buffer.byteLength(text), response };
  };

  for (let n = 1; n <= 52; n++) await audit({ reason: "仅更正单头", changedFields: ["customerOrderNumber"], before: { customerOrderNumber: `OLD-${n}` }, after: { customerOrderNumber: `NEW-${n}` }, previousRevision: n, nextRevision: n + 1 });
  const before = Array.from({ length: 5000 }, (_, i) => item(i + 1));
  const afterOne = before.map(row => ({ ...row })); afterOne[4999].specification = "仅最后一行更正";
  const shared = { reason: "隔离5000行历史", changedFields: ["items"], before: { amountIncludingTax: "617250.00", status: "stored", private: "never-expose" }, after: { amountIncludingTax: "617250.00", status: "stored" }, previousRevision: 1, nextRevision: 2, beforeItems: before };
  const oneId = await audit({ ...shared, afterItems: afterOne });
  const allId = await audit({ ...shared, afterItems: before.map(row => ({ ...row, specification: "全部更正" })) });
  const badId = await audit('{"broken":');
  const missingId = await audit({ beforeItems: [], reason: "缺失后快照" });
  const duplicateId = await audit({ beforeItems: [item(1), item(1)], afterItems: [item(1)] });
  const hiddenId = await audit({ beforeItems: [item(1)], afterItems: [item(1, { specification: "更正", password: "hidden", originalRaw: { private: true } })] });
  const nestedId = await audit({ before: { amountIncludingTax: before, customerOrderNumber: "X".repeat(10000) }, after: { amountIncludingTax: "1.00" }, changedFields: [before, ...Array(100).fill("items"), "unknown"], previousRevision: before, nextRevision: 2, requiresInvoiceReconciliation: before, reconciliationTaskId: before });
  const wrongOrderId = await audit({ beforeItems: [], afterItems: [] }, { orderId: secondOrderId });
  const wrongEntityId = await audit({ beforeItems: [], afterItems: [] }, { entityType: "customer" });
  const wrongCompanyId = await audit({ beforeItems: [], afterItems: [] }, { companyId: otherCompanyId });
  const hashes = (await pool.query("SELECT id,md5(detail_json) hash FROM audit_logs WHERE actor_user_id=$1 ORDER BY id", [owner])).rows;

  let result = await call();
  assert.equal(result.body.audit.length, 50); assert.equal(result.body.auditHasMore, true); assert.ok(result.body.auditNextCursor > 0); assert.ok(result.bytes < 100000, `compact response too large: ${result.bytes}`);
  const one = result.body.audit.find(entry => entry.id === oneId).detail;
  assert.equal(one.itemChangesAvailable, true); assert.equal(one.beforeItemCount, 5000); assert.equal(one.afterItemCount, 5000); assert.equal(one.previousRevision, 1); assert.equal(one.nextRevision, 2);
  assert.equal(one.before.amountIncludingTax, "617250.00"); assert.equal(one.before.private, undefined);
  assert.ok(result.body.audit.every(entry => !Object.hasOwn(entry.detail, "beforeItems") && !Object.hasOwn(entry.detail, "afterItems")));
  assert.equal(result.body.audit.find(entry => entry.id === badId).detail.itemChangesAvailable, false);
  assert.equal(result.body.audit.find(entry => entry.id === missingId).detail.itemChangesAvailable, false);
  const next = await call({ query: `beforeAuditId=${result.body.auditNextCursor}` });
  assert.equal(next.body.auditHasMore, false); assert.ok(next.body.audit.length > 0); assert.ok(next.body.audit.every(entry => entry.id < result.body.auditNextCursor));
  pass("main order GET projects 5000-row audits to compact summaries, preserves valid headers and cursor pagination despite malformed legacy JSON");

  const nested = result.body.audit.find(entry => entry.id === nestedId).detail;
  assert.equal(nested.before.amountIncludingTax, undefined); assert.equal(nested.before.customerOrderNumber.length, 4000); assert.equal(nested.changedFields.length, 64); assert.equal(nested.previousRevision, null); assert.equal(nested.requiresInvoiceReconciliation, undefined); assert.equal(nested.reconciliationTaskId, undefined);
  const measured = [];
  const recordingDb = { prepare(sql) { let statement = db.prepare(sql); return { bind(...args) { statement = statement.bind(...args); return this; }, async all() { const rows = await statement.all(); if (sql.includes("WITH selected")) measured.push(Buffer.byteLength(JSON.stringify(rows))); return rows; }, first: (...args) => statement.first(...args) }; } };
  await loadOrderAuditSummaries(recordingDb, companyId, orderId, null);
  assert.equal(measured.length, 1); assert.ok(measured[0] < 100000);
  pass("SQL itself removes nested arrays and bounds header strings, changed-fields and revision metadata before transfer to Node");

  result = await call({ auditId: oneId });
  assert.equal(result.body.auditId, oneId); assert.equal(result.body.orderId, orderId); assert.equal(result.body.total, 1); assert.equal(result.body.page, 1); assert.equal(result.body.pageSize, 20);
  assert.equal(result.body.changes[0].lineNumber, 5000); assert.equal(result.body.changes[0].sourceRowNumber, 5001); assert.deepEqual(result.body.changes[0].changedFields, ["specification"]); assert.equal(result.body.changes[0].before.quantity, "1.2345");
  assert.equal(result.response.headers.get("cache-control"), "no-store");
  pass("single immutable audit reads only its actual changed last line with exact decimal strings and source provenance");

  result = await call({ auditId: allId, query: "page=250&pageSize=20" });
  assert.equal(result.body.total, 5000); assert.equal(result.body.page, 250); assert.equal(result.body.changes.length, 20); assert.equal(result.body.changes[0].lineNumber, 4981); assert.equal(result.body.changes.at(-1).lineNumber, 5000);
  for (const query of ["page=251&pageSize=20", "page=0", "pageSize=5000", "pageSize=21"]) await call({ auditId: allId, query, expected: 400 });
  result = await call({ auditId: hiddenId }); assert.equal(result.body.changes[0].after.password, undefined); assert.equal(result.body.changes[0].after.originalRaw, undefined);
  pass("5000 changed lines paginate accurately, out-of-range pages reject without clamping, and unknown snapshot fields never leak");

  await call({ auditId: oneId, cookie: "", expected: 401 });
  await call({ auditId: oneId, cookie: operatorCookie, expected: 403 });
  await call({ auditId: oneId, cookie: foreignCookie, expected: 403 });
  result = await call({ cookie: operatorCookie }); assert.deepEqual(result.body.audit, []); assert.equal(result.body.auditHasMore, false);
  for (const auditId of [wrongOrderId, wrongEntityId, wrongCompanyId, 999999999]) await call({ auditId, expected: 404 });
  await call({ auditId: oneId, id: secondOrderId, expected: 404 });
  await call({ auditId: "1x", expected: 400 });
  pass("normal sessions enforce orders.read plus audit.read and exact company/order/entity/audit binding without exposing foreign history");

  for (const auditId of [badId, missingId]) assert.equal((await call({ auditId, expected: 409 })).body.code, "history_snapshot_unavailable");
  assert.equal((await call({ auditId: duplicateId, expected: 409 })).body.code, "history_snapshot_ambiguous");
  const unchangedId = await audit({ beforeItems: [item(1)], afterItems: [item(1, { quantity: 1.2345, unitPrice: 100 })] });
  assert.equal((await call({ auditId: unchangedId })).body.total, 0);
  await call({ auditId: unchangedId, query: "page=2", expected: 400 });
  pass("bad or missing snapshots and duplicate identities fail explicitly while numeric-format-only changes stay empty");

  let active = 0, peak = 0;
  const pg14Db = { prepare(sql) {
    if (sql.includes("server_version_num")) return { first: async () => ({ version: 140000 }) };
    let statement = db.prepare(sql); return { bind(...args) { statement = statement.bind(...args); return this; }, all: (...args) => statement.all(...args), async first(...args) { active++; peak = Math.max(peak, active); try { return await statement.first(...args); } finally { active--; } } };
  } };
  const legacy = await loadOrderAuditSummaries(pg14Db, companyId, orderId, null);
  assert.equal(legacy.results.length, 51); assert.ok(peak <= 4); assert.ok(peak > 1);
  assert.equal(legacy.results.find(entry => Number(entry.id) === badId).detail_json.detailUnavailableReason, "invalid_history_json");
  const legacyOne = legacy.results.find(entry => Number(entry.id) === oneId).detail_json;
  assert.equal(legacyOne.beforeItemCount, 5000); assert.equal(legacyOne.before.amountIncludingTax, "617250.00");
  assert.equal(legacy.results.find(entry => Number(entry.id) === nestedId).detail_json.before.amountIncludingTax, undefined);
  pass("PG14/15 fallback runs real independent cast queries, isolates 22P02, preserves valid large summaries and caps concurrency at four");

  const hugeId = await audit({ reason: "超量历史仍完整保存", beforeItems: [], afterItems: [], padding: "x".repeat(MAX_ORDER_HISTORY_BYTES) });
  result = await call({ auditId: hugeId, expected: 413 }); assert.equal(result.body.code, "history_snapshot_too_large");
  result = await call(); assert.ok(result.bytes < 100000); assert.equal(result.body.audit.find(entry => entry.id === hugeId).detail.itemChangesAvailable, false);
  const hugeRaw = (await pool.query("SELECT octet_length(detail_json) bytes FROM audit_logs WHERE id=$1", [hugeId])).rows[0]; assert.ok(hugeRaw.bytes > MAX_ORDER_HISTORY_BYTES);
  pass("oversized history receives 413 only on demand and remains stored while the main GET stays compact and usable");

  for (const row of hashes) assert.equal((await pool.query("SELECT md5(detail_json) hash FROM audit_logs WHERE id=$1", [row.id])).rows[0].hash, row.hash);
  for (const table of ["inventory_movements", "sales_shipments", "settlement_bills", "settlement_payments", "invoice_requests", "invoice_reconciliations"]) assert.equal((await pool.query(`SELECT COUNT(*)::integer n FROM ${table}`)).rows[0].n, 0);
  assert.equal((await pool.query("SELECT revision FROM orders WHERE id=$1", [orderId])).rows[0].revision, 1);
  pass("all reads leave complete immutable audit snapshots, order revisions and every stock/invoice/cash ledger untouched");
  console.log(`ORDER ITEM HISTORY VALIDATION PASSED (${checks} groups)`);
} finally {
  globalThis.fetch = realFetch;
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated order history validation database."); }
  await admin.end();
}
