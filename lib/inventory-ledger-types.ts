export type InventoryLedgerMode = "balances" | "movements";
export type InventoryLedgerRow = {
  id: number; warehouseId: number; warehouseCode: string; warehouseName: string;
  productId: number; productCode: string; productName: string; unit: string; batchNumber: string;
  quantity?: string; quantityOnHand?: string; quantityReserved?: string; availableQuantity?: string; averageCost?: string; stockCost?: string; revision?: number; updatedAt?: string;
  customValues?: Record<string, unknown>; documentId?: number; documentNumber?: string; movementType?: string; businessDate?: string;
  quantityDelta?: string; unitCost?: string; costDelta?: string; actor?: string; createdAt?: string;
};
export type InventoryLedgerListing = {
  mode: InventoryLedgerMode; rows: InventoryLedgerRow[]; total: number; page: number; pageSize: number; totalPages: number;
  warehouses: Array<{ id: number; code: string; name: string; status: string }>;
};
