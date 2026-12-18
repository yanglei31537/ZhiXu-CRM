/** Explicit quantity-only projections, also applied to saved mutation replies. */
type Row = Record<string, unknown>;
const pick = (row: Row, keys: string) => Object.fromEntries(keys.split(" ").filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
export type WarehouseOperationRow = Record<string, unknown>;
export function warehouseOperation(row: Row, kind: string): Row {
  const fields = kind === "transfers"
    ? "id documentId transferNumber businessDate sourceWarehouseId targetWarehouseId sourceWarehouseName targetWarehouseName status revision createdBy createdAt"
    : kind === "stocktakes" ? "id number warehouseId warehouseCode warehouseName status revision snapshotDate lineCount countedLineCount differenceCount documentId documentNumber"
    : kind === "locations" ? "id warehouseId warehouseCode warehouseName parentId kind code name status revision sortOrder effectiveActive"
    : "id documentNumber documentType businessDate warehouseId warehouseName targetWarehouseName status revision lineCount netMovementQuantity";
  const result = pick(row, fields);
  if (Array.isArray(row.lines)) result.lines = row.lines.map(line => pick(line as Row, "id lineNumber productId productCode productName unit quantity sourceBatchNumber targetBatchNumber batchNumber bookQuantity reservedQuantity countedQuantity differenceQuantity"));
  if (Array.isArray(row.movements)) result.movements = row.movements.map(line => pick(line as Row, "id warehouseName movementType businessDate quantityDelta batchNumber"));
  return result;
}
export function warehouseOperationResponse(value: Row, kind: string): Row {
  const result = pick(value, "total page pageSize replayed stockTruncated");
  const many = kind === "locations" ? "rows" : kind === "stocktakes" ? "stocktakes" : kind === "transfers" ? "transfers" : "documents";
  const one = kind === "locations" ? "location" : kind === "stocktakes" ? "stocktake" : kind === "transfers" ? "transfer" : "document";
  if (Array.isArray(value[many])) result.rows = (value[many] as Row[]).map(row => warehouseOperation(row, kind));
  if (value[one]) result.detail = warehouseOperation(value[one] as Row, kind);
  const options = value.options as Row | undefined;
  if (options) result.warehouses = Array.isArray(options.warehouses) ? (options.warehouses as Row[]).map(row => pick(row, "id code name batchManaged status")) : [];
  if (Array.isArray(value.stock)) result.stock = (value.stock as Row[]).map(row => pick(row, "productId productCode productName unit batchNumber quantityOnHand quantityReserved availableQuantity"));
  return result;
}
