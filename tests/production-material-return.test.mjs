import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const { parseProductionMaterialReturn } = await import("../lib/production-material-return.ts");
const valid = () => ({ companyId: 1, action: "return_all_and_close", id: 2, revision: 3, requestId: "return-test-key", businessDate: "2026-01-01", reason: "全部原料未耗用并已核实收回", confirmAllUnused: true });
test("full material return only accepts an explicit physical confirmation", () => {
  assert.equal(parseProductionMaterialReturn(valid()).reason, valid().reason);
  for (const value of [false, "true", 1, null, undefined]) assert.throws(() => parseProductionMaterialReturn({ ...valid(), confirmAllUnused: value }), e => e.code === "production_return_confirmation_required");
});
test("return inputs cannot replace original stock quantities cost batch or warehouse", () => {
  for (const key of ["lines", "quantity", "unitCost", "warehouseId", "batchNumber", "sourceIssueId"]) assert.throws(() => parseProductionMaterialReturn({ ...valid(), [key]: "1" }));
});
test("reason and actual calendar date validate before any posting", () => {
  for (const reason of ["", "abc", " ", "x".repeat(501)]) assert.throws(() => parseProductionMaterialReturn({ ...valid(), reason }));
  for (const businessDate of ["2026-02-30", "2099-01-01", "", "2026/01/01"]) assert.throws(() => parseProductionMaterialReturn({ ...valid(), businessDate }));
});
test("return route requires inventory write approval and correction and retains actor/hash durable replay", async () => {
  const route = await readFile(new URL("../lib/production-api.ts", import.meta.url), "utf8"), service = await readFile(new URL("../lib/production-workflow-service.ts", import.meta.url), "utf8");
  assert.match(route, /\["approve", "issue", "complete", "return_all_and_close"\].*inventory\.approve/);
  assert.match(route, /\["cancel", "return_all_and_close"\].*records\.correct/);
  assert.match(service, /Number\(previous.actor_user_id\) !== actor.id \|\| previous.request_hash !== hash/);
});
