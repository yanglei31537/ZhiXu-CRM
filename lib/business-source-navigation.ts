type SourceBill = {
  sourceType: string;
  sourceId: number;
  sourceInventoryDocumentId?: number | null;
};
export type SourceTarget = { module: "orders" | "inventory-documents" | "purchase-receipts" | "returns"; id: number };

export function validSourceId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

// A purchase receipt id is not an inventory document id. Only the server's
// company-scoped receipt lookup may supply the latter.
export function settlementSourceTarget(bill: SourceBill, permissions: readonly string[]): SourceTarget | null {
  if (bill.sourceType === "sales_order" && permissions.includes("orders.read") && validSourceId(bill.sourceId)) {
    return { module: "orders", id: bill.sourceId };
  }
  if (bill.sourceType === "purchase_receipt" && permissions.includes("suppliers.read") && permissions.includes("inventory.read") && validSourceId(bill.sourceId)) {
    return { module: "purchase-receipts", id: bill.sourceId };
  }
  if (bill.sourceType === "purchase_receipt" && permissions.includes("inventory.read") && validSourceId(bill.sourceInventoryDocumentId)) {
    return { module: "inventory-documents", id: bill.sourceInventoryDocumentId };
  }
  return null;
}

export function settlementReturnTarget(credit: { kind: string; returnId: number }, permissions: readonly string[]): SourceTarget | null {
  const permission = credit.kind === "sales_return" ? "orders.read" : credit.kind === "purchase_return" ? "suppliers.read" : null;
  return permission && permissions.includes(permission) && permissions.includes("inventory.read") && validSourceId(credit.returnId)
    ? { module: "returns", id: credit.returnId } : null;
}
