import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/ReturnsPage.tsx", import.meta.url), "utf8");
const compile = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const dates = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: dates, Date, Intl });
const sourceRecord = { id: 11, sourceType: "sales_shipment", documentNumber: "OUT-711", businessDate: "2026-01-03", warehouseId: 2, warehouseName: "主仓", partyName: "客户", lines: [{ id: 21, productId: 3, productCode: "P1", productName: "商品", unit: "件", batchNumber: "B1", quantity: "10.000000", returnedQuantity: "0.000000", remainingQuantity: "10.000000", amountExcludingTax: "100.00", taxAmount: "0.00", amountIncludingTax: "100.00", unitCost: "2.000000" }] };
const saved = { id: 8, returnNumber: "RT-8", kind: "sales_return", sourceType: "sales_shipment", sourceId: 11, sourceNumber: "OUT-711", sourceInventoryDocument: { id: 711, documentNumber: "OUT-711" }, inventoryDocument: { id: 712, documentNumber: "IN-712" }, warehouseId: 2, warehouseName: "主仓", partyName: "客户", businessDate: "2026-01-05", reason: "验收部分退货", amountExcludingTax: "20.00", taxAmount: "0.00", amountIncludingTax: "20.00", stockCostAmount: "4.00", costDifferenceAmount: "16.00", financialStatus: "credited", createdBy: "审核人", createdAt: "2026-01-05", lines: [{ id: 31, sourceLineId: 21, productId: 3, productCode: "P1", productName: "商品", unit: "件", batchNumber: "B1", quantity: "2.000000", unitCost: "2.000000", originalUnitCost: "2.000000", amountExcludingTax: "20.00", taxAmount: "0.00", amountIncludingTax: "20.00", stockCostAmount: "4.00", costDifferenceAmount: "16.00" }] };
const listing = { returns: [saved], total: 1, page: 1, pageSize: 20, sources: [sourceRecord] };
const permissions = ["inventory.read", "inventory.write", "inventory.approve", "records.correct", "orders.read", "suppliers.read", "finance.read"];
const ok = value => ({ ok: true, status: 200, json: async () => value });
const fail = (status = 400) => ({ ok: false, status, json: async () => ({ error: "请核对退货数量", code: "return_quantity_exceeded" }) });
const result = (body, replayed = false) => ({ returnDocument: { ...saved, sourceId: body.sourceId, sourceType: body.sourceType, kind: body.sourceType === "sales_shipment" ? "sales_return" : "purchase_return", businessDate: body.businessDate, reason: body.reason, lines: body.lines.map((line, index) => ({ ...saved.lines[0], id: 31 + index, sourceLineId: line.sourceLineId, quantity: line.quantity })) }, replayed });
const tick = () => new Promise(resolve => setImmediate(resolve));
const event = () => ({ preventDefault() {}, currentTarget: {} });
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate = () => true) => { const result = nodes(tree).find(node => node.type === type && predicate(node.props)); assert.ok(result, `missing ${String(type)}`); return result; };
const button = (tree, label) => find(tree, "button", props => words(props.children) === label);
const named = (tree, name) => { const result = nodes(tree).find(node => node.type?.name === name); assert.ok(result, `missing ${name}`); return result; };
const form = tree => find(tree, "form", props => props.noValidate);
const change = (node, value) => node.props.onChange({ target: { value } });
function harness(props = {}, override) {
  const slots = [], effects = [], timers = new Map(), calls = [], writes = []; let cursor = 0, timerId = 0, live = true;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { writes.push({ index, live }); slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !same(previous.deps, deps)) effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, effect: true, cleanup: effect() }; }); },
    useCallback(callback, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, callback }; return slots[index].callback; },
  };
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons,
    "./BusinessFields": {
      BusinessFields: Symbol("business-fields"), BusinessValues: Symbol("business-values"),
      businessFieldPayload: form => form?.businessFields ? { businessFields: form.businessFields } : {},
    },
    "../../lib/business-date": dates,
    "./OperationsExportButton": { default: Symbol("export") }, "./ConfigurableDataTable": { default: Symbol("table") }, "./ModalLayer": { default: Symbol("portal"), notifyWorkspaceFormSaved(form) { form.saved = (form.saved ?? 0) + 1; } },
    "./useDialogDismissGuard": { useDialogDismissGuard: () => ({ captureProps: {}, requestClose() {}, markClean() {} }) },
    "./PurchasingPage.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) }, "./ReturnsPage.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) },
  }, exports = {};
  vm.runInNewContext(compile(source) + "\nexports.test={ReturnsWorkspace,Modal};", { exports, Date, Intl, Error, AbortController, AbortSignal, URLSearchParams, crypto: webcrypto,
    fetch: async (url, init) => { const body = init?.body ? JSON.parse(init.body) : null; calls.push({ url, init, body }); if (override) { const value = override(url, init, calls); if (value !== undefined) return await value; } return ok(body ? result(body) : url.includes("sourceId=") ? { source: sourceRecord } : url.includes("&id=") ? { returnDocument: saved } : listing); },
    window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); }, requestAnimationFrame() { return 0; }, cancelAnimationFrame() {} },
    require: name => { assert.ok(name in dependencies, name); return dependencies[name]; },
  });
  return { calls, writes, exports: exports.test, tableType: dependencies["./ConfigurableDataTable"].default,
    draw(extra = {}) { cursor = 0; return exports.test.ReturnsWorkspace({ companyId: 5, permissions, ...props, ...extra }); },
    flush() { effects.splice(0).forEach(effect => effect()); }, runTimers() { const jobs = [...timers.values()]; timers.clear(); jobs.forEach(job => job()); },
    unmount() { live = false; slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); },
  };
}
const posts = h => h.calls.filter(call => call.body);
async function mount(h) { h.draw(); h.flush(); h.runTimers(); await tick(); return h.draw(); }
async function prepare(h, sourceType = "sales_shipment") {
  let tree = await mount(h); button(tree, sourceType === "sales_shipment" ? "销售退货入库" : "采购退货出库").props.onClick(); tree = h.draw(); h.flush();
  change(find(tree, "select", props => props.value === ""), `${sourceType}:11`); await tick(); tree = h.draw();
  change(find(tree, "input", props => props["aria-label"] === "21行实际退货数量"), "2"); change(find(tree, "textarea"), "验收部分退货"); change(find(tree, "input", props => props.type === "date"), "2026-01-05");
  find(tree, "input", props => props.type === "checkbox").props.onChange({ target: { checked: true } }); return h.draw();
}

