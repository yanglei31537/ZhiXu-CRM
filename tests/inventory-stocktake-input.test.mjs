import test from "node:test";
import assert from "node:assert/strict";
import "../scripts/validation-typescript-loader.mjs";
const { parseStocktake, stocktakeDecimal, stocktakeScaled, stocktakeText } = await import("../lib/inventory-stocktake-input.ts");
const base = { companyId: 1, requestId: "stocktake-validation-0001", reason: "完整盘点复核说明" };
test("stocktake create accepts optional custom fields, including false, without allowing draft line injection", () => {
  const create = { ...base, action: "create", warehouseId: 3 };
  assert.equal(parseStocktake(create).documentCustomValues, undefined);
  assert.equal(parseStocktake({ ...create, documentCustomValues: { checked: false } }).documentCustomValues.checked, false);
  assert.throws(() => parseStocktake({ ...create, documentCustomValues: ["invalid"] }));
  assert.throws(() => parseStocktake({ ...create, lines: [] }));
});
const save = extra => ({ ...base, action: "save", id: 1, revision: 2, lines: [{ id: 3, countedQuantity: null }], ...extra });

test("stocktake decimals support actual balance precision with no float, exponent or truncation", () => {
  assert.equal(stocktakeDecimal("99999999999999.000001", "quantity"), "99999999999999.000001");
  assert.equal(stocktakeDecimal("0002.500000", "quantity"), "2.5");
  assert.equal(stocktakeDecimal("-0.000000", "quantity", true), "0");
  for (const v of [1.25, "1e3", "1.0000001", "100000000000000", "NaN", "-1", undefined, "", " ", "+1", "1,000", ".5", "1.", Number.MAX_SAFE_INTEGER + 1, Infinity, null, []]) assert.throws(() => stocktakeDecimal(v, "quantity"), e => Boolean(e.fieldErrors.quantity));
  assert.equal(stocktakeText(stocktakeScaled("0.000001") * stocktakeScaled("0.000001"), 12), "0.000000000001");
  assert.equal(stocktakeText(stocktakeScaled("99999999999999.000001") - stocktakeScaled("99999999999999")), "0.000001");
  assert.equal(stocktakeText(stocktakeScaled("10.125") * stocktakeScaled("2.345678"), 12), "23.74998975");
  assert.equal(stocktakeText(stocktakeScaled("-1.25") * stocktakeScaled("2.5"), 12), "-3.125");
});
test("unrecorded physical count remains null; explicit zero remains zero", () => {
  assert.equal(parseStocktake(save()).lines[0].countedQuantity, null);
  assert.equal(parseStocktake(save({ lines: [{ id: 3, countedQuantity: "0.000000" }] })).lines[0].countedQuantity, "0");
  assert.throws(() => parseStocktake(save({ lines: [{ id: 3 }] })), e => Boolean(e.fieldErrors["lines.0.countedQuantity"]));
});
test("stocktake enforces full list bound and identity uniqueness without truncating", () => {
  assert.equal(parseStocktake(save({ lines: Array.from({ length: 500 }, (_, i) => ({ id: i + 1, countedQuantity: null })) })).lines.length, 500);
  assert.throws(() => parseStocktake(save({ lines: Array.from({ length: 501 }, (_, i) => ({ id: i + 1, countedQuantity: null })) })));
  assert.throws(() => parseStocktake(save({ lines: [{ id: 3, countedQuantity: null }, { id: 3, countedQuantity: "0" }] })));
});
test("stocktake action payload cannot supply trusted baseline, status, source or arbitrary adjustment", () => {
  for (const field of ["baseline", "bookQuantity", "status", "documentId", "warehouseId", "quantityDelta", "context"]) assert.throws(() => parseStocktake(save({ [field]: 1 })));
  for (const action of ["reverse", "delete", "invented"]) assert.throws(() => parseStocktake({ ...base, action, id: 1, revision: 1 }));
  for (const field of ["bookQuantity", "averageCost", "reservedQuantity", "documentLineId"]) assert.throws(() => parseStocktake(save({ lines: [{ id: 3, countedQuantity: "1", [field]: "1" }] })));
});
test("new discoveries preserve explicit zero-cost evidence and custom values without supplying a baseline", () => {
  const parsed = parseStocktake(save({ documentCustomValues: { reviewer: "甲" }, lines: [{ productId: 7, batchNumber: " FOUND-1 ", countedQuantity: "1.250000", unitCost: "0", zeroCostReason: "确认赠品无成本", reason: "盘点新增发现", customValues: { counter: "乙" } }] }));
  assert.equal(parsed.lines[0].id, null); assert.equal(parsed.lines[0].productId, 7); assert.equal(parsed.lines[0].batchNumber, "FOUND-1");
  assert.equal(parsed.lines[0].countedQuantity, "1.25"); assert.equal(parsed.lines[0].unitCost, "0"); assert.equal(parsed.lines[0].zeroCostReason, "确认赠品无成本");
  assert.deepEqual(parsed.documentCustomValues, { reviewer: "甲" }); assert.deepEqual(parsed.lines[0].customValues, { counter: "乙" });
});
test("approval requires explicit real calendar date and rejects future dates", () => {
  for (const businessDate of ["2026-02-30", "2099-01-01", "", undefined]) assert.throws(() => parseStocktake({ ...base, action: "approve", id: 1, revision: 1, businessDate }));
});
test("durable request identity, reason and revision are required for each mutation", () => {
  for (const requestId of [undefined, "short", "bad request key", "x".repeat(121)]) assert.throws(() => parseStocktake(save({ requestId })));
  assert.throws(() => parseStocktake(save({ reason: "短" })));
  for (const revision of [0, -1, 1.5, undefined]) assert.throws(() => parseStocktake(save({ revision })));
});
