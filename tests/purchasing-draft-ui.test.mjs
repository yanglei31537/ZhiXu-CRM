import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/PurchasingPage.tsx", import.meta.url), "utf8");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const business = {};
const navigation = {};
const credit = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/purchase-credit.ts", import.meta.url), "utf8")), { exports: credit });
vm.runInNewContext(compile(await readFile(new URL("../lib/inventory-source-navigation.ts", import.meta.url), "utf8")), { exports: navigation });
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: business, Date, Intl });
const options = { suppliers: [{ id: 4, code: "S1", name: "供货商" }], warehouses: [{ id: 6, code: "W1", name: "仓库", batchManaged: false }], products: [{ id: 8, code: "P1", name: "候选商品", specification: "A", unit: "件", taxRate: "0.13", status: "active" }] };
const sourceLine = { id: 77, lineNumber: 1, productId: 108, productCode: "P101", productName: "首百项之外商品", specification: "精密型号", unit: "件", currentProductUnit: "件", productStatus: "active", quantity: "999999999999.123456", receivedQuantity: "0.000000", remainingQuantity: "999999999999.123456", unitPrice: "0.123456", taxRate: "0.130001", amountIncludingTax: "139505403455.88", amountExcludingTax: "123456000000.00", taxAmount: "13900000015.88", notes: "原行备注" };
const order = { id: 12, revision: 3, orderNumber: "PO-SOURCE", supplierId: 4, supplierName: "供货商", supplierStatus: "active", warehouseId: 6, warehouseName: "仓库", warehouseStatus: "active", orderDate: "2026-01-01", expectedDate: "2026-02-01", status: "draft", notes: "原单备注", batchManaged: false, createdBy: "原录单人", approvedBy: null, cancelReason: "", amountIncludingTax: "139505403455.88", amountExcludingTax: "123456000000.00", taxAmount: "13900000015.88", quantity: sourceLine.quantity, receivedQuantity: "0.000000", lines: [sourceLine], receipts: [], copiedFrom: null, history: [] };
const permissions = ["suppliers.read", "suppliers.write", "inventory.read", "inventory.write", "inventory.approve"];
const ok = value => ({ ok: true, status: 200, json: async () => value });
const fail = (status = 400, fieldErrors = {}) => ({ ok: false, status, json: async () => ({ error: "请核对采购字段", fieldErrors }) });
const tick = () => new Promise(resolve => setImmediate(resolve));
const event = () => ({ preventDefault() {}, currentTarget: {} });
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.type?.name === "FieldError" ? node.props.message || "" : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate = () => true) => { const node = nodes(tree).find(n => n.type === type && predicate(n.props)); assert.ok(node, `missing ${typeof type === "string" ? type : type.name}`); return node; };
const labeled = (tree, label) => { const node = nodes(tree).find(n => n.props?.["aria-label"] === label); assert.ok(node, `missing ${label}`); return node; };
const button = (tree, label) => find(tree, "button", props => words(props.children) === label);
function harness(fetchOverride, props = {}) {
  let cursor = 0, timerId = 0; const slots = [], pending = [], timers = new Map(), calls = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useCallback(callback, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, callback }; return slots[index].callback; },
    useEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !same(previous.deps, deps)) pending.push(() => { previous?.cleanup?.(); slots[index] = { deps, effect: true, cleanup: effect() }; }); },
  };
  let navigationCount = 0;
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/business-date": business, "../../lib/purchase-credit": credit, "../../lib/inventory-source-navigation": navigation,
    "./PurchasingPage.module.css": { default: new Proxy({}, { get: (_t, key) => String(key) }) }, "./OperationsExportButton": { default: Symbol("export") }, "./BusinessFields": { BusinessFields: () => null, BusinessValues: () => null, businessFieldPayload: form => form?.businessFields ? {businessFields:form.businessFields} : {} }, "./ConfigurableDataTable": { default: Symbol("table") }, "./ModalLayer": { default: Symbol("portal"), notifyWorkspaceNavigation() { navigationCount++; } },
    "./useDialogDismissGuard": { useDialogDismissGuard: () => ({ captureProps: {}, requestClose() {} }) }, "./GuardedModalLayer": { notifyWorkspaceFormSaved(form) { form.saved = (form.saved ?? 0) + 1; } },
  };
  const exports = {};
  vm.runInNewContext(compile(source) + "\nexports.testing={PurchasingWorkspace,Modal,checkedOrder,PurchaseReadOnlyTable,CloseSummary,remainingQuantity,canEndRemaining,overdueArrival};", { exports, Date, Intl, Error, URLSearchParams, AbortController, AbortSignal, queueMicrotask, crypto: webcrypto,
    fetch: async (url, init) => { calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null }); if (fetchOverride) { const result = fetchOverride(url, init, calls); if (result !== undefined) return await result; } return ok(url.includes("&id=") ? { order: props.order ?? order, options: props.options ?? options } : { orders: [props.order ?? order], total: 1, page: 1, pageSize: 20, options: props.options ?? options }); },
    window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout: id => timers.delete(id), requestAnimationFrame() { return 0; }, cancelAnimationFrame() {} },
    require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; },
  });
  const pageProps = { companyId: 5, permissions, ...props };
  const h = { calls, get navigationCount() { return navigationCount; }, tableType: dependencies["./ConfigurableDataTable"].default, Modal: exports.testing.Modal, ReadOnlyTable: exports.testing.PurchaseReadOnlyTable, exports,
    draw(extra = {}) { cursor = 0; Object.assign(pageProps, extra); return exports.testing.PurchasingWorkspace(pageProps); }, drawReadOnlyTable(props) { cursor = 0; return exports.testing.PurchaseReadOnlyTable(props); }, flushEffects() { pending.splice(0).forEach(fn => fn()); }, runTimers() { const jobs = [...timers.values()]; timers.clear(); jobs.forEach(fn => fn()); }, unmount() { slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); },
  }; return h;
}
async function mount(h) { h.draw(); h.flushEffects(); h.runTimers(); await tick(); return h.draw(); }
async function open(h, id = 12) { const tree = await mount(h), table = find(tree, h.tableType); await table.props.columns.find(c => c.key === "actions").render({ ...order, id }).props.onClick(); await tick(); return h.draw(); }
async function draft(h, mode = "update_draft") { let tree = await open(h); button(tree, mode === "copy" ? "复制为新草稿" : "编辑草稿").props.onClick(); tree = h.draw(); labeled(tree, "采购操作原因").props.onChange({ target: { value: "采购计划调整" } }); return h.draw(); }
const mutationCalls = h => h.calls.filter(call => call.body);
const draftForm = tree => find(tree, "form", props => props.onSubmit?.name === "submitCreate");

