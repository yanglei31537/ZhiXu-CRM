import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const { parsePurchaseReceiptsQuery: parse, purchaseReceiptLike } = await import("../lib/purchase-receipts-input.ts");
const { getPurchaseReceipts } = await import("../lib/purchase-receipts-service.ts");
const query = extra => new URLSearchParams({ companyId: "7", ...extra });

test("receipt parser defaults list pagination without inventing historical dates", () => {
  const p = parse(query()); assert.equal(p.page, 1); assert.equal(p.pageSize, 20); assert.equal(p.id, null); assert.equal(p.dateFrom, ""); assert.equal(p.dateTo, "");
  assert.equal(parse(query({ pageSize: "100", page: "1000000" })).page, 1000000);
});
test("receipt query rejects unknown or duplicate parameters and unsafe identifiers", () => {
  for (const suffix of ["&companyId=8", "&action=cancel", "&id=0", "&page=0", "&pageSize=101", "&supplierId=", "&warehouseId=1e2", "&purchaseOrderId=01", "&id=2147483648", "&page=1000001", "&pageSize=2.5"]) assert.throws(() => parse(new URLSearchParams(`companyId=7${suffix}`)), e => e.status === 400);
});
test("original receipt dates validate calendar and ordering but permit ten-year history", () => {
  assert.equal(parse(query({ dateFrom: "2015-01-01", dateTo: "2025-12-31" })).dateFrom, "2015-01-01");
  for (const values of [{ dateFrom: "2025-02-29" }, { dateTo: "" }, { dateFrom: "2020-13-01" }, { dateFrom: "2025-01-01", dateTo: "2020-01-01" }]) assert.throws(() => parse(query(values)));
});
test("detail and independent return/bill sections have unambiguous page contracts", () => {
  assert.equal(parse(query({ id: "8" })).section, "detail");
  assert.equal(parse(query({ id: "8", section: "bills", page: "2" })).page, 2);
  assert.equal(parse(query({ id: "8", section: "returns", pageSize: "3" })).pageSize, 3);
  for (const values of [{ section: "bills" }, { section: "unknown", id: "8" }, { id: "8", q: "x" }, { id: "8", page: "1" }, { id: "8", optionsOnly: "1" }]) assert.throws(() => parse(query(values)));
});
test("return state is derived physical history, never a receipt cancellation status", () => {
  for (const state of ["none", "partial", "full"]) assert.equal(parse(query({ returnState: state })).returnState, state);
  for (const state of ["", "closed", "cancelled", "posted"]) assert.throws(() => parse(query({ returnState: state })));
});
test("literal keyword search escapes wildcard and escape characters", () => {
  assert.equal(purchaseReceiptLike("A%_\\B"), "%A\\%\\_\\\\B%");
  assert.equal(parse(query({ q: "  旧商品  " })).q, "旧商品");
  for (const q of ["x".repeat(121), "A\u0000B", "A\nB"]) assert.throws(() => parse(query({ q })));
});
test("bounded option suggestions accept searches and selected historical IDs only", () => {
  assert.equal(parse(query({ optionsOnly: "1", supplierQuery: "停用", supplierId: "5" })).optionsOnly, true);
  for (const values of [{ optionsOnly: "true" }, { optionsOnly: "1", q: "x" }, { optionsOnly: "1", page: "2" }]) assert.throws(() => parse(query(values)));
});
test("service independently checks both read permissions and finance before touching a database", async () => {
  const db = { transaction() { throw new Error("must not query"); } };
  for (const permissions of [[], ["suppliers.read"], ["inventory.read"], ["finance.read"]]) await assert.rejects(getPurchaseReceipts(db, parse(query()), permissions), e => e.status === 403);
  await assert.rejects(getPurchaseReceipts(db, parse(query({ id: "1", section: "bills" })), ["suppliers.read", "inventory.read"]), e => e.status === 403);
});
test("receipt API only exports GET with no mutation or permissive catch fallback", async () => {
  const route = await readFile(new URL("../app/api/purchasing/receipts/route.ts", import.meta.url), "utf8");
  assert.match(route, /purchaseReceiptsGet as GET/); assert.doesNotMatch(route, /POST|PATCH|DELETE/);
  const http = await readFile(new URL("../lib/purchase-receipts-http.ts", import.meta.url), "utf8");
  for (const permission of ["suppliers.read", "inventory.read", "finance.read"]) assert.ok(http.includes(`"${permission}"`));
  assert.match(http, /noStore\(jsonError\(error\)\)/);
});
test("queries are read-only repeatable snapshots and do not call mutation services", async () => {
  const source = await readFile(new URL("../lib/purchase-receipts-service.ts", import.meta.url), "utf8");
  assert.match(source, /REPEATABLE READ READ ONLY/); assert.match(source, /ORDER BY r\.business_date DESC,r\.id DESC LIMIT \? OFFSET \?/);
  assert.doesNotMatch(source, /\bINSERT\s+INTO|\bUPDATE\s+\w+\s+SET|\bDELETE\s+FROM|mutatePurchasing|mutateSettlements/);
  assert.match(source, /if \(canReadFinancial\)/); assert.match(source, /settlementPaidSql/); assert.match(source, /settlementCreditSql/);
});
