import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/QuotationsPage.tsx", import.meta.url), "utf8");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const business = {}, inputs = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: business, Date, Intl });
vm.runInNewContext(compile(await readFile(new URL("../lib/quotation-input.ts", import.meta.url), "utf8")), { exports: inputs, Date, Error, require: () => business });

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
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/business-date": business, "../../lib/quotation-input": inputs,
    "./PurchasingPage.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) },
    "./CustomFieldValuesEditor": { default: Symbol("custom fields"), useCustomFieldDefinitions: () => ({ fields:[], ready:true }) },
    "./InlineFieldSettings": { FieldSetupButton: Symbol("add field") },
    "./ConfigurableDataTable": { default: Symbol("configurable table") },
    "./QuotationOutputActions": { default: Symbol("quotation output actions") },
    "./ReceiptsPanel": { QuotationReceipts: Symbol("quotation receipts"), CurrentReceiptNotice: Symbol("current receipt"),
      useCurrentReceipt: () => ({ blocked: false, refresh() {} }) },
    "./OrderCheckPanel": { OrderCheckPreview: Symbol("order check") },
    "./GuardedModalLayer": { default: Symbol("guarded modal"), notifyWorkspaceFormSaved(form) { form.savedEvents = (form.savedEvents ?? 0) + 1; } },
  };
  const exports = {};
  vm.runInNewContext(compile(source) + "\nexports.testing={Draft,ActionDialog,useQuotationMutation,QuotationWorkspace,Modal,Field};", {
    exports, Date, Error, Intl, URLSearchParams, AbortController, crypto: webcrypto, fetch,
    window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, confirm: () => false }, clearTimeout: id => timers.delete(id), document: { querySelector: () => null },
    require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; },
  });
  return { loaded: exports, slots, tableType: dependencies["./ConfigurableDataTable"].default, outputType: dependencies["./QuotationOutputActions"].default, run(Component, ...props) { cursor = 0; return Component(...props); }, flushEffects() { pending.splice(0).forEach(fn => fn()); }, unmount() { slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); } };
}
const ok = value => ({ ok: true, status: 200, json: async () => value });
const failure = (status = 400, error = "请核对报价字段") => ({ ok: false, status, json: async () => ({ error }) });
const tick = () => new Promise(resolve => setImmediate(resolve));
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const find = (tree, type, predicate = () => true) => { const node = nodes(tree).find(n => n.type === type && predicate(n.props)); assert.ok(node, `missing ${typeof type === "string" ? type : type.name}`); return node; };
const words = node => typeof node === "string" ? node : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const event = () => ({ preventDefault() {}, currentTarget: {} });
const options = { customers: [{ id: 4, code: "C001", name: "测试客户" }], products: [{ id: 8, code: "P001", name: "测试商品", specification: "型号A", unit: "件", taxRate: "0.13" }], units: [], opportunities: [] };
const line = { id: 1, lineNumber: 1, productId: 8, productCode: "P001", productName: "测试商品", specification: "型号A", unit: "件", quantity: "1", unitPrice: "11.30", taxRate: "0.13", amountIncludingTax: "11.30", amountExcludingTax: "10.00", taxAmount: "1.30", notes: "行备注" };
const quote = { id: 12, revision: 3, quoteNumber: "QT001", customerId: 4, customerName: "测试客户", orgUnitId: null, orgUnitName: "", opportunityId: null, opportunityTitle: "", quoteDate: "2026-01-01", validUntil: "2099-01-01", taxRate: "0.13", status: "draft", notes: "保留报价备注", createdByUserId: 7, createdBy: "操作员", approvedBy: "", expired: false, convertedOrderId: null, convertedOrderNumber: "", amountIncludingTax: "11.30", amountExcludingTax: "10.00", taxAmount: "1.30", lines: [line], versions: [] };
const detail = { ok: true, quotation: quote, options };
const listing = { quotations: [quote], total: 1, page: 1, pageSize: 20, options };
const payload = { companyId: 5, action: "create", customerId: 4, notes: "原始内容" };
const pageProps = { companyId: 5, currentUserId: 7, permissions: ["orders.read", "orders.write", "records.correct"] };

test("quotation same-frame double submit locks synchronously and committed form cannot post again", async () => {
  const calls = []; let resolve, saved = 0; const form = {};
  const h = hooks((_url, init) => { calls.push(JSON.parse(init.body)); return new Promise(done => { resolve = done; }); });
  const draw = () => h.run(h.loaded.testing.useQuotationMutation, () => { saved++; }, () => {});
  let mutation = draw(); h.flushEffects();
  const first = mutation.submit(payload, form), second = mutation.submit(payload, form);
  assert.equal(calls.length, 1); assert.match(calls[0].requestId, /^[A-Za-z0-9_-]{8,100}$/); assert.equal(draw().busy, true);
  resolve(ok(detail)); await Promise.all([first, second]); mutation = draw();
  assert.equal(mutation.busy, false); assert.equal(mutation.committed, true); assert.equal(saved, 1); assert.equal(form.savedEvents, 1);
  await mutation.submit(payload, form); assert.equal(calls.length, 1);
});

