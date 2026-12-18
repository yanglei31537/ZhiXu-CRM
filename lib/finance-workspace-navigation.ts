export const FINANCE_WORKSPACE_VIEWS = {
  "settlement-receivables": "receivable",
  "settlement-payables": "payable",
  "settlement-payments": "payments",
  "cash-accounts": "accounts",
  "cash-ledger": "ledger",
} as const;

export type FinanceWorkspaceSection = keyof typeof FINANCE_WORKSPACE_VIEWS;

/** Old customer-overview links remain valid; an unknown bill direction is resolved by its real detail GET. */
export function canonicalFinanceSection(section: string): string {
  return section === "settlements" ? "settlement-receivables" : section;
}

export function financeWorkspaceView(section: string) {
  return Object.hasOwn(FINANCE_WORKSPACE_VIEWS, section)
    ? FINANCE_WORKSPACE_VIEWS[section as FinanceWorkspaceSection] : null;
}

export function settlementBillWorkspace(direction: "receivable" | "payable"): FinanceWorkspaceSection {
  return direction === "payable" ? "settlement-payables" : "settlement-receivables";
}

export function recoveredWorkspaceTarget(target: { kind: string; id: number }) {
  if (!Number.isSafeInteger(target.id) || target.id <= 0) return null;
  if (target.kind === "order") return { module: "sales-fulfillment" as const, id: target.id };
  if (target.kind === "settlement_bill") return { module: "settlement-receivables" as const, id: target.id };
  if (target.kind === "cash_account") return { module: "cash-accounts" as const, accountId: target.id };
  if (target.kind === "warehouse_location") return { module: "warehouse-locations" as const, id: target.id };
  return null;
}
