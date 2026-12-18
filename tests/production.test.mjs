import assert from "node:assert/strict";
import "../scripts/validation-typescript-loader.mjs";
import { readFile } from "node:fs/promises";
import test from "node:test";
const source = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("production routes enforce read, BOM, posting approval and correction permissions on the server", async () => {
  assert.match(await source("app/api/production/route.ts"), /export \{ GET, POST \} from "\.\.\/\.\.\/\.\.\/lib\/production-api"/);
  const route = await source("lib/production-api.ts");
  assert.ok(route.indexOf("requireMutationOrigin(request)") < route.indexOf("request.json()"));
  for (const permission of ["inventory.read", "products.read", "products.write", "inventory.write", "inventory.approve", "records.correct"]) assert.ok(route.includes(`"${permission}"`));
  assert.match(route, /\["approve", "issue", "complete", "return_all_and_close"\]\.includes\(action\)/);
  assert.match(route, /\["cancel", "return_all_and_close"\]\.includes\(action\)/);
});

test("BOM and work order preserve units, detect recursive cycles, and reject silent quantity rounding", async () => {
  const service = await source("lib/production-workflow-service.ts");
  assert.match(service, /WITH RECURSIVE edges/); assert.match(service, /production_bom_cycle/);
  assert.match(service, /production_quantity_precision/); assert.match(service, /production_unit_mismatch/);
  assert.match(service, /archiveBom\(tx, companyId, existing.id/);
  assert.doesNotMatch(service, /UPDATE production_bom_lines SET|DELETE FROM production_bom_lines/);
  assert.match(service, /async function updateWorkOrderDraft/); assert.match(service, /production_not_draft/);
});

test("production posts real whole-order stock once and retains costing limits explicitly", async () => {
  const service = await source("lib/production-workflow-service.ts");
  assert.ok(service.indexOf("zhixu-inventory-adjust-v1") < service.indexOf("zhixu-production-v1"));
  for (const check of ["production_full_issue_required", "production_insufficient_stock", "production_cancel_blocked", "production_backdate_conflict", "idempotency_conflict"]) assert.ok(service.includes(check));
  assert.match(service, /quantity_on_hand-quantity_reserved>=\?::numeric/);
  assert.match(service, /workInProgressCost/); assert.match(service, /roundingDifference/);
  assert.match(service, /accountingScope: "materials_only"/); assert.match(service, /partialProductionSupported: false/);
});

test("production database rejects partial fictional posting and mutation of historical snapshots", async () => {
  const migration = await source("drizzle-postgres/0039_production_material_flow.sql");
  assert.ok(migration.indexOf('CREATE UNIQUE INDEX "production_boms_identity_company_uidx"') < migration.indexOf('ADD CONSTRAINT "production_bom_lines_bom_company_fk"'));
  assert.match(migration, /production_work_order_consistency.*DEFERRABLE INITIALLY DEFERRED/);
  assert.match(migration, /issued_count<>material_count OR material_total<>i.material_cost/);
  assert.match(migration, /c\.material_cost<>i\.material_cost/);
  assert.match(migration, /production_issue_lines_immutable BEFORE UPDATE OR DELETE/);
  assert.match(migration, /production_completions_immutable BEFORE UPDATE OR DELETE/);
});

test("product search does not scan production history or BOMs", async () => {
  const { getProduction } = await import("../lib/production-service.ts");
  const queries = [];
  const db = { prepare(sql) { queries.push(sql); return { bind() { return this; }, async all() { return { results: [] }; } }; } };
  assert.deepEqual(await getProduction(db, 7, new URLSearchParams({ optionsOnly: "1", productQuery: "原料" })), { options: { products: [], warehouses: [] } });
  assert.equal(queries.length, 2);
  assert.ok(queries.every(sql => !sql.includes("production_")));
});
