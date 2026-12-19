import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { execFileSync } from "node:child_process";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const read = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const source = await read("app/components/SalesReservationsPage.tsx"), recoverySource = await read("app/components/usePendingOperationRecovery.ts");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const model = {}, pendingModel = {};
vm.runInNewContext(compile(await read("lib/sales-reservations-model.ts")), { exports: model, BigInt, Error });
vm.runInNewContext(compile(await read("lib/pending-operation.ts")), { exports: pendingModel, Date, Error });
const basis = { companyId: 5, snapshotBasis: "current_reservation_events", referenceDataBasis: "reservation_product_snapshot_and_current_references" };
const reservation = { id: 55, orderId: 10, orderItemId: 20, orderNumber: "SO-10", orderLineNumber: 1, customerId: 3, customerName: "合成客户", warehouseId: 7, warehouseCode: "W7", warehouseName: "发货仓", warehouseStatus: "active", productId: 101, balanceId: 66, batchNumber: "B1", productCode: "SKU", productName: "原商品", unit: "件", currentProductCode: "SKU", currentProductName: "当前商品", currentProductUnit: "件", currentProductStatus: "active", quantity: "4.000000", releasedQuantity: "0.000000", consumedQuantity: "0.000000", remainingQuantity: "4.000000", status: "active", eventCount: 0, lastEventId: null, reason: "合成预占记录", requestId: "synthetic-original", createdById: 9, createdBy: "合成员工", createdAt: "2026-01-02T00:00:00Z" };
const line = { id: 20, productId: 101, productCode: "SKU", productName: "原商品", unit: "件", linkedProductName: "当前商品", linkedProductUnit: "件", linkedProductStatus: "active", quantity: "10.000000", remainingQuantity: "10.000000", reservedQuantity: "4.000000" };
const order = { id: 10, orderNumber: "SO-10", customerName: "合成客户", status: "stored", migrationMode: "live", revision: 3, remainingQuantity: "10.000000", reservationReady: true, lines: [line] };
const orderDetail = { order, options: { warehouses: [{ id: 7, code: "W7", name: "发货仓", batchManaged: true }] }, stock: [{ balanceId: 66, warehouseId: 7, productId: 101, batchNumber: "B1", availableQuantity: "20.000000" }] };
const permissions = ["orders.read", "inventory.read", "inventory.write", "inventory.approve"];
const ok = body => ({ ok: true, status: 200, json: async () => body });
const fail = status => ({ ok: false, status, json: async () => ({ error: "请核对权限或版本", code: "known_rejection" }) });
const tick = () => new Promise(resolve => setImmediate(resolve));
const event = () => ({ preventDefault() {}, currentTarget: {} });
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate = () => true) => { const found = nodes(tree).find(node => node.type === type && predicate(node.props)); assert.ok(found, `missing ${typeof type === "string" ? type : type?.name ?? String(type)}`); return found; };
const button = (tree, label) => find(tree, "button", props => words(props.children) === label);
const field = (tree, label) => nodes(tree).find(node => ["input", "select", "textarea"].includes(node.type) && node.props["aria-label"] === label);
const change = (input, value) => { assert.ok(input); input.props.onChange({ target: { value } }); };
const form = tree => find(tree, "form", props => props.noValidate);
const posts = h => h.calls.filter(call => call.url === "/api/sales-fulfillment" && call.body);
function memoryStorage() { const values = new Map(); return { values, get length() { return values.size; }, key: i => [...values.keys()][i] ?? null, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) }; }
function resultFor(body) {
  const proof = { id: 81, quantity: body.lines[0].quantity, actorUserId: 9, requestId: body.requestId, createdAt: "2026-01-02T00:00:00Z", reason: body.reason };
  return { order: { ...order, revision: body.revision + 1 }, replayed: false, ...(body.action === "reserve_stock" ? { reservations: [{ ...proof, orderItemId: 20, productId: 101, balanceId: 66, warehouseId: 7, batchNumber: "B1", unit: "件", productCode: "SKU", productName: "当前商品" }] } : { reservationEvents: [{ ...proof, reservationId: 55, eventType: "release", shipmentLineId: null }] }) };
}
function harness(props = {}, override, component = "ReservationMutationDialog") {
  const slots = [], effects = [], timers = new Map(), calls = [], navigation = []; let cursor = 0, timerId = 0, unmounted = false, lateSets = 0;
  const storage = props.storage || memoryStorage(), surface = props.surface || new EventTarget();
  if (!Object.getOwnPropertyDescriptor(surface, "localStorage")) Object.defineProperty(surface, "localStorage", { get: () => storage });
  Object.assign(surface, { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); } });
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);
  const react = { ...React,
    useState(initial) { const at = cursor++; if (!(at in slots)) slots[at] = typeof initial === "function" ? initial() : initial; return [slots[at], next => { if (unmounted) lateSets++; slots[at] = typeof next === "function" ? next(slots[at]) : next; }]; },
    useRef(initial) { const at = cursor++; return slots[at] ??= { current: initial }; },
    useEffect(fn, deps) { const at = cursor++, old = slots[at]; if (!old || !same(old.deps, deps)) effects.push(() => { old?.cleanup?.(); slots[at] = { deps, effect: true, cleanup: fn() }; }); },
    useCallback(fn, deps) { const at = cursor++; if (!slots[at] || !same(slots[at].deps, deps)) slots[at] = { deps, fn }; return slots[at].fn; },
  };
  react.useLayoutEffect = react.useEffect;
  const fetcher = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null; calls.push({ url, init, body });
    if (override) { const result = override(url, init, calls); if (result !== undefined) return await result; }
    if (url === "/api/operation-recovery") return ok({ companyId: 5, module: "sales_fulfillment", requestId: body.requestId, state: "unresolved", canReadTarget: false });
    if (body) return ok(resultFor(body));
    const params = new URL(url, "http://localhost").searchParams;
    if (url.startsWith("/api/sales-fulfillment")) return params.has("id") ? ok(props.orderDetail ?? orderDetail) : ok({ orders: [order], page: Number(params.get("page")), pageSize: 20, total: 1 });
    if (params.has("section")) return ok({ ...basis, reservationId: Number(params.get("id")), lastEventId: null, total: 0, events: [], page: Number(params.get("page")), pageSize: Number(params.get("pageSize")) });
    if (params.has("id")) return ok({ ...basis, reservation: props.reservation ?? reservation });
    return ok({ ...basis, rows: [reservation], total: 1, page: Number(params.get("page")), pageSize: Number(params.get("pageSize")), filters: { q: params.get("q") || "", status: params.get("status") || "", orderId: params.has("orderId") ? Number(params.get("orderId")) : null, orderItemId: null, warehouseId: null, productId: null } });
  };
  const recovery = {};
  vm.runInNewContext(compile(recoverySource), { exports: recovery, Date, Error, CustomEvent, queueMicrotask, AbortController, AbortSignal, window: surface, fetch: fetcher, require: name => name === "react" ? react : name === "../../lib/pending-operation" ? pendingModel : assert.fail(name) });
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons,
    "./BusinessFields": {
      BusinessFields: Symbol("business-fields"), BusinessValues: Symbol("business-values"),
      businessFieldPayload: form => form?.businessFields ? { businessFields: form.businessFields } : {},
    },
    "../../lib/sales-reservations-model": model, "./SalesReservationsPage.module.css": { default: new Proxy({}, { get: (_, key) => String(key) }) }, "./ConfigurableDataTable": { default: Symbol("table") }, "./BusinessFormModal": { default: Symbol("modal") }, "./ModalLayer": { notifyWorkspaceFormSaved(element) { element.saved = (element.saved ?? 0) + 1; }, notifyWorkspaceNavigation() { navigation.push("navigation"); } }, "./usePendingOperationRecovery": recovery, "./PendingOperationRecoveryNotice": { default: Symbol("notice") } };
  const exports = {}, currentProps = { companyId: 5, actorId: 9, currentUserId: 9, permissions, mode: "reserve", sourceId: 10, canWrite: true, onSaved() {}, onBusy() {}, onClose() {}, reservationId: 55, refresh: 0, ...props };
  vm.runInNewContext(compile(source) + "\nexports.test={SalesReservationsPage,ReservationsWorkspace,ReservationMutationDialog,ReservationDetails,OrderPicker,checkedList,checkedHeader,checkedEvents,checkedMutation,checkedOrderDetail,checkedQuantity,RecoveryProbe:props=>require('./usePendingOperationRecovery').usePendingOperationRecovery({userId:props.currentUserId,companyId:props.companyId,module:'sales_fulfillment'},{onRecovered:props.onChanged})};", { exports, Date, Intl, Error, BigInt, AbortController, AbortSignal, URLSearchParams, crypto: webcrypto, fetch: fetcher, window: surface, require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; } });
  return { calls, storage, surface, navigation, api: exports.test, modalType: dependencies["./BusinessFormModal"].default, tableType: dependencies["./ConfigurableDataTable"].default, noticeType: dependencies["./PendingOperationRecoveryNotice"].default,
    draw(extra = {}) { Object.assign(currentProps, extra); cursor = 0; return exports.test[component](currentProps); },
    flush() { effects.splice(0).forEach(fn => fn()); const jobs = [...timers.values()]; timers.clear(); jobs.forEach(fn => fn()); },
    unmount() { unmounted = true; slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); }, get lateSets() { return lateSets; },
  };
}
async function settle(h, rounds = 3) { for (let i = 0; i < rounds; i++) { h.draw(); h.flush(); await tick(); } return h.draw(); }
async function prepare(h, mode = "reserve") {
  let tree = await settle(h);
  if (mode === "reserve") { change(field(tree, "订单商品行"), "20"); tree = h.draw(); h.flush(); change(field(tree, "预占仓库"), "7"); tree = h.draw(); h.flush(); change(field(tree, "实际库存批次"), "66"); tree = h.draw(); h.flush(); }
  change(field(tree, "本次数量"), "2.000001"); change(field(tree, "操作原因"), "合成操作核对依据"); tree = h.draw(); h.flush(); field(tree, "确认操作范围").props.onChange({ target: { checked: true } }); tree = h.draw(); h.flush(); return tree;
}

