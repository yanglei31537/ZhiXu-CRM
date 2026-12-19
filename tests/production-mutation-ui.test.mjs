import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const navigationSource = await readFile(new URL("../lib/inventory-source-navigation.ts", import.meta.url), "utf8");
const source = await readFile(new URL("../app/components/ProductionPage.tsx", import.meta.url), "utf8");
const guardSource = await readFile(new URL("../app/components/useDialogDismissGuard.ts", import.meta.url), "utf8");
const compile = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const dates = {}, math = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: dates, Date, Intl });
vm.runInNewContext(compile(await readFile(new URL("../lib/production-ui.ts", import.meta.url), "utf8")), { exports: math, require: () => dates });
const options = { products: [{ id: 100, code: "FG", name: "成品", unit: "件", specification: "" }, { id: 101, code: "RM", name: "原料", unit: "kg", specification: "" }], warehouses: [{ id: 2, code: "W1", name: "原料仓", batchManaged: true }, { id: 3, code: "W2", name: "成品仓", batchManaged: true }] };
const bom = { id: 1, productId: 100, productCode: "FG", productName: "成品", unit: "件", version: 1, revision: 1, outputQuantity: "1", notes: "原配方", status: "active", createdBy: "管理", createdAt: "2026-01-01", archiveReason: "", lines: [{ id: 7, lineNumber: 1, productId: 101, productCode: "RM", productName: "原料", unit: "kg", quantity: "2" }] };
const work = { id: 10, workOrderNumber: "WO-10", bomId: 1, bomVersion: 1, productId: 100, productCode: "FG", productName: "成品", unit: "件", quantity: "5", bomOutputQuantity: "1", sourceWarehouseId: 2, sourceWarehouseName: "原料仓", sourceBatchManaged: true, targetWarehouseId: 3, targetWarehouseName: "成品仓", targetBatchManaged: true, plannedDate: "2026-01-01", notes: "生产备注", status: "draft", revision: 1, cancelReason: "", createdBy: "管理", approvedBy: null, createdAt: "2026-01-01", materialCost: "0", workInProgressCost: "0", lines: [{ id: 8, bomLineId: 7, lineNumber: 1, productId: 101, productCode: "RM", productName: "原料", unit: "kg", bomQuantity: "2", requiredQuantity: "10" }], issue: null, completion: null };
const stock = [{ warehouseId: 2, productId: 101, batchNumber: "B1", quantityOnHand: "25", quantityReserved: "5", availableQuantity: "20", averageCost: "2" }];
const issued = { ...work, status: "issued", revision: 3, materialCost: "20", workInProgressCost: "20", issue: { id: 11, documentNumber: "MI-11", inventoryDocumentId: 12, businessDate: "2026-01-01", materialCost: "20", createdBy: "管理", lines: [{ id: 31, inventoryDocumentLineId: 32, movementId: 33, workOrderLineId: 8, productId: 101, batchNumber: "B1", quantity: "10", unitCost: "2", materialCost: "20" }] } };
const completed = { ...issued, status: "completed", revision: 4, workInProgressCost: "0", completion: { id: 20, documentNumber: "MO-20", inventoryDocumentId: 21, businessDate: "2026-01-02", materialCost: "20", createdBy: "管理", batchNumber: "F1", quantity: "5", unitCost: "4", capitalizedCost: "20", roundingDifference: "0" } };
const returned = { ...issued, status: "returned", revision: 4, returnedMaterialCost: "20", workInProgressCost: "0", materialReturn: {
  id: 51, sourceIssueId: 11, inventoryDocumentId: 52, documentNumber: "MR-51", businessDate: "2026-01-02", reason: "计划终止全数退料", confirmAllUnused: true, materialCost: "20", valuationRoundingDifference: "0", createdBy: "管理", createdAt: "2026-01-02T03:04:05Z",
  lines: [{ id: 61, issueLineId: 31, workOrderLineId: 8, productId: 101, productCode: "RM", productName: "原料", unit: "kg", batchNumber: "B1", quantity: "10", unitCost: "2", materialCost: "20", sourceInventoryDocumentId: 12, sourceInventoryDocumentLineId: 32, sourceMovementId: 33, inventoryDocumentLineId: 62, movementId: 63, balanceQuantityBefore: "25", balanceQuantityAfter: "35", averageCostBefore: "2", averageCostAfter: "2", valuationRoundingDifference: "0" }],
} };
const listing = { workOrders: [work], total: 1, page: 1, pageSize: 20, boms: [bom], options };
const permissions = ["inventory.read", "products.read", "products.write", "inventory.write", "inventory.approve", "records.correct"];
const ok = value => ({ ok: true, status: 200, json: async () => value });
const fail = (status = 400) => ({ ok: false, status, json: async () => ({ error: "请核对生产字段", code: "production_invalid" }) });
const tick = () => new Promise(resolve => setImmediate(resolve));
const event = () => ({ preventDefault() {}, currentTarget: {} });
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.type?.name === "ErrorBox" ? node.props.error : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate = () => true) => { const result = nodes(tree).find(node => node.type === type && predicate(node.props)); assert.ok(result, `missing ${typeof type === "string" ? type : type.name}`); return result; };
const button = (tree, label) => find(tree, "button", props => words(props.children) === label);
const named = (tree, name) => { const result = nodes(tree).find(node => node.type?.name === name); assert.ok(result, `missing ${name}`); return result; };
const field = (tree, label) => { const result = nodes(tree).find(node => node.type?.name === "Field" && node.props.label === label); assert.ok(result, `missing field ${label}`); return result.props.children; };
const change = (node, value) => node.props.onChange({ target: { value } });

