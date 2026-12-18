import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-invoice-returns-validation")) throw new Error("Requires isolated validation confirmation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 permitted");
const name = `zhixu_validation_invoicereturn_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_invoicereturn_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("VALIDATION FORBIDS EXTERNAL HTTP"); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  process.env.DATA_ENCRYPTION_KEY = randomBytes(48).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { getSalesFulfillmentOrder, mutateSalesFulfillment } = await import("../lib/sales-fulfillment-service.ts");
  const { getInventoryReturns, postInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const { getInvoiceBalance } = await import("../lib/invoice-return-service.ts");
  const { encryptSecret } = await import("../lib/secrets.ts");
  const { POST: createInvoice } = await import("../app/api/invoices/route.ts");
  const { GET: eligibility } = await import("../app/api/invoices/eligibility/route.ts");
  const { PUT: changeInvoice } = await import("../app/api/invoices/[id]/route.ts");
  const { POST: dispatch } = await import("../app/api/invoices/[id]/dispatch/route.ts");
  const { POST: reconcile } = await import("../app/api/invoices/[id]/reconcile/route.ts");
  const { POST: resolve } = await import("../app/api/invoice-reconciliations/[id]/resolve/route.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('退货开票隔离测试','TESTCOMPANY0000001')");
  const otherCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('其他公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('invoice-return-owner','核对人',0)"), displayName: "核对人" };
  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('bootstrap','隔离占位','platform_admin',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active')", [companyId, actor.id]);
  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,CURRENT_TIMESTAMP+INTERVAL '10 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const cookie = await session(actor.id);
  const request = (path, body, method = "POST", currentCookie = cookie) => new Request(`http://127.0.0.1:3001${path}`, { method, headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:3001", Cookie: currentCookie }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
  const context = id => ({ params: Promise.resolve({ id: String(id) }) });
  const result = async (response, status = 200) => { const json = await response.json(); assert.equal(response.status, status, JSON.stringify(json)); return json; };
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S','供应商')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W','仓库')", [companyId]);
  const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'P','商品','个',0.13)", [companyId]);
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'G','集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name,tax_number,contact_phone) VALUES ($1,$2,'C','客户','TESTCOMPANY0000006','12345678901')", [companyId, groupId]);
  await insert("INSERT INTO customer_tax_profiles(customer_id,version,invoice_address,invoice_phone,bank_name,bank_account_encrypted) VALUES ($1,1,'地址','12345678901','开户行',$2)", [customerId, await encryptSecret("1234567890123456")]);
  const procure = body => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  let po = (await procure({ action: "create", supplierId, warehouseId, orderDate: "2026-01-01", lines: [{ productId, quantity: "100", unitPrice: "10", taxRate: "0.13" }] })).order;
  po = (await procure({ action: "approve", id: po.id, revision: po.revision })).order;
  await procure({ action: "receive", id: po.id, revision: po.revision, businessDate: "2026-01-02", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "100" }] });
  const sale = async () => {
    const id = await insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,status,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,$3,$4,'2026-01-01','stored',100,13,113,0.13)", [companyId, randomUUID(), groupId, customerId]);
    await insert("INSERT INTO order_items(company_id,order_id,product_id,line_number,product_code,product_name,unit,quantity,unit_price,tax_rate,amount_excluding_tax,tax_amount,amount_including_tax) VALUES ($1,$2,$3,1,'P','原商品','个',10,10,0.13,100,13,113)", [companyId, id, productId]);
    const order = await getSalesFulfillmentOrder(db, companyId, id);
    const shipment = await mutateSalesFulfillment(db, companyId, actor, { action: "ship", requestId: randomUUID(), id, revision: order.revision, warehouseId, businessDate: "2026-01-04", lines: [{ orderItemId: order.lines[0].id, quantity: "10" }] });
    const source = (await getInventoryReturns(db, companyId, new URLSearchParams({ sourceType: "sales_shipment", sourceId: String(shipment.shipment.id) }))).source;
    return { id, source };
  };
  const returnGoods = (sale, quantity) => postInventoryReturn(db, companyId, actor, { companyId, action: "post", requestId: randomUUID(), sourceType: "sales_shipment", sourceId: sale.source.id, businessDate: "2026-01-04", reason: "测试实际退货核对发票", lines: [{ sourceLineId: sale.source.lines[0].id, quantity }] }, applyReturnCredit);
  const invoiceBody = (sale, qty = 10) => ({ companyId, orderId: sale.id, invoiceType: "vat_ordinary", invoiceItems: [{ name: "原商品", taxClassificationCode: "123456789", unit: "个", quantity: qty, unitPriceIncludingTax: 11.3, amountIncludingTax: Number((qty * 11.3).toFixed(2)), taxRate: 0.13 }] });
  for (const status of ["pending_review", "exception", "cancelled"]) {
    const id = await insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,status,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,$3,$4,'2026-01-01',$5,100,13,113,0.13)", [companyId, randomUUID(), groupId, customerId, status]);
    const eligible = await result(await eligibility(request(`/api/invoices/eligibility?companyId=${companyId}&orderId=${id}`, undefined, "GET")));
    assert.equal(eligible.canRequest, false);
    await result(await createInvoice(request("/api/invoices", invoiceBody({ id }))), 409);
    assert.equal((await pool.query("SELECT COUNT(*)::integer AS n FROM invoice_requests WHERE order_id=$1", [id])).rows[0].n, 0);
  }
  pass("eligibility and invoice submission consistently reject pending, exception and cancelled sales without creating requests");
  const apply = async (sale, qty = 10) => (await result(await createInvoice(request("/api/invoices", invoiceBody(sale, qty))), 201)).invoice;
  const state = async invoice => (await pool.query("SELECT ir.status,ir.amount_including_tax::text AS amount,ir.tax_amount::text AS tax,o.invoice_status FROM invoice_requests ir JOIN orders o ON o.id=ir.order_id WHERE ir.id=$1", [invoice.id])).rows[0];

  const a = await sale(); await returnGoods(a, "2");
  const balance = await getInvoiceBalance(db, companyId, a.id); assert.equal(balance.amountIncludingTax, "90.40"); assert.equal(balance.taxAmount, "10.40");
  await result(await createInvoice(request("/api/invoices", invoiceBody(a))), 422);
  const netInvoice = await apply(a, 8); assert.deepEqual(await state(netInvoice), { status: "requested", amount: "90.40", tax: "10.40", invoice_status: "requested" });
  pass("new invoice accepts exact return-adjusted gross/tax and rejects old original amount");

  const b = await sale(); const old = await apply(b); await returnGoods(b, "2");
  assert.equal((await state(old)).status, "cancelled"); assert.equal((await state(old)).amount, "113.00");
  await result(await changeInvoice(request("/api/invoices/old", { status: "issued", invoiceNumber: "FALSE-OLD" }, "PUT"), context(old.id)), 409);
  await result(await dispatch(request("/api/invoices/old/dispatch", { action: "submit" }), context(old.id)), 409);
  await apply(b, 8);
  pass("unsent old request is closed without overwriting snapshot and cannot be issued or dispatched");

  const c = await sale(); const issued = await apply(c);
  await result(await changeInvoice(request("/api/invoices/id", { status: "issued", invoiceNumber: "REAL-TEST-1" }, "PUT"), context(issued.id)));
  await returnGoods(c, "2"); await returnGoods(c, "1");
  assert.equal((await state(issued)).status, "issued"); assert.equal((await state(issued)).invoice_status, "reconciliation_required");
  const tasks = (await pool.query("SELECT id FROM invoice_reconciliations WHERE order_id=$1 AND status='pending'", [c.id])).rows; assert.equal(tasks.length, 1);
  await result(await resolve(request("/api/invoice-reconciliations/task/resolve", { companyId, resolutionType: "no_invoice_change", resolutionNote: "试图忽略退货金额" }), context(tasks[0].id)), 409);
  await result(await resolve(request("/api/invoice-reconciliations/task/resolve", { companyId, resolutionType: "red_only", resolutionNote: "测试记录人工已确认整票红冲" }), context(tasks[0].id)));
  assert.equal((await state(issued)).status, "red_flushed"); await apply(c, 7);
  pass("issued return creates one traceable task, forbids no-change, only explicit recorded red flush enables net reapplication");

  const providerId = await insert("INSERT INTO invoice_provider_configs(company_id,name,provider,enabled) VALUES ($1,'不调用外部测试','mock',1)", [companyId]);
  const addDelivery = async (invoice, status) => insert(`INSERT INTO invoice_deliveries(company_id,invoice_request_id,provider_config_id,provider,config_revision,base_url,submit_path,status_path_template,auth_type,auth_header_name,timeout_seconds,idempotency_key,status,attempt_count,provider_request_id)
    VALUES ($1,$2,$3,'mock',1,'','','','none','X-API-Key',30,$4,$5,1,'EXTERNAL-TEST')`, [companyId, invoice.id, providerId, invoice.requestNumber, status]);
  const d = await sale(); const external = await apply(d); const delivery = await addDelivery(external, "processing");
  await returnGoods(d, "2"); assert.equal((await state(external)).status, "requested");
  assert.equal((await pool.query("SELECT status FROM invoice_deliveries WHERE id=$1", [delivery])).rows[0].status, "reconciliation_required");
  const resolved = await result(await reconcile(request("/api/invoices/id/reconcile", { outcome: "issued", invoiceNumber: "ACTUAL-EXTERNAL", reason: "已核对平台实际发票" }), context(external.id)));
  assert.equal(resolved.orderInvoiceStatus, "reconciliation_required"); assert.equal(resolved.canRetry, false); assert.equal((await state(external)).status, "issued");
  const repeated = await result(await reconcile(request("/api/invoices/id/reconcile", { outcome: "issued", invoiceNumber: "ACTUAL-EXTERNAL", reason: "重复确认相同平台结果" }), context(external.id))); assert.equal(repeated.idempotent, true);
  pass("external processing is not cancelled; confirmed issued result preserves invoice and opens red-review task idempotently");

  const e = await sale(); const unaccepted = await apply(e); await addDelivery(unaccepted, "processing"); await returnGoods(e, "2");
  const notAccepted = await result(await reconcile(request("/api/invoices/id/reconcile", { outcome: "not_accepted", reason: "已核对平台未受理" }), context(unaccepted.id)));
  assert.equal(notAccepted.invoiceStatus, "cancelled"); assert.equal(notAccepted.canRetry, false); await apply(e, 8);
  pass("confirmed not-accepted closes stale snapshot rather than permitting old-amount retry");

  const f = await sale(); const inFlight = await apply(f); const flightId = await addDelivery(inFlight, "sending"); await returnGoods(f, "2");
  assert.equal((await pool.query("SELECT status FROM invoice_deliveries WHERE id=$1", [flightId])).rows[0].status, "sending");
  await result(await dispatch(request("/api/invoices/id/dispatch", { action: "retry" }), context(inFlight.id)), 409);
  pass("in-flight delivery is left intact for actual finalization and stale amount retry is blocked");

  const h = await sale(); const racing = await apply(h);
  const transaction = db.transaction.bind(db); let injectedReturn = false;
  db.transaction = async work => {
    const outcome = await transaction(work);
    if (!injectedReturn && outcome?.kind === "work") {
      injectedReturn = true;
      await returnGoods(h, "2");
    }
    return outcome;
  };
  try {
    const race = await result(await dispatch(request("/api/invoices/id/dispatch", { action: "submit" }), context(racing.id)));
    assert.equal(injectedReturn, true); assert.equal(race.delivery.status, "reconciliation_required"); assert.equal(race.invoiceStatus, "requested");
    assert.equal((await state(racing)).amount, "113.00");
  } finally { db.transaction = transaction; }
  pass("real mock dispatch finalizer catches a return committed after reservation without losing provider outcome");

  const g = await sale(); await returnGoods(g, "10");
  const zero = await result(await eligibility(request(`/api/invoices/eligibility?companyId=${companyId}&orderId=${g.id}`, null, "GET"))); assert.equal(zero.canRequest, false); assert.equal(zero.balance.amountIncludingTax, "0.00");
  await result(await eligibility(request(`/api/invoices/eligibility?companyId=${otherCompany}&orderId=${a.id}`, null, "GET")), 403);
  await result(await eligibility(request(`/api/invoices/eligibility?companyId=${companyId}&orderId=${g.id}`, null, "GET", "")), 401);
  pass("full returns have no invoice balance; eligibility requires session and company permission");
  console.log(`PASS ${checks} isolated invoice-return checks; no provider HTTP or real invoices`);
} finally {
  globalThis.fetch = realFetch;
  if (pool) await pool.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
}
