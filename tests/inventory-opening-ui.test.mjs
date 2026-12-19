import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";

const source = await readFile(new URL("../app/components/InventoryOpeningPage.tsx", import.meta.url), "utf8");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const business = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: business, Date, Intl });
const production = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/production-ui.ts", import.meta.url), "utf8")), { exports: production, require: () => business });
class TestFormData extends FormData { constructor(form) { super(); for (const [name, value] of form?.entries ?? []) this.append(name, value); } }
function load(react = React, fetch = async () => { throw new Error("unexpected fetch"); }) {
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/business-date": business, "../../lib/production-ui": production,
    "./BusinessFields": { BusinessFields: () => null, BusinessValues: () => null, businessFieldPayload: form => form?.payload ?? {} },
    "./ConfigurableDataTable": { default: ({ empty }) => React.createElement("div", null, empty) },
    "./InventoryOpeningOutputActions": { default: props => React.createElement("div", { "data-opening-output-props": props }) },
    "./InventoryOpeningPage.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) },
    "./GuardedModalLayer": { default: ({ children }) => React.createElement("div", null, children), notifyWorkspaceFormSaved(form) { form.savedEvents = (form.savedEvents ?? 0) + 1; } } };
  const exports = {};
  vm.runInNewContext(compile(source) + "\nexports.testing = { decimal, openingAmount, cutoffError, yesterday, openingLineErrors, openingRequest, checkedOpeningMutation, api, useResource, useOpeningMutation, CreateForm, MigrationForm, ActionForm, Workspace, Modal, Lines, Pager, Footer };", {
    exports, Date, URLSearchParams, AbortController, AbortSignal, FormData: TestFormData, crypto: webcrypto, queueMicrotask, fetch,
    require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; },
  });
  return exports;
}
const components = load(), clean = value => JSON.parse(JSON.stringify(value));
const ok = value => ({ ok: true, status: 200, json: async () => value });
const failure = (error, fieldErrors = {}, status = 400) => ({ ok: false, status, json: async () => ({ error, fieldErrors }) });
const tick = () => new Promise(resolve => setImmediate(resolve));
function hooks(fetch) {
  let cursor = 0;
  const slots = [], pending = [];
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !deps || deps.some((value, i) => value !== previous.deps?.[i])) { pending.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect(), effect: true }; }); } },
  };
  const loaded = load(react, fetch);
  return { loaded, slots, run(Component, ...props) { cursor = 0; return Component(...props); }, async flush() { pending.splice(0).forEach(fn => fn()); await tick(); }, unmount() { slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); } };
}
function nodes(node) { if (!node || typeof node !== "object") return []; if (Array.isArray(node)) return node.flatMap(nodes); return [node, ...nodes(node.props?.children)]; }
const find = (tree, type, predicate = () => true) => { const node = nodes(tree).find(n => n.type === type && predicate(n.props)); assert.ok(node, `missing ${typeof type === "string" ? type : type.name}`); return node; };
const words = node => typeof node === "string" ? node : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const button = (tree, text) => find(tree, "button", props => words(props.children).includes(text));
const event = (entries = []) => ({ preventDefault() {}, currentTarget: { entries } });
const change = (node, value) => node.props.onChange({ target: { value, checked: value } });
const line = { key: "k1", productId: 9, productCode: "P9", productName: "精密零件", unit: "件", batchNumber: "", quantity: "3", unitCost: "1.234567", sourceAmount: "3.70", zeroCostReason: "" };
const options = { warehouses: [{ id: 3, code: "W3", name: "原料仓", batchManaged: false, eligible: true, blockReason: "", activeOpeningId: null, cutoffDate: null }], products: [{ id: 9, code: "P9", name: "精密零件", unit: "件" }], projects: [{ id: "MIG1", name: "旧库存", sourceProvider: "旧ERP", revision: 7, pendingRows: 5 }] };
const opening = { id: 8, openingNumber: "OPN8", warehouseId: 3, warehouseCode: "W3", warehouseName: "原料仓", batchManaged: false, cutoffDate: "2025-01-31", costBasis: "book_cost", status: "draft", revision: 2, reason: "核对原账库存", sourceProjectId: null, sourceProjectRevision: null, correctsOpeningId: null, documentId: null, reversalDocumentId: null, createdBy: "员工A", approvedBy: null, lineCount: 1, sourceAmount: "3.70", inventoryCostAmount: "3.703701", roundingDifference: "-0.003701", lines: [{ ...line, id: 1, lineNumber: 1, inventoryCostAmount: "3.703701", roundingDifference: "-0.003701", sourceRecordId: null, sourceRecordRevision: null }], corrections: [] };
const formProps = { companyId: 5, options, onClose() {}, onSaved() {} };

