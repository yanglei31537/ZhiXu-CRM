import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-order-opening-validation")) throw new Error("Requires --confirm-isolated-order-opening-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is accepted");
const name = `zhixu_validation_opening_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_opening_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("VALIDATION FORBIDS EXTERNAL HTTP"); };
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const { getOrderOpening, mutateOrderOpening } = await import("../lib/order-history-service.ts");
  const { getSettlementBill, getSettlements, mutateSettlements } = await import("../lib/settlement-service.ts");
  const { mutateSalesFulfillment } = await import("../lib/sales-fulfillment-service.ts");
  const { assertInvoiceBalance, getInvoiceBalance } = await import("../lib/invoice-return-service.ts");
  const { getOrderList } = await import("../lib/order-list-service.ts");
  const { BOOTSTRAP_ORDER_SUMMARY_SQL } = await import("../lib/bootstrap-sales.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('历史期初隔离验证','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('期初隔离其他公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('opening-owner','期初审核人',0)"), displayName: "期初审核人" };
  const otherActor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('opening-other','其他审核人',0)"), displayName: "其他审核人" };
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'H-G','历史来源集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'H-C','历史采购主体')", [companyId, groupId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'H-W','隔离仓库')", [companyId]);
  const productId = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'H-P','历史商品','个')", [companyId]);
  const makeOrder = async ({ mode = "archive_only", payment = "partial", status = "stored", total = "100.00" } = {}) => {
    const id = await insert(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,payment_status,migration_mode)
      VALUES ($1,$2,$3,$4,'2016-01-02',$5,0,$5,0,$6,$7,$8)`, [companyId, `HISTORY-${randomUUID()}`, groupId, customerId, total, status, payment, mode]);
    const lineId = await insert(`INSERT INTO order_items(company_id,order_id,line_number,product_id,product_code,product_name,unit,quantity,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
      VALUES ($1,$2,1,$3,'LEGACY-P','旧系统成交商品','个',1,$4,$4,0,$4,0)`, [companyId, id, productId, total]);
    return { id, lineId };
  };
  const reject = (promise, code) => assert.rejects(promise, error => {
    assert.equal(error.code, code, `${error.message}; expected code ${code}, got ${error.code}`); return true;
  });
  const call = (id, body) => mutateOrderOpening(db, companyId, id, actor, { companyId, requestId: randomUUID(), ...body });
  const settle = body => mutateSettlements(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  const initialize = (extra = {}) => ({ action: "initialize", revision: 1, cutoffDate: "2026-01-01", outstandingAmount: "30.00", sourceReference: "旧系统对账单 H-2016-001", reason: "已核对原额100已收70未结30", ...extra });
  const originalState = async id => (await pool.query("SELECT migration_mode,payment_status,revision,order_date::text,amount_including_tax::text FROM orders WHERE id=$1", [id])).rows[0];
  const noNewOperations = async () => {
    for (const table of ["inventory_movements", "sales_shipments", "invoice_requests"]) assert.equal((await pool.query(`SELECT COUNT(*)::integer AS n FROM ${table}`)).rows[0].n, 0, `${table} must not be created by opening migration`);
  };

  const history = await makeOrder();
  const initialRequest = { ...initialize(), requestId: randomUUID() };
  let opening = await call(history.id, initialRequest);
  assert.equal(opening.migrationMode, "opening_outstanding"); assert.equal(opening.revision, 2); assert.equal(opening.entries.length, 1);
  const firstEntry = opening.entries[0];
  assert.equal(firstEntry.outstandingAmount, "30.00"); assert.equal(firstEntry.sourcePaymentStatus, "partial"); assert.equal(firstEntry.cutoffDate, "2026-01-01");
  assert.equal((await originalState(history.id)).amount_including_tax, "100.00"); assert.equal((await originalState(history.id)).payment_status, "partial");
  let bill = await getSettlementBill(db, companyId, firstEntry.billId);
  assert.equal(bill.amount, "30.00"); assert.match(bill.paidAmount, /^0(?:\.0+)?$/); assert.equal(bill.remainingAmount, "30.00"); assert.equal(bill.payments.length, 0);
  await noNewOperations(); pass("100 original with 70 previously paid creates only a 30 opening receivable and no historical stock, invoices or cash replay");

  assert.equal((await call(history.id, initialRequest)).replayed, true);
  await reject(call(history.id, { ...initialRequest, outstandingAmount: "31.00" }), "idempotency_conflict");
  await reject(mutateOrderOpening(db, companyId, history.id, otherActor, { companyId, ...initialRequest }), "idempotency_conflict");
  await reject(call(history.id, initialize()), "revision_conflict");
  await reject(call(history.id, initialize({ revision: 2 })), "opening_not_archived");
  assert.equal((await getOrderOpening(db, companyId, history.id)).entries.length, 1);
  pass("exact replay returns one opening snapshot while modified payload, different actor, stale version and duplicate initialization are rejected");

  const invoice = { amount_including_tax: "100.00", tax_amount: "0.00" };
  for (const source of [history, await makeOrder({ payment: "paid" })]) {
    const state = await originalState(source.id);
    await reject(settle({ action: "create_bill", sourceType: "sales_order", sourceId: source.id, businessDate: "2026-01-02", amount: "100.00" }), "historical_order_read_only");
    await reject(mutateSalesFulfillment(db, companyId, actor, { companyId, action: "ship", requestId: randomUUID(), id: source.id, revision: Number(state.revision), warehouseId, businessDate: "2026-01-02", lines: [{ orderItemId: source.lineId, quantity: "1" }] }), "historical_order_read_only");
    const balance = await getInvoiceBalance(db, companyId, source.id);
    assert.throws(() => assertInvoiceBalance(invoice, balance), error => error.code === "historical_order_read_only");
  }
  assert.equal((await getSettlements(db, companyId, new URLSearchParams())).sources.filter(s => s.sourceType === "sales_order").length, 0);
  await noNewOperations(); pass("both archive-only and opening-outstanding modes block ordinary full-amount receivables, shipments and invoice dispatch validation");

  const oldReport = await db.prepare(BOOTSTRAP_ORDER_SUMMARY_SQL).bind(companyId, "2016-01").first();
  const cutoverReport = await db.prepare(BOOTSTRAP_ORDER_SUMMARY_SQL).bind(companyId, "2026-01").first();
  assert.equal(Number(oldReport.month_sales), 200); assert.equal(Number(oldReport.pending_invoice_count), 0); assert.equal(Number(oldReport.pending_invoice_amount), 0);
  assert.equal(Number(cutoverReport.month_sales), 0); assert.equal(Number(cutoverReport.month_order_count), 0);
  const invoiceQueue = await getOrderList(db, companyId, new URLSearchParams({ pending_invoice: "1" }));
  assert.equal(invoiceQueue.total, 0); assert.equal(invoiceQueue.counts.pending_invoice, 0);
  pass("historical sales remain in the original reporting period; opening balances do not add new revenue or pending-invoice tasks");

  const untouched = await makeOrder();
  for (const outstandingAmount of ["0", "100.01", "-1", "0.001", 30]) await reject(call(untouched.id, initialize({ outstandingAmount })), "invalid_opening_amount");
  for (const cutoffDate of ["2016-01-01", "2026-02-30", "2099-01-01", "not-a-date"]) await reject(call(untouched.id, initialize({ cutoffDate })), "invalid_cutoff_date");
  await reject(call(untouched.id, initialize({ reason: "短" })), "reason_too_short");
  await reject(call((await makeOrder({ mode: "live", payment: "unpaid" })).id, initialize()), "opening_not_archived");
  for (const status of ["pending_review", "exception", "cancelled"]) await reject(call((await makeOrder({ status })).id, initialize()), "opening_order_unconfirmed");
  assert.equal((await getOrderOpening(db, companyId, untouched.id)).entries.length, 0);
  assert.equal((await originalState(untouched.id)).revision, 1);
  pass("invalid money, future or pre-order cutoff, short reasons and nonconfirmed/nonhistorical orders leave no partial opening writes");

  await reject(getOrderOpening(db, foreignCompany, history.id), "order_not_found");
  await reject(mutateOrderOpening(db, foreignCompany, untouched.id, actor, { companyId: foreignCompany, requestId: randomUUID(), ...initialize() }), "order_not_found");
  await reject(getSettlementBill(db, foreignCompany, firstEntry.billId), "settlement_bill_not_found");
  pass("opening reads, creation and linked financial details enforce company isolation");

  const account = (await settle({ action: "create_account", code: "OPEN-BANK", name: "期初后实际收款登记", accountType: "bank" })).account;
  const pay = (amount, extra = {}) => ({ action: "pay", billId: bill.id, revision: bill.revision, accountId: account.id, businessDate: "2026-01-02", amount, ...extra });
  await reject(settle(pay("1", { businessDate: "2025-12-31" })), "payment_before_bill");
  const firstPay = { ...pay("10.00"), requestId: randomUUID() };
  let result = await settle(firstPay); bill = result.bill; const payment1 = result.payment.id;
  assert.equal(bill.status, "partial"); assert.equal(bill.remainingAmount, "20.00"); assert.equal((await settle(firstPay)).replayed, true);
  await reject(call(history.id, { action: "void", openingId: firstEntry.id, revision: 2, reason: "错误期初应先冲销收款" }), "opening_has_payment");
  result = await settle(pay("20.00")); bill = result.bill; const payment2 = result.payment.id;
  assert.equal(bill.status, "settled"); assert.equal(bill.remainingAmount, "0.00"); assert.equal(bill.paidAmount, "30.00");
  await reject(settle(pay("0.01")), "settlement_overpayment");
  const accountView = (await getSettlements(db, companyId, new URLSearchParams())).accounts.find(a => a.id === account.id);
  assert.equal(accountView.recordedInflow, "30.00"); assert.equal(accountView.recordedNetMovement, "30.00");
  assert.equal((await originalState(history.id)).payment_status, "partial");
  pass("only post-cutoff actual 10 plus 20 cash is recorded, capped at 30; source historical partial flag remains unchanged and paid opening cannot be voided");

  const reverse = paymentId => ({ action: "reverse_payment", billId: bill.id, revision: bill.revision, paymentId, businessDate: "2026-01-03", reason: "实际凭据重复登记冲销" });
  const firstReverse = { ...reverse(payment1), requestId: randomUUID() };
  bill = (await settle(firstReverse)).bill; assert.equal((await settle(firstReverse)).replayed, true);
  await reject(settle(reverse(payment1)), "settlement_already_reversed");
  bill = (await settle(reverse(payment2))).bill; assert.equal(bill.paidAmount, "0.00"); assert.equal(bill.payments.length, 4);
  await reject(settle({ action: "cancel_bill", billId: bill.id, revision: bill.revision, reason: "不能绕过期初撤销流程" }), "opening_use_void_workflow");
  const voidRequest = { action: "void", openingId: firstEntry.id, revision: 2, reason: "核对后撤销错误期初承接", requestId: randomUUID() };
  opening = await call(history.id, voidRequest);
  assert.equal(opening.migrationMode, "archive_only"); assert.equal(opening.entries[0].status, "void"); assert.ok(opening.entries[0].voidedAt);
  assert.equal((await call(history.id, voidRequest)).replayed, true);
  await reject(call(history.id, { ...voidRequest, revision: 3, requestId: randomUUID() }), "opening_not_active");
  bill = await getSettlementBill(db, companyId, firstEntry.billId); assert.equal(bill.status, "cancelled"); assert.equal(bill.payments.length, 4);
  await reject(settle(pay("1")), "settlement_bill_cancelled");
  opening = await call(history.id, initialize({ revision: 3, outstandingAmount: "25.00", sourceReference: "已更正对账单 H-2016-002" }));
  assert.equal(opening.entries.length, 2); assert.equal(opening.entries[0].outstandingAmount, "25.00"); assert.notEqual(opening.entries[0].billId, firstEntry.billId);
  assert.equal((await originalState(history.id)).payment_status, "partial");
  pass("reversal appends cash events; opening void preserves all snapshots and payments, permits explicit reinitialization and blocks ordinary bill cancellation");

  const raceOrder = await makeOrder();
  const races = await Promise.allSettled([call(raceOrder.id, initialize()), call(raceOrder.id, initialize())]);
  assert.equal(races.filter(r => r.status === "fulfilled").length, 1); assert.equal(races.find(r => r.status === "rejected").reason.code, "revision_conflict");
  assert.equal((await getOrderOpening(db, companyId, raceOrder.id)).entries.length, 1);
  pass("concurrent opening approvals create exactly one active balance and one bill");

  const conflicted = await makeOrder();
  await insert(`INSERT INTO settlement_bills(company_id,bill_number,direction,source_type,order_id,source_number,party_name,business_date,amount,created_by_user_id)
    VALUES ($1,'EXISTING-LEGACY-BILL','receivable','sales_order',$2,'OLD-SOURCE','历史采购主体','2026-01-01',5,$3)`, [companyId, conflicted.id, actor.id]);
  await reject(call(conflicted.id, initialize()), "opening_business_conflict");
  await reject(call(conflicted.id, initialRequest), "idempotency_conflict");
  await reject(call(raceOrder.id, { action: "void", revision: 2, openingId: firstEntry.id, reason: "不得跨订单撤销期初记录" }), "opening_not_active");
  const currentOpening = (await getOrderOpening(db, companyId, history.id)).entries[0];
  await assert.rejects(pool.query(`INSERT INTO order_opening_balances(company_id,order_id,bill_id,cutoff_date,outstanding_amount,original_payment_status,source_reference,reason,created_by_user_id)
    VALUES ($1,$2,$3,'2026-01-01',30,'partial','跨公司非法引用','不应允许跨公司关联',$4)`, [foreignCompany, conflicted.id, currentOpening.billId, actor.id]), error => error.code === "23503");
  assert.equal((await getOrderOpening(db, companyId, conflicted.id)).entries.length, 0);
  assert.equal((await getOrderOpening(db, companyId, raceOrder.id)).entries[0].status, "active");
  pass("existing ledger activity blocks duplicate opening, request identity includes source order, void cannot target another order and database rejects cross-company references");

  const immutableOpeningError = error => ["55000", "P0001"].includes(error.code) && /Opening .*immutable|Opening migration history cannot be deleted/.test(error.message);
  await assert.rejects(pool.query("UPDATE order_opening_balances SET outstanding_amount=1 WHERE id=$1", [firstEntry.id]), immutableOpeningError);
  await assert.rejects(pool.query("DELETE FROM order_opening_balances WHERE id=$1", [firstEntry.id]), immutableOpeningError);
  await assert.rejects(pool.query("UPDATE order_opening_requests SET response_json='{}' WHERE company_id=$1 AND request_id=$2", [companyId, initialRequest.requestId]), immutableOpeningError);
  await assert.rejects(pool.query("DELETE FROM order_opening_requests WHERE company_id=$1 AND request_id=$2", [companyId, initialRequest.requestId]), immutableOpeningError);
  assert.equal((await pool.query("SELECT COUNT(*)::integer AS n FROM audit_logs WHERE company_id=$1 AND action IN ('opening_initialize','opening_void')", [companyId])).rows[0].n, 4);
  await noNewOperations(); pass("database prevents rewriting/deleting opening snapshots and request outcomes and keeps auditable approval/void history");

  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('opening-bootstrap','隔离启动占位','platform_admin',0)");
  const staffId = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('opening-staff','普通员工',0)");
  const financeId = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('opening-finance','财务登记人',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active'),($1,$4,'finance','active')", [companyId, actor.id, staffId, financeId]);
  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), staffCookie = await session(staffId), financeCookie = await session(financeId);
  const { GET, POST } = await import("../app/api/orders/[id]/opening/route.ts");
  const url = `http://127.0.0.1:3001/api/orders/${untouched.id}/opening`;
  const context = { params: Promise.resolve({ id: String(untouched.id) }) };
  const request = (body, cookie = ownerCookie, origin = "http://127.0.0.1:3001") => new Request(url, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie, Origin: origin }, body: JSON.stringify({ companyId, requestId: randomUUID(), ...body }) });
  assert.equal((await GET(new Request(`${url}?companyId=${companyId}`), context)).status, 401);
  assert.equal((await GET(new Request(`${url}?companyId=${foreignCompany}`, { headers: { Cookie: ownerCookie } }), context)).status, 403);
  assert.equal((await POST(request(initialize(), staffCookie), context)).status, 403);
  assert.equal((await POST(request(initialize(), financeCookie), context)).status, 403);
  assert.equal((await POST(request(initialize(), ownerCookie, "https://untrusted.example"), context)).status, 403);
  const approved = await POST(request(initialize()), context); assert.equal(approved.status, 200, await approved.text());
  const read = await GET(new Request(`${url}?companyId=${companyId}`, { headers: { Cookie: ownerCookie } }), context); assert.equal(read.status, 200); assert.equal((await read.json()).entries.length, 1);
  pass("real opening HTTP handlers require login and same-company correction plus payment authority; ordinary staff/finance and cross-origin requests cannot approve");

  const { GET: eligibility } = await import("../app/api/invoices/eligibility/route.ts");
  const { POST: invoicePost } = await import("../app/api/invoices/route.ts");
  const eligible = await eligibility(new Request(`http://127.0.0.1:3001/api/invoices/eligibility?companyId=${companyId}&orderId=${history.id}`, { headers: { Cookie: ownerCookie } }));
  assert.equal(eligible.status, 200); assert.equal((await eligible.json()).canRequest, false);
  const invoiceResponse = await invoicePost(new Request("http://127.0.0.1:3001/api/invoices", { method: "POST", headers: { "Content-Type": "application/json", Cookie: ownerCookie, Origin: "http://127.0.0.1:3001" }, body: JSON.stringify({ companyId, orderId: history.id, invoiceType: "electronic_ordinary", invoiceItems: [{ name: "历史商品", taxClassificationCode: "123456", unit: "个", quantity: 1, unitPriceIncludingTax: 100, amountIncludingTax: 100, taxRate: 0 }] }) }));
  assert.equal(invoiceResponse.status, 409); assert.equal((await invoiceResponse.json()).code, "historical_order_read_only");
  await noNewOperations(); pass("invoice eligibility and real POST reject historical re-invoicing before any provider action or new invoice record");

  const archivedIssued = await makeOrder({ payment: "paid" });
  await pool.query("UPDATE orders SET invoice_status='issued' WHERE id=$1", [archivedIssued.id]);
  const { PUT: correctOrder, DELETE: cancelOrder } = await import("../app/api/orders/[id]/route.ts");
  const archiveUrl = `http://127.0.0.1:3001/api/orders/${archivedIssued.id}`, archiveContext = { params: Promise.resolve({ id: String(archivedIssued.id) }) };
  const archiveRequest = (method, payload) => new Request(archiveUrl, { method, headers: { "Content-Type": "application/json", Cookie: ownerCookie, Origin: "http://127.0.0.1:3001" }, body: JSON.stringify(payload) });
  const corrected = await correctOrder(archiveRequest("PUT", { companyId, revision: 1, customerOrderNumber: "SOURCE-REFERENCE-CORRECTED", reason: "原始历史单号转写错误" }), archiveContext);
  assert.equal(corrected.status, 200, await corrected.text());
  assert.equal((await pool.query("SELECT COUNT(*)::integer AS n FROM invoice_reconciliations WHERE order_id=$1", [archivedIssued.id])).rows[0].n, 0);
  const cancelled = await cancelOrder(archiveRequest("DELETE", { companyId, revision: 2, reason: "重复迁移归档单保留原状态" }), archiveContext);
  assert.equal(cancelled.status, 200, await cancelled.text());
  assert.deepEqual((await pool.query("SELECT status,invoice_status,payment_status,migration_mode FROM orders WHERE id=$1", [archivedIssued.id])).rows[0], { status: "cancelled", invoice_status: "issued", payment_status: "paid", migration_mode: "archive_only" });
  await noNewOperations(); pass("correcting/cancelling imported issued archives keeps source paid/invoice facts and never invents local invoice reconciliation tasks");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false, externalHttpCalls: 0, bankOperations: 0 }));
} finally {
  globalThis.fetch = realFetch;
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated order-opening validation database"); }
  await admin.end();
}
