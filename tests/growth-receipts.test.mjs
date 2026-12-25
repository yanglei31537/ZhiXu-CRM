import assert from "node:assert/strict";
import test from "node:test";
import { compareReceiptQuotes, conversionBlockedBy, displayTax, receiptSnapshot } from "../lib/quotation-receipts.ts";

test("conversion honors current-version replies without requiring a link", () => {
  for (const state of ["issued", "decline", "revise", "invalid", "unavailable"]) assert.ok(conversionBlockedBy(state));
  for (const state of ["pending", "revoked", "expired", "accept"]) assert.equal(conversionBlockedBy(state), "");
});

const line = { productCode: "P", productName: "商品", lineNumber: 1, specification: "A", unit: "件",
  quantity: "2.0000", unitPrice: "113.0000", amountExcludingTax: "200.00", taxRate: "0.130000", taxAmount: "26.00",
  amountIncludingTax: "226.00", notes: "内部行说明", productId: 10, customValues: { hidden: "secret" } };
const quote = { id: 5, revision: 3, quoteNumber: "QT-T", customerName: "客户", customerGroupName: "内部集团",
  orgUnitName: "部门", quoteDate: "2026-02-26", validUntil: "2026-03-01", status: "approved", createdBy: "业务员",
  approvedBy: "审核人", notes: "内部说明", customValues: { internal: 1 }, amountExcludingTax: "200.00",
  amountIncludingTax: "226.00", taxAmount: "26.00", lines: [line] };

test("customer snapshots use an explicit field list and opt-in notes", () => {
  const view = receiptSnapshot(quote, "报价公司", false);
  assert.deepEqual(Object.keys(view).sort(), ["seller", "customerName", "quoteNumber", "revision", "quoteDate",
    "validUntil", "notes", "amountExcludingTax", "taxAmount", "amountIncludingTax", "lines"].sort());
  assert.doesNotMatch(JSON.stringify(view), /内部|secret|customValues|productId|业务员|审核人|部门/);
  assert.equal(view.lines[0].unitPrice, "113.0000");
  assert.equal(view.amountIncludingTax, "226.00");
  const included = receiptSnapshot(quote, "报价公司", true);
  assert.equal(included.notes, quote.notes);
  assert.equal(included.lines[0].notes, line.notes);
});

test("version comparison separates terms, units, quantities, tax, price, additions and removals", () => {
  const after = { ...quote, notes: "新条款", validUntil: "2026-03-05", lines: [
    { ...line, unit: "箱", quantity: "3.0000", unitPrice: "112.5000", taxRate: "0.064000", notes: "新行条款" },
    { ...line, productCode: "NEW", lineNumber: 2 },
  ] };
  const before = { ...quote, lines: [line, { ...line, productCode: "OLD", lineNumber: 2 }] };
  const changes = compareReceiptQuotes(before, after);
  assert.deepEqual(changes.map(c => c.field), ["有效期", "报价条款 / 备注", "单位", "数量", "含税单价", "税率", "行条款 / 备注", "移除", "新增"]);
  assert.equal(changes.find(c => c.field === "税率").after, "6.4%");
  assert.equal(displayTax("0.000001"), "0.0001%");
  assert.equal(displayTax("1.000000"), "100%");
});

test("reordering duplicate product lines does not invent a price change", () => {
  const second = { ...line, lineNumber: 2, unitPrice: "114.0000" };
  const changes = compareReceiptQuotes({ ...quote, lines: [line, second] }, { ...quote, lines: [
    { ...second, lineNumber: 1 }, { ...line, lineNumber: 2 },
  ] });
  assert.deepEqual(changes.map(c => c.field), ["行号", "行号"]);
});
