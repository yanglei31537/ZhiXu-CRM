import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const { MIGRATION_COMMIT_ENTITIES, defaultExternalKey, dependencyMatches, mapValues, normalize } = await import("../lib/migration-workspace-model.ts");
const prepared = (entity, normalized, extra = {}) => ({ row: {}, id: 1, entity, normalized, customValues: {}, externalKey: "SOURCE-KEY", decision: "create", targetId: null, issues: [], dependencies: [], resolved: {}, ...extra });
test("only ten supported master entities are permitted; order and inventory require dedicated workflows", () => {
  assert.equal(MIGRATION_COMMIT_ENTITIES.length, 10);
  for (const entity of ["order", "order_item", "inventory_opening", "inventory_document"]) {
    const p = prepared(entity, {}); normalize(p); assert.equal(p.issues[0].code, "migration_entity_not_supported");
  }
});
test("mapping is source-header to destination, supports custom fields and explicit ignored columns", () => {
  assert.deepEqual(mapValues({ 名称: "测试", 工龄: 5, 附注: "保留原文" }, { 名称: "name", 工龄: "customValues.years", 附注: null }), { normalized: { name: "测试" }, customValues: { years: 5 } });
});
test("canonical fields reject account/role writes, malformed codes, tax rates and unsupported native fields", () => {
  const p = prepared("employee", { employeeCode: "E001", name: "员工", role: "owner", userId: 1 }); normalize(p);
  assert.deepEqual(p.issues.map(i => i.field).sort(), ["role", "userId"]);
  const product = prepared("product", { code: "P1", name: "产品", unit: "个", taxRate: "13" }); normalize(product); assert.ok(product.issues.some(i => i.field === "taxRate"));
  const rate = prepared("product", { code: "p1", name: "产品", unit: "个", taxRate: "13%" }); normalize(rate); assert.equal(rate.normalized.taxRate, "0.130000"); assert.equal(rate.normalized.code, "P1");
  const customer = prepared("customer", { code: "C1", name: "客户", groupCode: "GROUP", bankRoutingNumber: "123" }); normalize(customer); assert.ok(customer.issues.some(i => i.field === "bankRoutingNumber"));
});
test("warehouse flags are strict and do not silently turn invalid input into negative-stock permission", () => {
  const p = prepared("warehouse", { code: "W", name: "仓库", batchManaged: "是", allowNegativeStock: "maybe" }); normalize(p);
  assert.equal(p.normalized.batchManaged, 1); assert.ok(p.issues.some(i => i.field === "allowNegativeStock")); assert.equal(p.normalized.shippingWarehouse, 0);
});
test("customer departments keep separate customer-scoped source keys and dependencies", () => {
  assert.equal(defaultExternalKey("customer_org_unit", { customerCode: "A", code: "DEPT" }), "A/DEPT");
  assert.equal(defaultExternalKey("customer_org_unit", { code: "DEPT" }), "");
  const p = prepared("customer_org_unit", { customerCode: "A", code: "D", name: "部门", parentCode: "ROOT" }); normalize(p);
  const parent = p.dependencies.find(d => d.field === "parentCode"); assert.equal(parent.scope, "A");
  assert.equal(dependencyMatches(prepared("customer_org_unit", { customerCode: "B", code: "ROOT" }), parent), false);
  assert.equal(dependencyMatches(prepared("customer_org_unit", { customerCode: "A", code: "ROOT" }), parent), true);
});

test("historical source identities use explicit business keys, never physical spreadsheet coordinates", () => {
  assert.equal(defaultExternalKey("order", { externalOrderKey: "BOOK-2016/SO-1", orderNumber: "SO-1" }), "BOOK-2016/SO-1");
  assert.equal(defaultExternalKey("order", { orderNumber: "SO-1" }), "SO-1");
  assert.equal(defaultExternalKey("order_item", { externalOrderKey: "BOOK-2016/SO-1", externalLineKey: "A-01", lineNumber: 3 }), "BOOK-2016/SO-1/A-01");
  assert.equal(defaultExternalKey("order_item", { orderNumber: "SO-1", lineNumber: 7 }), "SO-1/7");
  assert.equal(defaultExternalKey("order_item", { orderNumber: "SO-1", sourceRowNumber: 7 }), "");
  assert.equal(defaultExternalKey("order", { sourceRowNumber: 7 }), "");
});
test("skip is explicit and does not synthesize target data", () => {
  const p = prepared("order", {}, { decision: "skip" }); normalize(p); assert.deepEqual(p.issues, []); assert.deepEqual(p.dependencies, []);
});
test("commit binds retries to actor and content and analysis preserves corrected source records", async () => {
  const service = await readFile(new URL("../lib/migration-workspace-service.ts", import.meta.url), "utf8");
  assert.match(service, /Number\(replay\.created_by_user_id\) !== actor\.id/);
  assert.match(service, /replay\.request_hash !== hash/);
  assert.match(service, /await recordHistory/);
  assert.match(service, /const existing = canEdit && supported\(p.entity\)/, "read-only migration viewers must not receive existing employee or customer identity suggestions");
  assert.doesNotMatch(service, /(?:INSERT INTO|UPDATE)\s+(?:users|company_members|orders|inventory_movements|settlement_bills)\b/i);
  for (const file of ["lib/migration-v2.ts", "app/api/migrations/projects/[id]/analyze/route.ts"]) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), "utf8"); assert.match(source, /migration_file_has_history/); assert.match(source, /migration_record_versions/);
  }
});