test("only a new stock reservation submits the form's custom fields", async () => {
  const businessFields = { reserve_slot: "A2", sample: false };
  for (const mode of ["reserve", "release"]) {
    const h = harness({ mode, sourceId: mode === "reserve" ? 10 : 55 });
    const tree = await prepare(h, mode), submitted = event();
    submitted.currentTarget.businessFields = businessFields;
    form(tree).props.onSubmit(submitted);
    await tick();
    assert.equal(posts(h).length, 1);
    assert.deepEqual(posts(h)[0].body.businessFields, mode === "reserve" ? businessFields : undefined);
  }
});

for (const mode of ["reserve", "release"]) {
  test(`${mode}: actual submit verifies receipt, synchronously locks, saves form and awaits refresh`, async () => {
    let resolvePost, resolveRefresh, refreshed = 0;
    const h = harness({ mode, sourceId: mode === "reserve" ? 10 : 55, onSaved() { refreshed++; return new Promise(resolve => { resolveRefresh = resolve; }); } }, (url, init) => url === "/api/sales-fulfillment" && init?.method === "POST" ? new Promise(resolve => { resolvePost = resolve; }) : undefined);
    const tree = await prepare(h, mode), submit = form(tree).props.onSubmit, e = event(); submit(e); submit(event()); assert.equal(posts(h).length, 1); assert.equal(typeof posts(h)[0].body.lines[0].quantity, "string"); assert.equal(posts(h)[0].body.lines[0].quantity, "2.000001");
    assert.equal(find(h.draw(), h.modalType).props.busy, true); resolvePost(ok(resultFor(posts(h)[0].body))); await tick(); assert.equal(refreshed, 1); assert.equal(e.currentTarget.saved, 1); assert.equal(find(h.draw(), h.modalType).props.busy, true);
    submit(event()); assert.equal(posts(h).length, 1); resolveRefresh(); await tick(); assert.equal(find(h.draw(), h.modalType).props.busy, false); assert.match(words(h.draw()), /已登记|已释放/); assert.equal(h.storage.length, 0);
  });
  for (const failure of ["network", "500", "408", "json", "empty", "wrong-proof"]) test(`${mode}: ${failure} then 403 keeps frozen content, same key and unknown close guard`, async () => {
    let attempt = 0, closed = 0;
    const h = harness({ mode, sourceId: mode === "reserve" ? 10 : 55, onClose() { closed++; } }, (url, init) => {
      if (url !== "/api/sales-fulfillment" || init?.method !== "POST") return;
      if (++attempt === 1) { if (failure === "network") throw new Error("lost response"); if (["500", "408"].includes(failure)) return fail(Number(failure)); if (failure === "json") return { ok: true, status: 200, json: async () => { throw new Error("json"); } }; if (failure === "empty") return ok({}); const receipt = resultFor(JSON.parse(init.body)); receipt.order.revision = 99; return ok(receipt); }
      return attempt === 2 ? fail(403) : ok({ ...resultFor(JSON.parse(init.body)), replayed: true });
    });
    let tree = await prepare(h, mode); const oldInput = field(tree, "本次数量"); form(tree).props.onSubmit(event()); await tick(); tree = h.draw(); h.flush(); assert.match(words(tree), /原内容和请求编号已锁定/); assert.equal(find(tree, h.modalType).props.busy, true);
    find(tree, h.modalType).props.onClose(); change(oldInput, "0.1"); assert.equal(closed, 0); assert.equal(field(h.draw(), "本次数量").props.value, "2.000001");
    for (let i = 0; i < 2; i++) { form(h.draw()).props.onSubmit(event()); await tick(); h.draw(); h.flush(); }
    assert.equal(posts(h).length, 3); posts(h).forEach(call => assert.deepEqual(call.body, posts(h)[0].body)); assert.match(words(h.draw()), /此前提交成功/);
  });
  test(`${mode}: definitive first refusal permits correction, but same content retains request key`, async () => {
    let attempt = 0; const h = harness({ mode, sourceId: mode === "reserve" ? 10 : 55 }, (url, init) => url === "/api/sales-fulfillment" && init?.method === "POST" && ++attempt <= 2 ? fail(409) : undefined);
    let tree = await prepare(h, mode); form(tree).props.onSubmit(event()); await tick(); tree = h.draw(); h.flush(); assert.equal(find(tree, "fieldset").props.disabled, false); form(tree).props.onSubmit(event()); await tick(); tree = h.draw(); h.flush(); assert.deepEqual(posts(h)[0].body, posts(h)[1].body);
    change(field(tree, "操作原因"), "更正后重新核对操作原因"); tree = h.draw(); h.flush(); field(tree, "确认操作范围").props.onChange({ target: { checked: true } }); form(h.draw()).props.onSubmit(event()); await tick(); assert.notEqual(posts(h)[0].body.requestId, posts(h)[2].body.requestId);
  });
  test(`${mode}: storage failure sends zero mutation requests`, async () => {
    const storage = memoryStorage(); storage.setItem = () => { throw new Error("storage denied"); }; const h = harness({ mode, sourceId: mode === "reserve" ? 10 : 55, storage });
    form(await prepare(h, mode)).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.match(words(h.draw()), /未发送业务请求/);
  });
  test(`${mode}: server success with refresh failure stays committed and cannot resend`, async () => {
    const h = harness({ mode, sourceId: mode === "reserve" ? 10 : 55, onSaved: async () => { throw new Error("dashboard failed"); } }); const tree = await prepare(h, mode), submit = form(tree).props.onSubmit; submit(event()); await tick(); assert.match(words(h.draw()), /操作已成功.*刷新失败/); submit(event()); assert.equal(posts(h).length, 1); assert.equal(h.storage.length, 0);
  });
}