test("sales and purchase return forms submit their own company-scoped custom fields", async () => {
  for (const [sourceType, entity] of [["sales_shipment", "sales_return"], ["purchase_receipt", "purchase_return"]]) {
    const source = { ...sourceRecord, sourceType };
    const excluded = sourceType === "sales_shipment" ? "suppliers.read" : "orders.read";
    const h = harness({ permissions: permissions.filter(permission => permission !== excluded) }, (url, init) =>
      init?.method === "POST" ? undefined : ok(url.includes("sourceId=") ? { source } : { ...listing, sources: [source] }));
    const tree = await prepare(h, sourceType), submitted = event();
    const fields = nodes(form(tree)).find(node => node.type?.description === "business-fields");
    assert.equal(fields?.props.entityType, entity);
    assert.equal(fields?.props.companyId, 5);
    submitted.currentTarget.businessFields = { inspection_note: "核对批次", damage_count: 0 };
    await form(tree).props.onSubmit(submitted);
    assert.equal(posts(h).length, 1);
    assert.equal(posts(h)[0].body.sourceType, sourceType);
    assert.deepEqual(posts(h)[0].body.businessFields, submitted.currentTarget.businessFields);
  }
});

test("real return submit locks synchronous duplicates and cleans only confirmed posted facts", async () => {
  let resolve, changed = 0; const h = harness({ onChanged: async () => { changed++; } }, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  let tree = await prepare(h), submitted = event(); const submit = form(tree).props.onSubmit; submit(submitted); submit(event()); assert.equal(posts(h).length, 1);
  tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(submitted.currentTarget.saved, undefined);
  resolve(ok(result(posts(h)[0].body))); await tick(); tree = h.draw(); assert.equal(submitted.currentTarget.saved, 1); assert.equal(changed, 1); assert.match(words(tree), /退货库存已过账/); assert.ok(named(tree, "ReturnTraceLinks"));
  submit(event()); await tick(); assert.equal(posts(h).length, 1);
});

test("purchase return real handler also keeps the outbound transaction identity across uncertain retry", async () => {
  let attempts = 0; const purchaseSource = { ...sourceRecord, sourceType: "purchase_receipt" };
  const h = harness({ permissions: permissions.filter(permission => permission !== "orders.read") }, (url, init, calls) => {
    if (init?.method === "POST") return ++attempts === 1 ? fail(503) : ok(result(calls.at(-1).body, true));
    return ok(url.includes("sourceId=") ? { source: purchaseSource } : { ...listing, sources: [purchaseSource] });
  });
  let tree = await prepare(h, "purchase_receipt"); const submitted = event(); await form(tree).props.onSubmit(submitted); tree = h.draw();
  assert.equal(posts(h)[0].body.sourceType, "purchase_receipt"); assert.equal(named(tree, "Modal").props.busy, true);
  const retry = form(tree).props.onSubmit, first = retry(submitted), duplicate = retry(event()); await Promise.all([first, duplicate]);
  assert.equal(posts(h).length, 2); assert.deepEqual(posts(h)[1].body, posts(h)[0].body); assert.equal(submitted.currentTarget.saved, 1); assert.match(words(h.draw()), /采购退货出库/);
});

for (const failure of ["network", "server", "timeout", "invalid-json", "empty-success", "null-success", "missing-replay", "wrong-source", "wrong-kind", "wrong-date", "wrong-reason", "wrong-quantity", "missing-lines", "bad-money"]) test(`return ${failure} freezes original payload and retries the same request key`, async () => {
  let attempts = 0, changed = 0; const h = harness({ onChanged() { changed++; } }, (_url, init, calls) => {
    if (init?.method !== "POST") return; const body = calls.at(-1).body;
    if (++attempts > 1) return ok(result(body, true));
    if (failure === "network") throw new Error("reset"); if (failure === "server") return fail(503); if (failure === "timeout") return fail(408);
    if (failure === "invalid-json") return { ok: true, status: 200, json: async () => { throw new Error("invalid json"); } };
    if (failure === "empty-success") return ok({}); if (failure === "null-success") return ok(null); if (failure === "missing-replay") return ok({ returnDocument: result(body).returnDocument });
    const value = result(body), patch = failure === "wrong-source" ? { sourceId: 99 } : failure === "wrong-kind" ? { kind: "purchase_return" } : failure === "wrong-date" ? { businessDate: "2026-01-04" } : failure === "wrong-reason" ? { reason: "另一份退货" } : failure === "wrong-quantity" ? { lines: [{ ...saved.lines[0], quantity: "3" }] } : failure === "missing-lines" ? { lines: undefined } : { amountIncludingTax: "NaN" };
    return ok({ ...value, returnDocument: { ...value.returnDocument, ...patch } });
  });
  let tree = await prepare(h), submitted = event(); const oldReason = find(tree, "textarea"), oldQuantity = find(tree, "input", props => props["aria-label"] === "21行实际退货数量"); await form(tree).props.onSubmit(submitted); tree = h.draw();
  assert.equal(changed, 0); assert.equal(submitted.currentTarget.saved, undefined); assert.match(words(tree), /原内容和请求编号已锁定/); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(button(tree, "取消").props.disabled, true);
  named(tree, "Modal").props.onClose(); assert.ok(form(h.draw())); change(oldReason, "迟到输入不能修改原请求"); change(oldQuantity, "9"); tree = h.draw();
  const retry = button(tree, "重试确认上次结果"); assert.equal(retry.props.disabled, false); await form(tree).props.onSubmit(submitted);
  assert.equal(posts(h).length, 2); assert.deepEqual(posts(h)[1].body, posts(h)[0].body); assert.equal(changed, 1); assert.equal(submitted.currentTarget.saved, 1); assert.match(words(h.draw()), /此前已成功，未重复执行/);
});

test("known validation allows edits; unchanged attempts retain the same key and changed content gets a fresh key", async () => {
  const h = harness({}, (_url, init) => init?.method === "POST" ? fail(400) : undefined); let tree = await prepare(h);
  await form(tree).props.onSubmit(event()); tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, false); assert.equal(find(tree, "fieldset").props.disabled, false); assert.match(words(tree), /请核对退货数量/);
  await form(tree).props.onSubmit(event()); assert.equal(posts(h)[1].body.requestId, posts(h)[0].body.requestId);
  tree = h.draw(); change(find(tree, "textarea"), "重新确认退货原因"); await form(h.draw()).props.onSubmit(event()); assert.notEqual(posts(h)[2].body.requestId, posts(h)[1].body.requestId);
});