test("incoming source opens exact purchase ID, a fresh request reopens same ID, and no permission means no detail request", async () => {
  const h = harness(undefined, { targetId: 12, targetRequestKey: "source:1" });
  let tree = await mount(h); assert.match(find(tree, h.Modal).props.title, /PO-SOURCE/);
  const count = () => h.calls.filter(call => call.url.includes("&id=12")).length;
  assert.equal(count(), 1); button(tree, "关闭").props.onClick(); tree = h.draw(); h.flushEffects(); await tick(); assert.equal(count(), 1);
  h.draw({ targetRequestKey: "source:2" }); h.flushEffects(); await tick(); tree = h.draw(); assert.equal(count(), 2); assert.match(find(tree, h.Modal).props.title, /PO-SOURCE/);
  const forbidden = harness(undefined, { targetId: 12, permissions: ["inventory.read"] }); await mount(forbidden);
  assert.equal(forbidden.calls.filter(call => call.url.includes("&id=")).length, 0);
});

test("incoming purchase navigation preserves unsaved edits until close, then opens the queued source", async () => {
  const h = harness(); let tree = await draft(h);
  labeled(tree, "第1行数量").props.onChange({ target: { value: "3.123456" } });
  h.draw({ targetId: 12, targetRequestKey: "queued" }); h.flushEffects(); await tick(); tree = h.draw();
  assert.equal(labeled(tree, "第1行数量").props.value, "3.123456"); assert.equal(mutationCalls(h).length, 0);
  assert.match(words(tree), /当前表单保留/); find(tree, h.Modal).props.onClose(); h.draw(); h.flushEffects(); await tick(); tree = h.draw();
  assert.match(find(tree, h.Modal).props.title, /PO-SOURCE/); assert.equal(h.calls.filter(call => call.url.includes("&id=12")).length, 2);
});

test("newest purchase source wins over an older slow detail response", async () => {
  let late;
  const h = harness((url) => url.includes("&id=12") ? new Promise(resolve => { late = resolve; }) : url.includes("&id=13") ? ok({ order: { ...order, id: 13, orderNumber: "PO-LATEST" }, options }) : undefined, { targetId: 12, targetRequestKey: 1 });
  await mount(h); h.draw({ targetId: 13, targetRequestKey: 2 }); h.flushEffects(); await tick(); assert.match(find(h.draw(), h.Modal).props.title, /PO-LATEST/);
  late(ok({ order, options })); await tick(); assert.match(find(h.draw(), h.Modal).props.title, /PO-LATEST/);
});

test("edit reuses real source fields including products outside first 100 and never writes before save", async () => {
  const h = harness(), tree = await draft(h);
  assert.equal(labeled(tree, "第1行商品").props.value, "108"); assert.match(words(labeled(tree, "第1行商品")), /P101.*首百项之外商品/);
  assert.equal(labeled(tree, "第1行数量").props.value, sourceLine.quantity); assert.equal(labeled(tree, "第1行未税单价").props.value, "0.123456"); assert.equal(labeled(tree, "第1行税率百分比").props.value, "13.0001");
  assert.equal(labeled(tree, "订单日期").props.value, order.orderDate); assert.equal(labeled(tree, "预计到货日期").props.value, order.expectedDate); assert.equal(mutationCalls(h).length, 0);
});

test("actual update handler preserves existing line IDs, adds/deletes rows and sends exact strings with revision", async () => {
  const h = harness((_url, init) => init?.method === "POST" ? fail() : undefined); let tree = await draft(h);
  button(tree, "添加商品行（1/100）").props.onClick(); tree = h.draw();
  labeled(tree, "第2行商品").props.onChange({ target: { value: "8" } }); labeled(tree, "第2行未税单价").props.onChange({ target: { value: "0" } }); tree = h.draw();
  draftForm(tree).props.onSubmit(event()); await tick(); const first = mutationCalls(h)[0].body;
  assert.equal(first.action, "update_draft"); assert.equal(first.id, 12); assert.equal(first.revision, 3); assert.equal(first.reason, "采购计划调整"); assert.equal(first.lines[0].id, 77); assert.equal(first.lines[0].quantity, sourceLine.quantity); assert.equal(first.lines[0].taxRate, "0.130001"); assert.equal(first.lines[1].id, undefined); assert.equal(first.lines[1].unitPrice, "0");
  tree = h.draw(); labeled(tree, "删除第1行").props.onClick(); tree = h.draw(); draftForm(tree).props.onSubmit(event()); await tick();
  assert.equal(mutationCalls(h)[1].body.lines.length, 1); assert.equal(mutationCalls(h)[1].body.lines[0].id, undefined);
});

