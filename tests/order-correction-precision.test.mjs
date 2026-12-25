import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as math from "../lib/order-correction-math.ts";

const routeSource = readFileSync(new URL("../app/api/orders/[id]/route.ts", import.meta.url), "utf8");
function routeHarness(dependencies = {}) {
  const exports = {}, mocks = {
    "../../../../lib/order-credit": {},
    "../../../../lib/sales-reservation-order-guard": { assertOrderReservationEditable: async () => {} },
    "../../../../db/runtime": {}, "../../../../lib/auth": {}, "../../../../lib/business-date": {},
    "../../../../lib/customer-organization": {}, "../../../../lib/secrets": {}, "../../../../lib/order-migration-provenance": {}, "../../../../lib/order-item-history": {}, "../../../../lib/order-correction-math": math, ...dependencies,
  };
  vm.runInNewContext(ts.transpileModule(`${routeSource}\nexports.privateHelpers = {parseOrderItemCorrections, reconcileOrderItemCorrections, summarizeOrderItems, orderItemSnapshot, readOrderCorrectionRequest, uniformItemTaxRate, sameOrderItems};`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, Request, Response, Buffer, TextDecoder, BigInt, require(name) { assert.ok(Object.hasOwn(mocks, name), name); return mocks[name]; } });
  return exports;
}
const { privateHelpers: helpers } = routeHarness();
const raw = (id = 1, extras = {}) => ({ id, line_number: id, product_id: null, product_code: "P1", product_name: "商品", specification: "M3", quantity: "1.0000", unit: "件", unit_price: "123456789.0100", amount_excluding_tax: "123456789.01", tax_amount: "0.00", amount_including_tax: "123456789.01", tax_rate: "0.000000", source_document_id: null, source_row_number: null, ...extras });
const submitted = item => ({ id: item.id, productCode: item.product_code, productName: item.product_name, specification: item.specification, quantity: item.quantity, unit: item.unit, unitPrice: item.unit_price, amountIncludingTax: item.amount_including_tax, taxRate: item.tax_rate });
const plain = value => JSON.parse(JSON.stringify(value));

test("unchanged rows compare values rather than object key insertion order", () => {
  const original = raw(), before = helpers.orderItemSnapshot(original);
  const corrected = helpers.reconcileOrderItemCorrections([original], helpers.parseOrderItemCorrections([submitted(original)]));
  assert.notEqual(JSON.stringify(before), JSON.stringify(corrected[0]));
  assert.equal(helpers.sameOrderItems([before], corrected), true);
  assert.equal(helpers.sameOrderItems([before], [{ ...corrected[0], specification: "different" }]), false);
  assert.equal(helpers.sameOrderItems([before], []), false);
});

test("5000 source monetary lines accumulate exact cents without the old four-cent drift", () => {
  const items = Array.from({ length: 5000 }, (_, i) => helpers.orderItemSnapshot(raw(i + 1)));
  assert.deepEqual(plain(helpers.summarizeOrderItems(items)), { amountExcludingTax: "617283945050.00", taxAmount: "0.00", amountIncludingTax: "617283945050.00", taxRate: "0.000000" });
  assert.equal(items[0].unitPrice, "123456789.0100");
});

test("quantity and unit price keep four decimal places as text; inputs are never silently rounded", () => {
  assert.equal(math.orderCorrectionDecimal("999999999999.9999", 4, "数量"), "999999999999.9999");
  assert.equal(helpers.orderItemSnapshot(raw(1, { quantity: "999999999999.9999" })).quantity, "999999999999.9999");
  for (const [value, scale] of [["1.00001", 4], ["1.001", 2], ["0.1300001", 6], ["1e2", 4], [Infinity, 4], [null, 2], [true, 2], ["-1", 2], [999999999999.9999, 4]]) assert.throws(() => math.orderCorrectionDecimal(value, scale, "数值"), math.OrderCorrectionInputError);
});

test("client and server use exact half-up calculation for changed amounts and preserve free lines", () => {
  assert.deepEqual(math.orderCorrectionLineAmounts("1", "1.005", "0"), { quantity: "1.0000", unitPrice: "1.0050", taxRate: "0.000000", amountIncludingTax: "1.01", amountExcludingTax: "1.01", taxAmount: "0.00" });
  assert.deepEqual(math.orderCorrectionTaxSplit("226.00", "0.13"), { amountExcludingTax: "200.00", taxAmount: "26.00" });
  assert.equal(math.orderCorrectionLineAmounts("2", "0", "0.13").amountIncludingTax, "0.00");
  assert.throws(() => math.orderCorrectionLineAmounts("0", "1", "0"));
  assert.throws(() => math.orderCorrectionLineAmounts("999999999999", "999999999999", "0"));
  assert.throws(() => math.orderCorrectionTaxSplit("100", "1.01"));
});

