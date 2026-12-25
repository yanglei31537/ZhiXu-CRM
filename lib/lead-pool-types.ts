export type PoolRules = {
  revision: number; holdingLimit: number; dailyLimit: number;
  recycleDays: number; rotation: number[];
};
export type PoolOption = { id: number; label: string; revision?: number; customerId?: number };
export type PoolEvent = {
  revision: number; action: string; owner: string; previous: string;
  actor: string; reason: string; activityId: number | null; at: string;
};
export type PoolEntry = {
  id: number; revision: number; title: string; kind: "customer" | "opportunity" | "lead";
  subtitle: string; customerId: number | null; opportunityId: number | null;
  ownerId: number | null; owner: string; previous: string; claimedAt: string | null;
  idleSince: string | null; updatedAt: string; retired: boolean; events: PoolEvent[];
};
export type PendingMail = {
  id: number; revision: number; from: string; subject: string; receivedAt: string;
  cause: "multiple" | "inactive" | "unknown"; truncated: boolean; attachments: number;
  decision: "pending" | "lead" | "link" | "dismiss"; resolvedBy: string; resolvedAt: string | null;
  entryId: number | null; messageId: number | null; activityId: number | null;
};
export type MailDetail = { text: string; candidates: PoolOption[] };
export const FIRST_FOLLOW_HOURS = 24;
export const poolViews = ["all","available","mine","overdue","retired","mail","resolved"] as const;
export type PoolView = typeof poolViews[number];
export type PoolPage = {
  canWrite: boolean; canManage: boolean; canMail: boolean;
  rules: PoolRules; members: PoolOption[];
  counts: { available: number; mine: number; today: number; pending: number; overdueFirstFollow: number };
  entries: PoolEntry[]; messages: PendingMail[]; total: number; page: number; pageSize: number;
};
export type PoolResult = {
  id?: number; activityId?: number; messageId?: number;
  recovered?: number; assigned?: number; replayed?: boolean;
};
