import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-operation-recovery")) throw new Error("Requires --confirm-isolated-operation-recovery");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["localhost", "127.0.0.1"].includes(original.hostname) || original.port !== "55432") throw new Error("Only localhost PostgreSQL 55432 is permitted");
const name = `zhixu_validation_recovery_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_recovery_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 10 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutateSettlements } = await import("../lib/settlement-service.ts");
  const { mutateSalesFulfillment, getSalesFulfillmentOrder } = await import("../lib/sales-fulfillment-service.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { lookupOperationReceipt: lookup, stopOperationRequest: stop } = await import("../lib/operation-recovery-service.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('恢复隔离验证','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('恢复外公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('recovery-owner','请求原操作人',0)"), displayName: "请求原操作人" };
  const other = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('recovery-other','其他操作人',0)"), displayName: "其他操作人" };
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'owner','active'),($4,$2,'owner','active')", [companyId, actor.id, other.id, foreignCompany]);
  const identity = (module, requestId = randomUUID(), company = companyId) => ({ companyId: company, module, requestId });
  const stopping = id => id;
  const request = action => ({ companyId, requestId: randomUUID(), action });
  const accountBody = extra => ({ ...request("create_account"), code: `A-${randomUUID()}`, name: "合成登记账户", accountType: "bank", ...extra });
  const run = body => mutateSettlements(db, companyId, actor, body);
  const reject = (promise, code) => assert.rejects(promise, error => error.code === code);
  const legacy = accountBody(), legacyResult = await run(legacy);
  const oldHash = (await pool.query("SELECT md5(response_json::text) hash FROM settlement_requests WHERE request_id=$1", [legacy.requestId])).rows[0].hash;
  const registered = JSON.parse(await readFile(new URL("../drizzle-postgres/meta/_journal.json", import.meta.url), "utf8")).entries.some(entry => entry.tag.startsWith("0058_"));
  if (!registered) {
    await reject(lookup(db, actor, identity("settlements", legacy.requestId)), "operation_recovery_upgrade_required");
    await reject(stop(db, actor, identity("settlements", legacy.requestId)), "operation_recovery_upgrade_required");
    const sql = await readFile(new URL("../drizzle-postgres/0058_operation_request_recovery.sql", import.meta.url), "utf8");
    const holder = await pool.connect(), installer = await pool.connect(), probe = await pool.connect();
    try {
      await holder.query("BEGIN"); await holder.query("LOCK TABLE settlement_requests IN ACCESS EXCLUSIVE MODE");
      await installer.query("BEGIN");
      await reject(installer.query(sql.replaceAll("--> statement-breakpoint", "")), "P0058");
      await installer.query("ROLLBACK");
      await probe.query("BEGIN"); await probe.query("LOCK TABLE sales_fulfillment_requests IN ACCESS EXCLUSIVE MODE NOWAIT"); await probe.query("ROLLBACK");
      assert.equal((await probe.query("SELECT to_regclass('operation_request_fences') value")).rows[0].value, null);
    } finally { await holder.query("ROLLBACK"); await installer.query("ROLLBACK"); await probe.query("ROLLBACK"); holder.release(); installer.release(); probe.release(); }
    pass("candidate second-table lock contention fails atomically and releases first-table lock");
    await pool.query(`BEGIN;\n${sql.replaceAll("--> statement-breakpoint", "")}\nCOMMIT;`);
  }
  assert.equal((await pool.query("SELECT md5(response_json::text) hash FROM settlement_requests WHERE request_id=$1", [legacy.requestId])).rows[0].hash, oldHash);
  assert.equal((await run(legacy)).replayed, true);
  pass("additive candidate preserves legacy success receipt bytes and original replay");

  const missing = identity("settlements"); assert.equal((await lookup(db, actor, missing)).state, "unresolved");
  const committed = await lookup(db, actor, identity("settlements", legacy.requestId));
  assert.deepEqual(committed.target, { kind: "cash_account", id: legacyResult.account.id });
  assert.equal(committed.state, "committed"); assert.equal(JSON.stringify(committed).includes("合成登记账户"), false);
  assert.equal((await stop(db, actor, stopping(identity("settlements", legacy.requestId), "create_account"))).state, "committed");
  assert.equal((await pool.query("SELECT count(*)::int n FROM operation_request_fences WHERE request_id=$1", [legacy.requestId])).rows[0].n, 0);
  pass("lookup absence remains unresolved while committed operation is never reversed by stop");

  const never = accountBody(), neverId = identity("settlements", never.requestId);
  assert.equal((await stop(db, actor, stopping(neverId, "create_account"))).state, "stopped");
  assert.equal((await stop(db, actor, stopping(neverId))).state, "stopped");
  await reject(run(never), "operation_request_stopped");
  assert.equal((await pool.query("SELECT count(*)::int n FROM cash_accounts WHERE code=$1", [never.code])).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM audit_logs WHERE action='stop_operation_request' AND entity_id=$1", [never.requestId])).rows[0].n, 1);
  pass("idempotent own stop blocks delayed original and records one immutable audit only");

  assert.equal((await lookup(db, other, identity("settlements", legacy.requestId))).state, "unresolved");
  assert.equal((await stop(db, other, stopping(identity("settlements", legacy.requestId), "create_account"))).state, "stopped");
  assert.equal((await run(legacy)).replayed, true);
  const overlap = accountBody(); await stop(db, other, stopping(identity("settlements", overlap.requestId), "create_account"));
  assert.equal((await run(overlap)).replayed, false);
  assert.equal((await lookup(db, other, identity("settlements", overlap.requestId))).state, "stopped");
  pass("even administrators cannot read or stop another actor's receipt; actor fences do not poison other's keys");

  await pool.query("UPDATE company_members SET role='maintainer' WHERE company_id=$1 AND user_id=$2", [companyId, actor.id]);
  const hidden = await lookup(db, actor, identity("settlements", legacy.requestId));
  assert.equal(hidden.state, "committed"); assert.equal(hidden.canReadTarget, false); assert.equal(Object.hasOwn(hidden, "target"), false);
  assert.equal((await stop(db, actor, stopping(identity("settlements"), "pay"))).state, "stopped");
  await pool.query("UPDATE company_members SET role='owner' WHERE company_id=$1 AND user_id=$2", [companyId, actor.id]);
  assert.equal((await lookup(db, actor, identity("settlements", legacy.requestId, foreignCompany))).state, "unresolved");
  await reject(lookup(db, other, identity("settlements", legacy.requestId, foreignCompany)), "company_access_denied");
  pass("revoked business rights permit own safety-stop without leaking target, and company scope remains isolated");

  const parallelKey = accountBody(); await stop(db, actor, identity("sales_fulfillment", parallelKey.requestId));
  assert.equal((await run(parallelKey)).replayed, false);
  for (const [field, value] of [["module", null], ["request_id", null], ["actor_user_id", null]]) {
    const values = { module: "settlements", request_id: randomUUID(), actor_user_id: actor.id, [field]: value };
    await reject(pool.query("INSERT INTO operation_request_fences(company_id,module,actor_user_id,request_id) VALUES ($1,$2,$3,$4)", [companyId, values.module, values.actor_user_id, values.request_id]), "23502");
  }
  await reject(pool.query("INSERT INTO operation_request_fences(company_id,module,actor_user_id,request_id) VALUES ($1,'unknown',$2,$3)", [companyId, actor.id, randomUUID()]), "23514");
  pass("module identity is isolated and SQL null or unknown module bypass is rejected");

  for (const table of ["operation_request_fences", "sales_fulfillment_requests", "settlement_requests"]) {
    if (table !== "sales_fulfillment_requests") {
      await reject(pool.query(`UPDATE ${table} SET request_id=request_id WHERE company_id=$1`, [companyId]), "55000");
      await reject(pool.query(`DELETE FROM ${table} WHERE company_id=$1`, [companyId]), "55000");
    }
    await reject(pool.query(`TRUNCATE ${table}`), "55000");
  }
  await reject(pool.query("INSERT INTO operation_request_fences(company_id,module,actor_user_id,request_id) VALUES ($1,'settlements',$2,$3)", [companyId, actor.id, legacy.requestId]), "23514");
  await reject(db.transaction(async tx => {
    await tx.prepare("INSERT INTO cash_accounts(company_id,code,name,account_type,created_by_user_id) VALUES (?,'ROLLBACK','回滚检查','bank',?)").bind(companyId, actor.id).run();
    await tx.prepare("INSERT INTO settlement_requests(company_id,request_id,request_hash,action,actor_user_id,response_json) VALUES (?,?,'hash','create_account',?,'{}')").bind(companyId, never.requestId, actor.id).run();
  }), "P0058");
  assert.equal((await pool.query("SELECT count(*)::int n FROM cash_accounts WHERE code='ROLLBACK'")).rows[0].n, 0);
  pass("SQL guards prohibit receipt/fence mutation and late legacy receipt insertion rolls back all preceding writes");

  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'RG','恢复集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'RC','恢复客户')", [companyId, groupId]);
  const productId = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'RP','恢复商品','个')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'RW','恢复仓库')", [companyId]);
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'RS','恢复供应商')", [companyId]);
  const purchase = body => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  let po = (await purchase({ action: "create", supplierId, warehouseId, orderDate: "2026-01-01", lines: [{ productId, quantity: "20", unitPrice: "1", taxRate: "0" }] })).order;
  po = (await purchase({ action: "approve", id: po.id, revision: po.revision })).order;
  await purchase({ action: "receive", id: po.id, revision: po.revision, businessDate: "2026-01-02", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "20" }] });
  const makeOrder = async (linked = true) => {
    const id = await insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,status,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,$3,$4,'2026-01-01','stored',100,0,100,0)", [companyId, `R-${randomUUID()}`, groupId, customerId]);
    await insert("INSERT INTO order_items(company_id,order_id,product_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,$3,1,'RP','原成交商品',10,'个',10,100,0,100,0)", [companyId, id, linked ? productId : null]);
    return getSalesFulfillmentOrder(db, companyId, id);
  };
  let order = await makeOrder(false);
  const binding = { ...request("bind_product"), id: order.id, revision: order.revision, orderItemId: order.lines[0].id, productId, reason: "核实原商品库存归属" };
  order = (await mutateSalesFulfillment(db, companyId, actor, binding)).order;
  assert.equal((await lookup(db, actor, identity("sales_fulfillment", binding.requestId))).target.id, order.id);
  const ship = () => ({ ...request("ship"), id: order.id, revision: order.revision, warehouseId, businessDate: "2026-01-03", lines: [{ orderItemId: order.lines[0].id, quantity: "2", batchNumber: "" }] });
  const stoppedShip = ship(); await stop(db, actor, stopping(identity("sales_fulfillment", stoppedShip.requestId), "ship"));
  await reject(mutateSalesFulfillment(db, companyId, actor, stoppedShip), "operation_request_stopped");
  assert.equal((await pool.query("SELECT count(*)::int n FROM sales_shipments")).rows[0].n, 0);
  const shippedBody = ship(); order = (await mutateSalesFulfillment(db, companyId, actor, shippedBody)).order;
  assert.equal((await stop(db, actor, stopping(identity("sales_fulfillment", shippedBody.requestId), "ship"))).state, "committed");
  assert.equal((await mutateSalesFulfillment(db, companyId, actor, shippedBody)).replayed, true);
  assert.equal((await pool.query("SELECT quantity_on_hand::text q FROM inventory_balances WHERE warehouse_id=$1", [warehouseId])).rows[0].q, "18.000000");
  await reject(pool.query("UPDATE sales_fulfillment_requests SET response_json='{}' WHERE request_id=$1", [shippedBody.requestId]), "55000");
  await reject(pool.query("DELETE FROM sales_fulfillment_requests WHERE request_id=$1", [shippedBody.requestId]), "55000");
  pass("real SKU binding and shipment recover, stopped shipment leaves stock untouched and successful shipment is not reversed");

  const billBody = { ...request("create_bill"), sourceType: "sales_order", sourceId: order.id, businessDate: "2026-01-03", amount: "100" };
  let bill = (await run(billBody)).bill;
  const payBody = { ...request("pay"), billId: bill.id, revision: bill.revision, accountId: legacyResult.account.id, businessDate: "2026-01-04", amount: "25" };
  const paid = await run(payBody); bill = paid.bill;
  assert.equal((await stop(db, actor, stopping(identity("settlements", payBody.requestId), "pay"))).state, "committed");
  assert.equal((await run(payBody)).replayed, true);
  const latePayment = { ...payBody, requestId: randomUUID(), revision: bill.revision };
  await stop(db, actor, stopping(identity("settlements", latePayment.requestId), "pay"));
  await reject(run(latePayment), "operation_request_stopped");
  assert.equal((await pool.query("SELECT sum(amount)::text n FROM settlement_payments WHERE bill_id=$1", [bill.id])).rows[0].n, "25.00");
  pass("paid money is never undone by stop, and a stopped later payment cannot write a ledger event");

  // Hold a real transaction open after creating either side, then start its competitor.
  const race = async (module, firstStops) => {
    if (module === "sales_fulfillment") order = await getSalesFulfillmentOrder(db, companyId, order.id);
    const body = module === "settlements" ? accountBody() : { ...ship(), revision: order.revision };
    const id = identity(module, body.requestId); let release, ready;
    const gate = new Promise(resolve => { release = resolve; }), arrived = new Promise(resolve => { ready = resolve; });
    const mutate = tx => module === "settlements" ? mutateSettlements(tx, companyId, actor, body) : mutateSalesFulfillment(tx, companyId, actor, body);
    const first = db.transaction(async tx => { const value = firstStops ? await stop(tx, actor, stopping(id, body.action)) : await mutate(tx); ready(); await gate; return value; });
    let firstError; first.catch(error => { firstError = error; ready(); });
    await arrived;
    if (firstError) throw firstError;
    let settled = false; const second = (firstStops ? mutate(db) : stop(db, actor, stopping(id, body.action))).then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
    await pause(80); assert.equal(settled, false, "competitor waits for exact shared lock"); release();
    const winner = await first, follower = await second;
    if (firstStops) assert.equal(follower.error?.code, "operation_request_stopped");
    else { assert.equal(follower.value?.state, "committed"); if (module === "sales_fulfillment") order = winner.order; }
    pass(`${module}: ${firstStops ? "stop" : "original mutation"} first safely wins concurrent lock ordering`);
  };
  await race("settlements", false); await race("settlements", true); await race("sales_fulfillment", false); await race("sales_fulfillment", true);

  const rolledBack = accountBody();
  await assert.rejects(db.transaction(async tx => { await stop(tx, actor, identity("settlements", rolledBack.requestId)); throw new Error("force transaction rollback"); }), /force transaction rollback/);
  assert.equal((await lookup(db, actor, identity("settlements", rolledBack.requestId))).state, "unresolved");
  assert.equal((await run(rolledBack)).replayed, false);
  pass("stop fence and audit roll back together; failed stop never claims permanent termination");

  const busyBody = accountBody(); let unlockBusy, busyReady;
  const busyGate = new Promise(resolve => { unlockBusy = resolve; }), busyStarted = new Promise(resolve => { busyReady = resolve; });
  const inFlight = db.transaction(async tx => { const value = await mutateSettlements(tx, companyId, actor, busyBody); busyReady(); await busyGate; return value; });
  let inFlightError; inFlight.catch(error => { inFlightError = error; busyReady(); });
  await busyStarted;
  try { if (inFlightError) throw inFlightError; await reject(stop(db, actor, identity("settlements", busyBody.requestId)), "operation_recovery_busy"); }
  finally { unlockBusy(); await inFlight; }
  assert.equal((await lookup(db, actor, identity("settlements", busyBody.requestId))).state, "committed");
  assert.equal((await pool.query("SELECT count(*)::int n FROM operation_request_fences WHERE request_id=$1", [busyBody.requestId])).rows[0].n, 0);
  pass("bounded lock wait reports unresolved busy and never mistakes timeout for successful stop");

  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const cookie = await session(actor.id), otherCookie = await session(other.id);
  const { POST: lookPost } = await import("../app/api/operation-recovery/route.ts");
  const stopPost = lookPost;
  const url = "http://127.0.0.1:3001/api/operation-recovery";
  const http = (body, custom = {}) => new Request(url, { method: "POST", headers: { Cookie: cookie, Origin: "http://127.0.0.1:3001", "Content-Type": "application/json", ...custom }, body: typeof body === "string" ? body : JSON.stringify({ action: "lookup", ...body }) });
  const targetLookup = identity("settlements", payBody.requestId);
  assert.equal((await lookPost(http(targetLookup, { Cookie: "" }))).status, 401);
  assert.equal((await lookPost(http(targetLookup, { Origin: "https://foreign.invalid" }))).status, 403);
  assert.equal((await lookPost(http({ ...targetLookup, actorUserId: other.id }))).status, 400);
  assert.equal((await lookPost(http(targetLookup, { "Content-Type": "text/plain" }))).status, 415);
  assert.equal((await lookPost(http("{"))).status, 400);
  assert.equal((await lookPost(http(" ".repeat(4097)))).status, 413);
  const response = await lookPost(http(targetLookup)); assert.equal(response.status, 200); assert.match(response.headers.get("Cache-Control"), /no-store/);
  const safe = await response.json(); assert.equal(safe.state, "committed"); assert.equal(safe.target.kind, "settlement_bill");
  for (const forbidden of ["response_json", "amount", "payments", "reason", "request_hash", "actor_user_id"]) assert.equal(Object.hasOwn(safe, forbidden), false);
  assert.equal((await (await lookPost(http(targetLookup, { Cookie: otherCookie }))).json()).state, "unresolved");
  pass("real HTTP handlers enforce session origin strict keys size JSON own-actor scope and minimal no-cache output");
  await pool.query("UPDATE company_members SET role='maintainer' WHERE company_id=$1 AND user_id=$2", [companyId, actor.id]);
  const deniedTarget = await (await lookPost(http(targetLookup))).json(); assert.equal(deniedTarget.state, "committed"); assert.equal(deniedTarget.target, undefined);
  const stopResponse = await stopPost(http({ ...identity("settlements"), action: "stop" })); assert.equal(stopResponse.status, 200); assert.equal((await stopResponse.json()).state, "stopped");
  await pool.query("UPDATE company_members SET status='inactive' WHERE company_id=$1 AND user_id=$2", [companyId, actor.id]);
  assert.equal((await lookPost(http(targetLookup))).status, 403); assert.equal((await stopPost(http({ ...identity("settlements"), action: "stop" }))).status, 403);
  pass("business permission loss keeps own recovery available but inactive membership blocks both endpoints");
  console.log(JSON.stringify({ status: "PASS", checks, candidateOnly: !registered, userBusinessDataTouched: false, externalCalls: 0 }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed exact isolated recovery validation database"); }
  await admin.end();
}
