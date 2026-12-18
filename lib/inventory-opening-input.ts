import { AuthError } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, optionalText, plainObject, positiveInteger, requiredText } from "./enterprise-api-security";

export const OPENING_STATUSES = ["draft", "approved", "cancelled", "reversed"] as const;
export const OPENING_ACTIONS = ["create", "create_from_migration", "approve", "cancel", "reverse"] as const;
export type OpeningLineInput = { productId: number; unit: string; quantity: string; unitCost: string; sourceAmount: string; batchNumber: string; zeroCostReason: string; sourceRecordId?: number; sourceRecordRevision?: number; sourceSnapshotHash?: string };
export class InventoryOpeningError extends AuthError {
  constructor(message: string, status: number, code: string, public readonly fieldErrors: Record<string, string> = {}) { super(message, status, code); }
}
export function openingFault(field: string, message: string, code = "invalid_inventory_opening", status = 400): never { throw new InventoryOpeningError(message, status, code, field ? { [field]: message } : {}); }
export function openingField<T>(name: string, fn: () => T): T { try { return fn(); } catch (e) { if (e instanceof InventoryOpeningError) throw e; return openingFault(name, e instanceof Error ? e.message : "字段无效"); } }
export function openingDecimal(value: unknown, field: string, scale = 6, integers = 14) {
  const v = typeof value === "string" ? value.trim() : typeof value === "number" && Number.isSafeInteger(value) ? String(value) : "";
  if (!new RegExp(`^\\d{1,${integers}}(?:\\.\\d{1,${scale}})?$`).test(v)) openingFault(field, `请填写非负数字，最多 ${integers} 位整数、${scale} 位小数；小数请用文本保留精度`);
  const [i, f = ""] = v.split("."); return `${BigInt(i)}${f.replace(/0+$/, "") ? `.${f.replace(/0+$/, "")}` : ""}`;
}
export function openingDay(value: unknown, field: string, cutoff = false) {
  const day = openingField(field, () => requiredText(value, cutoff ? "期初截止日" : "业务日期", 10));
  if (!isStrictCalendarDate(day) || day > businessToday() || (cutoff && day === businessToday())) openingFault(field, cutoff ? "期初必须使用已经结束的日期（早于北京时间今天）" : "业务日期无效或晚于今天");
  return day;
}
export function parseOpeningLines(value: unknown): OpeningLineInput[] {
  if (!Array.isArray(value) || !value.length || value.length > 500) openingFault("lines", "整仓期初必须包含 1-500 行，超过范围不能拆成多次承接");
  const lines = value.map((entry, index) => {
    const row = plainObject(entry), f = (key: string) => `lines.${index}.${key}`;
    assertOnlyKeys(row, ["productId", "unit", "quantity", "unitCost", "sourceAmount", "batchNumber", "zeroCostReason"]);
    const line: OpeningLineInput = {
      productId: openingField(f("productId"), () => positiveInteger(row.productId, "商品")),
      unit: openingField(f("unit"), () => requiredText(row.unit, "源计量单位", 50)),
      quantity: openingDecimal(row.quantity, f("quantity")), unitCost: openingDecimal(row.unitCost, f("unitCost")),
      sourceAmount: openingDecimal(row.sourceAmount, f("sourceAmount"), 2, 28),
      batchNumber: openingField(f("batchNumber"), () => optionalText(row.batchNumber, "批次", 100)),
      zeroCostReason: openingField(f("zeroCostReason"), () => optionalText(row.zeroCostReason, "零成本依据", 500)),
    };
    if (line.quantity !== "0" && line.unitCost === "0" && line.zeroCostReason.length < 4) openingFault(f("zeroCostReason"), "正数量零成本须明确填写至少 4 个字符的依据，缺失成本不能按零处理");
    return line;
  });
  if (new Set(lines.map(l => `${l.productId}\u0000${l.batchNumber}`)).size !== lines.length) openingFault("lines", "同仓商品和批次重复；请先核对合并来源，不能自动重复累加");
  return lines;
}
