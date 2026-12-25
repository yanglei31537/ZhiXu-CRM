export const creditChannels = ["manual", "ai", "review", "correction", "quotation"] as const;
export type CreditChannel = typeof creditChannels[number];
export const channelNames: Record<CreditChannel, string> = {
  manual: "手工开单", ai: "AI 开单", review: "采集审核", correction: "订单更正", quotation: "报价转单",
};
export type CreditPolicy = {
  enabled: boolean; revision: number; limit: string | null; graceDays: number | null;
};
export type Exposure = { receivable: string; commitment: string; overdue: string; overdueDays: number; legacyPartial: number };
export type OrderDemand = {
  productId: number | null; quantity: string; unit: string; warehouseId: number | null; batch: string;
};
export type StockLot = {
  productId: number; warehouseId: number; warehouse: string; batch: string; onHand: string; reserved: string;
};
export type Supply = {
  productId: number; warehouseId: number; warehouse: string; remaining: string; expected: string | null;
};

const zero = BigInt(0);
const min = (a: bigint, b: bigint) => a < b ? a : b;
function scaled(value: string, scale: number) {
  const [integer, decimal = ""] = value.split(".");
  if (!/^\d+$/.test(integer) || !/^\d*$/.test(decimal) || decimal.length > scale) throw new RangeError("数值精度不正确");
  return BigInt(integer + decimal.padEnd(scale, "0"));
}
function format(value: bigint, scale: number) {
  const digits = (value < zero ? -value : value).toString().padStart(scale + 1, "0");
  return (value < zero ? "-" : "") + digits.slice(0, -scale) + "." + digits.slice(-scale);
}
const cents = (s: string) => scaled(s, 2);
export const units = (s: string) => scaled(s, 6);
export const qty = (value: bigint) => format(value, 6).replace(/\.?0+$/, "");

export function assessCredit(policy: CreditPolicy, exposure: Exposure, amount: string) {
  const used = cents(exposure.receivable) + cents(exposure.commitment);
  const projected = used + cents(amount);
  const overLimit = policy.enabled && policy.limit !== null && projected > cents(policy.limit);
  const pastDue = policy.enabled && policy.graceDays !== null && exposure.overdueDays > policy.graceDays;
  return {
    ...exposure, policy, used: format(used, 2), projected: format(projected, 2),
    remaining: policy.enabled && policy.limit !== null ? format(cents(policy.limit) - projected, 2) : null,
    overLimit, pastDue, blocked: overLimit || pastDue,
  };
}

// Each source is spent at most once, in input line order. Receipts do not identify
// a future batch and therefore cannot cover demand restricted to a specific lot.
export function forecastOrder(
  demand: OrderDemand[], products: { id: number; name: string; unit: string }[],
  lots: StockLot[], incoming: Supply[], today: string,
) {
  const stock = lots.map(lot => ({ ...lot, left: units(lot.onHand) - units(lot.reserved) }));
  const deliveries = incoming.filter(s => s.expected && s.expected >= today)
    .sort((a,b) => a.expected!.localeCompare(b.expected!)).map(s => ({ ...s, left: units(s.remaining) }));
  const catalog = new Map(products.map(p => [p.id,p]));
  const lines = demand.map((d, index) => {
    const product = d.productId ? catalog.get(d.productId) : undefined;
    const issue = !product ? "未关联有效商品" : !product.unit || (d.unit && product.unit !== d.unit) ? "计量单位缺失或不一致" : "";
    const matches = (s: StockLot | Supply) => s.productId === d.productId && (!d.warehouseId || d.warehouseId === s.warehouseId);
    let needed = units(d.quantity);
    const picks: { warehouse: string; batch: string; quantity: string }[] = [];
    const receipts: { warehouse: string; date: string; quantity: string }[] = [];
    if (!issue) for (const lot of stock) {
      if (!needed) break;
      if (!matches(lot) || lot.left <= zero || (d.batch && d.batch !== lot.batch)) continue;
      const take = min(lot.left, needed);
      needed -= take; lot.left -= take;
      picks.push({ warehouse: lot.warehouse, batch: lot.batch, quantity: qty(take) });
    }
    const shortage = needed;
    if (!issue && !d.batch) for (const s of deliveries) {
      if (!needed) break;
      if (!matches(s) || !s.left) continue;
      const take = min(s.left, needed);
      needed -= take; s.left -= take;
      receipts.push({ warehouse: s.warehouse, date: s.expected!, quantity: qty(take) });
    }
    const note = issue || (!needed ? "" : d.batch ? "指定批次的到货未确认" :
      incoming.some(s => matches(s) && (!s.expected || s.expected < today)) ? "有未定日期或已逾期的采购" : "已确认到货不足");
    return {
      line: index + 1, name: product?.name || "待关联", unit: product?.unit || d.unit, quantity: qty(units(d.quantity)),
      available: qty(units(d.quantity) - shortage), shortage: qty(shortage), unfilled: qty(needed),
      ready: needed ? null : receipts.at(-1)?.date || today, note, picks, receipts,
    };
  });
  return { lines, ready: lines.length && lines.every(l => l.ready) ? lines.map(l => l.ready!).sort().at(-1)! : null };
}