test("an authorization error after a lost success cannot unlock the original uncertain request", async () => {
  let attempts = 0; const h = harness({}, (_url, init) => init?.method === "POST" ? (++attempts === 1 ? fail(503) : fail(403)) : undefined); let tree = await prepare(h);
  await form(tree).props.onSubmit(event()); await form(h.draw()).props.onSubmit(event()); tree = h.draw(); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true); assert.match(words(tree), /本次提示：请核对退货数量/); assert.deepEqual(posts(h)[1].body, posts(h)[0].body);
});

for (const failedView of ["list", "parent", "both"]) test(`confirmed return with ${failedView} refresh failure remains saved and cannot repeat`, async () => {
  let gets = 0, changed = 0; const h = harness({ onChanged: async () => { changed++; if (failedView !== "list") throw new Error("parent unavailable"); } }, (url, init) => {
    if (!init?.method && !url.includes("sourceId=") && !url.includes("&id=") && ++gets > 1 && failedView !== "parent") return fail(500);
  });
  let tree = await prepare(h), submitted = event(); const submit = form(tree).props.onSubmit; await submit(submitted); tree = h.draw();
  assert.equal(submitted.currentTarget.saved, 1); assert.equal(changed, 1); assert.match(words(tree), /退货已保存，但列表或关联视图刷新失败/); assert.ok(named(tree, "ReturnTraceLinks")); assert.equal(named(tree, "Modal").props.busy, false);
  await submit(event()); assert.equal(posts(h).length, 1);
});