test("workspace exports the applied query and current filters, not unsent search text or page-only data", async () => {
  const h = hooks(async () => ok({ openings: [opening], total: 105, page: 1, pageSize: 20, options }));
  const props = { companyId: 5, permissions: ["inventory.read", "reports.export"] };
  let tree = h.run(h.loaded.testing.Workspace, props); await h.flush(); tree = h.run(h.loaded.testing.Workspace, props);
  const output = t => nodes(t).find(node => typeof node.type === "function" && node.props?.canExport !== undefined && Object.hasOwn(node.props, "q"));
  assert.equal(output(tree).props.canExport, true); assert.equal(output(tree).props.q, "");
  change(find(tree, "input", p => p["aria-label"] === "搜索期初单"), "  计划查询  ");
  tree = h.run(h.loaded.testing.Workspace, props); assert.equal(output(tree).props.q, "");
  find(tree, "form", p => p["data-workspace-filter"] !== undefined).props.onSubmit(event());
  tree = h.run(h.loaded.testing.Workspace, props); assert.equal(output(tree).props.q, "计划查询");
  change(find(tree, "select", p => p["aria-label"] === "期初状态"), "reversed");
  change(find(tree, "select", p => p["aria-label"] === "期初仓库"), "3");
  tree = h.run(h.loaded.testing.Workspace, props); assert.equal(output(tree).props.status, "reversed"); assert.equal(output(tree).props.warehouseId, "3"); assert.equal(output(tree).props.page, undefined);
  tree = h.run(h.loaded.testing.Workspace, { ...props, permissions: ["inventory.read"] }); assert.equal(output(tree).props.canExport, false);
});

function mutationResult(body, patch = {}, replayed = false) {
  const status = { create: "draft", create_from_migration: "draft", approve: "approved", cancel: "cancelled", reverse: "reversed" }[body.action];
  const recorded = ["approved", "reversed"].includes(status);
  return { opening: { ...opening, id: body.correctsOpeningId ? 9 : body.id ?? 8, revision: body.revision ? body.revision + 1 : 1, status,
    cutoffDate: body.cutoffDate ?? opening.cutoffDate, warehouseId: body.warehouseId ?? opening.warehouseId, correctsOpeningId: body.correctsOpeningId ?? null,
    sourceProjectId: body.action === "create_from_migration" ? body.projectId : null, sourceProjectRevision: body.action === "create_from_migration" ? body.projectRevision : null,
    documentId: recorded ? 11 : null, reversalDocumentId: status === "reversed" ? 12 : null,
    lines: opening.lines.map(row => ({ ...row, documentLineId: recorded ? 101 : null,
      sourceRecordId: body.action === "create_from_migration" ? 50 : null, sourceRecordRevision: body.action === "create_from_migration" ? 1 : null })), ...patch }, replayed };
}

test("opening previews use decimal strings and exact half-up currency rounding", () => {
  assert.equal(components.testing.openingAmount("3", "1.234567").exact, "3.703701");
  assert.equal(components.testing.openingAmount("3", "1.234567").rounded, "3.70");
  assert.equal(components.testing.openingAmount("1", "0.005").rounded, "0.01");
  assert.equal(components.testing.openingAmount("0.000001", "0.000001").exact, "0.000000000001");
  assert.equal(components.testing.openingAmount("99999999999999", "99999999999999").exact, "9999999999999800000000000001");
  assert.equal(components.testing.openingAmount("", "1"), null);
});

test("line validation rejects blank, negative, excessive precision, duplicate, wrong source amount and undocumented zero cost", () => {
  assert.deepEqual(clean(components.testing.openingLineErrors([line], false)), {});
  for (const [key, value] of [["quantity", ""], ["quantity", "-1"], ["quantity", "0.1234567"], ["unitCost", ""], ["sourceAmount", "3.71"], ["sourceAmount", ""], ["unit", ""]]) assert.ok(components.testing.openingLineErrors([{ ...line, [key]: value }], false)[`lines.0.${key}`]);
  assert.ok(components.testing.openingLineErrors([line, line], false)["lines.1.productId"]);
  assert.ok(components.testing.openingLineErrors([line], true)["lines.0.batchNumber"]);
  assert.ok(components.testing.openingLineErrors([{ ...line, batchNumber: "x".repeat(101) }], true)["lines.0.batchNumber"]);
  assert.ok(components.testing.openingLineErrors([{ ...line, unitCost: "0", sourceAmount: "0" }], false)["lines.0.zeroCostReason"]);
  assert.deepEqual(clean(components.testing.openingLineErrors([{ ...line, quantity: "0", unitCost: "0", sourceAmount: "0" }], false)), {});
  assert.deepEqual(clean(components.testing.openingLineErrors([{ ...line, unitCost: "0", sourceAmount: "0", zeroCostReason: "赠品原账零成本" }], false)), {});
});

test("cutoff is an ended Beijing date and exact money stays visible instead of rounded away", () => {
  assert.equal(components.testing.cutoffError(components.testing.yesterday()), "");
  assert.match(components.testing.cutoffError(business.businessToday()), /早于今天/);
  assert.match(components.testing.cutoffError("2025-02-30"), /有效/);
  const html = renderToStaticMarkup(React.createElement(components.testing.Lines, { lines: opening.lines }));
  assert.match(html, /1.234567/); assert.match(html, /3.703701/); assert.match(html, /0.003701/);
});

