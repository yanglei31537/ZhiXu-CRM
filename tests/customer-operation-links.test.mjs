import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const { parseOperationsExport } = await import("../lib/operations-export.ts");

test("operational deep links retain request keys, open exact details and expose customer filtering", async () => {
  for (const page of ["SalesFulfillmentPage", "ReturnsPage", "SettlementsPage"]) {
    const text = await readFile(new URL(`../app/components/${page}.tsx`, import.meta.url), "utf8");
    const detailType = text.match(/detailTarget\?: \{ ([^}]+) \}/)?.[1];
    const expected = ["id?: number", "customerId?: number", "requestKey?: string | number"];
    if (page === "SettlementsPage") {
      expected.push("accountId?: number", "paymentId?: number", "sourceType?: SourceType", "sourceId?: number");
      assert.match(text, /targetSourceType = detailTarget\?\.sourceType, targetSourceId = detailTarget\?\.sourceId/);
      assert.match(text, /targetSourceScope\(\{ sourceType: targetSourceType, sourceId: targetSourceId \}, view\)/);
    }
    assert.deepEqual(detailType?.split("; ").sort(), expected.sort(), page);
    assert.match(text, /if \(targetId\) void openDetail\(targetId, targetCustomer\)/);
    assert.match(text, /targetRequestKey, openDetail/);
    assert.match(text, /params\.set\("customerId", String\(customerFilter\)\)/);
    assert.match(text, /customerId: customerFilter \?\? undefined/);
    assert.match(text, /清除客户筛选/);
  }
});

test("switching to supplier or account categories clears customer-only scope", async () => {
  const returns = await readFile(new URL("../app/components/ReturnsPage.tsx", import.meta.url), "utf8");
  const settlements = await readFile(new URL("../app/components/SettlementsPage.tsx", import.meta.url), "utf8");
  assert.match(returns, /if \(value !== "sales_return"\) setCustomerFilter\(null\)/);
  assert.match(settlements, /if \(next !== "receivable"\) setCustomerFilter\(null\)/);
});

test("customer exports cannot silently become supplier exports", () => {
  const base = { companyId: 1, customerId: 20, format: "summary" };
  assert.equal(parseOperationsExport({ ...base, module: "returns" }).kind, "sales_return");
  assert.equal(parseOperationsExport({ ...base, module: "settlements" }).direction, "receivable");
  assert.equal(parseOperationsExport({ ...base, module: "sales-fulfillment" }).customerId, 20);
  for (const options of [{ module: "purchasing" }, { module: "returns", kind: "purchase_return" }, { module: "settlements", direction: "payable" }]) {
    assert.throws(() => parseOperationsExport({ ...base, ...options }), error => error.code === "customer_filter_incompatible");
  }
  for (const customerId of [0, -1, 1.5, "invalid"]) assert.throws(() => parseOperationsExport({ ...base, module: "returns", customerId }));
});

test("shipment Customer360 target is a source order ID", async () => {
  const source = await readFile(new URL("../lib/customer-overview-service.ts", import.meta.url), "utf8");
  assert.match(source, /target\("sales", undefined, Number\(row\.order_id\)\)/);
});
