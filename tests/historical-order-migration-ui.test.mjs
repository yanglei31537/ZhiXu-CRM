import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/HistoricalOrderMigrationPanel.tsx", import.meta.url), "utf8");
const migrationSource = await readFile(new URL("../app/components/MigrationWorkspace.tsx", import.meta.url), "utf8");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
function hooks(fetch = async () => { throw new Error("unexpected fetch"); }) {
  let cursor = 0, timerId = 0;
  const slots = [], pending = [], timers = new Map();
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useCallback(fn, deps) { const index = cursor++; if (!same(slots[index]?.deps, deps)) slots[index] = { deps, fn }; return slots[index].fn; },
    useEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !same(previous.deps, deps)) pending.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect(), effect: true }; }); },
  };
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons,
    "./HistoricalOrderMigrationPanel.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) },
    "./ConfigurableDataTable": { default: Symbol("configurable table") },
    "./GuardedModalLayer": { default: Symbol("guarded modal"), notifyWorkspaceFormSaved(form) { form.savedEvents = (form.savedEvents ?? 0) + 1; } },
  };
  const exports = {};
  vm.runInNewContext(compile(source) + "\nexports.testing={ordersUrl,checkedPreview,usePreview,CommitDialog,Workspace,GroupDetails,ResultOrders,Issues,Dialog,amount};", {
    exports, Date, Error, URLSearchParams, AbortController, AbortSignal, crypto: webcrypto, fetch,
    window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; } }, clearTimeout: id => timers.delete(id),
    require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; },
  });
  return { loaded: exports, tableType: dependencies["./ConfigurableDataTable"].default, guardType: dependencies["./GuardedModalLayer"].default,
    run(Component, ...props) { cursor = 0; return Component(...props); }, flushEffects() { pending.splice(0).forEach(fn => fn()); }, runTimers() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(fn => fn()); },
    unmount() { slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const find = (tree, type, predicate = () => true) => { const node = nodes(tree).find(n => n.type === type && predicate(n.props)); assert.ok(node, `missing ${typeof type === "string" ? type : type.name || String(type)}`); return node; };
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const event = (form = {}) => ({ preventDefault() {}, currentTarget: form });
const ok = value => ({ ok: true, status: 200, json: async () => value });
const failure = (status = 400) => ({ ok: false, status, json: async () => ({ error: "来源金额需核对", detail: { issues: [{ recordId: 3, field: "amountIncludingTax", code: "amount_invalid", message: "来源含税金额不匹配" }] } }) });
const order = { id: 88, orderNumber: "HIS-88", customerId: 4, orgUnitId: 6, taxRate: "0.13", amountIncludingTax: "113.00" };
const line = { recordId: 3, externalLineKey: "L1", productCode: "P001", productName: "历史商品", specification: "A型", unit: "件", quantity: "10.0000", unitPrice: "11.3000", amountExcludingTax: "100.00", taxAmount: "13.00", amountIncludingTax: "113.00", taxRate: "0.130000", customerCode: "C001", departmentCode: "D001", customerOrderNumber: "OLD-1", status: "completed", invoiceStatus: "issued", paymentStatus: "paid", sourceSheet: "订单明细", sourceRowNumber: 5 };
const group = { externalOrderKey: "OLD-001", sourceOrderNumber: "原单001", businessDate: "2016-02-03", lineCount: 1, headerCount: 1, recordIds: [2, 3], groupFingerprint: "a".repeat(64), state: "ready", amountExcludingTax: "100.00", taxAmount: "13.00", amountIncludingTax: "113.00", issues: [], partitions: [{ partitionKey: "C4:D6:0.13", customerId: 4, customerGroupId: 2, customerName: "历史客户", orgUnitId: 6, orgUnitName: "采购一部", taxRate: "0.13", lineCount: 1, amountExcludingTax: "100.00", taxAmount: "13.00", amountIncludingTax: "113.00" }], sourceRecords: [{ recordId: 3, fileId: "FILE1", sourceDocumentId: "DOC1", sourceSheet: "订单明细", sourceRowNumber: 5, entityType: "order_item", revision: 2 }], lines: [line], includesLines: true, committed: null };
const listing = { projectRevision: 7, sourceProvider: "原系统", groups: [group], pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 }, counts: { ready: 1, blocked: 0, committed: 0 }, issues: [], capabilities: { mode: "archive_only", maxCommitGroups: 20, maxProjectRecords: 5000, stockReplayed: false, cashReplayed: false, invoiceReplayed: false } };
const result = { projectRevision: 8, replayed: false, results: [{ sourceGroupId: 1, externalOrderKey: group.externalOrderKey, orders: [order], recordIds: [2, 3] }] };
const context = { projectRevision: 7, groups: [group], currency: "CNY", priceBasis: "tax_inclusive" };
const props = { companyId: 5, projectId: "MIG_1", permissions: ["migrations.read", "orders.read", "migrations.commit", "orders.write", "records.correct"] };
function filledDialog(h, extra = {}) {
  const draw = () => h.run(h.loaded.testing.CommitDialog, { ...props, context, onClose() {}, onSaved() {}, ...extra });
  let tree = draw(); h.flushEffects();
  find(tree, "input", p => p.type === "checkbox").props.onChange({ target: { checked: true } });
  find(tree, "textarea").props.onChange({ target: { value: "已对照原账核对完整单据" } });
  tree = draw(); return { draw, tree };
}
async function settle(h, draw) { draw(); h.flushEffects(); h.runTimers(); await tick(); return draw(); }
function chooseBasis(tree) {
  find(tree, "select", p => p["aria-label"] === "历史订单币种口径").props.onChange({ target: { value: "CNY" } });
  find(tree, "select", p => p["aria-label"] === "历史订单单价口径").props.onChange({ target: { value: "tax_inclusive" } });
}
function selectGroup(h, tree, row = group) {
  const column = find(tree, h.tableType).props.columns.find(c => c.key === "selection");
  const checkbox = column.render(row); assert.equal(checkbox.props.disabled, false); checkbox.props.onChange({ target: { checked: true } });
}