test("permission surface separates read, manual write and migration generation", () => {
  const render = permissions => renderToStaticMarkup(React.createElement(components.default, { companyId: 5, permissions }));
  assert.match(render([]), /没有查看库存期初/);
  assert.doesNotMatch(render(["inventory.read"]), /手工期初草稿|从迁移项目生成/);
  assert.match(render(["inventory.read", "inventory.write"]), /手工期初草稿/);
  assert.doesNotMatch(render(["inventory.read", "inventory.write", "migrations.read"]), /从迁移项目生成/);
  assert.match(render(["inventory.read", "inventory.write", "migrations.read", "migrations.commit"]), /从迁移项目生成/);
});

function fillManual(h, props) {
  const draw = () => h.run(h.loaded.testing.CreateForm, props);
  let tree = draw();
  change(find(tree, "select", p => !p["aria-label"]), "3"); change(find(tree, "textarea"), "已核对原账库存");
  change(find(tree, "select", p => p["aria-label"] === "选择期初商品"), "9"); tree = draw(); button(tree, "添加行").props.onClick(); tree = draw();
  for (const label of ["第1行数量", "第1行账面单位成本", "第1行源账金额"]) assert.equal(find(tree, "input", p => p["aria-label"] === label).props.value, "");
  for (const [label, value] of [["第1行数量", "3"], ["第1行账面单位成本", "1.234567"], ["第1行源账金额", "3.70"]]) change(find(tree, "input", p => p["aria-label"] === label), value);
  tree = draw(); change(find(tree, "input", p => p.type === "checkbox"), true); return draw();
}

test("manual form starts new rows blank, preserves exact values and saves only explicit book-cost lines", async () => {
  const calls = [], saved = [];
  const h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); return ok(mutationResult(calls.at(-1))); });
  const props = { ...formProps, onSaved: result => saved.push(result) };
  let tree = h.run(h.loaded.testing.CreateForm, props);
  await find(tree, "form").props.onSubmit(event()); assert.equal(calls.length, 0);
  tree = fillManual(h, props);
  const customEvent = event();
  customEvent.currentTarget.payload = { businessFields: { inspected: false, quantityFlag: 0 } };
  await find(tree, "form").props.onSubmit(customEvent);
  assert.deepEqual(calls[0].businessFields, customEvent.currentTarget.payload.businessFields);
  assert.equal(calls.length, 1); assert.equal(calls[0].companyId, 5); assert.equal(calls[0].costBasis, "book_cost"); assert.equal(calls[0].action, "create");
  assert.deepEqual(calls[0].lines, [{ productId: 9, unit: "件", quantity: "3", unitCost: "1.234567", sourceAmount: "3.70", batchNumber: "", zeroCostReason: "" }]); assert.equal(saved.length, 1);
  assert.ok(calls[0].requestId.length >= 8); assert.equal("correctsOpeningId" in calls[0], false);
});

test("changing quantity clears whole-warehouse confirmation; explicit calculated amount never silently substitutes source", () => {
  const h = hooks(), props = formProps;
  let tree = fillManual(h, props); change(find(tree, "input", p => p["aria-label"] === "第1行数量"), "2"); tree = h.run(h.loaded.testing.CreateForm, props);
  assert.equal(find(tree, "input", p => p.type === "checkbox").props.checked, false);
  assert.equal(find(tree, "input", p => p["aria-label"] === "第1行源账金额").props.value, "3.70");
  button(tree, "采用计算金额").props.onClick(); tree = h.run(h.loaded.testing.CreateForm, props);
  assert.equal(find(tree, "input", p => p["aria-label"] === "第1行源账金额").props.value, "2.47");
  assert.ok(nodes(tree).filter(n => n.type === "button" && /添加行|采用计算金额|移除/.test(words(n) + n.props["aria-label"])).every(n => "data-dirty-action" in n.props));
});

test("server row error preserves edited values and retries exactly one request id", async () => {
  const calls = []; let saved = 0;
  const h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); return calls.length === 1 ? failure("来源金额待核对", { "lines.0.sourceAmount": "请核对原账金额" }) : ok(mutationResult(calls.at(-1), {}, true)); });
  const props = { ...formProps, onSaved() { saved++; } };
  let tree = fillManual(h, props); await find(tree, "form").props.onSubmit(event()); tree = h.run(h.loaded.testing.CreateForm, props);
  assert.equal(saved, 0); assert.equal(find(tree, "input", p => p["aria-label"] === "第1行源账金额").props.value, "3.70");
  assert.equal(find(tree, "input", p => p["aria-label"] === "第1行源账金额").props["aria-invalid"], true);
  assert.ok(nodes(tree).some(n => n.props?.message === "请核对原账金额"));
  await find(tree, "form").props.onSubmit(event()); assert.equal(saved, 1); assert.equal(calls[0].requestId, calls[1].requestId);
});

