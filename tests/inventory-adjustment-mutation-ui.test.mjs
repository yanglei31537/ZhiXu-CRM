import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/EnterpriseModulePages.tsx", import.meta.url), "utf8");
const compile = value => ts.transpileModule(value, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const dates = {}, responseCheck = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8")), { exports: dates, Date, Intl });
vm.runInNewContext(compile(await readFile(new URL("../lib/inventory-adjustment-ui.ts", import.meta.url), "utf8")), { exports: responseCheck });
const metadata = { warehouses: [{ id: 2, revision: 1, code: "W", name: "普通仓", status: "active", batchManaged: false }], products: [], balances: [], movements: [] };
const product = { id: 3, code: "SKU", name: "商品", unit: "件" };
const values = extra => ({ warehouseId: "2", productId: "3", quantityDelta: "1.25", unitCost: "2.5", businessDate: "2026-01-01", reason: "库存盘点核对", inventory_custom_note: "原单说明", inventory_line_custom_size: "原规格", ...extra });
const posted = (extra = {}) => ({ document: { id: 20, documentNumber: "ADJ-TEST", documentType: "adjustment", warehouseId: 2, businessDate: "2026-01-01", status: "posted", revision: 1, createdAt: "2026-01-01T00:00:00Z" }, balances: [{ id: 1, productId: 3, batchNumber: "", quantityOnHand: "1.25", quantityReserved: "0", availableQuantity: "1.25", averageCost: "2.5", revision: 1 }], warnings: [], replayed: false, ...extra });
const ok = data => ({ ok: true, status: 200, json: async () => data });
const failure = (status, extra = {}) => ({ ok: false, status, json: async () => ({ error: "请核对调整字段", ...extra }) });
const tick = () => new Promise(resolve => setImmediate(resolve));
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children), ...nodes(node.props?.action)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.type?.name === "FeedbackBanner" ? node.props.value?.message ?? "" : node?.props ? words(node.props.children) + words(node.props.action) : "";
const find = (tree, type, predicate = () => true) => { const result = nodes(tree).find(node => node.type === type && predicate(node.props)); assert.ok(result, `missing ${String(type)}`); return result; };
const named = (tree, name) => { const result = nodes(tree).find(node => node.type?.name === name); assert.ok(result, `missing ${name}`); return result; };
const button = (tree, label) => find(tree, "button", props => words(props.children) === label);
const field = (tree, name) => nodes(tree).find(node => node.props?.name === name);
const event = (extra = {}) => ({ preventDefault() {}, currentTarget: { values: values(extra), checkValidity: () => true } });
const posts = h => h.calls.filter(call => call.init?.method === "POST");
class FakeFormData {
  constructor(form) { this.values = { ...form.values }; }
  entries() { return Object.entries(this.values)[Symbol.iterator](); }
  [Symbol.iterator]() { return this.entries(); }
  get(name) { return this.values[name] ?? null; }
}