test("reserve exact limits subtract existing reservations, rejects excess precision and >remaining", async () => {
  const h = harness(); let tree = await prepare(h); change(field(tree, "本次数量"), "6.000001"); tree = h.draw(); field(tree, "确认操作范围").props.onChange({ target: { checked: true } }); form(h.draw()).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.match(words(h.draw()), /超过当前/);
  for (const value of ["0", "-1", "1e2", "0.0000001", "1000000000000"]) assert.throws(() => h.api.checkedQuantity(value, BigInt(999999999999999999)), /数量/);
  assert.equal(h.api.checkedQuantity("0.000001", BigInt(1)), "0.000001");
});
test("inactive current SKU, mismatched unit, historical order or database not ready cannot submit", async () => {
  for (const changed of [{ lines: [{ ...line, linkedProductStatus: "inactive" }] }, { lines: [{ ...line, linkedProductUnit: "箱" }] }, { migrationMode: "archive_only" }, { reservationReady: false }]) {
    const h = harness({ orderDetail: { ...orderDetail, order: { ...order, ...changed } } }); const tree = await prepare(h); form(tree).props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0);
  }
});
test("read-only workspace has no write controls; missing either read permission makes no GET", async () => {
  const h = harness({ permissions: ["orders.read", "inventory.read"] }, undefined, "ReservationsWorkspace"); const tree = await settle(h); assert.ok(!words(tree).includes("新增预占")); assert.equal(find(tree, h.tableType).props.rows.length, 1);
  for (const permission of ["orders.read", "inventory.read"]) { const denied = harness({ permissions: [permission] }, undefined, "ReservationsWorkspace"); await settle(denied); assert.equal(denied.calls.length, 0); }
});
test("scope wrapper remounts by actor/company/permissions and read identity hides old filter page before effect", async () => {
  const h = harness({}, undefined, "SalesReservationsPage"); const first = h.draw(); assert.notEqual(first.key, h.draw({ currentUserId: 11 }).key); assert.notEqual(first.key, h.draw({ companyId: 8 }).key);
  const list = harness({}, undefined, "ReservationsWorkspace"); let tree = await settle(list); assert.equal(find(tree, list.tableType).props.rows.length, 1); change(field(tree, "预占状态"), "released"); tree = list.draw(); assert.equal(find(tree, list.tableType).props.rows.length, 0); assert.equal(find(tree, list.tableType).props.loading, true);
});
test("events compare full activity marker, hide mismatched detail and keep real inventory ID navigation", async () => {
  const consume = { id: 8, reservationId: 55, eventType: "consume", quantity: "1.000000", releasedQuantityAfter: "0.000000", consumedQuantityAfter: "1.000000", remainingQuantityAfter: "3.000000", reason: "真实发货消耗", requestId: "ship-key", createdById: 9, createdBy: "合成员工", createdAt: "2026-01-03T00:00:00Z", shipmentId: 91, shipmentLineId: 92, inventoryDocumentId: 93, inventoryDocumentLineId: 94, movementId: 95, documentNumber: "OUT-93", shipmentBusinessDate: "2026-01-03" };
  const responses = (url) => url.includes("section=events") ? ok({ ...basis, reservationId: 55, lastEventId: 8, total: 1, page: 1, pageSize: 20, events: [consume] }) : undefined;
  const mismatch = harness({}, responses, "ReservationDetails"); assert.match(words(await settle(mismatch, 5)), /读取期间发生了变化/); assert.ok(!words(mismatch.draw()).includes("OUT-93"));
  let target; const good = harness({ reservation: { ...reservation, eventCount: 1, lastEventId: 8, consumedQuantity: "1.000000", remainingQuantity: "3.000000", status: "partial" }, onOpenSource: value => { target = value; } }, responses, "ReservationDetails"); let tree = await settle(good, 5); button(tree, "OUT-93").props.onClick(); assert.equal(target.module, "inventory-documents"); assert.equal(target.id, 93); button(tree, "查看来源销售订单").props.onClick(); assert.equal(target.module, "sales-fulfillment"); assert.equal(target.id, 10);
});
test("reservation timestamps are Beijing time independent of the workstation timezone", () => {
  const ast = ts.createSourceFile("SalesReservationsPage.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const statement = ast.statements.find(node => ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => declaration.name.getText(ast) === "displayTime"));
  assert.ok(statement);
  const program = compile(statement.getText(ast)) + '\nconsole.log(JSON.stringify({value:displayTime("2026-11-06T21:03:59Z"),offset:new Date("2026-11-06T21:03:59Z").getTimezoneOffset()}));';
  const offsets = [];
  for (const timeZone of ["UTC", "America/Los_Angeles", "Asia/Shanghai"]) {
    const result = JSON.parse(execFileSync(process.execPath, ["-e", program], { encoding: "utf8", env: { ...process.env, TZ: timeZone } }));
    assert.equal(result.value, "2026/11/7 05:03:59", timeZone); offsets.push(result.offset);
  }
  assert.equal(new Set(offsets).size, 3, "test processes really use three different local timezones");
});
test("list, detail and event timestamps label Beijing time without changing source business dates", async () => {
  const createdAt = "2026-11-06T21:03:59Z", expected = "2026/11/7 05:03:59";
  const list = harness({}, undefined, "ReservationsWorkspace"), listTree = await settle(list);
  const column = find(listTree, list.tableType).props.columns.find(item => item.key === "created");
  assert.match(column.label, /北京时间/); assert.ok(words(column.render({ ...reservation, createdAt })).includes(expected));
  const consume = { id: 8, reservationId: 55, eventType: "consume", quantity: "1.000000", releasedQuantityAfter: "0.000000", consumedQuantityAfter: "1.000000", remainingQuantityAfter: "3.000000", reason: "合成发货", requestId: "synthetic-shipment", createdById: 9, createdBy: "合成员工", createdAt, shipmentId: 91, shipmentLineId: 92, inventoryDocumentId: 93, inventoryDocumentLineId: 94, movementId: 95, documentNumber: "OUT-93", shipmentBusinessDate: "2026-11-06" };
  const response = { ...basis, reservationId: 55, lastEventId: 8, total: 1, page: 1, pageSize: 20, events: [consume] };
  const detail = harness({ reservation: { ...reservation, createdAt, eventCount: 1, lastEventId: 8, consumedQuantity: "1.000000", remainingQuantity: "3.000000", status: "partial" } }, url => url.includes("section=events") ? ok(response) : undefined, "ReservationDetails");
  const tree = await settle(detail, 5);
  assert.match(words(tree), /预占人 \/ 时间（北京时间）/); assert.match(words(tree), /操作时间（北京时间）/);
  assert.equal(words(tree).split(expected).length - 1, 2, "header and event use the same explicit timezone");
  assert.equal(detail.api.checkedEvents(response, 5, 55, 1, 20).events[0].shipmentBusinessDate, "2026-11-06");
  list.unmount(); detail.unmount();
});
test("global terminal while POST is pending suppresses late success/failure, clears dirty and never replays", async () => {
  for (const outcome of ["resolve", "reject"]) {
    let resolve, reject, saved = 0;
    const h = harness({ onSaved() { saved++; } }, (url, init) => url === "/api/sales-fulfillment" && init?.method === "POST" ? new Promise((yes, no) => { resolve = yes; reject = no; }) : undefined);
    const tree = await prepare(h), e = event(); form(tree).props.onSubmit(e); await tick(); const request = posts(h)[0].body;
    const global = harness({ storage: h.storage, surface: h.surface }, (url, init) => url === "/api/operation-recovery" ? ok({ companyId: 5, module: "sales_fulfillment", requestId: JSON.parse(init.body).requestId, state: "committed", operationAction: "reserve_stock", canReadTarget: true, target: { kind: "order", id: 10, revision: 4 } }) : undefined, "RecoveryProbe");
    await settle(global); await global.draw().lookup(request.requestId); await tick(); assert.equal(e.currentTarget.saved, 1); assert.match(words(h.draw()), /确认原操作成功/);
    if (outcome === "resolve") resolve(ok(resultFor(request))); else reject(new Error("late failure")); await tick(); assert.equal(saved, 0); assert.ok(!words(h.draw()).includes("尚未确认")); assert.equal(h.storage.length, 0); assert.equal(posts(h).length, 1);
  }
});
test("unknown marker survives remount and storage deletion; no new POST until server terminal", async () => {
  const h = harness({}, (url, init) => { if (url === "/api/sales-fulfillment" && init?.method === "POST") throw new Error("lost"); }); form(await prepare(h)).props.onSubmit(event()); await tick(); h.draw(); h.flush(); const requestId = posts(h)[0].body.requestId;
  const old = h.draw(); h.storage.values.clear(); const storageEvent = new Event("storage"); Object.defineProperty(storageEvent, "key", { value: null }); h.surface.dispatchEvent(storageEvent); await tick();
  await find(h.draw(), h.noticeType).props.recovery.lookup(requestId); assert.equal(h.calls.filter(call => call.url === "/api/operation-recovery").length, 1); assert.equal(find(old, h.modalType).props.busy, true);
  // Restore identifier as an actual page reload would see it, then destroy old memory.
  pendingModel.reservePendingOperation(h.storage, { userId: 9, companyId: 5, module: "sales_fulfillment" }, { version: 1, requestId, action: "reserve_stock", sourceId: 10, startedAt: new Date().toISOString() }); h.unmount();
  const reopened = harness({ storage: h.storage, surface: h.surface }); form(await prepare(reopened)).props.onSubmit(event()); await tick(); assert.equal(posts(reopened).length, 0); assert.ok(find(reopened.draw(), reopened.noticeType).props.recovery.pending.length > 0);
});
test("unmount prevents late mutation state changes and retains durable unknown identity", async () => {
  let resolve; const h = harness({}, (url, init) => url === "/api/sales-fulfillment" && init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined); form(await prepare(h)).props.onSubmit(event()); const body = posts(h)[0].body; h.unmount(); resolve(ok(resultFor(body))); await tick(); assert.equal(h.lateSets, 0); assert.equal(h.storage.length, 1);
});
test("receipt and read guards fail closed for missing proof, wrong actor, negative/changed scope and broken consume target", async () => {
  const h = harness(); const tree = await prepare(h); form(tree).props.onSubmit(event()); await tick(); const payload = posts(h)[0].body;
  for (const mutate of [row => { delete row.replayed; }, row => { row.reservations[0].actorUserId = 8; }, row => { row.reservations[0].warehouseId = 99; }, row => { row.reservations[0].quantity = "999"; }]) { const row = resultFor(payload); mutate(row); assert.throws(() => h.api.checkedMutation(row, payload, { detail: orderDetail }, 9)); }
  assert.throws(() => h.api.checkedHeader({ ...basis, companyId: 6, reservation }, 5, 55)); assert.throws(() => h.api.checkedHeader({ ...basis, reservation: { ...reservation, remainingQuantity: "-1" } }, 5, 55));
  assert.throws(() => h.api.checkedEvents({ ...basis, reservationId: 55, page: 1, pageSize: 20, total: 1, lastEventId: 5, events: [{ id: 5, reservationId: 55, eventType: "consume", quantity: "1", createdAt: "2026", createdBy: "x", reason: "r", releasedQuantityAfter: "0", consumedQuantityAfter: "1", remainingQuantityAfter: "3", inventoryDocumentId: null }] }, 5, 55, 1, 20));
});

test("source navigation false retains detail; accepted navigation closes and notifies MDI", async () => {
  let accepted = false, target;
  const h = harness({ onOpenSource: value => { target = value; return accepted; } }, undefined, "ReservationsWorkspace");
  let tree = await settle(h); find(tree, h.tableType).props.columns[0].render(reservation).props.onClick(); tree = h.draw(); h.flush();
  const detail = nodes(tree).find(node => node.type?.name === "ReservationDetails"); assert.ok(detail); detail.props.onOpenSource({ module: "sales-fulfillment", id: 10 });
  assert.ok(nodes(h.draw()).some(node => node.type?.name === "ReservationDetails")); assert.equal(h.navigation.length, 0); assert.match(words(h.draw()), /目标窗口当前无法打开/);
  accepted = true; detail.props.onOpenSource({ module: "inventory-documents", id: 93 }); assert.equal(h.navigation.length, 1); assert.equal(target.id, 93); assert.ok(!nodes(h.draw()).some(node => node.type?.name === "ReservationDetails"));
});
test("target request reopens same reservation but does not discard a live edit or accept unmounted actions", async () => {
  const h = harness({ selectedReservationId: 55, targetRequestKey: 1 }, undefined, "ReservationsWorkspace"); let tree = await settle(h); let detail = nodes(tree).find(node => node.type?.name === "ReservationDetails"); assert.ok(detail); detail.props.onClose(); tree = h.draw(); h.flush(); assert.ok(!nodes(tree).some(node => node.type?.name === "ReservationDetails"));
  h.draw({ targetRequestKey: 2 }); h.flush(); tree = h.draw(); h.flush(); detail = nodes(tree).find(node => node.type?.name === "ReservationDetails"); assert.ok(detail); detail.props.onRelease(); tree = h.draw(); h.flush(); assert.ok(nodes(tree).some(node => node.type?.name === "ReservationMutationDialog"));
  h.draw({ selectedReservationId: 56, targetRequestKey: 3 }); h.flush(); tree = h.draw(); h.flush(); assert.ok(nodes(tree).some(node => node.type?.name === "ReservationMutationDialog" && node.props.sourceId === 55)); assert.match(words(tree), /保留原输入/);
  h.unmount(); detail.props.onRelease(); assert.equal(h.lateSets, 0);
});
test("order picker and event source callbacks from a stale or unmounted query are inert", async () => {
  let chosen = 0, navigated = 0; const picker = harness({ onChoose() { chosen++; } }, undefined, "OrderPicker"); let tree = await settle(picker); const oldChoose = button(tree, "选择并读取最新库存").props.onClick;
  change(field(tree, "搜索销售订单"), "other"); tree = picker.draw(); find(tree, "form").props.onSubmit(event()); picker.draw(); picker.flush(); oldChoose(); assert.equal(chosen, 0);
  const details = harness({ onOpenSource() { navigated++; } }, undefined, "ReservationDetails"); tree = await settle(details, 5); const oldNavigate = button(tree, "查看来源销售订单").props.onClick; details.unmount(); oldNavigate(); assert.equal(navigated, 0);
});
test("25 event rows paginate independently and retain whole-history cumulative values", async () => {
  const row = { ...reservation, quantity: "10.000000", releasedQuantity: "2.500000", remainingQuantity: "7.500000", status: "partial", eventCount: 25, lastEventId: 125 };
  const h = harness({ reservation: row }, url => {
    if (!url.includes("section=events")) return; const params = new URL(url, "http://localhost").searchParams, page = Number(params.get("page")), pageSize = Number(params.get("pageSize"));
    const events = Array.from({ length: 25 }, (_, i) => ({ id: 101 + i, reservationId: 55, eventType: "release", quantity: "0.100000", releasedQuantityAfter: model.reservationQuantityString(BigInt(i + 1) * BigInt(100000)), consumedQuantityAfter: "0.000000", remainingQuantityAfter: model.reservationQuantityString(BigInt(10000000) - BigInt(i + 1) * BigInt(100000)), reason: `释放${i + 1}`, requestId: `release-${i}`, createdById: 9, createdBy: "合成员工", createdAt: "2026-01-03T00:00:00Z", shipmentId: null, shipmentLineId: null, inventoryDocumentId: null, inventoryDocumentLineId: null, movementId: null, documentNumber: null, shipmentBusinessDate: null }));
    return ok({ ...basis, reservationId: 55, lastEventId: 125, total: 25, page, pageSize, events: events.slice((page - 1) * pageSize, page * pageSize) });
  }, "ReservationDetails");
  let tree = await settle(h, 5); assert.equal(nodes(tree).filter(node => node.type === "tr").length, 21); nodes(tree).find(node => node.type?.name === "Pager").props.onPage(2); tree = await settle(h, 4); assert.equal(nodes(tree).filter(node => node.type === "tr").length, 6); assert.match(words(tree), /2\.100000/); assert.match(words(tree), /7\.500000/); assert.match(h.calls.at(-1).url, /page=2/);
});
test("parent write controls synchronously respect active child busy and prevent replacing a pending modal", async () => {
  const h = harness({}, undefined, "ReservationsWorkspace"); let tree = await settle(h); button(tree, "新增预占").props.onClick(); tree = h.draw(); h.flush(); const picker = nodes(tree).find(node => node.type?.name === "OrderPicker"); picker.props.onChoose(10); tree = h.draw(); h.flush(); const mutation = nodes(tree).find(node => node.type?.name === "ReservationMutationDialog");
  mutation.props.onBusy(true); picker.props.onChoose(11); mutation.props.onClose(); tree = h.draw(); assert.equal(nodes(tree).find(node => node.type?.name === "ReservationMutationDialog").props.sourceId, 10);
});

test("new order deep link closes a previous readonly detail and clears unrelated query/status/page", async () => {
  const h = harness({ selectedReservationId: 55, targetRequestKey: 1 }, undefined, "ReservationsWorkspace"); let tree = await settle(h);
  assert.equal(nodes(tree).find(node => node.type?.name === "ReservationDetails").props.reservationId, 55);
  change(field(tree, "搜索预占"), "旧关键词"); tree = h.draw(); h.flush(); find(tree, "form").props.onSubmit(event()); change(field(tree, "预占状态"), "released"); nodes(tree).find(node => node.type?.name === "Pager").props.onPage(4); h.draw(); h.flush();
  h.draw({ selectedReservationId: undefined, selectedOrderId: 11, targetRequestKey: 2 }); h.flush(); tree = h.draw(); h.flush();
  assert.ok(!nodes(tree).some(node => ["ReservationDetails", "OrderPicker"].includes(node.type?.name))); assert.match(words(tree), /清除订单范围 #11/); assert.equal(field(tree, "搜索预占").props.value, ""); assert.equal(field(tree, "预占状态").props.value, ""); assert.equal(nodes(tree).find(node => node.type?.name === "Pager").props.page, 1);
  const query = new URL(h.calls.at(-1).url, "http://localhost").searchParams; assert.equal(query.get("q"), ""); assert.equal(query.get("status"), ""); assert.equal(query.get("orderId"), "11"); assert.equal(query.get("page"), "1"); assert.equal(h.navigation.length, 1);
});
test("new order deep link dismisses readonly order picker, while exact reservation target takes priority", async () => {
  const h = harness({}, undefined, "ReservationsWorkspace"); let tree = await settle(h); button(tree, "新增预占").props.onClick(); tree = h.draw(); h.flush(); assert.ok(nodes(tree).some(node => node.type?.name === "OrderPicker"));
  h.draw({ selectedOrderId: 11, targetRequestKey: 2 }); h.flush(); tree = h.draw(); h.flush(); assert.ok(!nodes(tree).some(node => node.type?.name === "OrderPicker")); assert.match(words(tree), /清除订单范围 #11/);
  h.draw({ selectedReservationId: 55, selectedOrderId: 12, targetRequestKey: 3 }); h.flush(); tree = h.draw(); h.flush(); assert.equal(nodes(tree).find(node => node.type?.name === "ReservationDetails").props.reservationId, 55); assert.match(words(tree), /清除订单范围 #11/);
});
test("incoming order deep link cannot replace existing reserve/release draft or pending operation", async () => {
  for (const mode of ["reserve", "release"]) {
    const h = harness({ selectedOrderId: 10 }, undefined, "ReservationsWorkspace"); let tree = await settle(h);
    if (mode === "reserve") button(tree, "为此订单预占").props.onClick();
    else { find(tree, h.tableType).props.columns.at(-1).render(reservation).props.children.at(-1).props.onClick(); }
    tree = h.draw(); h.flush(); const original = nodes(tree).find(node => node.type?.name === "ReservationMutationDialog"); assert.equal(original.props.mode, mode); original.props.onBusy(mode === "release");
    h.draw({ selectedOrderId: 11, targetRequestKey: 2 }); h.flush(); tree = h.draw(); h.flush(); const kept = nodes(tree).find(node => node.type?.name === "ReservationMutationDialog"); assert.equal(kept.props.sourceId, original.props.sourceId); assert.equal(kept.props.mode, mode); assert.match(words(tree), /清除订单范围 #10/); assert.match(words(tree), /保留原输入/);
  }
});