test("correction copies immutable original with fixed warehouse/cutoff despite ordinary eligibility false", async () => {
  const calls = [], original = { ...opening, status: "reversed" };
  const h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); return ok(mutationResult(calls.at(-1))); });
  const props = { ...formProps, options: { ...options, warehouses: options.warehouses.map(w => ({ ...w, eligible: false })) }, corrects: original };
  let tree = h.run(h.loaded.testing.CreateForm, props);
  assert.equal(find(tree, "select", p => !p["aria-label"]).props.disabled, true); assert.equal(find(tree, "input", p => p.type === "date").props.readOnly, true);
  change(find(tree, "textarea"), "核对差异更正原单"); change(find(tree, "input", p => p.type === "checkbox"), true);
  tree = h.run(h.loaded.testing.CreateForm, props); await find(tree, "form").props.onSubmit(event());
  assert.equal(calls[0].correctsOpeningId, 8); assert.equal(calls[0].warehouseId, 3); assert.equal(calls[0].cutoffDate, "2025-01-31"); assert.equal(original.lines[0].quantity, "3");
});

test("migration form rechecks project revision and posts whole warehouse, never arbitrary row ids", async () => {
  const calls = [], fresh = { ...options, projects: options.projects.map(p => ({ ...p, revision: 11 })) };
  const h = hooks(async (_url, init) => { if (!init?.method) return ok({ options: fresh }); calls.push(JSON.parse(init.body)); return ok(mutationResult(calls.at(-1))); });
  const props = { ...formProps, initialOptions: options };
  h.run(h.loaded.testing.MigrationForm, props); await h.flush(); let tree = h.run(h.loaded.testing.MigrationForm, props);
  const selects = nodes(tree).filter(n => n.type === "select"); change(selects[0], "MIG1"); change(selects[1], "3"); change(find(tree, "textarea"), "核对整仓账面成本"); change(find(tree, "input", p => p.type === "checkbox"), true);
  tree = h.run(h.loaded.testing.MigrationForm, props);
  const customEvent = event();
  customEvent.currentTarget.payload = { businessFields: { zone: "A" } };
  await find(tree, "form").props.onSubmit(customEvent);
  assert.deepEqual(calls[0].businessFields, { zone: "A" });
  assert.equal(calls[0].action, "create_from_migration"); assert.equal(calls[0].projectRevision, 11); assert.equal(calls[0].projectId, "MIG1"); assert.equal(calls[0].costBasis, "book_cost");
  assert.equal("recordIds" in calls[0], false); assert.equal("lines" in calls[0], false);
});

test("approval/cancel refresh revision; reverse requires an allowed business date and preserves reason", async () => {
  const calls = [], approved = { ...opening, status: "approved", revision: 6 };
  const h = hooks(async (_url, init) => { if (!init?.method) return ok({ opening: approved }); calls.push(JSON.parse(init.body)); return ok(mutationResult(calls.at(-1))); });
  const props = { ...formProps, initial: { ...approved, revision: 3 }, action: "reverse" };
  h.run(h.loaded.testing.ActionForm, props); await h.flush(); let tree = h.run(h.loaded.testing.ActionForm, props);
  change(find(tree, "textarea"), "核对期初来源错误"); change(find(tree, "input", p => p.type === "date"), "2025-01-30"); change(find(tree, "input", p => p.type === "checkbox"), true);
  tree = h.run(h.loaded.testing.ActionForm, props); await find(tree, "form").props.onSubmit(event()); assert.equal(calls.length, 0);
  tree = h.run(h.loaded.testing.ActionForm, props); assert.equal(find(tree, "textarea").props.value, "核对期初来源错误");
  change(find(tree, "input", p => p.type === "date"), "2025-02-01"); change(find(tree, "input", p => p.type === "checkbox"), true);
  tree = h.run(h.loaded.testing.ActionForm, props); await find(tree, "form").props.onSubmit(event());
  assert.equal(calls[0].revision, 6); assert.equal(calls[0].businessDate, "2025-02-01"); assert.equal(calls[0].action, "reverse");
});

test("same-frame duplicate submit locks; unknown retry preserves original id/payload and success prevents another write", async () => {
  const calls = []; let release;
  const h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); if (calls.length === 1) return new Promise(resolve => { release = resolve; }); return ok(mutationResult(calls.at(-1), {}, true)); });
  const mutation = h.run(h.loaded.testing.useOpeningMutation, 5), body = { action: "approve", id: 8, revision: 2, reason: "审批确认期初" };
  const first = mutation.submit(body); assert.equal(await mutation.submit(body), null); assert.equal(calls.length, 1);
  assert.equal(h.run(h.loaded.testing.useOpeningMutation, 5).busy, true);
  release(failure("响应未确认", {}, 503)); assert.equal(await first, null);
  assert.equal(h.run(h.loaded.testing.useOpeningMutation, 5).uncertain, true);
  await h.run(h.loaded.testing.useOpeningMutation, 5).submit({ ...body, revision: 999, reason: "不能替换旧请求" }); assert.deepEqual(calls[0], calls[1]);
  await h.run(h.loaded.testing.useOpeningMutation, 5).submit({ ...body, revision: 3 }); assert.equal(calls.length, 2); assert.equal(h.run(h.loaded.testing.useOpeningMutation, 5).saved, true);
});

