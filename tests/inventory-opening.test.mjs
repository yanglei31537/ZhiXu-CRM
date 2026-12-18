import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const { openingDecimal, openingDay, parseOpeningLines } = await import("../lib/inventory-opening-input.ts");
const read = name => readFile(new URL(`../${name}`, import.meta.url), "utf8");
const line = extra => ({ productId: 1, unit: "个", quantity: "10", unitCost: "2", sourceAmount: "20", ...extra });

test("opening decimals preserve 14+6 inventory precision and reject missing, negative, exponent and unsafe numeric input", () => {
  assert.equal(openingDecimal("99999999999999.000001", "quantity"), "99999999999999.000001");
  assert.equal(openingDecimal("0001.250000", "quantity"), "1.25");
  for (const value of [null, undefined, "", "-1", "1e6", "0.0000001", "100000000000000", NaN, 1.25, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => openingDecimal(value, "quantity"), e => Boolean(e.fieldErrors.quantity));
  assert.equal(openingDecimal("1234567890123456789012345678.25", "sourceAmount", 2, 28), "1234567890123456789012345678.25");
});
test("opening costs, units and source amounts are explicit; zero stock differs from unexplained zero-cost stock", () => {
  assert.equal(parseOpeningLines([line({ quantity: "0", unitCost: "0", sourceAmount: "0" })])[0].quantity, "0");
  for (const key of ["unit", "quantity", "unitCost", "sourceAmount"]) assert.throws(() => parseOpeningLines([line({ [key]: "" })]), e => Boolean(e.fieldErrors[`lines.0.${key}`]));
  assert.throws(() => parseOpeningLines([line({ unitCost: "0", sourceAmount: "0" })]), e => Boolean(e.fieldErrors["lines.0.zeroCostReason"]));
  assert.equal(parseOpeningLines([line({ unitCost: "0", sourceAmount: "0", zeroCostReason: "赠品无账面成本" })]).length, 1);
});
test("whole-warehouse input rejects duplicate grains, unbounded splits and privilege fields", () => {
  assert.throws(() => parseOpeningLines([line({}), line({})]), e => Boolean(e.fieldErrors.lines));
  assert.throws(() => parseOpeningLines(Array.from({ length: 501 }, (_, i) => line({ productId: i + 1 }))), e => Boolean(e.fieldErrors.lines));
  assert.throws(() => parseOpeningLines([line({ userId: 1, role: "owner" })]), e => e.code === "unexpected_fields");
  assert.throws(() => openingDay("2099-01-01", "cutoffDate", true)); assert.throws(() => openingDay("2026-02-30", "cutoffDate", true));
});
test("DB cutoff is warehouse-wide, survives reversal, locks concurrent writers and excludes only matched source movements", async () => {
  const sql = await read("drizzle-postgres/0048_inventory_opening.sql");
  assert.match(sql, /pg_advisory_xact_lock\(hashtext\('zhixu-inventory-adjust-v1'\),NEW\.company_id\)/);
  assert.match(sql, /status IN\('approved','reversed'\)/); assert.match(sql, /NEW\.business_date<=cutoff/);
  assert.match(sql, /o\.warehouse_id=NEW\.warehouse_id/); assert.match(sql, /l\.product_id=NEW\.product_id/);
  assert.match(sql, /existing_m\.document_line_id=NEW\.document_line_id/);
  assert.match(sql, /ERRCODE='P0048'/); assert.match(sql, /DEFERRABLE INITIALLY DEFERRED/);
});
test("opening source chain never replays sales, procurement or finance and failed calls have no durable receipt", async () => {
  const service = await read("lib/inventory-opening-service.ts");
  assert.doesNotMatch(service, /(?:INSERT INTO|UPDATE|DELETE FROM)\s+(?:orders|purchase_orders|purchase_receipts|sales_shipments|settlement_bills|settlement_payments|users|company_members)\b/);
  assert.match(service, /Number\(prior\.actor_user_id\) !== actor\.id/); assert.match(service, /prior\.request_hash !== fingerprint/);
  assert.match(service, /sourceHash\(source\) !== row\.source_snapshot_hash/); assert.match(service, /INSERT INTO migration_record_versions/);
  assert.match(service, /INSERT INTO migration_results/); assert.match(service, /UPDATE migration_files f SET status='committed'/);
  assert.match(service, /同仓商品和批次|parseOpeningLines/); assert.match(service, /WITH RECURSIVE chain/);
});
test("permissions distinguish warehouse preparation, approval, reversal and actual migration commit", async () => {
  const route = await read("app/api/inventory/opening/route.ts");
  for (const permission of ["inventory.read", "inventory.write", "inventory.adjust", "inventory.approve", "records.correct", "migrations.read", "migrations.commit"]) assert.ok(route.includes(`"${permission}"`));
  assert.match(route, /requireMutationOrigin\(request\)/); assert.match(route, /source\?\.source_project_id/); assert.match(route, /fieldErrors: error\.fieldErrors/);
});
test("opening lines provide historical document identities and protect even zero-quantity product units", async () => {
  assert.match(await read("lib/inventory-documents-service.ts"), /LEFT JOIN inventory_opening_lines op/);
  assert.match(await read("app/api/products/route.ts"), /EXISTS \(SELECT 1 FROM inventory_opening_lines WHERE product_id=\? AND company_id=\?\)/);
  const fields = await read("lib/migration-v2.ts");
  for (const field of ["unit", "sourceAmount", "costBasis", "reservedQuantity", "locationCode", "zeroCostReason"]) assert.ok(fields.split("inventory_opening:")[1].split("],")[0].includes(`"${field}"`));
});
