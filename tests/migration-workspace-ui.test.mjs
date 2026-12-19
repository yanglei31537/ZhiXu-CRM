import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/MigrationWorkspace.tsx", import.meta.url), "utf8");
const customSource = await readFile(new URL("../app/components/CustomFieldValuesEditor.tsx", import.meta.url), "utf8");
const fieldsSource = await readFile(new URL("../app/components/BusinessFields.tsx", import.meta.url), "utf8");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const css = { default: new Proxy({}, { get: (_target, key) => String(key) }) };
class TestFormData extends FormData {
  constructor(form) { super(); for (const [name, value] of form?.entries ?? []) this.append(name, value); }
}
function load(react = React, fetch = async () => { throw new Error("unexpected fetch"); }) {
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "./MigrationWorkspace.module.css": css,
    "./InlineFieldSettings": { FieldSetupButton: () => null },
    "./HistoricalOrderMigrationPanel": { default: () => null },
    "./SheetDesk": { default: () => React.createElement("div", null, "大表处理") },
    "./GuardedModalLayer": { default: ({ children }) => React.createElement("div", null, children), notifyWorkspaceFormSaved(form) { form.savedEvents = (form.savedEvents || 0) + 1; } } };
  const custom = {};
  vm.runInNewContext(compile(customSource), { exports: custom, require: name => dependencies[name] });
  dependencies["./CustomFieldValuesEditor"] = custom;
  const business = {};
  vm.runInNewContext(compile(fieldsSource), { exports: business, Error, FormData: TestFormData, require: name => dependencies[name] });
  dependencies["./BusinessFields"] = business;
  const exports = {};
  vm.runInNewContext(compile(source) + "\nexports.testing = { valueText, booleanInputValue, recordsUrl, canCommitRecord, recoverableAnalysis, request, useMutation, useRecordRequest, ProjectForm, UploadForm, RecordForm, MappingForm, ValidateForm, CommitForm, Pager, Workspace };", {
    exports, Date, Error, URLSearchParams, AbortController, FormData: TestFormData, File, crypto: webcrypto, console,
    fetch, require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; },
  });
  return exports;
}
const components = load();
const render = (Component, props) => renderToStaticMarkup(React.createElement(Component, props));
const clean = value => JSON.parse(JSON.stringify(value));
const ok = value => ({ ok: true, status: 200, json: async () => value });
const failed = (error, status = 400, detail = {}) => ({ ok: false, status, json: async () => ({ error, detail }) });
function hooks(fetch) {
  let cursor = 0;
  const slots = [], effects = [];
  const react = { ...React,
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useMemo(fn) { return fn(); }, useCallback(fn) { return fn; }, useEffect(effect) { effects.push(effect); },
  };
  const loaded = load(react, fetch);
  return { loaded, run(Component, ...props) { cursor = 0; return Component(...props); }, slots, cleanups() { return effects.map(effect => effect()).filter(Boolean); } };
}
function nodes(node) { if (!node || typeof node !== "object") return []; if (Array.isArray(node)) return node.flatMap(nodes); return [node, ...nodes(node.props?.children)]; }
const find = (tree, type, predicate = () => true) => { const node = nodes(tree).find(n => n.type === type && predicate(n.props)); assert.ok(node, `missing ${type}`); return node; };
const event = entries => ({ preventDefault() {}, currentTarget: { entries, checkValidity: () => true, querySelector: () => null } });
const baseRow = { id: 17, fileId: "FILE_1", sourceSheet: "商品", sourceRowNumber: 3, entityType: "product", externalKey: "SRC-17", rawValues: { 商品名: "测试零件" }, normalized: { code: "P17", name: "测试零件", unit: "件" }, customValues: {}, revision: 2, status: "ready", decision: "create", targetId: null, issues: [], result: null, suggestedTarget: null };
const fields = [{ entityType: "product", fields: ["code", "name", "unit"], customFields: [] }];
const context = { record: baseRow, projectRevision: 7, fields, editable: true };
const formProps = { companyId: 5, projectId: "MIG_1", onClose() {}, onSaved() {} };

