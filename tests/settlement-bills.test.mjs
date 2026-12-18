import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const { parseSettlementBillsQuery: parse, settlementBillLike, SETTLEMENT_AGING_BUCKETS } = await import("../lib/settlement-bills-input.ts");
const { getSettlementBills } = await import("../lib/settlement-bills-service.ts");
const query = extra => new URLSearchParams({ companyId: "7", ...extra });

test("bill list defaults are bounded with explicit empty filters", () => {
  assert.deepEqual(parse(query()), { companyId: 7, id: null, section: "", page: 1, pageSize: 20,
    filters: { q: "", direction: "", status: "", customerId: null, supplierId: null, sourceType: "", sourceId: null, dateFrom: "", dateTo: "", agingBucket: "" } });
  assert.equal(parse(query({ page: "1000000", pageSize: "100" })).pageSize, 100);
});
test("all identifiers and page values reject unsafe, non-int4 and coercible strings", () => {
  for (const key of ["companyId", "id", "customerId", "supplierId", "sourceId"]) for (const value of ["", "0", "-1", "01", "1e2", "1.5", "2147483648", "9007199254740992"]) assert.throws(() => parse(query({ [key]: value })), e => e.code === "settlement_bills_query_invalid" && e.status === 400);
  for (const extra of [{ page: "1000001" }, { pageSize: "101" }, { page: "0" }]) assert.throws(() => parse(query(extra)));
});
test("unknown, duplicate and historic asof parameters cannot silently become an unfiltered current report", () => {
  for (const suffix of ["&companyId=8", "&q=x&q=y", "&asOf=2016-12-31", "&cutoffDate=2020-01-01", "&action=pay", "&currency=USD", "&dateFrom=2020-01-01&dateFrom=2021-01-01"]) assert.throws(() => parse(new URLSearchParams(`companyId=7${suffix}`)));
});
test("header and separately paginated credit modes cannot mix list filters", () => {
  assert.equal(parse(query({ id: "2" })).id, 2);
  assert.equal(parse(query({ id: "2", section: "credits", page: "3" })).page, 3);
  for (const extra of [{ id: "2", q: "" }, { id: "2", direction: "receivable" }, { id: "2", page: "1" }, { section: "credits" }, { id: "2", section: "payments" }, { id: "2", section: "credits", status: "open" }]) assert.throws(() => parse(query(extra)));
});
test("party and source filters reject incompatible dimensions instead of silently matching a same numeric id", () => {
  assert.equal(parse(query({ customerId: "2" })).filters.direction, "receivable");
  assert.equal(parse(query({ supplierId: "3" })).filters.direction, "payable");
  assert.equal(parse(query({ sourceId: "4", sourceType: "sales_order" })).filters.sourceId, 4);
  for (const extra of [{ customerId: "2", supplierId: "3" }, { customerId: "2", direction: "payable" }, { supplierId: "3", sourceType: "sales_order" }, { direction: "payable", sourceType: "sales_order" }, { direction: "receivable", sourceType: "purchase_receipt" }, { sourceId: "4" }]) assert.throws(() => parse(query(extra)));
});
test("literal search escapes percent underscore slash and retains bounded normal text", () => {
  assert.equal(settlementBillLike("A%_\\B"), "%A\\%\\_\\\\B%");
  assert.equal(parse(query({ q: "  客户账单  " })).filters.q, "客户账单");
  for (const q of ["x".repeat(121), "\n", " A\u0000", "\u007f"]) assert.throws(() => parse(query({ q })));
});
test("confirmation-date filters validate calendar and interval without supplying an asof date", () => {
  assert.equal(parse(query({ dateFrom: "2016-02-29", dateTo: "2026-11-06" })).filters.dateFrom, "2016-02-29");
  for (const extra of [{ dateFrom: "2023-02-29" }, { dateTo: "" }, { dateFrom: "2026-01-01", dateTo: "2025-12-31" }, { dateTo: "2026-1-1" }]) assert.throws(() => parse(query(extra)));
});
test("six distinct current ageing buckets include unknown due date and disallow non-outstanding status combinations", () => {
  assert.equal(SETTLEMENT_AGING_BUCKETS.length, 6);
  for (const agingBucket of SETTLEMENT_AGING_BUCKETS) assert.equal(parse(query({ agingBucket })).filters.agingBucket, agingBucket);
  for (const extra of [{ agingBucket: "historical" }, { agingBucket: "not_due", status: "settled" }, { agingBucket: "no_due_date", status: "cancelled" }, { agingBucket: "overdue_1_30", status: "refund_due" }, { status: "" }]) assert.throws(() => parse(query(extra)));
});
test("the service enforces finance.read before acquiring a database connection", async () => {
  const db = { transaction() { throw new Error("must not access data"); } };
  for (const permissions of [[], ["payments.write"], ["orders.read"], ["reports.export"]]) await assert.rejects(getSettlementBills(db, parse(query()), permissions), e => e.status === 403);
});
test("read route checks permission and no-store on both success and structured errors", async () => {
  const route = await readFile(new URL("../app/api/settlement-bills/route.ts", import.meta.url), "utf8");
  const http = await readFile(new URL("../lib/settlement-bills-http.ts", import.meta.url), "utf8");
  assert.match(route, /settlementBillsGet as GET/); assert.doesNotMatch(route, /POST|PATCH|DELETE/);
  assert.match(http, /requireCompanyPermission\(request, input.companyId, "finance.read"\)/);
  assert.match(http, /noStore\(Response.json/); assert.match(http, /noStore\(jsonError/);
});
test("current totals reuse authoritative amounts without cash-credit join multiplication or unbounded child arrays", async () => {
  const service = await readFile(new URL("../lib/settlement-bills-service.ts", import.meta.url), "utf8");
  assert.match(service, /settlementPaidSql, settlementCreditSql/); assert.match(service, /REPEATABLE READ READ ONLY/);
  assert.match(service, /GREATEST\(s.business_date,pm.latest_date,cm.latest_date\)/);
  assert.match(service, /ORDER BY business_date DESC,id DESC LIMIT \? OFFSET \?/);
  assert.match(service, /ca.amount::numeric\(38,2\)::text AS amount/);
  assert.doesNotMatch(service, /getSettlementBill\(|getSettlements\(|getAccounts\(|getSources\(|\bINSERT\s+INTO|\bUPDATE\s+\w+\s+SET|\bDELETE\s+FROM/);
});
test("current ageing distinguishes missing due dates and describes CNY and cancellation scope explicitly", async () => {
  const types = await readFile(new URL("../lib/settlement-bills-types.ts", import.meta.url), "utf8");
  const service = await readFile(new URL("../lib/settlement-bills-service.ts", import.meta.url), "utf8");
  assert.match(types, /currency: "CNY"/); assert.match(types, /latestLedgerDate: string/);
  assert.match(types, /balanceBasis: "current_confirmed_bills"/); assert.match(types, /summaryBasis: "filtered_non_cancelled_bills"/);
  assert.match(service, /WHEN due_date IS NULL THEN 'no_due_date'/);
  assert.doesNotMatch(service, /COALESCE\(due_date|COALESCE\(s.due_date/);
});