function harness(component = "ProductionWorkspace", props = {}, override) {
  const slots = [], pending = [], timers = new Map(), calls = [], navigationEvents = [], confirmReplies = [], confirmations = []; let cursor = 0, timerId = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !same(previous.deps, deps)) pending.push(() => { previous?.cleanup?.(); slots[index] = { deps, effect: true, cleanup: effect() }; }); },
    useCallback(callback, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, callback }; return slots[index].callback; },
  };
  const navigation = {}; vm.runInNewContext(compile(navigationSource), { exports: navigation });
  const guard = {}; vm.runInNewContext(compile(guardSource), { exports: guard, require: () => react, window: { confirm(message) { confirmations.push(message); return confirmReplies.shift() ?? false; } } });
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/business-date": dates, "../../lib/production-ui": math, "../../lib/inventory-source-navigation": navigation,
    "./ProductionPage.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) }, "./BusinessFields": { BusinessFields: () => null, BusinessValues: () => null, businessFieldPayload: form => form?.businessFields ? {businessFields:form.businessFields} : {} }, "./ConfigurableDataTable": { default: Symbol("table") }, "./ModalLayer": { default: Symbol("portal"), notifyWorkspaceNavigation() { navigationEvents.push("navigate"); } },
    "./useDialogDismissGuard": guard, "./GuardedModalLayer": { notifyWorkspaceFormSaved(form) { form.saved = (form.saved ?? 0) + 1; } },
  };
  const exports = {};
  vm.runInNewContext(compile(source) + "\nexports.test={ProductionPage,ProductionWorkspace,BomForm,WorkOrderForm,WorkAction,ArchiveBom,useMutation,checkedMutation,checkedWorkOrder,Footer,ReadOnlyTable,ProductionHistory,SnapshotView,MaterialReturnRecord,Modal,productionTime};", { exports, Date, Intl, Error, AbortController, AbortSignal, URLSearchParams, queueMicrotask, crypto: webcrypto,
    fetch: async (url, init) => { calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null }); if (override) { const result = override(url, init, calls); if (result !== undefined) return await result; } return ok(url.includes("&bomId=") ? { bom } : url.includes("&id=") ? { workOrder: work, stock } : listing); },
    window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; } }, clearTimeout: id => timers.delete(id),
    require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; },
  });
  return { calls, navigationEvents, confirmReplies, confirmations, exports: exports.test, tableType: dependencies["./ConfigurableDataTable"].default,
    draw(extra = {}) { cursor = 0; return exports.test[component]({ companyId: 5, permissions, ...props, ...extra }); },
    flushEffects() { pending.splice(0).forEach(effect => effect()); }, runTimers() { const jobs = [...timers.values()]; timers.clear(); jobs.forEach(job => job()); }, unmount() { slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); },
  };
}
const posts = h => h.calls.filter(call => call.body);
test("production source target reopens the same work order only for a new request and ignores stale details", async () => {
  let late; const h = harness("ProductionWorkspace", {}, (url) => url.includes("&id=11") ? new Promise(resolve => { late = resolve; }) : undefined);
  await mount(h); h.draw({ targetId: 11, targetRequestKey: 1 }); h.flushEffects(); await tick();
  h.draw({ targetId: 10, targetRequestKey: 2 }); h.flushEffects(); await tick(); let tree = h.draw({ targetId: 10, targetRequestKey: 2 });
  assert.match(named(tree, "Modal").props.title, /WO-10/); late(ok({ workOrder: { ...work, id: 11, workOrderNumber: "WO-OLD" }, stock })); await tick();
  tree = h.draw({ targetId: 10, targetRequestKey: 2 }); assert.match(named(tree, "Modal").props.title, /WO-10/);
  named(tree, "Modal").props.onClose(); h.draw({ targetId: 10, targetRequestKey: 2 }); h.flushEffects(); await tick();
  const before = h.calls.filter(call => call.url.includes("&id=10")).length;
  h.draw({ targetId: 10, targetRequestKey: 3 }); h.flushEffects(); await tick(); assert.equal(h.calls.filter(call => call.url.includes("&id=10")).length, before + 1);
});

test("production source navigation queues behind an unsaved BOM form without changing or submitting it", async () => {
  const h = harness(); let tree = await mount(h); button(tree, "BOM 版本").props.onClick(); tree = h.draw(); button(tree, "新建 BOM").props.onClick();
  h.draw({ targetId: 10, targetRequestKey: "queued" }); h.flushEffects(); await tick(); tree = h.draw({ targetId: 10, targetRequestKey: "queued" });
  assert.ok(named(tree, "BomForm")); assert.match(words(tree), /当前表单保留/); assert.equal(posts(h).length, 0);
  named(tree, "BomForm").props.onClose(); h.draw({ targetId: 10, targetRequestKey: "queued" }); h.flushEffects(); await tick(); tree = h.draw({ targetId: 10, targetRequestKey: "queued" });
  assert.match(named(tree, "Modal").props.title, /WO-10/); assert.equal(posts(h).length, 0);
});

test("production display timestamps use Beijing time while invalid values never fabricate a time", () => {
  const h = harness(); assert.equal(h.exports.productionTime("2026-11-06T13:31:00Z"), "2026/11/06 21:31:00");
  assert.equal(h.exports.productionTime("2026-11-06T21:31:00+08:00"), "2026/11/06 21:31:00");
  assert.equal(h.exports.productionTime("bad"), "—"); assert.match(source, /创建时间（北京时间）/); assert.match(source, /时间（北京时间）/);
});
async function mount(h) { h.draw(); h.flushEffects(); h.runTimers(); await tick(); return h.draw(); }
function spec(action) {
  if (action === "create_bom") return { component: "BomForm", props: { options, seed: bom }, result: { bom } };
  if (action === "archive_bom") return { component: "ArchiveBom", props: { bom }, result: { bom: { ...bom, revision: 2, status: "archived" } } };
  if (action === "create_work_order") return { component: "WorkOrderForm", props: { options, boms: [bom], initialBomId: 1 }, result: { workOrder: work } };
  const start = action === "issue" ? { ...work, status: "approved", revision: 2 } : action === "complete" ? issued : work;
  return { component: "WorkAction", props: { action, detail: { workOrder: start, stock } }, result: { workOrder: action === "issue" ? issued : action === "complete" ? completed : { ...work, revision: 2, status: action === "approve" ? "approved" : "cancelled" } } };
}
function prepare(h, action) {
  let tree = h.draw(); h.flushEffects();
  if (action === "archive_bom") change(field(tree, "归档原因 *"), "配方停止使用");
  if (action === "create_work_order") { change(field(tree, "原料出库仓 *"), "2"); change(field(tree, "成品入库仓 *"), "3"); change(field(tree, "生产数量 *（件）"), "5"); change(field(tree, "计划日期 *"), work.plannedDate); }
  if (action === "cancel") change(field(tree, "取消原因 *"), "客户取消生产");
  if (action === "complete") change(field(tree, "成品批次 *"), "F1");
  if (action === "issue") change(find(tree, "select", props => props["aria-label"] === "RM库存批次"), JSON.stringify([2, 101, "B1"]));
  return h.draw();
}
for (const action of ["create_bom", "create_work_order", "approve"]) {
  test(action + " submits scoped business fields only when creating the document", async () => {
    const setup = spec(action);
    const h = harness(setup.component, { ...setup.props, onClose() {}, onSaved() {} }, (_url, init) => init?.method === "POST" ? ok({ ...setup.result, replayed:false }) : undefined);
    const tree = prepare(h,action);
    const submitted = event(); submitted.currentTarget.businessFields = { code: "隔离测试", grade: 0 };
    find(tree,"form").props.onSubmit(submitted); await tick();
    const [post] = posts(h);
    assert.equal(post.body.action,action);
    assert.deepEqual(post.body.businessFields,action === "approve" ? undefined : submitted.currentTarget.businessFields);
  });
}

function prepareReturn(h) {
  let tree = h.draw(); h.flushEffects();
  change(field(tree, "退料日期 *"), returned.materialReturn.businessDate); change(field(tree, "退料并终止原因 *"), returned.materialReturn.reason);
  find(tree, "input", props => props.type === "checkbox").props.onChange({ target: { checked: true } }); return h.draw();
}
const returnProps = { action: "return_all_and_close", detail: { workOrder: issued, stock }, onClose() {}, onSaved() {} };

