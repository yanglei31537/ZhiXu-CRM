import { isStrictCalendarDate } from "./business-date";

export const QUOTATION_STATUSES = ["draft", "submitted", "approved", "converted", "cancelled"] as const;
export const QUOTATION_ACTIONS = ["create", "edit", "submit", "approve", "return", "cancel", "convert"] as const;
const S6 = BigInt(1_000_000), MAX_CENTS = BigInt("99999999999999");
function scaled(value: unknown, digits: number, label: string) {
  const raw = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  if (!new RegExp(`^\\d{1,12}(?:\\.\\d{1,${digits}})?$`).test(raw)) throw new Error(`${label}须为非负数，最多 ${digits} 位小数和 12 位整数`);
  const [whole, fraction = ""] = raw.split(".");
  return BigInt(whole) * BigInt(10 ** digits) + BigInt(fraction.padEnd(digits, "0"));
}
function decimal(value: bigint, digits: number) {
  const raw = value.toString().padStart(digits + 1, "0"); return `${raw.slice(0, -digits)}.${raw.slice(-digits)}`;
}
const rounded = (numerator: bigint, denominator: bigint) => (numerator + denominator / BigInt(2)) / denominator;
export function quotationRate(value: unknown) {
  const rate = scaled(value, 6, "税率"); if (rate > S6) throw new Error("税率须在 0 到 1 之间"); return decimal(rate, 6);
}
export function quotationLine(quantity: unknown, price: unknown, rate: unknown) {
  const q = scaled(quantity, 4, "数量"), p = scaled(price, 4, "含税单价"), r = scaled(quotationRate(rate), 6, "税率");
  if (q <= BigInt(0)) throw new Error("数量必须大于零");
  const gross = rounded(q * p, S6);
  if (gross < BigInt(1) || gross > MAX_CENTS) throw new Error("每行含税金额须在 0.01 至 999999999999.99 之间");
  const net = rounded(gross * S6, S6 + r);
  return { quantity: decimal(q, 4), unitPrice: decimal(p, 4), taxRate: decimal(r, 6), amountIncludingTax: decimal(gross, 2), amountExcludingTax: decimal(net, 2), taxAmount: decimal(gross - net, 2) };
}
export function quotationTotals(lines: ReturnType<typeof quotationLine>[]) {
  const sum = (field: "amountIncludingTax" | "amountExcludingTax" | "taxAmount") => lines.reduce((total, line) => total + scaled(line[field], 2, "金额"), BigInt(0));
  const gross = sum("amountIncludingTax");
  if (!lines.length || lines.length > 200 || gross > MAX_CENTS) throw new Error("报价须有 1 至 200 行且合计不得超过 999999999999.99");
  return { amountIncludingTax: decimal(gross, 2), amountExcludingTax: decimal(sum("amountExcludingTax"), 2), taxAmount: decimal(sum("taxAmount"), 2) };
}
export function quotationDate(value: unknown, label: string) {
  if (!isStrictCalendarDate(value) || value < "1900-01-01") throw new Error(`${label}不是有效日期`); return value;
}
