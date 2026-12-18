import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const { reservationQuantity, reservationUnits, reservationText, parseReservationMutation, allocateReservationConsumption } = await import("../lib/sales-stock-reservation-input.ts");
const reserve = { companyId: 1, action: "reserve_stock", requestId: "test-reserve-key", id: 2, revision: 1, warehouseId: 3, reason: "人工确认本单需要", lines: [{ orderItemId: 4, quantity: "1.250000", batchNumber: " A " }] };
test("quantity normalizes exact six decimals including fourteen integer digits", () => {
  assert.equal(reservationQuantity("99999999999999.999999"), "99999999999999.999999");
  assert.equal(reservationQuantity("0001.250000"), "1.25");
  assert.equal(reservationQuantity("0.000001"), "0.000001");
  assert.equal(reservationText(reservationUnits("12345678901234.123456")), "12345678901234.123456");
});
test("quantity rejects rounded numeric decimals and malformed zero/negative inputs", () => {
  for (const input of [1.25, 1e30, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, null, [], {}, "", "0", "-1", "1e3", "+1", ".5", "1.", "1.0000001", "100000000000000"]) {
    assert.throws(() => reservationQuantity(input), error => error.code === "invalid_reservation_quantity");
  }
});
test("reserve input retains explicit warehouse batch and reason with normalized quantity", () => {
  assert.deepEqual(parseReservationMutation(reserve, "reserve_stock"), { reason: reserve.reason, warehouseId: 3, lines: [{ id: 4, quantity: "1.25", batchNumber: "A" }] });
});
test("reserve cannot accept date, price, balance identity or source unit overrides", () => {
  for (const key of ["businessDate", "unitCost", "balanceId", "productId", "createdAt"]) assert.throws(() => parseReservationMutation({ ...reserve, [key]: "1" }, "reserve_stock"));
  for (const key of ["unit", "productId", "balanceId", "remainingQuantity", "unitCost"]) assert.throws(() => parseReservationMutation({ ...reserve, lines: [{ ...reserve.lines[0], [key]: "1" }] }, "reserve_stock"));
});
test("duplicate and excessive source rows are rejected rather than merged", () => {
  assert.throws(() => parseReservationMutation({ ...reserve, lines: [reserve.lines[0], reserve.lines[0]] }, "reserve_stock"), /同一来源/);
  assert.throws(() => parseReservationMutation({ ...reserve, lines: [] }, "reserve_stock"));
  assert.throws(() => parseReservationMutation({ ...reserve, lines: Array.from({ length: 101 }, (_, i) => ({ ...reserve.lines[0], orderItemId: i + 1 })) }, "reserve_stock"));
});
test("release requires original reservation identity and cannot dictate shipment source", () => {
  const release = { companyId: 1, action: "release_stock", requestId: "test-release-key", id: 2, revision: 1, reason: "订单需求发生变化", lines: [{ reservationId: 8, quantity: "0.000001" }] };
  assert.deepEqual(parseReservationMutation(release, "release_stock").lines, [{ id: 8, quantity: "0.000001", batchNumber: "" }]);
  assert.throws(() => parseReservationMutation({ ...release, warehouseId: 3 }, "release_stock"));
  assert.throws(() => parseReservationMutation({ ...release, lines: [{ ...release.lines[0], shipmentLineId: 5 }] }, "release_stock"));
});
test("identifiers are int4 and do not coerce booleans arrays or exponent strings", () => {
  for (const id of [true, [1], "1e2", 0, -1, 2_147_483_648]) assert.throws(() => parseReservationMutation({ ...reserve, warehouseId: id }, "reserve_stock"));
});
test("FIFO consumption uses exact original quantities and does not merge identity", () => {
  assert.deepEqual(allocateReservationConsumption([{ id: 2, remainingQuantity: "0.000001" }, { id: 9, remainingQuantity: "4.999999" }, { id: 10, remainingQuantity: "10" }], "5"), {
    events: [{ reservationId: 2, quantity: "0.000001" }, { reservationId: 9, quantity: "4.999999" }], consumedQuantity: "5", unreservedQuantity: "0",
  });
});
test("shipment excess beyond own allocation remains explicit free-stock demand", () => {
  assert.deepEqual(allocateReservationConsumption([{ id: 2, remainingQuantity: "1.2" }], "5"), { events: [{ reservationId: 2, quantity: "1.2" }], consumedQuantity: "1.2", unreservedQuantity: "3.8" });
  assert.deepEqual(allocateReservationConsumption([], "0.000001"), { events: [], consumedQuantity: "0", unreservedQuantity: "0.000001" });
});
