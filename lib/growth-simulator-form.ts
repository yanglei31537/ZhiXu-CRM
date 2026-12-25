import { evaluateScenario, normalizeScenario, scaled, type Scenario, type DayFlow, type resolveScenario } from "./growth-simulator";
import type { SimulationSource } from "./growth-simulator-source";

export type Assumptions = {
  qty: string; sale: string; vat: string; cost: string; exposed: string; shock: string;
  available: string; stockCost: string; buy: string; buyVat: string;
  cash: string; undatedDay: string; extraIn: string; extraOut: string; extraDay: string;
};
export function decimal(n: bigint | string, scale = 2) {
  const s = String(n), negative = s.startsWith("-"), digits = s.replace("-", "").padStart(scale + 1, "0");
  return (negative ? "-" : "") + digits.slice(0, -scale) + "." + digits.slice(-scale);
}
export function concise(value?: string | null) {
  return (value ?? "").replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
}
export function amount(value: string | bigint | null) {
  if (value === null) return "待填现金";
  return decimal(value).replace(/\B(?=(\d{3})+\.)/g, ",");
}
export const units = (n: string | bigint) => concise(decimal(n, 6));
const addMoney = (a: string, b: string) => decimal(scaled(a, "金额", 2) + scaled(b, "金额", 2));
const isNonzero = (s: string) => /[1-9]/.test(s);
export function hasUndated(source: SimulationSource) {
  return source.kind === "cash" && (isNonzero(source.undated.incoming) || isNonzero(source.undated.outgoing));
}
export function initialAssumptions(source: SimulationSource, phrase: ReturnType<typeof resolveScenario>): Assumptions {
  const initial = { qty: "", sale: "", vat: "", cost: "", exposed: "", shock: phrase.shock,
    available: "", stockCost: "", buy: "", buyVat: "", cash: "", undatedDay: "", extraIn: "", extraOut: "", extraDay: "" };
  if (source.kind === "cash") return initial;
  const { sale, stock, receipt, materials } = source;
  const cost = materials.length ? (materials.every(m => m.amount !== null && /^\d{1,12}(?:\.\d{1,6})?$/.test(m.amount)) ?
    units(materials.reduce((sum, m) => sum + scaled(m.amount!, "材料成本"), BigInt(0))) : "") : concise(receipt?.price);
  return { ...initial, qty: phrase.qty || (source.kind === "cost" ? concise(sale?.qty) : ""),
    sale: concise(sale?.price), vat: concise(sale?.vat), available: concise(stock.available), stockCost: concise(stock.cost),
    buy: concise(receipt?.price), buyVat: concise(receipt?.vat), cost, exposed: cost };
}
function dayInput(value: string) {
  if (!/^\d{1,2}$/.test(value.trim()) || Number(value) > 90) throw new RangeError("请填写 0 到 90 的整数天数，今天填 0");
  return Number(value);
}
function addDay(days: DayFlow[], day: number, added: Omit<DayFlow, "day">) {
  const d = days.find(d => d.day === day);
  if (!d) days.push({ ...added, day });
  else {
    d.incoming = addMoney(d.incoming, added.incoming);
    d.outgoing = addMoney(d.outgoing, added.outgoing);
    d.selected = addMoney(d.selected, added.selected);
  }
}
export function scenarioFromForm(source: SimulationSource, fields: Assumptions): Scenario {
  const { qty, sale, vat, available, stockCost, buy, buyVat, cost, exposed, shock, cash } = fields;
  if (source.kind === "cost") return { kind: "cost", qty, sale, vat, cost, exposed, shock };
  if (source.kind !== "cash") return { kind: "order", qty, sale, vat, available, stockCost, buy, buyVat, cash };
  const days = source.days.map(day => ({ ...day }));
  if (fields.undatedDay !== "" && hasUndated(source)) addDay(days, dayInput(fields.undatedDay), source.undated);
  if (fields.extraIn || fields.extraOut) {
    const extra = fields.extraIn || "0";
    addDay(days, dayInput(fields.extraDay), { incoming: extra, selected: extra, outgoing: fields.extraOut || "0" });
  }
  if (!days.some(d => isNonzero(d.incoming) || isNonzero(d.outgoing)))
    throw new RangeError("暂无已排期金额。请补充预计收付款，或为无到期日账款指定天数。");
  return { kind: "cash", cash, days };
}
export function preview(source: SimulationSource, fields: Assumptions) {
  try {
    const scenario = scenarioFromForm(source, fields);
    const result = evaluateScenario(normalizeScenario(scenario));
    const delayed = scenario.kind === "cash" ? scenario.days.reduce((n, d) => n + scaled(d.selected, "回款", 2), BigInt(0)) : BigInt(0);
    return { scenario, result, delayed, error: "" };
  } catch (error) {
    return { scenario: null, result: null, delayed: BigInt(0), error: error instanceof RangeError ? error.message : "请核对试算输入" };
  }
}