test("onChanged is awaited with all close and navigation actions disabled until it settles", async () => {
  let resolve; const h = harness({ onChanged: () => new Promise(done => { resolve = done; }) }); let tree = await prepare(h); const submitted = event(), pending = form(tree).props.onSubmit(submitted); await tick(); tree = h.draw();
  assert.equal(submitted.currentTarget.saved, 1); assert.equal(named(tree, "Modal").props.busy, true); assert.equal(button(tree, "关闭").props.disabled, true); named(tree, "Modal").props.onClose(); assert.ok(named(h.draw(), "Modal"));
  resolve(); await pending; assert.equal(named(h.draw(), "Modal").props.busy, false); assert.equal(posts(h).length, 1);
});

test("a mutation resolving after company workspace unmount cannot touch UI, dirty state or parent callback", async () => {
  let resolve, changed = 0; const h = harness({ onChanged() { changed++; } }, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  const tree = await prepare(h), submitted = event(), pending = form(tree).props.onSubmit(submitted); h.unmount(); const writes = h.writes.length;
  resolve(ok(result(posts(h)[0].body))); await pending; assert.equal(h.writes.length, writes); assert.equal(changed, 0); assert.equal(submitted.currentTarget.saved, undefined);
});

test("source and detail reads arriving after unmount or after another dialog cannot replace the active form", async () => {
  for (const what of ["source", "detail"]) {
    let resolve; const h = harness({}, url => url.includes(what === "source" ? "sourceId=" : "&id=") ? new Promise(done => { resolve = done; }) : undefined); let tree = await mount(h);
    if (what === "source") { button(tree, "销售退货入库").props.onClick(); tree = h.draw(); change(find(tree, "select", props => props.value === ""), "sales_shipment:11"); }
    else { find(tree, h.tableType).props.columns[0].render(saved).props.onClick(); }
    h.unmount(); const writes = h.writes.length; resolve(ok(what === "source" ? { source: sourceRecord } : { returnDocument: saved })); await tick(); assert.equal(h.writes.length, writes);
  }
  let resolve; const h = harness({}, url => url.includes("&id=") ? new Promise(done => { resolve = done; }) : undefined); let tree = await mount(h); find(tree, h.tableType).props.columns[0].render(saved).props.onClick(); tree = h.draw(); button(tree, "销售退货入库").props.onClick(); tree = h.draw();
  resolve(ok({ returnDocument: saved })); await tick(); assert.ok(form(h.draw())); assert.match(named(h.draw(), "Modal").props.title, /审核销售退货/);
});

test("cross-window targets cannot discard a pending return draft or frozen uncertain operation", async () => {
  const h = harness({}, (_url, init) => init?.method === "POST" ? fail(503) : undefined); let tree = await prepare(h);
  h.draw({ detailTarget: { id: 8, requestKey: 1 } }); h.flush(); h.runTimers(); await tick(); assert.ok(form(h.draw())); assert.match(words(h.draw()), /未完成的退货操作/);
  await form(tree).props.onSubmit(event()); tree = h.draw({ detailTarget: { id: 99, requestKey: 2 } }); h.flush(); h.runTimers(); await tick(); assert.equal(named(h.draw(), "Modal").props.busy, true); assert.equal(h.calls.filter(call => call.url.includes("&id=")).length, 0);
});

test("modal clean event remains connected to the shared guard, not a second confirmation mechanism", () => {
  assert.match(source, /onFormSaved=\{dismissal\.markClean\}/); assert.match(source, /notifyWorkspaceFormSaved\(form\)/); assert.doesNotMatch(source, /window\.confirm/);
});
