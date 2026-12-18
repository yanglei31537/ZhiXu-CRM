import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { purchaseDecimal, purchaseRequestFingerprint, PURCHASE_STATUSES } from "../lib/purchasing-input.ts";

test("purchase decimal normalization retains six-place precision without floats", () => {
  assert.equal(purchaseDecimal("00012.340000", "quantity"), "12.34");
  assert.equal(purchaseDecimal("999999999999.999999", "quantity", { positive: true }), "999999999999.999999");
  assert.equal(purchaseDecimal("0.000001", "quantity", { positive: true }), "0.000001");
  for (const invalid of ["-1", "1e3", "1.0000001", "1000000000000", "NaN", "", {}, null]) assert.throws(() => purchaseDecimal(invalid, "value"));
  assert.throws(() => purchaseDecimal("0", "quantity", { positive: true }));
  assert.throws(() => purchaseDecimal("1.000001", "rate", { rate: true }));
  assert.equal(purchaseDecimal("1.000000", "rate", { rate: true }), "1");
});

test("idempotency fingerprints ignore object key ordering but preserve semantic body differences", () => {
  assert.equal(purchaseRequestFingerprint({ requestId: "first", action: "create", lines: [{ a: 1, b: 2 }] }), purchaseRequestFingerprint({ lines: [{ b: 2, a: 1 }], action: "create", requestId: "second" }));
  assert.notEqual(purchaseRequestFingerprint({ quantity: "1" }), purchaseRequestFingerprint({ quantity: "2" }));
});

test("purchase writes share stock lock and use exact source foreign keys", async () => {
  const root = new URL("../", import.meta.url);
  const service = await readFile(new URL("lib/purchasing-service.ts", root), "utf8");
  const migration = await readFile(new URL("drizzle-postgres/0032_purchase_order_receiving.sql", root), "utf8");
  const route = await readFile(new URL("app/api/purchasing/route.ts", root), "utf8");
  assert.match(service, /zhixu-inventory-adjust-v1/);
  assert.match(service, /received_quantity\+\?::numeric<=quantity/);
  assert.match(service, /ROUND\(\(b\+q\)\*p,2\)-ROUND\(b\*p,2\)/);
  assert.match(migration, /purchase_receipt_lines_order_source_fk/);
  assert.match(migration, /purchase_receipt_lines_inventory_source_fk/);
  assert.match(route, /action === "receive" \? "inventory.write" : action === "approve" \? "inventory.approve" : "suppliers.write"/);
  assert.doesNotMatch(service, /UPDATE inventory_movements|DELETE FROM inventory_|payment_status|accounts_payable/);
  assert.match(service, /DELETE FROM purchase_order_lines WHERE id=\? AND purchase_order_id=\? AND company_id=\? AND received_quantity=0/);
});

test("draft edits and copies retain whole versions and never use audit summaries for history", async () => {
  const service = await readFile(new URL("../lib/purchasing-service.ts", import.meta.url), "utf8");
  const sql = await readFile(new URL("../drizzle-postgres/0052_purchase_draft_revisions.sql", import.meta.url), "utf8");
  assert.match(service, /snapshot_json\)\s*VALUES[\s\S]*JSON.stringify\(snapshot\)/);
  assert.match(service, /previous\.actor_user_id\) !== actor.id/);
  assert.match(sql, /purchase_order_copies_source_version_fk/);
  assert.match(sql, /purchase_requests_append_only/);
  assert.match(sql, /purchase_order_versions_append_only/);
  assert.match(sql, /complete immutable original revision/);
});

test("purchasing preview fixtures refuse the ordinary development or customer database before writes", async () => {
  const { seedPurchasingPreview } = await import("../scripts/seed-purchasing-preview.mjs");
  for (const name of ["system_management", "zhixu_customer", "zhixu_validation_purchase_bad_suffix"]) {
    let reads = 0;
    const db = { prepare(sql) { assert.equal(sql, "SELECT current_database() AS name"); reads++; return { async first() { return { name }; } }; } };
    await assert.rejects(seedPurchasingPreview({ db, companyId: 1, actorId: 1 }), /isolated validation/);
    assert.equal(reads, 1);
  }
});

test("remaining procurement ends through its own actor-bound action without changing fulfilled facts", async () => {
  assert.ok(PURCHASE_STATUSES.includes("closed"));
  const service = await readFile(new URL("../lib/purchasing-service.ts", import.meta.url), "utf8");
  const route = await readFile(new URL("../app/api/purchasing/route.ts", import.meta.url), "utf8");
  const close = service.slice(service.indexOf("async function closeRemainingPurchase"), service.indexOf("async function receivePurchase"));
  assert.match(close, /\["approved", "partial_received"\]/);
  assert.match(close, /closed_quantity=quantity-received_quantity/);
  assert.match(close, /status='closed'/);
  assert.match(close, /field\(|inputField\("reason"/);
  assert.doesNotMatch(close, /INSERT INTO (inventory_|settlement_|purchase_receipt)|SET (?:quantity|received_quantity|amount_)/);
  assert.match(route, /action === "close_remaining"\) await requireCompanyPermission\(request, companyId, "inventory.approve"\)/);
  assert.notEqual(purchaseRequestFingerprint({ action: "close_remaining", id: 1, revision: 2, reason: "计划终止" }), purchaseRequestFingerprint({ action: "close_remaining", id: 1, revision: 3, reason: "计划终止" }));
});

test("closing provenance has complete versions, stable source identity and no reopen database path", async () => {
  const sql = await readFile(new URL("../drizzle-postgres/0056_purchase_close_remaining.sql", import.meta.url), "utf8");
  assert.match(sql, /purchase_order_closures_source_version_fk/);
  assert.match(sql, /purchase_order_closures_closed_version_fk/);
  assert.match(sql, /DEFERRABLE INITIALLY DEFERRED/);
  assert.match(sql, /Closed purchase order cannot be changed or reopened/);
  assert.match(sql, /COUNT\(DISTINCT j->>'revision'\)/);
  assert.match(sql, /r\.actor_user_id<>c\.actor_user_id/);
  assert.match(sql, /jsonb_agg\(j-'createdBy'/);
  assert.match(sql, /purchase_versions_closed_insert_guard/);
  assert.match(sql, /ACCESS EXCLUSIVE MODE NOWAIT/);
  assert.doesNotMatch(sql, /UPDATE (?:inventory_|settlement_)|DELETE FROM/);
});

test("purchase summaries and CSV use closed quantity separately from original and received totals", async () => {
  const service = await readFile(new URL("../lib/purchasing-service.ts", import.meta.url), "utf8");
  const output = await readFile(new URL("../lib/operations-export.ts", import.meta.url), "utf8");
  assert.match(service, /closedQuantity: String\(line\.closed_quantity\)/);
  assert.match(service, /l.quantity-l.received_quantity-\$\{closedQuantitySql\}/);
  assert.match(output, /enumValue\(rawStatus, PURCHASE_STATUSES/);
  assert.match(output, /\["closed_quantity", "已终止数量"\]/);
  assert.match(output, /l.quantity-l.received_quantity-COALESCE\(\(to_jsonb\(l\)->>'closed_quantity'\)::numeric,0\)/);
});
