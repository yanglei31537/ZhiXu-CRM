import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/SalesFulfillmentPage.tsx", import.meta.url), "utf8");
const guardSource = await readFile(new URL("../app/components/useDialogDismissGuard.ts", import.meta.url), "utf8");
const recoverySource = await readFile(new URL("../app/components/usePendingOperationRecovery.ts", import.meta.url), "utf8");
const compile = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const dates = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: dates, Date, Intl });
const pendingStorage = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/pending-operation.ts", import.meta.url), "utf8")), { exports: pendingStorage, Date, Error });
function memoryStorage() { const rows = new Map(); return { rows, get length() { return rows.size; }, key: i => [...rows.keys()][i] ?? null, getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key) }; }
const options = { products: [{ id: 101, code: "SKU-101", name: "测试商品", unit: "件" }], warehouses: [{ id: 7, code: "W7", name: "发货仓", batchManaged: true }] };
const line = { id: 20, productId: 101, productCode: "OLD-101", productName: "原成交商品", unit: "件", linkedProductCode: "SKU-101", linkedProductName: "测试商品", linkedProductUnit: "件", quantity: "10.000000", shippedQuantity: "0.000000", remainingQuantity: "10.000000" };
const order = { id: 10, orderNumber: "SO-10", customerName: "合成客户", orderDate: "2026-01-01", status: "stored", revision: 1, migrationMode: "live", quantity: "10.000000", shippedQuantity: "0.000000", remainingQuantity: "10.000000", fulfillmentStatus: "unshipped", unmatchedLineCount: 0, itemCount: 1, lines: [line], shipments: [] };
const unbound = { ...order, unmatchedLineCount: 1, lines: [{ ...line, productId: null, linkedProductCode: "", linkedProductName: "", linkedProductUnit: "" }] };
const stock = [{ warehouseId: 7, warehouseName: "发货仓", productId: 101, batchNumber: "B1", quantityOnHand: "25", quantityReserved: "5", availableQuantity: "20" }];
const permissions = ["orders.read", "inventory.read", "orders.write", "records.correct", "inventory.write", "inventory.approve"];
const ok = value => ({ ok: true, status: 200, json: async () => value });
const fail = status => ({ ok: false, status, json: async () => ({ error: "请核对字段或权限", code: "known_rejection" }) });
const tick = () => new Promise(resolve => setImmediate(resolve));
const event = () => ({ preventDefault() {}, currentTarget: {} });
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.type?.name === "FieldError" ? node.props.message || "" : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate = () => true) => { const result = nodes(tree).find(node => node.type === type && predicate(node.props)); assert.ok(result, `missing ${typeof type === "string" ? type : type.name}`); return result; };
const button = (tree, label) => find(tree, "button", props => words(props.children) === label);
const modal = tree => nodes(tree).find(node => node.type?.name === "Modal");
const field = (tree, title) => { const label = find(tree, "label", props => nodes(props.children).some(node => node.type === "span" && words(node.props.children) === title)); return nodes(label).find(node => ["input", "select", "textarea"].includes(node.type)); };
const change = (node, value) => node.props.onChange({ target: { value } });
const form = tree => find(tree, "form", props => props.noValidate);
const posts = h => h.calls.filter(call => call.body && call.url === "/api/sales-fulfillment");

function resultFor(body) {
  if (body.action === "bind_product") return { order: { ...order, revision: 2 }, replayed: false };
  const quantity = body.lines[0].quantity, remaining = String(10 - Number(quantity));
  const shipment = { id: 31, documentNumber: "SO-OUT-31", inventoryDocumentId: 51, warehouseId: body.warehouseId, businessDate: body.businessDate };
  return { order: { ...order, revision: 2, shippedQuantity: quantity, remainingQuantity: remaining, fulfillmentStatus: remaining === "0" ? "shipped" : "partial_shipped",
    lines: [{ ...line, shippedQuantity: quantity, remainingQuantity: remaining }], shipments: [{ ...shipment, warehouseName: "发货仓", notes: body.notes, createdBy: "合成员工", createdAt: "2026-01-02", lines: body.lines.map(row => ({ ...row, productCode: line.productCode, productName: line.productName })) }] }, shipment, replayed: false };
}