test("unmounted mutation never fires a stale completion into another company window", async () => {
  let release;
  const h = hooks(async () => new Promise(resolve => { release = resolve; }));
  const mutation = h.run(h.loaded.testing.useOpeningMutation, 5); await h.flush();
  const body = { action: "approve", id: 8, revision: 2 }, pending = mutation.submit(body); h.unmount(); release(ok(mutationResult(body)));
  assert.equal(await pending, null);
});

test("read responses are scoped by URL and abort; old company response cannot replace new company", async () => {
  const pending = [];
  const h = hooks((url, init) => new Promise(resolve => pending.push({ url, init, resolve })));
  h.run(h.loaded.testing.useResource, "/api/inventory/opening?companyId=5", 0); await h.flush();
  assert.equal(h.run(h.loaded.testing.useResource, "/api/inventory/opening?companyId=6", 0).data, null); await h.flush();
  assert.equal(pending[0].init.signal.aborted, true);
  pending[1].resolve(ok({ company: 6 })); await tick(); pending[0].resolve(ok({ company: 5 })); await tick();
  assert.equal(h.run(h.loaded.testing.useResource, "/api/inventory/opening?companyId=6", 0).data.company, 6);
});

test("cross-window deep link waits for current unsaved draft instead of replacing it", async () => {
  const h = hooks(async () => ok({ openings: [], total: 0, page: 1, pageSize: 20, options }));
  const props = { companyId: 5, permissions: ["inventory.read", "inventory.write"] };
  h.run(h.loaded.testing.Workspace, props); await h.flush(); let tree = h.run(h.loaded.testing.Workspace, props);
  button(tree, "手工期初草稿").props.onClick(); tree = h.run(h.loaded.testing.Workspace, { ...props, targetId: 88, targetRequestKey: 1 }); await h.flush();
  tree = h.run(h.loaded.testing.Workspace, { ...props, targetId: 88, targetRequestKey: 1 }); assert.ok(find(tree, h.loaded.testing.CreateForm));
  find(tree, h.loaded.testing.CreateForm).props.onClose(); tree = h.run(h.loaded.testing.Workspace, { ...props, targetId: 88, targetRequestKey: 1 }); await h.flush();
  tree = h.run(h.loaded.testing.Workspace, { ...props, targetId: 88, targetRequestKey: 1 }); assert.ok(find(tree, h.loaded.testing.Modal, p => p.title === "库存期初详情"));
});

test("saved result remains success when cross-module refresh fails, and inventory links close read-only details", async () => {
  const opened = [];
  const h = hooks(async () => ok({ openings: [], total: 0, page: 1, pageSize: 20, options }));
  const props = { companyId: 5, permissions: ["inventory.read", "inventory.write"], onChanged: async () => { throw new Error("refresh failed"); }, onOpenInventoryDocument: id => opened.push(id) };
  h.run(h.loaded.testing.Workspace, props); await h.flush(); let tree = h.run(h.loaded.testing.Workspace, props); button(tree, "手工期初草稿").props.onClick(); tree = h.run(h.loaded.testing.Workspace, props);
  find(tree, h.loaded.testing.CreateForm).props.onSaved({ opening: { ...opening, status: "approved", documentId: 11 }, replayed: false }); await tick(); tree = h.run(h.loaded.testing.Workspace, props);
  assert.match(words(find(tree, "div", p => p.role === "status")), /已承接/); assert.ok(nodes(tree).some(n => n.props?.error?.includes("操作已成功，但其它模块刷新失败")));
  button(tree, "查看承接库存单据").props.onClick(); assert.deepEqual(opened, [11]); tree = h.run(h.loaded.testing.Workspace, props);
  assert.equal(nodes(tree).some(n => n.type === h.loaded.testing.Modal), false);
});

test("migration-origin approval additionally requires migrations.commit and correction is explicit", async () => {
  for (const commit of [false, true]) {
    const h = hooks(async url => url.includes("&id=") ? ok({ opening: { ...opening, sourceProjectId: "MIG1" } }) : ok({ openings: [], total: 0, page: 1, pageSize: 20, options }));
    const props = { companyId: 5, targetId: 8, permissions: ["inventory.read", "inventory.approve", "inventory.adjust", ...(commit ? ["migrations.commit"] : [])] };
    h.run(h.loaded.testing.Workspace, props); await h.flush(); h.run(h.loaded.testing.Workspace, props); await h.flush(); const tree = h.run(h.loaded.testing.Workspace, props);
    assert.equal(nodes(tree).some(n => n.type === "button" && words(n) === "审核承接"), commit);
  }
});

