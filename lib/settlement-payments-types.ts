/** Company-wide recorded cash events. Credits and opening-bank balances are deliberately absent. */
export type SettlementPaymentEventType = "payment" | "reversal" | "refund" | "refund_reversal";
export type SettlementPaymentFilters = {
  q: string; dateFrom: string; dateTo: string;
  direction: "" | "receivable" | "payable";
  cashDirection: "" | "inflow" | "outflow";
  eventType: "" | SettlementPaymentEventType;
  status: "" | "active" | "reversed";
  accountId: number | null; billId: number | null;
  sourceType: "" | "sales_order" | "purchase_receipt" | "module_record"; sourceId: number | null;
};
export type SettlementPaymentsQuery = {
  companyId: number; id: number | null; page: number; pageSize: number; filters: SettlementPaymentFilters;
};
export type SettlementPaymentRecord = {
  id: number; businessDate: string; eventType: SettlementPaymentEventType;
  cashDirection: "inflow" | "outflow"; status: "active" | "reversed";
  billId: number; billNumber: string; direction: "receivable" | "payable";
  sourceType: "sales_order" | "purchase_receipt" | "module_record"; sourceId: number;
  sourceInventoryDocumentId: number | null; sourceNumber: string; partyName: string;
  accountId: number; accountCode: string; accountName: string; accountType: "cash" | "bank";
  accountStatus: string; currency: string;
  amount: string; inflow: string; outflow: string; netMovement: string;
  reversalOfId: number | null; reversalId: number | null; reversed: boolean;
  reference: string; notes: string; reason: string;
  createdById: number; createdBy: string; createdAt: string;
};
export type SettlementPaymentsSummary = {
  currency: string; count: number; inflow: string; outflow: string; netMovement: string;
  basis: "recorded_events_only";
};
export type SettlementPaymentsList = {
  companyId: number; rows: SettlementPaymentRecord[]; total: number; page: number; pageSize: number;
  /** Same read snapshot as the events. Present only when filters.billId identifies one bill. */
  billRevision?: number;
  filters: SettlementPaymentFilters; summary: SettlementPaymentsSummary[];
  dateBasis: "payment_business_date"; referenceDataBasis: "current_account_and_actor_names";
};
export type SettlementPaymentDetail = {
  companyId: number; payment: SettlementPaymentRecord; relatedEvents: SettlementPaymentRecord[];
  dateBasis: "payment_business_date"; referenceDataBasis: "current_account_and_actor_names";
};