function harness(props = {}, override, component = "SalesFulfillmentWorkspace") {
  const slots = [], pending = [], timers = new Map(), calls = [], navigationEvents = [], confirmReplies = [], confirmations = []; let cursor = 0, timerId = 0, unmounted = false, lateSets = 0;
  const storage = props.recoveryStorage || memoryStorage(), windowSurface = props.recoveryWindow || new EventTarget();
  if (!Object.getOwnPropertyDescriptor(windowSurface, "localStorage")) Object.defineProperty(windowSurface, "localStorage", { get: () => storage });
  Object.assign(windowSurface, { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); }, requestAnimationFrame(fn) { timers.set(++timerId, fn); return timerId; }, cancelAnimationFrame(id) { timers.delete(id); } });
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { if (unmounted) lateSets++; slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !same(previous.deps, deps)) pending.push(() => { previous?.cleanup?.(); slots[index] = { deps, effect: true, cleanup: effect() }; }); },
    useCallback(callback, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, callback }; return slots[index].callback; },
  };
  const guard = {}; vm.runInNewContext(compile(guardSource), { exports: guard, require: () => react, window: { confirm(message) { confirmations.push(message); return confirmReplies.shift() ?? false; } } });
  const original = props.initialOrder || order;
  const fetcher = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null; calls.push({ url, init, body });
    if (override) { const value = override(url, init, calls); if (value !== undefined) return await value; }
    if (url === "/api/operation-recovery") return ok({ companyId: 5, module: "sales_fulfillment", requestId: body.requestId, state: "unresolved", canReadTarget: false });
    if (body) return ok(resultFor(body));
    const params = new URL(url, "http://localhost").searchParams;
    if (params.has("id")) { const last = posts({ calls }).at(-1); return ok({ order: last ? resultFor(last.body).order : { ...original, id: Number(params.get("id")), orderNumber: `SO-${params.get("id")}` }, options, stock }); }
    return ok({ orders: [original], total: 1, page: 1, pageSize: 20, options });
  };
  const recoveryModule = {};
  vm.runInNewContext(compile(recoverySource), { exports: recoveryModule, Date, Error, CustomEvent, queueMicrotask, AbortController, AbortSignal, window: windowSurface, fetch: fetcher,
    require: name => name === "react" ? react : name === "../../lib/pending-operation" ? pendingStorage : assert.fail(name) });
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons,
    "./InlineFieldSettings": { FieldSetupButton: Symbol("field-setup") },
    "./BusinessFields": {
      BusinessFields: Symbol("business-fields"), BusinessValues: Symbol("business-values"),
      businessFieldPayload: form => form?.businessFields ? { businessFields: form.businessFields } : {},
    },
    "../../lib/business-date": dates,
    "./SalesFulfillmentPage.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) }, "./ConfigurableDataTable": { default: Symbol("table") }, "./OperationsExportButton": { default: Symbol("export") },
    "./ModalLayer": { default: Symbol("portal"), notifyWorkspaceNavigation() { navigationEvents.push("navigate"); } }, "./useDialogDismissGuard": guard, "./BusinessFormModal": { default: Symbol("businessFormModal") },
    "./GuardedModalLayer": { notifyWorkspaceFormSaved(element) { element.saved = (element.saved ?? 0) + 1; } },
    "./usePendingOperationRecovery": recoveryModule, "./PendingOperationRecoveryNotice": { default: Symbol("recoveryNotice") },
  };
  const exports = {}, currentProps = { companyId: 5, currentUserId: 9, permissions, ...props };
  vm.runInNewContext(compile(source) + "\nexports.test={SalesFulfillmentPage,SalesFulfillmentWorkspace,Modal,checkedMutation,checkedDetail,RecoveryProbe:props=>require('./usePendingOperationRecovery').usePendingOperationRecovery({userId:props.currentUserId,companyId:props.companyId,module:'sales_fulfillment'},{onRecovered:props.onChanged})};", {
    exports, Date, Intl, Error, AbortController, AbortSignal, URLSearchParams, crypto: webcrypto,
    fetch: fetcher,
    window: windowSurface,
    require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; },
  });
  return { calls, storage, window: windowSurface, navigationEvents, confirmReplies, confirmations, exports: exports.test, modalType: dependencies["./BusinessFormModal"].default, tableType: dependencies["./ConfigurableDataTable"].default, noticeType: dependencies["./PendingOperationRecoveryNotice"].default,
    draw(extra = {}) { Object.assign(currentProps, extra); cursor = 0; return exports.test[component](currentProps); },
    flushEffects() { pending.splice(0).forEach(effect => effect()); }, runTimers() { const jobs = [...timers.values()]; timers.clear(); jobs.forEach(job => job()); },
    unmount() { unmounted = true; slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); }, get lateSets() { return lateSets; },
  };
}
async function mount(h) { h.draw(); h.flushEffects(); h.runTimers(); await tick(); const tree = h.draw(); h.flushEffects(); return tree; }
async function prepare(h, action) {
  let tree = await mount(h); find(tree, h.tableType).props.columns[0].render(action === "bind_product" ? unbound : order).props.onClick(); await tick(); tree = h.draw(); h.flushEffects();
  if (action === "bind_product") {
    button(tree, " 匹配商品").props.onClick(); tree = h.draw(); h.flushEffects(); change(field(tree, "库存商品 *"), "101"); change(field(tree, "匹配原因 *"), "核对编码单位一致");
  } else {
    button(tree, "审核并发货出库").props.onClick(); tree = h.draw(); h.flushEffects(); change(field(tree, "出库仓库 *"), "7"); change(field(tree, "实际发货日期 *"), "2026-01-02"); tree = h.draw();
    change(find(tree, "input", props => props["aria-label"] === "20行本次实发数量"), "3.000000"); tree = h.draw(); find(tree, "input", props => props.type === "checkbox").props.onChange({ target: { checked: true } });
  }
  tree = h.draw(); h.flushEffects(); return tree;
}

