import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { parseSettlementPaymentsQuery } = await import("../lib/settlement-payments-input.ts");
const { settlementPaymentsReadScope, readSettlementPayments, getSettlementPayments } = await import("../lib/settlement-payments-service.ts");
const { renderSettlementPaymentsCsv, exportSettlementPayments } = await import("../lib/settlement-payments-output.ts");
const parse = (extra = {}, exporting = false) => parseSettlementPaymentsQuery(new URLSearchParams({ companyId: "7", ...extra }), exporting);

test("company payment parser preserves all actual-event filters and exact detail identity", () => {
  const q = parse({ q: "  100%_  ", dateFrom: "2016-01-01", dateTo: "2026-12-31", direction: "payable", cashDirection: "inflow", eventType: "refund", status: "reversed", accountId: "8", billId: "9", sourceType: "purchase_receipt", sourceId: "10", page: "2", pageSize: "50" });
  assert.equal(q.filters.q, "100%_"); assert.equal(q.filters.sourceId, 10); assert.equal(q.page, 2); assert.equal(q.pageSize, 50);
  assert.equal(parse({ id: "12" }).id, 12); assert.equal(parse().filters.accountId, null);
});
test("parser rejects duplicate, unsafe IDs, mismatched detail/list and meaningless source identity", () => {
  for (const extra of [{ companyId: "1e2" }, { accountId: "9007199254740992" }, { sourceId: "1" }, { id: "1", page: "1" }, { id: "1", q: "" }, { sourceType: "order" }, { eventType: "credit" }, { cashDirection: "income" }, { status: "paid" }, { q: "x".repeat(121) }, { q: "a\nb" }, { page: "1000001" }, { pageSize: "500" }]) assert.throws(() => parse(extra), e => e.status === 400);
  assert.throws(() => parseSettlementPaymentsQuery(new URLSearchParams("companyId=7&companyId=8")), e => e.status === 400);
});
test("business dates reject invalid days and reversed ranges; export forbids page or detail", () => {
  for (const extra of [{ dateFrom: "2026-02-29" }, { dateFrom: "2026-12-31", dateTo: "2026-01-01" }, { dateTo: "2026-01-01T00:00:00Z" }]) assert.throws(() => parse(extra));
  for (const extra of [{ page: "1" }, { pageSize: "20" }, { id: "1" }]) assert.throws(() => parse(extra, true));
  assert.equal(parse({ dateFrom: "2024-02-29", q: "中文" }, true).filters.dateFrom, "2024-02-29");
});
test("read scope binds literal search and date to actual payment event with company in base joins", () => {
  const scope = settlementPaymentsReadScope(parse({ q: "x%_\\", dateFrom: "2026-01-01", direction: "receivable", status: "reversed" }));
  assert.equal(scope.values[0], 7); assert.equal(scope.values.at(-1), "%x\\%\\_\\\\%");
  assert.match(scope.sql, /p\.company_id=\?/); assert.match(scope.sql, /e\.business_date>=\?::date/); assert.match(scope.sql, /e\.reversal_id IS NOT NULL/);
  assert.doesNotMatch(scope.sql, /credit_allocations|recorded_balance|SUM\(/);
});
const row = { id: 12, businessDate: "2026-01-07", eventType: "reversal", cashDirection: "inflow", direction: "receivable", billId: 4, billNumber: "AR4", sourceType: "sales_order", sourceId: 5, sourceNumber: "原单", partyName: "客户", accountId: 6, accountCode: "B1", accountName: "当前名称", accountStatus: "inactive", currency: "CNY", amount: "100.01", inflow: "-100.01", outflow: "0.00", netMovement: "-100.01", reversalOfId: 11, reversalId: null, reversed: false, reference: "", notes: "", reason: "冲销原因", createdBy: "人员", createdAt: "2026-01-07T00:00:00Z" };
const data = { companyId: 7, rows: [row], total: 1, filters: parse().filters, summary: [{ currency: "CNY", count: 1, inflow: "-100.01", outflow: "0.00", netMovement: "-100.01", basis: "recorded_events_only" }] };
test("CSV includes BOM exact signed cash values and original category, never credit as payment or bank balance", () => {
  const csv = renderSettlementPaymentsCsv(data);
  assert.equal(csv.charCodeAt(0), 0xfeff); assert.match(csv, /收款冲销（收入冲减）/); assert.match(csv, /"'-100\.01"/);
  assert.match(csv, /净发生额\(非余额\)/); assert.match(csv, /不含退货信用抵扣/); assert.match(csv, /账户名称\(当前\)/);
  assert.equal(csv.split("\r\n").length, 4);
});
test("CSV protects every input cell and reports separate currency groups without FX", () => {
  const csv = renderSettlementPaymentsCsv({ ...data, rows: [{ ...row, partyName: ' \t=HYPERLINK("bad")', reference: "@evil" }], summary: [...data.summary, { currency: "USD", count: 1, inflow: "1.00", outflow: "0.00", netMovement: "1.00" }] });
  assert.ok(csv.includes("' \t=HYPERLINK")); assert.ok(csv.includes("'@evil")); assert.match(csv, /"USD"/); assert.match(csv, /未折汇/);
});
test("empty exports retain headers, oversized exports are wholly rejected", () => {
  assert.equal(renderSettlementPaymentsCsv({ ...data, rows: [], summary: [] }).split("\r\n").length, 2);
  assert.throws(() => renderSettlementPaymentsCsv({ ...data, rows: [{ ...row, notes: "汉".repeat(3_000_000) }] }), e => e.status === 413);
});
function stub(total = 1) {
  const calls = [];
  const db = { transaction: fn => fn(db), prepare(sql) { calls.push(sql); return { bind() { return this; }, run: async () => ({}), first: async () => null, all: async () => ({ results: sql.includes("GROUP BY e.currency") ? [{ currency: "CNY", count: total, inflow: "0.00", outflow: "0.00", net_movement: "0.00" }] : [] }) }; } };
  return { db, calls };
}
test("oversized exports reject before detail rows or generation audit and bad pages are not silently clamped", async () => {
  const oversized = stub(20001);
  await assert.rejects(exportSettlementPayments(oversized.db, parse({}, true), { id: 1, displayName: "测试" }), e => e.code === "settlement_payments_export_limit");
  assert.ok(!oversized.calls.some(s => s.includes("ORDER BY e.business_date") || s.includes("INSERT INTO audit_logs")));
  await assert.rejects(readSettlementPayments(stub(1).db, parse({ page: "2" })), e => e.code === "settlement_payments_page_out_of_range");
});
test("plain reads use repeatable-read read-only and do not produce audits or writes", async () => {
  const s = stub(0); const result = await getSettlementPayments(s.db, parse());
  assert.equal(result.total, 0); assert.ok(s.calls.includes("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"));
  assert.ok(s.calls.every(sql => !/INSERT|UPDATE|DELETE/.test(sql)));
  assert.equal("billRevision" in result, false);
});
test("exact bill filter returns its revision in the same snapshot, even for an empty payment page", async () => {
  const s = stub(0), original = s.db.prepare;
  s.db.prepare = sql => {
    const stmt = original(sql);
    if (sql.startsWith("SELECT id,revision FROM settlement_bills")) stmt.first = async () => ({ id: 9, revision: 14 });
    return stmt;
  };
  const result = await getSettlementPayments(s.db, parse({ billId: "9" }));
  assert.equal(result.billRevision, 14); assert.equal(result.filters.billId, 9);
  assert.equal(s.calls[0], "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
});