test("modal uses shared portal/draft guard, has busy disabled closers, and pagination accepts exact valid page", () => {
  const modal = components.testing.Modal({ title: "期初", busy: true, onClose() {}, children: null });
  assert.equal(modal.props.busy, true); assert.ok(nodes(modal).filter(n => n.type === "button").every(n => n.props.disabled && "data-dialog-dismiss" in n.props));
  const pages = [], pager = components.testing.Pager({ page: 1, size: 20, total: 50, busy: false, onPage: p => pages.push(p), onSize() {} });
  find(pager, "form").props.onSubmit(event([["page", "3"]])); find(pager, "form").props.onSubmit(event([["page", "4"]])); assert.deepEqual(pages, [3]);
  assert.match(source, /<Workspace key=\{props.companyId\}/); assert.match(source, /<fieldset[^>]*disabled=\{mutation.locked\}/);
});

for (const scenario of ["network", "timeout", "server", "invalid-json", "empty-json", "null-json", "missing-replayed", "wrong-warehouse", "wrong-cutoff", "wrong-lines"]) test(`manual ${scenario} freezes original request and disables dismissal until a verified retry`, async () => {
  const calls = [], saved = []; let closed = 0;
  const h = hooks(async (_url, init) => {
    const body = JSON.parse(init.body); calls.push(body); if (calls.length > 1) return ok(mutationResult(body, {}, true));
    if (scenario === "network") throw new Error("connection lost");
    if (scenario === "timeout") return failure("响应超时", {}, 408);
    if (scenario === "server") return failure("服务器异常", {}, 503);
    if (scenario === "invalid-json") return { ok: true, status: 200, json: async () => { throw new SyntaxError("truncated JSON"); } };
    if (scenario === "empty-json") return ok({}); if (scenario === "null-json") return ok(null);
    const response = mutationResult(body);
    if (scenario === "missing-replayed") delete response.replayed;
    if (scenario === "wrong-warehouse") response.opening.warehouseId = 999;
    if (scenario === "wrong-cutoff") response.opening.cutoffDate = "2010-01-01";
    if (scenario === "wrong-lines") response.opening.lines[0].quantity = "300";
    return ok(response);
  });
  const props = { ...formProps, onClose() { closed++; }, onSaved(result) { saved.push(result); } };
  let tree = fillManual(h, props); const form = event(); await find(tree, "form").props.onSubmit(form); tree = h.run(h.loaded.testing.CreateForm, props);
  assert.equal(saved.length, 0); assert.equal(tree.props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true);
  tree.props.onClose(); find(tree, h.loaded.testing.Footer).props.onClose(); assert.equal(closed, 0);
  const footer = find(tree, h.loaded.testing.Footer); assert.equal(footer.props.uncertain, true); assert.equal(footer.props.busy, false);
  const renderedFooter = h.loaded.testing.Footer(footer.props); assert.equal(button(renderedFooter, "返回").props.disabled, true); assert.equal(button(renderedFooter, "重试确认上次结果").props.disabled, false);
  assert.ok(nodes(tree).some(node => node.props?.error?.includes("原内容和请求编号已锁定")));
  change(find(tree, "textarea"), "不应提交的新原因"); change(find(tree, "input", p => p["aria-label"] === "第1行数量"), "");
  tree = h.run(h.loaded.testing.CreateForm, props); await find(tree, "form").props.onSubmit(form);
  assert.deepEqual(calls[1], calls[0]); assert.equal(saved.length, 1); assert.equal(saved[0].replayed, true); assert.equal(form.currentTarget.savedEvents, 1);
  tree = h.run(h.loaded.testing.CreateForm, props); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(find(tree, h.loaded.testing.Footer).props.saved, true);
  await find(tree, "form").props.onSubmit(form); assert.equal(calls.length, 2); tree.props.onClose(); assert.equal(closed, 1);
});

test("an unknown result stays locked if a retry is rejected before the original transaction can be verified", async () => {
  const calls = []; let attempts = 0, closed = 0;
  const h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); attempts++; return attempts === 1 ? failure("服务不可用", {}, 503) : attempts === 2 ? failure("当前权限不足", {}, 403) : ok(mutationResult(calls[0], {}, true)); });
  const body = { action: "approve", id: 8, revision: 2, reason: "核对来源后承接" };
  await h.run(h.loaded.testing.useOpeningMutation, 5).submit(body);
  await h.run(h.loaded.testing.useOpeningMutation, 5).submit({ ...body, id: 100 });
  let mutation = h.run(h.loaded.testing.useOpeningMutation, 5); assert.equal(mutation.uncertain, true); mutation.close(() => closed++); assert.equal(closed, 0);
  await mutation.retry({}); mutation = h.run(h.loaded.testing.useOpeningMutation, 5); assert.equal(mutation.saved, true); assert.deepEqual(calls, [calls[0], calls[0], calls[0]]);
});

