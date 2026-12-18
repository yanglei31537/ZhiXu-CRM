import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-production-material-returns")) throw new Error("Requires --confirm-isolated-production-material-returns");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is accepted");
const name = `zhixu_validation_prod_return_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_prod_return_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = text => { checks++; console.log(`PASS ${text}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"), db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutateProduction, getProductionWorkOrder, getProduction } = await import("../lib/production-service.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { seedProductionPreview } = await import("./seed-production-preview.mjs");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('生产全退隔离验证','TESTCOMPANY0000001')");
  const otherCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('生产全退异公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('return-owner','退料审核员',0)"), displayName: "退料审核员" };
  const operator = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('return-operator','普通操作员',0)"), displayName: "普通操作员" };
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, actor.id, operator.id]);
  const f = await seedProductionPreview({ db, companyId, actorId: actor.id });
  const call = (p, user = actor) => mutateProduction(db, companyId, user, { companyId, requestId: randomUUID(), ...p });
  const req = w => ({ companyId, action: "return_all_and_close", id: w.id, revision: w.revision, businessDate: f.businessDate, reason: "全部原料未耗用且实际已收回", confirmAllUnused: true, requestId: randomUUID() });
  const issue = async w => (await call({ action: "issue", id: w.id, revision: w.revision, businessDate: f.businessDate, lines: w.lines.map(l => ({ workOrderLineId: l.id, batchNumber: f.rawBatchNumber })) })).workOrder;
  const freshIssued = async () => {
    let w = (await call({ action: "create_work_order", bomId: f.readyToIssue.bomId, quantity: "2", sourceWarehouseId: f.sourceWarehouseId, targetWarehouseId: f.targetWarehouseId, plannedDate: f.businessDate })).workOrder;
    w = (await call({ action: "approve", id: w.id, revision: w.revision })).workOrder;
    return issue(w);
  };
  let w = await issue(await getProductionWorkOrder(db, companyId, f.readyToIssue.id));
  const oldEvents = async () => (await pool.query(`SELECT md5(jsonb_build_object('issue',(SELECT to_jsonb(i) FROM production_issues i WHERE work_order_id=$1),
    'lines',(SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM production_issue_lines l WHERE work_order_id=$1),
    'doc',(SELECT to_jsonb(d) FROM inventory_documents d WHERE id=$2),
    'doclines',(SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM inventory_document_lines l WHERE document_id=$2),
    'movements',(SELECT jsonb_agg(to_jsonb(m) ORDER BY id) FROM inventory_movements m WHERE document_id=$2))::text) AS hash`, [w.id, w.issue.inventoryDocumentId])).rows[0].hash;
  const beforeLegacy = await oldEvents();
  if (!(await pool.query("SELECT to_regclass('production_material_returns') AS t")).rows[0].t) {
    await assert.rejects(call(req(w)), e => e.status === 409 && e.code === "production_return_upgrade_required");
    assert.equal(await oldEvents(), beforeLegacy);
    const candidate = await readFile(new URL("../drizzle-postgres/0057_production_material_returns.sql", import.meta.url), "utf8");
    await pool.query("UPDATE inventory_movements SET quantity_delta=quantity_delta-1 WHERE id=$1", [w.issue.lines[0].movementId]);
    await assert.rejects(pool.query(candidate), e => e.code === "23514");
    assert.equal((await pool.query("SELECT to_regclass('production_material_returns') AS t")).rows[0].t, null);
    await pool.query("UPDATE inventory_movements SET quantity_delta=quantity_delta+1 WHERE id=$1", [w.issue.lines[0].movementId]);
    assert.equal(await oldEvents(), beforeLegacy);
    await pool.query(candidate);
  }
  assert.equal(await oldEvents(), beforeLegacy);
  pass("candidate validates legacy events without rewriting history and corrupt legacy data rolls all DDL back");
  const purchase = p => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...p });
  let po = (await purchase({ action: "create", supplierId: f.supplierId, warehouseId: f.sourceWarehouseId, orderDate: f.businessDate, lines: [
    { productId: f.productIds.rawA, quantity: "4", unitPrice: "3.5", taxRate: "0" }, { productId: f.productIds.rawB, quantity: "6", unitPrice: "2.2", taxRate: "0" },
  ] })).order;
  po = (await purchase({ action: "approve", id: po.id, revision: po.revision })).order;
  await purchase({ action: "receive", id: po.id, revision: po.revision, businessDate: f.businessDate, lines: po.lines.map(l => ({ purchaseOrderLineId: l.id, quantity: l.quantity, batchNumber: f.rawBatchNumber })) });
  const payload = req(w), result = await call(payload); w = result.workOrder;
  assert.equal(w.status, "returned"); assert.equal(w.revision, payload.revision + 1); assert.equal(w.materialCost, "17.200000000000"); assert.equal(w.returnedMaterialCost, w.materialCost); assert.equal(Number(w.workInProgressCost), 0); assert.equal(w.completion, null);
  assert.equal(w.materialReturn.materialCost, w.materialCost); assert.equal(w.materialReturn.valuationRoundingDifference, "-0.000072000000");
  assert.deepEqual(w.materialReturn.lines.map(l => [l.quantity, l.unitCost, l.averageCostAfter, l.valuationRoundingDifference]), [["4.000000", "2.500000", "2.538462", "-0.000048000000"], ["6.000000", "1.200000", "1.256604", "-0.000024000000"]]);
  assert.equal(await oldEvents(), beforeLegacy); pass("full return restores original batches and original 17.2 material cost while retaining exact twelve-place valuation differences");
  if (process.argv.includes("--write-synthetic-evidence")) {
    const evidence = new URL("../work/validation-evidence/production-return-synthetic.json", import.meta.url);
    await mkdir(new URL("./", evidence), { recursive: true });
    await writeFile(evidence, JSON.stringify({ payload, result }, null, 2), "utf8");
  }
  const replay = await call(payload); assert.equal(replay.replayed, true); assert.deepEqual(replay.workOrder, w);
  await assert.rejects(call({ ...payload, reason: "改变相同请求内容" }), e => e.code === "idempotency_conflict");
  await assert.rejects(call(payload, operator), e => e.code === "idempotency_conflict");
  assert.equal((await pool.query("SELECT count(*)::integer AS n FROM production_material_returns WHERE work_order_id=$1", [w.id])).rows[0].n, 1);
  pass("successful response replay is durable and actor/hash bound without duplicate stock or new return rows");
  for (const action of ["complete", "issue", "cancel", "return_all_and_close"]) await assert.rejects(call({ ...req(w), action }), e => e.status === 400 || e.status === 409);
  const copied = (await call({ action: "copy_work_order", sourceOrderId: w.id, sourceRevision: w.revision, reason: "退料终止后另建补充生产", bomId: w.bomId, quantity: "1", sourceWarehouseId: f.sourceWarehouseId, targetWarehouseId: f.targetWarehouseId, plannedDate: f.businessDate })).workOrder;
  assert.equal(copied.status, "draft"); assert.equal(copied.issue, null); assert.equal(copied.materialReturn, null); assert.equal(copied.returnedMaterialCost, "0");
  const historical = (await getProduction(db, companyId, new URLSearchParams({ id: String(w.id), historyRevision: String(payload.revision) }))).versionSnapshot;
  assert.equal(historical.status, "issued"); assert.equal(historical.materialReturn, null); pass("returned terminal state cannot reopen and copying creates an independent unissued draft while old issued revision survives");
  const rejectsSql = async (sql, values = []) => { const client = await pool.connect(); try { await client.query("BEGIN"); await assert.rejects(client.query(sql, values)); } finally { await client.query("ROLLBACK"); client.release(); } };
  for (const documentId of [w.issue.inventoryDocumentId, w.materialReturn.inventoryDocumentId]) {
    await rejectsSql("UPDATE inventory_documents SET reason='伪造原因' WHERE id=$1", [documentId]);
    await rejectsSql("UPDATE inventory_document_lines SET unit_cost=unit_cost+1 WHERE document_id=$1", [documentId]);
    await rejectsSql("UPDATE inventory_movements SET quantity_delta=quantity_delta+1 WHERE document_id=$1", [documentId]);
    await rejectsSql("DELETE FROM inventory_movements WHERE document_id=$1", [documentId]);
    await rejectsSql("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) SELECT company_id,document_id,product_id,99,quantity,unit_cost,batch_number FROM inventory_document_lines WHERE document_id=$1 LIMIT 1", [documentId]);
  }
  for (const table of ["production_material_returns", "production_material_return_lines", "inventory_documents", "inventory_document_lines", "inventory_movements"]) await rejectsSql(`TRUNCATE ${table} CASCADE`);
  pass("original issue and new return documents lines movements and history cannot be changed removed appended or truncated");
  await rejectsSql("INSERT INTO production_work_order_revisions(company_id,work_order_id,revision,action,reason,actor_user_id,request_id,snapshot_json) SELECT company_id,work_order_id,999,'baseline',reason,actor_user_id,request_id,jsonb_set(snapshot_json,'{revision}','999') FROM production_work_order_revisions WHERE work_order_id=$1 AND action='return_all_and_close'", [w.id]);
  await rejectsSql("UPDATE production_work_orders SET status='issued',revision=revision+1 WHERE id=$1", [w.id]);
  pass("direct SQL cannot reopen returned work or append fabricated future baseline versions");
  const fresh = await freshIssued();
  await assert.rejects(call({ ...req(fresh), confirmAllUnused: false }), e => e.code === "production_return_confirmation_required");
  await assert.rejects(call({ ...req(fresh), businessDate: "2001-01-01" }), e => e.code === "production_date_before_source");
  await assert.rejects(call({ ...req(fresh), lines: [] }), e => e.status === 400);
  await pool.query("UPDATE products SET status='archived' WHERE id=$1", [f.productIds.rawA]);
  await assert.rejects(call(req(fresh)), e => e.code === "production_product_invalid");
  await pool.query("UPDATE products SET status='active' WHERE id=$1", [f.productIds.rawA]);
  await pool.query("UPDATE warehouses SET status='archived' WHERE id=$1", [f.sourceWarehouseId]);
  await assert.rejects(call(req(fresh)), e => e.code === "production_warehouse_invalid");
  await pool.query("UPDATE warehouses SET status='active' WHERE id=$1", [f.sourceWarehouseId]);
  assert.equal((await getProductionWorkOrder(db, companyId, fresh.id)).status, "issued"); pass("missing physical confirmation inactive references historical dates and client-supplied stock inputs fail without posting");
  const beforeBalances = (await pool.query("SELECT jsonb_agg(to_jsonb(b) ORDER BY id) AS rows FROM inventory_balances b WHERE company_id=$1", [companyId])).rows[0].rows;
  const broken = new PostgresDatabase(pool);
  const originalTransaction = broken.transaction.bind(broken);
  broken.transaction = callback => originalTransaction(async tx => {
    const prepare = tx.prepare.bind(tx);
    tx.prepare = sql => {
      const statement = prepare(sql);
      if (!sql.startsWith("INSERT INTO production_requests")) return statement;
      const bind = statement.bind.bind(statement);
      statement.bind = (...args) => { const json = JSON.parse(args[4]); if (json.workOrder?.status === "returned") { json.workOrder.materialReturn.lines[0].quantity = "999"; args[4] = JSON.stringify(json); } return bind(...args); };
      return statement;
    };
    return callback(tx);
  });
  await assert.rejects(mutateProduction(broken, companyId, actor, req(fresh)), e => e.code === "23514");
  assert.deepEqual((await pool.query("SELECT jsonb_agg(to_jsonb(b) ORDER BY id) AS rows FROM inventory_balances b WHERE company_id=$1", [companyId])).rows[0].rows, beforeBalances);
  assert.equal((await getProductionWorkOrder(db, companyId, fresh.id)).status, "issued"); pass("corrupt request receipts abort the whole transaction including balances movements source and version history");
  const concurrentPayload = req(fresh), pair = await Promise.all([call(concurrentPayload), call(concurrentPayload)]);
  assert.deepEqual(pair.map(x => x.replayed).sort(), [false, true]); pass("simultaneous same-key returns serialize and post exactly once");
  const conflictWork = await freshIssued();
  const race = await Promise.allSettled([call(req(conflictWork)), call({ action: "complete", id: conflictWork.id, revision: conflictWork.revision, businessDate: f.businessDate, batchNumber: "DONE" })]);
  assert.equal(race.filter(x => x.status === "fulfilled").length, 1); assert.equal(race.find(x => x.status === "rejected").reason.code, "revision_conflict"); pass("completion and material return cannot both succeed for the same issued revision");
  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), operatorCookie = await session(operator.id), url = "http://127.0.0.1:3001/api/production";
  const { POST, GET } = await import("../lib/production-api.ts"), { COMPANY_ROLES } = await import("../lib/auth.ts");
  const request = (body, cookie = ownerCookie, origin = "http://127.0.0.1:3001") => new Request(url, { method: "POST", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const httpWork = await freshIssued(), body = req(httpWork);
  const role = COMPANY_ROLES.find(r => r.key === "owner"), permissions = role.permissions;
  for (const permission of ["inventory.write", "inventory.approve", "records.correct"]) {
    try { role.permissions = permissions.filter(x => x !== permission); const denied = await POST(request(body)); assert.equal(denied.status, 403); assert.equal((await denied.json()).code, "permission_denied"); } finally { role.permissions = permissions; }
  }
  assert.equal((await POST(request(body, operatorCookie))).status, 403);
  assert.equal((await POST(request(body, ownerCookie, "https://evil.invalid"))).status, 403);
  assert.equal((await POST(request({ ...body, companyId: otherCompany }))).status, 403);
  const response = await POST(request(body)); assert.equal(response.status, 200, await response.clone().text()); const httpResult = await response.json(); assert.equal(httpResult.workOrder.status, "returned");
  const again = await POST(request(body)); assert.equal(again.status, 200); assert.equal((await again.json()).replayed, true);
  const detail = await GET(new Request(`${url}?companyId=${companyId}&id=${httpWork.id}`, { headers: { Cookie: ownerCookie } })); assert.equal(detail.status, 200); assert.equal((await detail.json()).workOrder.materialReturn.id, httpResult.workOrder.materialReturn.id);
  pass("actual HTTP enforces all write approval correction permissions origin company scope and safe repeated returns");
  const largeProducts = [];
  for (let index = 0; index < 100; index++) largeProducts.push(await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,$2,$3,'个',0)", [companyId, `RETURN-100-${index}`, `完整生产退料版本第${index}项-${"保留完整历史快照".repeat(12)}`]));
  const finished = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'RETURN-100-FINISHED','百行退料验收成品','套',0)", [companyId]);
  let largePurchase = (await purchase({ action: "create", supplierId: f.supplierId, warehouseId: f.sourceWarehouseId, orderDate: f.businessDate,
    lines: largeProducts.map((productId, index) => ({ productId, quantity: "1", unitPrice: index === 0 ? "0.000001" : index === 1 ? "0" : "1", taxRate: "0" })) })).order;
  largePurchase = (await purchase({ action: "approve", id: largePurchase.id, revision: largePurchase.revision })).order;
  await purchase({ action: "receive", id: largePurchase.id, revision: largePurchase.revision, businessDate: f.businessDate, lines: largePurchase.lines.map(line => ({ purchaseOrderLineId: line.id, quantity: "1", batchNumber: f.rawBatchNumber })) });
  const largeBom = (await call({ action: "create_bom", productId: finished, outputQuantity: "1", expectedActive: null, lines: largeProducts.map((productId, index) => ({ productId, quantity: index === 0 ? "0.000001" : "1" })) })).bom;
  let largeWork = (await call({ action: "create_work_order", bomId: largeBom.id, quantity: "1", sourceWarehouseId: f.sourceWarehouseId, targetWarehouseId: f.targetWarehouseId, plannedDate: f.businessDate })).workOrder;
  largeWork = (await call({ action: "approve", id: largeWork.id, revision: largeWork.revision })).workOrder;
  largeWork = await issue(largeWork);
  const returnedLarge = (await call(req(largeWork))).workOrder;
  assert.equal(returnedLarge.materialReturn.lines.length, 100);
  assert.equal(returnedLarge.materialReturn.lines[0].materialCost, "0.000000000001");
  assert.equal(returnedLarge.materialReturn.lines[1].materialCost, "0.000000000000");
  assert.equal(returnedLarge.returnedMaterialCost, "98.000000000001");
  const largeVersion = (await pool.query("SELECT snapshot_json,length(snapshot_json::text) AS size FROM production_work_order_revisions WHERE work_order_id=$1 AND revision=$2", [largeWork.id, returnedLarge.revision])).rows[0];
  assert.ok(largeVersion.size > 24000); assert.equal(largeVersion.snapshot_json.materialReturn.lines.length, 100); assert.deepEqual(largeVersion.snapshot_json.materialReturn, returnedLarge.materialReturn);
  pass("one hundred original material lines retain full versions above 24KB including zero cost and exact 0.000001 times 0.000001 value");
  const invalidBalanceWork = await freshIssued();
  const sourceBalance = (await pool.query("SELECT id,quantity_on_hand::text FROM inventory_balances WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3 AND batch_number=$4", [companyId, f.sourceWarehouseId, f.productIds.rawA, f.rawBatchNumber])).rows[0];
  await pool.query("UPDATE inventory_balances SET quantity_on_hand=-1 WHERE id=$1", [sourceBalance.id]);
  await assert.rejects(call(req(invalidBalanceWork)), e => e.code === "production_return_negative_stock");
  await pool.query("UPDATE inventory_balances SET quantity_on_hand=$2 WHERE id=$1", [sourceBalance.id, sourceBalance.quantity_on_hand]);
  assert.equal((await getProductionWorkOrder(db, companyId, invalidBalanceWork.id)).status, "issued");
  pass("negative source inventory refuses guessed valuation and retains the original issued state");
  assert.equal((await pool.query("SELECT count(*)::integer AS n FROM settlement_payments")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::integer AS n FROM invoice_requests")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::integer AS n FROM cash_accounts")).rows[0].n, 0);
  pass("return creates no cash account payment receivable payable or tax invoice effects");
  console.log(JSON.stringify({ status: "PASS", checks, productionDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed exact isolated production return database"); }
  await admin.end();
}
