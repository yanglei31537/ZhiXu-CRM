import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const source = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
test("transfer mutation authenticates company, origin and approval/correction gates", async () => {
  const route = await source("app/api/inventory-transfers/route.ts");
  for (const permission of ["inventory.read", "inventory.write", "inventory.approve", "records.correct"]) assert.ok(route.includes(`"${permission}"`));
  assert.ok(route.indexOf("requireMutationOrigin(request)") < route.indexOf("request.json()"));
});
test("transfers share stock lock and decimal engine, keep inverse history and reject subsequent-cost reversal", async () => {
  const service = await source("lib/inventory-transfer-service.ts");
  assert.match(service, /zhixu-inventory-adjust-v1/); assert.match(service, /purchaseDecimal/); assert.match(service, /quantity_on_hand-quantity_reserved>=\?::numeric/);
  for (const code of ["idempotency_conflict", "transfer_unit_mismatch", "transfer_reversal_later_movement", "transfer_backdate_conflict", "transfer_reversal_stock_conflict"]) assert.ok(service.includes(code));
  assert.doesNotMatch(service, /DELETE FROM|UPDATE inventory_movements|INSERT INTO settlement|INSERT INTO orders/);
  assert.match(service, /valuation_rounding_difference=/);
});
test("migration protects immutable movement pairs, residual calculations and tenant references", async () => {
  const migration = await source("drizzle-postgres/0040_inventory_transfers.sql") + await source("drizzle-postgres/0042_inventory_transfer_guards.sql");
  assert.match(migration, /equal and opposite quantity and cost/); assert.match(migration, /Reversal must preserve and negate/);
  assert.match(migration, /inventory_transfer_lines_parent_fk/); assert.match(migration, /transfer_product_unit_guard/);
  assert.ok(migration.indexOf('CREATE UNIQUE INDEX "inventory_transfers_identity_company_uidx"') < migration.indexOf('ADD CONSTRAINT "inventory_transfer_lines_parent_fk"'));
});
