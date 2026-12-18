import assert from "node:assert/strict";
import test from "node:test";
import { calculateSalesLine, parseSalesOrderLines, sumSalesOrderLines } from "../lib/sales-order-lines.ts";

test("sales tax-inclusive prices use exact half-up cents", () => {
  assert.equal(calculateSalesLine("1", "1.005", "0").amountIncludingTax, 1.01);
  assert.equal(calculateSalesLine("3", "0.1", "0").amountIncludingTax, 0.3);
  assert.deepEqual(calculateSalesLine("2", "113", "0.13"), { quantity: 2, unitPrice: 113, taxRate: .13, amountIncludingTax: 226, amountExcludingTax: 200, taxAmount: 26 });
});
test("sales rejects false amounts, excessive precision, invalid catalog id and mixed taxes", () => {
  const row = { productId: 1, productName: "零件", quantity: "2", unitPrice: "113", taxRate: ".13" };
  for (const patch of [{ amountIncludingTax: "1" }, { productId: -1 }, { quantity: "0" }, { quantity: "1.00001" }, { taxRate: "0.06" }, { unitPrice: "1e20" }]) {
    assert.throws(() => parseSalesOrderLines([{ ...row, taxRate: "0.13", ...patch }], "0.13"), RangeError);
  }
});
test("sales preserves product relationship and sums rounded lines", () => {
  const lines = parseSalesOrderLines([{ productId: 7, productName: "零件", quantity: "1", unitPrice: "1.005" }, { productName: "服务", quantity: "1", unitPrice: "1.005" }], 0);
  assert.equal(lines[0].productId, 7);
  assert.equal(lines[1].productId, null);
  assert.deepEqual(sumSalesOrderLines(lines), { amountIncludingTax: 2.02, amountExcludingTax: 2.02, taxAmount: 0 });
  assert.deepEqual(parseSalesOrderLines(undefined, .13), []);
});
