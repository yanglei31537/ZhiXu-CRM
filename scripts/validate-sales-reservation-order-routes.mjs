import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-sales-reservation-order-routes")) throw new Error("Explicit isolated validation flag required");
const source = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1"].includes(source.hostname) && source.port === "55432");
const name = `zhixu_validation_reservation_orders_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_reservation_orders_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: source.href, max: 1 });
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External network forbidden during isolated validation"); };
let pool, created = false, groups = 0;
const pass = label => { groups++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(source.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 6 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const ready = (await pool.query("SELECT to_regclass('public.sales_stock_reservations') IS NOT NULL AS ready")).rows[0].ready;
  if (!ready) await pool.query(await readFile(new URL("../drizzle-postgres/0060_sales_stock_reservations.sql", import.meta.url), "utf8"));
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { POST } = await import("../app/api/sales-fulfillment/route.ts");
  const { PUT, DELETE } = await import("../app/api/orders/[id]/route.ts");
  const insert = async (sql, args = []) => Number((await pool.query(`${sql} RETURNING id`, args)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('预占订单路由隔离验证','TESTCOMPANY0000001')");
  const userId = await insert("INSERT INTO users(username,display_name,must_change_password,global_role) VALUES ('reservation-route-owner','预占路由验证',0,'platform_admin')");
  const viewerId = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('reservation-route-viewer','预占只读验证',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'viewer')", [companyId, userId, viewerId]);
  const actor = { id: userId, displayName: "预占路由验证" };
  const cookie = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '20 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await cookie(userId), viewerCookie = await cookie(viewerId);
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S','测试供应商')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'W','测试仓库',1)", [companyId]);
  const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'P','测试商品','件',0)", [companyId]);
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'G','测试客户集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C','测试客户')", [companyId, groupId]);
  let po = (await mutatePurchasing(db, companyId, actor, { companyId, action: "create", requestId: randomUUID(), supplierId, warehouseId, orderDate: "2026-01-01", lines: [{ productId, quantity: "100", unitPrice: "2", taxRate: "0" }] })).order;
  po = (await mutatePurchasing(db, companyId, actor, { companyId, action: "approve", requestId: randomUUID(), id: po.id, revision: po.revision })).order;
  await mutatePurchasing(db, companyId, actor, { companyId, action: "receive", requestId: randomUUID(), id: po.id, revision: po.revision, businessDate: "2026-01-02", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "100", batchNumber: "B1" }] });
  const order = async () => {
    const id = await insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status) VALUES ($1,$2,$3,$4,'2026-01-01',100,0,100,0,'stored')", [companyId, randomUUID(), groupId, customerId]);
    const itemId = await insert("INSERT INTO order_items(company_id,order_id,line_number,product_id,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,1,$3,'P','测试商品',10,'件',10,100,0,100,0)", [companyId, id, productId]);
    return { id, itemId };
  };
  const revision = async id => Number((await pool.query("SELECT revision FROM orders WHERE id=$1", [id])).rows[0].revision);
  const call = async (method, id, payload, expected = 200, actorCookie = ownerCookie) => {
    const request = new Request(`http://127.0.0.1:3001/api/${method === "POST" ? "sales-fulfillment" : `orders/${id}`}`, { method, headers: { Origin: "http://127.0.0.1:3001", Cookie: actorCookie, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const response = await (method === "POST" ? POST(request) : (method === "PUT" ? PUT : DELETE)(request, { params: Promise.resolve({ id: String(id) }) }));
    const body = await response.json(); if (expected !== null) assert.equal(response.status, expected, JSON.stringify(body)); return { status: response.status, body };
  };
  const reservePayload = async o => ({ companyId, action: "reserve_stock", requestId: randomUUID(), id: o.id, revision: await revision(o.id), warehouseId, reason: "测试销售订单预占", lines: [{ orderItemId: o.itemId, quantity: "5", batchNumber: "B1" }] });
  const a = await order(), payload = await reservePayload(a);
  await call("POST", a.id, payload, 403, viewerCookie);
  assert.equal((await pool.query("SELECT COUNT(*)::integer n FROM sales_stock_reservations")).rows[0].n, 0);
  const reserved = (await call("POST", a.id, payload)).body;
  assert.equal(reserved.reservations.length, 1);
  pass("actual authenticated reservation route denies viewer before creating facts and accepts authorized owner");
  for (const method of ["PUT", "DELETE"]) {
    const response = await call(method, a.id, { revision: await revision(a.id), reason: "测试预占保护订单", ...(method === "PUT" ? { customerOrderNumber: "BLOCKED" } : {}) }, 409);
    assert.equal(response.body.code, "sales_reservation_active");
  }
  assert.equal(await revision(a.id), 2);
  assert.equal((await pool.query("SELECT quantity_reserved::text n FROM inventory_balances WHERE company_id=$1", [companyId])).rows[0].n, "5.000000");
  pass("actual PUT and DELETE refuse active reservations without changing order revision or reserved balance");
  await call("POST", a.id, { companyId, action: "release_stock", requestId: randomUUID(), id: a.id, revision: await revision(a.id), reason: "测试释放订单预占", lines: [{ reservationId: reserved.reservations[0].id, quantity: "5" }] });
  await call("PUT", a.id, { revision: await revision(a.id), reason: "释放后修正客户单号", customerOrderNumber: "RELEASED-CORRECTION" });
  const items = (await pool.query(`SELECT id,product_code AS "productCode",product_name AS "productName",COALESCE(specification,'') AS specification,quantity::text AS quantity,
    unit,unit_price::text AS "unitPrice",amount_including_tax::text AS "amountIncludingTax",tax_rate::text AS "taxRate" FROM order_items WHERE order_id=$1`, [a.id])).rows;
  items[0].unit = "盒";
  assert.equal((await call("PUT", a.id, { revision: await revision(a.id), reason: "测试不允许替换单位", items }, 409)).body.code, "sales_reservation_source_locked");
  items[0].unit = "件"; items[0].quantity = "8"; items[0].amountIncludingTax = "80";
  await call("PUT", a.id, { revision: await revision(a.id), reason: "释放后修正剩余数量", items, amountIncludingTax: "80", taxRate: "0" });
  assert.equal((await pool.query("SELECT quantity::text n FROM order_items WHERE id=$1", [a.itemId])).rows[0].n, "8.0000");
  await call("DELETE", a.id, { revision: await revision(a.id), reason: "释放后取消测试订单" });
  assert.equal((await pool.query("SELECT status FROM orders WHERE id=$1", [a.id])).rows[0].status, "cancelled");
  assert.equal((await pool.query("SELECT COUNT(*)::integer n FROM sales_stock_reservations WHERE order_id=$1", [a.id])).rows[0].n, 1);
  pass("full release allows correction and soft cancellation while immutable product identity and reservation history remain");
  const b = await order(), concurrentReserve = await reservePayload(b);
  const results = await Promise.all([
    call("POST", b.id, concurrentReserve, null),
    call("PUT", b.id, { revision: 1, reason: "并发校正客户订单号", customerOrderNumber: "CONCURRENT-CORRECTION" }, null),
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]); assert.equal(await revision(b.id), 2);
  pass("real concurrent source correction and reservation serialize without deadlock or stale double commit");
  for (const table of ["sales_shipments", "settlement_bills", "settlement_payments", "invoice_requests"]) {
    assert.equal((await pool.query(`SELECT COUNT(*)::integer n FROM ${table}`)).rows[0].n, 0, table);
  }
  assert.equal((await pool.query("SELECT COUNT(*)::integer n FROM inventory_movements")).rows[0].n, 1);
  pass("reservation release and correction never invent shipment cash invoice or additional physical inventory movements");
  console.log(`SALES RESERVATION ORDER ROUTES PASSED (${groups} groups)`);
} finally {
  globalThis.fetch = realFetch;
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed exact isolated reservation order routes database."); }
  await admin.end();
}