test("archive URL is company scoped and uses exact whole-order key, not unsupported q", () => {
  const h = hooks(), value = h.loaded.testing.ordersUrl("MIG/1", 5, { externalOrderKey: "A&B", page: 2, currency: "", priceBasis: "" });
  assert.ok(value.startsWith("/api/migrations/projects/MIG%2F1/orders?")); const url = new URL(value, "http://local");
  assert.equal(url.searchParams.get("companyId"), "5"); assert.equal(url.searchParams.get("externalOrderKey"), "A&B"); assert.equal(url.searchParams.get("page"), "2"); assert.equal(url.searchParams.has("currency"), false); assert.equal(url.searchParams.has("q"), false);
  assert.equal(h.loaded.testing.amount("999999999999999999.99"), "¥999999999999999999.99");
});

test("archive permissions and mounted scope are company plus project, while basis starts unselected", async () => {
  const h = hooks(async () => ok(listing));
  for (const permissions of [[], ["migrations.read"], ["orders.read"]]) assert.match(words(h.loaded.default({ ...props, permissions })), /需要数据迁移和订单读取权限/);
  const element = h.loaded.default(props); assert.equal(element.key, "5:MIG_1"); assert.equal(h.loaded.default({ ...props, companyId: 9 }).key, "9:MIG_1"); assert.equal(h.loaded.default({ ...props, projectId: "MIG_2" }).key, "5:MIG_2");
  const draw = () => h.run(h.loaded.testing.Workspace, props); const tree = await settle(h, draw);
  assert.equal(find(tree, "select", p => p["aria-label"] === "历史订单币种口径").props.value, ""); assert.equal(find(tree, "select", p => p["aria-label"] === "历史订单单价口径").props.value, "");
  assert.equal(find(tree, "button", p => words(p.children) === "核对并整单归档").props.disabled, true);
  assert.equal(find(tree, h.tableType).props.columns.find(c => c.key === "selection").render(group).props.disabled, true);
});

for (const missing of ["migrations.commit", "orders.write", "records.correct"]) test(`archive missing ${missing} still previews but has no committing selection`, async () => {
  const h = hooks(async () => ok(listing)), draw = () => h.run(h.loaded.testing.Workspace, { ...props, permissions: props.permissions.filter(p => p !== missing) });
  const tree = await settle(h, draw); assert.match(words(tree), /当前账号仅可预览/); assert.equal(find(tree, h.tableType).props.columns.some(c => c.key === "selection"), false);
});

test("archive requires explicit completeness and reason before invoking any endpoint", async () => {
  let calls = 0; const h = hooks(async () => { calls++; return ok(result); });
  const draw = () => h.run(h.loaded.testing.CommitDialog, { ...props, context, onClose() {}, onSaved() {} });
  let tree = draw(); await find(tree, "form").props.onSubmit(event()); assert.match(words(draw()), /请先确认/); assert.equal(calls, 0);
  find(draw(), "input").props.onChange({ target: { checked: true } }); tree = draw(); await find(tree, "form").props.onSubmit(event()); assert.match(words(draw()), /至少 4 个字/); assert.equal(calls, 0);
});