test("known 400 validation failures permit edits but unchanged retry reuses the key", async () => {
  const calls = [], h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); return failure("操作依据需核对", { reason: "请核对原账依据" }); });
  const body = { action: "cancel", id: 8, revision: 2, reason: "原因内容一" };
  await h.run(h.loaded.testing.useOpeningMutation, 5).submit(body); let mutation = h.run(h.loaded.testing.useOpeningMutation, 5);
  assert.equal(mutation.uncertain, false); assert.equal(mutation.locked, false); assert.equal(mutation.fieldErrors.reason, "请核对原账依据");
  await mutation.submit(body); await h.run(h.loaded.testing.useOpeningMutation, 5).submit({ ...body, reason: "原因内容二" });
  assert.equal(calls[0].requestId, calls[1].requestId); assert.notEqual(calls[1].requestId, calls[2].requestId);
});

test("synchronous mutation lock blocks closing/double submission before React rerenders and callback errors cannot reopen submission", async () => {
  const calls = []; let release, closed = 0, saved = 0;
  const h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); return new Promise(resolve => { release = resolve; }); });
  const props = { ...formProps, onClose() { closed++; }, onSaved() { saved++; throw new Error("refresh unavailable"); } };
  const tree = fillManual(h, props), form = event(), submit = find(tree, "form").props.onSubmit, pending = submit(form);
  tree.props.onClose(); await submit(form); assert.equal(calls.length, 1); assert.equal(closed, 0);
  release(ok(mutationResult(calls[0]))); await pending; const current = h.run(h.loaded.testing.CreateForm, props);
  assert.equal(saved, 1); assert.equal(form.currentTarget.savedEvents, 1); assert.ok(nodes(current).some(node => node.props?.error?.includes("已保存成功，但刷新显示失败")));
  await find(current, "form").props.onSubmit(form); await submit(form); assert.equal(calls.length, 1);
  current.props.onClose(); assert.equal(closed, 1);
});

test("success waiting on an asynchronous parent refresh cannot post twice or classify refresh rejection as unknown", async () => {
  let rejectRefresh, calls = 0, saved = 0;
  const body = { action: "approve", id: 8, revision: 2, reason: "核对来源后承接" }, form = {};
  const onSaved = () => { saved++; return new Promise((_resolve, reject) => { rejectRefresh = reject; }); };
  const h = hooks(async () => { calls++; return ok(mutationResult(body)); });
  const pending = h.run(h.loaded.testing.useOpeningMutation, 5, onSaved).submit(body, form); await tick();
  let mutation = h.run(h.loaded.testing.useOpeningMutation, 5, onSaved); assert.equal(mutation.busy, true); assert.equal(mutation.saved, true); assert.equal(mutation.uncertain, false);
  assert.equal(await mutation.submit(body), null); rejectRefresh(new Error("refresh failed")); await pending;
  mutation = h.run(h.loaded.testing.useOpeningMutation, 5, onSaved); assert.match(mutation.error, /已保存成功/); assert.equal(mutation.closeLocked, false); assert.equal(calls, 1); assert.equal(saved, 1); assert.equal(form.savedEvents, 1);
});

test("mutation result validation rejects mismatched actions, revisions, incomplete postings and provenance", () => {
  const body = { action: "approve", id: 8, revision: 2, reason: "核对后承接库存" }, valid = mutationResult(body);
  assert.equal(components.testing.checkedOpeningMutation(valid, body), valid);
  for (const patch of [{ status: "draft" }, { id: 9 }, { revision: 2 }, { revision: 99 }, { costBasis: "sale_price" }, { documentId: null }, { lineCount: 2 }, { sourceAmount: 3.7 }, { lines: [] }, { lines: [{ ...valid.opening.lines[0], documentLineId: null }] }, { lines: [{ ...valid.opening.lines[0], quantity: 3 }] }]) assert.throws(() => components.testing.checkedOpeningMutation({ ...valid, opening: { ...valid.opening, ...patch } }, body));
  const reverse = { ...body, action: "reverse", businessDate: "2025-02-01" };
  assert.throws(() => components.testing.checkedOpeningMutation(mutationResult(reverse, { reversalDocumentId: null }), reverse));
  const migration = { action: "create_from_migration", projectId: "MIG1", projectRevision: 11, warehouseId: 3, cutoffDate: "2025-01-31", costBasis: "book_cost" };
  assert.equal(components.testing.checkedOpeningMutation(mutationResult(migration), migration).opening.sourceProjectRevision, 11);
  for (const patch of [{ sourceProjectId: "MIG2" }, { sourceProjectRevision: 10 }, { lines: opening.lines }]) assert.throws(() => components.testing.checkedOpeningMutation(mutationResult(migration, patch), migration));
  const manual = { action: "create", warehouseId: 3, cutoffDate: "2025-01-31", costBasis: "book_cost", lines: [line], correctsOpeningId: 8 };
  assert.equal(components.testing.checkedOpeningMutation(mutationResult(manual), manual).opening.id, 9);
  for (const patch of [{ correctsOpeningId: null }, { id: 8 }, { sourceProjectId: "MIG1" }, { lines: [{ ...opening.lines[0], unitCost: "9.0" }] }]) assert.throws(() => components.testing.checkedOpeningMutation(mutationResult(manual, patch), manual));
  const zero = mutationResult(body, { lines: [{ ...valid.opening.lines[0], quantity: "0", sourceAmount: "0.00", inventoryCostAmount: "0", roundingDifference: "0", documentLineId: null }] });
  assert.equal(components.testing.checkedOpeningMutation(zero, body), zero, "zero quantity does not require a fake inventory movement");
});

