export const mergeFields = {
  contactName: "联系人",
  contactPhone: "联系电话",
  invoiceAddress: "开票地址",
  invoicePhone: "开票电话",
} as const;
export type MergeField = keyof typeof mergeFields;
export const mergeKeys = Object.keys(mergeFields) as MergeField[];
export type MergeValues = Record<MergeField, string | null>;
export type MergeChanges = Partial<Record<MergeField, { before: string | null; after: string | null }>>;
export type MergeOption = {
  id: number; code: string; name: string; groupName: string; hasTax: boolean;
};
export type MergeCustomer = MergeOption & {
  groupId: number; groupVersion: number; isPrimary: boolean; status: string; groupStatus: string;
  taxNumber: string; version: number; fields: MergeValues; credit: boolean; inPool: boolean;
  creditVersion: number; hasOtherPrimary: boolean; hasActivePeers: boolean;
};
export type MergeImpact = {
  orders: number; confirmed: number; amount: string; pendingOrders: number;
  bills: number; net: string; collected: string; outstanding: string;
  opportunities: number; openDeals: number; tasks: number; activities: number;
  quotes: number; openQuotes: number; cases: number; openCases: number; contacts: number;
  units: number; owners: string; returns: number; refunds: string;
};
export type MergePreview = {
  master: MergeCustomer; source: MergeCustomer; included: number;
  left: MergeImpact; right: MergeImpact; blockers: string[]; version: string;
  undo: { id: number; changes: MergeChanges; retained: MergeField[]; status: string } | null;
};
export type MergeHistory = {
  id: number; masterId: number; sourceId: number; master: string; source: string;
  actor: string; createdAt: string; reason: string; fields: MergeField[];
  changes: MergeChanges; impact: { master: MergeImpact; source: MergeImpact; included: number };
  undoneAt: string | null; undoneBy: string | null; undoReason: string | null;
};
export type MergePage = {
  pairs: { first: MergeOption; second: MergeOption; reasons: string[] }[];
  history: MergeHistory[]; candidatesNext: boolean; historyNext: boolean;
};
export const mergePermissions = [
  "customers.read", "customers.write", "records.correct", "orders.read", "crm.read",
  "quotations.read", "finance.read", "inventory.read", "audit.read",
] as const;

// Numeric totals stay decimal strings until rendering, including large historical sums.
export function combinedAmount(left: string, right: string) {
  const cents = (value: string) => {
    if (!/^-?\d+(\.\d{1,2})?$/.test(value)) throw new Error("金额精度无效");
    const [whole, fraction = ""] = value.replace("-", "").split(".");
    return BigInt(whole + fraction.padEnd(2, "0")) * BigInt(value.startsWith("-") ? -1 : 1);
  };
  const total = (cents(left) + cents(right)).toString();
  const digits = total.replace("-", "").padStart(3, "0");
  return (total.startsWith("-") ? "-" : "") + digits.slice(0, -2) + "." + digits.slice(-2);
}

export function mergeBlockers(master: MergeCustomer, source: MergeCustomer, right: MergeImpact) {
  const problems: string[] = [];
  if (master.status === "archived" || source.status === "archived" || master.groupStatus !== "active" || source.groupStatus !== "active")
    problems.push("只能归并有效集团下的未归档主体。");
  if (master.taxNumber && source.taxNumber && master.taxNumber !== source.taxNumber)
    problems.push("两个税号不同，不能归并。请先核实法人主体。");
  else if (!master.taxNumber && source.taxNumber)
    problems.push("请将有税号的客户选为主档，保留其开票身份。");
  if (source.isPrimary && source.hasActivePeers) problems.push("归并后来源集团将失去主采购主体。请保留该主体为主档。");
  if (master.inPool || source.inPool) problems.push("请先处理公海中的客户归属。");
  if (source.credit) problems.push("来源仍启用授信策略，需先由财务核对。");
  if (right.pendingOrders) problems.push("来源有未完成或待开票的业务订单，请先处理。");
  if (right.openQuotes) problems.push("来源有尚未转单或作废的报价。");
  if (right.openDeals || right.tasks) problems.push("来源有未关闭商机或待办。请先处理，以免中断跟进。");
  if (right.openCases) problems.push("来源有未关闭的售后工单。");
  return problems;
}
