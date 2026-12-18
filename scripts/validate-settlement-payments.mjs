import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
if (!process.argv.includes("--confirm-isolated-settlement-payments-validation")) throw new Error("Requires --confirm-isolated-settlement-payments-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local PostgreSQL 55432 is allowed");
const name = `zhixu_validation_ui_production_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 }); let pool, created = false, checks = 0;
const realFetch = globalThis.fetch; globalThis.fetch = async () => { throw new Error("External HTTP is forbidden"); };
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const url = new URL(original.href); url.pathname = `/${name}`; process.env.DATABASE_URL = url.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: url.href, max: 6 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { GET } = await import("../app/api/settlement-payments/route.ts");
  const { GET: OUTPUT } = await import("../app/api/settlement-payments/output/route.ts");
  const { parseSettlementPaymentsQuery: parse } = await import("../lib/settlement-payments-input.ts");
  const { getSettlementPayments } = await import("../lib/settlement-payments-service.ts");
  const { exportSettlementPayments } = await import("../lib/settlement-payments-output.ts");
  const { settlementPaymentFilterKey } = await import("../lib/settlement-payments-output-model.ts");
  const { getAccountLedger, parseAccountLedgerInput } = await import("../lib/settlement-account-ledger.ts");
  const { mutateSettlements } = await import("../lib/settlement-service.ts");
  const { mutateOrderOpening } = await import("../lib/order-history-service.ts");
  const { seedAccountLedgerPreview } = await import("./seed-account-ledger-preview.mjs");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('收付款记录隔离验证','TESTCOMPANY0000001')");
  const foreignId = await insert("INSERT INTO companies(name,tax_number) VALUES ('其他公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('payments-owner','财务测试人员',0)"), displayName: "财务测试人员" };
  const viewer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('payments-viewer','查看人员',0)");
  const maintainer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('payments-maintainer','维护人员',0)");
  const foreignActor = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('payments-foreign','其他公司人员',0)");
  await insert("INSERT INTO users(username,display_name,must_change_password,global_role) VALUES ('payments-bootstrap','隔离初始化',0,'platform_admin')");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'viewer'),($1,$4,'maintainer'),($5,$6,'owner')", [companyId, actor.id, viewer, maintainer, foreignId, foreignActor]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '30 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const cookie = await session(actor.id), viewerCookie = await session(viewer), maintainerCookie = await session(maintainer);
  const fixture = await seedAccountLedgerPreview({ db, companyId, actorId: actor.id });
  const foreign = await seedAccountLedgerPreview({ db, companyId: foreignId, actorId: foreignActor });
  const input = (extra = {}, exporting = false) => parse(new URLSearchParams({ companyId: String(companyId), ...extra }), exporting);
  const query = (extra = {}) => getSettlementPayments(db, input(extra));
  const req = (extra = {}, sessionCookie = cookie, output = false) => new Request(`http://localhost:3001/api/settlement-payments${output ? "/output" : ""}?${new URLSearchParams({ companyId: String(companyId), ...extra })}`, { headers: { cookie: sessionCookie } });
  const fingerprint = async () => {
    const result = {};
    for (const table of ["settlement_bills", "settlement_payments", "settlement_return_credits", "settlement_credit_allocations", "cash_accounts", "inventory_movements", "purchase_receipts", "purchase_receipt_lines", "orders"]) {
      result[table] = (await pool.query(`SELECT md5(COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.id)::text,'[]')) AS value FROM ${table} t`)).rows[0].value;
    }
    return result;
  };
  const originalHash = await fingerprint();
  let result = await query(); assert.equal(result.total, 33); assert.equal(result.rows.length, 20);
  assert.deepEqual(result.summary, [{ currency: "CNY", count: 33, inflow: "25.00", outflow: "0.00", netMovement: "25.00", basis: "recorded_events_only" }]);
  assert.ok(result.rows.every(r => !foreign.paymentIds.includes(r.id))); assert.equal("openingBalance" in result.summary[0], false);
  pass("company report reads 33 real events without credit-note cash, foreign rows or fabricated bank balance");
  const firstEight = (await query({ dateTo: "2026-01-06", pageSize: "100" })).rows.toReversed();
  assert.deepEqual(firstEight.map(r => [r.direction, r.eventType, r.inflow, r.outflow, r.netMovement]), [
    ["receivable","payment","100.00","0.00","100.00"], ["payable","payment","0.00","200.00","-200.00"],
    ["receivable","refund","0.00","20.00","-20.00"], ["payable","refund","20.00","0.00","20.00"],
    ["receivable","refund_reversal","0.00","-20.00","20.00"], ["payable","refund_reversal","-20.00","0.00","-20.00"],
    ["receivable","reversal","-100.00","0.00","-100.00"], ["payable","reversal","0.00","-200.00","200.00"],
  ]);
  pass("all eight event/direction types preserve authoritative exact signs and original income or expense category");
  assert.equal((await query({ cashDirection: "inflow" })).total, 29);
  assert.equal((await query({ cashDirection: "outflow" })).total, 4);
  assert.equal((await query({ direction: "payable" })).total, 4);
  assert.equal((await query({ eventType: "refund_reversal" })).total, 2);
  assert.equal((await query({ status: "reversed" })).total, 4);
  assert.equal((await query({ status: "active" })).total, 29);
  pass("cash category, bill direction, event type and current reversal-state filters are distinct and accurate");
  result = await query({ dateFrom: "2026-01-02", dateTo: "2026-01-02" });
  assert.equal(result.total, 2); assert.ok(result.rows.every(r => r.reversed && r.reversalId));
  assert.deepEqual(result.summary.map(r => [r.inflow, r.outflow, r.netMovement]), [["100.00", "200.00", "-100.00"]]);
  assert.equal((await query({ dateFrom: "2026-01-03", dateTo: "2026-01-03" })).total, 0);
  pass("date filter uses inclusive payment business date, excludes credit-only day and labels out-of-period reversals honestly");
  const p1 = await query({ dateFrom: "2026-01-07", page: "1" }), p2 = await query({ dateFrom: "2026-01-07", page: "2" });
  assert.equal(p1.rows.length, 20); assert.equal(p2.rows.length, 5); assert.deepEqual(p1.summary, p2.summary);
  assert.deepEqual([...p1.rows, ...p2.rows].map(r => r.id), fixture.pagination.paymentIds.toReversed());
  await assert.rejects(query({ dateFrom: "2026-01-07", page: "3" }), e => e.status === 400);
  pass("pagination is stable business-date then ID descending, summaries are whole-filter and out-of-range pages fail");
  result = await query({ sourceType: "purchase_receipt", sourceId: String(fixture.purchasing.receiptId) });
  assert.equal(result.total, 4); assert.ok(result.rows.every(r => r.sourceInventoryDocumentId === fixture.purchasing.inventoryDocumentId && r.billId === fixture.purchasing.billId));
  assert.equal((await query({ billId: String(fixture.sales.billId) })).total, 4);
  assert.equal((await query({ accountId: String(fixture.account.id) })).total, 33);
  pass("account, exact bill and typed original source scopes retain the correct receipt and inventory-document identifiers");
  const payment = await query({ id: String(fixture.paymentIds[0]) });
  assert.equal(payment.payment.id, fixture.paymentIds[0]); assert.equal(payment.relatedEvents.length, 1);
  assert.equal(payment.relatedEvents[0].id, fixture.paymentIds[6]); assert.equal(payment.relatedEvents[0].reversalOfId, fixture.paymentIds[0]);
  const reversal = await query({ id: String(fixture.paymentIds[6]) }); assert.equal(reversal.relatedEvents[0].id, fixture.paymentIds[0]);
  pass("exact event detail traces both original and reversal without exposing other events or a wrong bill target");
  for (const params of [{ id: String(foreign.paymentIds[0]) }, { accountId: String(foreign.account.id) }, { billId: String(foreign.sales.billId) }, { sourceType: "sales_order", sourceId: String(foreign.sales.orderId) }]) {
    assert.equal((await GET(req(params))).status, 404);
  }
  assert.equal((await GET(req({}, viewerCookie))).status, 403); assert.equal((await GET(req({}, maintainerCookie))).status, 403);
  const { COMPANY_ROLES } = await import("../lib/auth.ts");
  const owner = COMPANY_ROLES.find(role => role.key === "owner"), permissions = owner.permissions;
  try {
    owner.permissions = permissions.filter(p => p !== "reports.export");
    assert.equal((await GET(req())).status, 200);
    assert.equal((await OUTPUT(req({}, cookie, true))).status, 403);
    owner.permissions = permissions.filter(p => p !== "finance.read");
    assert.equal((await OUTPUT(req({}, cookie, true))).status, 403);
  } finally { owner.permissions = permissions; }
  assert.equal((await GET(req({ companyId: String(foreignId) }))).status, 403); assert.equal((await GET(req({}, ""))).status, 401);
  assert.equal((await OUTPUT(req({}, viewerCookie, true))).status, 403); assert.equal((await OUTPUT(req({}, maintainerCookie, true))).status, 403);
  assert.equal((await OUTPUT(req({ companyId: String(foreignId) }, cookie, true))).status, 403);
  pass("real routes enforce finance.read and reports.export separately plus company and target isolation");
  const response = await GET(req({ page: "2" })); assert.match(response.headers.get("cache-control"), /no-store/); assert.equal((await response.json()).rows.length, 13);
  const exportResponse = await OUTPUT(req({ dateFrom: "2026-01-07", dateTo: "2026-01-07" }, cookie, true));
  assert.equal(exportResponse.status, 200); assert.equal(exportResponse.headers.get("x-export-row-count"), "25"); assert.equal(exportResponse.headers.get("x-export-summary-count"), "1");
  assert.equal(exportResponse.headers.get("x-output-company-id"), String(companyId));
  assert.equal(exportResponse.headers.get("x-output-filter-key"), encodeURIComponent(settlementPaymentFilterKey(input({ dateFrom: "2026-01-07", dateTo: "2026-01-07" }).filters)));
  assert.equal(exportResponse.headers.get("x-output-byte-count"), String((await exportResponse.clone().arrayBuffer()).byteLength));
  assert.match(exportResponse.headers.get("content-type"), /text\/csv/); assert.match(exportResponse.headers.get("cache-control"), /no-store/);
  const csv = await exportResponse.text(); assert.equal(csv.split('"收付款记录",').length - 1, 25);
  const audit = JSON.parse((await pool.query("SELECT detail_json FROM audit_logs WHERE company_id=$1 AND entity_type='settlement_payment_report' ORDER BY id DESC LIMIT 1", [companyId])).rows[0].detail_json);
  assert.equal(audit.rowCount, 25); assert.equal(audit.dateBasis, "payment_business_date"); assert.equal(audit.completeMatch, true); assert.equal(audit.actualBankOperation, false);
  assert.deepEqual(await fingerprint(), originalHash);
  pass("CSV exports all filtered events beyond page one, audits generation only and changes no business data");
  assert.equal((await query({ q: "%" })).total, 0); assert.equal((await query({ q: "_" })).total, 0);
  assert.equal((await query({ q: "PAGE-01" })).total, 1); assert.equal((await query({ q: fixture.sales.billNumber })).total, 4);
  pass("search treats percent and underscore literally and can find real reference or bill numbers");
  const settle = async payload => {
    const source = payload.action === "create_bill" && payload.sourceType === "sales_order"
      ? await db.prepare("SELECT revision FROM orders WHERE company_id=? AND id=?").bind(companyId, payload.sourceId).first() : null;
    return mutateSettlements(db, companyId, actor, { companyId, requestId: randomUUID(), ...(source ? { expectedSourceRevision: Number(source.revision) } : {}), ...payload });
  };
  const makeOrder = async (amount, date = "2026-01-01", mode = "live") => insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,migration_mode,payment_status) VALUES ($1,$2,$3,$4,$5,$6,0,$6,0,'completed',$7,'unpaid')", [companyId, randomUUID(), fixture.customerGroupId, fixture.customerId, date, amount, mode]);
  const largeOrder = await makeOrder("99999999999999.99");
  const largeBill = (await settle({ action: "create_bill", sourceType: "sales_order", sourceId: largeOrder, businessDate: "2026-01-01", amount: "99999999999999.99" })).bill;
  await settle({ action: "pay", billId: largeBill.id, revision: largeBill.revision, accountId: fixture.account.id, businessDate: "2026-01-08", amount: "99999999999999.99", reference: ' \t=HYPERLINK("bad")' });
  result = await query(); assert.equal(result.summary[0].netMovement, "100000000000024.99");
  const ledger = await getAccountLedger(db, parseAccountLedgerInput(new URLSearchParams({ companyId: String(companyId), accountId: String(fixture.account.id) })));
  assert.equal(result.summary[0].netMovement, ledger.summary.netMovement);
  const rawCsv = await exportSettlementPayments(db, input({}, true), actor); assert.equal(rawCsv.csv.charCodeAt(0), 0xfeff); assert.ok(rawCsv.csv.includes("'=HYPERLINK"));
  pass("large cent amounts stay exact decimal strings, match existing account ledger and are safely escaped for CSV");
  const historicalId = await makeOrder("100.00", "2016-01-01", "archive_only");
  const beforeOpening = await query();
  await mutateOrderOpening(db, companyId, historicalId, actor, { companyId, action: "initialize", requestId: randomUUID(), revision: 1, cutoffDate: "2025-12-31", outstandingAmount: "40.00", sourceReference: "旧账原始欠款40", reason: "核对十年前尚未收款余额" });
  assert.deepEqual((await query()).summary, beforeOpening.summary);
  const openingBill = (await pool.query("SELECT b.id,b.revision FROM settlement_bills b JOIN order_opening_balances o ON o.bill_id=b.id AND o.company_id=b.company_id WHERE o.company_id=$1 AND o.order_id=$2", [companyId, historicalId])).rows[0];
  await settle({ action: "pay", billId: openingBill.id, revision: openingBill.revision, accountId: fixture.account.id, businessDate: "2026-01-09", amount: "10.00" });
  result = await query({ dateFrom: "2026-01-09", dateTo: "2026-01-09" }); assert.equal(result.total, 1); assert.equal(result.rows[0].sourceId, historicalId); assert.equal(result.summary[0].netMovement, "10.00");
  pass("historical receivable opening generates no cash; only later actual collection enters its own business date");
  const concurrentOrder = await makeOrder("5.00"), concurrentBill = (await settle({ action: "create_bill", sourceType: "sales_order", sourceId: concurrentOrder, businessDate: "2026-01-01", amount: "5.00" })).bill;
  const beforeConcurrent = await query(), beforeBill = await query({ billId: String(concurrentBill.id) }); let inserted = false;
  assert.equal(beforeBill.billRevision, concurrentBill.revision); assert.equal(beforeBill.total, 0);
  const interleaved = { transaction: work => db.transaction(tx => work(new Proxy(tx, { get(target, property) {
    if (property !== "prepare") { const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value; }
    return sql => {
      const statement = target.prepare(sql); if (!sql.includes("ORDER BY e.business_date DESC")) return statement;
      const wrap = current => new Proxy(current, { get(prepared, method) {
        if (method === "bind") return (...values) => wrap(prepared.bind(...values));
        if (method === "all") return async (...args) => { if (!inserted) { inserted = true; await settle({ action: "pay", billId: concurrentBill.id, revision: concurrentBill.revision, accountId: fixture.account.id, businessDate: "2026-01-06", amount: "5.00" }); } return prepared.all(...args); };
        const value = Reflect.get(prepared, method); return typeof value === "function" ? value.bind(prepared) : value;
      } });
      return wrap(statement);
    };
  } }))) };
  const stable = await getSettlementPayments(interleaved, input({ billId: String(concurrentBill.id) })); assert.ok(inserted); assert.deepEqual(stable, beforeBill); assert.equal((await query()).total, beforeConcurrent.total + 1);
  pass("concurrent backdated payment between summary and page is excluded consistently until next repeatable-read request");
  const afterBillResponse = await GET(req({ billId: String(concurrentBill.id) })); assert.equal(afterBillResponse.status, 200);
  const afterBill = await afterBillResponse.json(); assert.equal(afterBill.billRevision, concurrentBill.revision + 1); assert.equal(afterBill.total, 1);
  assert.equal("billRevision" in await query(), false);
  pass("bill-filtered API exposes the same-snapshot bill revision and only a fresh request sees the later revision and payment");
  await pool.query("UPDATE cash_accounts SET name='当前改名账户',status='archived' WHERE company_id=$1 AND id=$2", [companyId, fixture.account.id]);
  result = await query({ id: String(fixture.paymentIds[0]) }); assert.equal(result.payment.accountName, "当前改名账户"); assert.equal(result.payment.accountStatus, "archived"); assert.equal(result.payment.amount, "100.00"); assert.equal(result.referenceDataBasis, "current_account_and_actor_names");
  const empty = await query({ dateTo: "2015-12-31" }); assert.equal(empty.total, 0); assert.deepEqual(empty.summary, []);
  const emptyOutput = await exportSettlementPayments(db, input({ dateTo: "2015-12-31" }, true), actor); assert.equal(emptyOutput.rowCount, 0); assert.equal(emptyOutput.csv.split("\r\n").length, 2);
  pass("inactive accounts remain traceable with explicitly current labels, while empty results export headers only");
  console.log(`Completed ${checks} isolated settlement-payment checks; no external payment calls or user-data writes.`);
} finally {
  globalThis.fetch = realFetch;
  if (pool) await pool.end();
  delete globalThis.__systemManagementPool; delete globalThis.__systemManagementDatabase;
  if (created) { await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [name]); await admin.query(`DROP DATABASE "${name}"`); }
  await admin.end();
}