test("known quotation validation failures preserve request id until corrected content changes", async () => {
  const calls = [], errors = [];
  const h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); return failure(); });
  const draw = () => h.run(h.loaded.testing.useQuotationMutation, () => assert.fail("400 must not save"), text => errors.push(text));
  await draw().submit(payload, {}); await draw().submit({ ...payload }, {}); await draw().submit({ ...payload, notes: "修正" }, {});
  assert.equal(calls[0].requestId, calls[1].requestId); assert.notEqual(calls[1].requestId, calls[2].requestId);
  assert.equal(draw().uncertain, false); assert.ok(errors.includes("请核对报价字段"));
});

for (const outcome of ["network", "server", "timeout", "invalid-json", "malformed", "missing-confirmation", "wrong-id", "wrong-amount", "wrong-lines"]) test(`quotation ${outcome} freezes and retries the original payload/id`, async () => {
  const calls = [], errors = []; let saved = 0;
  const original = { ...payload, action: "edit", id: quote.id, revision: quote.revision };
  const h = hooks(async (_url, init) => {
    calls.push(JSON.parse(init.body)); if (calls.length > 1) return ok(detail);
    if (outcome === "network") throw new Error("connection reset");
    if (outcome === "server") return failure(503);
    if (outcome === "timeout") return failure(408);
    if (outcome === "invalid-json") return { ok: true, status: 200, json: async () => { throw new SyntaxError("truncated"); } };
    if (outcome === "missing-confirmation") return ok({ quotation: quote });
    if (outcome === "wrong-id") return ok({ ...detail, quotation: { ...quote, id: 99 } });
    if (outcome === "wrong-amount") return ok({ ...detail, quotation: { ...quote, amountIncludingTax: null } });
    if (outcome === "wrong-lines") return ok({ ...detail, quotation: { ...quote, lines: [{}] } });
    return ok({});
  });
  const draw = () => h.run(h.loaded.testing.useQuotationMutation, () => { saved++; }, text => errors.push(text));
  await draw().submit(original, {}); assert.equal(draw().uncertain, true); assert.match(errors.at(-1), /原请求核对/);
  await draw().submit({ ...original, notes: "不应发送的新内容" }, {});
  assert.deepEqual(calls[0], calls[1]); assert.equal(saved, 1); assert.equal(draw().uncertain, false);
});

test("late mutation responses after unmount/company switch cannot notify or reopen a quotation", async () => {
  let resolve, saved = 0; const form = {};
  const h = hooks(() => new Promise(done => { resolve = done; }));
  const mutation = h.run(h.loaded.testing.useQuotationMutation, () => { saved++; }, () => {}); h.flushEffects();
  const pending = mutation.submit(payload, form); h.unmount(); resolve(ok(detail)); await pending;
  assert.equal(saved, 0); assert.equal(form.savedEvents, undefined);
});

test("async post-save display failure never becomes a failed write or another submit", async () => {
  const errors = []; let calls = 0;
  const h = hooks(async () => { calls++; return ok(detail); });
  const draw = () => h.run(h.loaded.testing.useQuotationMutation, async () => { throw new Error("显示刷新失败"); }, text => errors.push(text));
  await draw().submit(payload, {}); assert.match(errors.at(-1), /已保存成功.*无需重复提交/);
  await draw().submit(payload, {}); assert.equal(calls, 1); assert.equal(draw().committed, true);
});

for (const action of ["submit", "approve", "return", "cancel", "convert"]) test(`quotation ${action} handler double-click lock and full-fieldset busy protection preserve rejected input`, async () => {
  const calls = []; let resolve;
  const h = hooks((_url, init) => { calls.push(JSON.parse(init.body)); return new Promise(done => { resolve = done; }); });
  const props = { companyId: 5, quote, action, onClose() {}, onSaved() { assert.fail("400 must not close"); } };
  const draw = () => h.run(h.loaded.testing.ActionDialog, props);
  let tree = draw(); find(tree, "textarea").props.onChange({ target: { value: "已与客户确认" } }); tree = draw();
  const submit = find(tree, "form").props.onSubmit, first = submit(event()), second = submit(event());
  assert.equal(calls.length, 1); assert.equal(calls[0].action, action); assert.equal(calls[0].revision, 3); assert.equal(find(draw(), "fieldset").props.disabled, true);
  resolve(failure()); await Promise.all([first, second]); tree = draw();
  assert.equal(find(tree, "fieldset").props.disabled, false); assert.equal(find(tree, "textarea").props.value, "已与客户确认"); assert.match(words(tree), /请核对报价字段/);
});