test("return-all action is visible only on issued orders with all five permissions and opens without posting", async () => {
  for (const entity of [work, { ...work, status: "approved" }, issued, completed, returned, { ...work, status: "cancelled" }]) {
    const h = harness("ProductionWorkspace", {}, url => url.includes("&id=") ? ok({ workOrder: entity, stock }) : undefined); let tree = await mount(h);
    find(tree, h.tableType).props.columns[0].render(entity).props.onClick(); await tick(); tree = h.draw();
    const action = nodes(tree).find(node => node.type === "button" && words(node.props.children) === "全部退料并终止"); assert.equal(Boolean(action), entity.status === "issued");
    if (action) { action.props.onClick(); await tick(); tree = h.draw(); assert.equal(named(tree, "WorkAction").props.action, "return_all_and_close"); }
    assert.equal(posts(h).length, 0);
  }
  for (const omitted of ["inventory.read", "products.read", "inventory.write", "inventory.approve", "records.correct"]) {
    const h = harness("ProductionWorkspace", { permissions: permissions.filter(item => item !== omitted) }, url => url.includes("&id=") ? ok({ workOrder: issued, stock }) : undefined); let tree = await mount(h);
    if (!["inventory.read", "products.read"].includes(omitted)) { find(tree, h.tableType).props.columns[0].render(issued).props.onClick(); await tick(); tree = h.draw(); }
    assert.ok(!nodes(tree).some(node => node.type === "button" && words(node.props.children) === "全部退料并终止"), omitted);
  }
});

test("return form keeps exact original issue quantities, batch and costs read-only; requires date, reason and physical confirmation", async () => {
  const h = harness("WorkAction", returnProps); let tree = h.draw(); h.flushEffects();
  assert.match(words(tree), /全部原料尚未消耗.*不能用来处理部分消耗.*终止后不能重开/);
  const preview = named(tree, "ReadOnlyTable"); assert.equal(preview.props.label, "全量退料预览"); assert.equal(preview.props.rows[0].quantity, "10"); assert.match(words(preview.props.renderRow(preview.props.rows[0])), /RM.*原料.*B1.*10.*kg.*2.00.*20.00/);
  assert.ok(!nodes(tree).some(node => node.type === "input" && node.props.inputMode === "decimal"));
  find(tree, "form").props.onSubmit(event()); await tick(); tree = h.draw(); assert.equal(posts(h).length, 0);
  assert.match(nodes(tree).find(node => node.type?.name === "Field" && node.props.label === "退料并终止原因 *").props.error, /4–500/); assert.match(words(tree), /请先核实全部原料未消耗/);
  for (const [label, value] of [["退料日期 *", "2025-12-31"], ["退料日期 *", "2099-01-01"], ["退料日期 *", "2026-02-30"], ["退料并终止原因 *", "不足字"], ["退料并终止原因 *", "字".repeat(501)]]) {
    tree = prepareReturn(h); change(field(tree, label), value); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.ok(nodes(h.draw()).some(node => node.type?.name === "Field" && node.props.error));
  }
});