function harness(props = {}, override) {
  const slots = [], pending = [], timers = new Map(), calls = []; let cursor = 0, timerId = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) { const index = cursor++, prior = slots[index]; if (!prior || !same(prior.deps, deps)) pending.push(() => { prior?.cleanup?.(); slots[index] = { deps, effect: true, cleanup: effect() }; }); },
    useCallback(callback, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, callback }; return slots[index].callback; },
    useMemo(callback, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, value: callback() }; return slots[index].value; },
  };
  const custom = { ready: true, fields: [], error: "", retry() {} };
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/business-date": dates, "../../lib/inventory-adjustment-ui": responseCheck,
    "./ModalLayer": { default: Symbol("portal") }, "./InventoryLedgerTable": { default: Symbol("ledger") },
    "./ConfigurableDataTable": { default: Symbol("data-table") }, "./InlineFieldSettings": { FieldSetupButton: Symbol("field-setup") },
    "./CatalogFilter": { default: Symbol("catalog-filter") },
    "./EmployeeAccountDialog": { default: Symbol("employee-account-dialog") },
    "./GuardedModalLayer": { notifyWorkspaceFormSaved(form) { form.saved = (form.saved ?? 0) + 1; } },
    "./useDialogDismissGuard": { useDialogDismissGuard: () => ({ captureProps: {}, requestClose() {} }) },
    "./CustomFieldValuesEditor": { default: Symbol("custom-fields"), useCustomFieldDefinitions: () => custom,
      customValuesFromForm: (data, _fields, prefix) => Object.fromEntries([...data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value])),
      withoutCustomInputs: (data, ...prefixes) => Object.fromEntries([...data].filter(([key]) => !prefixes.some(prefix => key.startsWith(prefix)))), customFieldInput() {},
    },
  };
  const exports = {};
  vm.runInNewContext(compile(source) + "\nexports.test={InventoryWorkspace,InventoryPage};", { exports, Date, Intl, Error, FormData: FakeFormData, URLSearchParams, AbortSignal, crypto: webcrypto,
    fetch: async (url, init) => { calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null }); if (override) { const result = override(url, init, calls); if (result !== undefined) return await result; } return ok(url.includes("productOptionsOnly") ? { products: [product] } : metadata); },
    window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); } },
    require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; },
  });
  return { calls, custom, exports: exports.test, ledgerType: dependencies["./InventoryLedgerTable"].default,
    draw(extra = {}) { cursor = 0; return exports.test.InventoryWorkspace({ companyId: 5, canCreateWarehouse: true, canPostAdjustment: true, ...props, ...extra }); },
    effects() { pending.splice(0).forEach(job => job()); }, timers() { const jobs = [...timers.values()]; timers.clear(); jobs.forEach(job => job()); },
    unmount() { slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); },
  };
}
async function mount(h) { h.draw(); h.effects(); h.timers(); await tick(); return h.draw(); }
async function prepare(h) { let tree = await mount(h); button(tree, "库存调整").props.onClick(); tree = h.draw(); field(tree, "warehouseId").props.onChange({ currentTarget: { value: "2" } }); field(tree, "productId").props.onChange({ target: { value: "3" } }); return h.draw(); }

test("warehouse inventory deep-link waits for open draft and then selects the requested warehouse without clearing the draft", async () => {
  const h = harness(); let tree = await prepare(h);
  field(tree, "quantityDelta").props.onChange({ target: { value: "3.141592" } });
  const target = { targetWarehouseId: 9, targetRequestKey: 22 };
  tree = h.draw(target); h.effects(); tree = h.draw(target);
  assert.match(words(tree), /请先完成或关闭当前表单/); assert.equal(field(tree, "quantityDelta").props.value, "3.141592");
  assert.equal(find(tree, h.ledgerType).props.targetWarehouseId, undefined);
  named(tree, "Dialog").props.onClose(); h.draw(target); h.effects(); tree = h.draw(target);
  assert.equal(nodes(tree).some(node => node.type?.name === "Dialog"), false);
  assert.equal(find(tree, h.ledgerType).props.targetWarehouseId, 9); assert.equal(find(tree, h.ledgerType).props.targetRequestKey, 22); assert.equal(find(tree, h.ledgerType).props.mode, "balances");
});

test("unknown adjustment result cannot be discarded by an incoming warehouse deep-link", async () => {
  const h = harness({}, (_url, init) => { if (init?.method === "POST") throw new Error("network lost"); });
  let tree = await prepare(h); await find(tree, "form").props.onSubmit(event());
  const target = { targetWarehouseId: 9, targetRequestKey: 23 }; h.draw(target); h.effects(); tree = h.draw(target);
  assert.equal(named(tree, "Dialog").props.busy, true); named(tree, "Dialog").props.onClose(); tree = h.draw(target);
  assert.ok(named(tree, "Dialog")); assert.equal(find(tree, h.ledgerType).props.targetWarehouseId, undefined); assert.equal(posts(h).length, 1);
});