test("migration URLs preserve company scope, exact source filters and pagination", () => {
  const url = components.testing.recordsUrl("MIG/1", 27, { page: 4, pageSize: 50, recordId: 17, sourceSheet: "客户表 A", q: "A&B", status: "" });
  assert.ok(url.startsWith("/api/migrations/projects/MIG%2F1/records?"));
  const params = new URL(url, "http://local").searchParams;
  assert.equal(params.get("companyId"), "27"); assert.equal(params.get("page"), "4"); assert.equal(params.get("sourceSheet"), "客户表 A"); assert.equal(params.get("q"), "A&B"); assert.equal(params.has("status"), false);
});

test("only ready allowed masters without persistent results can be selected for commit", () => {
  const capability = { commitEntityTypes: ["product", "employee"], maxCommitRecords: 500 };
  assert.equal(components.testing.canCommitRecord(baseRow, capability), true);
  for (const patch of [{ status: "blocked" }, { status: "pending" }, { entityType: "order" }, { entityType: "inventory_document" }, { result: { action: "create" } }, { status: "committed" }]) assert.equal(components.testing.canCommitRecord({ ...baseRow, ...patch }, capability), false);
  assert.equal(components.testing.canCommitRecord({ ...baseRow, status: "skipped", decision: "skip" }, capability), true);
});

test("file retry waits for a stale fifteen minute analysis and handles real ready status", () => {
  const now = Date.parse("2026-11-06T12:00:00Z");
  for (const status of ["uploaded", "failed"]) assert.equal(components.testing.recoverableAnalysis({ status, mapping: {} }, now), true);
  assert.equal(components.testing.recoverableAnalysis({ status: "analyzing", mapping: { analysis: { startedAt: "2026-11-06T11:46:00Z" } } }, now), false);
  assert.equal(components.testing.recoverableAnalysis({ status: "analyzing", mapping: { analysis: { startedAt: "2026-11-06T11:45:00Z" } } }, now), true);
  for (const status of ["ready", "committed", "blocked", "cancelled"]) assert.equal(components.testing.recoverableAnalysis({ status, mapping: {} }, now), false);
});

test("preview preserves long identifiers, decimal text, zero and normalized warehouse flags", () => {
  assert.equal(components.testing.valueText("00000000000000058"), "00000000000000058");
  assert.equal(components.testing.valueText("999999999.000001"), "999999999.000001");
  assert.equal(components.testing.valueText(0), "0"); assert.equal(components.testing.valueText(false), "false");
  for (const value of [true, 1, "1", "true", "是"]) assert.equal(components.testing.booleanInputValue(value), "true");
  for (const value of [false, 0, "0", "false", "否"]) assert.equal(components.testing.booleanInputValue(value), "false");
  assert.equal(components.testing.booleanInputValue(null), "");
});

test("read-only migration permission cannot expose create actions or writable row forms", () => {
  assert.match(render(components.default, { companyId: 5, permissions: [] }), /没有查看数据迁移/);
  const page = render(components.default, { companyId: 5, permissions: ["migrations.read"] });
  assert.doesNotMatch(page, /新建迁移项目/);
  const row = render(components.testing.RecordForm, { ...formProps, context, canEdit: false });
  assert.match(row, /<fieldset[^>]*disabled/); assert.doesNotMatch(row, /保存修正并校验/);
  const committed = render(components.testing.RecordForm, { ...formProps, context: { ...context, record: { ...baseRow, result: { action: "create", localEntityType: "product", localEntityId: "8" } } }, canEdit: true });
  assert.match(committed, /已处理记录不能再次修正或入库/); assert.doesNotMatch(committed, /保存修正并校验/);
});

test("historical source correction links to whole-order archive instead of master posting", () => {
  const html = render(components.testing.RecordForm, { ...formProps, context: { ...context, record: { ...baseRow, entityType: "order" } }, canEdit: true });
  assert.match(html, /历史订单归档/); assert.match(html, /完整原单核对归档/); assert.match(html, /不会逐行生成新订单、重放库存/);
  const project = render(components.testing.ProjectForm, { ...formProps, modules: ["products", "orders", "inventory_opening"] });
  assert.match(project, /value="orders"/); assert.match(project, /value="inventory_opening"/);
  const upload = render(components.testing.UploadForm, { ...formProps, project: { id: "MIG_1", name: "测试项目" }, modules: ["products"], maximum: 20 * 1024 * 1024 });
  assert.match(upload, /20.0 MiB/); assert.match(upload, /不支持 10GB、分片上传或断点续传/);
});