test("return real handler posts only immutable identity/date/reason/confirmation, synchronously locks duplicates and confirms terminal result", async () => {
  let resolve; const saved = [], h = harness("WorkAction", { ...returnProps, onSaved: value => saved.push(value) }, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  let tree = prepareReturn(h); const submit = find(tree, "form").props.onSubmit, e = event(); submit(e); submit(event()); assert.equal(posts(h).length, 1);
  const body = posts(h)[0].body; assert.deepEqual(Object.keys(body).sort(), ["action", "businessDate", "companyId", "confirmAllUnused", "id", "reason", "requestId", "revision"].sort()); assert.equal(body.confirmAllUnused, true); assert.equal(body.revision, 3); assert.equal(body.id, 10);
  tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(e.currentTarget.saved, undefined);
  resolve(ok({ workOrder: returned, replayed: false })); await tick(); assert.equal(saved.length, 1); assert.equal(saved[0].workOrder.status, "returned"); assert.equal(e.currentTarget.saved, 1);
  submit(event()); await tick(); assert.equal(posts(h).length, 1);
});

const brokenReturn = {
  "wrong-state": order => { order.status = "completed"; }, "nonzero-wip": order => { order.workInProgressCost = "0.000000000001"; },
  "missing-return": order => { order.materialReturn = null; }, "false-confirmation": order => { order.materialReturn.confirmAllUnused = false; },
  "wrong-original": order => { order.materialReturn.sourceIssueId = 99; }, "wrong-source-document": order => { order.materialReturn.lines[0].sourceInventoryDocumentId = 99; },
  "wrong-source-movement": order => { order.materialReturn.lines[0].sourceMovementId = 99; }, "missing-source-line-id": order => { delete order.issue.lines[0].id; },
  "wrong-quantity": order => { order.materialReturn.lines[0].quantity = "9"; }, "wrong-batch": order => { order.materialReturn.lines[0].batchNumber = "B2"; },
  "wrong-cost": order => { order.materialReturn.lines[0].unitCost = "2.000001"; }, "wrong-returned-total": order => { order.returnedMaterialCost = "19"; },
  "wrong-rounding-total": order => { order.materialReturn.valuationRoundingDifference = "0.000000000001"; }, "wrong-date": order => { order.materialReturn.businessDate = "2026-01-03"; },
  "wrong-reason": order => { order.materialReturn.reason = "另一退料原因"; }, "missing-actor": order => { order.materialReturn.createdBy = ""; },
  "wrong-balance-delta": order => { order.materialReturn.lines[0].balanceQuantityAfter = "34"; }, "same-document-as-issue": order => { order.materialReturn.inventoryDocumentId = 12; },
};
for (const [name, breakReceipt] of Object.entries(brokenReturn)) test(`return ${name}: malformed 200 is uncertain, later 409 cannot unfreeze it, final retry uses original request`, async () => {
  const malformed = structuredClone(returned); breakReceipt(malformed); let attempts = 0; const saved = [];
  const h = harness("WorkAction", { ...returnProps, onSaved: value => saved.push(value) }, (_url, init) => init?.method === "POST" ? (++attempts === 1 ? ok({ workOrder: malformed, replayed: false }) : attempts === 2 ? fail(409) : ok({ workOrder: returned, replayed: true })) : undefined);
  let tree = prepareReturn(h); const oldReason = field(tree, "退料并终止原因 *"); find(tree, "form").props.onSubmit(event()); await tick(); tree = h.draw(); assert.equal(saved.length, 0); assert.equal(named(tree, "Footer").props.uncertain, true); assert.equal(named(tree, "Modal").props.busy, true);
  find(tree, "form").props.onSubmit(event()); await tick(); tree = h.draw(); assert.equal(named(tree, "Footer").props.uncertain, true); assert.equal(find(tree, "fieldset").props.disabled, true);
  change(oldReason, "不能让迟到输入改变原退料请求"); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(saved.length, 1); assert.equal(posts(h).length, 3); assert.deepEqual(posts(h)[0].body, posts(h)[1].body); assert.deepEqual(posts(h)[0].body, posts(h)[2].body);
});

for (const failure of ["network", "empty", "missing-replay", "invalid-json"]) test(`return ${failure} then permission error keeps original request locked, including synchronous retry duplicates`, async () => {
  let attempts = 0; const h = harness("WorkAction", returnProps, (_url, init) => {
    if (init?.method !== "POST") return;
    if (++attempts === 1) { if (failure === "network") throw new Error("response lost"); if (failure === "empty") return ok({}); if (failure === "missing-replay") return ok({ workOrder: returned }); return { ok: true, status: 200, json: async () => { throw new Error("incomplete response"); } }; }
    return attempts === 2 ? fail(403) : ok({ workOrder: returned, replayed: true });
  });
  let tree = prepareReturn(h); find(tree, "form").props.onSubmit(event()); await tick(); tree = h.draw(); const retry = find(tree, "form").props.onSubmit; retry(event()); retry(event()); await tick(); tree = h.draw(); assert.equal(posts(h).length, 2); assert.equal(named(tree, "Modal").props.busy, true);
  find(tree, "form").props.onSubmit(event()); await tick(); assert.deepEqual(posts(h)[0].body, posts(h)[2].body);
});

test("production actual modal guard protects dirty cancellation/backdrop/Escape and busy or uncertain dialogs cannot close", () => {
  let closed = 0; const h = harness("Modal", { title: "退料确认", onClose() { closed++; }, children: null });
  let tree = h.draw(); const container = { contains: () => true }, input = { closest: selector => selector === "form" ? {} : null };
  tree.props.onChangeCapture({ currentTarget: container, target: input });
  const escape = () => ({ key: "Escape", preventDefault() {}, stopPropagation() {} }); tree.props.onKeyDown(escape()); assert.equal(closed, 0); assert.equal(h.confirmations.length, 1);
  function clickDismiss(buttonElement) {
    let stopped = false; const target = { closest: selector => selector === "[data-dialog-dismiss]" || selector === "button" ? {} : null };
    tree.props.onClickCapture({ currentTarget: container, target, preventDefault() { stopped = true; }, stopPropagation() { stopped = true; } }); if (!stopped) buttonElement.props.onClick();
  }
  clickDismiss(find(tree, "button", props => props.className === "modal-backdrop")); assert.equal(closed, 0); assert.equal(h.confirmations.length, 2);
  tree = h.draw({ busy: true }); assert.equal(tree.props["data-busy"], "true"); const before = h.confirmations.length;
  tree.props.onKeyDown(escape()); clickDismiss(find(tree, "button", props => props["aria-label"] === "关闭")); assert.equal(closed, 0); assert.equal(h.confirmations.length, before);
  assert.equal(find(tree, "button", props => props.className === "modal-backdrop").props.disabled, true);
  tree = h.draw({ busy: false }); h.confirmReplies.push(true); clickDismiss(find(tree, "button", props => props["aria-label"] === "关闭")); assert.equal(closed, 1);
  const footer = harness("Footer", { busy: false, uncertain: true, onClose() {}, text: "确认退料" }).draw(); assert.equal(button(footer, "返回").props.disabled, true); assert.equal(button(footer, "重试确认上次结果").props.disabled, false);
});

test("return verified success followed by failed refresh is not a failed transaction and cannot be repeated", async () => {
  let reject; const h = harness("WorkAction", { ...returnProps, onSaved: () => new Promise((_resolve, no) => { reject = no; }) }, (_url, init) => init?.method === "POST" ? ok({ workOrder: returned, replayed: false }) : undefined);
  let tree = prepareReturn(h), e = event(); find(tree, "form").props.onSubmit(e); await tick(); assert.equal(e.currentTarget.saved, 1); assert.equal(named(h.draw(), "Modal").props.busy, true);
  reject(new Error("dashboard refresh unavailable")); await tick(); tree = h.draw(); assert.match(words(tree), /业务已保存.*关联视图刷新失败/); find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 1);
});

