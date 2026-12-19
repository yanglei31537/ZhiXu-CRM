export const AI_CAPABILITY_IDS = ["crm.today", "crm.email", "inventory.search", "orders.search", "customers.search", "customers.create", "warehouse.receive", "warehouse.ship", "crm.followup", "quotations.create", "orders.create", "orders.capture"] as const;
export type AiCapabilityId = typeof AI_CAPABILITY_IDS[number];
export type AiTaskStatus = "running" | "completed" | "needs_input" | "unsupported" | "failed";
export type AiModuleRef = { moduleId: number; revision: number };
export type AiBatchKind = "customers.create" | "crm.followup" | "quotations.create" | "orders.create" | "products.create" | "products.update" | "modules.add";
export type AiBatchView = {
  instruction?: string;
  revision: number;
  status: "ready" | "partial" | "done" | "cancelled";
  completed: number;
  size: number;
  rows: { label: string; summary: string; receipt?: string }[];
};
export type AiCard = {
  moduleRef?: AiModuleRef;
  title: string;
  columns: { key: string; label: string }[];
  rows: Record<string, string>[];
  source: string;
  observedAt: string;
  truncated: boolean;
  /** Derived from the explicit business sort and the next row, before truncation. */
  firstRank?: "unique" | "tied" | "missing";
};
export type AiResult = {
  status: Exclude<AiTaskStatus, "running">;
  text: string;
  capability: AiCapabilityId | null;
  mode: "model" | "direct";
  card?: AiCard;
  cards?: AiCard[];
  requiredPermissions?: import("./auth").CompanyPermission[];
  importCustomers?: boolean;
  guidance?: boolean;
  draft?: AiBusinessDraft;
  batch?: AiBatchView;
  /** Private payload. Discarded before serializing any task for the client. */
  sealedBatch?: string;
  moduleRefs?: AiModuleRef[];
  mail?: AiMailDraft;
  replacesTaskId?: string;
  retryFollowup?: { id: string; revision: number };
  superseded?: boolean;
  reviewId?: string;
};
export type AiDraftFields = { name?: string; contactName?: string; contactPhone?: string; email?: string; taxNumber?: string; businessDate?: string; warehouse?: string; subject?: string; content?: string; activityKind?: string; dueDate?: string; nextSubject?: string; nextContent?: string; nextDueDate?: string; validUntil?: string; taxRate?: string; notes?: string; lines?: { product: string; quantity: string; batchNumber: string; unitPrice?: string }[] };
export type AiBusinessDraft = {
  kind: "customers.create" | "warehouse.receive" | "warehouse.ship" | "crm.followup" | "quotations.create";
  status: "draft" | "posted";
  revision: number;
  query: string;
  fields: AiDraftFields;
  customerId?: number;
  orderId?: number;
  orderRevision?: number;
  warehouseId?: number;
  lines?: { id: number; quantity: string; batchNumber: string; unitPrice?: string }[];
  receipt?: string;
};
export type AiRowRef = { taskId: string; card: number; row: number };
export type AiConversation = { id: string; title: string; updatedAt: string };
export type AiTask = {
  id: string; input: string; module: string; status: AiTaskStatus;
  result: AiResult | null; createdAt: string;
};
export type AiPending = { capability: AiCapabilityId } | null;
export type AiCapabilityInfo = { id: AiCapabilityId; name: string; description: string; prompt: string };

export type AiMailDraft = {
  status: "draft" | "sending" | "sent" | "failed" | "unknown";
  revision: number; query: string; contactName?: string;
  customerId?: number; contactId?: number; subject: string; content: string;
  receipt?: string; recipient?: string; fingerprint?: string;
};
export type AiMailOptions = {
  sender: {ready:boolean; from:string; reason:string; revision:number};
  customers:{id:number;name:string;code:string}[];
  contacts:{id:number;customerId:number;name:string;email:string}[];
  customerId?:number; contactId?:number; truncated:boolean;
};
