/** Read-only bill/workspace verification. Fixtures exist only in an exact, randomly named local database. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-settlement-bills")) throw new Error("Requires --confirm-isolated-settlement-bills");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local PostgreSQL 55432 is allowed");
const name = `zhixu_validation_ui_production_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_ui_production_[a-f0-9]{32}$/); assert.ok(name.length <= 63);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const realFetch = globalThis.fetch; globalThis.fetch = async () => { throw new Error("External HTTP is forbidden"); };
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 6 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { GET } = await import("../app/api/settlement-bills/route.ts");
  const { GET: paymentsGet } = await import("../app/api/settlement-payments/route.ts");
  const { getSettlementBills } = await import("../lib/settlement-bills-service.ts");
  const { parseSettlementBillsQuery } = await import("../lib/settlement-bills-input.ts");
  const { mutateSettlements, getSettlementBill } = await import("../lib/settlement-service.ts");
  const { mutateOrderOpening } = await import("../lib/order-history-service.ts");
  const { postInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const { seedAccountLedgerPreview } = await import("./seed-account-ledger-preview.mjs");
  const { seedPurchasingClosePreview } = await import("./seed-purchasing-close-preview.mjs");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('独立往来账龄验证','TESTCOMPANY0000001')");
  const otherCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('另一公司应收验证','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('bills-owner','往来验收所有者',0)"), displayName: "往来验收所有者" };
  const viewer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('bills-viewer','只读账龄验收',0)");
  const maintainer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('bills-maintainer','非财务验收',0)");
  await insert("INSERT INTO users(username,display_name,must_change_password,global_role) VALUES ('bills-bootstrap','独立初始化',0,'platform_admin')");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'viewer'),($1,$4,'maintainer')", [companyId, actor.id, viewer, maintainer]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), viewerCookie = await session(viewer), maintainerCookie = await session(maintainer);
  const fixture = await seedAccountLedgerPreview({ db, companyId, actorId: actor.id });
  const close = await seedPurchasingClosePreview({ db, companyId, actorId: actor.id });
  const settle = payload => mutateSettlements(db, companyId, actor, { companyId, requestId: randomUUID(), ...payload });
  const makeOrder = (amount, number = randomUUID(), mode = "live") => insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,migration_mode,payment_status) VALUES ($1,$2,$3,$4,'2010-01-01',$5,0,$5,0,'completed',$6,$7)", [companyId, number, fixture.customerGroupId, fixture.customerId, amount, mode, mode === "live" ? "unpaid" : "partial"]);
  const parse = extra => parseSettlementBillsQuery(new URLSearchParams({ companyId: String(companyId), ...extra }));
  const read = extra => getSettlementBills(db, parse(extra), ["reports.read"]);
  const header = async id => (await read({ id: String(id) })).bill;
  const today = businessToday(); const day = offset => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
  const sourceId = await makeOrder("100000.00", "PAGED-HISTORY-2010");
  const bills = [];
  for (let i = 0; i < 301; i++) bills.push((await settle({ action: "create_bill", sourceType: "sales_order", sourceId, amount: "10.01", businessDate: `${2011 + i % 15}-${String(1 + i % 12).padStart(2, "0")}-15` })).bill);
  const exactSource = await makeOrder("99999999999999.99", "EXACT-CENT-%_\\");
  const exact = (await settle({ action: "create_bill", sourceType: "sales_order", sourceId: exactSource, amount: "99999999999999.99", businessDate: "2020-01-01" })).bill;
  const agingSource = await makeOrder("10000.00", "AGING-BOUNDARIES");
  const ages = [-1, 0, 1, 30, 31, 60, 61, 90, 91, null], agingBills = [];
  for (const age of ages) agingBills.push((await settle({ action: "create_bill", sourceType: "sales_order", sourceId: agingSource, amount: "1.01", businessDate: day(-120), ...(age === null ? {} : { dueDate: day(-age) }) })).bill);
  let cancelled = bills[0]; cancelled = (await settle({ action: "cancel_bill", billId: cancelled.id, revision: cancelled.revision, reason: "独立读验收取消无收付款账单" })).bill;
  const openingId = await makeOrder("100.00", "OPENING-HISTORY-2010", "archive_only");
  const opening = await mutateOrderOpening(db, companyId, openingId, actor, { companyId, action: "initialize", requestId: randomUUID(), revision: 1, reason: "核对旧账余额不伪造现金", cutoffDate: "2025-12-31", outstandingAmount: "40.00", sourceReference: "只承接40元应收，没有原始到期日" });
  assert.ok(opening);

  await mutatePurchasing(db, companyId, actor, { companyId, action: "close_remaining", requestId: randomUUID(), id: close.orderId, revision: close.revision, reason: "余量结束后的应付原收货保持" });
  for (let i = 0; i < 25; i++) await postInventoryReturn(db, companyId, actor, { companyId, action: "post", requestId: randomUUID(), sourceType: "purchase_receipt", sourceId: close.receiptId, businessDate: close.businessDate, reason: `独立退货抵扣分页${i}`, lines: [{ sourceLineId: close.receiptLineId, quantity: "0.01" }] }, applyReturnCredit);
  const closeBeforePay = await header(close.billId);
  assert.equal(closeBeforePay.creditAmount, "2.50"); assert.equal(closeBeforePay.paidAmount, "200.00"); assert.equal(closeBeforePay.remainingAmount, "397.50");
  let closeBill = (await settle({ action: "pay", billId: close.billId, revision: closeBeforePay.revision, accountId: close.accountId, amount: "397.50", businessDate: close.businessDate })).bill;
  await postInventoryReturn(db, companyId, actor, { companyId, action: "post", requestId: randomUUID(), sourceType: "purchase_receipt", sourceId: close.receiptId, businessDate: close.businessDate, reason: "已付清后退货形成待退款", lines: [{ sourceLineId: close.receiptLineId, quantity: "1" }] }, applyReturnCredit);
  closeBill = await getSettlementBill(db, companyId, close.billId);
  const refund = await settle({ action: "refund", billId: close.billId, revision: closeBill.revision, accountId: close.accountId, amount: "4.00", businessDate: close.businessDate, reason: "登记供应商部分退款四元" });
  closeBill = (await settle({ action: "reverse_refund", billId: close.billId, revision: refund.bill.revision, paymentId: refund.payment.id, businessDate: close.businessDate, reason: "冲销错误四元退款登记" })).bill;
  assert.equal(closeBill.refundDueAmount, "10.00");

  // One real return credit is split over two bills: readers must use allocations, not repeat the credit's full face amount.
  const purchase = payload => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...payload });
  let splitOrder = (await purchase({ action: "create", supplierId: fixture.supplierId, warehouseId: fixture.warehouseId, orderDate: today, lines: [{ productId: fixture.productId, quantity: "10", unitPrice: "10", taxRate: "0" }] })).order;
  splitOrder = (await purchase({ action: "approve", id: splitOrder.id, revision: splitOrder.revision })).order;
  const splitReceipt = await purchase({ action: "receive", id: splitOrder.id, revision: splitOrder.revision, businessDate: today, lines: [{ purchaseOrderLineId: splitOrder.lines[0].id, quantity: "10" }] });
  const splitBills = [];
  for (const amount of ["30.00", "70.00"]) splitBills.push((await settle({ action: "create_bill", sourceType: "purchase_receipt", sourceId: splitReceipt.receipt.id, amount, businessDate: today })).bill);
  await postInventoryReturn(db, companyId, actor, { companyId, action: "post", requestId: randomUUID(), sourceType: "purchase_receipt", sourceId: splitReceipt.receipt.id, businessDate: today, reason: "一张退货按真实账单额度分配", lines: [{ sourceLineId: splitReceipt.order.receipts[0].lines[0].id, quantity: "5" }] }, applyReturnCredit);

  const otherGroup = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'OTHER','其他集团')", [otherCompany]);
  const otherCustomer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'OTHER','不可泄露客户')", [otherCompany, otherGroup]);
  const otherOrder = await insert("INSERT INTO orders(company_id,customer_group_id,customer_id,order_number,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status) VALUES ($1,$2,$3,'OTHER-ORDER','2016-01-01',100,0,100,0,'stored')", [otherCompany, otherGroup, otherCustomer]);
  const otherBill = (await mutateSettlements(db, otherCompany, actor, { companyId: otherCompany, requestId: randomUUID(), action: "create_bill", sourceType: "sales_order", sourceId: otherOrder, amount: "100.00", businessDate: "2016-01-01" })).bill;
  const fingerprints = async () => {
    const result = {};
    for (const table of ["cash_accounts", "settlement_payments", "settlement_bills", "settlement_return_credits", "settlement_credit_allocations", "settlement_requests", "orders", "order_items", "order_opening_balances", "purchase_orders", "purchase_receipts", "purchase_receipt_lines", "inventory_documents", "inventory_document_lines", "inventory_movements", "inventory_balances", "invoice_requests", "audit_logs"]) result[table] = (await pool.query(`SELECT COUNT(*)::text AS count,md5(COALESCE(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) AS hash FROM ${table} t`)).rows[0];
    return result;
  };
  const before = await fingerprints();
  const pages = [];
  for (let page = 1; page <= 4; page++) { const response = await read({ sourceType: "sales_order", sourceId: String(sourceId), page: String(page), pageSize: "100" }); assert.equal(response.total, 301); pages.push(...response.bills); }
  const expectedOrder = (await pool.query("SELECT id FROM settlement_bills WHERE company_id=$1 AND order_id=$2 ORDER BY business_date DESC,id DESC", [companyId, sourceId])).rows.map(r => r.id);
  assert.deepEqual(pages.map(b => b.id), expectedOrder); assert.equal(new Set(pages.map(b => b.id)).size, 301);
  const outOfRange = await read({ sourceType: "sales_order", sourceId: String(sourceId), page: "5", pageSize: "100" }); assert.equal(outOfRange.total, 301); assert.equal(outOfRange.page, 5); assert.deepEqual(outOfRange.bills, []);
  pass("301 bills across fifteen years page by original confirmation date and stable id without truncation");
  const countInterval = await read({ sourceId: String(sourceId), sourceType: "sales_order", dateFrom: "2018-01-01", dateTo: "2020-12-31" });
  assert.equal(countInterval.total, Number((await pool.query("SELECT COUNT(*) FROM settlement_bills WHERE company_id=$1 AND order_id=$2 AND business_date BETWEEN '2018-01-01' AND '2020-12-31'", [companyId, sourceId])).rows[0].count));
  assert.equal(countInterval.dateBasis, "bill_business_date"); assert.equal(countInterval.asOfDate, today);
  for (const q of ["%", "_", "\\", "%_\\"]) { const found = await read({ q }); assert.equal(found.total, 1); assert.equal(found.bills[0].id, exact.id); }
  assert.equal((await read({ q: "' OR 1=1 --" })).total, 0);
  pass("confirmation-date filtering and literal search never imply a historic as-of cash or debt report");

  const scoped = await read({ sourceType: "sales_order", sourceId: String(sourceId), pageSize: "1" });
  assert.equal(scoped.bills.length, 1); assert.equal(scoped.summary[0].billCount, 301); assert.equal(scoped.summary[0].cancelledBillCount, 1);
  assert.equal(scoped.summary[0].amount, "3003.00"); assert.equal(scoped.summary[0].remainingAmount, "3003.00"); assert.equal(scoped.summary[0].aging.no_due_date, "3003.00");
  const onlyCancelled = await read({ sourceType: "sales_order", sourceId: String(sourceId), status: "cancelled" }); assert.equal(onlyCancelled.total, 1); assert.equal(onlyCancelled.summary[0].remainingAmount, "0.00"); assert.equal(onlyCancelled.bills[0].agingBucket, null);
  pass("summary covers the whole filtered set, excludes cancelled money and never sums just the displayed page");

  const aged = await read({ sourceId: String(agingSource), sourceType: "sales_order", pageSize: "100" });
  assert.deepEqual(aged.summary[0].aging, { not_due: "2.02", overdue_1_30: "2.02", overdue_31_60: "2.02", overdue_61_90: "2.02", overdue_91_plus: "1.01", no_due_date: "1.01" });
  assert.equal(aged.summary[0].remainingAmount, "10.10");
  for (const [index, bill] of agingBills.entries()) { const value = await header(bill.id); assert.equal(value.overdueDays, ages[index] === null ? null : Math.max(0, ages[index])); }
  for (const [agingBucket, amount] of Object.entries(aged.summary[0].aging)) { const selected = await read({ sourceId: String(agingSource), sourceType: "sales_order", agingBucket }); assert.equal(selected.summary[0].remainingAmount, amount); assert.ok(selected.bills.every(b => b.agingBucket === agingBucket)); }
  pass("Shanghai current-date ageing has exact 0/1/30/31/60/61/90/91-day boundaries and a separate missing-date bucket");
  const openingRead = await read({ sourceType: "sales_order", sourceId: String(openingId) }); assert.equal(openingRead.total, 1); assert.equal(openingRead.bills[0].dueDate, null); assert.equal(openingRead.bills[0].agingBucket, "no_due_date"); assert.equal(openingRead.bills[0].remainingAmount, "40.00");
  pass("historical opening receivables with no original due date are not fabricated as ten-year-overdue debts");

  for (const id of [fixture.sales.billId, fixture.purchasing.billId, fixture.pagination.billId, close.billId, exact.id, cancelled.id]) {
    const old = await getSettlementBill(db, companyId, id), value = await header(id);
    const cents = text => { const [whole, fraction = ""] = String(text).split("."); assert.match(String(text), /^\d+(?:\.\d{1,2})?$/); return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0")); };
    for (const key of ["id", "billNumber", "direction", "sourceType", "sourceId", "sourceInventoryDocumentId", "status", "revision"]) assert.equal(value[key], old[key], `existing identity mismatch ${id} ${key}`);
    for (const key of ["amount", "creditAmount", "netAmount", "paidAmount", "remainingAmount", "refundDueAmount"]) assert.equal(cents(value[key]), cents(old[key]), `existing formula mismatch ${id} ${key}`);
    assert.equal(value.paymentCount, old.payments.length); assert.equal(value.creditCount, old.credits.length); assert.ok(!("payments" in value)); assert.ok(!("credits" in value));
    assert.equal(value.latestLedgerDate, [old.businessDate, ...old.payments.map(p => p.businessDate), ...old.credits.map(c => c.businessDate)].sort().at(-1));
  }
  assert.equal((await header(exact.id)).remainingAmount, "99999999999999.99");
  pass("bounded headers exactly match original payment/refund/reversal/credit formulas, precision and all-event latest date");
  const payable = await header(close.billId); assert.equal(payable.amount, "600.00"); assert.equal(payable.creditAmount, "12.50"); assert.equal(payable.paidAmount, "597.50"); assert.equal(payable.remainingAmount, "0.00"); assert.equal(payable.refundDueAmount, "10.00"); assert.equal(payable.status, "refund_due"); assert.equal(payable.sourceInventoryDocumentId, close.inventoryDocumentId); assert.equal(payable.agingBucket, null);
  assert.equal((await pool.query("SELECT status FROM purchase_orders WHERE id=$1", [close.orderId])).rows[0].status, "closed");
  pass("closed source purchase and subsequent returns retain original receipt payable and separate refund due, not negative ageing");
  const credits = [];
  for (let page = 1; page <= 2; page++) { const result = await read({ id: String(close.billId), section: "credits", page: String(page) }); assert.equal(result.total, 26); assert.equal(result.billId, close.billId); assert.equal(result.billRevision, payable.revision); credits.push(...result.credits); }
  assert.equal(new Set(credits.map(c => c.allocationId)).size, 26);
  assert.equal(credits[0].amount, "10.00"); assert.equal(credits.slice(1).reduce((sum, c) => sum + BigInt(c.amount.replace(".", "")), 0n), 250n);
  assert.deepEqual((await read({ id: String(close.billId), section: "credits", page: "3" })).credits, []);
  assert.equal((await header(close.billId)).creditCount, 26);
  pass("independent credit pagination returns actual allocated portions without payment-credit cross-join multiplication");
  const splitCreditA = await read({ id: String(splitBills[0].id), section: "credits" });
  const splitCreditB = await read({ id: String(splitBills[1].id), section: "credits" });
  assert.equal(splitCreditA.credits[0].id, splitCreditB.credits[0].id); assert.notEqual(splitCreditA.credits[0].allocationId, splitCreditB.credits[0].allocationId);
  assert.equal(splitCreditA.credits[0].amount, "30.00"); assert.equal(splitCreditB.credits[0].amount, "20.00");
  assert.equal((await header(splitBills[0].id)).remainingAmount, "0.00"); assert.equal((await header(splitBills[1].id)).remainingAmount, "50.00");
  pass("a single fifty-unit credit split across bills returns allocated thirty/twenty, never fifty twice");
  const req = (extra = {}, cookie = ownerCookie, route = "settlement-bills") => new Request(`http://localhost:3001/api/${route}?${new URLSearchParams({ companyId: String(companyId), ...extra })}`, { headers: { cookie } });
  const paymentsResponse = await paymentsGet(req({ billId: String(fixture.pagination.billId), page: "2", pageSize: "20" }, ownerCookie, "settlement-payments")); assert.equal(paymentsResponse.status, 200);
  const paymentsBody = await paymentsResponse.json(); assert.equal(paymentsBody.total, 25); assert.equal(paymentsBody.rows.length, 5); assert.ok(paymentsBody.rows.every(row => row.billId === fixture.pagination.billId));
  assert.equal((await header(fixture.pagination.billId)).paymentCount, 25);
  pass("existing payments API is a real separately paged child while header sees all twenty-five events");
  const all = await read({ pageSize: "100" }); assert.equal(all.summary.length, 2); assert.deepEqual(all.summary.map(s => [s.direction, s.currency]), [["payable", "CNY"], ["receivable", "CNY"]]);
  for (const sum of all.summary) { const agingCents = Object.values(sum.aging).reduce((a, value) => a + BigInt(value.replace(".", "")), 0n); assert.equal(agingCents, BigInt(sum.remainingAmount.replace(".", ""))); }
  assert.equal((await read({ customerId: String(fixture.customerId) })).summary.length, 1); assert.equal((await read({ supplierId: String(close.supplierId) })).total, 1);
  await assert.rejects(read({ customerId: String(otherCustomer) }), e => e.status === 404);
  await assert.rejects(read({ id: String(otherBill.id) }), e => e.status === 404);
  await assert.rejects(read({ id: String(otherBill.id), section: "credits" }), e => e.status === 404);
  await assert.rejects(read({ sourceType: "sales_order", sourceId: String(otherOrder) }), e => e.status === 404);
  pass("receivables and payables remain separate CNY totals with strict party/source/detail/credit tenant isolation");

  assert.equal((await GET(req({}, ""))).status, 401); assert.equal((await GET(req({}, maintainerCookie))).status, 403); assert.equal((await GET(req({}, viewerCookie))).status, 200);
  assert.equal((await GET(req({ companyId: String(otherCompany) }))).status, 403); assert.equal((await GET(req({ id: String(otherBill.id) }))).status, 404);
  const good = await GET(req({ id: String(close.billId) })); assert.equal(good.status, 200); assert.match(good.headers.get("cache-control"), /no-store/); assert.equal((await good.json()).bill.latestLedgerDate, close.businessDate);
  pass("actual authenticated GET and child routes require financial read membership and never disclose another company");
  for (const extra of [{ id: "2147483648" }, { page: "0" }, { pageSize: "101" }, { q: "\n" }, { status: "closed" }, { id: String(close.billId), q: "x" }, { asOf: "2016-01-01" }, { agingBucket: "no_due_date", status: "settled" }]) { const response = await GET(req(extra)); assert.equal(response.status, 400); assert.match(response.headers.get("cache-control"), /no-store/); assert.equal((await response.json()).code, "settlement_bills_query_invalid"); }
  assert.equal((await GET(new Request(`http://localhost:3001/api/settlement-bills?companyId=${companyId}&companyId=${otherCompany}`, { headers: { cookie: ownerCookie } }))).status, 400);
  pass("invalid, ambiguous, duplicate and unsupported historical-asof parameters are rejected explicitly");
  assert.deepEqual(await fingerprints(), before);
  pass("every successful and rejected read preserves business, ledger, inventory, original receipts and audit fingerprints");

  // Insert one real payment between summary and list query. Repeatable-read must keep both at the old balance.
  let interleaved = false; const bill = bills.find(value => value.id === expectedOrder[0]); assert.ok(bill);
  const interleavingDb = { transaction: work => db.transaction(tx => work(new Proxy(tx, { get(target, property) {
    if (property !== "prepare") { const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value; }
    return sql => { const statement = target.prepare(sql); if (!sql.includes("selected AS MATERIALIZED")) return statement;
      const wrap = current => new Proxy(current, { get(prepared, method) {
        if (method === "bind") return (...values) => wrap(prepared.bind(...values));
        if (method === "all") return async (...args) => { if (!interleaved) { interleaved = true; await settle({ action: "pay", billId: bill.id, revision: bill.revision, accountId: fixture.account.id, amount: "1.00", businessDate: today }); } return prepared.all(...args); };
        const value = Reflect.get(prepared, method); return typeof value === "function" ? value.bind(prepared) : value;
      } }); return wrap(statement); };
  } }))) };
  const oldSnapshot = await getSettlementBills(interleavingDb, parse({ sourceType: "sales_order", sourceId: String(sourceId) }), ["reports.read"]);
  assert.ok(interleaved); assert.equal(oldSnapshot.summary[0].remainingAmount, "3003.00");
  assert.equal(oldSnapshot.bills[0].id, bill.id); assert.equal(oldSnapshot.bills[0].paidAmount, "0.00"); assert.equal(oldSnapshot.bills[0].latestLedgerDate, bill.businessDate);
  const next = await read({ sourceType: "sales_order", sourceId: String(sourceId) }); assert.equal(next.summary[0].remainingAmount, "3002.00");
  assert.equal(next.bills[0].paidAmount, "1.00"); assert.equal(next.bills[0].latestLedgerDate, today);
  assert.equal((await header(bill.id)).latestLedgerDate, today);
  pass("concurrent real payment between summary and page does not create internally inconsistent totals or latest dates");
  console.log(JSON.stringify({ checks, crossYearBills: 301, creditChildRows: 26, paymentChildRows: 25, database: "isolated-only", actualBankOperations: false }));
} catch (error) { console.error("Settlement bill validation failed:", error.code, error.message, error.stack?.split("\n").slice(1, 6).join("\n")); process.exitCode = 1; }
finally {
  globalThis.fetch = realFetch; if (pool) await pool.end(); delete globalThis.__systemManagementPool; delete globalThis.__systemManagementDatabase;
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); await admin.end(); console.log("Removed only the exact isolated settlement-bill validation database.");
}