for (const action of ["ship", "bind_product"]) {
  test(`${action}: actual form synchronously deduplicates, validates receipt, cleans form, and awaits parent refresh`, async () => {
    let resolve, parentResolve, changed = 0; const h = harness({ initialOrder: action === "bind_product" ? unbound : order, onChanged() { changed++; return new Promise(done => { parentResolve = done; }); } }, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
    let tree = await prepare(h, action); const submit = form(tree).props.onSubmit, e = event(); submit(e); submit(event()); assert.equal(posts(h).length, 1); assert.equal(posts(h)[0].body.action, action);
    tree = h.draw(); assert.equal(modal(tree).props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(e.currentTarget.saved, undefined);
    resolve(ok(resultFor(posts(h)[0].body))); await tick(); tree = h.draw(); assert.equal(changed, 1); assert.equal(e.currentTarget.saved, 1); assert.equal(modal(tree).props.busy, true);
    submit(event()); assert.equal(posts(h).length, 1); parentResolve(); await tick(); assert.equal(modal(h.draw()).props.busy, false); assert.match(words(h.draw()), action === "ship" ? /发货已出库/ : /匹配已保存/);
  });

  for (const failure of ["network", "timeout", "http500", "http408", "invalid-json", "empty", "missing-replayed"]) test(`${action}: ${failure}, then 403/409, keeps frozen content and original key`, async () => {
    let attempt = 0; const h = harness({ initialOrder: action === "bind_product" ? unbound : order }, (_url, init) => {
      if (init?.method !== "POST") return;
      const body = JSON.parse(init.body);
      if (++attempt === 1) {
        if (failure === "network" || failure === "timeout") { const error = new Error("response lost"); error.name = failure === "timeout" ? "TimeoutError" : "Error"; throw error; }
        if (failure === "http500" || failure === "http408") return fail(Number(failure.slice(4)));
        if (failure === "invalid-json") return { ok: true, status: 200, json: async () => { throw new Error("invalid json"); } };
        if (failure === "empty") return ok({}); const result = resultFor(body); delete result.replayed; return ok(result);
      }
      return attempt <= 3 ? fail(attempt === 2 ? 403 : 409) : ok({ ...resultFor(body), replayed: true });
    });
    let tree = await prepare(h, action); const staleField = action === "ship" ? find(tree, "input", props => props["aria-label"] === "20行本次实发数量") : field(tree, "匹配原因 *");
    form(tree).props.onSubmit(event()); await tick(); tree = h.draw(); assert.match(words(tree), /原内容和请求编号已锁定/); assert.equal(modal(tree).props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true);
    assert.equal(button(tree, "返回详情").props.disabled, true); assert.equal(button(tree, "重试确认上次结果").props.disabled, false); assert.ok(!nodes(tree).some(node => node.type === "button" && words(node.props.children) === "重新加载单据"));
    modal(tree).props.onClose(); assert.ok(modal(h.draw())); change(staleField, action === "ship" ? "7" : "迟到输入不得替换请求");
    for (let retry = 0; retry < 3; retry++) { tree = h.draw(); const submit = form(tree).props.onSubmit; submit(event()); submit(event()); await tick(); if (retry < 2) assert.equal(modal(h.draw()).props.busy, true); }
    assert.equal(posts(h).length, 4); posts(h).forEach(call => assert.deepEqual(call.body, posts(h)[0].body)); assert.match(words(h.draw()), /已确认此前提交成功/);
  });

  test(`${action}: initial explicit 400 allows correction, unchanged retry reuses key, changed content creates a new key`, async () => {
    let attempt = 0; const h = harness({ initialOrder: action === "bind_product" ? unbound : order }, (_url, init) => init?.method === "POST" && ++attempt <= 2 ? fail(400) : undefined);
    let tree = await prepare(h, action); form(tree).props.onSubmit(event()); await tick(); tree = h.draw(); assert.equal(find(tree, "fieldset").props.disabled, false); assert.match(words(tree), /请核对字段或权限/);
    form(tree).props.onSubmit(event()); await tick(); assert.deepEqual(posts(h)[0].body, posts(h)[1].body); tree = h.draw();
    if (action === "ship") { change(find(tree, "input", props => props["aria-label"] === "20行本次实发数量"), "4"); tree = h.draw(); find(tree, "input", props => props.type === "checkbox").props.onChange({ target: { checked: true } }); }
    else change(field(tree, "匹配原因 *"), "修正后核对商品一致");
    form(h.draw()).props.onSubmit(event()); await tick(); assert.notEqual(posts(h)[0].body.requestId, posts(h)[2].body.requestId);
  });

  test(`${action}: confirmed save followed by failed detail and async parent refresh is not reported as a failed transaction`, async () => {
    const h = harness({ initialOrder: action === "bind_product" ? unbound : order, onChanged: async () => { throw new Error("dashboard failed"); } }, (url, init, calls) => !init?.method && url.includes("&id=") && calls.some(call => call.body) ? fail(503) : undefined);
    const tree = await prepare(h, action), submit = form(tree).props.onSubmit, e = event(); submit(e); await tick(); assert.equal(e.currentTarget.saved, 1); assert.match(words(h.draw()), /已保存|已出库/); assert.match(words(h.draw()), /不要重复提交/); assert.equal(modal(h.draw()).props.busy, false);
    submit(event()); await tick(); assert.equal(posts(h).length, 1); assert.ok(!nodes(h.draw()).some(node => node.type === "button" && words(node.props.children) === "重试确认上次结果"));
  });

  test(`${action}: late mutation after unmount never cleans form, refreshes parent or writes state`, async () => {
    let resolve, changed = 0; const h = harness({ initialOrder: action === "bind_product" ? unbound : order, onChanged() { changed++; } }, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
    const tree = await prepare(h, action), e = event(); form(tree).props.onSubmit(e); h.unmount(); resolve(ok(resultFor(posts(h)[0].body))); await tick(); assert.equal(changed, 0); assert.equal(e.currentTarget.saved, undefined); assert.equal(h.lateSets, 0);
  });
}

const malformed = {
  "wrong-order": result => { result.order.id = 99; }, "wrong-revision": result => { result.order.revision = 1; }, "missing-lines": result => { delete result.order.lines; },
  "missing-document": result => { delete result.shipment.inventoryDocumentId; }, "wrong-warehouse": result => { result.shipment.warehouseId = 8; },
  "wrong-date": result => { result.shipment.businessDate = "2026-01-03"; }, "unknown-shipment": result => { result.shipment.id = 80; },
  "missing-posted-line": result => { result.order.shipments[0].lines = []; }, "wrong-quantity": result => { result.order.shipments[0].lines[0].quantity = "4"; },
  "wrong-batch": result => { result.order.shipments[0].lines[0].batchNumber = "B2"; }, "wrong-progress": result => { result.order.fulfillmentStatus = "unshipped"; },
};
for (const [label, corrupt] of Object.entries(malformed)) test(`ship malformed ${label}: HTTP 200 never confirms success`, async () => {
  const h = harness({}, (_url, init) => { if (init?.method !== "POST") return; const result = structuredClone(resultFor(JSON.parse(init.body))); corrupt(result); return ok(result); });
  const tree = await prepare(h, "ship"), e = event(); form(tree).props.onSubmit(e); await tick(); assert.equal(e.currentTarget.saved, undefined); assert.equal(modal(h.draw()).props.busy, true); assert.match(words(h.draw()), /暂时无法确认/);
});
test("binding mismatched product response never confirms success", async () => {
  const h = harness({ initialOrder: unbound }, (_url, init) => init?.method === "POST" ? ok({ order: { ...unbound, revision: 2 }, replayed: false }) : undefined);
  const tree = await prepare(h, "bind_product"); form(tree).props.onSubmit(event()); await tick(); assert.equal(modal(h.draw()).props.busy, true); assert.match(words(h.draw()), /暂时无法确认/);
});

test("permission and company scope remount; readonly actors see details but cannot invoke writes", async () => {
  const wrapper = harness({}, undefined, "SalesFulfillmentPage"), initial = wrapper.draw();
  assert.notEqual(initial.key, wrapper.draw({ companyId: 6 }).key); assert.notEqual(initial.key, wrapper.draw({ companyId: 5, permissions: ["orders.read", "inventory.read"] }).key);
  assert.equal(initial.key, wrapper.draw({ permissions: [...permissions].reverse() }).key);
  const denied = harness({ permissions: ["orders.read"] }); await mount(denied); assert.equal(denied.calls.length, 0); assert.match(words(denied.draw()), /无销售订单和库存读取权限/);
  const readOnly = harness({ permissions: ["orders.read", "inventory.read"], initialOrder: unbound }); let tree = await mount(readOnly); find(tree, readOnly.tableType).props.columns[0].render(unbound).props.onClick(); await tick(); tree = readOnly.draw();
  assert.ok(!nodes(tree).some(node => node.type === "button" && /审核并发货出库|匹配商品/.test(words(node.props.children)))); assert.equal(posts(readOnly).length, 0);
});

test("closing detail or opening a newer source ignores late old detail responses", async () => {
  let late; const h = harness({}, url => url.includes("&id=11") ? new Promise(done => { late = done; }) : undefined); let tree = await mount(h);
  find(tree, h.tableType).props.columns[0].render({ ...order, id: 11 }).props.onClick(); await tick(); modal(h.draw()).props.onClose(); late(ok({ order: { ...order, id: 11 }, options, stock })); await tick(); assert.equal(modal(h.draw()), undefined);
  h.draw({ detailTarget: { id: 11, requestKey: "first" } }); h.flushEffects(); h.runTimers(); await tick(); h.draw({ detailTarget: { id: 10, requestKey: "second" } }); h.flushEffects(); h.runTimers(); await tick(); late(ok({ order: { ...order, id: 11 }, options, stock })); await tick(); assert.match(modal(h.draw()).props.title, /SO-10/);
});

test("incoming source target waits behind the current draft and only opens after explicit return", async () => {
  const h = harness(); await prepare(h, "ship"); h.draw({ detailTarget: { id: 11, requestKey: "wait" } }); h.flushEffects(); h.runTimers(); await tick(); let tree = h.draw();
  assert.equal(modal(tree).props.title, "审核销售发货并出库"); assert.match(words(tree), /当前表单保留/); assert.ok(!h.calls.some(call => call.url.includes("&id=11")));
  button(tree, "返回详情").props.onClick(); h.draw(); h.flushEffects(); h.runTimers(); await tick(); tree = h.draw(); assert.match(modal(tree).props.title, /SO-11/); assert.equal(posts(h).length, 0);
});

test("late product search after returning to detail cannot overwrite errors, pool or set state after unmount", async () => {
  let late; const h = harness({ initialOrder: unbound }, url => url.includes("productQuery=") ? new Promise(done => { late = done; }) : undefined); let tree = await prepare(h, "bind_product");
  button(tree, "搜索商品").props.onClick(); button(tree, "返回详情").props.onClick(); h.draw(); late(fail(500)); await tick(); assert.ok(!words(h.draw()).includes("请核对字段或权限"));
  button(h.draw(), " 匹配商品").props.onClick(); tree = h.draw(); button(tree, "搜索商品").props.onClick(); h.unmount(); late(fail(500)); await tick(); assert.equal(h.lateSets, 0);
});

test("actual shipment source link opens the genuine document and only closes after navigation is accepted", async () => {
  const sent = resultFor({ action: "ship", warehouseId: 7, businessDate: "2026-01-02", notes: "", lines: [{ orderItemId: 20, quantity: "3", batchNumber: "B1" }] }); let opened;
  let accepted = false;
  const h = harness({ onOpenInventoryDocument(id) { assert.ok(modal(h.draw())); opened = id; return accepted; } }, url => url.includes("&id=") ? ok({ order: sent.order, options, stock }) : undefined);
  let tree = await mount(h); find(tree, h.tableType).props.columns[0].render(order).props.onClick(); await tick(); tree = h.draw(); h.flushEffects(); button(tree, "SO-OUT-31").props.onClick(); assert.equal(opened, 51); assert.ok(modal(h.draw())); assert.equal(h.navigationEvents.length, 0);
  accepted = true; button(h.draw(), "SO-OUT-31").props.onClick(); assert.equal(modal(h.draw()), undefined); assert.equal(h.navigationEvents.at(-1), "navigate");
});

test("Sales delegates modal busy and dismissal to the dynamically tested in-app confirmation component", () => {
  let closed = 0; const h = harness({ title: "销售发货", busy: false, onClose() { closed++; }, children: null }, undefined, "Modal"); let tree = h.draw();
  assert.equal(tree.type, h.modalType); assert.equal(tree.props.busy, false); assert.equal(tree.props.title, "销售发货");
  tree = h.draw({ busy: true }); assert.equal(tree.props.busy, true); assert.equal(closed, 0); assert.equal(h.confirmations.length, 0);
  tree.props.onClose(); assert.equal(closed, 1);
});

function reservationFixture(lineValues, stockValues) {
  const lines = lineValues.map(value => ({ ...line, reservedQuantity: "0", ...value }));
  const sum = key => lines.reduce((total, row) => total + BigInt(row[key].split(".")[0]) * 1000000n + BigInt((row[key].split(".")[1] || "").padEnd(6, "0")), 0n);
  const total = value => `${value / 1000000n}.${String(value % 1000000n).padStart(6, "0")}`;
  return { reservationReady: true, order: { ...order, reservationReady: true, quantity: total(sum("quantity")), shippedQuantity: total(sum("shippedQuantity")), remainingQuantity: total(sum("remainingQuantity")), itemCount: lines.length, lines }, options,
    stock: stockValues.map(value => ({ ...stock[0], lineReservations: [], ...value })) };
}
function reservationHarness(fixture, props = {}) {
  return harness({ initialOrder: fixture.order, ...props }, (url, init) => init?.method === "POST" && url === "/api/sales-fulfillment" ? fail(400) : !init?.method && url.includes("&id=") ? ok(fixture) : undefined);
}
async function openReservedDetail(h, fixture) {
  let tree = await mount(h); find(tree, h.tableType).props.columns[0].render(fixture.order).props.onClick(); await tick(); tree = h.draw(); h.flushEffects(); return tree;
}
async function openReservedShip(h, fixture) {
  let tree = await openReservedDetail(h, fixture); button(tree, "审核并发货出库").props.onClick(); tree = h.draw(); h.flushEffects();
  change(field(tree, "出库仓库 *"), "7"); change(field(tree, "实际发货日期 *"), "2026-01-02"); tree = h.draw(); h.flushEffects(); return tree;
}
function quantityInput(tree, id) { return find(tree, "input", props => props["aria-label"] === `${id}行本次实发数量`); }
function confirmShipment(h) { const tree = h.draw(); find(tree, "input", props => props.type === "checkbox").props.onChange({ target: { checked: true } }); return h.draw(); }

test("reserved stock remains shippable when free stock is zero, but another order line cannot borrow it", async () => {
  const fixture = reservationFixture([{ id: 20, reservedQuantity: "0" }, { id: 21, reservedQuantity: "3" }], [{ quantityOnHand: "3", quantityReserved: "3", availableQuantity: "0", lineReservations: [{ orderItemId: 21, remainingQuantity: "3" }] }]);
  const h = reservationHarness(fixture); let tree = await openReservedShip(h, fixture);
  assert.equal(quantityInput(tree, 20).props.disabled, true); assert.equal(quantityInput(tree, 21).props.disabled, false);
  button(tree, "按所选批次可用库存填入数量").props.onClick(); tree = h.draw(); assert.equal(quantityInput(tree, 20).props.value, ""); assert.equal(quantityInput(tree, 21).props.value, "3");
  assert.match(words(tree), /本行本批预占：3/); assert.match(words(tree), /自由库存：0/); assert.match(words(tree), /本批可发上限：3/);
  form(confirmShipment(h)).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 1); assert.deepEqual(posts(h)[0].body.lines, [{ orderItemId: 21, quantity: "3", batchNumber: "B1" }]);
});

test("bulk fill allocates own reserves independently and shares only six-decimal free stock across same-SKU lines", async () => {
  const fixture = reservationFixture([{ id: 20, reservedQuantity: "0.200002" }, { id: 21, reservedQuantity: "0.400004" }, { id: 22 }], [{ quantityOnHand: "0.900009", quantityReserved: "0.600006", availableQuantity: "0.300003", lineReservations: [{ orderItemId: 20, remainingQuantity: "0.200002" }, { orderItemId: 21, remainingQuantity: "0.400004" }] }]);
  const h = reservationHarness(fixture); let tree = await openReservedShip(h, fixture); button(tree, "按所选批次可用库存填入数量").props.onClick(); tree = h.draw();
  assert.equal(quantityInput(tree, 20).props.value, "0.500005"); assert.equal(quantityInput(tree, 21).props.value, "0.400004"); assert.equal(quantityInput(tree, 22).props.value, "");
  form(confirmShipment(h)).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 1); assert.deepEqual(posts(h)[0].body.lines.map(row => row.quantity), ["0.500005", "0.400004"]);
});

for (const excess of [false, true]) test(`manual shared-free allocation ${excess ? "rejects one millionth excess" : "accepts exact six-decimal boundary"}`, async () => {
  const fixture = reservationFixture([{ id: 20, reservedQuantity: "0.200002" }, { id: 21, reservedQuantity: "0.400004" }], [{ quantityOnHand: "0.900009", quantityReserved: "0.600006", availableQuantity: "0.300003", lineReservations: [{ orderItemId: 20, remainingQuantity: "0.200002" }, { orderItemId: 21, remainingQuantity: "0.400004" }] }]);
  const h = reservationHarness(fixture); let tree = await openReservedShip(h, fixture); change(quantityInput(tree, 20), "0.400004"); tree = h.draw(); change(quantityInput(tree, 21), excess ? "0.500006" : "0.500005");
  form(confirmShipment(h)).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, excess ? 0 : 1); if (excess) assert.match(words(h.draw()), /自由库存超出 0.300003/);
});