test("real commit handler sends complete groups only and same-frame double click cannot duplicate", async () => {
  const calls = []; let resolve, saved = 0; const form = {};
  const h = hooks((url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return new Promise(done => { resolve = done; }); });
  const { draw, tree } = filledDialog(h, { onSaved(value) { saved++; assert.equal(value.results[0].orders[0].id, 88); } });
  const submit = find(tree, "form").props.onSubmit, first = submit(event(form)), second = submit(event(form));
  assert.equal(calls.length, 1); assert.equal(calls[0].url, "/api/migrations/projects/MIG_1/orders/commit");
  const body = calls[0].body; assert.equal(body.mode, "archive_only"); assert.equal(body.companyId, 5); assert.equal(body.projectRevision, 7); assert.equal(body.currency, "CNY"); assert.equal(body.priceBasis, "tax_inclusive");
  assert.deepEqual(body.groups, [{ externalOrderKey: group.externalOrderKey, groupFingerprint: group.groupFingerprint, confirmComplete: true, splitPolicy: "customer_department_tax" }]); assert.equal("recordIds" in body, false); assert.equal("recordIds" in body.groups[0], false); assert.match(body.requestId, /^[a-f0-9-]{36}$/);
  assert.equal(find(draw(), "fieldset").props.disabled, true); assert.equal(draw().props.busy, true);
  resolve(ok(result)); await Promise.all([first, second]); assert.equal(saved, 1); assert.equal(form.savedEvents, 1); await find(draw(), "form").props.onSubmit(event()); assert.equal(calls.length, 1);
});

test("known validation rejection preserves draft and same key until the reason changes", async () => {
  const calls = [], h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); return failure(); });
  const { draw } = filledDialog(h);
  await find(draw(), "form").props.onSubmit(event()); assert.equal(find(draw(), "fieldset").props.disabled, false); assert.match(words(draw()), /来源金额需核对/); assert.equal(find(draw(), "textarea").props.value, "已对照原账核对完整单据");
  await find(draw(), "form").props.onSubmit(event()); assert.equal(calls[0].requestId, calls[1].requestId);
  find(draw(), "textarea").props.onChange({ target: { value: "再次对照原账完整核对" } }); await find(draw(), "form").props.onSubmit(event()); assert.notEqual(calls[1].requestId, calls[2].requestId);
  assert.equal(find(draw(), h.loaded.testing.Issues).props.issues[0].recordId, 3);
});

for (const outcome of ["network", "server", "timeout", "invalid-json", "missing-result", "different-group", "empty-orders", "duplicate-groups"]) test(`archive ${outcome} freezes original payload and safely confirms the same request`, async () => {
  const calls = []; let saved = 0;
  const h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); if (calls.length > 1) return ok({ ...result, replayed: true });
    if (outcome === "network") throw new Error("connection lost"); if (outcome === "server") return failure(503); if (outcome === "timeout") return failure(408);
    if (outcome === "invalid-json") return { ok: true, json: async () => { throw new Error("truncated"); } };
    if (outcome === "different-group") return ok({ ...result, results: [{ ...result.results[0], externalOrderKey: "OTHER" }] });
    if (outcome === "empty-orders") return ok({ ...result, results: [{ ...result.results[0], orders: [] }] });
    if (outcome === "duplicate-groups") return ok({ ...result, results: [result.results[0], result.results[0]] });
    return ok({});
  });
  const { draw } = filledDialog(h, { onSaved() { saved++; } }); await find(draw(), "form").props.onSubmit(event());
  assert.equal(find(draw(), "fieldset").props.disabled, true); assert.match(words(draw()), /暂时无法确认上次是否归档成功/); assert.equal(find(draw(), "button", p => words(p.children) === "重试确认上次结果").props.disabled, false);
  find(draw(), "textarea").props.onChange({ target: { value: "不应发出的新内容" } }); await find(draw(), "form").props.onSubmit(event());
  assert.deepEqual(calls[0], calls[1]); assert.equal(saved, 1);
});

test("commit success remains successful when parent refresh rejects and cannot post again", async () => {
  let calls = 0; const h = hooks(async () => { calls++; return ok(result); });
  const { draw } = filledDialog(h, { onSaved: async () => { throw new Error("刷新失败"); } }); await find(draw(), "form").props.onSubmit(event());
  assert.match(words(draw()), /归档已成功，但刷新显示失败/); assert.equal(find(draw(), "fieldset").props.disabled, true); await find(draw(), "form").props.onSubmit(event()); assert.equal(calls, 1);
});

