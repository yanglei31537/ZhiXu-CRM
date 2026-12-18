import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "../scripts/validation-typescript-loader.mjs";
const { parseOrderExport } = await import("../lib/order-export-service.ts");

test("order export accepts the same bounded filter vocabulary but not pagination or arbitrary SQL controls", () => {
  const input = parseOrderExport({ companyId: 1, status: "exception", q: "历史采购", includeCancelled: true, dateFrom: "2010-01-01", customerId: 2 });
  assert.equal(input.companyId, 1); assert.equal(input.params.get("includeCancelled"), "1");
  assert.equal(input.params.get("status"), "exception"); assert.equal(input.params.get("customerId"), "2");
  for (const payload of [{ companyId: 1, page: 2 }, { companyId: 1, pageSize: 200 }, { companyId: 1, status: "unknown" }, { companyId: 1, q: ["not", "text"] }, { companyId: 1, dateFrom: "2020-02-30" }]) assert.throws(() => parseOrderExport(payload));
});

test("order export shares list filtering and rejects truncation while auditing and neutralizing spreadsheet formulas", async () => {
  const [route, exporter, listing] = await Promise.all(["app/api/orders/export/route.ts", "lib/order-export-service.ts", "lib/order-list-service.ts"].map(path => readFile(new URL(`../${path}`, import.meta.url), "utf8")));
  assert.match(route, /requireMutationOrigin\(request\)/);
  assert.match(route, /requireCompanyPermission\(request, input\.companyId, "reports\.export"\)/);
  assert.match(route, /requireCompanyPermission\(request, input\.companyId, "orders\.read"\)/);
  assert.match(exporter, /getOrderList\(db, companyId, params, \{ exportAll: true \}\)/);
  assert.match(exporter, /\\uFEFF/); assert.match(exporter, /cells\.map\(value => csvCell/);
  assert.match(exporter, /INSERT INTO audit_logs/);
  assert.match(listing, /options\.exportAll && total > 5000/);
  assert.match(exporter, /bytes > 8 \* 1024 \* 1024/);
});