test("own reservations in another warehouse or batch reduce this line's remaining shippable quantity", async () => {
  const fixture = reservationFixture([{ id: 20, quantity: "5", remainingQuantity: "5", reservedQuantity: "4" }], [{ quantityOnHand: "101", quantityReserved: "1", availableQuantity: "100", lineReservations: [{ orderItemId: 20, remainingQuantity: "1" }] }]);
  const h = reservationHarness(fixture); let tree = await openReservedShip(h, fixture); button(tree, "按所选批次可用库存填入数量").props.onClick(); tree = h.draw(); assert.equal(quantityInput(tree, 20).props.value, "2");
  assert.match(words(tree), /本行其他仓批预占：3/); change(quantityInput(tree, 20), "3"); form(confirmShipment(h)).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.match(words(h.draw()), /本批最多可发 2.*其他仓库或批次预占/);
});

test("large exact quantities survive bulk allocation without IEEE floating-point loss", async () => {
  const fixture = reservationFixture([{ id: 20, quantity: "999999999999.999999", remainingQuantity: "999999999999.999999", reservedQuantity: "999999999999.999998" }], [{ quantityOnHand: "999999999999.999999", quantityReserved: "999999999999.999998", availableQuantity: "0.000001", lineReservations: [{ orderItemId: 20, remainingQuantity: "999999999999.999998" }] }]);
  const h = reservationHarness(fixture); let tree = await openReservedShip(h, fixture); button(tree, "按所选批次可用库存填入数量").props.onClick(); tree = h.draw(); assert.equal(quantityInput(tree, 20).props.value, "999999999999.999999");
  form(confirmShipment(h)).props.onSubmit(event()); await tick(); assert.equal(posts(h)[0].body.lines[0].quantity, "999999999999.999999");
});