test("return response after unmount cannot clean or populate a different company; permission changes remount the workspace", async () => {
  let resolve, saved = 0; const h = harness("WorkAction", { ...returnProps, onSaved() { saved++; } }, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  const tree = prepareReturn(h), e = event(); find(tree, "form").props.onSubmit(e); h.unmount(); resolve(ok({ workOrder: returned, replayed: false })); await tick(); assert.equal(saved, 0); assert.equal(e.currentTarget.saved, undefined);
  const scope = harness("ProductionPage"), first = scope.draw(), revoked = scope.draw({ permissions: permissions.filter(permission => permission !== "records.correct") }), changed = scope.draw({ companyId: 6 });
  assert.notEqual(first.key, revoked.key); assert.notEqual(first.key, changed.key); assert.equal(first.key, scope.draw({ permissions: [...permissions].reverse() }).key);
});

test("return zero and twelve-decimal valuation remain exact, and old issued history need not invent new source IDs", () => {
  const h = harness();
  for (const [quantity, cost, amount, before, after] of [["10", "0", "0", "0", "10"], ["0.000001", "0.000001", "0.000000000001", "0", "0.000001"]]) {
    const value = structuredClone(returned); value.materialCost = value.returnedMaterialCost = value.issue.materialCost = value.materialReturn.materialCost = amount;
    Object.assign(value.issue.lines[0], { quantity, unitCost: cost, materialCost: amount }); Object.assign(value.materialReturn.lines[0], { quantity, unitCost: cost, materialCost: amount, balanceQuantityBefore: before, balanceQuantityAfter: after, averageCostBefore: cost, averageCostAfter: cost });
    assert.equal(h.exports.checkedWorkOrder(value), value);
  }
  const old = structuredClone(issued); delete old.issue.lines[0].id; delete old.issue.lines[0].inventoryDocumentLineId; delete old.issue.lines[0].movementId;
  assert.equal(h.exports.checkedWorkOrder(old), old);
});

test("returned order keeps original issue, actual return document, terminal cost columns, filter and copy-only lifecycle", async () => {
  const calls = [], h = harness("ProductionWorkspace", { onOpenInventoryDocument: id => { assert.equal(h.navigationEvents.at(-1), "navigate"); assert.ok(!nodes(h.draw()).some(node => node.type?.name === "Modal")); calls.push(id); } }, url => url.includes("historyRevision=") ? ok({ workOrder: returned, versionSnapshot: returned }) : url.includes("&id=") ? ok({ workOrder: returned, stock }) : undefined);
  let tree = await mount(h); const columns = find(tree, h.tableType).props.columns; assert.equal(columns.find(column => column.key === "materialCost").render(returned), "¥20.00"); assert.equal(columns.find(column => column.key === "returnedMaterialCost").render(returned), "¥20.00"); assert.equal(columns.find(column => column.key === "workInProgressCost").render(returned), "¥0.00");
  change(find(tree, "select", props => props["aria-label"] === "业务状态"), "returned"); h.draw(); h.flushEffects(); h.runTimers(); await tick(); assert.ok(h.calls.some(call => call.url.includes("status=returned")));
  columns[0].render(returned).props.onClick(); await tick(); tree = h.draw(); assert.match(named(tree, "Modal").props.title, /已全部退料并终止/); assert.ok(button(tree, "MI-11"));
  assert.ok(!nodes(tree).some(node => node.type === "button" && ["全部退料并终止", "全部完工入库", "取消工单", "编辑待审核工单"].includes(words(node.props.children))));
  named(tree, "MaterialReturnRecord").props.onInventory(52); assert.deepEqual(calls, [52]);
  columns[0].render(returned).props.onClick(); await tick(); tree = h.draw(); named(tree, "ProductionHistory").props.onOpen(4); await tick(); tree = h.draw(); const snapshot = named(tree, "SnapshotView"); assert.equal(snapshot.props.snapshot.materialReturn.inventoryDocumentId, 52); snapshot.props.onInventory(52); assert.deepEqual(calls, [52, 52]);
  columns[0].render(returned).props.onClick(); await tick(); tree = h.draw(); button(tree, "复制为新工单").props.onClick(); assert.equal(named(h.draw(), "WorkOrderForm").props.mode, "copy"); assert.equal(named(h.draw(), "WorkOrderForm").props.seed.status, "returned"); assert.equal(posts(h).length, 0);
});

test("actual return record link uses new inventory document ID, never material-return/issue IDs", () => {
  const opened = [], h = harness("MaterialReturnRecord", { work: returned, onInventory: id => opened.push(id) }); const tree = h.draw(); button(tree, "MR-51").props.onClick(); assert.deepEqual(opened, [52]);
  const rows = named(tree, "ReadOnlyTable"); assert.equal(rows.props.rows[0].sourceMovementId, 33); assert.match(words(rows.props.renderRow(rows.props.rows[0])), /25.*35/); assert.ok(!nodes(tree).some(node => node.type === "input"));
});

test("copying returned order starts a new draft and never inherits return, issue or cost state", async () => {
  const h = harness("WorkOrderForm", { mode: "copy", seed: returned, boms: [bom], options, onClose() {}, onSaved() {} }, (_url, init) => init?.method === "POST" ? ok({ workOrder: { ...copiedWork, sourceWorkOrder: { ...copiedWork.sourceWorkOrder, revision: 4 } }, replayed: false }) : undefined);
  let tree = h.draw(); h.flushEffects(); assert.equal(field(tree, "计划日期 *").props.value, dates.businessToday()); change(field(tree, "编辑 / 复制原因 *"), "重新安排一批生产"); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); const body = posts(h)[0].body;
  assert.equal(body.action, "copy_work_order"); assert.equal(body.sourceRevision, 4); for (const key of ["materialReturn", "returnedMaterialCost", "workInProgressCost", "issue", "completion", "materialCost", "status", "id"]) assert.equal(body[key], undefined, key);
});

for (const action of ["create_bom", "archive_bom", "create_work_order", "approve", "issue", "complete", "cancel"]) test(`${action}: real form handlers lock synchronous duplicates, preserve the contract and clean only after confirmed success`, async () => {
  const setup = spec(action), saved = []; let resolve;
  const h = harness(setup.component, { ...setup.props, onClose() {}, onSaved: result => saved.push(result) }, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  let tree = prepare(h, action); const submit = find(tree, "form").props.onSubmit, submitted = event(); submit(submitted); submit(event()); assert.equal(posts(h).length, 1); assert.equal(posts(h)[0].body.action, action);
  tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(submitted.currentTarget.saved, undefined);
  resolve(ok({ ...setup.result, replayed: false })); await tick(); assert.equal(saved.length, 1); assert.equal(submitted.currentTarget.saved, 1);
  submit(event()); await tick(); assert.equal(posts(h).length, 1, "a held old submit handler cannot repeat a committed form");
});

for (const failure of ["network", "server", "timeout", "invalid-json", "empty-success", "missing-replayed", "wrong-id", "wrong-state", "incomplete-lines"]) test(`production ${failure} retains frozen original payload/key until retry confirms the result`, async () => {
  const setup = spec("approve"), saved = []; let attempts = 0;
  const h = harness(setup.component, { ...setup.props, onClose() {}, onSaved: result => saved.push(result) }, (_url, init) => {
    if (init?.method !== "POST") return;
    if (++attempts > 1) return ok({ ...setup.result, replayed: true });
    if (failure === "network") throw new Error("connection reset"); if (failure === "server") return fail(503); if (failure === "timeout") return fail(408);
    if (failure === "invalid-json") return { ok: true, status: 200, json: async () => { throw new Error("bad json"); } };
    if (failure === "empty-success") return ok({}); if (failure === "missing-replayed") return ok(setup.result);
    return ok({ ...setup.result, replayed: false, workOrder: { ...setup.result.workOrder, ...(failure === "wrong-id" ? { id: 999 } : failure === "wrong-state" ? { status: "cancelled" } : { lines: undefined }) } });
  });
  let tree = prepare(h, "approve"); find(tree, "form").props.onSubmit(event()); await tick(); tree = h.draw();
  assert.equal(saved.length, 0); assert.match(words(tree), /原内容和请求编号已锁定/); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(named(tree, "Footer").props.uncertain, true);
  find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 2); assert.deepEqual(posts(h)[1].body, posts(h)[0].body); assert.equal(saved[0].replayed, true);
});

test("known validation failures allow editing, while unchanged content retains the same request id", async () => {
  const h = harness("ArchiveBom", { bom, onClose() {}, onSaved() { assert.fail("known failure cannot save"); } }, (_url, init) => init?.method === "POST" ? fail(400) : undefined);
  let tree = prepare(h, "archive_bom"); find(tree, "form").props.onSubmit(event()); await tick(); tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, false); assert.equal(find(tree, "fieldset").props.disabled, false); assert.match(words(tree), /请核对生产字段/);
  find(tree, "form").props.onSubmit(event()); await tick(); tree = h.draw(); assert.equal(posts(h)[0].body.requestId, posts(h)[1].body.requestId);
  change(field(tree, "归档原因 *"), "新的归档原因"); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); assert.notEqual(posts(h)[1].body.requestId, posts(h)[2].body.requestId);
});

