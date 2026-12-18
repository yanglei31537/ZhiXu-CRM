/** Browser-safe output contract; no database or financial-ledger dependencies. */
export const PURCHASE_RECEIPT_OUTPUT_LIMITS = { documents: 5000, rows: 20000, receiptLines: 100, bytes: 8 * 1024 * 1024 } as const;
export type PurchaseReceiptOutputFilters = {
  q?: string; dateFrom?: string; dateTo?: string;
  supplierId?: string | number | null; warehouseId?: string | number | null; purchaseOrderId?: string | number | null;
  returnState?: "" | "none" | "partial" | "full";
};
export type PurchaseReceiptOutputSelection = { receiptId: number; filters?: never } | { receiptId?: never; filters: PurchaseReceiptOutputFilters };
export function purchaseReceiptOutputUrl(companyId: number, selection: PurchaseReceiptOutputSelection, scope: "summary" | "detail", format: "csv" | "html") {
  const params = new URLSearchParams({ companyId: String(companyId), scope, format });
  if (selection.receiptId) params.set("id", String(selection.receiptId));
  else for (const key of ["q", "dateFrom", "dateTo", "supplierId", "warehouseId", "purchaseOrderId", "returnState"] as const) {
    const value = selection.filters?.[key];
    if (value != null && String(value).trim()) params.set(key, String(value).trim());
  }
  return `/api/purchasing/receipts/output?${params}`;
}