const corruptReservations = {
  "missing line total": fixture => { delete fixture.order.lines[0].reservedQuantity; },
  "line reserve exceeds pending": fixture => { fixture.order.lines[0].reservedQuantity = "11"; },
  "missing per-line batch ownership": fixture => { delete fixture.stock[0].lineReservations; },
  "duplicate ownership": fixture => { fixture.stock[0].lineReservations.push({ ...fixture.stock[0].lineReservations[0] }); },
  "other order line": fixture => { fixture.stock[0].lineReservations[0].orderItemId = 99; },
  "other product": fixture => { fixture.stock[0].productId = 102; },
  "batch owner greater than stock reserved": fixture => { fixture.stock[0].lineReservations[0].remainingQuantity = "6"; },
  "visible owner greater than total": fixture => { fixture.order.lines[0].reservedQuantity = "1"; },
  "inconsistent free stock": fixture => { fixture.stock[0].availableQuantity = "21"; },
  "duplicate stock batch": fixture => { fixture.stock.push({ ...fixture.stock[0] }); },
  "conflicting readiness": fixture => { fixture.order.reservationReady = false; },
};
for (const [name, corrupt] of Object.entries(corruptReservations)) test(`malformed ${name} blocks shipment form instead of falling back to unowned stock`, async () => {
  const fixture = reservationFixture([{ id: 20, reservedQuantity: "3" }], [{ lineReservations: [{ orderItemId: 20, remainingQuantity: "3" }] }]); corrupt(fixture);
  const h = reservationHarness(fixture); const tree = await openReservedDetail(h, fixture); assert.ok(!nodes(tree).some(node => node.type === "button" && words(node.props.children) === "审核并发货出库")); assert.match(words(tree), /请重新读取/); assert.equal(posts(h).length, 0);
});