test("late commit after unmount cannot close or alter another company/project", async () => {
  let resolve, saved = 0; const form = {}, h = hooks(() => new Promise(done => { resolve = done; }));
  const { draw } = filledDialog(h, { onSaved() { saved++; } }); const pending = find(draw(), "form").props.onSubmit(event(form)); h.unmount(); resolve(ok(result)); await pending;
  assert.equal(saved, 0); assert.equal(form.savedEvents, undefined);
});

test("preview ignores delayed previous URLs, and rejects malformed group shapes", async () => {
  const pending = new Map(), h = hooks(url => new Promise(resolve => pending.set(url, resolve)));
  const draw = url => h.run(h.loaded.testing.usePreview, url); draw("/old"); h.flushEffects(); h.runTimers();
  assert.equal(draw("/new").data, null); h.flushEffects(); h.runTimers(); pending.get("/new")(ok({ ...listing, projectRevision: 9 })); await tick(); assert.equal(draw("/new").data.projectRevision, 9);
  pending.get("/old")(ok(listing)); await tick(); assert.equal(draw("/new").data.projectRevision, 9);
  for (const bad of [{}, { ...listing, groups: [{}] }, { ...listing, capabilities: { mode: "archive_only", maxCommitGroups: 0 } }]) assert.throws(() => h.loaded.testing.checkedPreview(bad), /响应不完整/);
});

test("main table retains whole-order handlers and clears selections on page/filter changes", async () => {
  const h = hooks(async () => ok({ ...listing, pagination: { ...listing.pagination, total: 21, totalPages: 2 } })), draw = () => h.run(h.loaded.testing.Workspace, props);
  let tree = await settle(h, draw); chooseBasis(tree); tree = await settle(h, draw);
  const table = find(tree, h.tableType); assert.equal(table.props.tableId, "migrations.historical-orders.list"); assert.equal(table.props.rowKey, "externalOrderKey");
  const identity = table.props.columns.find(c => c.key === "sourceOrder"); assert.equal(identity.requiredVisible, true); find(identity.render(group), "button").props.onClick(); assert.equal(find(draw(), h.loaded.testing.GroupDetails).props.externalOrderKey, group.externalOrderKey);
  selectGroup(h, draw()); tree = draw(); assert.equal(find(tree, "button", p => words(p.children) === "核对并整单归档").props.disabled, false);
  find(tree, "button", p => p["aria-label"] === "历史原单下一页").props.onClick(); tree = await settle(h, draw); assert.equal(find(tree, "button", p => words(p.children) === "核对并整单归档").props.disabled, true);
  selectGroup(h, tree); find(draw(), "select", p => p["aria-label"] === "历史订单归档状态").props.onChange({ target: { value: "blocked" } }); tree = await settle(h, draw); assert.equal(find(tree, "button", p => words(p.children) === "核对并整单归档").props.disabled, true);
});

test("only ready groups may be selected and at most 20 whole groups enter confirmation", async () => {
  const rows = Array.from({ length: 21 }, (_, i) => ({ ...group, externalOrderKey: `OLD-${i}` }));
  const h = hooks(async () => ok({ ...listing, groups: rows })), draw = () => h.run(h.loaded.testing.Workspace, props);
  let tree = await settle(h, draw); chooseBasis(tree); tree = await settle(h, draw);
  for (const row of rows.slice(0, 20)) { selectGroup(h, tree, row); tree = draw(); }
  const column = find(tree, h.tableType).props.columns.find(c => c.key === "selection"); assert.equal(column.render(rows[20]).props.disabled, true); assert.equal(column.render({ ...rows[0], state: "blocked" }).props.disabled, true); assert.equal(column.render({ ...rows[0], state: "committed", committed: { orders: [order] } }).props.disabled, true);
  find(tree, "button", p => words(p.children) === "核对并整单归档").props.onClick(); assert.equal(find(draw(), h.loaded.testing.CommitDialog).props.context.groups.length, 20);
});

