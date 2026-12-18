import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const source = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("returns require correction and stock approval, scope source reads, and conceal financial summary without report permission", async () => {
  const route = await source("app/api/returns/route.ts");
  assert.ok(route.indexOf("requireMutationOrigin(request)") < route.indexOf("request.json()"));
  for (const permission of ["inventory.read", "inventory.write", "inventory.approve", "records.correct", "orders.read", "suppliers.read", "finance.read"]) assert.ok(route.includes(`"${permission}"`));
  assert.match(route, /params\.set\("kind", salesAllowed/);
  assert.match(route, /response\.returnDocument\.financial = null/);
});

test("returns use ordered shared locks and require the finance hook before committing inventory", async () => {
  const service = await source("lib/inventory-returns-service.ts");
  assert.ok(service.indexOf("zhixu-inventory-adjust-v1") < service.indexOf("zhixu-settlement-ledger-v1"));
  assert.match(service, /await applyCredit\(tx,/);
  assert.match(service, /summary = await getReturnCreditSummary\(db, companyId, id\)/);
  assert.match(service, /quantity_on_hand-quantity_reserved>=\?::numeric/);
  for (const code of ["return_quantity_exceeded", "return_product_unit_invalid", "return_backdate_conflict", "return_sale_amount_inconsistent", "idempotency_conflict"]) assert.ok(service.includes(code));
  assert.doesNotMatch(service, /UPDATE (?:orders|order_items|sales_shipment_lines|purchase_receipt_lines) SET/);
  assert.doesNotMatch(service, /DELETE FROM|UPDATE inventory_movements/);
});

test("return source lines have company, SKU, parent and physical posting foreign keys plus immutable posted history", async () => {
  const migration = await source("drizzle-postgres/0037_inventory_returns.sql");
  for (const name of ["inventory_returns_sales_source_fk", "inventory_returns_purchase_source_fk", "inventory_return_lines_sales_source_fk", "inventory_return_lines_purchase_source_fk", "inventory_return_lines_inventory_source_fk", "inventory_return_lines_quantity_check", "inventory_return_lines_amount_check"]) assert.ok(migration.includes(name));
  assert.match(migration, /BEFORE UPDATE OR DELETE ON inventory_return_lines/);
  assert.match(migration, /OLD\.financial_status='processed'/);
});
