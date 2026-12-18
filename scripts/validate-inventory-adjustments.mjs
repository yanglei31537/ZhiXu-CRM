import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-inventory-adjustment-validation")) throw new Error("Explicit isolated inventory adjustment validation required");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is allowed");
const name = `zhixu_validation_adjustments_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_adjustments_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks += 1; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const { postInventoryAdjustment, parseInventoryAdjustment } = await import("../lib/inventory-adjustment-service.ts");
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('库存调整验证公司','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('库存隔离验证公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name) VALUES ('adjustment-test-admin','库存验证管理员')"), displayName: "库存验证管理员" };
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'MAIN','正常仓')", [companyId]);
  const negativeWarehouse = await insert("INSERT INTO warehouses(company_id,code,name,allow_negative_stock) VALUES ($1,'NEG','允许负库存仓',1)", [companyId]);
  const batchWarehouse = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'BATCH','批次仓',1)", [companyId]);
  const foreignWarehouse = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'FOREIGN','隔离仓')", [foreignCompany]);
  const product = () => insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,$2,'测试商品','个')", [companyId, randomUUID()]);
  const productId = await product(), secondProduct = await product();
  const foreignProduct = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'OTHER','其他公司商品','个')", [foreignCompany]);
  const input = extra => ({ companyId, action: "adjust", requestId: randomUUID(), warehouseId, productId, businessDate: "2026-01-02", quantityDelta: "10", unitCost: "2.5", reason: "隔离验证库存调整", ...extra });
  const call = extra => postInventoryAdjustment(db, companyId, actor, input(extra));
  const stock = async (id = productId, warehouse = warehouseId) => (await pool.query("SELECT quantity_on_hand::text AS quantity,quantity_reserved::text AS reserved,average_cost::text AS cost FROM inventory_balances WHERE company_id=$1 AND product_id=$2 AND warehouse_id=$3", [companyId, id, warehouse])).rows[0] ?? null;
  const count = async table => Number((await pool.query(`SELECT COUNT(*) AS count FROM ${table}`)).rows[0].count);
  const rejected = (promise, code, field) => assert.rejects(promise, e => e.code === code && (!field || Boolean(e.fieldErrors?.[field])));

  const firstRequest = input({});
  const first = await postInventoryAdjustment(db, companyId, actor, firstRequest);
  const concurrent = await Promise.all(Array.from({ length: 6 }, () => postInventoryAdjustment(db, companyId, actor, firstRequest)));
  assert.ok(concurrent.every(r => r.replayed && r.document.id === first.document.id));
  assert.equal(await count("inventory_documents"), 1); assert.equal(await count("inventory_movements"), 1);
  await rejected(postInventoryAdjustment(db, companyId, actor, { ...firstRequest, quantityDelta: "11" }), "idempotency_conflict", "requestId");
  const otherActor = { id: await insert("INSERT INTO users(username,display_name) VALUES ('adjustment-other-reviewer','另一库存审核人')"), displayName: "另一库存审核人" };
  await rejected(postInventoryAdjustment(db, companyId, otherActor, firstRequest), "idempotency_conflict", "requestId");
  assert.equal((await stock()).quantity, "10.000000");
  pass("durable same-request replay and concurrent retries create one document and movement; changed contents or actor fail");

  await call({ quantityDelta: "10", unitCost: "3.5" });
  assert.equal((await stock()).cost, "3.000000");
  const outgoing = await call({ quantityDelta: "-4", unitCost: "999999" });
  const outgoingLine = (await pool.query("SELECT unit_cost::text AS cost,quantity_delta::text AS quantity FROM inventory_movements WHERE document_id=$1", [outgoing.document.id])).rows[0];
  assert.deepEqual(outgoingLine, { cost: "3.000000", quantity: "-4.000000" });
  assert.equal((await stock()).cost, "3.000000"); assert.equal((await stock()).quantity, "16.000000");
  const originalReplay = await postInventoryAdjustment(db, companyId, actor, firstRequest);
  assert.equal(originalReplay.balances[0].quantityOnHand, "10.000000", "replay returns original committed receipt, not today's balance");
  pass("incoming cost updates moving average while outgoing cost always uses real balance; replay preserves original result");

  const large = await product();
  await call({ productId: large, quantityDelta: "999999999999.000001", unitCost: "0.000001" });
  await call({ productId: large, quantityDelta: "0.000001", unitCost: "0.000001" });
  assert.equal((await stock(large)).quantity, "999999999999.000002");
  for (const quantityDelta of ["0", "-0.000000", "0.0000001", "1e3", "1000000000000", "NaN"]) assert.throws(() => parseInventoryAdjustment(input({ quantityDelta })), e => Boolean(e.fieldErrors?.quantityDelta));
  assert.throws(() => parseInventoryAdjustment(input({ unitCost: "1.0000001" })), e => Boolean(e.fieldErrors?.unitCost));
  pass("six-decimal text arithmetic preserves large quantity precision and rejects silent rounding or exponent forms");

  await pool.query("UPDATE inventory_balances SET quantity_reserved=15 WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3", [companyId, warehouseId, productId]);
  await rejected(call({ quantityDelta: "-2" }), "inventory_reserved_stock", "quantityDelta");
  await pool.query("UPDATE inventory_balances SET quantity_reserved=0 WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3", [companyId, warehouseId, productId]);
  await rejected(call({ quantityDelta: "-17" }), "negative_stock_forbidden", "quantityDelta");
  await call({ warehouseId: negativeWarehouse, quantityDelta: "2", unitCost: "4" });
  await pool.query("UPDATE inventory_balances SET quantity_reserved=1 WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3", [companyId, negativeWarehouse, productId]);
  await rejected(call({ warehouseId: negativeWarehouse, quantityDelta: "-3" }), "inventory_reserved_stock");
  await pool.query("UPDATE inventory_balances SET quantity_reserved=0 WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3", [companyId, negativeWarehouse, productId]);
  const negative = await call({ warehouseId: negativeWarehouse, quantityDelta: "-3", unitCost: "900" });
  assert.equal(negative.warnings[0].code, "negative_stock"); assert.equal((await stock(productId, negativeWarehouse)).cost, "4.000000");
  await rejected(call({ warehouseId: negativeWarehouse, productId: secondProduct, quantityDelta: "-1" }), "inventory_cost_basis_missing");
  pass("reserved stock is protected even when negative stock is enabled; only explicit configured negative stock with known cost is allowed");

  await call({ businessDate: "2026-01-04", quantityDelta: "1" });
  await rejected(call({ businessDate: "2026-01-03" }), "inventory_backdate", "businessDate");
  await rejected(call({ businessDate: "2099-01-01" }), "invalid_business_date", "businessDate");
  await rejected(call({ businessDate: "2026-02-30" }), "invalid_business_date", "businessDate");
  pass("future, invalid and backdated movements cannot rewrite historical moving-average costs");

  const beforeCount = await count("inventory_documents"), beforeMovements = await count("inventory_movements"), beforeRequests = await count("inventory_adjustment_requests");
  const beforeQuantity = (await stock()).quantity;
  await rejected(call({ businessDate: "2026-01-04", lines: [{ productId, quantityDelta: "5", unitCost: "2" }, { productId: foreignProduct, quantityDelta: "1", unitCost: "2" }] }), "product_invalid", "lines.1.productId");
  assert.equal((await stock()).quantity, beforeQuantity); assert.equal(await count("inventory_documents"), beforeCount);
  assert.equal(await count("inventory_movements"), beforeMovements); assert.equal(await count("inventory_adjustment_requests"), beforeRequests);
  await rejected(call({ warehouseId: foreignWarehouse }), "warehouse_invalid", "warehouseId");
  await rejected(call({ lines: [{ productId, quantityDelta: "1" }, { productId, quantityDelta: "-1" }] }), "duplicate_adjustment_line");
  pass("later line failure rolls back earlier stock, documents, movements, audit and request receipt; cross-company sources fail");

  await rejected(call({ warehouseId: batchWarehouse }), "batch_required", "batchNumber");
  await rejected(call({ batchNumber: "NOT-ENABLED" }), "batch_not_enabled", "batchNumber");
  await call({ warehouseId: batchWarehouse, batchNumber: "BATCH-1" });
  await call({ warehouseId: batchWarehouse, batchNumber: "BATCH-2", businessDate: "2026-01-01" });
  pass("batch-managed warehouses require explicit batches and independent batches retain independent date history");

  const concurrentProduct = await product(); await call({ productId: concurrentProduct, quantityDelta: "1" });
  const distinct = await Promise.allSettled([call({ productId: concurrentProduct, quantityDelta: "-1" }), call({ productId: concurrentProduct, quantityDelta: "-1" })]);
  assert.equal(distinct.filter(r => r.status === "fulfilled").length, 1); assert.equal((await stock(concurrentProduct)).quantity, "0.000000");
  const client = await pool.connect(); await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),$1)", [companyId]);
  const lockedOperation = call({ productId: concurrentProduct, quantityDelta: "1" });
  assert.equal(await Promise.race([lockedOperation.then(() => "completed"), new Promise(resolve => setTimeout(() => resolve("blocked"), 100))]), "blocked");
  await client.query("COMMIT"); client.release(); await lockedOperation;
  pass("distinct concurrent outgoing adjustments cannot oversell and wait on the same stock lock as purchasing/sales/production");

  await assert.rejects(pool.query("UPDATE inventory_adjustment_requests SET request_hash=repeat('a',64) WHERE document_id=$1", [first.document.id]), /immutable/);
  await assert.rejects(pool.query("DELETE FROM inventory_adjustment_requests WHERE document_id=$1", [first.document.id]), /immutable/);
  const unmappedDocument = await insert("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,created_by_user_id) VALUES ($1,'UNMAPPED-VALIDATION','adjustment','2026-01-02',$2,$3)", [companyId, warehouseId, actor.id]);
  await assert.rejects(pool.query("INSERT INTO inventory_adjustment_requests(company_id,request_id,request_hash,document_id,actor_user_id,response_json) VALUES ($1,$2,repeat('a',64),$3,$4,'{}')", [foreignCompany, randomUUID(), unmappedDocument, actor.id]), /foreign key/);
  pass("database enforces tenant-linked immutable idempotency receipts");

  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('adjustment-bootstrap','隔离启动占位','platform_admin',0)");
  const operator = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('adjustment-operator','普通操作员',0)");
  await pool.query("UPDATE users SET must_change_password=0 WHERE id=$1", [actor.id]);
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, actor.id, operator]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), operatorCookie = await session(operator);
  const { GET, POST } = await import("../app/api/inventory/route.ts");
  const req = (payload, cookie = ownerCookie, origin = "http://127.0.0.1:3001") => new Request("http://127.0.0.1:3001/api/inventory", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookie }, body: JSON.stringify(payload) });
  assert.equal((await POST(req(input({}), operatorCookie))).status, 403);
  assert.equal((await POST(req(input({}), ownerCookie, "https://untrusted.example"))).status, 403);
  assert.equal((await GET(new Request(`http://127.0.0.1:3001/api/inventory?companyId=${foreignCompany}`, { headers: { Cookie: ownerCookie } }))).status, 403);
  const bad = await POST(req(input({ quantityDelta: "0.0000001" }))); assert.equal(bad.status, 400); assert.ok((await bad.json()).fieldErrors.quantityDelta);
  const routeRequest = input({ quantityDelta: "0.000001", businessDate: "2026-01-04" });
  const posted = await POST(req(routeRequest)); assert.equal(posted.status, 201, await posted.clone().text());
  const replayed = await POST(req(routeRequest)); assert.equal(replayed.status, 200); assert.equal((await replayed.json()).replayed, true);
  const clash = await POST(req({ ...routeRequest, reason: "提交内容变化验证" })); assert.equal(clash.status, 409); assert.ok((await clash.json()).fieldErrors.requestId);
  const list = await GET(new Request(`http://127.0.0.1:3001/api/inventory?companyId=${companyId}`, { headers: { Cookie: ownerCookie } }));
  assert.equal(list.status, 200); assert.equal((await list.json()).balances.find(b => b.productId === large).quantity, "999999999999.000002");
  pass("real route permissions, CSRF checks, inline validation errors, replay statuses and precise inventory reads are verified");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated inventory adjustment validation database"); }
  await admin.end();
}
