import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { seedShipmentSettlementPreview } from "../scripts/seed-shipment-settlement-preview.mjs";

test("shipment and settlement fixture rejects ordinary databases before creating source rows", async () => {
  for (const name of ["system_management", "zhixu_validation_ui_production_bad", `zhixu_validation_ui_production_${"a".repeat(32)}extra`]) {
    let reads = 0;
    const db = { prepare: () => ({ first: async () => { reads++; return { name }; } }) };
    await assert.rejects(seedShipmentSettlementPreview({ db, companyId: 1, actorId: 1 }), /randomly named isolated production UI database/);
    assert.equal(reads, 1);
  }
});

test("shipment and settlement fixture refuses invalid identity and inactive company membership", async () => {
  const db = { prepare: sql => ({ first: async () => ({ name: `zhixu_validation_ui_production_${"a".repeat(32)}` }), bind: () => ({ first: async () => { assert.match(sql, /m\.role IN \('owner','admin'\)/); return null; } }) }) };
  await assert.rejects(seedShipmentSettlementPreview({ db, companyId: 0, actorId: 1 }), /Invalid synthetic company/);
  await assert.rejects(seedShipmentSettlementPreview({ db, companyId: 1, actorId: 1 }), /active synthetic company owner/);
});

test("browser fixture creates only an unbound order and leaves stock and money actions for acceptance", async () => {
  const source = await readFile(new URL("../scripts/seed-shipment-settlement-preview.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /mutateSalesFulfillment|mutateSettlements|INSERT\s+INTO\s+(cash_accounts|settlement_payments|settlement_bills|inventory_movements|inventory_balances)/i);
  assert.match(source, /balance\?\.quantity !== "100\.000000"/);
  assert.match(source, /INSERT INTO order_items\(company_id,order_id,line_number,product_code/);
  const launcher = await readFile(new URL("../scripts/start-production-workflow-preview.mjs", import.meta.url), "utf8");
  assert.match(launcher, /process\.argv\.includes\("--shipment-settlement-fixture"\)/);
  assert.ok(launcher.indexOf('for (const table of ["settlement_bills"') < launcher.indexOf('const shipmentSettlementFixture'));
});
