/** Client-safe read models. Quantities and money are exact decimal strings. */
export type PurchaseReceiptReturnState = "none" | "partial" | "full";
export type PurchaseReceiptNamedReference = { id: number; code: string; name: string; status: string };
export type PurchaseReceiptAmounts = { amountExcludingTax: string; taxAmount: string; amountIncludingTax: string };
export type PurchaseReceiptCapabilities = { canReadFinancial: boolean };
export type PurchaseReceiptRow = PurchaseReceiptAmounts & {
  id: number;
  businessDate: string;
  createdAt: string;
  createdById: number;
  createdBy: string;
  notes: string;
  purchaseOrder: { id: number; number: string; currentStatus: string };
  inventoryDocument: { id: number; number: string; status: string };
  supplier: PurchaseReceiptNamedReference;
  warehouse: PurchaseReceiptNamedReference;
  lineCount: number;
  returnState: PurchaseReceiptReturnState;
};
export type PurchaseReceiptLine = PurchaseReceiptAmounts & {
  id: number;
  receiptLineId: number;
  lineNumber: number;
  purchaseOrderLineId: number;
  purchaseOrderLineNumber: number;
  inventoryDocumentLineId: number;
  productId: number;
  productCode: string;
  productName: string;
  unit: string;
  batchNumber: string;
  quantity: string;
  returnedQuantity: string;
  returnableQuantity: string;
  netReceivedQuantity: string;
  unitPrice: string;
  taxRate: string;
};
export type PurchaseReceiptDetail = PurchaseReceiptRow & {
  lines: PurchaseReceiptLine[];
  returnCount: number;
  /** Omitted entirely without finance.read; never use zero to imply no bills. */
  billCount?: number;
};
export type PurchaseReceiptOptions = {
  options: { suppliers: PurchaseReceiptNamedReference[]; warehouses: PurchaseReceiptNamedReference[] };
  optionTotals: { suppliers: number; warehouses: number };
};
export type PurchaseReceiptsListing = PurchaseReceiptOptions & {
  companyId: number;
  receipts: PurchaseReceiptRow[];
  total: number;
  page: number;
  pageSize: number;
  summary: PurchaseReceiptAmounts & { receiptCount: number };
  capabilities: PurchaseReceiptCapabilities;
};
export type PurchaseReceiptDetailResponse = { companyId: number; receipt: PurchaseReceiptDetail; capabilities: PurchaseReceiptCapabilities };
export type PurchaseReceiptReturn = PurchaseReceiptAmounts & {
  id: number; number: string; businessDate: string; reason: string;
  inventoryDocumentId: number; createdAt: string; createdById: number; createdBy: string; lineCount: number;
};
export type PurchaseReceiptBill = {
  id: number; billNumber: string; direction: "payable"; sourceType: "purchase_receipt"; sourceId: number;
  sourceNumber: string; partyName: string; businessDate: string; dueDate: string | null;
  amount: string; creditAmount: string; netAmount: string; paidAmount: string; remainingAmount: string; refundDueAmount: string;
  status: "open" | "partial" | "settled" | "refund_due" | "cancelled"; revision: number;
  cancelReason: string; createdAt: string; createdById: number; createdBy: string;
};
export type PurchaseReceiptReturnsResponse = { companyId: number; receiptId: number; section: "returns"; returns: PurchaseReceiptReturn[]; total: number; page: number; pageSize: number };
export type PurchaseReceiptBillsResponse = { companyId: number; receiptId: number; section: "bills"; bills: PurchaseReceiptBill[]; total: number; page: number; pageSize: number };
export type PurchaseReceiptsOptionsResponse = PurchaseReceiptOptions & { companyId: number; capabilities: PurchaseReceiptCapabilities };
export type PurchaseReceiptsResponse = PurchaseReceiptsListing | PurchaseReceiptDetailResponse | PurchaseReceiptReturnsResponse | PurchaseReceiptBillsResponse | PurchaseReceiptsOptionsResponse;
