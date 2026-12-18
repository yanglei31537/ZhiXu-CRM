import { businessToday, isStrictCalendarDate } from "./business-date";
import { productionQuantityError, scaledProductionQuantity } from "./production-ui";

export type TransferDraftLine = { key: string; productId: number; quantity: string; sourceBatchNumber: string; targetBatchNumber: string; availableQuantity: string };
export function transferDateError(value: string, earliest = "") {
  if (!isStrictCalendarDate(value)) return "请选择有效业务日期";
  if (value > businessToday()) return "实际调拨日期不能晚于今天";
  if (value < earliest) return `日期不能早于原调拨日期 ${earliest}`;
  return "";
}
export function transferLineErrors(lines: TransferDraftLine[], targetBatchManaged: boolean) {
  const errors: Record<string, string> = {}, seen = new Set<string>(), totals = new Map<string, bigint>();
  if (lines.length < 1 || lines.length > 100) errors.lines = "请选择 1-100 行商品";
  for (const line of lines) {
    const quantityError = productionQuantityError(line.quantity); if (quantityError) errors[`${line.key}.quantity`] = quantityError;
    const batch = line.targetBatchNumber.trim();
    if (targetBatchManaged && !batch) errors[`${line.key}.batch`] = "目标批次仓库必须填写批次";
    if (batch.length > 120) errors[`${line.key}.batch`] = "批次最多 120 字符";
    if (!targetBatchManaged && batch) errors[`${line.key}.batch`] = "普通仓库不填写批次";
    const pair = JSON.stringify([line.productId, line.sourceBatchNumber, batch]);
    if (seen.has(pair)) errors[`${line.key}.quantity`] = "相同商品与来源/目标批次请合并"; seen.add(pair);
    const source = JSON.stringify([line.productId, line.sourceBatchNumber]);
    if (!quantityError) totals.set(source, (totals.get(source) ?? BigInt(0)) + scaledProductionQuantity(line.quantity));
  }
  for (const line of lines) {
    const total = totals.get(JSON.stringify([line.productId, line.sourceBatchNumber])) ?? BigInt(0);
    if (total > scaledProductionQuantity(line.availableQuantity)) errors[`${line.key}.quantity`] = "同一来源批次的合计数量超过上次查询可用库存，请减少数量或刷新库存";
  }
  return errors;
}
export function transferRequest(previous: { fingerprint: string; id: string } | null, body: Record<string, unknown>, nextId: () => string) {
  const fingerprint = JSON.stringify(body);
  return previous?.fingerprint === fingerprint ? previous : { fingerprint, id: nextId() };
}