test("opening migration links to the independent inventory workflow only for inventory readers", () => {
  let opened = 0;
  for (const canReadInventory of [false, true]) {
    const h = hooks(), props = { companyId: 5, permissions: ["migrations.read", ...(canReadInventory ? ["inventory.read"] : [])], onOpenInventoryOpening() { opened++; } };
    const tree = h.run(h.loaded.testing.Workspace, props);
    const entry = nodes(tree).find(n => n.type === "button" && n.props.children === "库存期初承接");
    assert.equal(Boolean(entry), canReadInventory); entry?.props.onClick();
  }
  assert.equal(opened, 1);
});

test("opening row review labels source cost fields and does not claim opening support is unavailable", () => {
  const html = render(components.testing.RecordForm, { ...formProps, canEdit: true, context: { ...context, record: { ...baseRow, entityType: "inventory_opening", normalized: { unit: "件", sourceAmount: "3.70", costBasis: "book_cost", reservedQuantity: "0", locationCode: "旧货位A", zeroCostReason: "赠品原账零成本" } }, fields: [{ entityType: "inventory_opening", fields: ["unit", "sourceAmount", "costBasis", "reservedQuantity", "locationCode", "zeroCostReason"], customFields: [] }] } });
  for (const text of ["源账金额", "成本口径", "原账预占数量", "原货位编码", "零成本依据", "整仓截止日"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /尚未开放库存期初/); assert.match(html, /独立“库存期初”窗口/);
});

test("record issues render under fields and raw values never become editable inputs", () => {
  const html = render(components.testing.RecordForm, { ...formProps, context: { ...context, record: { ...baseRow, issues: [{ field: "name", code: "required", message: "名称待核对", severity: "blocking" }] } }, canEdit: true });
  assert.match(html, /aria-invalid="true"/); assert.match(html, /名称待核对/); assert.match(html, /原始数据（只读保留）/); assert.match(html, /<dt>商品名<\/dt>/); assert.doesNotMatch(html, /name="商品名"/);
});

test("warehouse normalized 1 and 0 remain selected after reopening a correction", () => {
  const html = render(components.testing.RecordForm, { ...formProps, canEdit: true, context: { ...context, record: { ...baseRow, entityType: "warehouse", normalized: { batchManaged: 1, allowNegativeStock: 0 } }, fields: [{ entityType: "warehouse", fields: ["batchManaged", "allowNegativeStock"], customFields: [] }] } });
  assert.match(html, /name="field_batchManaged"[^>]*>[\s\S]*?<option value="true" selected="">是/);
  assert.match(html, /name="field_allowNegativeStock"[^>]*>[\s\S]*?<option value="false" selected="">否/);
});

test("mapping entity choices cannot move a product file into employee or historical order modules", () => {
  const html = render(components.testing.MappingForm, { ...formProps, data: { ...mappingData, fields: [...fields, { entityType: "employee", fields: [], customFields: [] }, { entityType: "order", fields: [], customFields: [] }] }, fileId: "FILE_1", fileModule: "products" });
  assert.match(html, /value="product"/); assert.doesNotMatch(html, /value="employee"|value="order"/);
});

test("project-specific fields require a loaded schema and stay separate from file mappings and modules", async () => {
  const calls = [], saved = [];
  const h = hooks(async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return ok({ project: { id: "MIG_42" } }); });
  const props = { companyId: 5, modules: ["products", "orders"], onClose() {}, onSaved: id => saved.push(id) };
  const tree = h.run(h.loaded.testing.ProjectForm, props);
  const editor = nodes(tree).find(n => n.type?.name === "BusinessFields");
  assert.equal(editor?.props.companyId, 5);
  assert.equal(editor?.props.entityType, "migration_project");
  const submit = find(tree, "form").props.onSubmit;
  const form = event([["name", "第一次迁移"], ["moduleTypes", "products"], ["business_field_confirmed", "false"],
    ["business_field_legacy_system", "A"], ["business_field_legacy_system", "B"], ["business_field_extra", "ignored"]]);
  const dataset = { businessFieldSchema: "" };
  form.currentTarget.querySelector = selector => selector === "[data-business-field-schema]" ? { dataset } : null;
  await submit(form);
  assert.equal(calls.length, 0);
  assert.ok(h.slots.some(value => typeof value === "string" && value.includes("自定义字段加载")));
  dataset.businessFieldSchema = JSON.stringify([{ fieldKey: "confirmed", dataType: "boolean" }, { fieldKey: "legacy_system", dataType: "multi_select" }]);
  await submit(form);
  assert.deepEqual(calls, [{ url: "/api/migrations/projects", body: { companyId: 5, name: "第一次迁移",
    description: null, sourceProvider: null, moduleTypes: ["products"], businessFields: { confirmed: false, legacy_system: ["A", "B"] } } }]);
  assert.deepEqual(saved, ["MIG_42"]);
});