test("reservation workspace navigation uses exact order ID, waits for acceptance and respects read-only permissions", async () => {
  const fixture = reservationFixture([{ id: 20, reservedQuantity: "3" }], [{ lineReservations: [{ orderItemId: 20, remainingQuantity: "3" }] }]); let accepted = false; const opened = [];
  const h = reservationHarness(fixture, { permissions: ["orders.read", "inventory.read"], onOpenReservations(target) { opened.push(target); return accepted; } });
  let tree = await openReservedDetail(h, fixture); const jump = button(tree, "查看本单库存预占"); assert.equal(jump.props.disabled, false); assert.ok(!nodes(tree).some(node => node.type === "button" && words(node.props.children) === "审核并发货出库"));
  jump.props.onClick(); assert.equal(opened[0].orderId, 10); assert.ok(modal(h.draw())); assert.equal(h.navigationEvents.length, 0);
  accepted = true; button(h.draw(), "查看本单库存预占").props.onClick(); assert.equal(modal(h.draw()), undefined); assert.deepEqual(h.navigationEvents, ["navigate"]); assert.equal(posts(h).length, 0);
});

test("disabled migration readiness explains the unavailable reservation entry and does not call its callback", async () => {
  let opened = 0; const fixture = { order, options, stock, reservationReady: false }, h = reservationHarness(fixture, { onOpenReservations() { opened++; } });
  const tree = await openReservedDetail(h, fixture), jump = button(tree, "查看本单库存预占"); assert.equal(jump.props.disabled, true); assert.match(words(tree), /尚未启用按销售订单行预占库存/); jump.props.onClick(); assert.equal(opened, 0);
});

for (const absent of ["orders.read", "inventory.read", "inventory.write", "inventory.approve"]) test(`shipping requires ${absent}, without suppressing authorized read-only reservation navigation`, async () => {
  const fixture = reservationFixture([{ id: 20 }], [{ lineReservations: [] }]), h = reservationHarness(fixture, { permissions: permissions.filter(permission => permission !== absent), onOpenReservations() {} });
  const tree = absent.endsWith(".read") ? await mount(h) : await openReservedDetail(h, fixture);
  assert.ok(!nodes(tree).some(node => node.type === "button" && words(node.props.children) === "审核并发货出库")); if (absent.endsWith(".read")) assert.equal(h.calls.length, 0); else assert.equal(button(tree, "查看本单库存预占").props.disabled, false);
});

test("captured reservation/source navigation callbacks cannot run after unmount or permission loss", async () => {
  const fixture = reservationFixture([{ id: 20 }], [{ lineReservations: [] }]); let opened = 0;
  for (const changeScope of ["unmount", "permissions"]) {
    const h = reservationHarness(fixture, { onOpenReservations() { opened++; } }); const tree = await openReservedDetail(h, fixture), stale = button(tree, "查看本单库存预占");
    if (changeScope === "unmount") h.unmount(); else { h.draw({ permissions: [] }); h.flushEffects(); }
    stale.props.onClick(); assert.equal(opened, 0); assert.equal(h.navigationEvents.length, 0);
  }
});

const recoveryState = h => find(h.draw(), h.noticeType).props.recovery;
const recoveryReply = (requestId, action, state = "committed", extra = {}) => ({ companyId: 5, module: "sales_fulfillment", requestId, state, canReadTarget: state === "committed", ...(state === "committed" ? { operationAction: action, target: { kind: "order", id: 10, revision: 2 } } : {}), ...extra });
const savedMarkers = h => [...h.storage.rows.values()].map(JSON.parse);

for (const action of ["ship", "bind_product"]) test(`${action}: durable identifiers exist before actual POST, exact verified success clears them`, async () => {
  let seen; const h = harness({ initialOrder: action === "ship" ? order : unbound }, (url, init) => {
    if (url !== "/api/sales-fulfillment" || !init?.body) return;
    const body = JSON.parse(init.body); seen = savedMarkers(h); assert.equal(seen.length, 1); assert.equal(seen[0].requestId, body.requestId); assert.equal(seen[0].sourceId, 10); assert.equal(seen[0].action, action);
    assert.deepEqual(Object.keys(seen[0]).sort(), ["action", "requestId", "sourceId", "startedAt", "version"]);
  });
  const tree = await prepare(h, action); form(tree).props.onSubmit(event()); await tick(); assert.ok(seen); assert.equal(h.storage.length, 0); assert.equal(posts(h).length, 1);
});

for (const failure of ["quota", "silent-write", "read-back"]) test(`Sales storage ${failure} blocks POST and keeps editable form plus recovery notice`, async () => {
  const h = harness(); const tree = await prepare(h, "ship");
  if (failure === "quota") h.storage.setItem = () => { throw new Error("quota"); };
  if (failure === "silent-write") h.storage.setItem = () => {};
  if (failure === "read-back") h.storage.getItem = () => { throw new Error("read denied"); };
  form(tree).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.match(words(h.draw()), /本次未发送业务请求/); assert.ok(recoveryState(h).error); assert.equal(recoveryState(h).blocksNewOperation(), true); assert.ok(modal(h.draw()));
});

for (const action of ["ship", "bind_product"]) test(`${action}: unknown survives permission remount and lookup clears only through verified receipt without replay`, async () => {
  const h = harness({ initialOrder: action === "ship" ? order : unbound }, (url, init) => { if (url === "/api/sales-fulfillment" && init?.body) throw new Error("lost response"); });
  form(await prepare(h, action)).props.onSubmit(event()); await tick(); const marker = savedMarkers(h)[0]; assert.equal(marker.action, action); h.unmount();
  let refreshed = 0; const reloaded = harness({ recoveryStorage: h.storage, permissions: ["orders.read", "inventory.read"], onChanged: () => { refreshed++; } }, url => url === "/api/operation-recovery" ? ok(recoveryReply(marker.requestId, action)) : undefined);
  await mount(reloaded); assert.equal(recoveryState(reloaded).pending.length, 1); assert.equal(recoveryState(reloaded).blocksNewOperation(), true);
  const table = find(reloaded.draw(), reloaded.tableType); table.props.columns[0].render(order).props.onClick(); await tick(); assert.ok(modal(reloaded.draw()), "read-only details remain usable with pending marker");
  await recoveryState(reloaded).lookup(marker.requestId); assert.equal(reloaded.storage.length, 0); assert.equal(refreshed, 1); assert.equal(posts(reloaded).length, 0); assert.match(words(reloaded.draw()), /已核实原请求执行成功/);
});

