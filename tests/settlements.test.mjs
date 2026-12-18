import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { settlementMoney } from "../lib/settlement-input.ts";

test("settlement amounts are exact positive cent strings", () => {
  assert.equal(settlementMoney("00012.3"), "12.30"); assert.equal(settlementMoney("99999999999999.99"), "99999999999999.99");
  for (const bad of [1, "0", "-1", "1.001", "100000000000000", "1e2", "NaN", null]) assert.throws(() => settlementMoney(bad));
});
test("ledger mutations preserve origin tenant write and correction permissions", async () => {
  const route = await readFile(new URL("../app/api/settlements/route.ts", import.meta.url), "utf8");
  assert.ok(route.indexOf("requireMutationOrigin(request)") < route.indexOf("request.json()"));
  assert.match(route, /"payments.write"/); assert.match(route, /"finance.correct"/);
});
test("ledger retains history and refuses silently erasing imported payment facts", async () => {
  const service = await readFile(new URL("../lib/settlement-service.ts", import.meta.url), "utf8");
  const migration = await readFile(new URL("../drizzle-postgres/0035_settlement_ledger.sql", import.meta.url), "utf8");
  assert.match(service, /legacy_opening_migration_required/); assert.match(service, /zhixu-settlement-ledger-v1/);
  assert.match(migration, /settlement_payments_append_only/); assert.match(migration, /settlement_payments_reversal_source_fk/);
  assert.doesNotMatch(service, /UPDATE settlement_payments|DELETE FROM|fetch\(/);
});