test("new project validation stays inline and sends only explicit module choices", async () => {
  const calls = [], saved = [];
  const h = hooks(async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return ok({ project: { id: "MIG_CREATED" } }); });
  const props = { companyId: 5, modules: ["products", "orders"], onClose() {}, onSaved: id => saved.push(id) };
  let tree = h.run(h.loaded.testing.ProjectForm, props);
  await find(tree, "form").props.onSubmit(event([])); assert.equal(calls.length, 0);
  tree = h.run(h.loaded.testing.ProjectForm, props); assert.ok(h.slots.some(v => v?.name === "请填写项目名称"));
  await find(tree, "form").props.onSubmit(event([["name", "历史基础资料"], ["moduleTypes", "products"], ["sourceProvider", "旧系统"], ["description", "试迁移"]]));
  assert.deepEqual(calls[0].body, { companyId: 5, name: "历史基础资料", sourceProvider: "旧系统", description: "试迁移", moduleTypes: ["products"] }); assert.deepEqual(saved, ["MIG_CREATED"]);
});

test("upload rejects mismatched modules, legacy XLS and oversized files before network", async () => {
  const calls = [];
  const h = hooks(async (url, init) => { calls.push({ url, init }); return ok({}); });
  const props = { ...formProps, project: { id: "MIG_1", name: "资料" }, modules: ["products"], maximum: 8 };
  for (const entries of [[["module", "orders"], ["file", new File(["x"], "x.csv")]], [["module", "products"], ["file", new File(["x"], "x.xls")]], [["module", "products"], ["file", new File(["0123456789"], "x.csv")]]]) {
    const tree = h.run(h.loaded.testing.UploadForm, props); await find(tree, "form").props.onSubmit(event(entries));
  }
  assert.equal(calls.length, 0);
  const tree = h.run(h.loaded.testing.UploadForm, props); await find(tree, "form").props.onSubmit(event([["module", "products"], ["file", new File(["x"], "x.csv")]]));
  assert.equal(calls.length, 1); assert.equal(calls[0].init.body.get("companyId"), "5"); assert.equal(calls[0].init.headers, undefined);
});

test("row corrections preserve unknown historical custom values and exact strings with both revisions", async () => {
  const calls = [];
  const h = hooks(async (url, init) => { calls.push({ url, method: init.method, body: JSON.parse(init.body) }); return ok({ record: { ...baseRow, status: "blocked", revision: 3 }, projectRevision: 8 }); });
  const props = { ...formProps, canEdit: true, context: { ...context,
    record: { ...baseRow, customValues: { archived_key: "历史保留" } },
    fields: [{ entityType: "product", fields: ["code", "name", "unit", "barcode", "batchManaged"], customFields: [{ fieldKey: "years", label: "年限", dataType: "number", required: false, options: [] }, { fieldKey: "verified", label: "核验", dataType: "boolean", required: false, options: [] }] }],
  } };
  const tree = h.run(h.loaded.testing.RecordForm, props);
  await find(tree, "form").props.onSubmit(event([["externalKey", "SRC-17"], ["field_code", "P17"], ["field_name", "测试零件"], ["field_unit", "件"], ["field_barcode", "00000000000000058"], ["field_batchManaged", "false"], ["custom_years", "0"], ["custom_verified", "false"], ["reason", "核对原始资料"]]));
  assert.equal(calls[0].method, "PATCH"); const body = calls[0].body;
  assert.equal(body.companyId, 5); assert.equal(body.projectRevision, 7); assert.equal(body.revision, 2); assert.equal(body.recordId, 17);
  assert.equal(body.normalized.barcode, "00000000000000058"); assert.equal(body.normalized.batchManaged, false);
  assert.deepEqual(body.customValues, { archived_key: "历史保留", years: 0, verified: false }); assert.equal(body.decision, "create"); assert.equal("targetId" in body, false);
});

