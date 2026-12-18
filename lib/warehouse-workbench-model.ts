/** Warehouse responses are allowlists. Never spread business records into this DTO. */
export type WarehouseLine = { id: number; productId: number | null; productCode: string; productName: string; unit: string; remainingQuantity: string };
export type WarehouseTask = { id: number; orderNumber: string; partnerName: string; status: string; revision: number; orderDate: string; warehouseId: number | null; warehouseName: string; remainingQuantity: string; lines?: WarehouseLine[] };
export type WarehouseOption = { id: number; code: string; name: string; batchManaged: boolean };
export type WarehouseStock = { id: number; warehouseId: number; warehouseName: string; productId: number; productCode: string; productName: string; unit: string; batchNumber: string; quantityOnHand: string; quantityReserved: string; availableQuantity: string };
export type WarehouseMovement = { id: number; documentNumber: string; warehouseName: string; productCode: string; productName: string; batchNumber: string; quantityDelta: string; businessDate: string; movementType: string };
export type WarehouseWorkbenchData = { rows: WarehouseStock[]; movements: WarehouseMovement[]; tasks: WarehouseTask[]; warehouses: WarehouseOption[]; total: number; page: number; pageSize: number; task?: WarehouseTask };
type Row = Record<string, unknown>;

export function warehouseTask(row: Row, kind: "shipping" | "receiving"): WarehouseTask {
  return { id: Number(row.id), orderNumber: String(row.orderNumber), partnerName: String(kind === "shipping" ? row.customerName : row.supplierName), status: String(row.status), revision: Number(row.revision), orderDate: String(row.orderDate), warehouseId: row.warehouseId == null ? null : Number(row.warehouseId), warehouseName: String(row.warehouseName ?? ""), remainingQuantity: String(row.remainingQuantity ?? "0"),
    ...(Array.isArray(row.lines) ? { lines: row.lines.map((line: Row) => ({ id: Number(line.id), productId: line.productId == null ? null : Number(line.productId), productCode: String(line.productCode), productName: String(line.productName), unit: String(line.unit ?? ""), remainingQuantity: String(line.remainingQuantity) })) } : {}) };
}
export function warehouseStock(row: Row): WarehouseStock {
  return { id: Number(row.id), warehouseId: Number(row.warehouseId), warehouseName: String(row.warehouseName), productId: Number(row.productId), productCode: String(row.productCode), productName: String(row.productName), unit: String(row.unit), batchNumber: String(row.batchNumber), quantityOnHand: String(row.quantityOnHand), quantityReserved: String(row.quantityReserved), availableQuantity: String(row.availableQuantity) };
}
export function warehouseMovement(row: Row): WarehouseMovement {
  return { id: Number(row.id), documentNumber: String(row.documentNumber), warehouseName: String(row.warehouseName), productCode: String(row.productCode), productName: String(row.productName), batchNumber: String(row.batchNumber), quantityDelta: String(row.quantityDelta), businessDate: String(row.businessDate), movementType: String(row.movementType) };
}
