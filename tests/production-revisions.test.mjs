import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
const { getProduction, mutateProduction, PRODUCTION_ACTIONS } = await import("../lib/production-workflow-service.ts");
const source = file => readFile(new URL(`../${file}`, import.meta.url), "utf8");

test("production mutation contract includes explicit BOM revision/copy and work draft edit/copy", () => {
  for (const action of ["revise_bom", "copy_bom", "update_work_order_draft", "copy_work_order"]) assert.ok(PRODUCTION_ACTIONS.includes(action));
  assert.deepEqual([...PRODUCTION_ACTIONS], ["create_bom", "revise_bom", "copy_bom", "archive_bom", "create_work_order", "update_work_order_draft", "copy_work_order", "approve", "issue", "complete", "cancel", "return_all_and_close"]);
});
test("invalid request ids reject before opening a transaction", async () => {
  const db = { transaction() { assert.fail("invalid identifiers must never enter a transaction"); } };
  for (const requestId of ["bad", "x".repeat(101), "spaces not valid"]) await assert.rejects(mutateProduction(db, 7, { id: 8, displayName: "test" }, { action: "copy_work_order", requestId }), e => e.status === 400);
});
test("new production options-only query never reads revision or history tables", async () => {
  const queries = [];
  const db = { prepare(sql) { queries.push(sql); return { bind() { return this; }, async all() { return { results: [] }; } }; } };
  assert.deepEqual(await getProduction(db, 7, new URLSearchParams({ optionsOnly: "1", productQuery: "原料" })), { options: { products: [], warehouses: [] } });
  assert.equal(queries.length, 2); assert.ok(queries.every(q => !q.includes("production_")));
});
test("candidate routes bind authentication and permissions before new mutations and map invalid JSON", async () => {
  const api = await source("lib/production-api.ts");
  assert.ok(api.indexOf("requireMutationOrigin(request)") < api.indexOf("request.json()"));
  assert.match(api, /invalid_json/);
  for (const permission of ["inventory.read", "products.read", "products.write", "inventory.write", "inventory.approve", "records.correct"]) assert.ok(api.includes(`"${permission}"`));
  assert.match(api, /REPEATABLE READ READ ONLY/);
});
test("full immutable revision storage does not use truncating audit JSON and origin constraints bind company plus source revision", async () => {
  const service = await source("lib/production-workflow-service.ts"), sql = await source("drizzle-postgres/0053_production_draft_revisions.sql");
  assert.match(service, /JSON\.stringify\(\{ \.\.\.detail, history: \[\] \}\)/);
  assert.match(service, /Number\(previous.actor_user_id\) !== actor.id/);
  assert.match(sql, /FOREIGN KEY\(source_bom_id,company_id,source_revision\)/);
  assert.match(sql, /FOREIGN KEY\(source_work_order_id,company_id,source_revision\)/);
  assert.match(sql, /creation_transaction_id=txid_current\(\)/);
  assert.match(sql, /'production_requests'/);
  assert.match(sql, /BEFORE TRUNCATE/);
  assert.match(sql, /production_work_line_revision_complete AFTER INSERT OR UPDATE OR DELETE/);
});
