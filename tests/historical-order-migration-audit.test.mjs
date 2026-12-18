import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

// Deliberately isolated domain audit: no database, cloud AI, or user records.
function loadDomain(relativePath, dependencies = {}) {
  const exports = {};
  const source = readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  vm.runInNewContext(code, { exports, Date, Intl, Map, Set, BigInt, Number,
    require(name) { assert.ok(Object.hasOwn(dependencies, name), `Unexpected domain dependency: ${name}`); return dependencies[name]; },
  });
  return exports;
}
const dates = loadDomain("lib/business-date.ts");
const domain = loadDomain("lib/historical-order-migration-input.ts", { "./business-date": dates });
const options = { currency: "CNY", priceBasis: "tax_inclusive", today: "2026-11-06" };
function line(id = 1, normalized = {}) {
  return { id, revision: 1, entityType: "order_item", fileId: "FILE-1", sourceDocumentId: "SOURCE-1", sourceSheet: "销售", sourceRowNumber: id + 1,
    customValues: {}, decision: "create", sourceHash: `source-${id}`, hasResult: false,
    normalized: { externalOrderKey: "SRC-2016-001", externalLineKey: String(id), orderNumber: "SO-2016-001", orderDate: "2016-01-02", customerCode: "C001", departmentCode: "A", productCode: "P001", productName: "螺丝", specification: "M3", unit: "件", quantity: "1", unitPrice: "1.13", taxRate: "0.13", amountExcludingTax: "1.00", taxAmount: "0.13", amountIncludingTax: "1.13", status: "completed", invoiceStatus: "issued", paymentStatus: "paid", ...normalized } };
}
const groups = (records, overrides = {}) => domain.buildHistoricalOrderGroups(records, { ...options, ...overrides });
const issue = (result, code) => result.group.issues.some(item => item.code === code);

test("historical domain preserves exact cents across a 5000-line source order", () => {
  const [result] = groups(Array.from({ length: 5000 }, (_, i) => line(i + 1)));
  assert.equal(result.group.state, "ready");
  assert.equal(result.group.amountExcludingTax, "5000.00");
  assert.equal(result.group.taxAmount, "650.00");
  assert.equal(result.group.amountIncludingTax, "5650.00");
  assert.equal(result.group.lineCount, 5000);
  assert.equal(result.lines[0].unitPrice, "1.1300");
});

test("unsupported decimal precision and unsafe numeric monetary cells are blocked rather than rounded", () => {
  for (const [field, value] of [["quantity", "1.00001"], ["unitPrice", "1.13001"], ["taxRate", "0.1300001"], ["taxAmount", "0.131"], ["amountIncludingTax", 999999999999.9999], ["quantity", -1], ["quantity", "1e2"]]) {
    const [result] = groups([line(1, { [field]: value })]);
    assert.equal(result.group.state, "blocked", `${field}=${value}`);
    assert.ok(issue(result, "historical_line_invalid"));
  }
  assert.equal(domain.historicalDecimal("999999999999.99", 2, "金额"), "999999999999.99");
});

test("source money and price disagreements block without rewriting source values", () => {
  for (const [values, code] of [
    [{ amountIncludingTax: "1.14" }, "historical_amount_mismatch"],
    [{ unitPrice: "1.14" }, "historical_price_mismatch"],
    [{ taxRate: "0.12" }, "historical_tax_mismatch"],
  ]) {
    const [result] = groups([line(1, values)]);
    assert.equal(result.group.state, "blocked"); assert.ok(issue(result, code));
    for (const field of Object.keys(values)) assert.equal(Number(result.lines[0][field]), Number(values[field]));
  }
});

test("old business dates and Excel 1900/1904 source metadata survive without using migration date", () => {
  for (const [date, system, expected] of [[42006, "1900", "2015-01-02"], [40544, "1904", "2015-01-02"], ["2010-07-21", undefined, "2010-07-21"]]) {
    const row = { ...line(1, { orderDate: date }), excelDateSystem: system };
    const [result] = groups([row]); assert.equal(result.group.state, "ready"); assert.equal(result.group.businessDate, expected);
  }
  for (const date of [42006, "", "2026-11-07", "2025-02-29", "01/02/2016"]) {
    const [result] = groups([line(1, { orderDate: date })]); assert.ok(issue(result, "historical_order_date_invalid"));
  }
});

test("a source order never silently merges different dates, duplicate keys, or intentionally skipped lines", () => {
  const cases = [
    [[line(1), line(2, { orderDate: "2016-01-03" })], "historical_order_date_conflict"],
    [[line(1), line(2, { externalLineKey: "1" })], "historical_order_duplicate_line"],
    [[line(1), { ...line(2), decision: "skip" }], "historical_order_incomplete"],
    [[line(1), { ...line(2), decision: "reuse" }], "historical_order_incomplete"],
  ];
  for (const [rows, code] of cases) { const [result] = groups(rows); assert.ok(issue(result, code), code); assert.equal(result.group.state, "blocked"); }
});

test("header totals and declared source line counts prevent partial-source acceptance", () => {
  const header = { ...line(20), entityType: "order", normalized: { externalOrderKey: "SRC-2016-001", orderNumber: "SO-2016-001", orderDate: "2016-01-02", sourceLineCount: "2", amountExcludingTax: "2.00", taxAmount: "0.26", amountIncludingTax: "2.26" } };
  const [partial] = groups([header, line(1)]); assert.ok(issue(partial, "historical_line_count_mismatch")); assert.ok(issue(partial, "historical_header_amount_mismatch"));
  const [whole] = groups([header, line(1), line(2)]); assert.equal(whole.group.state, "ready");
});

test("currency and price basis require explicit confirmation and cannot override contrary source evidence", () => {
  for (const override of [{ currency: "" }, { currency: "USD" }, { priceBasis: "" }, { priceBasis: "tax_exclusive" }]) assert.equal(groups([line()], override)[0].group.state, "blocked");
  for (const fields of [{ currency: "USD" }, { priceBasis: "tax_exclusive" }]) assert.ok(issue(groups([line(1, fields)])[0], "historical_source_basis_mismatch"));
});

test("line-only source tables keep the actual printed order number separate from the stable source identity", () => {
  const [result] = groups([line(1), line(2)]);
  assert.equal(result.group.externalOrderKey, "SRC-2016-001");
  assert.equal(result.group.sourceOrderNumber, "SO-2016-001");
});

test("same stable source identity with contradictory printed order numbers must be reviewed", () => {
  const [result] = groups([line(1), line(2, { orderNumber: "SO-2016-002" })]);
  assert.equal(result.group.state, "blocked");
  assert.ok(result.group.issues.some(item => item.field === "orderNumber"));
});

test("unsafe numeric source identifiers are rejected before becoming rounded external identities", () => {
  for (const field of ["externalOrderKey", "externalLineKey", "orderNumber", "customerCode", "productCode"]) {
    const [result] = groups([line(1, { [field]: 9007199254740992 })]);
    assert.equal(result.group.state, "blocked", field);
  }
});
