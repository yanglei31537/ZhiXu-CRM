import { businessToday, isStrictCalendarDate } from "./business-date";

const SCALE = BigInt(1_000_000), MAX = BigInt("999999999999999999");
export function productionQuantityError(value: string) {
  if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(value.trim())) return "请输入数量，最多 12 位整数、6 位小数";
  return scaledProductionQuantity(value) > BigInt(0) ? "" : "数量必须大于 0";
}
export function scaledProductionQuantity(value: string): bigint {
  if (!/^-?\d+(?:\.\d{1,6})?$/.test(value.trim())) throw new Error("数量格式不正确");
  const negative = value.trim().startsWith("-"), [whole, fraction = ""] = value.trim().replace(/^-/, "").split(".");
  const result = BigInt(whole) * SCALE + BigInt(fraction.padEnd(6, "0"));
  return negative ? -result : result;
}
function quantityText(value: bigint) {
  const fraction = String(value % SCALE).padStart(6, "0").replace(/0+$/, "");
  return `${value / SCALE}${fraction ? `.${fraction}` : ""}`;
}
/** No binary floats: the preview must match the backend's exact six-decimal requirement. */
export function productionRequirement(quantity: string, bomQuantity: string, outputQuantity: string) {
  for (const value of [quantity, bomQuantity, outputQuantity]) { const error = productionQuantityError(value); if (error) throw new Error(error); }
  const numerator = scaledProductionQuantity(quantity) * scaledProductionQuantity(bomQuantity), denominator = scaledProductionQuantity(outputQuantity);
  if (numerator % denominator !== BigInt(0)) throw new Error("原料用量无法精确到 6 位小数，请调整生产数量或 BOM 基数");
  const result = numerator / denominator;
  if (result > MAX || result <= BigInt(0)) throw new Error("原料用量超出允许范围，请调整生产数量或 BOM 基数");
  return quantityText(result);
}
export function productionDateError(value: string, earliest?: string) {
  if (!isStrictCalendarDate(value)) return "请选择有效日期";
  if (earliest && value < earliest) return `日期不能早于 ${earliest}`;
  if (earliest && value > businessToday()) return "实际业务日期不能晚于今天";
  return "";
}
/** Preserve actual material cost precision instead of silently rounding costs to cents. */
export function productionMoney(value: string) {
  const [whole, raw = ""] = String(value || "0").split(".");
  const fraction = raw.replace(/0+$/, "").padEnd(2, "0");
  return `¥${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction}`;
}
