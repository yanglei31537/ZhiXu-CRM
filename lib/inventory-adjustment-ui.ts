export type InventoryAdjustmentResponse = {
  document: { id: number; documentNumber: string; documentType: "adjustment"; businessDate: string; warehouseId: number; status: "posted"; revision: number; createdAt: string };
  balances: Array<{ id: number; productId: number; batchNumber: string; quantityOnHand: string; quantityReserved: string; availableQuantity: string; averageCost: string; revision: number }>;
  warnings: Array<{ code: string; productId: number; batchNumber: string; quantityOnHand: string; message: string }>;
  replayed: boolean;
};

/** A 2xx without the actual posted result is not evidence that a mutation succeeded. */
export function checkedInventoryAdjustmentResponse(value: unknown, payload: Record<string, unknown>): InventoryAdjustmentResponse {
  const fail = (): never => { throw new Error("库存调整结果不完整或与本次请求不符，尚不能确认过账结果"); };
  const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : fail();
  const positive = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const decimal = (v: unknown) => typeof v === "string" && v.length <= 40 && /^-?\d+(?:\.\d{1,6})?$/.test(v);
  const result = record(value), doc = record(result.document), lines = payload.lines;
  if (!positive(doc.id) || !positive(doc.revision) || doc.documentType !== "adjustment" || doc.status !== "posted" || typeof doc.documentNumber !== "string" || !doc.documentNumber.trim()
    || doc.warehouseId !== Number(payload.warehouseId) || doc.businessDate !== payload.businessDate || typeof doc.createdAt !== "string" || !doc.createdAt
    || typeof result.replayed !== "boolean" || !Array.isArray(lines) || !Array.isArray(result.balances) || result.balances.length !== lines.length || !Array.isArray(result.warnings)) fail();
  const expected = new Set((lines as unknown[]).map(line => { const l = record(line); return JSON.stringify([Number(l.productId), String(l.batchNumber ?? "").trim()]); }));
  for (const item of result.balances as unknown[]) {
    const b = record(item), key = JSON.stringify([b.productId, b.batchNumber]);
    if (!positive(b.id) || !positive(b.productId) || !positive(b.revision) || typeof b.batchNumber !== "string" || !expected.delete(key)
      || !["quantityOnHand", "quantityReserved", "availableQuantity", "averageCost"].every(k => decimal(b[k]))) fail();
  }
  if (expected.size) fail();
  for (const item of result.warnings as unknown[]) {
    const w = record(item);
    if (typeof w.code !== "string" || !positive(w.productId) || typeof w.batchNumber !== "string" || !decimal(w.quantityOnHand) || typeof w.message !== "string") fail();
  }
  return value as InventoryAdjustmentResponse;
}