for (const status of ["draft", "approved", "partial_received", "received", "cancelled"]) test(`copy ${status} opens a new unsaved draft without inheriting lifecycle or line identity`, async () => {
  const original = { ...order, status, receivedQuantity: status.includes("received") ? "2" : "0", approvedBy: "审核人", receipts: status.includes("received") ? [{ id: 1, documentNumber: "IN1", businessDate: "2026-01-02", amountIncludingTax: "2.00", lines: [] }] : [] };
  const h = harness((_url, init) => init?.method === "POST" ? fail() : undefined, { order: original }); let tree = await open(h);
  assert.equal(nodes(tree).some(node => node.type === "button" && words(node.props.children) === "编辑草稿"), status === "draft");
  button(tree, "复制为新草稿").props.onClick(); tree = h.draw(); assert.equal(mutationCalls(h).length, 0);
  assert.equal(labeled(tree, "订单日期").props.value, business.businessToday()); assert.equal(labeled(tree, "预计到货日期").props.value, ""); assert.match(words(tree), /不继承原单号、审批、收货、库存或付款/);
  labeled(tree, "采购操作原因").props.onChange({ target: { value: "客户追加采购" } }); tree = h.draw(); draftForm(tree).props.onSubmit(event()); await tick();
  const body = mutationCalls(h)[0].body; assert.equal(body.action, "copy"); assert.equal(body.sourceOrderId, 12); assert.equal(body.sourceRevision, 3); assert.equal(body.expectedDate, null); assert.equal(body.lines[0].id, undefined);
  for (const key of ["id", "revision", "status", "orderNumber", "approvedBy", "receivedQuantity", "receipts", "amountIncludingTax"]) assert.equal(body[key], undefined, key);
});

test("read-only and write-without-read users have no edit/copy actions", async () => {
  for (const allowed of [["suppliers.read"], ["suppliers.write"]]) { const h = harness(undefined, { permissions: allowed }), tree = await open(h); for (const label of ["编辑草稿", "复制为新草稿", "新建采购单"]) assert.ok(!nodes(tree).some(node => node.type === "button" && words(node.props.children) === label)); }
});

test("inactive source references stay visible and are blocked inline instead of becoming blank", async () => {
  const h = harness(undefined, { order: { ...order, supplierStatus: "inactive", warehouseStatus: "inactive", lines: [{ ...sourceLine, productStatus: "inactive" }] }, options: { ...options, suppliers: [], warehouses: [] } }); let tree = await draft(h);
  assert.match(words(labeled(tree, "供应商")), /供货商（已停用/); assert.match(words(labeled(tree, "收货仓库")), /仓库（已停用/); assert.match(words(labeled(tree, "第1行商品")), /首百项之外商品.*已停用/);
  draftForm(tree).props.onSubmit(event()); tree = h.draw(); assert.equal(mutationCalls(h).length, 0); assert.match(words(tree), /原供应商已停用/); assert.match(words(tree), /原仓库已停用/); assert.match(words(tree), /原商品已停用/);
});

test("changed product units require deliberate re-selection and do not silently reuse source quantities", async () => {
  const h = harness(undefined, { order: { ...order, lines: [{ ...sourceLine, currentProductUnit: "箱" }] } }); let tree = await draft(h);
  assert.match(words(tree), /原单单位为“件”.*当前商品单位为“箱”/); draftForm(tree).props.onSubmit(event()); assert.equal(mutationCalls(h).length, 0);
  tree = h.draw(); button(tree, "重新选择商品并核对数量").props.onClick(); tree = h.draw(); assert.equal(labeled(tree, "第1行商品").props.value, "");
});

test("reason and line validation is inline, while server field paths target the same row", async () => {
  const h = harness((_url, init) => init?.method === "POST" ? fail(400, { "lines.0.quantity": "数量超过允许范围", reason: "原因需要补充" }) : undefined); let tree = await draft(h);
  labeled(tree, "采购操作原因").props.onChange({ target: { value: "短" } }); tree = h.draw(); draftForm(tree).props.onSubmit(event()); tree = h.draw(); assert.equal(labeled(tree, "采购操作原因").props["aria-invalid"], true); assert.equal(mutationCalls(h).length, 0);
  labeled(tree, "采购操作原因").props.onChange({ target: { value: "采购计划调整" } }); tree = h.draw(); draftForm(tree).props.onSubmit(event()); await tick(); tree = h.draw();
  assert.equal(labeled(tree, "第1行数量").props["aria-invalid"], true); assert.match(words(tree), /数量超过允许范围/); assert.equal(labeled(tree, "第1行数量").props.value, sourceLine.quantity);
});

