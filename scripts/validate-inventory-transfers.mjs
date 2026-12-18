import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-transfers-validation")) throw new Error("Requires --confirm-isolated-transfers-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is accepted");
const name = `zhixu_validation_transfers_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_transfers_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const { mutateInventoryTransfer, getInventoryTransfers, getInventoryTransfer } = await import("../lib/inventory-transfer-service.ts");
  const { getInventoryDocuments } = await import("../lib/inventory-documents-service.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('调拨隔离验证','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('其他公司验证','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('transfer-owner','调拨审核人',0)"), displayName: "调拨审核人" };
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'SUP','调拨验证供应商')", [companyId]);
  const warehouse = (code, company = companyId, batch = 1) => insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,$2,$2,$3)", [company, code, batch]);
  const source = await warehouse("SOURCE"), dest = await warehouse("DEST"), ordinary = await warehouse("ORDINARY", companyId, 0), foreign = await warehouse("FOREIGN", foreignCompany);
  const product = label => insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,$2,$3,'个')", [companyId, randomUUID(), label]);
  const call = p => mutateInventoryTransfer(db, companyId, actor, { companyId, requestId: randomUUID(), ...p });
  const rejected = (promise, code) => assert.rejects(promise, e => e.code === code);
  const receive = async (productId, qty, price, warehouseId = source, day = "2026-01-01", batchNumber = "B1") => {
    const purchase = p => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...p });
    let o = (await purchase({ action: "create", supplierId, warehouseId, orderDate: day, lines: [{ productId, quantity: qty, unitPrice: price, taxRate: "0" }] })).order;
    o = (await purchase({ action: "approve", id: o.id, revision: o.revision })).order;
    return purchase({ action: "receive", id: o.id, revision: o.revision, businessDate: day, lines: [{ purchaseOrderLineId: o.lines[0].id, quantity: qty, batchNumber }] });
  };
  const draft = (productId, qty = "3", extra = {}) => ({ action: "create", sourceWarehouseId: source, targetWarehouseId: dest, businessDate: "2026-01-02", reason: "同公司仓库补货调拨", lines: [{ productId, quantity: qty, sourceBatchNumber: "B1", targetBatchNumber: "D1" }], ...extra });
  const action = (action, t, extra = {}) => ({ action, id: t.id, revision: t.revision, ...extra });
  const stock = async (productId, warehouseId = source, batchNumber = "B1") => (await pool.query("SELECT quantity_on_hand::text AS qty,average_cost::text AS cost FROM inventory_balances WHERE company_id=$1 AND product_id=$2 AND warehouse_id=$3 AND batch_number=$4", [companyId, productId, warehouseId, batchNumber])).rows[0];
  const p1 = await product("加权成本验证"); await receive(p1, "10", "2"); await receive(p1, "2", "1", dest, "2026-01-01", "D1");
  const create = { ...draft(p1, "1"), requestId: randomUUID() };
  let t = (await call(create)).transfer;
  assert.equal(t.status, "draft"); assert.equal(t.lines[0].unitCost, null); assert.equal((await stock(p1)).qty, "10.000000");
  assert.equal((await call(create)).replayed, true);
  const approve = { ...action("approve", t), requestId: randomUUID() };
  t = (await call(approve)).transfer;
  assert.equal(t.status, "posted"); assert.equal(t.lines[0].unitCost, "2.000000"); assert.equal(t.lines[0].stockCostAmount, "2.000000000000");
  assert.equal(t.lines[0].valuationRoundingDifference, "0.000001000000");
  assert.deepEqual(await stock(p1), { qty: "9.000000", cost: "2.000000" }); assert.deepEqual(await stock(p1, dest, "D1"), { qty: "3.000000", cost: "1.333333" });
  const totals = (await pool.query("SELECT SUM(quantity_delta)::text AS qty,SUM(quantity_delta*unit_cost)::text AS cost,COUNT(*)::integer AS count FROM inventory_movements WHERE document_id=$1", [t.documentId])).rows[0];
  assert.deepEqual(totals, { qty: "0.000000", cost: "0.000000000000", count: 2 });
  assert.equal((await call(approve)).replayed, true); assert.equal((await stock(p1)).qty, "9.000000");
  await rejected(call(action("approve", t)), "transfer_not_draft"); await rejected(call({ ...approve, id: t.id + 1 }), "idempotency_conflict");
  pass("draft changes no inventory; approval posts matched out/in quantity and cost once, with explicit 12-digit rounding residual");

  const reverse = { ...action("reverse", t, { businessDate: "2026-01-03", reason: "录入仓库有误进行冲销" }), requestId: randomUUID() };
  t = (await call(reverse)).transfer;
  assert.equal(t.status, "reversed"); assert.ok(t.reversal.documentNumber); assert.deepEqual(await stock(p1), { qty: "10.000000", cost: "2.000000" }); assert.deepEqual(await stock(p1, dest, "D1"), { qty: "2.000000", cost: "1.000000" });
  assert.equal((await call(reverse)).replayed, true); await rejected(call(action("reverse", t, { businessDate: "2026-01-03", reason: "重复冲销应当拒绝" })), "transfer_not_reversible");
  const originalDoc = (await pool.query("SELECT status FROM inventory_documents WHERE id=$1", [t.documentId])).rows[0]; assert.equal(originalDoc.status, "posted");
  assert.equal((await pool.query("SELECT COUNT(*)::integer AS n FROM inventory_movements WHERE document_id=$1 AND reversal_of_id IS NOT NULL", [t.reversal.documentId])).rows[0].n, 2);
  pass("reversal restores exact pre-transfer averages, appends inverse movements, and preserves original approved document");

  const p2 = await product("预占验证"); await receive(p2, "5", "3");
  await pool.query("UPDATE inventory_balances SET quantity_reserved=4 WHERE company_id=$1 AND product_id=$2", [companyId, p2]);
  let blocked = (await call(draft(p2, "2"))).transfer;
  await rejected(call(action("approve", blocked)), "transfer_insufficient_stock"); assert.equal((await getInventoryTransfer(db, companyId, blocked.id)).status, "draft"); assert.equal(await stock(p2, dest, "D1"), undefined);
  await pool.query("UPDATE inventory_balances SET quantity_reserved=0 WHERE company_id=$1 AND product_id=$2", [companyId, p2]);
  blocked = (await call(action("approve", blocked))).transfer;
  await pool.query("UPDATE inventory_balances SET quantity_reserved=2 WHERE company_id=$1 AND product_id=$2 AND warehouse_id=$3", [companyId, p2, dest]);
  await rejected(call(action("reverse", blocked, { businessDate: "2026-01-03", reason: "目标库存预占不能冲销" })), "transfer_reversal_stock_conflict");
  assert.equal((await getInventoryTransfer(db, companyId, blocked.id)).status, "posted"); assert.equal((await stock(p2)).qty, "3.000000");
  pass("source and destination reservations prevent overdraw and failed reversal atomically leaves both balances untouched");

  const p3 = await product("后续流水验证"); await receive(p3, "10", "2");
  let later = (await call(draft(p3))).transfer; later = (await call(action("approve", later))).transfer;
  await receive(p3, "1", "9", dest, "2026-01-03", "D1");
  await rejected(call(action("reverse", later, { businessDate: "2026-01-04", reason: "有后续业务不应重算历史" })), "transfer_reversal_later_movement");
  let old = (await call(draft(p3, "1"))).transfer;
  await rejected(call(action("approve", old)), "transfer_backdate_conflict");
  old = (await call(action("cancel", old, { reason: "过早日期草稿取消重建" }))).transfer; assert.equal(old.status, "cancelled");
  await rejected(call(action("cancel", later, { reason: "禁止取消已过账单据" })), "transfer_not_draft");
  pass("backdated costs and reversal across subsequent movements are blocked, while unposted drafts can be cancelled with reason");

  await rejected(call(draft(p3, "1", { targetWarehouseId: source })), "transfer_same_warehouse");
  await rejected(call(draft(p3, "1", { targetWarehouseId: foreign })), "transfer_invalid_warehouse");
  await rejected(getInventoryTransfer(db, foreignCompany, later.id), "transfer_not_found");
  await rejected(call(draft(p3, "1", { targetWarehouseId: ordinary })), "transfer_invalid_batch");
  const normal = await call(draft(p3, "1", { targetWarehouseId: ordinary, businessDate: "2026-01-04", lines: [{ productId: p3, quantity: "1", sourceBatchNumber: "B1", targetBatchNumber: "" }] }));
  const outcomes = await Promise.allSettled([call(action("approve", normal.transfer)), call(action("approve", normal.transfer))]);
  assert.equal(outcomes.filter(r => r.status === "fulfilled").length, 1); assert.equal(outcomes.find(r => r.status === "rejected").reason.code, "revision_conflict");
  assert.equal((await stock(p3, ordinary, "")).qty, "1.000000");
  pass("tenant, warehouse batch rules and concurrent approve serialize correctly without duplicate physical movement");

  const p4 = await product("多行原子验证"), p5 = await product("缺货行验证"); await receive(p4, "5", "0");
  const multi = (await call(draft(p4, "2", { lines: [{ productId: p4, quantity: "2", sourceBatchNumber: "B1", targetBatchNumber: "D1" }, { productId: p5, quantity: "1", sourceBatchNumber: "B1", targetBatchNumber: "D1" }] }))).transfer;
  await rejected(call(action("approve", multi)), "transfer_insufficient_stock"); assert.equal((await stock(p4)).qty, "5.000000"); assert.equal(await stock(p4, dest, "D1"), undefined);
  const zero = (await call(draft(p4))).transfer; const zeroPost = (await call(action("approve", zero))).transfer; assert.equal(zeroPost.lines[0].stockCostAmount, "0.000000000000");
  pass("multi-line failure rolls back earlier lines and genuine zero-cost goods transfer without fabricated value");

  await assert.rejects(pool.query("UPDATE inventory_movements SET unit_cost=999 WHERE document_id=$1", [later.documentId]), e => e.code === "55000");
  await assert.rejects(pool.query("DELETE FROM inventory_transfer_lines WHERE transfer_id=$1", [later.id]), e => e.code === "55000");
  await assert.rejects(pool.query("UPDATE inventory_documents SET business_date='2026-01-01' WHERE id=$1", [later.documentId]), e => e.code === "55000");
  await assert.rejects(pool.query("UPDATE products SET unit='箱' WHERE id=$1", [p3]), e => e.code === "55000");
  const fake = (await call(draft(p3, "1", { businessDate: "2026-01-04" }))).transfer;
  await assert.rejects(pool.query("UPDATE inventory_documents SET status='posted',approved_by_user_id=$1,approved_at=now(),revision=revision+1 WHERE id=$2", [actor.id, fake.documentId]), e => e.code === "23514");
  const list = await getInventoryTransfers(db, companyId, new URLSearchParams({ page: "1", pageSize: "2", status: "posted" })); assert.equal(list.transfers.length, 2); assert.ok(list.total >= 3);
  const detail = await getInventoryTransfers(db, companyId, new URLSearchParams({ id: String(fake.id) })); assert.ok(detail.stock.some(s => s.productId === p3));
  assert.equal((await getInventoryTransfers(db, foreignCompany, new URLSearchParams())).total, 0);
  pass("database enforces immutable posted snapshots, paired movement completeness and referenced units; filtered lists retain company isolation");

  await pool.query("UPDATE products SET name='当前名称已经变化',code='CURRENT-CODE' WHERE id=$1", [p1]);
  const inventoryDetail = (await getInventoryDocuments(db, companyId, new URLSearchParams({ id: String(t.documentId) }))).document;
  assert.equal(inventoryDetail.lines[0].productName, "加权成本验证"); assert.equal(inventoryDetail.lines[0].identitySource, "business_snapshot");
  assert.equal(inventoryDetail.lines[0].costAmount, "2.000000000000"); assert.equal(inventoryDetail.movements.length, 2); assert.equal(inventoryDetail.netMovementCost, "0.000000000000");
  assert.ok(inventoryDetail.movements.every(m => m.reversedBy?.documentId === t.reversal.documentId));
  assert.ok(inventoryDetail.relatedDocuments.some(d => d.relation === "reversal" && d.id === t.reversal.documentId));
  const inverseDetail = (await getInventoryDocuments(db, companyId, new URLSearchParams({ id: String(t.reversal.documentId) }))).document;
  assert.equal(inverseDetail.lines[0].productName, "加权成本验证");
  assert.ok(inverseDetail.movements.every(m => m.reversalOf?.documentId === t.documentId));
  assert.ok(inverseDetail.relatedDocuments.some(d => d.relation === "reversal_source" && d.id === t.documentId));
  await rejected(getInventoryDocuments(db, foreignCompany, new URLSearchParams({ id: String(t.documentId) })), "inventory_document_not_found");
  const originFilter = await getInventoryDocuments(db, companyId, new URLSearchParams({ type: "reversal", warehouseId: String(source), productId: String(p1) }));
  assert.ok(originFilter.documents.some(d => d.id === t.reversal.documentId), "warehouse filters include actual movement warehouse, not only reversal header");
  pass("inventory detail preserves historical SKU snapshots and decimal costs and traces original/reversal movements both ways");

  await pool.query(`INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reason,created_by_user_id)
    SELECT $1,'LEGACY-'||i,'opening',DATE '2010-01-01'+(i-1),$2,'draft','历史查询分页隔离夹具',$3 FROM generate_series(1,305) i`, [companyId, source, actor.id]);
  const legacy = await getInventoryDocuments(db, companyId, new URLSearchParams({ q: "LEGACY-", page: "4", pageSize: "100", type: "opening", status: "draft" }));
  assert.equal(legacy.total, 305); assert.equal(legacy.documents.length, 5); assert.equal(legacy.documents[4].businessDate, "2010-01-01");
  const dateRange = await getInventoryDocuments(db, companyId, new URLSearchParams({ q: "LEGACY-", dateFrom: "2010-01-01", dateTo: "2010-01-10", warehouseId: String(source) }));
  assert.equal(dateRange.total, 10); assert.equal(dateRange.documents[0].businessDate, "2010-01-10");
  await rejected(getInventoryDocuments(db, companyId, new URLSearchParams({ dateFrom: "2026-02-30" })), "invalid_date");
  await rejected(getInventoryDocuments(db, companyId, new URLSearchParams({ dateFrom: "2026-02-01", dateTo: "2026-01-01" })), "invalid_date_range");
  assert.equal((await getInventoryDocuments(db, foreignCompany, new URLSearchParams({ q: "LEGACY-" }))).total, 0);
  pass("inventory querying includes all 305 historical records, arbitrary pages, inclusive dates, typed filters and no cross-company rows");

  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('transfer-bootstrap','隔离启动占位','platform_admin',0)");
  const operator = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('transfer-operator','普通操作员',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, actor.id, operator]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), operatorCookie = await session(operator);
  const { GET, POST } = await import("../app/api/inventory-transfers/route.ts");
  const req = (body, cookie = ownerCookie, origin = "http://127.0.0.1:3001") => new Request("http://127.0.0.1:3001/api/inventory-transfers", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookie }, body: JSON.stringify({ companyId, requestId: randomUUID(), ...body }) });
  assert.equal((await POST(req(action("approve", fake), operatorCookie))).status, 403);
  assert.equal((await POST(req(action("approve", fake), ownerCookie, "https://untrusted.example"))).status, 403);
  assert.equal((await GET(new Request(`http://127.0.0.1:3001/api/inventory-transfers?companyId=${foreignCompany}`, { headers: { Cookie: ownerCookie } }))).status, 403);
  const allowed = await POST(req(action("approve", fake))); assert.equal(allowed.status, 200, await allowed.text());
  pass("real HTTP routes reject ordinary staff approval, foreign company access and cross-origin mutation while owner approval succeeds");
  const { GET: getDocuments } = await import("../app/api/inventory-documents/route.ts");
  const documentsResponse = await getDocuments(new Request(`http://127.0.0.1:3001/api/inventory-documents?companyId=${companyId}&id=${t.documentId}`, { headers: { Cookie: ownerCookie } }));
  assert.equal(documentsResponse.status, 200); assert.equal((await documentsResponse.json()).document.movements.length, 2);
  assert.equal((await getDocuments(new Request(`http://127.0.0.1:3001/api/inventory-documents?companyId=${companyId}`))).status, 401);
  assert.equal((await getDocuments(new Request(`http://127.0.0.1:3001/api/inventory-documents?companyId=${foreignCompany}`, { headers: { Cookie: ownerCookie } }))).status, 403);
  pass("read-only inventory-document HTTP route requires session and company stock-read access");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated transfer validation database"); }
  await admin.end();
}
