// Navigation is routed by the current company workspace; every API checks its own permissions.
export type GrowthTool = "orders" | "pool" | "forecast" | "automation" | "receipts" | "cases" | "merge" | "repeat" | "simulator" | "decision" | "migration";
export type GrowthTarget = "quotation" | "order" | "opportunity" | "customer" | "bill" | "activity" | "return";
export type GrowthProps = {
  companyId: number;
  currentUserId: number;
  permissions: string[];
  onChanged?: () => void | Promise<void>;
  onOpen?: (target: GrowthTarget, id: number) => void;
  onTool?: (tool: GrowthTool, targetId?: number) => void;
  targetId?: number;
};
