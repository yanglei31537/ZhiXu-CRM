/** Current confirmed receivables/payables, not historical as-of accounting or bank balances. */
export type SettlementBillDirection = "receivable" | "payable";
export type SettlementBillStatus = "open" | "partial" | "settled" | "refund_due" | "cancelled";
export type SettlementBillAgingBucket = "not_due" | "overdue_1_30" | "overdue_31_60" | "overdue_61_90" | "overdue_91_plus" | "no_due_date";
export type SettlementBillsFilters = {
  q: string; direction: "" | SettlementBillDirection; status: "" | SettlementBillStatus;
  customerId: number | null; supplierId: number | null;
  sourceType: "" | "sales_order" | "purchase_receipt" | "module_record"; sourceId: number | null;
  dateFrom: string; dateTo: string; agingBucket: "" | SettlementBillAgingBucket;
};
/** Deliberately no unbounded payments/credits arrays; use their separately paginated readers. */
export type SettlementBillHeader = {
  id: number; billNumber: string; direction: SettlementBillDirection; currency: "CNY";
  sourceType: "sales_order" | "purchase_receipt" | "module_record"; sourceId: number; sourceNumber: string;
  sourceInventoryDocumentId: number | null; partyName: string;
  businessDate: string; dueDate: string | null; latestLedgerDate: string;
  amount: string; creditAmount: string; netAmount: string; paidAmount: string;
  remainingAmount: string; refundDueAmount: string;
  status: SettlementBillStatus; revision: number; notes: string; cancelReason: string;
  createdBy: string; createdAt: string; paymentCount: number; creditCount: number;
  agingBucket: SettlementBillAgingBucket | null; overdueDays: number | null;
};
export type SettlementBillsSummary = {
  direction: SettlementBillDirection; currency: "CNY";
  billCount: number; cancelledBillCount: number; outstandingBillCount: number;
  /** All money totals exclude cancelled bills; ageing contains only positive current remaining amounts. */
  amount: string; creditAmount: string; netAmount: string; paidAmount: string;
  remainingAmount: string; refundDueAmount: string;
  aging: Record<SettlementBillAgingBucket, string>;
};
export type SettlementBillsBasis = {
  asOfDate: string; timeZone: "Asia/Shanghai";
  balanceBasis: "current_confirmed_bills";
  dateBasis: "bill_business_date";
  summaryBasis: "filtered_non_cancelled_bills";
};
export type SettlementBillsListing = SettlementBillsBasis & {
  companyId: number; bills: SettlementBillHeader[]; total: number; page: number; pageSize: number;
  filters: SettlementBillsFilters; summary: SettlementBillsSummary[];
};
export type SettlementBillDetailResponse = SettlementBillsBasis & { companyId: number; bill: SettlementBillHeader };
export type SettlementBillCredit = {
  id: number; allocationId: number; creditNumber: string; returnId: number;
  kind: "sales_return" | "purchase_return"; businessDate: string;
  /** Actual portion allocated to THIS bill, never the full return credit repeated for each bill. */
  amount: string; reason: string; createdBy: string; createdAt: string;
};
export type SettlementBillCreditsResponse = {
  companyId: number; billId: number; billRevision: number; credits: SettlementBillCredit[];
  total: number; page: number; pageSize: number;
};
export type SettlementBillsResponse = SettlementBillsListing | SettlementBillDetailResponse | SettlementBillCreditsResponse;
