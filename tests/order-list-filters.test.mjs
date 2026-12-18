import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const route = await readFile(new URL("../app/api/orders/route.ts", import.meta.url), "utf8");
const service = await readFile(new URL("../lib/order-list-service.ts", import.meta.url), "utf8");
await import("../scripts/validation-typescript-loader.mjs");
const { parseOrderListQuery } = await import("../lib/order-list-service.ts");

test("optional order date filters never bind an empty string as a PostgreSQL date", () => {
  assert.match(service, /if \(input\.dateFrom\) \{ filters\.push\("o\.order_date>=\?"\); bindings\.push\(input\.dateFrom\); \}/);
  assert.match(service, /if \(input\.dateTo\) \{ filters\.push\("o\.order_date<=\?"\); bindings\.push\(input\.dateTo\); \}/);
  assert.doesNotMatch(service, /\?='' OR o\.order_date/);
  assert.match(service, /filters = \["o\.company_id=\?"\]/,
    "every dynamically assembled order list must retain the authorized company boundary");
  assert.match(service, /JOIN customers c ON c\.id=o\.customer_id AND c\.company_id=o\.company_id/);
  assert.match(route, /requireCompanyPermission\(request, companyId, "orders\.read"\)/);
  assert.match(route, /getOrderList\(await ensureDatabase\(\), companyId, params\)/);
});

test("order filters have bounded paging, strict dates and an explicit parameter whitelist", () => {
  const defaults = parseOrderListQuery(new URLSearchParams("companyId=1"));
  assert.equal(defaults.page, 1); assert.equal(defaults.pageSize, 20);
  const input = parseOrderListQuery(new URLSearchParams("companyId=1&page=4&pageSize=200&status=exception&dateFrom=2010-01-01&dateTo=2020-12-31&customerId=2"));
  assert.equal(input.status, "exception"); assert.equal(input.page, 4); assert.equal(input.customerId, 2);
  for (const query of ["page=0", "pageSize=201", "page=1&page=2", "status=unknown", "dateFrom=2024-02-30", "dateFrom=2020-01-02&dateTo=2020-01-01", "customerId=1e3", "q=" + "a".repeat(121), "sort=amount", "pending_invoice=1&status=stored"]) {
    assert.throws(() => parseOrderListQuery(new URLSearchParams(query)), { status: 400 }, query);
  }
});

test("order pages use stable historical sorting and only fetch current page item IDs", () => {
  assert.match(service, /ORDER BY o\.order_date DESC,o\.id DESC LIMIT \? OFFSET \?/);
  assert.match(service, /WHERE i\.company_id=\? AND i\.order_id IN/);
  assert.match(service, /REPEATABLE READ, READ ONLY/);
  assert.match(service, /WITH RECURSIVE unit_path/);
  assert.match(service, /truncated: total > orderResult\.results\.length/);
});

test("history indexes match company, customer and status equality prefixes before date ordering", async () => {
  const migration = await readFile(new URL("../drizzle-postgres/0044_order_history_indexes.sql", import.meta.url), "utf8");
  assert.match(migration, /CREATE INDEX orders_company_date_id_idx ON orders\(company_id,order_date DESC,id DESC\)/);
  assert.match(migration, /CREATE INDEX orders_company_customer_date_id_idx ON orders\(company_id,customer_id,order_date DESC,id DESC\)/);
  assert.match(migration, /CREATE INDEX orders_company_status_date_id_idx ON orders\(company_id,status,order_date DESC,id DESC\)/);
  assert.doesNotMatch(migration, /DROP INDEX|DELETE|UPDATE|TRUNCATE/);
});
