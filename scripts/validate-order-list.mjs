import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-order-list-validation")) throw new Error("Explicit isolated order list validation required");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is allowed");
const name = `zhixu_validation_orderlist_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_orderlist_[a-f0-9]{32}$/);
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
  const { getOrderList, parseOrderListQuery } = await import("../lib/order-list-service.ts");
  const { exportOrders, parseOrderExport } = await import("../lib/order-export-service.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('订单分页验证公司','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('订单分页隔离公司','TESTCOMPANY0000002')");
  const group = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'GROUP','测试客户集团')", [companyId]);
  const foreignGroup = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'GROUP','隔离客户集团')", [foreignCompany]);
  const customer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C1','采购主体甲')", [companyId, group]);
  const customer2 = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C2','采购主体乙')", [companyId, group]);
  const foreignCustomer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C1','隔离主体')", [foreignCompany, foreignGroup]);
  const parent = await insert("INSERT INTO customer_org_units(company_id,customer_group_id,customer_id,code,name) VALUES ($1,$2,$3,'REGION','华东总部')", [companyId, group, customer]);
  const unit = await insert("INSERT INTO customer_org_units(company_id,customer_group_id,customer_id,parent_id,code,name) VALUES ($1,$2,$3,$4,'TEAM','采购一组')", [companyId, group, customer, parent]);
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('order-list-owner','订单验证人',0)"), displayName: "订单验证人" };
  const orders = [];
  for (let index = 0; index < 37; index++) {
    const status = ["stored", "completed", "pending_review", "cancelled", "exception"][index % 5];
    const customerId = index % 2 ? customer2 : customer;
    const orderDate = `${2010 + (index % 11)}-01-${String(1 + (index % 3)).padStart(2, "0")}`;
    const customerOrderNumber = index === 0 ? '=HYPERLINK("unsafe")' : index === 1 ? "百分比%_标识" : `CUSTOMER-${index}`;
    const invoiceStatus = index % 3 ? "pending" : "issued";
    const id = await insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,org_unit_id,customer_order_number,order_date,status,invoice_status,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,100,13,113,0.13)", [companyId, `HISTORY-${String(index).padStart(3, "0")}`, group, customerId, customerId === customer ? unit : null, customerOrderNumber, orderDate, status, invoiceStatus]);
    await insert("INSERT INTO order_items(company_id,order_id,line_number,product_code,product_name,quantity,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,1,$3,$4,1,100,100,13,113,0.13)", [companyId, id, `SKU-${index}`, index === 7 ? "查找专用零件" : `订单零件${index}`]);
    orders.push({ id, customerId, orderDate, status, invoiceStatus });
  }
  await insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,status,amount_including_tax,amount_excluding_tax,tax_amount,tax_rate) VALUES ($1,'FOREIGN-HISTORY',$2,$3,'2025-01-01','stored',100,100,0,0)", [foreignCompany, foreignGroup, foreignCustomer]);
  const params = extra => new URLSearchParams({ companyId: String(companyId), includeCancelled: "1", ...extra });
  const list = extra => getOrderList(db, companyId, params(extra));
  const expected = [...orders].sort((a, b) => b.orderDate.localeCompare(a.orderDate) || b.id - a.id);
  const first = await list({ page: "1", pageSize: "10" }), second = await list({ page: "2", pageSize: "10" });
  assert.deepEqual(first.orders.map(row => row.id), expected.slice(0, 10).map(row => row.id));
  assert.deepEqual(second.orders.map(row => row.id), expected.slice(10, 20).map(row => row.id));
  assert.equal(first.total, 37); assert.equal(first.pagination.totalPages, 4); assert.equal(first.hasMore, true);
  assert.equal(new Set([...first.orders, ...second.orders].map(row => row.id)).size, 20);
  assert.ok(first.orders.every(row => row.items.length === 1 && String(row.items[0].productCode).startsWith("SKU-")));
  assert.equal((await list({ page: "100", pageSize: "10" })).orders.length, 0);
  const legacy = await list({}); assert.equal(legacy.orders.length, 20); assert.equal(legacy.truncated, true); assert.equal(legacy.total, 37);
  pass("historical dates sort before insertion time, tied dates use stable IDs, page lines stay bounded, and legacy callers get explicit truncation metadata");

  const filtered = await list({ status: "pending_review", customerId: String(customer) });
  assert.ok(filtered.orders.every(row => row.status === "pending_review" && row.customer_id === customer));
  assert.equal(filtered.total, orders.filter(o => o.status === "pending_review" && o.customerId === customer).length);
  assert.equal(filtered.counts.all, orders.filter(o => o.customerId === customer).length);
  assert.equal(filtered.counts.completed, orders.filter(o => o.customerId === customer && o.status === "completed").length);
  const pending = await list({ pending_invoice: "1" });
  assert.equal(pending.total, orders.filter(o => ["stored", "completed"].includes(o.status) && o.invoiceStatus === "pending").length);
  assert.ok(pending.orders.every(o => ["stored", "completed"].includes(String(o.status))));
  assert.equal((await list({ status: "exception" })).total, orders.filter(o => o.status === "exception").length);
  pass("counts retain all statuses within customer filters and pending invoices exclude unconfirmed, exception and cancelled orders");

  assert.equal((await list({ q: "查找专用零件" })).orders[0].order_number, "HISTORY-007");
  assert.equal((await list({ q: "%_" })).total, 1, "SQL LIKE wildcards are literal search characters");
  assert.equal((await list({ q: "%' OR true --" })).total, 0);
  const ancestor = await list({ q: "华东总部", pageSize: "200" }); assert.equal(ancestor.total, 19); assert.ok(ancestor.orders.every(row => String(row.org_unit_path).includes("华东总部")));
  assert.equal((await list({ orgUnitId: String(unit), customerGroupId: String(group) })).total, 19);
  const byDate = await list({ dateFrom: "2012-01-01", dateTo: "2015-12-31", pageSize: "200" });
  assert.equal(byDate.total, orders.filter(o => o.orderDate >= "2012-01-01" && o.orderDate <= "2015-12-31").length);
  assert.equal((await list({ customerId: String(foreignCustomer) })).total, 0);
  assert.equal((await getOrderList(db, foreignCompany, new URLSearchParams({ includeCancelled: "1" }))).orders[0].order_number, "FOREIGN-HISTORY");
  pass("literal and product search, ancestor department search, customer hierarchy, historical date bounds and company isolation all match");

  for (const extra of [{ page: "0" }, { page: "1.5" }, { pageSize: "201" }, { pageSize: "1e2" }, { customerId: "abc" }, { status: "unknown" }, { dateFrom: "2026-02-30" }, { dateFrom: "2021-01-01", dateTo: "2020-12-31" }, { q: "x".repeat(121) }, { pending_invoice: "true" }, { status: "cancelled", pending_invoice: "1" }, { sort: "id;DROP TABLE orders" }]) assert.throws(() => parseOrderListQuery(params(extra)), e => e.status === 400);
  assert.throws(() => parseOrderListQuery(new URLSearchParams("page=1&page=2")), e => e.status === 400);
  pass("strict query whitelists reject invalid bounds, ambiguous duplicate keys, malformed dates and unsupported SQL controls");

  const exportInput = parseOrderExport({ companyId, includeCancelled: true, customerId: customer, status: "all" });
  const exported = await exportOrders(db, companyId, exportInput.params, actor);
  assert.equal(exported.rowCount, 19); assert.ok(exported.csv.startsWith("\uFEFF"));
  assert.ok(exported.csv.includes("'=HYPERLINK")); assert.ok(exported.csv.includes("华东总部"));
  assert.equal(exported.csv.split("\r\n").filter(Boolean).length, 20);
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM audit_logs WHERE company_id=$1 AND action='export' AND entity_type='order'", [companyId])).rows[0].n), 1);
  pass("filtered UTF-8 BOM CSV exports every matched order, keeps hierarchy, escapes formulas and records a scoped audit");

  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('order-list-bootstrap','隔离启动占位','platform_admin',0)");
  const operator = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('order-list-operator','普通操作员',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, actor.id, operator]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const cookie = await session(actor.id), operatorCookie = await session(operator);
  const { GET, POST: createPOST } = await import("../app/api/orders/route.ts");
  const { POST: exportPOST } = await import("../app/api/orders/export/route.ts");
  const get = (p, token = cookie) => GET(new Request(`http://127.0.0.1:3001/api/orders?${p}`, { headers: { Cookie: token } }));
  const pagedResponse = await get(params({ page: "2", pageSize: "10" })); assert.equal(pagedResponse.status, 200); assert.equal((await pagedResponse.json()).pagination.page, 2);
  assert.equal((await get(params({ companyId: String(foreignCompany) }))).status, 403);
  assert.equal((await get(params({ pageSize: "0" }))).status, 400);
  const exportRequest = (token = cookie, origin = "http://127.0.0.1:3001") => new Request("http://127.0.0.1:3001/api/orders/export", { method: "POST", headers: { Cookie: token, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ companyId, includeCancelled: true, q: "查找专用零件" }) });
  const download = await exportPOST(exportRequest()); assert.equal(download.status, 200); assert.equal(download.headers.get("X-Export-Row-Count"), "1"); assert.ok((await download.text()).includes("HISTORY-007"));
  assert.equal((await exportPOST(exportRequest(operatorCookie))).status, 403); assert.equal((await exportPOST(exportRequest(cookie, "https://untrusted.example"))).status, 403);
  pass("real GET and export HTTP handlers enforce paging, company access, export permissions and mutation-origin checks");

  const createRequest = body => new Request("http://127.0.0.1:3001/api/orders", { method: "POST", headers: { Cookie: cookie, Origin: "http://127.0.0.1:3001", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const createBody = { companyId, customerId: customer, orgUnitId: unit, orderDate: "2020-01-01", taxRate: "0.13", amountIncludingTax: "113", items: [], requestId: "order-create-retry-0001" };
  const createdResponse = await createPOST(createRequest(createBody)); assert.equal(createdResponse.status, 201);
  const createdData = await createdResponse.json(); assert.equal(createdData.idempotencyProtected, true); assert.equal(createdData.replayed, false);
  const replay = await createPOST(createRequest(createBody)); assert.equal(replay.status, 200);
  const replayedData = await replay.json(); assert.equal(replayedData.replayed, true); assert.deepEqual(replayedData.order, createdData.order);
  const conflict = await createPOST(createRequest({ ...createBody, amountIncludingTax: "226" })); assert.equal(conflict.status, 409); assert.equal((await conflict.json()).code, "order_request_conflict");
  const concurrent = await Promise.all([createPOST(createRequest({ ...createBody, requestId: "order-create-concurrent-0001" })), createPOST(createRequest({ ...createBody, requestId: "order-create-concurrent-0001" }))]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 201]);
  const concurrentData = await Promise.all(concurrent.map(r => r.json())); assert.equal(concurrentData[0].order.id, concurrentData[1].order.id);
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM order_create_requests WHERE company_id=$1", [companyId])).rows[0].n), 2);
  await assert.rejects(pool.query("UPDATE order_create_requests SET request_hash=repeat('a',64) WHERE company_id=$1", [companyId]), /immutable/);
  await assert.rejects(pool.query("DELETE FROM order_create_requests WHERE company_id=$1", [companyId]), /immutable/);
  pass("new orders replay one durable response, concurrent duplicate requests create only one order, changed payloads conflict and receipts are immutable");

  const failed = await createPOST(createRequest({ ...createBody, requestId: "order-create-failed-0001", customerId: foreignCustomer, orgUnitId: null })); assert.equal(failed.status, 404);
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM order_create_requests WHERE request_id='order-create-failed-0001'")).rows[0].n), 0);
  const retryFixed = await createPOST(createRequest({ ...createBody, requestId: "order-create-failed-0001" })); assert.equal(retryFixed.status, 201);
  const legacyBody = { ...createBody }; delete legacyBody.requestId;
  const legacyCreate = await createPOST(createRequest(legacyBody)); assert.equal(legacyCreate.status, 201); assert.equal((await legacyCreate.json()).idempotencyProtected, false);
  for (const invalid of [null, [], { ...createBody, requestId: "" }, { ...createBody, requestId: "short" }]) assert.equal((await createPOST(createRequest(invalid))).status, 400);
  pass("failed create requests leave no receipt, corrected retries succeed, legacy integrations remain explicitly unprotected and malformed IDs fail early");

  await pool.query("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,status,amount_including_tax,amount_excluding_tax,tax_amount,tax_rate) SELECT $1,'LIMIT-'||n,$2,$3,'2020-01-01','stored',1,1,0,0 FROM generate_series(1,5001) n", [companyId, group, customer]);
  await assert.rejects(exportOrders(db, companyId, params({ q: "LIMIT-" }), actor), e => e.code === "order_export_limit");
  assert.equal((await list({ q: "LIMIT-" })).orders.length, 20); assert.equal((await list({ q: "LIMIT-" })).total, 5001);
  pass("large histories remain paginated and exports above 5000 matched orders fail explicitly without partial files");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated order list validation database"); }
  await admin.end();
}