test("saved-but-blocked corrections keep the dialog open, show field issues and retry with returned revisions", async () => {
  const calls = []; let saved = 0, drafts = 0;
  const h = hooks(async (_url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    return ok({ projectRevision: 7 + calls.length, record: { ...baseRow, normalized: body.normalized, revision: 2 + calls.length, status: calls.length === 1 ? "blocked" : "ready", issues: calls.length === 1 ? [{ field: "name", code: "identity", severity: "blocking", message: "名称与来源身份不一致" }] : [] } });
  });
  const props = { ...formProps, context, canEdit: true, onSaved() { saved++; }, onDraftSaved() { drafts++; } };
  let tree = h.run(h.loaded.testing.RecordForm, props);
  const first = event([["externalKey", "SRC-17"], ["field_code", "P17"], ["field_name", "待核对名"], ["field_unit", "件"], ["reason", "核对原始名称"]]);
  await find(tree, "form").props.onSubmit(first);
  assert.equal(saved, 0); assert.equal(drafts, 1); assert.equal(first.currentTarget.savedEvents, 1);
  tree = h.run(h.loaded.testing.RecordForm, props);
  assert.match(tree.props.subtitle, /V3/); assert.equal(find(tree, "input", p => p.name === "field_name").props["aria-invalid"], true);
  assert.equal(find(tree, "input", p => p.name === "field_name").props.defaultValue, "待核对名");
  assert.match(find(tree, "div", p => p.role === "status").props.children, /本次修正已保存为 V3/);
  assert.ok(nodes(tree).some(n => n.props?.message === "名称与来源身份不一致"));
  const second = event([["externalKey", "SRC-17"], ["field_code", "P17"], ["field_name", "正确名称"], ["field_unit", "件"], ["reason", "已再次核对名称"]]);
  await find(tree, "form").props.onSubmit(second);
  assert.equal(calls[1].projectRevision, 8); assert.equal(calls[1].revision, 3); assert.equal(saved, 1); assert.equal(second.currentTarget.savedEvents, 1);
});

test("an actual failed row save does not clear draft tracking or close the dialog", async () => {
  let saved = 0;
  const h = hooks(async () => failed("项目版本冲突", 409));
  const props = { ...formProps, context, canEdit: true, onSaved() { saved++; } };
  const tree = h.run(h.loaded.testing.RecordForm, props), input = event([["externalKey", "SRC-17"], ["field_code", "P17"], ["field_name", "尚未保存的名字"], ["field_unit", "件"], ["reason", "核对原始名称"]]);
  await find(tree, "form").props.onSubmit(input);
  assert.equal(saved, 0); assert.equal(input.currentTarget.savedEvents, undefined);
  const next = h.run(h.loaded.testing.RecordForm, props); assert.match(next.props.subtitle, /V2/); assert.ok(nodes(next).some(n => n.props?.error?.includes("项目版本冲突")));
});

