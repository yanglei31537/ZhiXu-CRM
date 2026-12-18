/** Company cash-account read validation; all writes target a new, exact random database. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-cash-accounts")) throw new Error("Requires --confirm-isolated-cash-accounts");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local PostgreSQL 55432 is allowed");
// Reuse the existing ledger fixture's explicitly restricted validation namespace.
const name = `zhixu_validation_ui_production_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_ui_production_[a-f0-9]{32}$/); assert.ok(name.length <= 63);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const realFetch = globalThis.fetch; globalThis.fetch = async () => { throw new Error("External HTTP is forbidden"); };
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 6 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { GET } = await import("../app/api/cash-accounts/route.ts");
  const { getCashAccounts } = await import("../lib/cash-accounts-service.ts");
  const { parseCashAccountsQuery } = await import("../lib/cash-accounts-input.ts");
  const { getAccountLedger, parseAccountLedgerInput } = await import("../lib/settlement-account-ledger.ts");
  const { mutateSettlements, getSettlements } = await import("../lib/settlement-service.ts");
  const { mutateOrderOpening } = await import("../lib/order-history-service.ts");
  const { seedAccountLedgerPreview } = await import("./seed-account-ledger-preview.mjs");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('独立资金账户验证','TESTCOMPANY0000001')");
  const foreignCompanyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('另一个公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('accounts-owner','账户验收所有者',0)"), displayName: "账户验收所有者" };
  const viewer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('accounts-viewer','只读验收人员',0)");
  const maintainer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('accounts-maintainer','维护验收人员',0)");
  await insert("INSERT INTO users(username,display_name,must_change_password,global_role) VALUES ('accounts-bootstrap','隔离初始化',0,'platform_admin')");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'viewer'),($1,$4,'maintainer')", [companyId, actor.id, viewer, maintainer]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), viewerCookie = await session(viewer), maintainerCookie = await session(maintainer);
  const fixture = await seedAccountLedgerPreview({ db, companyId, actorId: actor.id });
  const settle = payload => mutateSettlements(db, companyId, actor, { companyId, requestId: randomUUID(), ...payload });
  const extraAccounts = [];
  for (let i = 0; i < 300; i++) extraAccounts.push((await settle({ action: "create_account", code: `A-${String(i).padStart(3, "0")}`, name: i === 299 ? "字面%_\\账户" : `分页账户${i}`, accountType: i % 2 ? "cash" : "bank" })).account);
  const foreignAccountId = await insert("INSERT INTO cash_accounts(company_id,code,name,account_type,created_by_user_id) VALUES ($1,'A-000','异公司不可泄露','bank',$2)", [foreignCompanyId, actor.id]);
  await pool.query("UPDATE cash_accounts SET status='archived' WHERE id=$1", [fixture.account.id]);
  await pool.query("UPDATE cash_accounts SET status='archived' WHERE id=$1", [extraAccounts[298].id]);
  const parse = extra => parseCashAccountsQuery(new URLSearchParams({ companyId: String(companyId), ...extra }));
  const read = extra => getCashAccounts(db, parse(extra), ["reports.read"]);
  const detail = async id => (await read({ id: String(id) })).account;
  const ledger = (accountId, extra = {}) => getAccountLedger(db, parseAccountLedgerInput(new URLSearchParams({ companyId: String(companyId), accountId: String(accountId), ...extra })));
  const makeOrder = (amount, mode = "live") => insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,migration_mode,payment_status) VALUES ($1,$2,$3,$4,'2016-01-01',$5,0,$5,0,'completed',$6,$7)", [companyId, randomUUID(), fixture.customerGroupId, fixture.customerId, amount, mode, mode === "live" ? "unpaid" : "partial"]);

  const sourceId = await makeOrder("99999999999999.99");
  const exactBill = (await settle({ action: "create_bill", sourceType: "sales_order", sourceId, businessDate: "2026-01-01", amount: "99999999999999.99" })).bill;
  await settle({ action: "pay", billId: exactBill.id, revision: exactBill.revision, accountId: extraAccounts[0].id, amount: "99999999999999.99", businessDate: "2026-01-08" });
  let cancelled = (await settle({ action: "create_bill", sourceType: "sales_order", sourceId: await makeOrder("12.01"), businessDate: "2026-01-01", amount: "12.01" })).bill;
  const paid = await settle({ action: "pay", billId: cancelled.id, revision: cancelled.revision, accountId: extraAccounts[2].id, amount: "12.01", businessDate: "2026-01-02" });
  cancelled = (await settle({ action: "reverse_payment", billId: cancelled.id, revision: paid.bill.revision, paymentId: paid.payment.id, businessDate: "2026-01-03", reason: "原登记错误冲销后取消账单" })).bill;
  await settle({ action: "cancel_bill", billId: cancelled.id, revision: cancelled.revision, reason: "已全部冲销保留资金历史" });
  const openingBefore = await detail(extraAccounts[3].id);
  await mutateOrderOpening(db, companyId, await makeOrder("100.00", "archive_only"), actor, { companyId, action: "initialize", requestId: randomUUID(), revision: 1, reason: "旧账未结余额期初核对", cutoffDate: "2025-12-31", outstandingAmount: "40.00", sourceReference: "旧业务应收40不等于现金期初" });
  assert.deepEqual(await detail(extraAccounts[3].id), openingBefore);
  pass("historical opening receivable creates no invented cash account opening balance or payment event");

  const fingerprints = async () => {
    const result = {};
    for (const table of ["cash_accounts", "settlement_payments", "settlement_bills", "settlement_return_credits", "settlement_credit_allocations", "settlement_requests", "orders", "order_items", "order_opening_balances", "purchase_orders", "purchase_receipts", "purchase_receipt_lines", "inventory_documents", "inventory_document_lines", "inventory_movements", "inventory_balances", "invoice_requests", "audit_logs"]) result[table] = (await pool.query(`SELECT COUNT(*)::text AS count,md5(COALESCE(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) AS hash FROM ${table} t`)).rows[0];
    return result;
  };
  const before = await fingerprints(), pages = [];
  for (let page = 1; page <= 4; page++) { const result = await read({ page: String(page), pageSize: "100" }); assert.equal(result.total, 301); assert.equal(result.page, page); pages.push(...result.accounts); }
  assert.equal(new Set(pages.map(a => a.id)).size, 301);
  const orderedIds = (await pool.query("SELECT id FROM cash_accounts WHERE company_id=$1 ORDER BY code,id", [companyId])).rows.map(r => r.id);
  assert.deepEqual(pages.map(a => a.id), orderedIds);
  const beyond = await read({ page: "5", pageSize: "100" }); assert.equal(beyond.total, 301); assert.equal(beyond.page, 5); assert.deepEqual(beyond.accounts, []);
  pass("301 cash accounts paginate in stable code/id order with no truncation, omissions or duplicates");
  assert.equal((await read({ status: "archived" })).total, 2); assert.equal((await read({ status: "active" })).total, 299);
  assert.equal((await read({ accountType: "cash" })).total, 150); assert.equal((await read({ accountType: "bank" })).total, 151);
  for (const q of ["%", "_", "\\", "%_\\"]) { const found = await read({ q }); assert.equal(found.total, 1); assert.equal(found.accounts[0].id, extraAccounts[299].id); }
  assert.equal((await read({ q: "' OR 1=1 --" })).total, 0); assert.equal((await read({ q: "A-299" })).accounts[0].id, extraAccounts[299].id);
  pass("active/archived/type filters and literal wildcard searches retain exact historical account selection");
  const account = await detail(fixture.account.id), allHistory = await ledger(account.id);
  assert.equal(account.status, "archived"); assert.equal(account.recordedNetMovement, "25.00"); assert.equal(account.eventCount, 33); assert.equal(account.lastBusinessDate, "2026-01-07");
  assert.equal(account.recordedInflow, allHistory.summary.inflow); assert.equal(account.recordedOutflow, allHistory.summary.outflow); assert.equal(account.recordedNetMovement, allHistory.summary.closingBalance);
  assert.deepEqual(allHistory.rows.slice(0, 8).map(row => row.recordedBalance), fixture.expected.runningFirstEight);
  assert.equal((await pool.query("SELECT COUNT(*)::integer AS n FROM settlement_return_credits WHERE company_id=$1", [companyId])).rows[0].n, 2);
  pass("all eight receivable/payable payment/refund/reversal signs match existing ledger; credit notes are not extra cash");
  const filteredLedger = await ledger(account.id, { dateFrom: "2026-01-04", dateTo: "2026-01-05" });
  assert.equal(filteredLedger.summary.openingBalance, "-100.00"); assert.equal(filteredLedger.summary.closingBalance, "-100.00");
  const negativePeriod = await ledger(account.id, { dateFrom: "2026-01-05", dateTo: "2026-01-05" });
  assert.equal(negativePeriod.summary.inflow, "-20.00"); assert.equal(negativePeriod.summary.outflow, "-20.00");
  const second = await ledger(account.id, { dateFrom: "2026-01-07", dateTo: "2026-01-07", page: "2" });
  assert.equal(second.rows[0].recordedBalance, "21.00"); assert.equal(second.rows.at(-1).recordedBalance, "25.00");
  pass("period beginning and cumulative balances continue to come from the existing ledger before page slicing");
  const exact = await detail(extraAccounts[0].id);
  assert.equal(exact.recordedInflow, "99999999999999.99"); assert.equal(exact.recordedOutflow, "0.00"); assert.equal(exact.recordedNetMovement, "99999999999999.99");
  const old = (await getSettlements(db, companyId, new URLSearchParams())).accounts.find(a => a.id === exact.id);
  assert.equal(old.recordedNetMovement, exact.recordedNetMovement); assert.equal((await ledger(exact.id)).summary.closingBalance, exact.recordedNetMovement);
  const empty = await detail(extraAccounts[1].id); assert.equal(empty.recordedNetMovement, "0.00"); assert.equal(empty.eventCount, 0); assert.equal(empty.lastBusinessDate, null);
  pass("large cent values stay precise decimal strings and empty accounts have no fabricated activity");
  const cancelledAccount = await detail(extraAccounts[2].id); assert.equal(cancelledAccount.recordedNetMovement, "0.00"); assert.equal(cancelledAccount.eventCount, 2);
  assert.equal((await ledger(cancelledAccount.id, { dateTo: "2026-01-02" })).summary.closingBalance, "12.01");
  pass("cancelled bills preserve original money events and their actual later reversal date");
  const foreign = await read({ companyId: String(foreignCompanyId) }); assert.equal(foreign.total, 1); assert.equal(foreign.accounts[0].id, foreignAccountId); assert.equal(foreign.accounts[0].recordedNetMovement, "0.00");
  await assert.rejects(read({ id: String(foreignAccountId) }), e => e.status === 404);
  await assert.rejects(read({ companyId: String(foreignCompanyId), id: String(account.id) }), e => e.status === 404);
  pass("list and exact detail correlate company and account IDs across all transaction joins");
  const req = (params = {}, cookie = ownerCookie) => new Request(`http://localhost:3001/api/cash-accounts?${new URLSearchParams({ companyId: String(companyId), ...params })}`, { headers: { cookie } });
  assert.equal((await GET(req({}, ""))).status, 401); assert.equal((await GET(req({}, maintainerCookie))).status, 403); assert.equal((await GET(req({}, viewerCookie))).status, 200);
  assert.equal((await GET(req({ companyId: String(foreignCompanyId) }))).status, 403); assert.equal((await GET(req({ id: String(foreignAccountId) }))).status, 404);
  const success = await GET(req({ pageSize: "100", page: "4" })); assert.equal(success.status, 200); assert.match(success.headers.get("cache-control"), /no-store/); assert.equal((await success.json()).accounts.length, 1);
  pass("real authenticated GET enforces reports.read and company membership without requiring write permissions");
  for (const params of [{ id: "" }, { page: "0" }, { pageSize: "101" }, { q: "\n" }, { status: "disabled" }, { id: String(account.id), q: "x" }, { action: "create_account" }]) {
    const response = await GET(req(params)); assert.equal(response.status, 400); assert.match(response.headers.get("cache-control"), /no-store/); assert.equal((await response.json()).code, "cash_accounts_query_invalid");
  }
  assert.equal((await GET(new Request(`http://localhost:3001/api/cash-accounts?companyId=${companyId}&companyId=${foreignCompanyId}`, { headers: { cookie: ownerCookie } }))).status, 400);
  pass("malformed/duplicate/ambiguous inputs are explicit 400 errors, never an accidental unfiltered account list");
  assert.deepEqual(await fingerprints(), before);
  pass("all successful and rejected read queries preserve every account/business/stock/cash/audit fingerprint");

  // Force a concurrent create BETWEEN count and page queries; both results must remain one old snapshot.
  let inserted = false;
  const interleaved = { transaction: work => db.transaction(tx => work(new Proxy(tx, { get(target, property) {
    if (property !== "prepare") { const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value; }
    return sql => {
      const statement = target.prepare(sql); if (!sql.includes("WITH selected AS MATERIALIZED")) return statement;
      const wrap = current => new Proxy(current, { get(prepared, method) {
        if (method === "bind") return (...values) => wrap(prepared.bind(...values));
        if (method === "all") return async (...args) => { if (!inserted) { inserted = true; await settle({ action: "create_account", code: "000-CONCURRENT", name: "并发创建账户", accountType: "bank" }); } return prepared.all(...args); };
        const value = Reflect.get(prepared, method); return typeof value === "function" ? value.bind(prepared) : value;
      } }); return wrap(statement);
    };
  } }))) };
  const consistent = await getCashAccounts(interleaved, parse(), ["reports.read"]);
  assert.ok(inserted); assert.equal(consistent.total, 301); assert.deepEqual(consistent.accounts.map(a => a.id), orderedIds.slice(0, 20));
  const next = await read(); assert.equal(next.total, 302); assert.equal(next.accounts[0].code, "000-CONCURRENT");
  pass("count, selected accounts and amounts are one repeatable-read snapshot under concurrent account creation");
  console.log(JSON.stringify({ checks, accounts: 301, database: "isolated-only", actualBankOperations: false }));
} catch (error) {
  console.error("Cash accounts validation failed:", error.code, error.message, error.stack?.split("\n").slice(1, 5).join("\n")); process.exitCode = 1;
} finally {
  globalThis.fetch = realFetch;
  if (pool) await pool.end();
  delete globalThis.__systemManagementPool; delete globalThis.__systemManagementDatabase;
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end(); console.log("Removed only the exact isolated cash-account validation database.");
}