test("missing source key has a real correction link rather than a blank non-opening detail button", async () => {
  const missing = { ...group, externalOrderKey: "", sourceOrderNumber: "", state: "blocked" }, opened = [];
  const h = hooks(async () => ok({ ...listing, groups: [missing] })), draw = () => h.run(h.loaded.testing.Workspace, { ...props, onOpenRecord: id => opened.push(id) });
  const tree = await settle(h, draw), column = find(tree, h.tableType).props.columns.find(c => c.key === "sourceOrder"), cell = column.render(missing);
  assert.match(words(cell), /来源原单键缺失/); find(cell, "button").props.onClick(); assert.deepEqual(opened, [2]);
  assert.equal(find(tree, h.tableType).props.columns.find(c => c.key === "partitions").render({ ...group, partitions: [], committed: { orders: [order] } }), "1 张归档单");
});

test("workspace successful receipt remains visible when list and parent reload fail", async () => {
  let fail = false; const h = hooks(async () => fail ? failure(503) : ok(listing));
  const draw = () => h.run(h.loaded.testing.Workspace, { ...props, onChanged: async () => { throw new Error("项目刷新失败"); } });
  let tree = await settle(h, draw); chooseBasis(tree); tree = await settle(h, draw); selectGroup(h, tree); tree = draw(); find(tree, "button", p => words(p.children) === "核对并整单归档").props.onClick();
  fail = true; await find(draw(), h.loaded.testing.CommitDialog).props.onSaved(result); tree = draw(); assert.match(words(tree), /历史订单整单归档成功/); assert.match(words(tree), /已归档成功，但部分列表未刷新/); assert.match(words(tree), /不要重复归档/); assert.equal(nodes(tree).some(n => n.type === h.loaded.testing.CommitDialog), false);
});

test("exact group details preserve lines, source provenance, splits and close before cross-window navigation", async () => {
  const calls = [], navigation = [], h = hooks(async url => { calls.push(url); return ok({ ...listing, groups: [{ ...group, state: "committed", committed: { sourceGroupId: 1, orders: [order] } }] }); });
  const draw = () => h.run(h.loaded.testing.GroupDetails, { ...props, externalOrderKey: group.externalOrderKey, currency: "CNY", priceBasis: "tax_inclusive", sourceFiles: [{ id: "FILE1", originalName: "十年历史明细.csv" }], onClose() { navigation.push("close"); }, onOpenOrder(id) { navigation.push(`order:${id}`); }, onOpenRecord(id) { navigation.push(`record:${id}`); } });
  const tree = await settle(h, draw); assert.equal(new URL(calls[0], "http://local").searchParams.get("externalOrderKey"), group.externalOrderKey);
  assert.match(words(tree), /2016-02-03/); assert.match(words(tree), /历史客户/); assert.match(words(tree), /采购一部/); assert.match(words(tree), /十年历史明细.csv/); assert.match(words(tree), /订单明细/); assert.match(words(tree), /11.3000/); assert.match(words(tree), /不代表系统能证明原系统没有漏导/);
  find(tree, h.loaded.testing.ResultOrders).props.onOpenOrder(88); assert.deepEqual(navigation, ["close", "order:88"]);
  find(tree, "button", p => words(p.children) === "#3").props.onClick(); assert.deepEqual(navigation.slice(2), ["close", "record:3"]);
});

test("dialogs consistently route backdrop, X and cancel through existing dirty/busy guard", () => {
  const h = hooks(); const tree = h.run(h.loaded.testing.Dialog, { title: "测试", busy: true, onClose() {}, children: null });
  assert.equal(tree.type, h.guardType); assert.equal(tree.props.busy, true);
  const dismiss = nodes(tree).filter(n => n.type === "button"); assert.equal(dismiss.length, 2); dismiss.forEach(button => { assert.equal(button.props["data-dialog-dismiss"], true); assert.equal(button.props.disabled, true); });
  assert.match(source, /notifyWorkspaceFormSaved\(form\)/);
});

test("migration workbench uses a separate archive tab and keeps order rows out of master commit", () => {
  assert.match(migrationSource, /key: "historical_orders", label: "历史订单归档"/); assert.match(migrationSource, /tab === "historical_orders" && <HistoricalOrderMigrationPanel/);
  assert.match(migrationSource, /onOpenOrder=\{onOpenOrder\}/); assert.match(migrationSource, /onOpenRecord=\{id => void openRecord\(id\)\}/);
  for (const key of ["externalOrderKey", "externalLineKey", "paymentStatus", "currency", "priceBasis", "sourceLineCount"]) assert.match(migrationSource, new RegExp(`${key}: "[^" ]+"`));
  assert.match(migrationSource, /unitPrice: "含税单价"/); assert.match(migrationSource, /unsupportedEntities = new Set\(\["inventory_opening", "inventory_document", "order", "order_item"\]\)/);
});