test("uncertain BOM creation retries frozen body even if a stale disabled-field handler changes local state", async () => {
  let attempts = 0; const h = harness("BomForm", { options, seed: bom, onClose() {}, onSaved() {} }, (_url, init) => init?.method === "POST" ? (++attempts === 1 ? fail(503) : ok({ bom, replayed: true })) : undefined);
  let tree = prepare(h, "create_bom"); const oldNotes = field(tree, "备注"); find(tree, "form").props.onSubmit(event()); await tick(); oldNotes.props.onChange({ target: { value: "迟到的输入不能改原请求" } }); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); assert.deepEqual(posts(h)[0].body, posts(h)[1].body);
});

test("successful production awaits onSaved and a rejected refresh never enables a second transaction", async () => {
  let reject; const h = harness("ArchiveBom", { bom, onClose() {}, onSaved: () => new Promise((_resolve, fail) => { reject = fail; }) }, (_url, init) => init?.method === "POST" ? ok({ bom: { ...bom, status: "archived", revision: 2 }, replayed: false }) : undefined);
  let tree = prepare(h, "archive_bom"), submitted = event(); find(tree, "form").props.onSubmit(submitted); await tick(); tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(submitted.currentTarget.saved, 1);
  reject(new Error("refresh failed")); await tick(); tree = h.draw(); assert.match(words(tree), /业务已保存.*关联视图刷新失败/); find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 1);
});

test("mutation resolving after company unmount cannot clean another form or call its parent's saved callback", async () => {
  let resolve, count = 0; const h = harness("ArchiveBom", { bom, onClose() {}, onSaved() { count++; } }, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  const tree = prepare(h, "archive_bom"), submitted = event(); find(tree, "form").props.onSubmit(submitted); h.unmount(); resolve(ok({ bom: { ...bom, status: "archived", revision: 2 }, replayed: false })); await tick(); assert.equal(count, 0); assert.equal(submitted.currentTarget.saved, undefined);
});

test("old work order detail cannot replace a newly opened unsaved form", async () => {
  let resolve; const h = harness("ProductionWorkspace", {}, url => url.includes("&id=") ? new Promise(done => { resolve = done; }) : undefined);
  let tree = await mount(h); const table = find(tree, h.tableType); table.props.columns[0].render(work).props.onClick(); tree = h.draw(); button(tree, "新建工单").props.onClick(); tree = h.draw(); assert.ok(named(tree, "WorkOrderForm"));
  resolve(ok({ workOrder: work, stock })); await tick(); assert.ok(named(h.draw(), "WorkOrderForm"));
});

test("close invalidates pending BOM/detail requests and company unmount cannot resurrect any dialog", async () => {
  for (const unmount of [false, true]) {
    let resolve; const h = harness("ProductionWorkspace", {}, url => url.includes("&bomId=") ? new Promise(done => { resolve = done; }) : undefined); let tree = await mount(h);
    find(tree, h.tableType).props.columns[0].render(work).props.onClick(); await tick(); tree = h.draw(); button(tree, "查看 BOM 版本").props.onClick(); tree = h.draw();
    if (unmount) h.unmount(); else named(tree, "Modal").props.onClose();
    resolve(ok({ bom })); await tick(); tree = h.draw(); assert.ok(!nodes(tree).some(node => node.type?.name === "Modal" && node.props.title.includes("BOM v")));
  }
});

test("latest read wins, wrong response identity is rejected, and malformed list never replaces known state", async () => {
  const resolvers = []; const h = harness("ProductionWorkspace", {}, url => url.includes("&id=") ? new Promise(resolve => resolvers.push(resolve)) : undefined); let tree = await mount(h), column = find(tree, h.tableType).props.columns[0];
  column.render(work).props.onClick(); column.render({ ...work, id: 11 }).props.onClick(); resolvers[1](ok({ workOrder: { ...work, id: 11, workOrderNumber: "WO-11" }, stock })); await tick(); resolvers[0](ok({ workOrder: work, stock })); await tick(); tree = h.draw(); assert.match(named(tree, "Modal").props.title, /WO-11/);
  named(tree, "Modal").props.onClose(); tree = h.draw(); find(tree, h.tableType).props.columns[0].render(work).props.onClick(); resolvers[2](ok({ workOrder: { ...work, id: 999 }, stock })); await tick(); assert.match(words(h.draw()), /工单详情或库存批次响应不一致/);
  const invalid = harness("ProductionWorkspace", {}, () => ok({})); assert.match(words(await mount(invalid)), /生产列表响应不完整/);
});

test("workspace saved callback preserves success and awaits both list and parent refresh failures", async () => {
  let gets = 0, refreshed = 0; const h = harness("ProductionWorkspace", { onChanged: async () => { refreshed++; throw new Error("parent refresh"); } }, url => !url.includes("&id=") && ++gets > 1 ? fail(500) : undefined);
  let tree = await mount(h); button(tree, "新建工单").props.onClick(); tree = h.draw(); await named(tree, "WorkOrderForm").props.onSaved({ workOrder: work, replayed: false }); tree = h.draw();
  assert.equal(refreshed, 1); assert.match(words(tree), /已保存.*刷新失败.*不要重复提交/); assert.ok(named(tree, "Modal").props.title.includes("WO-10")); assert.equal(posts(h).length, 0);
});

const sourceBom = { id: bom.id, revision: bom.revision, version: bom.version, productCode: bom.productCode, productName: bom.productName, action: "revise_bom" };
const revised = { ...bom, id: 2, version: 2, sourceBom };
const copiedWork = { ...work, id: 20, plannedDate: dates.businessToday(), workOrderNumber: "WO-20", sourceWorkOrder: { id: work.id, revision: work.revision, workOrderNumber: work.workOrderNumber } };

test("BOM revise opens the source outside option cap, requires a reason and explicitly names the active revision", async () => {
  const saved = [], h = harness("BomForm", { mode: "revise", seed: bom, boms: [bom], options: { ...options, products: [] }, onClose() {}, onSaved: value => saved.push(value) }, (_url, init) => init?.method === "POST" ? ok({ bom: revised, replayed: false }) : undefined);
  let tree = h.draw(); h.flushEffects(); assert.equal(posts(h).length, 0); assert.equal(field(tree, "成品 *").props.disabled, true); assert.match(words(tree), /明确替代启用版 v1/); assert.match(words(field(tree, "成品 *")), /FG · 成品/);
  find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.ok(nodes(h.draw()).find(node => node.type?.name === "Field" && node.props.error?.includes("至少 4")));
  change(field(h.draw(), "修订 / 复制原因 *"), "增加配方用量"); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); const body = posts(h)[0].body;
  assert.equal(body.action, "revise_bom"); assert.equal(body.sourceBomId, 1); assert.equal(body.sourceRevision, 1); assert.deepEqual(body.expectedActive, { id: 1, revision: 1 }); assert.equal(saved.length, 1); assert.deepEqual(body.lines, [{ productId: 101, quantity: "2" }]);
});

