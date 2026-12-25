export type DesktopWindowScope = { companyId: number; userId: number };
export type DesktopWindowTarget = {
  module: string; id?: number; warehouseId?: number; customerId?: number; orderId?: number;
  accountId?: number; paymentId?: number; sourceType?: 'sales_order' | 'purchase_receipt'; sourceId?: number;
  entity?: 'contact' | 'opportunity' | 'activity';
  tool?: import('./growth-types').GrowthTool; inboxId?: number; poolView?: "pending" | "overdue";
  sourceModule?: string; conversationId?: string;
  searchDetail?: { kind: 'order' | 'customer' | 'customer_group' | 'customer_entity' | 'org_unit'; id: number; customerId?: number; customerGroupId?: number; orgUnitId?: number };
};
export type DesktopWindowRequest = DesktopWindowScope & { target: DesktopWindowTarget };
export const DESKTOP_MODULES: readonly string[];
export const CHAT_WINDOW_SIZE: Readonly<{ width: number; height: number; minWidth: number }>;
export function validateDesktopWindowTarget(input: unknown): DesktopWindowTarget | null;
export function hasDesktopWindowFlag(search: string): boolean;
export function readDesktopWindowContext(search: string): DesktopWindowScope | null;
export function readDesktopWindowTarget(search: string, hash: string): DesktopWindowTarget | null;
export function desktopWindowName(scope: DesktopWindowScope, module: string, id?: number): string;
export function buildDesktopWindowUrl(baseUrl: string, request: DesktopWindowRequest): string;