test("late record preview cannot replace a newly opened dialog even when transport ignores abort", async () => {
  const pending = [], loaded = [], errors = [];
  const h = hooks((url, init) => new Promise(resolve => { pending.push({ url, signal: init.signal, resolve }); }));
  const loader = h.run(h.loaded.testing.useRecordRequest, "5:MIG_A", value => loaded.push(value), error => errors.push(error));
  const old = loader.open("/old-record"); loader.cancel();
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve(ok({ records: [baseRow] })); await old;
  assert.deepEqual(loaded, []); assert.deepEqual(errors, []);
  assert.match(source, /function setDialog\(next: DialogState \| null\) \{ recordRequest\.cancel\(\)/);
  assert.match(source, /function selectProject\(id: string\)[^\n]+setDialog\(null\)/);
});

test("preview scope cleanup invalidates old company or project responses and latest request wins", async () => {
  const pending = [], loaded = [], errors = [];
  const h = hooks((url, init) => new Promise(resolve => { pending.push({ url, signal: init.signal, resolve }); }));
  let loader = h.run(h.loaded.testing.useRecordRequest, "5:MIG_A", value => loaded.push(value), error => errors.push(error));
  const oldScope = loader.open("/company-5/project-a"); const cleanup = h.cleanups()[0]; cleanup();
  loader = h.run(h.loaded.testing.useRecordRequest, "6:MIG_B", value => loaded.push(value), error => errors.push(error));
  const outdated = loader.open("/company-6/row-1"), latest = loader.open("/company-6/row-2");
  assert.equal(pending[0].signal.aborted, true); assert.equal(pending[1].signal.aborted, true);
  pending[0].resolve(failed("旧公司请求失败", 403)); pending[1].resolve(ok({ row: "outdated" })); pending[2].resolve(ok({ row: "latest" }));
  await Promise.all([oldScope, outdated, latest]);
  assert.deepEqual(clean(loaded), [{ row: "latest" }]); assert.deepEqual(errors, []);
});

test("explicit skip permits missing required custom values without deleting them", () => {
  const props = { ...formProps, canEdit: true, context: { ...context, record: { ...baseRow, decision: "skip" }, fields: [{ ...fields[0], customFields: [{ fieldKey: "important", label: "必填扩展", dataType: "text", required: true, options: [] }] }] } };
  const html = render(components.testing.RecordForm, props);
  assert.match(html, /name="custom_important"/); assert.doesNotMatch(html, /name="custom_important" required/);
});

const mappingData = { projectRevision: 7, fields, sheets: [{ fileId: "FILE_1", sourceSheet: "商品", entityType: "product", headers: ["旧编码", "旧名称", "多余列"], fieldMapping: { 旧编码: "code", 旧名称: "name", 多余列: null } }] };
test("ambiguous legacy mapping shows the backend reason and leaves targets unselected for explicit review", () => {
  const data = { ...mappingData, sheets: [{ ...mappingData.sheets[0], fieldMapping: {}, mappingNeedsReview: true, mappingIssue: "来源列与标准字段重名，无法确定旧映射方向" }] };
  const h = hooks(), tree = h.run(h.loaded.testing.MappingForm, { ...formProps, data, fileId: "FILE_1", fileModule: "products" });
  const alert = find(tree, "div", p => p.role === "alert"); assert.ok(renderToStaticMarkup(alert).includes("来源列与标准字段重名"));
  for (const header of data.sheets[0].headers) assert.equal(find(tree, "select", p => p["aria-label"] === `${header}映射到`).props.value, "");
  const html = render(components.testing.MappingForm, { ...formProps, data: mappingData, fileId: "FILE_1", fileModule: "products" }); assert.doesNotMatch(html, /字段映射需要重新确认/);
});
test("mapping demands overwrite confirmation and sends source to target direction including unmapped nulls", async () => {
  const calls = [];
  const h = hooks(async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return ok({ projectRevision: 8, affectedRecords: 2 }); });
  const props = { ...formProps, data: mappingData, fileId: "FILE_1", fileModule: "products" };
  let tree = h.run(h.loaded.testing.MappingForm, props);
  await find(tree, "form").props.onSubmit(event([["reason", "核对表格抬头"]])); assert.equal(calls.length, 0);
  find(tree, "input", p => p.type === "checkbox").props.onChange({ target: { checked: true } });
  tree = h.run(h.loaded.testing.MappingForm, props); await find(tree, "form").props.onSubmit(event([["reason", "核对表格抬头"]]));
  assert.deepEqual(calls[0].body.fields, { 旧编码: "code", 旧名称: "name", 多余列: null }); assert.equal(calls[0].body.sourceSheet, "商品"); assert.equal(calls[0].body.projectRevision, 7);
});

