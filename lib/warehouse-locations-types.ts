/** Location master data only. Nothing in this contract represents stock held at a location. */
export const WAREHOUSE_LOCATION_KINDS = ["zone", "rack", "bin"] as const;
export type WarehouseLocationKind = typeof WAREHOUSE_LOCATION_KINDS[number];
export const WAREHOUSE_LOCATION_STATUSES = ["active", "archived"] as const;
export type WarehouseLocationStatus = typeof WAREHOUSE_LOCATION_STATUSES[number];
export const WAREHOUSE_LOCATION_KIND_LABELS: Record<WarehouseLocationKind, string> = { zone: "库区", rack: "货架", bin: "货位" };
export type WarehouseLocationPathEntry = { id: number; code: string; name: string; kind: WarehouseLocationKind };
export type WarehouseLocation = {
  id: number; companyId: number; warehouseId: number; warehouseCode: string; warehouseName: string; warehouseStatus: WarehouseLocationStatus;
  parentId: number | null; kind: WarehouseLocationKind; code: string; name: string; status: WarehouseLocationStatus;
  notes: string; sortOrder: number; customValues: Record<string, unknown>; revision: number;
  createdByUserId: number; updatedByUserId: number; createdBy: string; updatedBy: string; createdAt: string; updatedAt: string;
  /** Current path includes this node, at most zone -> rack -> bin. Versions retain their own historical path. */
  path: WarehouseLocationPathEntry[]; effectiveActive: boolean; directChildCount: number; hasChildren: boolean;
};
export type WarehouseLocationVersion = {
  id: number; locationId: number; revision: number; action: "create" | "update" | "archive" | "restore";
  reason: string; actorUserId: number; actorDisplayName: string; requestId: string; createdAt: string;
  snapshot: WarehouseLocation;
};
export type WarehouseLocationWarehouse = {
  id: number; code: string; name: string; status: WarehouseLocationStatus; selectable: boolean;
};
export type WarehouseLocationFilters = {
  q: string; status: "" | WarehouseLocationStatus; kind: "" | WarehouseLocationKind;
  warehouseId: number | null; parentId: number | null; includeDescendants: boolean;
};
export type WarehouseLocationsReadMode = "list" | "children" | "detail" | "history" | "warehouses" | "parents";
export type WarehouseLocationsReadQuery = {
  companyId: number; mode: WarehouseLocationsReadMode; id: number | null; page: number; pageSize: number; filters: WarehouseLocationFilters;
};
type Basis = { companyId: number; basis: "location_master_data_only" };
type Page<T> = { rows: T[]; total: number; page: number; pageSize: number; filters: WarehouseLocationFilters };
export type WarehouseLocationsList = Basis & Page<WarehouseLocation> & { mode: "list" | "children" };
export type WarehouseLocationDetail = Basis & { mode: "detail"; location: WarehouseLocation };
export type WarehouseLocationsHistory = Basis & Page<WarehouseLocationVersion> & { mode: "history"; locationId: number; currentRevision: number };
export type WarehouseLocationWarehouses = Basis & Page<WarehouseLocationWarehouse> & { mode: "warehouses" };
export type WarehouseLocationParents = Basis & Page<WarehouseLocation & { selectable: boolean }> & { mode: "parents"; rootAllowed: boolean };
export type WarehouseLocationsResponse = WarehouseLocationsList | WarehouseLocationDetail | WarehouseLocationsHistory | WarehouseLocationWarehouses | WarehouseLocationParents;