test("descriptive corrections preserve balanced source net/tax even when its original split differs from current calculation", () => {
  const source = raw(1, { unit_price: "0.0300", amount_excluding_tax: "0.02", tax_amount: "0.01", amount_including_tax: "0.03", tax_rate: "0.130000" });
  const parsed = helpers.parseOrderItemCorrections([{ ...submitted(source), productName: "只修名称" }]);
  assert.equal(parsed[0].taxAmount, "0.00");
  const reconciled = helpers.reconcileOrderItemCorrections([source], parsed);
  assert.equal(reconciled[0].amountExcludingTax, "0.02"); assert.equal(reconciled[0].taxAmount, "0.01");
  const changed = helpers.reconcileOrderItemCorrections([source], helpers.parseOrderItemCorrections([{ ...submitted(source), amountIncludingTax: "0.04" }]));
  assert.equal(changed[0].amountExcludingTax, "0.04"); assert.equal(changed[0].taxAmount, "0.00");
});

test("5000 existing rows are editable but 5001, repeated identities, additions and deletions are rejected", () => {
  const records = Array.from({ length: 5000 }, (_, i) => raw(i + 1));
  const parsed = helpers.parseOrderItemCorrections(records.map(submitted)); assert.equal(parsed.length, 5000);
  assert.equal(helpers.reconcileOrderItemCorrections(records, parsed).length, 5000);
  assert.throws(() => helpers.parseOrderItemCorrections([...records, raw(5001)].map(submitted)), /5000/);
  assert.equal(helpers.parseOrderItemCorrections([submitted(raw(1)), submitted(raw(1))]), false);
  assert.equal(helpers.reconcileOrderItemCorrections([raw(1), raw(2)], parsed.slice(0, 1)), false);
  assert.equal(helpers.reconcileOrderItemCorrections([raw(7)], parsed.slice(0, 1)), false);
});

test("exact totals reject overflow, unbalanced money and different rates instead of hiding source problems", () => {
  assert.throws(() => math.orderCorrectionTotals([helpers.orderItemSnapshot(raw(1, { amount_excluding_tax: "999999999999.99", amount_including_tax: "999999999999.99" })), helpers.orderItemSnapshot(raw(2))]), /合计超过/);
  assert.throws(() => math.orderCorrectionTotals([{ amountExcludingTax: "1", taxAmount: "0.1", amountIncludingTax: "1", taxRate: "0.1" }]), /不等于/);
  assert.equal(helpers.uniformItemTaxRate([{ taxRate: "0.130000" }, { taxRate: "0.130001" }]), false);
});

test("bounded correction body validates real UTF8 bytes, including forged or missing Content-Length", async () => {
  const post = (body, headers = {}) => new Request("http://localhost/", { method: "PUT", headers, body });
  assert.deepEqual(plain(await helpers.readOrderCorrectionRequest(post('{"reason":"核对"}'))), { reason: "核对" });
  for (const body of ["{", "null", "[]", "true", new Uint8Array([0xff])]) await assert.rejects(() => helpers.readOrderCorrectionRequest(post(body)), error => error.status === 400);
  for (const headers of [{}, { "content-length": "0" }, { "content-length": "16777217" }]) await assert.rejects(() => helpers.readOrderCorrectionRequest(post("中".repeat(5600000), headers)), error => error.status === 413);
  await assert.rejects(() => helpers.readOrderCorrectionRequest(post("{}", { "content-length": "-1" })), error => error.status === 400);
});

test("PUT uses bounded reader and string SQL projections before snapshot comparison and persistence", () => {
  const put = routeSource.slice(routeSource.indexOf("export async function PUT"), routeSource.indexOf("export async function DELETE"));
  assert.match(put, /await readOrderCorrectionRequest\(request\)/); assert.doesNotMatch(put, /request\.json\(/);
  assert.equal((put.match(/quantity::text AS quantity/g) || []).length, 2);
  assert.equal((put.match(/amount_including_tax::text AS amount_including_tax/g) || []).length, 2);
  assert.match(put, /itemsChanged/); assert.match(put, /beforeItems, afterItems/);
});
