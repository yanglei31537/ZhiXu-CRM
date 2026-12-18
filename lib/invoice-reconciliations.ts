export const INVOICE_RECONCILIATION_TYPES = [
  "red_only",
  "no_invoice_change",
] as const;

export type InvoiceReconciliationResolutionType = typeof INVOICE_RECONCILIATION_TYPES[number];

export type InvoiceReconciliationResolution = {
  resolutionType: InvoiceReconciliationResolutionType;
  resolutionNote: string;
  newInvoiceNumber: string | null;
  nextInvoiceStatus: "issued" | "pending";
};

export function parseInvoiceReconciliationResolution(
  payload: Record<string, unknown>,
  oldInvoiceNumber: string,
): { value: InvoiceReconciliationResolution; error?: never } | { value?: never; error: string } {
  const resolutionType = String(payload.resolutionType ?? "").trim() as InvoiceReconciliationResolutionType;
  const resolutionNote = String(payload.resolutionNote ?? payload.note ?? "").trim();
  const submittedInvoiceNumber = String(payload.newInvoiceNumber ?? "").trim();
  const normalizedOldInvoiceNumber = oldInvoiceNumber.trim();

  if (!INVOICE_RECONCILIATION_TYPES.includes(resolutionType)) {
    return { error: "对账处理类型无效" };
  }
  if (resolutionNote.length < 4 || resolutionNote.length > 500) {
    return { error: "请填写 4-500 字的对账处理说明" };
  }
  if (!normalizedOldInvoiceNumber || normalizedOldInvoiceNumber.length > 100 || /[\r\n]/.test(normalizedOldInvoiceNumber)) {
    return { error: "原发票号码缺失或格式无效，请先核对原开票记录" };
  }
  if (submittedInvoiceNumber.length > 100 || /[\r\n]/.test(submittedInvoiceNumber)) {
    return { error: "新发票号码格式无效或超过 100 个字符" };
  }

  if (resolutionType === "red_only") {
    if (submittedInvoiceNumber) return { error: "仅红冲时不能填写新发票号码" };
    return {
      value: { resolutionType, resolutionNote, newInvoiceNumber: null, nextInvoiceStatus: "pending" },
    };
  }

  if (submittedInvoiceNumber && submittedInvoiceNumber !== normalizedOldInvoiceNumber) {
    return { error: "选择无需变票时，新发票号码必须留空或与原发票号码一致" };
  }
  return {
    value: { resolutionType, resolutionNote, newInvoiceNumber: normalizedOldInvoiceNumber, nextInvoiceStatus: "issued" },
  };
}