for (const editing of [false, true]) test(`quotation ${editing ? "edit" : "create"} real draft handler locks and preserves product lines`, async () => {
  const calls = []; let resolve;
  const h = hooks((_url, init) => { calls.push(JSON.parse(init.body)); return new Promise(done => { resolve = done; }); });
  const props = { companyId: 5, quote: editing ? quote : undefined, initialOptions: options, onClose() {}, onSaved() {} };
  const draw = () => h.run(h.loaded.testing.Draft, props); let tree = draw();
  if (editing) find(tree, "textarea").props.onChange({ target: { value: "客户要求调整" } });
  else {
    find(tree, h.loaded.testing.Field, p => p.label === "报价客户 *").props.children.props.onChange({ target: { value: "4" } });
    find(tree, "select", p => p["aria-label"] === "第 1 行商品").props.onChange({ target: { value: "8" } });
    find(tree, "input", p => p["aria-label"] === "第 1 行含税单价").props.onChange({ target: { value: "11.30" } });
  }
  tree = draw(); const submit = find(tree, "form").props.onSubmit, first = submit(event()), second = submit(event());
  assert.equal(calls.length, 1); assert.equal(calls[0].action, editing ? "edit" : "create"); assert.equal(calls[0].lines[0].unit, "件"); assert.equal(calls[0].lines[0].unitPrice, "11.30");
  assert.equal(find(draw(), "fieldset").props.disabled, true); resolve(failure()); await Promise.all([first, second]);
  tree = draw(); assert.equal(find(tree, "fieldset").props.disabled, false); assert.equal(find(tree, "input", p => p["aria-label"] === "第 1 行含税单价").props.value, "11.30");
});

test("uncertain conversion freezes order date/reason and its retry uses original content", async () => {
  const calls = []; const converted = { ...quote, status: "converted", convertedOrderId: 33, convertedOrderNumber: "SO0033" };
  const h = hooks(async (_url, init) => { calls.push(JSON.parse(init.body)); if (calls.length === 1) throw new Error("connection reset"); return ok({ ...detail, quotation: converted, replayed: true }); });
  let saved = 0; const props = { companyId: 5, quote, action: "convert", onClose() {}, onSaved(result) { saved++; assert.equal(result.convertedOrderId, 33); } };
  const draw = () => h.run(h.loaded.testing.ActionDialog, props); let tree = draw();
  find(tree, "textarea").props.onChange({ target: { value: "客户确认成交" } }); tree = draw(); await find(tree, "form").props.onSubmit(event()); tree = draw();
  assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(find(tree, "button", p => words(p.children) === "重试确认上次结果").props.disabled, false);
  await find(tree, "form").props.onSubmit(event()); assert.deepEqual(calls[0], calls[1]); assert.equal(saved, 1);
});

test("successful quotation save stays successful when list/detail/dashboard refresh fail", async () => {
  const h = hooks(async () => failure(503, "列表详情暂不可用"));
  const props = { ...pageProps, onChanged: async () => { throw new Error("首页暂不可用"); } };
  const draw = () => h.run(h.loaded.testing.QuotationWorkspace, props); let tree = draw();
  find(tree, "button", p => words(p.children).includes("新增报价")).props.onClick(); tree = draw();
  await find(tree, h.loaded.testing.Draft).props.onSaved(quote); tree = draw();
  assert.equal(nodes(tree).some(n => n.type === h.loaded.testing.Draft), false);
  assert.match(words(tree), /报价已保存，历史版本已保留/); assert.match(words(tree), /报价已保存成功，但部分列表、详情或首页未刷新/);
  assert.match(words(tree), /首页暂不可用/); assert.match(words(tree), /无需重复提交/);
  assert.match(find(tree, h.loaded.testing.Modal).props.title, /QT001/);
});

test("onChanged promise is awaited and a late successful detail refresh cannot reopen a dismissed modal", async () => {
  let resolveDetail, resolveParent;
  const h = hooks(async url => url.includes("&id=") ? new Promise(done => { resolveDetail = done; }) : ok(listing));
  const props = { ...pageProps, onChanged: () => new Promise(done => { resolveParent = done; }) };
  const draw = () => h.run(h.loaded.testing.QuotationWorkspace, props); let tree = draw();
  find(tree, "button", p => words(p.children).includes("新增报价")).props.onClick(); tree = draw();
  let finished = false; const pending = find(tree, h.loaded.testing.Draft).props.onSaved(quote).then(() => { finished = true; }); await tick(); tree = draw();
  find(tree, h.loaded.testing.Modal).props.onClose(); resolveDetail(ok(detail)); await tick(); assert.equal(finished, false);
  resolveParent(); await pending; tree = draw(); assert.equal(nodes(tree).some(n => n.type === h.loaded.testing.Modal), false);
});

