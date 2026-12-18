import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const { parseCashAccountsQuery: parse, cashAccountLike } = await import("../lib/cash-accounts-input.ts");
const { getCashAccounts } = await import("../lib/cash-accounts-service.ts");
const query = extra => new URLSearchParams({ companyId: "7", ...extra });

test("cash account pagination defaults and explicit upper bounds", () => {
  assert.deepEqual(parse(query()), { companyId: 7, id: null, page: 1, pageSize: 20, q: "", accountType: "", status: "" });
  assert.equal(parse(query({ pageSize: "100", page: "1000000" })).page, 1000000);
});
test("cash account IDs and pagination reject ambiguous or unsafe numbers", () => {
  for (const suffix of ["&id=0", "&id=", "&id=01", "&id=1e2", "&id=2147483648", "&page=0", "&pageSize=101", "&pageSize=2.5", "&page=1000001"]) {
    assert.throws(() => parse(new URLSearchParams(`companyId=7${suffix}`)), e => e.status === 400 && e.code === "cash_accounts_query_invalid");
  }
});
test("duplicate/unknown query keys and accidental mutation input are rejected", () => {
  for (const suffix of ["&companyId=8", "&q=a&q=b", "&action=create_account", "&accountId=1", "&dateFrom=2020-01-01", "&accountType=cash&accountType=bank"]) assert.throws(() => parse(new URLSearchParams(`companyId=7${suffix}`)));
});
test("actual archived status stays available without inventing disabled or closed states", () => {
  for (const status of ["active", "archived"]) assert.equal(parse(query({ status })).status, status);
  for (const status of ["disabled", "cancelled", "closed", ""]) assert.throws(() => parse(query({ status })));
  for (const accountType of ["cash", "bank"]) assert.equal(parse(query({ accountType })).accountType, accountType);
  for (const accountType of ["wallet", "", "CASH"]) assert.throws(() => parse(query({ accountType })));
});
test("exact detail cannot be combined with hidden list conditions", () => {
  assert.equal(parse(query({ id: "9" })).id, 9);
  for (const extra of [{ q: "" }, { page: "1" }, { pageSize: "20" }, { status: "active" }, { accountType: "bank" }]) assert.throws(() => parse(query({ id: "9", ...extra })));
});
test("search is bounded literal text, not a wildcard or SQL fragment", () => {
  assert.equal(cashAccountLike("A%_\\B"), "%A\\%\\_\\\\B%");
  assert.equal(parse(query({ q: "  历史账户  " })).q, "历史账户");
  assert.equal(parse(query({ q: "' OR 1=1 --" })).q, "' OR 1=1 --");
  for (const q of ["x".repeat(121), "\n", "A\u0000B", "A\u007fB"]) assert.throws(() => parse(query({ q })));
});
test("service checks financial read permission before entering any transaction", async () => {
  const db = { transaction() { throw new Error("must not query"); } };
  for (const permissions of [[], ["payments.write"], ["inventory.read"], ["reports.export"]]) await assert.rejects(getCashAccounts(db, parse(query()), permissions), e => e.status === 403);
});
test("read API is GET-only and protects success and errors from caching", async () => {
  const route = await readFile(new URL("../app/api/cash-accounts/route.ts", import.meta.url), "utf8");
  assert.match(route, /cashAccountsGet as GET/); assert.doesNotMatch(route, /POST|PATCH|DELETE/);
  const http = await readFile(new URL("../lib/cash-accounts-http.ts", import.meta.url), "utf8");
  assert.match(http, /requireCompanyPermission\(request, query.companyId, "finance.read"\)/);
  assert.match(http, /noStore\(Response.json/); assert.match(http, /noStore\(jsonError/);
});
test("pagination is materialized before numeric event sums, without cash from credits or bills", async () => {
  const source = await readFile(new URL("../lib/cash-accounts-service.ts", import.meta.url), "utf8");
  assert.match(source, /REPEATABLE READ READ ONLY/); assert.match(source, /selected AS MATERIALIZED/);
  assert.match(source, /ORDER BY a.code,a.id LIMIT \? OFFSET \?/); assert.match(source, /settlementSignedSql/);
  assert.match(source, /p.account_id=a.id AND p.company_id=a.company_id/); assert.match(source, /numeric\(38,2\)::text/);
  assert.doesNotMatch(source, /settlement_credit_allocations|SUM\(b.amount\)|\bINSERT\s+INTO|\bUPDATE\s+\w+\s+SET|\bDELETE\s+FROM/);
});
test("response deliberately calls totals recorded events, not current bank or imported opening cash", async () => {
  const types = await readFile(new URL("../lib/cash-accounts-types.ts", import.meta.url), "utf8");
  assert.match(types, /recordedNetMovement: string/); assert.match(types, /basis: "recorded_events_only"/);
  assert.match(types, /lastBusinessDate: string \| null/); assert.doesNotMatch(types, /bankBalance|openingBalance/);
});