test("same-frame duplicate submits lock, freeze all fields and cannot write again after success", async () => {
  let resolve, changed = 0; const h = harness((_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined, { onChanged: () => { changed++; } }); let tree = await draft(h); const form = event(), submit = draftForm(tree).props.onSubmit;
  submit(form); submit(form); assert.equal(mutationCalls(h).length, 1); tree = h.draw(); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(find(tree, h.Modal).props.busy, true);
  resolve(ok({ order: { ...order, revision: 4 }, replayed: false })); await tick(); tree = h.draw(); assert.equal(form.currentTarget.saved, 1); assert.equal(changed, 1); assert.match(words(tree), /采购草稿修改已保存/); submit(form); await tick(); assert.equal(mutationCalls(h).length, 1);
});

for (const outcome of ["network", "server", "timeout", "invalid-json", "malformed", "wrong-id", "wrong-status", "missing-replayed"]) test(`purchase ${outcome} freezes original payload and retries without duplicate copy`, async () => {
  let count = 0; const h = harness((_url, init) => {
    if (init?.method !== "POST") return; count++;
    if (count > 1) return ok({ order: { ...order, id: 22, revision: 1, orderNumber: "PO-COPY" }, replayed: true });
    if (outcome === "network") throw new Error("connection reset"); if (outcome === "server") return fail(503); if (outcome === "timeout") return fail(408);
    if (outcome === "invalid-json") return { ok: true, status: 200, json: async () => { throw new Error("truncated"); } };
    if (outcome === "wrong-id") return ok({ order, replayed: false }); if (outcome === "wrong-status") return ok({ order: { ...order, id: 22, status: "approved" }, replayed: false });
    if (outcome === "missing-replayed") return ok({ order: { ...order, id: 22 } }); return ok({});
  }); let tree = await draft(h, "copy"); draftForm(tree).props.onSubmit(event()); await tick(); tree = h.draw();
  assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(find(tree, h.Modal).props.busy, true); assert.equal(button(tree, "重试确认上次结果").props.disabled, false); assert.match(words(tree), /原内容与请求编号已锁定/);
  find(tree, h.Modal).props.onClose(); assert.ok(find(h.draw(), h.Modal));
  labeled(tree, "采购备注").props.onChange({ target: { value: "即使异常触发也不能发新内容" } }); tree = h.draw(); draftForm(tree).props.onSubmit(event()); await tick();
  assert.deepEqual(mutationCalls(h)[0].body, mutationCalls(h)[1].body); assert.match(words(h.draw()), /已确认此前提交成功，未重复执行/);
});

test("draft edit reads new fields before fingerprinting and reuses the original values on uncertain retry", async () => {
  const h = harness((_url, init) => init?.method === "POST" ? fail(503) : undefined);
  const tree = await draft(h);
  const submitted = event(); submitted.currentTarget.businessFields = { shipping: "按批发货", verified: false };
  draftForm(tree).props.onSubmit(submitted); await tick();
  const retry = event(); retry.currentTarget.businessFields = { shipping: "未提交内容" };
  draftForm(h.draw()).props.onSubmit(retry); await tick();
  const [first, second] = mutationCalls(h);
  assert.equal(first.body.action, "update_draft");
  assert.deepEqual(first.body.businessFields, submitted.currentTarget.businessFields);
  assert.deepEqual(second.body, first.body);
});

test("known validation failures keep inputs and key until the user changes content", async () => {
  const h = harness((_url, init) => init?.method === "POST" ? fail() : undefined); let tree = await draft(h);
  for (let i = 0; i < 2; i++) { draftForm(tree).props.onSubmit(event()); await tick(); tree = h.draw(); }
  assert.equal(mutationCalls(h)[0].body.requestId, mutationCalls(h)[1].body.requestId); assert.equal(find(tree, "fieldset").props.disabled, false);
  labeled(tree, "采购备注").props.onChange({ target: { value: "修改后的备注" } }); tree = h.draw(); draftForm(tree).props.onSubmit(event()); await tick(); assert.notEqual(mutationCalls(h)[1].body.requestId, mutationCalls(h)[2].body.requestId);
});

test("unknown purchase result stays locked after a later 4xx and reuses the original payload until confirmed", async () => {
  let attempts = 0;
  const h = harness((_url, init) => {
    if (init?.method !== "POST") return;
    attempts++;
    if (attempts === 1) throw new Error("connection lost after commit");
    if (attempts === 2) return fail(409);
    return ok({ order: { ...order, id: 22, revision: 1, orderNumber: "PO-COPY" }, replayed: true });
  });
  let tree = await draft(h, "copy");
  for (let index = 0; index < 2; index++) {
    draftForm(tree).props.onSubmit(event()); await tick(); tree = h.draw();
    assert.equal(find(tree, "fieldset").props.disabled, true);
    assert.equal(find(tree, h.Modal).props.busy, true);
    assert.equal(button(tree, "重试确认上次结果").props.disabled, false);
  }
  labeled(tree, "采购备注").props.onChange({ target: { value: "不应替换已冻结请求" } }); tree = h.draw();
  draftForm(tree).props.onSubmit(event()); await tick();
  assert.deepEqual(mutationCalls(h)[0].body, mutationCalls(h)[1].body);
  assert.deepEqual(mutationCalls(h)[0].body, mutationCalls(h)[2].body);
  assert.match(words(h.draw()), /已确认此前提交成功，未重复执行/);
});

test("successful save awaits parent refresh and reports rejected refresh without reopening a writable draft", async () => {
  let rejectParent; const h = harness((_url, init) => init?.method === "POST" ? ok({ order: { ...order, revision: 4 }, replayed: false }) : undefined, { onChanged: () => new Promise((_resolve, reject) => { rejectParent = reject; }) }); let tree = await draft(h);
  draftForm(tree).props.onSubmit(event()); await tick(); tree = h.draw(); assert.equal(find(tree, h.Modal).props.busy, true); assert.match(words(tree), /采购草稿修改已保存/);
  rejectParent(new Error("首页断网")); await tick(); tree = h.draw(); assert.equal(find(tree, h.Modal).props.busy, false); assert.match(words(tree), /关联视图刷新失败.*无需重复提交/); assert.equal(mutationCalls(h).length, 1);
});

test("late mutation after company unmount cannot notify a form, refresh another company or reopen detail", async () => {
  let resolve, changed = 0; const h = harness((_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined, { onChanged: () => { changed++; } }); const tree = await draft(h), form = event(); draftForm(tree).props.onSubmit(form); h.unmount(); resolve(ok({ order: { ...order, revision: 4 }, replayed: false })); await tick(); assert.equal(changed, 0); assert.equal(form.currentTarget.saved, undefined);
});

test("late product searches cannot overwrite a new draft and latest search wins", async () => {
  const resolves = []; const h = harness(url => url.includes("productQuery=") ? new Promise(done => resolves.push(done)) : undefined); let tree = await draft(h);
  const search = button(tree, "搜索商品").props.onClick; search(); search();
  resolves[1](ok({ options: { ...options, products: [{ ...options.products[0], id: 200, name: "最新搜索" }] } })); await tick(); resolves[0](ok({ options: { ...options, products: [{ ...options.products[0], id: 201, name: "过期搜索" }] } })); await tick(); tree = h.draw();
  assert.match(words(labeled(tree, "第1行商品")), /最新搜索/); assert.doesNotMatch(words(labeled(tree, "第1行商品")), /过期搜索/);
  button(tree, "搜索商品").props.onClick(); find(tree, h.Modal).props.onClose(); tree = h.draw(); button(tree, "新建采购单").props.onClick(); tree = h.draw(); resolves[2](ok({ options: { ...options, products: [{ ...options.products[0], id: 202, name: "关闭后返回" }] } })); await tick(); assert.doesNotMatch(words(labeled(h.draw(), "第1行商品")), /关闭后返回/);
});

test("copy provenance opens its real source and table settings/pagination contracts remain intact", async () => {
  const h = harness(undefined, { order: { ...order, copiedFrom: { id: 88, orderNumber: "PO-ORIGINAL", revision: 2 } } }); const tree = await open(h); button(tree, "PO-ORIGINAL").props.onClick(); await tick(); assert.ok(h.calls.some(call => call.url.includes("&id=88")));
  assert.match(source, /tableId="purchasing\.list"/); assert.match(source, /data-dirty-action/); assert.match(source, /data-dialog-dismiss/);
});

const historyEntries = [{ revision: 3, action: "update_draft", reason: "修改商品数量", actor: "管理员", createdAt: "2026-01-02T10:00:00Z" }, { revision: 2, action: "baseline", reason: "首次记录当前采购单完整快照", actor: "管理员", createdAt: "2026-01-02T09:00:00Z" }];
const oldSnapshot = { ...order, revision: 2, amountIncludingTax: "19.99", notes: "旧版备注不可替换", lines: Array.from({ length: 100 }, (_, index) => ({ ...sourceLine, id: index + 1, lineNumber: index + 1, productName: `历史商品${index + 1}` })), history: [] };
function versionButton(h, tree, entry = historyEntries[1]) { const table = find(tree, h.ReadOnlyTable, props => props.label === "采购版本记录"); return button(table.props.renderRow(entry, 0), `查看 V${entry.revision}`); }

test("purchase history loads only the selected immutable version and retains historical values and all lines", async () => {
  const h = harness((url) => url.includes("&version=") ? ok({ order: { ...order, history: historyEntries }, options, versionSnapshot: oldSnapshot }) : undefined, { order: { ...order, history: historyEntries } }); let tree = await open(h);
  assert.equal(h.calls.filter(call => call.url.includes("&version=")).length, 0); assert.match(words(tree), /旧单首次记录只保留首次捕获时的内容/);
  versionButton(h, tree).props.onClick(); await tick(); tree = h.draw();
  assert.equal(h.calls.at(-1).url, "/api/purchasing?companyId=5&id=12&version=2"); assert.match(words(tree), /¥19.99/); assert.match(words(tree), /旧版备注不可替换/); assert.match(words(tree), /旧单首次完整记录/);
  assert.doesNotMatch(words(tree), /¥139,505,403,455.88/); assert.ok(!nodes(tree).some(node => node.type === "button" && words(node.props.children) === "编辑草稿"));
  const lines = find(tree, h.ReadOnlyTable, props => props.label === "历史商品明细"); assert.equal(lines.props.rows.length, 100); assert.match(lines.key, /12-2/); assert.equal(mutationCalls(h).length, 0);
  button(tree, "查看当前采购单").props.onClick(); await tick(); assert.equal(h.calls.at(-1).url, "/api/purchasing?companyId=5&id=12");
});

test("history mismatch cannot replace an old version with current data and retry preserves the requested version", async () => {
  const h = harness(url => url.includes("&version=") ? ok({ order, options, versionSnapshot: { ...oldSnapshot, revision: 3 } }) : undefined, { order: { ...order, history: historyEntries } }); let tree = await open(h); versionButton(h, tree).props.onClick(); await tick(); tree = h.draw();
  assert.match(words(tree), /不会用当前版替代旧版/); assert.ok(!nodes(tree).some(node => node.type === h.ReadOnlyTable && node.props.label === "历史商品明细"));
  button(tree, "重新加载指定版本").props.onClick(); await tick(); assert.equal(h.calls.at(-1).url, "/api/purchasing?companyId=5&id=12&version=2"); assert.equal(mutationCalls(h).length, 0);
});

test("closed or unmounted history requests cannot reopen a modal or replace a new draft", async () => {
  for (const unmount of [false, true]) {
    let resolve; const h = harness(url => url.includes("&version=") ? new Promise(done => { resolve = done; }) : undefined, { order: { ...order, history: historyEntries } }); let tree = await open(h); versionButton(h, tree).props.onClick(); tree = h.draw();
    if (unmount) h.unmount(); else { find(tree, h.Modal).props.onClose(); tree = h.draw(); button(tree, "新建采购单").props.onClick(); }
    resolve(ok({ order, options, versionSnapshot: oldSnapshot })); await tick(); tree = h.draw();
    assert.ok(!nodes(tree).some(node => node.type === h.ReadOnlyTable && node.props.label === "历史商品明细")); if (!unmount) assert.equal(find(tree, h.Modal).props.title, "新建采购单");
  }
});

test("history latest request wins and copied version links retain their exact original revision", async () => {
  const pending = []; const h = harness(url => url.includes("&version=") ? new Promise(resolve => pending.push({ url, resolve })) : undefined, { order: { ...order, history: historyEntries } }); const tree = await open(h);
  versionButton(h, tree, historyEntries[1]).props.onClick(); versionButton(h, tree, historyEntries[0]).props.onClick();
  pending[1].resolve(ok({ order, options, versionSnapshot: { ...oldSnapshot, revision: 3, notes: "较新选中版本", copiedFrom: { id: 88, revision: 7, orderNumber: "PO-ORIGINAL" } } })); await tick(); pending[0].resolve(ok({ order, options, versionSnapshot: oldSnapshot })); await tick();
  let next = h.draw(); assert.match(words(next), /较新选中版本/); assert.doesNotMatch(words(next), /旧版备注不可替换/);
  button(next, "PO-ORIGINAL · V7").props.onClick(); assert.equal(pending.at(-1).url, "/api/purchasing?companyId=5&id=88&version=7");
  pending.at(-1).resolve(ok({ order: { ...order, id: 88 }, options, versionSnapshot: { ...oldSnapshot, id: 88, revision: 7 } })); await tick(); next = h.draw(); button(next, "查看当前采购单").props.onClick(); await tick(); assert.equal(h.calls.at(-1).url, "/api/purchasing?companyId=5&id=88");
});

test("read-only version tables paginate actual rows 20/50/100 and jump without forms or dirty actions", () => {
  const h = harness(), props = { label: "历史商品明细", rows: oldSnapshot.lines, headers: ["商品"], renderRow: line => React.createElement("tr", { key: line.id }, React.createElement("td", null, line.productName)) };
  let tree = h.drawReadOnlyTable(props); const body = () => find(tree, "tbody"); assert.equal(nodes(body()).filter(node => node.type === "tr").length, 20); assert.match(words(body()), /历史商品20$/);
  labeled(tree, "历史商品明细跳转页码").props.onChange({ target: { value: "5" } }); tree = h.drawReadOnlyTable(props); let prevented = false; labeled(tree, "历史商品明细跳转页码").props.onKeyDown({ key: "Enter", preventDefault() { prevented = true; }, stopPropagation() {} }); tree = h.drawReadOnlyTable(props); assert.equal(prevented, true); assert.match(words(body()), /^历史商品81/); assert.match(words(body()), /历史商品100$/);
  for (const size of [50, 100, 20]) { labeled(tree, "历史商品明细每页条数").props.onChange({ target: { value: String(size) } }); tree = h.drawReadOnlyTable(props); assert.equal(nodes(body()).filter(node => node.type === "tr").length, size); assert.match(words(body()), /^历史商品1/); }
  assert.equal(nodes(tree).filter(node => node.type === "form").length, 0); assert.ok(nodes(tree).filter(node => node.type === "button").every(node => node.props.type === "button")); assert.ok(!nodes(tree).some(node => node.props?.["data-dirty-action"])); assert.ok(nodes(tree).some(node => "data-workspace-filter" in (node.props ?? {})));
});

const openPurchase = { ...order, status: "partial_received", quantity: "100.000001", receivedQuantity: "60.000000", closedQuantity: "0.000000", remainingQuantity: "40.000001", approvedBy: "审批人", lines: [{ ...sourceLine, quantity: "100.000001", receivedQuantity: "60.000000", closedQuantity: "0.000000", remainingQuantity: "40.000001" }], receipts: [{ id: 15, inventoryDocumentId: 815, documentNumber: "IN-REAL-815", businessDate: "2026-01-02", createdBy: "收货人", amountExcludingTax: "10.00", taxAmount: "1.30", amountIncludingTax: "11.30", lines: [] }] };
test("purchase receipt sends its own custom values with the selected receipt lines", async () => {
  const h = harness((_url, init) => init?.method === "POST" ? fail(400) : undefined, {order:openPurchase});
  let tree = await open(h);
  button(tree,"登记收货入库").props.onClick(); tree = h.draw();
  button(tree,"填入全部待收数量").props.onClick(); tree = h.draw();
  const submitted = event(); submitted.currentTarget.businessFields = { batchNote: "隔离检查" };
  find(tree,"form",p => p.onSubmit?.name === "submitReceive").props.onSubmit(submitted); await tick();
  const [first] = mutationCalls(h);
  assert.equal(first.body.action,"receive");
  assert.deepEqual(first.body.businessFields,submitted.currentTarget.businessFields);
  assert.equal(first.body.lines.length, 1);
});

const closedPurchase = { ...openPurchase, revision: 4, status: "closed", closedQuantity: "40.000001", remainingQuantity: "0.000000", closeReason: "供应商确认余量停止交付", closedBy: "管理员", closedAt: "2026-11-06T03:00:00Z", lines: openPurchase.lines.map(line => ({ ...line, closedQuantity: line.remainingQuantity, remainingQuantity: "0.000000" })), history: [{ revision: 4, action: "close_remaining", reason: "供应商确认余量停止交付", actor: "管理员", createdAt: "2026-11-06T03:00:00Z" }] };
const closingForm = tree => find(tree, "form", props => props.onSubmit?.name === "submitCloseRemaining");
async function closing(h) {
  let tree = await open(h); button(tree, "结束剩余采购").props.onClick(); tree = h.draw();
  labeled(tree, "结束剩余采购原因").props.onChange({ target: { value: "供应商确认余量停止交付" } });
  labeled(tree, "确认结束全部待收余量").props.onChange({ target: { checked: true } });
  return h.draw();
}

test("remaining closure is offered only for approved or partially received orders with positive remainder and all required permissions", async () => {
  for (const [status, remainder, allowed] of [["draft", "40", false], ["approved", "40", true], ["partial_received", "40", true], ["partial_received", "0", false], ["received", "0", false], ["cancelled", "40", false], ["closed", "0", false]]) {
    const original = status === "closed" ? closedPurchase : { ...openPurchase, status, remainingQuantity: remainder };
    const h = harness(undefined, { order: original }), tree = await open(h);
    assert.equal(nodes(tree).some(n => n.type === "button" && words(n.props.children) === "结束剩余采购"), allowed, status);
  }
  for (const absent of ["suppliers.read", "suppliers.write", "inventory.approve"]) {
    const h = harness(undefined, { order: openPurchase, permissions: permissions.filter(p => p !== absent) }), tree = await open(h);
    assert.ok(!nodes(tree).some(n => n.type === "button" && words(n.props.children) === "结束剩余采购"), absent);
  }
});

test("opening remaining-closure dialog only previews exact original/received/ending quantities and does not write", async () => {
  const h = harness(undefined, { order: openPurchase }); let tree = await open(h); button(tree, "结束剩余采购").props.onClick(); tree = h.draw();
  assert.equal(mutationCalls(h).length, 0);
  const table = find(tree, h.ReadOnlyTable, p => p.label === "结束剩余采购数量核对");
  assert.deepEqual(Array.from(table.props.headers), ["商品编码 / 名称", "单位", "原订购数量", "累计已收数量", "当前待收数量", "本次终止数量", "结束后待收数量"]);
  assert.deepEqual(nodes(table.props.renderRow(openPurchase.lines[0])).filter(n => n.type === "td").map(n => words(n)), ["P101 · 首百项之外商品", "件", "100.000001", "60.000000", "40.000001", "40.000001", "0.000000"]);
  assert.match(words(tree), /不改变原订购数量及金额.*不撤销已经登记/);
  assert.equal(labeled(tree, "确认结束全部待收余量").props.checked, false);
  closingForm(tree).props.onSubmit(event()); tree = h.draw();
  assert.equal(mutationCalls(h).length, 0); assert.equal(labeled(tree, "结束剩余采购原因").props["aria-invalid"], true); assert.equal(labeled(tree, "确认结束全部待收余量").props["aria-invalid"], true);
});

test("close action posts only source revision and explicit reason, locks same-frame duplicates and retains real receipt links", async () => {
  let resolve, refreshed = 0; const inventory = [];
  const h = harness((_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined, { order: openPurchase, onChanged: async () => { refreshed++; }, onOpenInventoryDocument: id => inventory.push(id) });
  let tree = await closing(h); const form = event(), submit = closingForm(tree).props.onSubmit;
  submit(form); submit(form); assert.equal(mutationCalls(h).length, 1);
  const payload = mutationCalls(h)[0].body; assert.equal(payload.action, "close_remaining"); assert.equal(payload.id, 12); assert.equal(payload.revision, 3); assert.equal(payload.reason, "供应商确认余量停止交付");
  assert.deepEqual(Object.keys(payload).sort(), ["action", "companyId", "id", "reason", "requestId", "revision"].sort());
  tree = h.draw(); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(find(tree, h.Modal).props.busy, true);
  resolve(ok({ order: closedPurchase, replayed: false })); await tick(); tree = h.draw();
  assert.equal(refreshed, 1); assert.equal(form.currentTarget.saved, 1); assert.match(words(tree), /剩余采购已结束，已收货、库存与往来记录未改变/);
  assert.ok(!nodes(tree).some(n => n.type === "button" && ["登记收货入库", "结束剩余采购", "取消采购单"].includes(words(n.props.children))));
  const notice = find(tree, h.exports.testing.CloseSummary); assert.match(words(h.exports.testing.CloseSummary(notice.props)), /不代表全部收齐.*供应商确认余量停止交付.*管理员/);
  button(tree, "IN-REAL-815").props.onClick(); assert.deepEqual(inventory, [815]); submit(form); await tick(); assert.equal(mutationCalls(h).length, 1);
});

for (const accepted of [false, true]) test(`receipt drilldown preserves dialog unless navigation accepts it (${accepted})`, async () => {
  const calls = [];
  const h = harness(undefined, { order: openPurchase, onOpenReceipt: id => { calls.push(id); return accepted; } });
  let tree = await open(h);
  button(tree, "查看收货详情").props.onClick(); tree = h.draw();
  assert.deepEqual(calls, [15]); assert.equal(h.navigationCount, accepted ? 1 : 0);
  assert.equal(nodes(tree).some(node => node.type === h.Modal), !accepted);
  assert.equal(mutationCalls(h).length, 0);
});

test("receipt and inventory source controls disappear without inventory read; accepted inventory link suppresses old focus", async () => {
  const blocked = harness(undefined, { order: openPurchase, permissions: ["suppliers.read"], onOpenReceipt() {}, onOpenInventoryDocument() {} });
  const blockedTree = await open(blocked);
  assert.ok(!nodes(blockedTree).some(node => node.type === "button" && ["查看收货详情", "IN-REAL-815"].includes(words(node.props.children))));
  const rejected = harness(undefined, { order: openPurchase, onOpenInventoryDocument: () => false });
  let tree = await open(rejected); button(tree, "IN-REAL-815").props.onClick(); tree = rejected.draw();
  assert.equal(rejected.navigationCount, 0); assert.ok(nodes(tree).some(node => node.type === rejected.Modal));
  const accepted = harness(undefined, { order: openPurchase, onOpenInventoryDocument: () => true });
  tree = await open(accepted); button(tree, "IN-REAL-815").props.onClick();
  assert.equal(accepted.navigationCount, 1); assert.ok(!nodes(accepted.draw()).some(node => node.type === accepted.Modal));
});

test("closure validation and revision conflict preserve reason and confirmation, and retry uses the same key", async () => {
  const h = harness((_url, init) => init?.method === "POST" ? fail(409, { reason: "此单已有新的收货版本，请重新核对" }) : undefined, { order: openPurchase }); let tree = await closing(h);
  for (let index = 0; index < 2; index++) { closingForm(tree).props.onSubmit(event()); await tick(); tree = h.draw(); }
  assert.equal(find(tree, "fieldset").props.disabled, false); assert.equal(labeled(tree, "结束剩余采购原因").props.value, "供应商确认余量停止交付"); assert.equal(labeled(tree, "确认结束全部待收余量").props.checked, true);
  assert.match(words(tree), /此单已有新的收货版本/); assert.equal(mutationCalls(h)[0].body.requestId, mutationCalls(h)[1].body.requestId);
  assert.equal(button(tree, "重新加载单据").props["data-dialog-dismiss"], true);
});

for (const first of ["network", "invalid-json", "empty-success", "bad-close-amount", "missing-close-metadata", "wrong-status"]) test(`closure ${first} keeps original key/payload frozen through later 4xx until confirmed`, async () => {
  let attempts = 0;
  const h = harness((_url, init) => {
    if (init?.method !== "POST") return; attempts++;
    if (attempts === 2) return fail(409);
    if (attempts > 2) return ok({ order: closedPurchase, replayed: true });
    if (first === "network") throw new Error("lost");
    if (first === "invalid-json") return { ok: true, json: async () => { throw new Error("truncated"); } };
    if (first === "empty-success") return ok({});
    if (first === "bad-close-amount") return ok({ order: { ...closedPurchase, closedQuantity: "39" }, replayed: false });
    if (first === "missing-close-metadata") return ok({ order: { ...closedPurchase, closedBy: null }, replayed: false });
    return ok({ order: { ...openPurchase, revision: 4, status: "received" }, replayed: false });
  }, { order: openPurchase }); let tree = await closing(h);
  for (let i = 0; i < 2; i++) { closingForm(tree).props.onSubmit(event()); await tick(); tree = h.draw(); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(button(tree, "重试确认上次结果").props.disabled, false); find(tree, h.Modal).props.onClose(); assert.ok(find(h.draw(), h.Modal)); }
  labeled(tree, "结束剩余采购原因").props.onChange({ target: { value: "异常触发也不能换请求" } }); tree = h.draw(); closingForm(tree).props.onSubmit(event()); await tick();
  assert.deepEqual(mutationCalls(h)[0].body, mutationCalls(h)[1].body); assert.deepEqual(mutationCalls(h)[0].body, mutationCalls(h)[2].body); assert.match(words(h.draw()), /已确认此前提交成功，未重复执行/);
});

test("successful closure with refresh failure is not presented as failed and late unmounted closure cannot update another company", async () => {
  const h = harness((_url, init) => init?.method === "POST" ? ok({ order: closedPurchase, replayed: false }) : undefined, { order: openPurchase, onChanged: async () => { throw new Error("refresh unavailable"); } }); let tree = await closing(h); closingForm(tree).props.onSubmit(event()); await tick(); tree = h.draw(); assert.match(words(tree), /剩余采购已结束.*关联视图刷新失败.*无需重复提交/); assert.equal(mutationCalls(h).length, 1);
  let resolve, changed = 0; const other = harness((_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined, { order: openPurchase, onChanged: () => { changed++; } }); tree = await closing(other); const form = event(); closingForm(tree).props.onSubmit(form); other.unmount(); resolve(ok({ order: closedPurchase, replayed: false })); await tick(); assert.equal(changed, 0); assert.equal(form.currentTarget.saved, undefined);
});

test("closed state filters and export agree; pending counts stay exact and closed orders are not overdue", async () => {
  const h = harness(undefined, { order: closedPurchase }); let tree = await mount(h);
  assert.match(words(labeled(tree, "采购状态")), /剩余采购已结束/); labeled(tree, "采购状态").props.onChange({ target: { value: "closed" } }); tree = h.draw(); h.flushEffects(); h.runTimers(); await tick(); tree = h.draw();
  assert.equal(new URL(h.calls.at(-1).url, "http://local").searchParams.get("status"), "closed");
  const exporter = nodes(tree).find(n => n.props?.module === "purchasing"); assert.equal(exporter.props.filters.status, "closed");
  const table = find(tree, h.tableType), column = key => table.props.columns.find(c => c.key === key);
  assert.equal(column("closedQuantity").render(closedPurchase), "40.000001"); assert.equal(column("remainingQuantity").render(closedPurchase), "0.000000");
  assert.match(words(column("expectedDate").render(openPurchase)), /到货逾期/); assert.doesNotMatch(words(column("expectedDate").render(closedPurchase)), /到货逾期/);
  assert.equal(h.exports.testing.remainingQuantity({ ...openPurchase, remainingQuantity: undefined, closedQuantity: undefined }), "40.000001");
  assert.equal(h.exports.testing.remainingQuantity({ ...order, remainingQuantity: undefined }), sourceLine.quantity);
});

test("closure histories preserve old counts and closed snapshots while copying preserves original requested quantities only", async () => {
  const old = { ...openPurchase, revision: 3, closedQuantity: undefined, remainingQuantity: undefined, lines: openPurchase.lines.map(line => ({ ...line, closedQuantity: undefined })), history: [] };
  const h = harness(url => url.includes("&version=") ? ok({ order: closedPurchase, options, versionSnapshot: old }) : undefined, { order: closedPurchase }); let tree = await open(h);
  const versionTable = find(tree, h.ReadOnlyTable, p => p.label === "采购版本记录"); assert.match(words(versionTable.props.renderRow(closedPurchase.history[0], 0)), /结束剩余采购/);
  button(tree, "复制为新草稿").props.onClick(); tree = h.draw(); assert.equal(labeled(tree, "第1行数量").props.value, "100.000001"); assert.equal(mutationCalls(h).length, 0);
  find(tree, h.Modal).props.onClose(); await open(h); tree = h.draw();
  const table = find(tree, h.ReadOnlyTable, p => p.label === "采购版本记录"); button(table.props.renderRow({ ...closedPurchase.history[0], revision: 3 }), "查看 V3").props.onClick(); await tick(); tree = h.draw();
  const details = find(tree, h.ReadOnlyTable, p => p.label === "历史商品明细"); const cells = nodes(details.props.renderRow(old.lines[0])).filter(n => n.type === "td").map(n => words(n));
  assert.ok(cells.includes("60.000000")); assert.ok(cells.includes("0.000000")); assert.ok(cells.includes("40.000001")); assert.match(words(tree), /部分收货/);
});
