export type AccountLedgerRow = {
  id: number; businessDate: string; eventType: "payment" | "reversal" | "refund" | "refund_reversal";
  billId: number; billNumber: string; direction: "receivable" | "payable"; sourceType: "sales_order" | "purchase_receipt" | "module_record";
  sourceId: number; sourceInventoryDocumentId: number | null; sourceNumber: string; partyName: string;
  amount: string; inflow: string; outflow: string; netMovement: string; recordedBalance: string;
  reversalOfId: number | null; reversed: boolean; reference: string; notes: string; reason: string; createdBy: string; createdAt: string;
};
export type AccountLedgerPayload = {
  account: { id: number; code: string; name: string; accountType: "cash" | "bank"; currency: string; status: string };
  filters: { dateFrom: string; dateTo: string }; total: number; page: number; pageSize: number;
  summary: { openingBalance: string; inflow: string; outflow: string; netMovement: string; closingBalance: string; basis: "recorded_events_only" };
  rows: AccountLedgerRow[];
};
export function accountLedgerEventLabel(row: Pick<AccountLedgerRow, "direction" | "eventType">): string {
  if (row.eventType === "payment") return row.direction === "receivable" ? "收款登记" : "付款登记";
  if (row.eventType === "reversal") return row.direction === "receivable" ? "收款冲销（收入冲减）" : "付款冲销（支出冲减）";
  if (row.eventType === "refund") return row.direction === "receivable" ? "向客户退款登记" : "收到供应商退款登记";
  return row.direction === "receivable" ? "客户退款冲销（支出冲减）" : "供应商退款冲销（收入冲减）";
}
export function accountLedgerMoney(value: string): string {
  const [whole, fraction] = value.split(".");
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction ?? "00"}`;
}
export function checkedAccountLedger(value: unknown, expected: { accountId: number; dateFrom: string; dateTo: string; page: number; pageSize: number }): AccountLedgerPayload {
  const fail = (): never => { throw new Error("服务器返回的资金流水不完整或与查询不符，请重新加载。"); };
  const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : fail();
  const positive = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const money = (v: unknown) => typeof v === "string" && v.length <= 40 && /^-?\d+\.\d{2}$/.test(v);
  const p = object(value), account = object(p.account), filters = object(p.filters), summary = object(p.summary);
  if (account.id !== expected.accountId || !["code", "name", "currency", "status"].every(k => typeof account[k] === "string") || !["cash", "bank"].includes(String(account.accountType))
    || filters.dateFrom !== expected.dateFrom || filters.dateTo !== expected.dateTo || p.page !== expected.page || p.pageSize !== expected.pageSize
    || typeof p.total !== "number" || !Number.isSafeInteger(p.total) || p.total < 0 || expected.page > Math.max(1, Math.ceil(p.total / expected.pageSize))
    || summary.basis !== "recorded_events_only" || !["openingBalance", "inflow", "outflow", "netMovement", "closingBalance"].every(k => money(summary[k]))
    || !Array.isArray(p.rows) || p.rows.length !== Math.min(expected.pageSize, Math.max(0, p.total - (expected.page - 1) * expected.pageSize))) fail();
  let previous: Record<string, unknown> | null = null;
  for (const value of p.rows as unknown[]) {
    const r = object(value);
    if (!positive(r.id) || !positive(r.billId) || !positive(r.sourceId) || (r.sourceInventoryDocumentId !== null && !positive(r.sourceInventoryDocumentId))
      || !["payment", "reversal", "refund", "refund_reversal"].includes(String(r.eventType)) || !["receivable", "payable"].includes(String(r.direction))
      || !["sales_order", "purchase_receipt", "module_record"].includes(String(r.sourceType)) || !["amount", "inflow", "outflow", "netMovement", "recordedBalance"].every(k => money(r[k]))
      || !["businessDate", "billNumber", "sourceNumber", "partyName", "reference", "notes", "reason", "createdBy", "createdAt"].every(k => typeof r[k] === "string")
      || (r.reversalOfId !== null && !positive(r.reversalOfId)) || typeof r.reversed !== "boolean"
      || (previous && (String(previous.businessDate) > String(r.businessDate) || (previous.businessDate === r.businessDate && Number(previous.id) >= Number(r.id))))) fail();
    previous = r;
  }
  return value as AccountLedgerPayload;
}
