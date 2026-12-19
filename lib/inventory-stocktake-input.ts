import { AuthError } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, enumValue, jsonRecord, optionalText, plainObject, positiveInteger, requiredText } from "./enterprise-api-security";
export const STOCKTAKE_ACTIONS = ["create", "save", "approve", "cancel"] as const;
export class StocktakeError extends AuthError {
  constructor(message: string, status = 400, code = "invalid_stocktake", public readonly fieldErrors: Record<string, string> = {}) { super(message, status, code); }
}
export function stocktakeFault(field: string, message: string, code = "invalid_stocktake", status = 400): never { throw new StocktakeError(message, status, code, field ? { [field]: message } : {}); }
export function stocktakeField<T>(name: string, fn: () => T): T { try { return fn(); } catch (e) { if (e instanceof StocktakeError) throw e; return stocktakeFault(name, e instanceof Error ? e.message : "字段无效"); } }
export function stocktakeDecimal(value: unknown, field: string, signed = false) {
  const text = typeof value === "string" ? value.trim() : typeof value === "number" && Number.isSafeInteger(value) ? String(value) : "";
  if (!(signed ? /^-?\d{1,14}(?:\.\d{1,6})?$/ : /^\d{1,14}(?:\.\d{1,6})?$/).test(text)) stocktakeFault(field, "最多14位整数、6位小数；实盘数量和单位成本不能为负，小数请用文本保留精度");
  const negative = text.startsWith("-"), [integer, fraction = ""] = (negative ? text.slice(1) : text).split("."), f = fraction.replace(/0+$/, "");
  const n = `${BigInt(integer)}${f ? `.${f}` : ""}`; return negative && n !== "0" ? `-${n}` : n;
}
export function stocktakeScaled(value: string) { const negative = value.startsWith("-"), [i, f = ""] = (negative ? value.slice(1) : value).split("."); return (BigInt(i) * BigInt(1_000_000) + BigInt(f.padEnd(6, "0"))) * BigInt(negative ? -1 : 1); }
export function stocktakeText(value: bigint, scale = 6) { const negative = value < BigInt(0), absolute = negative ? -value : value, divisor = BigInt(10) ** BigInt(scale), fraction = String(absolute % divisor).padStart(scale, "0").replace(/0+$/, ""); return `${negative ? "-" : ""}${absolute / divisor}${fraction ? `.${fraction}` : ""}`; }
export function parseStocktake(payload: Record<string, unknown>) {
  const action = enumValue(payload.action, STOCKTAKE_ACTIONS, "盘点操作");
  const common = ["action", "companyId", "requestId", "reason"];
  assertOnlyKeys(payload, [...common, ...(action === "create" ? ["warehouseId","documentCustomValues"] : action === "save" ? ["id", "revision", "documentCustomValues", "lines"] : action === "approve" ? ["id", "revision", "businessDate"] : ["id", "revision"])]);
  const requestId = stocktakeField("requestId", () => requiredText(payload.requestId, "请求编号", 120));
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/.test(requestId)) stocktakeFault("requestId", "请求编号必须为8-120位字母、数字或 ._:-");
  const reason = stocktakeField("reason", () => requiredText(payload.reason, "操作原因", 500));
  if (reason.length < 4) stocktakeFault("reason", "操作原因至少4个字符");
  if (action === "create") return { action, requestId, reason,
    ...(Object.hasOwn(payload, "documentCustomValues") ? {documentCustomValues: stocktakeField("documentCustomValues", () => jsonRecord(payload.documentCustomValues, "单据自定义字段"))} : {}),
    warehouseId: stocktakeField("warehouseId", () => positiveInteger(payload.warehouseId, "仓库")) };
  const id = stocktakeField("id", () => positiveInteger(payload.id, "盘点单")), revision = stocktakeField("revision", () => positiveInteger(payload.revision, "版本"));
  if (action === "cancel") return { action, requestId, reason, id, revision };
  if (action === "approve") {
    const businessDate = stocktakeField("businessDate", () => requiredText(payload.businessDate, "业务日期", 10));
    if (!isStrictCalendarDate(businessDate) || businessDate > businessToday()) stocktakeFault("businessDate", "业务日期无效或晚于北京时间今天");
    return { action, requestId, reason, id, revision, businessDate };
  }
  if (!Array.isArray(payload.lines) || payload.lines.length > 500) stocktakeFault("lines", "盘点必须保存完整仓库快照，最多500行，不能截取部分行");
  const lines = payload.lines.map((entry, index) => {
    const line = plainObject(entry), f = (name: string) => `lines.${index}.${name}`;
    assertOnlyKeys(line, ["id", "productId", "batchNumber", "countedQuantity", "reason", "unitCost", "zeroCostReason", "customValues"]);
    const lineId = line.id == null ? null : stocktakeField(f("id"), () => positiveInteger(line.id, "盘点明细"));
    if (!Object.hasOwn(line, "countedQuantity")) stocktakeFault(f("countedQuantity"), "未盘数量必须明确为null，不能省略或默认零");
    return { id: lineId, productId: line.productId == null ? null : stocktakeField(f("productId"), () => positiveInteger(line.productId, "商品")),
      batchNumber: stocktakeField(f("batchNumber"), () => optionalText(line.batchNumber, "批次", 100)), countedQuantity: line.countedQuantity === null ? null : stocktakeDecimal(line.countedQuantity, f("countedQuantity")),
      reason: stocktakeField(f("reason"), () => optionalText(line.reason, "盘点差异原因", 500)), unitCost: line.unitCost == null || line.unitCost === "" ? null : stocktakeDecimal(line.unitCost, f("unitCost")),
      zeroCostReason: stocktakeField(f("zeroCostReason"), () => optionalText(line.zeroCostReason, "零成本依据", 500)), customValues: stocktakeField(f("customValues"), () => jsonRecord(line.customValues, "明细自定义字段")) };
  });
  const ids = lines.filter(l => l.id != null).map(l => l.id);
  if (new Set(ids).size !== ids.length) stocktakeFault("lines", "同一盘点明细重复提交");
  return { action, requestId, reason, id, revision, documentCustomValues: jsonRecord(payload.documentCustomValues, "库存单据自定义字段"), lines };
}
