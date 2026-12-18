import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { buildHistoricalOrderGroups, historicalDecimal, historicalSum } = await import("../lib/historical-order-migration-input.ts");

const policy = { currency: "CNY", priceBasis: "tax_inclusive", today: "2026-11-06" };
const source = (id, values = {}, extra = {}) => ({
  id, revision: 1, entityType: "order_item", fileId: `FILE-${id}`, fileName: "历史来源.xlsx", sourceDocumentId: `DOC-${id}`,
  sourceSheet: "明细", sourceRowNumber: 8, customValues: {}, decision: "create", sourceHash: "a".repeat(64), hasResult: false,
  normalized: { externalOrderKey: "stable-key", orderNumber: "2016销售001", externalLineKey: String(id), customerCode: "C01", departmentCode: "D01", orderDate: "2016-02-29", status: "completed", invoiceStatus: "issued", paymentStatus: "partial", productCode: "00000001", productName: "原始商品名称", quantity: "1", unit: "个", unitPrice: "113", amountExcludingTax: "100", taxAmount: "13", amountIncludingTax: "113", taxRate: "0.13", ...values }, ...extra,
});
const build = rows => buildHistoricalOrderGroups(rows, policy)[0].group;

test("blank external line key explicitly falls back to source lineNumber without substituting physical row", () => {
  const g = build([source(999, { externalLineKey: "", lineNumber: "0007" })]);
  assert.equal(g.state, "ready"); assert.equal(g.lines[0].externalLineKey, "0007");
  assert.equal(g.lines[0].sourceRowNumber, 8); assert.equal(g.lines[0].recordId, 999);
});
test("separate external order and line identities never collide through slash concatenation", () => {
  const groups = buildHistoricalOrderGroups([source(1, { externalOrderKey: "A/B", externalLineKey: "C" }), source(2, { externalOrderKey: "A", externalLineKey: "B/C" })], policy);
  assert.equal(groups.length, 2); assert.ok(groups.every(x => x.group.state === "ready"));
});
test("header and explicit line state conflicts block instead of first-row preference", () => {
  const head = source(1, { status: "stored" }, { entityType: "order" });
  const g = build([head, source(2)]);
  assert.equal(g.state, "blocked"); assert.ok(g.issues.some(i => i.code === "historical_header_state_conflict"));
});
test("ambiguous mapping blocks even explicitly retained normalized values", () => {
  const g = build([source(1, {}, { mappingNeedsReview: true })]);
  assert.ok(g.issues.some(i => i.code === "migration_mapping_direction_review")); assert.equal(g.state, "blocked");
});
test("both legitimate inclusive-tax and net-tax cent rounding preserve source amounts", () => {
  const g = build([source(1, { unitPrice: "0.05", amountExcludingTax: "0.04", taxAmount: "0.01", amountIncludingTax: "0.05", taxRate: "0.13" })]);
  assert.equal(g.state, "ready", JSON.stringify(g.issues)); assert.equal(g.taxAmount, "0.01");
});
test("fixed-point money has no floating-point accumulation and never silently trims source precision", () => {
  assert.equal(historicalDecimal(1.25, 4, "数量"), "1.2500");
  assert.throws(() => historicalDecimal("1.00001", 4, "数量")); assert.throws(() => historicalDecimal("0.001", 2, "金额"));
  assert.deepEqual(historicalSum([{ amountExcludingTax: "0.10", taxAmount: "0.02", amountIncludingTax: "0.12" }, { amountExcludingTax: "0.20", taxAmount: "0.03", amountIncludingTax: "0.23" }]), { amountExcludingTax: "0.30", taxAmount: "0.05", amountIncludingTax: "0.35" });
});
test("missing source monetary facts, missing dates, negative returns and foreign currency stay blocked", () => {
  for (const changes of [{ taxAmount: "" }, { orderDate: "" }, { quantity: "-1" }, { currency: "USD" }, { priceBasis: "tax_exclusive" }, { status: "" }, { unit: "" }]) assert.equal(build([source(1, changes)]).state, "blocked", JSON.stringify(changes));
});
test("source file and duplicate physical coordinates in different sheets remain explicit", () => {
  const g = build([source(1), source(2, {}, { sourceSheet: "另一个表" })]);
  assert.equal(g.state, "ready"); assert.equal(g.sourceRecords.length, 2);
  assert.deepEqual(g.sourceRecords.map(r => [r.sourceSheet, r.sourceRowNumber, r.fileName]), [["明细",8,"历史来源.xlsx"],["另一个表",8,"历史来源.xlsx"]]);
});
