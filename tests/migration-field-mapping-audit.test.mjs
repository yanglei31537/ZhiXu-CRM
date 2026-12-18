import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function load(path, dependencies) {
  const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8"), exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, Buffer, URL, require(name) { assert.ok(Object.hasOwn(dependencies, name), name); return dependencies[name]; } });
  return exports;
}
const v2 = load("lib/migration-v2.ts", {
  "node:crypto": {}, "node:fs/promises": {}, "node:url": {}, "../db/runtime": {}, "./data-import-parser": {},
  "./order-extractor": {}, "./secrets": {}, "./storage": {}, "./data-import-limits.js": { DATA_IMPORT_MAX_BYTES: 20 * 1024 * 1024, DATA_IMPORT_MAX_MULTIPART_BYTES: 21 * 1024 * 1024 },
});
const model = load("lib/migration-workspace-model.ts", {
  "./migration-v2": v2,
  "./enterprise-api-security": { jsonRecordForResponse: async value => v2.jsonObject(value) },
  "./secrets": { decryptSecret: async text => text },
});
const plain = value => JSON.parse(JSON.stringify(value));
const row = (fields, extra = {}) => ({ id: 1, entity_type: "product", raw_encrypted: JSON.stringify({ values: { 编码: "P01", 名称: "螺丝", 单位: "件", 工龄: 5 } }), normalized_json: {}, custom_values_json: {}, proposed_json: { fieldMapping: fields, aiOnlySuggestion: true, ...extra } });

test("validated AI target-to-header suggestions become explicitly marked workspace source-to-target mappings", async () => {
  const workbook = { sheets: [{ name: "商品", headers: ["编码", "名称", "单位"], rows: [] }] };
  const proposal = v2.validateMigrationAiProposal({ schemaVersion: 1, recommendedModule: "products", moduleConfidence: 1, sheets: [{ sheetName: "商品", entityType: "product", confidence: 1, fields: { code: "编码", name: "名称", unit: "单位", specification: null }, warnings: [] }] }, "products", workbook);
  const fields = v2.migrationSourceToTargetMapping(proposal.sheets[0].fields);
  assert.deepEqual(plain(fields), { 编码: "code", 名称: "name", 单位: "unit" });
  const prepared = await model.prepare(row(fields, { fieldMappingDirection: "source_to_target" }));
  assert.deepEqual(plain(prepared.normalized), { code: "P01", name: "螺丝", unit: "件" });
  assert.equal(prepared.externalKey, "P01"); assert.equal(prepared.mappingNeedsReview, false);
});

test("old AI suggestions and old manually remapped suggestions resolve by headers, never aiOnlySuggestion", async () => {
  const expected = { code: "P01", name: "螺丝", unit: "件" };
  for (const fields of [{ code: "编码", name: "名称", unit: "单位", specification: null }, { 编码: "code", 名称: "name", 单位: "unit" }]) {
    const prepared = await model.prepare(row(fields)); assert.deepEqual(plain(prepared.normalized), expected); assert.equal(prepared.mappingNeedsReview, false);
  }
});

test("prepare and sheet editor share the same normalized mapping for old custom columns", async () => {
  for (const fields of [{ code: "编码", "customValues.years": "工龄" }, { 编码: "code", 工龄: "customValues.years" }]) {
    const record = row(fields), raw = await model.rawValues(record), resolved = model.resolveMigrationFieldMapping(record, raw), prepared = await model.prepare(record);
    assert.equal(resolved.mappingNeedsReview, false); assert.deepEqual(plain(resolved.fieldMapping), { 编码: "code", 工龄: "customValues.years" });
    assert.deepEqual(plain(prepared.customValues), { years: 5 });
    assert.deepEqual(plain(model.mapValues(raw, resolved.fieldMapping).normalized), plain(prepared.normalized));
  }
});

test("both-valid but different mappings require manual review, preserving existing normalized edits", async () => {
  const record = row({ code: "name", name: "unit", unit: "code" });
  record.raw_encrypted = JSON.stringify({ values: { code: "C", name: "N", unit: "U" } });
  const unresolved = await model.prepare(record);
  assert.equal(unresolved.mappingNeedsReview, true); assert.deepEqual(plain(unresolved.normalized), {});
  assert.equal(unresolved.issues[0].code, "migration_mapping_direction_review");
  record.normalized_json = { code: "MANUAL", name: "人工核对保留" };
  const initialized = await model.prepare(record);
  assert.deepEqual(plain(initialized.normalized), record.normalized_json); assert.equal(initialized.mappingNeedsReview, true);
  for (const direction of ["source_to_target", "target_to_source"]) {
    const explicit = { ...record, normalized_json: {}, proposed_json: { ...record.proposed_json, fieldMappingDirection: direction } };
    assert.equal((await model.prepare(explicit)).mappingNeedsReview, false);
  }
});

test("identical bidirectional maps and empty explicit maps do not create spurious ambiguity", async () => {
  const record = row({ code: "name", name: "code" });
  record.raw_encrypted = JSON.stringify({ values: { code: "C", name: "N" } });
  assert.equal((await model.prepare(record)).mappingNeedsReview, false);
  const empty = await model.prepare(row({})); assert.equal(empty.mappingNeedsReview, false); assert.deepEqual(plain(empty.normalized), {});
});

test("invalid, duplicate, unsafe, unknown-marker, or foreign-role mappings never become business fields", async () => {
  const cases = [
    [{ 编码: "code", 名称: "code" }, {}], [{ 没有此列: "name" }, {}], [{ 名称: "role" }, {}],
    [{ 名称: "customValues.__proto__" }, {}], [JSON.parse('{"__proto__":"name"}'), {}],
    [{ 名称: { target: "name" } }, {}], [{ 名称: "name" }, { fieldMappingDirection: "guess" }],
    [{ code: "编码" }, { fieldMappingDirection: "source_to_target" }],
  ];
  for (const [mapping, extras] of cases) {
    const p = await model.prepare(row(mapping, extras)); assert.equal(p.mappingNeedsReview, true, JSON.stringify(mapping));
    assert.deepEqual(plain(p.normalized), {}); assert.deepEqual(plain(p.customValues), {});
  }
  const dangerous = model.mapValues(JSON.parse('{"__proto__":"pollution","名称":"x"}'), JSON.parse('{"__proto__":"name","名称":"__proto__"}'));
  assert.deepEqual(plain(dangerous), { normalized: {}, customValues: {} }); assert.equal({}.pollution, undefined);
});

test("new analysis/manual persistence and workspace sheet responses use one explicit direction contract", () => {
  const source = readFileSync(new URL("../lib/migration-v2.ts", import.meta.url), "utf8"), workspace = readFileSync(new URL("../lib/migration-workspace-service.ts", import.meta.url), "utf8");
  assert.match(source, /fieldMapping: migrationSourceToTargetMapping\(suggestion\?\.fields \?\? \{\}\), fieldMappingDirection: "source_to_target"/);
  assert.match(workspace, /fieldMapping: mapping, fieldMappingDirection: "source_to_target"/);
  assert.match(workspace, /sheets: canEdit[^\n]+resolveMigrationFieldMapping\(row, raw\)/);
  assert.match(workspace, /mappingNeedsReview = false/);
  assert.match(workspace, /issues: currentIssues/);
});
