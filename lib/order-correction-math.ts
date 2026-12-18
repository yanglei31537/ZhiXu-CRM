// Browser/server shared fixed-point rules. Never round an over-precise input.
export class OrderCorrectionInputError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 400) { super(message); this.status = status; this.code = status === 413 ? "order_correction_too_large" : "order_correction_invalid"; }
}
export function orderCorrectionScaled(value: unknown, scale: number, label: string): bigint {
  if (!Number.isInteger(scale) || scale < 1 || scale > 6) throw new OrderCorrectionInputError("小数精度规则无效");
  const text = typeof value === "number" || typeof value === "string" ? String(value).trim() : "";
  if (!new RegExp(`^\\d{1,12}(?:\\.\\d{1,${scale}})?$`).test(text)) throw new OrderCorrectionInputError(`${label}须为非负十进制数，最多12位整数和${scale}位小数，不会自动舍入`);
  if (typeof value === "number" && text.replace(".", "").replace(/^0+/, "").length > 15) throw new OrderCorrectionInputError(`${label}数字精度不足，请以十进制文本提交`);
  const [whole, fraction = ""] = text.split("."); return BigInt(whole) * BigInt(10) ** BigInt(scale) + BigInt(fraction.padEnd(scale, "0"));
}
export function orderCorrectionFixed(value: bigint, scale: number): string {
  const divisor = BigInt(10) ** BigInt(scale); return `${value / divisor}.${String(value % divisor).padStart(scale, "0")}`;
}
export function orderCorrectionDecimal(value: unknown, scale: number, label: string): string { return orderCorrectionFixed(orderCorrectionScaled(value, scale, label), scale); }
export function orderCorrectionTaxSplit(gross: string, rate: string): { amountExcludingTax: string; taxAmount: string } {
  const cents = orderCorrectionScaled(gross, 2, "含税金额"), scaledRate = orderCorrectionScaled(rate, 6, "税率");
  if (scaledRate > BigInt(1_000_000)) throw new OrderCorrectionInputError("税率不能超过100%");
  const denominator = BigInt(1_000_000) + scaledRate;
  const net = (cents * BigInt(1_000_000) + denominator / BigInt(2)) / denominator;
  return { amountExcludingTax: orderCorrectionFixed(net, 2), taxAmount: orderCorrectionFixed(cents - net, 2) };
}
export type OrderCorrectionAmounts = { amountExcludingTax: string | number; taxAmount: string | number; amountIncludingTax: string | number; taxRate: string | number };
export function orderCorrectionTotals(items: readonly OrderCorrectionAmounts[]): { amountExcludingTax: string; taxAmount: string; amountIncludingTax: string; taxRate: string } {
  const sum = (field: "amountIncludingTax" | "amountExcludingTax" | "taxAmount") => {
    const total = items.reduce((amount, item) => amount + orderCorrectionScaled(item[field], 2, field), BigInt(0));
    if (total > BigInt("99999999999999")) throw new OrderCorrectionInputError("订单合计超过999999999999.99，不能自动舍入或截断");
    return total;
  };
  const net = sum("amountExcludingTax"), tax = sum("taxAmount"), gross = sum("amountIncludingTax");
  if (net + tax !== gross) throw new OrderCorrectionInputError("商品明细未税金额与税额合计不等于含税金额，请核对来源金额");
  const taxRate = orderCorrectionDecimal(items[0]?.taxRate ?? "0", 6, "税率");
  if (orderCorrectionScaled(taxRate, 6, "税率") > BigInt(1_000_000)) throw new OrderCorrectionInputError("税率不能超过100%");
  if (items.some(item => orderCorrectionDecimal(item.taxRate, 6, "税率") !== taxRate)) throw new OrderCorrectionInputError("同一订单的商品行税率必须一致");
  return { amountExcludingTax: orderCorrectionFixed(net, 2), taxAmount: orderCorrectionFixed(tax, 2), amountIncludingTax: orderCorrectionFixed(gross, 2), taxRate };
}
export function orderCorrectionLineAmounts(quantity: unknown, unitPrice: unknown, taxRate: unknown) {
  const qty = orderCorrectionScaled(quantity, 4, "数量"), price = orderCorrectionScaled(unitPrice, 4, "含税单价"), rate = orderCorrectionDecimal(taxRate, 6, "税率");
  if (qty <= BigInt(0)) throw new OrderCorrectionInputError("数量必须大于零");
  const cents = (qty * price + BigInt(500_000)) / BigInt(1_000_000);
  if (cents > BigInt("99999999999999")) throw new OrderCorrectionInputError("商品行金额超过999999999999.99");
  const gross = orderCorrectionFixed(cents, 2);
  return { quantity: orderCorrectionFixed(qty, 4), unitPrice: orderCorrectionFixed(price, 4), taxRate: rate,
    amountIncludingTax: gross, ...orderCorrectionTaxSplit(gross, rate) };
}