test("duplicate mapping targets do not reach the backend", async () => {
  let calls = 0;
  const h = hooks(async () => { calls++; return ok({}); });
  const props = { ...formProps, data: { ...mappingData, sheets: [{ ...mappingData.sheets[0], fieldMapping: { 旧编码: "code", 旧名称: "code" } }] }, fileId: "FILE_1", fileModule: "products" };
  let tree = h.run(h.loaded.testing.MappingForm, props); find(tree, "input", p => p.type === "checkbox").props.onChange({ target: { checked: true } });
  tree = h.run(h.loaded.testing.MappingForm, props); await find(tree, "form").props.onSubmit(event([["reason", "核对表格抬头"]]));
  assert.equal(calls, 0); assert.ok(h.slots.some(v => v?.mapping === "同一个目标字段不能重复映射多个来源列"));
});

test("commit requires deliberate selection confirmation, retains one request ID on network retry and no automatic other pages", async () => {
  const calls = [], saved = [];
  const h = hooks(async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); if (calls.length === 1) throw new Error("响应中断"); return ok({ committed: 2, skipped: 0, replayed: true, results: [] }); });
  const props = { ...formProps, projectRevision: 7, rows: [baseRow, { ...baseRow, id: 3 }], onSaved: result => saved.push(result) };
  let tree = h.run(h.loaded.testing.CommitForm, props);
  await find(tree, "form").props.onSubmit(event([])); assert.equal(calls.length, 0);
  find(tree, "input", p => p.type === "checkbox").props.onChange({ target: { checked: true } });
  tree = h.run(h.loaded.testing.CommitForm, props); await find(tree, "form").props.onSubmit(event([]));
  tree = h.run(h.loaded.testing.CommitForm, props); await find(tree, "form").props.onSubmit(event([]));
  assert.equal(calls.length, 2); assert.equal(calls[0].body.requestId, calls[1].body.requestId); assert.deepEqual(calls[1].body.recordIds, [3, 17]); assert.equal(calls[1].body.projectRevision, 7); assert.equal(saved[0].replayed, true);
});

test("mutation lock prevents same-frame double submission and field errors stay on the form", async () => {
  let calls = 0, resolve;
  const h = hooks(async () => { calls++; return new Promise(done => { resolve = done; }); });
  const mutation = h.run(h.loaded.testing.useMutation, {});
  const first = mutation.run("/endpoint", { companyId: 5 }); const second = mutation.run("/endpoint", { companyId: 5 });
  assert.equal(await second, null); assert.equal(calls, 1);
  resolve(failed("字段错误", 400, { fieldErrors: { name: "名称不正确" } })); assert.equal(await first, null);
  const result = h.run(h.loaded.testing.useMutation, {}); assert.equal(result.error, "字段错误"); assert.deepEqual(clean(result.fieldErrors), { name: "名称不正确" }); assert.equal(result.busy, false);
});

test("commit-time row failures surface exact record IDs without pretending the batch succeeded", async () => {
  const loaded = load(React, async () => failed("入库前重新校验失败，未写入任何业务数据", 409, { issues: [{ recordId: 17, field: "categoryCode", message: "分类依赖未入库" }] }));
  await assert.rejects(loaded.testing.request("/api/migrations/projects/MIG_1/commit"), error => {
    assert.match(error.message, /未写入任何业务数据/); assert.match(error.message, /记录 #17：分类依赖未入库/); assert.match(error.message, /关闭后刷新记录再重试/); return true;
  });
});

test("pagination accepts any available page and rejects out-of-range jumps", () => {
  const pages = [], sizes = [];
  const tree = components.testing.Pager({ page: 2, pageSize: 20, total: 61, loading: false, onPage: p => pages.push(p), onPageSize: p => sizes.push(p) });
  find(tree, "form").props.onSubmit(event([["page", "99"]]));
  assert.deepEqual(pages, []); find(tree, "form").props.onSubmit(event([["page", "3"]])); assert.deepEqual(pages, [3]); find(tree, "select").props.onChange({ target: { value: "100" } }); assert.deepEqual(sizes, [100]);
  assert.match(source, /new AbortController\(\)/); assert.match(source, /controller\.signal\.aborted/); assert.match(source, /<Workspace key=\{companyId\}/);
  assert.match(source, /<GuardedModalLayer/); assert.match(source, /disabled=\{mutation\.busy/); assert.match(source, /data-dialog-dismiss/);
});
