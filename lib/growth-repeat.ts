import { quotationLine } from "./quotation-input";

export const REPEAT_READ = ["customers.read", "products.read", "orders.read", "inventory.read", "quotations.read"] as const;
export type RepeatCustomer = { id: number; code: string; name: string };
export type RepeatRule = {
  id: number; kind: "alias" | "pack"; label: string; factor: string | null;
  state: "pending" | "approved" | "confirmed"; revision: number; createdBy: number;
  baseUnit: string; productRevision: number;
};
export type RepeatOrder = {
  orderId: number; orderNumber: string; date: string; unit: string; spec: string;
  quantity: string; returned: string; net: string; returnId: number | null;
  unitPrice: string | null; taxRate: string | null; consistent: boolean;
};
export type RepeatProduct = {
  id: number; name: string; code: string; unit: string; spec: string; active: boolean;
  taxRate: string | null; revision: number; history: RepeatOrder[]; rules: RepeatRule[];
};
export type RepeatSuggestion = RepeatProduct & { snapshot: string; cadence: ReturnType<typeof repeatCadence> };
export type RepeatDue = {
  customerId: number; customerName: string; customerCode: string; productId: number;
  code: string; name: string; due: string; interval: number; days: number; returns: boolean;
};
export type RepeatResult = {
  customers: RepeatCustomer[]; customer: RepeatCustomer | null; products: RepeatSuggestion[];
  today: string; hasMore: boolean; due: RepeatDue[];
};
export type RepeatReceipt = {
  ok: true; replayed: boolean; ruleId?: number; quotationId?: number; quoteNumber?: string; amount?: string;
};
export type RepeatAction = "alias" | "propose" | "approve" | "reject" | "revoke" | "quote";
export const cleanDecimal = (s: string) => s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
export const validRule = (p: RepeatProduct, r: RepeatRule) =>
  p.active && r.productRevision === p.revision && r.baseUnit === p.unit;
const day = (s: string) => Date.parse(s + "T00:00:00Z") / 86400000;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
};

export function repeatCadence(product: RepeatProduct, today: string) {
  const { history, active, unit, spec, taxRate } = product, latest = history[0];
  const compatible = (r: RepeatOrder) => !!unit && unit === r.unit && spec === r.spec && r.consistent;
  const usable = (r: RepeatOrder) => compatible(r) && Number(r.net) > 0;
  const days = [...new Set(history.filter(usable).map(r => day(r.date)))].sort((a, b) => b - a);
  const gaps = days.slice(1).map((d, i) => days[i] - d);
  const interval = gaps.length >= 2 ? median(gaps) : null;
  const returns = history.filter(r => Number(r.returned) > 0).length;
  const warnings: string[] = [];
  if (!active) warnings.push("商品已停用，不能报价");
  if (!unit) warnings.push("请先补齐商品档案单位");
  if (!latest || !compatible(latest)) warnings.push("原单规格、单位或包装不一致，请核对商品后另行报价");
  if (latest && Number(latest.net) <= 0) warnings.push("上次已全退或退货数量异常，暂停复购");
  const blocked = warnings.length > 0;
  if (returns) warnings.push(`近 ${history.length} 单中 ${returns} 单发生退货，已扣减并降低置信度`);
  if (history.some(r => !compatible(r))) warnings.push("规格或单位不符的订单已排除");
  if (!taxRate || latest?.taxRate !== taxRate) warnings.push("档案税率缺失或与上单不同，请重新确认");
  if (!latest?.unitPrice) warnings.push("上单存在多种单价或金额不符，请另行核价");
  if (latest?.unitPrice && history.some(r => r.unitPrice !== latest.unitPrice)) warnings.push("历史价格有变化，请核对本次含税单价");
  if (product.rules.some(r => !validRule(product, r))) warnings.push("商品档案已更新，旧别名或包装需撤销后重设");
  const stale = !!interval && day(today) - days[0] > 2 * interval;
  if (stale) warnings.push("距上次已超过两个周期，建议先联系客户");
  const unstable = !!interval && gaps.some(d => Math.abs(d - interval) > interval * 0.35);
  const confidence = blocked || !interval || returns || stale || unstable
    ? "低" : days.length >= 5 ? "高" : "中";
  const due = !blocked && interval ? new Date((days[0] + interval) * 86400000).toISOString().slice(0, 10) : "";
  return { days: days.length, interval, confidence, due, blocked, warnings, gaps, stale, unstable };
}

// Keep the grammar narrow. Unknown wording must never become a default quantity or a guessed SKU.
export function parseRepeatPhrase(input: string) {
  const match = /^(.{0,80}?)(?:按(?:照)?上次|照(?:着)?上次|跟上次一样|还是上次|老样子)\s*(?:再来|再要|来|要)?\s*(\d{1,12}(?:\.\d{1,4})?|[一二两三四五六七八九十])\s*([\p{L}]{1,16})$/u.exec(input.trim());
  if (!match) return null;
  const [, rawTerm, count, unit] = match;
  const quantity = /^\d/.test(count) ? count : count === "两" ? "2" : String("〇一二三四五六七八九十".indexOf(count));
  if (Number(quantity) <= 0 || /[一二两三四五六七八九十]/.test(unit)) return null;
  return { term: rawTerm.trim(), quantity, unit };
}

function scaledQuantity(value: string) {
  if (!/^\d{1,12}(?:\.\d{1,4})?$/.test(value)) throw new Error("数量最多 12 位整数和 4 位小数");
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(4, "0"));
}

export function resolveRepeatQuantity(p: RepeatProduct, quantity: string, unit: string) {
  if (!p.active || !p.unit) throw new Error("该商品当前不可报价");
  const matches = p.rules.filter(r => r.kind === "pack" && r.label === unit && r.state === "approved" && validRule(p, r));
  if (unit !== p.unit && matches.length !== 1) throw new Error(`“${unit}”缺少唯一、有效的包装审批，请先申请换算`);
  const factor = unit === p.unit ? "1" : matches[0].factor!;
  const n = scaledQuantity(quantity) * scaledQuantity(factor);
  if (n <= BigInt(0) || n % BigInt(10000)) throw new Error("换算后数量须大于零且最多四位小数，请调整数量");
  const digits = (n / BigInt(10000)).toString().padStart(5, "0");
  if (digits.length > 16) throw new Error("换算后数量超出报价范围");
  return { baseQuantity: cleanDecimal(digits.slice(0, -4) + "." + digits.slice(-4)), factor: cleanDecimal(factor) };
}

export function previewRepeat(p: RepeatSuggestion, input: {
  phrase: string; quantity: string; unit: string; unitPrice: string; taxRate: string;
}) {
  if (p.cadence.blocked) throw new Error("请先处理原单或商品异常");
  const parsed = input.phrase ? parseRepeatPhrase(input.phrase) : null;
  if (input.phrase && !parsed) throw new Error("请使用“按上次两托”格式，或清空原话后手动填写");
  const term = parsed?.term ?? "";
  const names = [p.name, p.code, ...p.rules.filter(r => r.kind === "alias" && r.state === "confirmed" && validRule(p, r)).map(r => r.label)];
  if (term && !names.some(s => s.toLowerCase() === term.toLowerCase())) throw new Error("原话中的商品与所选商品不符，请核对编码或确认别名");
  const quantity = parsed?.quantity ?? input.quantity, unit = parsed?.unit ?? input.unit;
  const { baseQuantity, factor } = resolveRepeatQuantity(p, quantity, unit);
  return { quantity, unit, factor, term, line: quotationLine(baseQuantity, input.unitPrice, input.taxRate) };
}