test("BOM copy target chooses its own expected active revision and cannot silently absorb a newer list response", async () => {
  const target = { ...bom, id: 9, productId: 102, productCode: "FG2", version: 3, revision: 4 }, moreOptions = { ...options, products: [...options.products, { id: 102, code: "FG2", name: "另一成品", unit: "套", specification: "" }] };
  const h = harness("BomForm", { mode: "copy", seed: bom, boms: [bom, target], options: moreOptions, onClose() {}, onSaved() {} }, (_url, init) => init?.method === "POST" ? fail(409) : undefined);
  let tree = h.draw(); h.flushEffects(); assert.equal(field(tree, "成品 *").props.disabled, false); change(field(tree, "成品 *"), "102"); change(field(tree, "修订 / 复制原因 *"), "复制另一款产品"); tree = h.draw({ boms: [bom, { ...target, revision: 8 }] }); find(tree, "form").props.onSubmit(event()); await tick();
  assert.equal(posts(h)[0].body.action, "copy_bom"); assert.equal(posts(h)[0].body.productId, 102); assert.deepEqual(posts(h)[0].body.expectedActive, { id: 9, revision: 4 }); assert.equal(named(h.draw(), "Footer").props.uncertain, false); assert.match(words(h.draw()), /请核对生产字段/);
});

test("create BOM refuses an existing active recipe instead of quietly replacing it", async () => {
  const h = harness("BomForm", { seed: bom, boms: [bom], options, onClose() {}, onSaved() {} }); let tree = h.draw(); h.flushEffects(); find(tree, "form").props.onSubmit(event()); await tick();
  assert.equal(posts(h).length, 0); assert.match(nodes(h.draw()).find(node => node.type?.name === "Field" && node.props.label === "成品 *").props.error, /已有启用版本/);
  const fresh = harness("BomForm", { seed: bom, options, onClose() {}, onSaved() {} }, (_url, init) => init?.method === "POST" ? fail(400) : undefined); tree = fresh.draw(); fresh.flushEffects(); find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(posts(fresh)[0].body.expectedActive, null);
});

test("BOM inactive references and changed units demand explicit replacement, not missing-option inference", async () => {
  const h = harness("BomForm", { mode: "copy", seed: { ...bom, lines: [{ ...bom.lines[0], currentProductUnit: "g" }] }, boms: [], options: { ...options, products: [{ ...options.products[1], unit: "g" }] }, onClose() {}, onSaved() {} }, (_url, init) => init?.method === "POST" ? fail(400) : undefined);
  let tree = h.draw(); h.flushEffects(); change(field(tree, "修订 / 复制原因 *"), "核对计量单位"); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.match(words(h.draw()), /单位已改变/);
  change(find(h.draw(), "select", props => props["aria-label"] === "第1行原料"), "101"); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 1);
  const inactive = harness("BomForm", { seed: { ...bom, productStatus: "inactive" }, options, onClose() {}, onSaved() {} }); tree = inactive.draw(); inactive.flushEffects(); find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(posts(inactive).length, 0);
});

test("draft editing preserves archived original BOM snapshot and exact quantities even outside all candidate lists", async () => {
  const h = harness("WorkOrderForm", { mode: "edit", seed: work, boms: [{ ...bom, status: "archived" }], options: { products: [], warehouses: [] }, onClose() {}, onSaved() {} }, (_url, init) => init?.method === "POST" ? ok({ workOrder: { ...work, quantity: "5.000001", revision: 2 }, replayed: false }) : undefined);
  let tree = h.draw(); h.flushEffects(); assert.match(words(field(tree, "成品 BOM 版本 *")), /原工单快照.*已归档/); assert.match(words(field(tree, "原料出库仓 *")), /原料仓/); assert.equal(field(tree, "计划日期 *").props.value, "2026-01-01");
  change(field(tree, "编辑 / 复制原因 *"), "核对生产日期"); change(field(tree, "生产数量 *（件）"), "5.000001"); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); const body = posts(h)[0].body;
  assert.equal(body.action, "update_work_order_draft"); assert.equal(body.id, 10); assert.equal(body.revision, 1); assert.equal(body.quantity, "5.000001"); assert.equal(body.bomId, 1); assert.equal(body.lines, undefined);
});

test("copying a completed work order resets date and never sends posting identity, costs, material lines or approval", async () => {
  const saved = [], h = harness("WorkOrderForm", { mode: "copy", seed: completed, boms: [bom], options, onClose() {}, onSaved: value => saved.push(value) }, (_url, init) => init?.method === "POST" ? ok({ workOrder: { ...copiedWork, sourceWorkOrder: { ...copiedWork.sourceWorkOrder, revision: 4 } }, replayed: false }) : undefined);
  let tree = h.draw(); h.flushEffects(); assert.equal(posts(h).length, 0); assert.equal(field(tree, "计划日期 *").props.value, dates.businessToday()); change(field(tree, "编辑 / 复制原因 *"), "补生产一批成品"); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); const body = posts(h)[0].body;
  assert.equal(body.action, "copy_work_order"); assert.equal(body.sourceOrderId, 10); assert.equal(body.sourceRevision, 4); assert.equal(saved.length, 1);
  for (const field of ["id", "revision", "status", "issue", "completion", "approvedBy", "materialCost", "workOrderNumber", "lines"]) assert.equal(body[field], undefined, field);
});

test("work form rejects copying archived BOM, editing a posted order, inactive stock references and unit changes", async () => {
  for (const scenario of [{ mode: "copy", seed: work, boms: [] }, { mode: "edit", seed: issued, boms: [bom] }, { mode: "edit", seed: { ...work, sourceWarehouseStatus: "inactive" }, boms: [bom] }, { mode: "edit", seed: { ...work, lines: [{ ...work.lines[0], currentProductUnit: "g" }] }, boms: [bom] }]) {
    const h = harness("WorkOrderForm", { ...scenario, options, onClose() {}, onSaved() {} }); let tree = h.draw(); h.flushEffects(); change(field(tree, "编辑 / 复制原因 *"), "确认调整计划"); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); assert.equal(posts(h).length, 0); assert.ok(nodes(h.draw()).some(node => node.type?.name === "Field" && node.props.error));
  }
});

for (const action of ["revise_bom", "copy_bom", "update_work_order_draft", "copy_work_order"]) test(`${action}: unknown result freezes same key and original full payload; success includes immutable source`, async () => {
  const isBom = action.endsWith("_bom"), isCopy = action.startsWith("copy_"), saved = []; let attempts = 0;
  const h = harness(isBom ? "BomForm" : "WorkOrderForm", { mode: isCopy ? "copy" : isBom ? "revise" : "edit", seed: isBom ? bom : work, boms: [bom], options, onClose() {}, onSaved: value => saved.push(value) }, (_url, init) => {
    if (init?.method !== "POST") return; if (++attempts === 1) throw new Error("response lost");
    return ok({ ...(isBom ? { bom: revised } : { workOrder: isCopy ? copiedWork : { ...work, revision: 2 } }), replayed: true });
  });
  let tree = h.draw(); h.flushEffects(); change(field(tree, isBom ? "修订 / 复制原因 *" : "编辑 / 复制原因 *"), "计划调整原因"); tree = h.draw(); const submit = find(tree, "form").props.onSubmit; submit(event()); submit(event()); await tick(); assert.equal(posts(h).length, 1);
  tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); change(field(tree, "备注"), "迟到输入不能改变已发内容"); tree = h.draw(); find(tree, "form").props.onSubmit(event()); await tick(); assert.deepEqual(posts(h)[0].body, posts(h)[1].body); assert.equal(saved.length, 1); assert.equal(posts(h)[0].body.action, action);
});

