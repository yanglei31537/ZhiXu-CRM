import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const { parseWarehouseLocationMutation: parse, WarehouseLocationError } = await import("../lib/warehouse-locations-input.ts");
const base = { companyId: 1, action: "create", requestId: "location-request-1", warehouseId: 2, parentId: null, kind: "zone", code: " zone-a ", name: "库区A", reason: "依据现场分区登记" };
test("location create normalizes code and keeps explicit root and master-only defaults", () => {
  assert.deepEqual(parse(base), { ...base, code: "ZONE-A", notes: "", sortOrder: 0, customValues: {} });
});
test("rack requires a parent; zone forbids parent; small-warehouse bins can be root", () => {
  assert.throws(() => parse({ ...base, kind: "rack" }), e => Boolean(e.fieldErrors.parentId));
  assert.throws(() => parse({ ...base, parentId: 3 }), e => Boolean(e.fieldErrors.parentId));
  assert.equal(parse({ ...base, kind: "bin" }).parentId, null);
  assert.equal(parse({ ...base, kind: "rack", parentId: "3" }).parentId, 3);
});
test("identifiers and sort positions reject unsafe coercions and out-of-range integers", () => {
  for (const value of [null, "", "1.1", true, [], {}, Infinity, 2147483648]) assert.throws(() => parse({ ...base, warehouseId: value }), WarehouseLocationError);
  for (const sortOrder of [-1, 1.25, 1000001, "", false]) assert.throws(() => parse({ ...base, sortOrder }), e => Boolean(e.fieldErrors.sortOrder));
  assert.equal(parse({ ...base, sortOrder: 1000000 }).sortOrder, 1000000);
});
test("bounded strings and operation reason report exact input fields", () => {
  for (const [field, value] of [["code", "中A"], ["code", "A B"], ["name", "\nN"], ["reason", "abc"], ["notes", "x".repeat(1001)], ["requestId", "short"]]) assert.throws(() => parse({ ...base, [field]: value }), e => Boolean(e.fieldErrors[field]));
  assert.equal(parse({ ...base, notes: "一行\n二行" }).notes, "一行\n二行");
});
test("identity and stock values cannot be injected into update or status actions", () => {
  const update = { companyId: 1, action: "update", requestId: "location-update", id: 3, revision: 1, parentId: null, code: "B", name: "新名称", reason: "现场名称调整" };
  assert.equal(parse(update).action, "update");
  for (const field of ["warehouseId", "kind", "quantity", "averageCost", "balanceId", "status"]) assert.throws(() => parse({ ...update, [field]: 1 }), e => e.code === "unexpected_fields");
  for (const action of ["archive", "restore"]) assert.deepEqual(parse({ companyId: 1, action, requestId: "status-request", id: 3, revision: 1, reason: "现场位置状态调整" }), { companyId: 1, action, requestId: "status-request", id: 3, revision: 1, reason: "现场位置状态调整" });
});
test("parent omission is distinct from explicit warehouse root and custom values are retained", () => {
  const { parentId, ...missing } = base; void parentId;
  assert.throws(() => parse(missing), e => Boolean(e.fieldErrors.parentId));
  const customValues = { material: "金属", capacity_label: 12, audited: true };
  assert.deepEqual(parse({ ...base, customValues }).customValues, customValues);
  assert.throws(() => parse({ ...base, customValues: [] }), e => Boolean(e.fieldErrors.customValues));
});
