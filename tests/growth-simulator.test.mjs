import "../scripts/validation-typescript-loader.mjs";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";
const { resolveScenario, maySimulate, normalizeScenario, evaluateScenario } = await import("../lib/growth-simulator.ts");
const { initialAssumptions, preview, amount } = await import("../lib/growth-simulator-form.ts");
const { runSimulation } = await import("../lib/growth-simulator-engine.ts");
const { permissionsForRole } = await import("../lib/auth.ts");
const { simulatorSource } = await import("../lib/growth-simulator-source.ts");
const native = existsSync(process.platform === "win32" ? "native/bin/zhixu-data.exe" : "native/bin/zhixu-data");

const calc = input => evaluateScenario(normalizeScenario(input));
const cash = { kind: "cash", cash: "100.00", days: [
  { day: 0, incoming: "900", outgoing: "50", selected: "800" },
  { day: 1, incoming: "0", outgoing: "300", selected: "0" },
  { day: 30, incoming: "20", outgoing: "90", selected: "20" },
  { day: 31, incoming: "0", outgoing: "100", selected: "0" },
] };
const cost = { kind: "cost", qty: "2.5", sale: "113", vat: "13", cost: "80", exposed: "20", shock: "10" };
const order = { kind: "order", qty: "5", sale: "113", vat: "13", available: "3", stockCost: "50", buy: "70", buyVat: "9", cash: "100" };

test("按日累积，捕捉月末已恢复的短时缺口，90 天边界含当天", () => {
  const [normal, m1, m2, m3] = calc(cash).rows;
  assert.equal(normal.gap, "0");
  assert.deepEqual(m1, { delay: 30, reserve: "25000", firstGap: 1, peakDay: 1, gap: "15000", checkpoints: ["56000","48000","48000"] });
  assert.equal(m2.gap, "34000");
  assert.equal(m3.checkpoints[2], "46000");
  const noCash = calc({ ...cash, cash: "" }).rows[3];
  assert.equal(noCash.gap, null);
  assert.equal(noCash.reserve, "44000");
  assert.equal(noCash.firstGap, null);
});
test("仅调整受影响成本，销售先按分取整再拆税，零收入不编造毛利率", () => {
  const value = calc(cost);
  assert.equal(value.next, "82000000");
  assert.deepEqual(value.before, { cost: "20000", profit: "5000", rate: "2000" });
  assert.deepEqual(value.after, { cost: "20500", profit: "4500", rate: "1800" });
  const discount = calc({ ...cost, sale: "0", shock: "-100" });
  assert.equal(discount.after.rate, null);
  assert.equal(discount.next, "60000000");
  assert.equal(calc({ ...cost, sale: "0.002", vat: "0" }).gross, "1");
});
test("只为库存缺口采购，按含税付款算资金缺口，现货充足时无需补货价格", () => {
  const r = calc(order);
  assert.equal(r.payment, "15260");
  assert.equal(r.gap, "5260");
  assert.equal(r.missing, "2000000");
  assert.equal(r.profit, "21000");
  assert.equal(calc({ ...order, qty: "1", buy: "", buyVat: "" }).remaining, "2000000");
  assert.throws(() => calc({ ...order, buy: "" }), /补货未税单价/);
  assert.throws(() => calc({ ...order, stockCost: "" }), /库存单位成本/);
});
test("拒绝多余字段、无效金额、重复日期和无依据的成本", () => {
  for (const bad of [{ ...cost, customer: "测试" }, { ...cost, qty: "1e6" }, { ...cost, exposed: "90" },
    { ...cost, vat: "100.0001" }, { ...cost, shock: "-101" }, { ...order, cash: "1.999" }, { ...order, qty: true },
    { ...cash, days: [...cash.days, cash.days[0]] }, { ...cash, days: [{...cash.days[0],day:91}] },
    { ...cash, days: [{...cash.days[0],selected:"901"}] }]) assert.throws(() => calc(bad), RangeError);
});
test("未排期项默认排除，有明确假设时并入现有日期且不改来源", () => {
  const source = { kind: "cash", days: [cash.days[0]], undated: { incoming: "100", selected: "50", outgoing: "400" } };
  const defaults = initialAssumptions(source, resolveScenario());
  assert.equal(preview(source, defaults).delayed, 80000n);
  const changed = preview(source, { ...defaults, undatedDay: "0", extraDay: "0", extraIn: "3.05" });
  assert.equal(changed.delayed, 85305n);
  assert.equal(changed.scenario.days[0].outgoing, "450.00");
  assert.equal(source.days[0].outgoing,"50");
  assert.equal(preview({ ...source, days: [] }, defaults).result, null);
  const partial = { kind: "cost", stock: {}, materials: [{ amount: "2" }, { amount: null }], receipt: { price: "7" } };
  assert.equal(initialAssumptions(partial, resolveScenario()).cost, "");
});
test("本地问题解析保留百分比和数量", () => {
  assert.equal(resolveScenario("原材料上涨 12.5％ 后如何？").shock, "12.5");
  assert.equal(resolveScenario("采购价格下降5%").shock, "-5");
  assert.equal(resolveScenario("最大客户延迟回款60天").delay, 60);
  assert.match(resolveScenario("最大客户延迟45天回款").notice, /45 天/);
  assert.equal(resolveScenario("原材料下降").shock, "-10");
  assert.equal(resolveScenario("采购涨价1200%").shock, "");
  assert.equal(resolveScenario("接一笔 800 件新订单").qty, "800");
  assert.equal(resolveScenario("接一笔 800 件新订单").kind, "order");
  assert.equal(amount("1234567890123456789012"), "12,345,678,901,234,567,890.12");
});
test("财务只读回款，缺权限时在访问业务库前拒绝", async () => {
  assert.ok(maySimulate(permissionsForRole("finance"), "cash"));
  assert.ok(!maySimulate(permissionsForRole("finance"), "order"));
  for (const role of ["operator", "warehouse", "viewer", "maintainer"]) {
    await assert.rejects(simulatorSource(null, permissionsForRole(role), { kind: "cash" }), e => e.status === 403);
  }
});
test("二进制缺失时自动回退，同一输入逐字段一致", async () => {
  const cwd = process.cwd();
  try {
    process.chdir(fileURLToPath(new URL(".", import.meta.url)));
    for (const s of [cash, order, cost]) assert.deepEqual(await runSimulation(normalizeScenario(s), "rust"), { engine: "ts", result: calc(s) });
  } finally { process.chdir(cwd); }
});
test("Rust CLI 与 TypeScript 在正常、负毛利、极限精度、满 91 天场景逐字段一致", { skip: !native }, async () => {
  const max = "999999999999.999999";
  for (const s of [cash, cost, order, { ...order, available: "0", stockCost: "", cash: "" },
    { ...order, qty: max, buy: max, sale: max, buyVat: "100" }, { ...cost, qty: max, sale: "0", cost: max, exposed: max, shock: "100" },
    { ...cost, shock: "-100", qty: "0.005", sale: "1", vat: "0" },
    { ...cash, cash: "", days: Array.from({length:91}, (_,day) => ({ day, incoming:"99999999999999999999999999.99", outgoing:"123.45", selected:"123.00" })) }]) {
    assert.deepEqual(await runSimulation(normalizeScenario(s), "rust"), { engine: "rust", result: calc(s) });
  }
});