test("new mutation receipt cannot claim success without correct source linkage", () => {
  const h = harness(); assert.throws(() => h.exports.checkedMutation({ bom: revised, replayed: false }, { action: "copy_bom", productId: 100, sourceBomId: 90, sourceRevision: 1 }), /来源版本/);
  assert.throws(() => h.exports.checkedMutation({ workOrder: copiedWork, replayed: false }, { action: "copy_work_order", bomId: 1, sourceWarehouseId: 2, targetWarehouseId: 3, sourceOrderId: 99, sourceRevision: 1 }), /来源版本/);
});

test("workspace draft edit/copy only opens local forms; permissions and posted status preserve allowed actions", async () => {
  for (const [entity, perms] of [[work, permissions], [issued, permissions], [work, ["inventory.read", "products.read"]]]) {
    const h = harness("ProductionWorkspace", { permissions: perms }, url => url.includes("&id=") ? ok({ workOrder: entity, stock }) : undefined); let tree = await mount(h); find(tree, h.tableType).props.columns[0].render(work).props.onClick(); await tick(); tree = h.draw();
    const actions = nodes(tree).filter(node => node.type === "button").map(node => words(node.props.children)); assert.equal(actions.includes("编辑待审核工单"), entity.status === "draft" && perms.includes("inventory.write")); assert.equal(actions.includes("复制为新工单"), perms.includes("inventory.write"));
    if (perms.includes("inventory.write")) { button(tree, "复制为新工单").props.onClick(); tree = h.draw(); assert.equal(named(tree, "WorkOrderForm").props.mode, "copy"); assert.equal(named(tree, "WorkOrderForm").props.seed.id, entity.id); }
    assert.equal(posts(h).length, 0);
  }
});

test("version request is lazy, exact to id/revision, and cannot return the current revision in place of old history", async () => {
  const history = [{ revision: 1, action: "create_work_order", reason: "首次制单", actor: "员工", createdAt: "2026-01-01" }]; let wrong = false;
  const h = harness("ProductionWorkspace", {}, url => url.includes("historyRevision=") ? ok({ workOrder: { ...issued, history }, versionSnapshot: wrong ? issued : work }) : url.includes("&id=") ? ok({ workOrder: { ...issued, history }, stock }) : undefined);
  let tree = await mount(h); find(tree, h.tableType).props.columns[0].render(work).props.onClick(); await tick(); tree = h.draw(); assert.equal(h.calls.filter(call => call.url.includes("historyRevision")).length, 0);
  named(tree, "ProductionHistory").props.onOpen(1); await tick(); tree = h.draw(); assert.match(h.calls.at(-1).url, /companyId=5&id=10&historyRevision=1/); assert.equal(named(tree, "SnapshotView").props.snapshot.status, "draft"); assert.equal(named(tree, "SnapshotView").props.entry.reason, "首次制单");
  named(tree, "SnapshotView").props.onCurrent(); await tick(); tree = h.draw(); wrong = true; named(tree, "ProductionHistory").props.onOpen(1); await tick(); assert.match(words(h.draw()), /历史快照与指定单据/); assert.ok(!nodes(h.draw()).some(node => node.type?.name === "SnapshotView"));
});

test("closing a history request or changing company prevents late snapshot replacing a new form", async () => {
  let resolve; const h = harness("ProductionWorkspace", {}, url => url.includes("historyRevision=") ? new Promise(done => { resolve = done; }) : undefined); let tree = await mount(h); find(tree, h.tableType).props.columns[0].render(work).props.onClick(); await tick(); tree = h.draw(); named(tree, "ProductionHistory").props.onOpen(1); named(tree, "Modal").props.onClose(); tree = h.draw(); button(tree, "新建工单").props.onClick(); h.unmount(); resolve(ok({ workOrder: work, versionSnapshot: work })); await tick(); assert.ok(!nodes(h.draw()).some(node => node.type?.name === "SnapshotView"));
});

test("history source callback pins original source revision and stock navigation closes the old modal first", async () => {
  const calls = [], h = harness("ProductionWorkspace", { onOpenInventoryDocument: id => calls.push(id) }, url => url.includes("historyRevision=") ? ok({ workOrder: { ...completed, history: [] }, versionSnapshot: { ...completed, sourceWorkOrder: { id: 8, revision: 2, workOrderNumber: "OLD-8" } } }) : url.includes("&id=") ? ok({ workOrder: completed, stock }) : undefined);
  let tree = await mount(h); find(tree, h.tableType).props.columns[0].render(work).props.onClick(); await tick(); tree = h.draw(); named(tree, "ProductionHistory").props.onOpen(4); await tick(); tree = h.draw(); const view = named(tree, "SnapshotView"); view.props.onInventory(21); assert.deepEqual(calls, [21]); assert.ok(!nodes(h.draw()).some(node => node.type?.name === "Modal"));
  const nav = [], s = harness("SnapshotView", { snapshot: revised, onCurrent() {}, onSource: (...args) => nav.push(args) }); tree = s.draw(); button(tree, "查看来源 BOM v1 / r1").props.onClick(); assert.deepEqual(nav, [["bom", 1, 1]]); assert.ok(!nodes(tree).some(node => node.type === "input" || node.type === "form"));
});

test("history tables render only current page and support arbitrary jumps, clamp and page size", () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 })), h = harness("ReadOnlyTable", { label: "历史测试", rows, headers: ["编号"], renderRow: row => runtime.jsx("tr", { children: runtime.jsx("td", { children: row.id }) }, row.id) });
  let tree = h.draw(); const values = t => nodes(t).filter(node => node.type === "td").map(node => node.props.children); assert.equal(values(tree).length, 20); assert.equal(values(tree)[0], 1);
  change(find(tree, "input"), "5"); tree = h.draw(); button(tree, "跳转").props.onClick(); tree = h.draw(); assert.equal(values(tree)[0], 81); assert.equal(values(tree).at(-1), 100);
  change(find(tree, "select"), "50"); tree = h.draw(); assert.equal(values(tree).length, 50); assert.equal(values(tree)[0], 1); change(find(tree, "input"), "99"); tree = h.draw(); button(tree, "跳转").props.onClick(); tree = h.draw(); assert.equal(values(tree)[0], 51); assert.ok(nodes(tree).some(node => node.props?.["data-workspace-filter"] === true)); assert.ok(!nodes(tree).some(node => node.type === "form"));
});
