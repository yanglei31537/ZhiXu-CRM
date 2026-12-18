/** Client-safe read contracts. These are recorded cash events, not live bank balances. */
export type CashAccount = {
  id: number; code: string; name: string; accountType: "cash" | "bank";
  currency: "CNY"; status: "active" | "archived"; createdAt: string; createdBy: string;
  recordedInflow: string; recordedOutflow: string; recordedNetMovement: string;
  eventCount: number; lastBusinessDate: string | null;
};
export type CashAccountFilters = { q: string; accountType: "" | "cash" | "bank"; status: "" | "active" | "archived" };
export type CashAccountsListing = {
  companyId: number; accounts: CashAccount[]; total: number; page: number; pageSize: number;
  filters: CashAccountFilters; basis: "recorded_events_only";
};
export type CashAccountDetailResponse = { companyId: number; account: CashAccount; basis: "recorded_events_only" };
export type CashAccountsResponse = CashAccountsListing | CashAccountDetailResponse;