test("restored pending request blocks new drafts; explicit safe stop unblocks without a business POST", async () => {
  const storage = memoryStorage(), marker = { version: 1, requestId: "restored-request-0001", action: "ship", sourceId: 10, startedAt: "2026-01-02T00:00:00.000Z" };
  pendingStorage.reservePendingOperation(storage, { userId: 9, companyId: 5, module: "sales_fulfillment" }, marker);
  const h = harness({ recoveryStorage: storage }, url => url === "/api/operation-recovery" ? ok(recoveryReply(marker.requestId, "ship", "stopped")) : undefined);
  let tree = await mount(h); find(tree, h.tableType).props.columns[0].render(order).props.onClick(); await tick(); tree = h.draw(); const staleOpen = button(tree, "审核并发货出库"); assert.equal(staleOpen.props.disabled, true); staleOpen.props.onClick(); assert.match(modal(h.draw()).props.title, /销售履约详情/);
  await recoveryState(h).stop(marker.requestId, { confirmed: false }); assert.ok(!h.calls.some(call => call.url === "/api/operation-recovery"));
  await recoveryState(h).stop(marker.requestId, { confirmed: true }); tree = h.draw(); assert.equal(h.storage.length, 0); assert.equal(posts(h).length, 0); assert.match(words(tree), /已安全终止/); assert.equal(button(tree, "审核并发货出库").props.disabled, false);
  button(tree, "审核并发货出库").props.onClick(); assert.equal(modal(h.draw()).props.title, "审核销售发货并出库"); assert.equal(posts(h).length, 0);
});

for (const terminal of ["committed", "stopped"]) test(`in-memory unknown ${terminal} recovery clears locked form and ignores captured old submit handler`, async () => {
  const h = harness({}, (url, init) => {
    if (url === "/api/sales-fulfillment" && init?.body) throw new Error("lost");
    if (url === "/api/operation-recovery") return ok(recoveryReply(JSON.parse(init.body).requestId, "ship", terminal));
  });
  const tree = await prepare(h, "ship"), submit = form(tree).props.onSubmit, e = event(); submit(e); await tick(); const marker = savedMarkers(h)[0];
  const notice = find(h.draw(), h.noticeType); assert.equal(notice.props.activeRequestId, undefined, "current uncertain request must remain visible for recovery"); assert.equal(notice.props.busy, false);
  if (terminal === "stopped") await notice.props.recovery.stop(marker.requestId, { confirmed: true }); else await notice.props.recovery.lookup(marker.requestId);
  assert.equal(h.storage.length, 0); assert.equal(e.currentTarget.saved, 1); assert.match(modal(h.draw()).props.title, /销售履约详情/); assert.equal(modal(h.draw()).props.busy, false); submit(event()); await tick(); assert.equal(posts(h).length, 1);
});

test("unknown lookup unresolved or malformed terminal never unlocks the original business draft", async () => {
  let lookups = 0; const h = harness({}, (url, init) => {
    if (url === "/api/sales-fulfillment" && init?.body) throw new Error("lost");
    if (url === "/api/operation-recovery") return ok(++lookups === 1 ? recoveryReply(JSON.parse(init.body).requestId, "ship", "unresolved") : recoveryReply(JSON.parse(init.body).requestId, "bind_product"));
  });
  form(await prepare(h, "ship")).props.onSubmit(event()); await tick(); const marker = savedMarkers(h)[0];
  for (let i = 0; i < 2; i++) { await recoveryState(h).lookup(marker.requestId); assert.equal(h.storage.length, 1); assert.equal(modal(h.draw()).props.busy, true); assert.equal(find(h.draw(), "fieldset").props.disabled, true); }
  assert.equal(posts(h).length, 1); assert.ok(recoveryState(h).outcomes[marker.requestId].error);
});

test("recovery actions cannot run during business POST even using a captured enabled Notice handler", async () => {
  let resolve; const h = harness({}, (url, init) => url === "/api/sales-fulfillment" && init?.body ? new Promise(done => { resolve = done; }) : undefined);
  const tree = await prepare(h, "ship"), staleRecovery = find(tree, h.noticeType).props.recovery; form(tree).props.onSubmit(event()); const marker = savedMarkers(h)[0];
  await staleRecovery.lookup(marker.requestId); await staleRecovery.stop(marker.requestId, { confirmed: true }); assert.ok(!h.calls.some(call => call.url === "/api/operation-recovery")); assert.equal(find(h.draw(), h.noticeType).props.busy, true);
  resolve(ok(resultFor(posts(h)[0].body))); await tick(); assert.equal(posts(h).length, 1);
});

test("verified mutation with failed marker cleanup blocks new writes, but terminal lookup can clean it without reposting", async () => {
  const h = harness({}, (url, init) => url === "/api/operation-recovery" ? ok(recoveryReply(JSON.parse(init.body).requestId, "ship")) : undefined);
  const tree = await prepare(h, "ship"), remove = h.storage.removeItem; h.storage.removeItem = () => {};
  form(tree).props.onSubmit(event()); await tick(); assert.equal(h.storage.length, 1); assert.match(words(h.draw()), /发货已出库/); assert.equal(button(h.draw(), "审核并发货出库").props.disabled, true);
  h.storage.removeItem = remove; await recoveryState(h).lookup(savedMarkers(h)[0].requestId); assert.equal(h.storage.length, 0); assert.equal(posts(h).length, 1); assert.equal(button(h.draw(), "审核并发货出库").props.disabled, false);
});