test("migration retry does not reselect project or revalidate edited form values after an unknown result", async () => {
  const posts = [], saved = [], h = hooks(async (_url, init) => { if (!init.method) return ok({ options }); const body = JSON.parse(init.body); posts.push(body); return posts.length === 1 ? failure("服务器繁忙", {}, 503) : ok(mutationResult(body, {}, true)); });
  const props = { ...formProps, initialOptions: options, onSaved: value => saved.push(value) }; h.run(h.loaded.testing.MigrationForm, props); await h.flush(); let tree = h.run(h.loaded.testing.MigrationForm, props);
  const selects = nodes(tree).filter(node => node.type === "select"); change(selects[0], "MIG1"); change(selects[1], "3"); change(find(tree, "textarea"), "核对全部期初数据"); change(find(tree, "input", p => p.type === "checkbox"), true);
  tree = h.run(h.loaded.testing.MigrationForm, props); await find(tree, "form").props.onSubmit(event()); tree = h.run(h.loaded.testing.MigrationForm, props);
  assert.equal(tree.props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); change(find(tree, "textarea"), "");
  tree = h.run(h.loaded.testing.MigrationForm, props); await find(tree, "form").props.onSubmit(event()); assert.deepEqual(posts[0], posts[1]); assert.equal(saved.length, 1);
});

test("stock action unknown result locks version reload and retries the original revision before new field validation", async () => {
  const posts = [], saved = [], h = hooks(async (_url, init) => { if (!init.method) return ok({ opening }); const body = JSON.parse(init.body); posts.push(body); return posts.length === 1 ? ok({}) : ok(mutationResult(body, {}, true)); });
  const props = { ...formProps, initial: opening, action: "approve", onSaved: value => saved.push(value) }; h.run(h.loaded.testing.ActionForm, props); await h.flush(); let tree = h.run(h.loaded.testing.ActionForm, props);
  change(find(tree, "textarea"), "核对全部期初库存"); change(find(tree, "input", p => p.type === "checkbox"), true); tree = h.run(h.loaded.testing.ActionForm, props); await find(tree, "form").props.onSubmit(event()); tree = h.run(h.loaded.testing.ActionForm, props);
  assert.equal(tree.props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(button(tree, "重新核对版本").props.disabled, true);
  change(find(tree, "textarea"), ""); change(find(tree, "input", p => p.type === "checkbox"), false); tree = h.run(h.loaded.testing.ActionForm, props); await find(tree, "form").props.onSubmit(event());
  assert.deepEqual(posts[0], posts[1]); assert.equal(saved.length, 1); assert.equal(saved[0].opening.documentId, 11);
});

test("late parent refresh failures cannot overwrite a newer saved result or an unmounted company", async () => {
  const rejected = [], h = hooks(async () => ok({ openings: [], total: 0, page: 1, pageSize: 20, options }));
  const props = { companyId: 5, permissions: ["inventory.read", "inventory.write"], onChanged: () => new Promise((_resolve, reject) => rejected.push(reject)) };
  h.run(h.loaded.testing.Workspace, props); await h.flush();
  const save = (id) => { let tree = h.run(h.loaded.testing.Workspace, props); button(tree, "手工期初草稿").props.onClick(); tree = h.run(h.loaded.testing.Workspace, props); find(tree, h.loaded.testing.CreateForm).props.onSaved({ opening: { ...opening, id, openingNumber: `OPN-${id}` }, replayed: false }); };
  save(8); save(9); rejected[0](new Error("old refresh failed")); await tick(); let tree = h.run(h.loaded.testing.Workspace, props);
  assert.match(words(find(tree, "div", p => p.role === "status")), /OPN-9/); assert.equal(nodes(tree).some(node => node.props?.error?.includes("其它模块刷新失败")), false);
  h.unmount(); rejected[1](new Error("late refresh failed")); await tick(); tree = h.run(h.loaded.testing.Workspace, props);
  assert.equal(nodes(tree).some(node => node.props?.error?.includes("其它模块刷新失败")), false);
});
