import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const source = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("shipment requires stock execution and approval permissions on server", async () => {
  const route = await source("app/api/sales-fulfillment/route.ts");
  assert.ok(route.indexOf("requireMutationOrigin(request)") < route.indexOf("request.json()"));
  for (const permission of ["orders.read", "inventory.read", "inventory.write", "inventory.approve", "records.correct", "orders.write"]) assert.ok(route.includes(`"${permission}"`));
});
test("sales stock posting preserves source ownership chronological cost and reservations", async () => {
  const service = await source("lib/sales-fulfillment-service.ts"), migration = await source("drizzle-postgres/0033_sales_order_fulfillment.sql");
  assert.match(service, /zhixu-inventory-adjust-v1/);
  assert.match(service, /quantity_on_hand-quantity_reserved\+\?::numeric>=\?::numeric AND quantity_reserved>=\?::numeric/);
  assert.match(service, /planReservationConsumption\(tx, companyId, lineId, warehouseId, productId, batchNumber, quantity, businessDate\)/);
  assert.match(service, /quantity_reserved=quantity_reserved-\?::numeric/);
  assert.match(service, /sales_over_shipment/); assert.match(service, /shipment_backdate_conflict/); assert.match(service, /sales_unit_mismatch/);
  assert.match(service, /UPDATE order_items SET product_id=\?,updated_at=CURRENT_TIMESTAMP/);
  assert.doesNotMatch(service, /UPDATE order_items SET product_code|UPDATE inventory_movements|DELETE FROM/);
  assert.match(migration, /sales_shipment_lines_order_source_fk/); assert.match(migration, /sales_shipment_lines_inventory_source_fk/);
});