test("actor remount separates pending recovery; missing read permissions still renders own recovery but no business data", async () => {
  const wrapper = harness({}, undefined, "SalesFulfillmentPage"); assert.notEqual(wrapper.draw().key, wrapper.draw({ currentUserId: 10 }).key);
  const storage = memoryStorage(); pendingStorage.reservePendingOperation(storage, { userId: 9, companyId: 5, module: "sales_fulfillment" }, { version: 1, requestId: "own-pending-request", action: "ship", sourceId: 10, startedAt: "2026-01-02T00:00:00.000Z" });
  const noRead = harness({ recoveryStorage: storage, permissions: [] }); await mount(noRead); assert.equal(recoveryState(noRead).pending.length, 1); assert.equal(noRead.calls.length, 0); assert.match(words(noRead.draw()), /无销售订单和库存读取权限/);
  const other = harness({ recoveryStorage: storage, currentUserId: 10 }); await mount(other); assert.equal(recoveryState(other).pending.length, 0); assert.equal(recoveryState(other).blocksNewOperation(), false); assert.equal(storage.length, 1);
});

test("pending markers arriving from another window block stale submit synchronously before POST", async () => {
  const h = harness(); const tree = await prepare(h, "ship"), staleSubmit = form(tree).props.onSubmit;
  pendingStorage.reservePendingOperation(h.storage, { userId: 9, companyId: 5, module: "sales_fulfillment" }, { version: 1, requestId: "other-window-request", action: "bind_product", sourceId: 11, startedAt: "2026-01-02T00:00:00.000Z" });
  staleSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.equal(h.storage.length, 1); assert.match(words(h.draw()), /本次未发送业务请求/);
});

test("in-flight recovery blocks captured same-key retry immediately, before its busy render", async () => {
  let resolve; const h = harness({}, (url, init) => {
    if (url === "/api/sales-fulfillment" && init?.body) throw new Error("lost");
    if (url === "/api/operation-recovery") return new Promise(done => { resolve = done; });
  });
  form(await prepare(h, "ship")).props.onSubmit(event()); await tick(); const tree = h.draw(), retry = form(tree).props.onSubmit, marker = savedMarkers(h)[0];
  const recovering = find(tree, h.noticeType).props.recovery.lookup(marker.requestId); retry(event()); await tick(); assert.equal(posts(h).length, 1); assert.equal(modal(h.draw()).props.busy, true);
  resolve(ok(recoveryReply(marker.requestId, "ship"))); await recovering; assert.equal(h.storage.length, 0); assert.equal(posts(h).length, 1); assert.equal(modal(h.draw()).props.busy, false);
});

for (const originalAction of ["ship", "bind_product"]) for (const terminal of ["committed", "stopped"]) for (const lateResult of ["resolve", "reject"]) test(`${originalAction}: global ${terminal} terminal during pending POST retires old ${lateResult} before new draft`, async () => {
  let oldResolve, oldReject, postsStarted = 0, secondResolve, refreshes = 0;
  const h = harness({ initialOrder: originalAction === "ship" ? order : unbound, onChanged: () => { refreshes++; } }, (url, init) => {
    if (url !== "/api/sales-fulfillment" || !init?.body) return;
    if (++postsStarted === 1) return new Promise((resolve, reject) => { oldResolve = resolve; oldReject = reject; });
    return new Promise(resolve => { secondResolve = resolve; });
  });
  form(await prepare(h, originalAction)).props.onSubmit(event()); const marker = savedMarkers(h)[0]; assert.equal(posts(h).length, 1);
  const global = harness({ recoveryStorage: h.storage, recoveryWindow: h.window }, url => url === "/api/operation-recovery" ? ok(recoveryReply(marker.requestId, originalAction, terminal)) : undefined, "RecoveryProbe");
  await mount(global); await global.draw().lookup(marker.requestId); await tick(); let tree = h.draw(); h.flushEffects();
  assert.equal(modal(tree).props.busy, false, "confirmed global terminal releases original transport lock"); assert.equal(h.storage.length, 0); assert.equal(refreshes, 1); assert.match(modal(tree).props.title, /销售履约详情/);
  button(tree, "审核并发货出库").props.onClick(); tree = h.draw(); h.flushEffects(); change(field(tree, "出库仓库 *"), "7"); change(field(tree, "实际发货日期 *"), "2026-01-02"); tree = h.draw(); change(find(tree, "input", props => props["aria-label"] === "20行本次实发数量"), "2"); tree = h.draw(); find(tree, "input", props => props.type === "checkbox").props.onChange({ target: { checked: true } }); tree = h.draw(); h.flushEffects(); form(tree).props.onSubmit(event());
  assert.equal(posts(h).length, 2); const newMarker = savedMarkers(h)[0]; assert.notEqual(newMarker.requestId, marker.requestId); assert.equal(modal(h.draw()).props.busy, true);
  if (lateResult === "resolve") oldResolve(ok(resultFor(posts(h)[0].body))); else oldReject(new Error("late transport error"));
  await tick(); tree = h.draw(); assert.equal(modal(tree).props.title, "审核销售发货并出库"); assert.equal(modal(tree).props.busy, true, "old finally cannot release newer request"); assert.equal(savedMarkers(h)[0].requestId, newMarker.requestId); assert.equal(refreshes, 1); assert.ok(!words(tree).includes("暂时无法确认是否已经保存"));
  const body = posts(h)[1].body; const result = resultFor(body); result.order.revision = body.revision + 1; secondResolve(ok(result)); await tick(); assert.equal(posts(h).length, 2); assert.equal(h.storage.length, 0); assert.equal(refreshes, 2); global.unmount(); h.unmount();
});

test("cross-tab storage deletion is not execution evidence and the in-memory unknown can still look up its own marker", async () => {
  const h = harness({}, (url, init) => {
    if (url === "/api/sales-fulfillment" && init?.body) throw new Error("lost");
    if (url === "/api/operation-recovery") return ok(recoveryReply(JSON.parse(init.body).requestId, "ship"));
  });
  form(await prepare(h, "ship")).props.onSubmit(event()); await tick(); const marker = savedMarkers(h)[0], key = [...h.storage.rows.keys()][0];
  h.storage.removeItem(key); const changed = new Event("storage"); Object.defineProperty(changed, "key", { value: key }); h.window.dispatchEvent(changed);
  assert.equal(recoveryState(h).pending.length, 1, "storage deletion must retain known pending identity"); assert.equal(modal(h.draw()).props.busy, true);
  await recoveryState(h).lookup(marker.requestId); await tick(); assert.equal(h.calls.filter(call => call.url === "/api/operation-recovery").length, 1); assert.equal(modal(h.draw()).props.busy, false); assert.equal(posts(h).length, 1);
});
