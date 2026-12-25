import type { GrowthTarget } from "./growth-types";

export const triggerKinds = [
  "quote_expiring", "quote_silent", "converted_open", "followup_late", "task_late",
  "bill_late", "order_waiting", "stock_short", "customer_idle", "mail_unread",
] as const;
export type TriggerKind = typeof triggerKinds[number];

type Trigger = {
  label: string;
  action: string;
  target: GrowthTarget;
  permissions: string[];
  threshold: string;
  days: number;
  minimum: number;
  priority: 1 | 2 | 3;
};
const crm = ["customers.read", "crm.read"];
const quotes = ["orders.read", "quotations.read"];
export const automationPermissions = [...crm, "customers.write"];
export const managePermissions = [...automationPermissions, "company.manage", "members.read", "records.correct"];

export const triggers: Record<TriggerKind, Trigger> = {
  quote_expiring: { label: "报价临期", action: "确认客户意向和报价有效期", target: "quotation",
    permissions: quotes, threshold: "距到期至多", days: 3, minimum: 0, priority: 1 },
  quote_silent: { label: "批准后无跟进", action: "联系客户并登记跟进", target: "quotation",
    permissions: [...quotes, ...crm], threshold: "批准后至少", days: 3, minimum: 1, priority: 2 },
  converted_open: { label: "已转单商机仍开放", action: "核对转单情况，人工确认商机阶段", target: "opportunity",
    permissions: [...quotes, ...crm], threshold: "转单后至少", days: 0, minimum: 0, priority: 2 },
  followup_late: { label: "商机跟进逾期", action: "回访并更新下次跟进日期", target: "opportunity",
    permissions: crm, threshold: "逾期至少", days: 1, minimum: 1, priority: 1 },
  task_late: { label: "待办逾期", action: "核实进度并处理原待办", target: "activity",
    permissions: crm, threshold: "逾期至少", days: 1, minimum: 1, priority: 2 },
  bill_late: { label: "应收逾期", action: "核对账单和到账记录", target: "bill",
    permissions: ["finance.read"], threshold: "逾期至少", days: 1, minimum: 1, priority: 1 },
  order_waiting: { label: "下单后未发齐", action: "核实交期和剩余发货安排", target: "order",
    permissions: ["orders.read"], threshold: "下单后至少", days: 7, minimum: 1, priority: 2 },
  stock_short: { label: "发货缺货风险", action: "核对预占和可用库存，安排补货", target: "order",
    permissions: ["orders.read", "inventory.read"], threshold: "下单后至少", days: 0, minimum: 0, priority: 1 },
  customer_idle: { label: "客户长期未下单", action: "了解近期需求并安排回访", target: "customer",
    permissions: ["customers.read", "orders.read"], threshold: "距最近一单至少", days: 90, minimum: 1, priority: 3 },
  mail_unread: { label: "客户来信未读", action: "到客户来信核对原件并人工处理", target: "activity",
    permissions: [...crm, "email.read"], threshold: "收到后至少", days: 1, minimum: 0, priority: 2 },
};

export function includesAll(actual: readonly string[], required: readonly string[]) {
  return required.every(permission => actual.includes(permission));
}

export type AutomationSuggestion = {
  kind: TriggerKind;
  title: string;
  reason: string;
  action: string;
  target: GrowthTarget;
  id: number;
  date: string;
  priority: number;
  customerId: number | null;
  ownerUserId: number | null;
  taskId: number | null;
  taskState: string | null;
};

export type RuleInput = {
  kind: TriggerKind;
  days: number;
  dueDays: number;
  assignment: "source" | "fixed";
  assigneeId: number;
  action: "task" | "escalate";
  supervisorId: number | null;
  escalationDays: number;
};
export type AutomationRule = RuleInput & {
  enabled: boolean;
  revision: number;
  creatorId: number;
  lastRun: string | null;
};
export type AutomationMember = {
  id: number;
  name: string;
  kinds: TriggerKind[];
  supervisor: boolean;
};
export type AutomationRun = {
  kind: TriggerKind;
  mode: "scheduled" | "manual" | "preview" | "claim";
  created: number;
  escalated: number;
  message: string;
  failed: boolean;
  at: string;
};
export type PreviewRow = AutomationSuggestion & { recipient: string; escalate: boolean };
export type AutomationDashboard = {
  items: AutomationSuggestion[];
  hasMore: boolean;
  kinds: TriggerKind[];
  thresholds: Partial<Record<TriggerKind, number>>;
  rules: AutomationRule[];
  members: AutomationMember[];
  runs: AutomationRun[];
  canManage: boolean;
  canCreate: boolean;
  today: string;
};