test("adjustment locks synchronous duplicate submissions, preserves exact input and blocks closing until confirmed", async () => {
  let resolve; const h = harness({}, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  let tree = await prepare(h); const submit = find(tree, "form").props.onSubmit, sent = event(); const first = submit(sent); submit(event());
  assert.equal(posts(h).length, 1); assert.equal(posts(h)[0].body.lines[0].quantityDelta, "1.25"); assert.equal(posts(h)[0].body.customValues.note, "原单说明");
  tree = h.draw(); assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(named(tree, "Dialog").props.busy, true);
  named(tree, "Dialog").props.onClose(); assert.ok(named(h.draw(), "Dialog"));
  resolve(ok(posted())); await first; assert.equal(sent.currentTarget.saved, 1); assert.equal(nodes(h.draw()).some(node => node.type?.name === "Dialog"), false);
  await submit(event()); assert.equal(posts(h).length, 1, "a retained old handler cannot repeat a committed request");
});

for (const kind of ["network", "503", "408", "invalid-json", "empty-success", "missing-replayed", "wrong-warehouse", "wrong-date", "wrong-product", "number-not-decimal", "wrong-status"]) test(`adjustment ${kind} freezes original payload and key for exact replay`, async () => {
  let attempt = 0;
  const h = harness({}, (_url, init) => {
    if (init?.method !== "POST") return;
    if (++attempt > 1) return ok(posted({ replayed: true }));
    if (kind === "network") throw new Error("connection closed");
    if (kind === "503" || kind === "408") return failure(Number(kind));
    if (kind === "invalid-json") return { ok: true, status: 200, json: async () => { throw new Error("bad JSON"); } };
    if (kind === "empty-success") return ok({});
    const data = posted(); if (kind === "missing-replayed") delete data.replayed;
    if (kind === "wrong-warehouse") data.document.warehouseId = 99;
    if (kind === "wrong-date") data.document.businessDate = "2025-01-01";
    if (kind === "wrong-product") data.balances[0].productId = 99;
    if (kind === "number-not-decimal") data.balances[0].quantityOnHand = 1.25;
    if (kind === "wrong-status") data.document.status = "draft";
    return ok(data);
  });
  let tree = await prepare(h); const sent = event(); await find(tree, "form").props.onSubmit(sent); tree = h.draw();
  assert.equal(sent.currentTarget.saved, undefined); assert.match(words(tree), /原内容和请求编号已锁定/); assert.equal(named(tree, "Dialog").props.busy, true);
  assert.equal(find(tree, "fieldset").props.disabled, true); assert.equal(button(tree, "取消").props.disabled, true);
  named(tree, "Dialog").props.onClose(); assert.ok(named(h.draw(), "Dialog"));
  h.custom.ready = false; tree = h.draw(); assert.equal(button(tree, "重试确认上次结果").props.disabled, false);
  const modified = event({ quantityDelta: "999", inventory_custom_note: "changed" }); modified.currentTarget.checkValidity = () => false;
  await find(tree, "form").props.onSubmit(modified); assert.equal(posts(h).length, 2); assert.deepEqual(posts(h)[0].body, posts(h)[1].body);
  assert.match(words(h.draw()), /未重复调整库存/);
});

test("known 400 field validation allows correction; unchanged input retains key and changed input gets a new key", async () => {
  const h = harness({}, (_url, init) => init?.method === "POST" ? failure(400, { fieldErrors: { "lines.0.quantityDelta": "库存不足" } }) : undefined);
  let tree = await prepare(h); await find(tree, "form").props.onSubmit(event()); tree = h.draw();
  assert.equal(named(tree, "Dialog").props.busy, false); assert.equal(find(tree, "fieldset").props.disabled, false); assert.match(words(tree), /库存不足/);
  await find(tree, "form").props.onSubmit(event()); assert.equal(posts(h)[0].body.requestId, posts(h)[1].body.requestId);
  await find(h.draw(), "form").props.onSubmit(event({ quantityDelta: "2" })); assert.notEqual(posts(h)[1].body.requestId, posts(h)[2].body.requestId);
});

for (const status of [400, 401, 403, 409, 422, 429]) test(`an earlier unknown result remains frozen after a retry returns ${status}`, async () => {
  let attempt = 0; const h = harness({}, (_url, init) => {
    if (init?.method !== "POST") return;
    if (++attempt === 1) throw new Error("timeout after possible commit");
    return attempt === 2 ? failure(status) : ok(posted({ replayed: true }));
  });
  let tree = await prepare(h); await find(tree, "form").props.onSubmit(event()); tree = h.draw();
  await find(tree, "form").props.onSubmit(event({ quantityDelta: "999" })); tree = h.draw();
  assert.equal(named(tree, "Dialog").props.busy, true); assert.equal(find(tree, "fieldset").props.disabled, true);
  assert.equal(button(tree, "取消").props.disabled, true); assert.equal(button(tree, "重试确认上次结果").props.disabled, false);
  named(tree, "Dialog").props.onClose(); assert.ok(named(h.draw(), "Dialog"));
  await find(tree, "form").props.onSubmit(event({ quantityDelta: "1000" }));
  assert.equal(posts(h).length, 3); assert.deepEqual(posts(h)[0].body, posts(h)[1].body); assert.deepEqual(posts(h)[0].body, posts(h)[2].body);
  assert.match(words(h.draw()), /未重复调整库存/);
});

test("confirmed posting with failed metadata refresh stays successful and keeps ledger mounted with refresh token", async () => {
  let reads = 0, resolveRefresh;
  const h = harness({}, (_url, init) => init?.method === "POST" ? ok(posted()) : ++reads === 2 ? new Promise(resolve => { resolveRefresh = resolve; }) : undefined);
  let tree = await prepare(h); const ledgerBefore = find(tree, h.ledgerType), submit = find(tree, "form").props.onSubmit;
  const pending = submit(event()); await tick(); tree = h.draw();
  assert.equal(named(tree, "LoadState").props.loading, true); assert.ok(find(tree, h.ledgerType)); assert.equal(find(tree, h.ledgerType).key, ledgerBefore.key);
  resolveRefresh(failure(503)); await pending; tree = h.draw();
  assert.match(words(tree), /已过账.*刷新失败.*无需重复提交/); assert.ok(find(tree, h.ledgerType));
  assert.equal(find(tree, h.ledgerType).props.refreshToken, ledgerBefore.props.refreshToken + 1);
  assert.equal(nodes(tree).some(node => node.type?.name === "Dialog"), false); await submit(event()); assert.equal(posts(h).length, 1);
});

test("unmounted company ignores late mutation result and never runs a stale parent reload", async () => {
  let resolve; const h = harness({}, (_url, init) => init?.method === "POST" ? new Promise(done => { resolve = done; }) : undefined);
  const tree = await prepare(h), sent = event(), pending = find(tree, "form").props.onSubmit(sent), reads = h.calls.length;
  assert.equal(h.exports.InventoryPage({ companyId: 5 }).key, "5"); assert.equal(h.exports.InventoryPage({ companyId: 9 }).key, "9");
  h.unmount(); resolve(ok(posted())); await pending; assert.equal(sent.currentTarget.saved, undefined); assert.equal(h.calls.length, reads);
});

test("late product search cannot replace options in a newly opened adjustment", async () => {
  let resolve; const h = harness({}, url => url.includes("productOptionsOnly") ? new Promise(done => { resolve = done; }) : undefined);
  let tree = await prepare(h); find(tree, "input", props => props.placeholder === "输入商品编码、名称、规格或条码").props.onChange({ target: { value: "old" } });
  tree = h.draw(); button(tree, "搜索").props.onClick(); await tick(); named(h.draw(), "Dialog").props.onClose();
  tree = h.draw(); button(tree, "库存调整").props.onClick(); h.draw(); resolve(ok({ products: [product] })); await tick(); tree = h.draw();
  assert.equal(field(tree, "productId").props.value, ""); assert.match(words(field(tree, "productId")), /请先搜索商品/); assert.doesNotMatch(words(field(tree, "productId")), /SKU/);
});

test("invalid dates and missing incoming cost stay inline; outgoing cost is ignored and sent as zero", async () => {
  const h = harness({}, (_url, init) => init?.method === "POST" ? failure(400) : undefined); let tree = await prepare(h);
  await find(tree, "form").props.onSubmit(event({ businessDate: "2026-02-30", unitCost: undefined })); tree = h.draw();
  assert.equal(posts(h).length, 0); assert.match(words(tree), /有效业务日期/); assert.match(words(tree), /入库单位成本必须/);
  await find(tree, "form").props.onSubmit(event({ quantityDelta: "-1", unitCost: "999" })); assert.equal(posts(h)[0].body.lines[0].unitCost, "0");
});

test("revoked UI mutation permission blocks held form submission without expanding backend permissions", async () => {
  const h = harness(); await prepare(h); const tree = h.draw({ canPostAdjustment: false }); await find(tree, "form").props.onSubmit(event()); assert.equal(posts(h).length, 0);
});

test("new warehouses retain their existing contract and confirmed saved response", async () => {
  const h = harness({}, (_url, init) => init?.method === "POST" ? ok({ warehouse: { id: 10, code: "NEW", revision: 1 } }) : undefined);
  let tree = await mount(h); button(tree, "新建仓库").props.onClick(); tree = h.draw(); await find(tree, "form").props.onSubmit(event({ code: "NEW", name: "新仓库", batchManaged: "false" }));
  assert.equal(posts(h)[0].body.action, "create_warehouse"); assert.equal(posts(h)[0].body.requestId, undefined); assert.match(words(h.draw()), /仓库已保存/);
});
