import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { matchOrgUnitWithinCustomer, reconcileExtractionRows } from "../lib/order-extraction-reconcile.ts";

const detail = (rowKey, rowNumber, amountIncludingTax, extra = {}) => ({
  rowKey, rowNumber, rowType: "detail", amountIncludingTax, ...extra,
});

test("source subtotals and grand totals reconcile but never become ledger amounts", () => {
  const result = reconcileExtractionRows([
    detail("row-1", 1, 100),
    detail("row-2", 2, 200),
    { rowKey: "row-3", rowNumber: 3, rowType: "subtotal", amountIncludingTax: 300 },
    { rowKey: "row-4", rowNumber: 4, rowType: "grand_total", amountIncludingTax: 300 },
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.detailCount, 2);
  assert.equal(result.detailAmount, 300, "only detail rows may be posted");
  assert.equal(result.controlAmount, 600, "control rows remain visible for reconciliation only");
});

test("money reconciliation accepts 0.01 and rejects 0.02 differences", () => {
  const withinTolerance = reconcileExtractionRows([
    detail("row-1", 1, 100),
    detail("row-2", 2, 200),
    { rowKey: "row-3", rowNumber: 3, rowType: "grand_total", amountIncludingTax: 300.01 },
  ]);
  const outsideTolerance = reconcileExtractionRows([
    detail("row-1", 1, 100),
    detail("row-2", 2, 200),
    { rowKey: "row-3", rowNumber: 3, rowType: "grand_total", amountIncludingTax: 300.02 },
  ]);
  assert.equal(withinTolerance.ok, true);
  assert.equal(outsideTolerance.ok, false);
  assert.equal(outsideTolerance.issues[0]?.code, "grand_total_mismatch");
});

test("duplicate source row keys are rejected before posting", () => {
  const result = reconcileExtractionRows([detail("same", 1, 100), detail("same", 2, 100)]);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some(issue => issue.code === "duplicate_row_key"));
});

test("same-name departments never cross purchasing-entity boundaries", () => {
  const candidates = [
    { id: 10, companyId: 1, customerGroupId: 7, customerId: 101, name: "采购部", status: "active" },
    { id: 20, companyId: 1, customerGroupId: 7, customerId: 202, name: "采购部", status: "active" },
  ];
  const first = matchOrgUnitWithinCustomer(candidates, { companyId: 1, customerGroupId: 7, customerId: 101, name: "采购部" });
  const second = matchOrgUnitWithinCustomer(candidates, { companyId: 1, customerGroupId: 7, customerId: 202, name: "采购部" });
  assert.equal(first.kind, "matched");
  assert.equal(first.kind === "matched" ? first.unit.id : 0, 10);
  assert.equal(second.kind, "matched");
  assert.equal(second.kind === "matched" ? second.unit.id : 0, 20);
});

test("v2 extraction contract fixes row types, stable row keys and a 200 row ceiling", async () => {
  const extractor = await readFile(new URL("../lib/order-extractor.ts", import.meta.url), "utf8");
  assert.match(extractor, /ORDER_EXTRACTION_MAX_ROWS = 200/);
  assert.match(extractor, /rowType 只能是 detail、subtotal、grand_total/);
  assert.match(extractor, /rowKey: `row-\$\{rowNumber\}`/);
  assert.match(extractor, /没有可入账的 detail 明细行/);
  assert.match(extractor, /allowTopLevelEntityDefaults = record\.documentType === "single_order" \|\| record\.rows\.length === 1/);
  assert.match(extractor, /不得用总表抬头税号代替其他采购主体/);
});