test("background detail refresh cannot replace an edit revision or its form", async () => {
  let resolveDetail;
  const h = hooks(async url => url.includes("&id=") ? new Promise(done => { resolveDetail = done; }) : ok(listing));
  const draw = () => h.run(h.loaded.testing.QuotationWorkspace, pageProps); let tree = draw();
  find(tree, "button", p => words(p.children).includes("新增报价")).props.onClick(); tree = draw();
  const pending = find(tree, h.loaded.testing.Draft).props.onSaved(quote); await tick(); tree = draw();
  find(tree, "button", p => words(p.children) === "修改草稿").props.onClick();
  resolveDetail(ok({ ...detail, quotation: { ...quote, revision: 4 } })); await pending; tree = draw();
  assert.equal(find(tree, h.loaded.testing.Draft).props.quote.revision, 3); assert.equal(nodes(tree).some(n => n.type === h.loaded.testing.Modal), false);
});

test("company key isolates quotations and unmounted workspace drops late detail/list responses", async () => {
  let resolveDetail, resolveList, parentRefreshes = 0;
  const h = hooks(url => new Promise(done => { if (url.includes("&id=")) resolveDetail = done; else resolveList = done; }));
  const wrapper = h.run(h.loaded.default, pageProps), other = h.run(h.loaded.default, { ...pageProps, companyId: 6 }); assert.notEqual(wrapper.key, other.key);
  const draw = () => h.run(h.loaded.testing.QuotationWorkspace, { ...pageProps, onChanged: () => { parentRefreshes++; } }); let tree = draw(); h.flushEffects();
  find(tree, "button", p => words(p.children).includes("新增报价")).props.onClick(); tree = draw(); h.flushEffects();
  const pending = find(tree, h.loaded.testing.Draft).props.onSaved(quote); h.unmount(); const before = [...h.slots];
  resolveDetail(ok({ ...detail, quotation: { ...quote, revision: 4 } })); resolveList(ok(listing)); await pending;
  assert.deepEqual(h.slots, before); assert.equal(parentRefreshes, 0);
});

const historyQuote = { ...quote, revision: 5, versions: [
  { revision: 3, action: "edit", actor: "原制单人", createdAt: "2026-01-03T00:00:00Z", reason: "历史报价", snapshot: { ...quote, id: 999, revision: 99, amountIncludingTax: "99.00" } },
  { revision: 1, action: "create", actor: "原制单人", createdAt: "2026-01-01T00:00:00Z", reason: "原始报价", snapshot: { ...quote, revision: 1 } },
] };
async function openQuoteThroughList(permissions) {
  const requests = [];
  const h = hooks(async url => { requests.push(url); return ok(url.includes("&id=") ? { ...detail, quotation: historyQuote } : { ...listing, quotations: [historyQuote] }); });
  const draw = () => h.run(h.loaded.testing.QuotationWorkspace, { ...pageProps, permissions });
  let tree = draw(); find(tree, "button", p => words(p.children) === "刷新").props.onClick(); await tick(); tree = draw();
  const table = find(tree, h.tableType); const identity = table.props.columns.find(column => column.key === "quoteNumber").render(table.props.rows[0]);
  find(identity, "button").props.onClick(); await tick(); tree = draw();
  assert.match(requests.at(-1), /companyId=5&id=12$/);
  return { h, tree };
}

test("opening a quote through its actual list handler binds current and historical outputs to explicit immutable versions", async () => {
  const { h, tree } = await openQuoteThroughList(["orders.read", "reports.export"]);
  const actions = nodes(tree).filter(node => node.type === h.outputType);
  assert.deepEqual(actions.map(node => ({ company: node.props.companyId, quote: node.props.quotationId, version: node.props.revision, permitted: node.props.canExport })), [
    { company: 5, quote: 12, version: 5, permitted: true }, { company: 5, quote: 12, version: 3, permitted: true }, { company: 5, quote: 12, version: 1, permitted: true },
  ]);
  const current = find(tree, "section", props => props["aria-label"] === "当前报价版本 v5 输出"); assert.match(words(current), /当前版本/);
  for (const version of [3, 1]) {
    const history = find(tree, "details", props => nodes(props.children).some(node => node.type === "section" && node.props["aria-label"] === `历史报价版本 v${version} 输出`));
    assert.equal(find(history, h.outputType).props.revision, version);
  }
});

for (const permissions of [["orders.read"], ["reports.export"], ["orders.write", "records.correct"], []]) test(`quotation output controls require both read and export: ${permissions.join(",") || "none"}`, async () => {
  const { h, tree } = await openQuoteThroughList(permissions);
  assert.equal(nodes(tree).some(node => node.type === h.outputType), false);
  assert.equal(nodes(tree).some(node => node.type === "section" && node.props["aria-label"]?.includes("版本")), false);
});
