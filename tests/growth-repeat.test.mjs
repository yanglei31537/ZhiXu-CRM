import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { parseRepeatPhrase, repeatCadence, resolveRepeatQuantity, previewRepeat, REPEAT_READ } = await import("../lib/growth-repeat.ts");
const { parseRepeatQuery, repeatAction, checkRepeatAccess } = await import("../lib/growth-repeat-service.ts");

const product = () => ({
  id: 1, name: "红色", code: "R1", revision: 1, unit: "包", taxRate: "0.130000", active: true, spec: "大包",
  history: ["2025-02-10","2025-01-31","2025-01-21","2025-01-11","2025-01-01"].map((date, i) => ({
    orderId: 6 - i, quantity: "6", returned: "0", net: "6", date, spec: "大包", unit: "包", consistent: true, taxRate: "0.130000", unitPrice: "1.0000",
  })),
  rules: [
    { kind: "pack", label: "托", state: "approved", factor: "12.5000", productRevision: 1, baseUnit: "包" },
    { kind: "alias", label: "红袋", state: "confirmed", productRevision: 1, baseUnit: "包" },
  ],
});

test("repeat: explicit instructions only, no guessing a range, missing units, or multiple lines", () => {
  assert.deepEqual(parseRepeatPhrase("按上次两托"), { term: "", unit: "托", quantity: "2" });
  assert.deepEqual(parseRepeatPhrase("红袋 照上次再来 1.25 托"), { term: "红袋", unit: "托", quantity: "1.25" });
  for (const text of ["按上次", "按上次0托", "按上次两三托", "按上次2-3托", "按上次2托和3包","按上次1.23456托", "两托"]) {
    assert.equal(parseRepeatPhrase(text), null, text);
  }
});

test("repeat: median of distinct purchase days, irregular periods, returns and SKU changes", () => {
  const p = product(), compute = () => repeatCadence(p, "2025-02-11");
  assert.equal(compute().due, "2025-02-20");
  assert.equal(compute().confidence, "高");
  assert.equal(repeatCadence(p, "2025-04-01").confidence, "低");
  p.history.push({ ...p.history[4] });
  assert.equal(compute().days, 5);
  p.history[3].date = "2025-01-18";
  assert.equal(compute().confidence, "低");
  p.history[0].returned = "2"; p.history[0].net = "4";
  assert.equal(compute().blocked, false);
  p.history[0].net = "0";
  assert.equal(compute().days, 4);
  assert.equal(compute().due, "");
  p.history = p.history.slice(1, 3);
  assert.equal(compute().interval, null);
  p.spec = "小包";
  assert.equal(compute().blocked, true);
  p.spec = "大包"; p.active = false;
  assert.equal(compute().blocked, true);
});

test("repeat: only approved, unambiguous and current factors convert; math stays decimal", () => {
  const p = product();
  assert.deepEqual(resolveRepeatQuantity(p, "1.25", "托"), { baseQuantity: "15.625", factor: "12.5" });
  assert.throws(() => resolveRepeatQuantity(p, "0.0001", "托"), /四位小数/);
  p.rules.push({ ...p.rules[0] });
  assert.throws(() => resolveRepeatQuantity(p, "2", "托"), /审批/);
  p.rules.pop(); p.rules[0].state = "pending";
  assert.throws(() => resolveRepeatQuantity(p, "2", "托"), /审批/);
  p.rules[0].state = "approved"; p.revision++;
  assert.throws(() => resolveRepeatQuantity(p, "2", "托"), /审批/);
});

test("repeat: customer aliases need a match and price and tax must be explicit", () => {
  const p = product(); p.cadence = repeatCadence(p, "2025-02-11");
  const input = { phrase: "红袋按上次两托", unitPrice: "11.30", taxRate: "0.13" };
  const { line } = previewRepeat(p, input);
  assert.equal(line.amountIncludingTax, "282.50"); assert.equal(line.amountExcludingTax, "250.00");
  assert.throws(() => previewRepeat(p, { ...input, phrase: "蓝袋按上次两托" }), /不符/);
  assert.throws(() => previewRepeat(p, { ...input, unitPrice: "" }), /单价/);
  assert.throws(() => previewRepeat(p, { ...input, taxRate: "" }), /税率/);
});

test("repeat: response is permission scoped, unknown fields and duplicate selectors fail", () => {
  checkRepeatAccess(REPEAT_READ);
  assert.throws(() => checkRepeatAccess(REPEAT_READ.slice(1)), /权限/);
  assert.throws(() => checkRepeatAccess(REPEAT_READ, "quote"), /权限/);
  assert.throws(() => checkRepeatAccess([...REPEAT_READ,"customers.write"], "approve"), /权限/);
  assert.throws(() => parseRepeatQuery(new URLSearchParams("companyId=1&companyId=2")), /重复/);
  assert.throws(() => repeatAction({ action:"quote", factor:"50" }), /不支持/);
  assert.throws(() => repeatAction({ action:"quote" }), /确认/);
});
