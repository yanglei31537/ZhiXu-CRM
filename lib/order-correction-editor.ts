import { orderCorrectionDecimal, orderCorrectionLineAmounts, orderCorrectionTaxSplit, orderCorrectionTotals } from "./order-correction-math";

type MoneySnapshot = { amountIncludingTax: string; amountExcludingTax: string; taxAmount: string; taxRate: string };
export type EditableOrderItem = MoneySnapshot & {
  id: number; lineNumber: number; productCode: string; productName: string; specification: string;
  quantity: string; unit: string; unitPrice: string; sourceSheet: string; sourceRow: number | null;
  originalAmounts: MoneySnapshot; calculationError?: string;
};
export type EditableOrderItemPatch = Partial<Pick<EditableOrderItem, "productCode" | "productName" | "specification" | "quantity" | "unit" | "unitPrice" | "amountIncludingTax" | "taxRate">>;

export function editableOrderItems(rows: readonly Record<string, unknown>[]): EditableOrderItem[] {
  return rows.map(row => {
    const money = { amountIncludingTax: String(row.amountIncludingTax ?? ""), amountExcludingTax: String(row.amountExcludingTax ?? ""), taxAmount: String(row.taxAmount ?? ""), taxRate: String(row.taxRate ?? "") };
    return { ...money, id: Number(row.id), lineNumber: Number(row.lineNumber), productCode: String(row.productCode ?? ""), productName: String(row.productName ?? ""), specification: String(row.specification ?? ""), quantity: String(row.quantity ?? ""), unit: String(row.unit ?? ""), unitPrice: String(row.unitPrice ?? ""), sourceSheet: String(row.sourceSheet ?? ""), sourceRow: row.sourceRow == null ? null : Number(row.sourceRow), originalAmounts: { ...money } };
  });
}

function refreshItemMoney(item: EditableOrderItem, reprice: boolean): EditableOrderItem {
  try {
    const gross = reprice ? orderCorrectionLineAmounts(item.quantity, item.unitPrice, item.taxRate).amountIncludingTax : orderCorrectionDecimal(item.amountIncludingTax, 2, "含税金额");
    const rate = orderCorrectionDecimal(item.taxRate, 6, "税率");
    // Mirror the server: unchanged gross/rate retain the original source tax split.
    const unchanged = gross === orderCorrectionDecimal(item.originalAmounts.amountIncludingTax, 2, "原含税金额") && rate === orderCorrectionDecimal(item.originalAmounts.taxRate, 6, "原税率");
    const split = unchanged ? { amountExcludingTax: item.originalAmounts.amountExcludingTax, taxAmount: item.originalAmounts.taxAmount } : orderCorrectionTaxSplit(gross, rate);
    return { ...item, ...(reprice ? { amountIncludingTax: gross } : {}), ...split, calculationError: undefined };
  } catch (error) { return { ...item, calculationError: error instanceof Error ? error.message : "商品行金额格式无效" }; }
}

export function patchEditableOrderItems(rows: readonly EditableOrderItem[], index: number, patch: EditableOrderItemPatch): EditableOrderItem[] {
  if (!rows[index]) return [...rows];
  if (Object.hasOwn(patch, "taxRate")) return rows.map((row, rowIndex) => refreshItemMoney({ ...row, ...(rowIndex === index ? patch : {}), taxRate: String(patch.taxRate ?? "") }, false));
  const reprice = Object.hasOwn(patch, "quantity") || Object.hasOwn(patch, "unitPrice"), moneyChanged = reprice || Object.hasOwn(patch, "amountIncludingTax");
  return rows.map((row, rowIndex) => rowIndex !== index ? row : moneyChanged ? refreshItemMoney({ ...row, ...patch }, reprice) : { ...row, ...patch });
}

export function inspectEditableOrderItems(rows: readonly EditableOrderItem[]) {
  const errors: Record<number, string> = {};
  for (const [index, item] of rows.entries()) {
    try {
      if (item.calculationError) throw new Error(item.calculationError);
      if (!item.productName.trim() || item.productName.trim().length > 200) throw new Error("商品名称必填，最多200字");
      if (item.productCode.trim().length > 100 || item.specification.trim().length > 200 || item.unit.trim().length > 32) throw new Error("商品编码、规格或单位超过长度限制");
      if (orderCorrectionDecimal(item.quantity, 4, "数量") === "0.0000") throw new Error("数量必须大于零");
      orderCorrectionDecimal(item.unitPrice, 4, "含税单价");
      orderCorrectionTotals([item]);
    } catch (error) { errors[index] = `第${item.lineNumber}行：${error instanceof Error ? error.message : "字段格式无效"}`; }
  }
  const firstInvalidIndex = Object.keys(errors).length ? Number(Object.keys(errors)[0]) : -1;
  if (firstInvalidIndex >= 0) return { totals: null, errors, firstInvalidIndex, error: errors[firstInvalidIndex] };
  try { return { totals: orderCorrectionTotals(rows), errors, firstInvalidIndex, error: "" }; }
  catch (error) { return { totals: null, errors, firstInvalidIndex, error: error instanceof Error ? error.message : "订单合计无效" }; }
}

/** Display exact decimal text without first converting money through binary Number. */
export function orderCorrectionMoney(value: unknown) {
  const text = String(value ?? "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return "待核对";
  const [whole, fraction = ""] = text.split(".");
  return `¥${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction.padEnd(2, "0")}`;
}
