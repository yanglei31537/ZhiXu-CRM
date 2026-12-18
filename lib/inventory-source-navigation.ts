/** Targets are resolved from same-company foreign keys, never by equating unrelated IDs. */
export type InventorySourceModule = "purchasing" | "purchase-receipts" | "sales-fulfillment" | "returns" | "production" | "inventory-transfers" | "inventory-opening" | "inventory-stocktakes";
export type InventorySourceLink = {
  module: InventorySourceModule;
  id: number;
  number: string;
  label: string;
  kind?: "sales_return" | "purchase_return";
};

export function canOpenInventorySource(link: InventorySourceLink, permissions: readonly string[]) {
  if (!Number.isSafeInteger(link.id) || link.id < 1 || !permissions.includes("inventory.read")) return false;
  switch (link.module) {
    case "purchasing": case "purchase-receipts": return permissions.includes("suppliers.read");
    case "sales-fulfillment": return permissions.includes("orders.read");
    case "returns": return link.kind === "sales_return" ? permissions.includes("orders.read") : link.kind === "purchase_return" && permissions.includes("suppliers.read");
    case "production": return permissions.includes("products.read");
    case "inventory-transfers": case "inventory-opening": case "inventory-stocktakes": return true;
    default: return false;
  }
}

export function inventorySourceRequestKey(id: number | null | undefined, requestKey?: string | number) {
  return Number.isSafeInteger(id) && Number(id) > 0 ? JSON.stringify([id, requestKey ?? null]) : null;
}
