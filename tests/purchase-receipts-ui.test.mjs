import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
import postcss from "postcss";

const source = await readFile(new URL("../app/components/PurchaseReceiptsPage.tsx", import.meta.url), "utf8");
const compile = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
function load(code, dependencies, globals = {}) { const exports = {}; vm.runInNewContext(compile(code), { exports, Date, Error, Intl, URLSearchParams, AbortController, queueMicrotask, console, ...globals, require: name => { assert.ok(name in dependencies, `Unexpected dependency ${name}`); return dependencies[name]; } }); return exports; }
const dates = load(await readFile(new URL("../lib/business-date.ts", import.meta.url), "utf8"), {});
const money = load(await readFile(new URL("../lib/production-ui.ts", import.meta.url), "utf8"), { "./business-date": dates });
const tick = () => new Promise(resolve => setImmediate(resolve));
const response = value => ({ ok: true, status: 200, json: async () => value });
const fullPermissions = ["suppliers.read", "inventory.read", "inventory.write", "finance.read", "reports.export"];
const initial = { companyId: 7, permissions: fullPermissions };
const amounts = { amountExcludingTax: "123.45", taxAmount: "16.04", amountIncludingTax: "139.49" };
const supplier = { id: 51, code: "S051", name: "测试供应商", status: "active" };
const warehouse = { id: 61, code: "W061", name: "测试仓库", status: "active" };
const options = { options: { suppliers: [supplier], warehouses: [warehouse] }, optionTotals: { suppliers: 101, warehouses: 1 } };
function row(id = 11) { return { ...amounts, id, businessDate: id % 2 ? "2016-02-01" : "2026-10-31", createdAt: "2026-11-01T12:00:00.000Z", createdById: 9, createdBy: "测试登记人", notes: "原收货备注", purchaseOrder: { id: id + 90, number: `PO-${id + 90}`, currentStatus: "partial_received" }, inventoryDocument: { id: id + 190, number: `IN-${id + 190}`, status: "posted" }, supplier, warehouse, lineCount: 100, returnState: "partial" }; }
function line(index) { return { ...amounts, id: index + 1001, receiptLineId: index + 1001, lineNumber: index + 1, purchaseOrderLineId: index + 2001, purchaseOrderLineNumber: index + 1, inventoryDocumentLineId: index + 3001, productId: index + 4001, productCode: `P${index + 1}`, productName: `原商品${index + 1}`, unit: index % 2 ? "米" : "个", batchNumber: `B${index + 1}`, quantity: "999999999999.123456", returnedQuantity: "0", returnableQuantity: "999999999999.123456", netReceivedQuantity: "999999999999.123456", unitPrice: "123456789012.123456", taxRate: "0.130000" }; }
function listing(params, patch = {}) { const page = Number(params.get("page") || 1), pageSize = Number(params.get("pageSize") || 20); return { companyId: Number(params.get("companyId")), ...options, receipts: Array.from({ length: Math.min(pageSize, Math.max(0, 321 - (page - 1) * pageSize)) }, (_, i) => row(11 + (page - 1) * pageSize + i)), total: 321, page, pageSize, summary: { ...amounts, receiptCount: 321 }, capabilities: { canReadFinancial: true }, ...patch }; }
function detail(params, patch = {}) { return { companyId: Number(params.get("companyId")), receipt: { ...row(Number(params.get("id"))), lines: Array.from({ length: 100 }, (_, i) => line(i)), returnCount: 32, billCount: 32 }, capabilities: { canReadFinancial: true }, ...patch }; }
function returned(index) { return { ...amounts, id: index + 301, number: `RT-${index + 301}`, inventoryDocumentId: index + 401, businessDate: "2026-11-03", reason: "采购退货测试原因", createdAt: "2026-11-03T12:00:00Z", createdById: 9, createdBy: "退货登记人", lineCount: 1 }; }
function bill(index, id) { return { id: index + 501, billNumber: `AP-${index + 501}`, direction: "payable", sourceType: "purchase_receipt", sourceId: id, sourceNumber: `IN-${id + 190}`, partyName: supplier.name, businessDate: "2026-11-01", dueDate: null, amount: "139.49", creditAmount: "20.00", netAmount: "119.49", paidAmount: "30.00", remainingAmount: "89.49", refundDueAmount: "0", status: "partial", revision: 1, cancelReason: "", createdAt: "2026-11-01T12:00:00Z", createdById: 9, createdBy: "财务" }; }
function children(params, patch = {}) { const section = params.get("section"), page = Number(params.get("page")), pageSize = Number(params.get("pageSize")), id = Number(params.get("id")); return { companyId: Number(params.get("companyId")), receiptId: id, section, total: 32, page, pageSize, [section]: Array.from({ length: Math.min(pageSize, Math.max(0, 32 - (page - 1) * pageSize)) }, (_, i) => section === "returns" ? returned((page - 1) * pageSize + i) : bill((page - 1) * pageSize + i, id)), ...patch }; }
function defaultResponse(call) { const p = call.params; return response(p.has("optionsOnly") ? { companyId: Number(p.get("companyId")), ...options, capabilities: { canReadFinancial: true } } : p.has("section") ? children(p) : p.has("id") ? detail(p) : listing(p)); }
function flatten(node) { if (node == null || typeof node === "boolean") return []; if (Array.isArray(node)) return node.flatMap(flatten); if (typeof node !== "object") return [node]; return [node, ...flatten(node.props?.children)]; }
function text(node) { return flatten(node).filter(value => typeof value === "string" || typeof value === "number").join(""); }
function buttons(tree, label) { return flatten(tree).filter(node => node?.type === "button" && (text(node) === label || node.props["aria-label"] === label)); }

/** Execute actual components and handlers; only React scheduling, icons and shared widgets are replaced. */
function harness({ props = initial, fetcher = defaultResponse } = {}) {
  const contexts = new Map(), effects = [], calls = [], writes = [];
  let current, tree, navigation = 0;
  const equal = (a, b) => a && b && a.length === b.length && a.every((value, i) => value === b[i]);
  const react = { ...React,
    useState(initialValue) { const owner = current, i = owner.cursor++; if (!(i in owner.slots)) owner.slots[i] = { value: typeof initialValue === "function" ? initialValue() : initialValue, set(value) { writes.push({ live: owner.live, path: owner.path }); owner.slots[i].value = typeof value === "function" ? value(owner.slots[i].value) : value; } }; return [owner.slots[i].value, owner.slots[i].set]; },
    useRef(value) { const i = current.cursor++; return current.slots[i] ??= { current: value }; },
    useEffect(effect, deps) { const owner = current, i = owner.cursor++, old = owner.slots[i]; if (!old || !equal(old.deps, deps)) effects.push(() => { if (!owner.live) return; old?.cleanup?.(); owner.slots[i] = { deps, effect: true, cleanup: effect() }; }); },
  };
  const entry = load(source, { react, "react/jsx-runtime": jsx, "../../lib/business-date": dates, "../../lib/production-ui": money,
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "./BusinessFields": { BusinessFields: () => null, BusinessValues: () => null, businessFieldPayload: form => form?.businessFields ? {businessFields:form.businessFields} : {} }, "./ConfigurableDataTable": { default: p => jsx.jsx("configurable-table", p) },
    "./GuardedModalLayer": { default: p => jsx.jsx("guarded-layer", p) },
    "./PurchaseReceiptOutputActions": { default: p => jsx.jsx("output-actions", p) },
    "./ModalLayer": { notifyWorkspaceNavigation() { navigation++; } },
    "./PurchaseReceiptsPage.module.css": { default: new Proxy({}, { get: (_, key) => key }) },
  }, { fetch: (url, init) => { const call = { url, init, params: new URL(url, "http://local.test").searchParams }; calls.push(call); return fetcher(call); } });
  function render(node, path, used) {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((value, i) => render(value, `${path}/${value?.key ?? i}`, used));
    if (node.type === React.Fragment) return render(node.props.children, `${path}/fragment`, used);
    if (typeof node.type === "function") { const key = `${path}:${node.type.name}:${node.key ?? ""}`; used.add(key); const owner = contexts.get(key) ?? { path: key, slots: [], live: true }; contexts.set(key, owner); owner.cursor = 0; const old = current; current = owner; const result = node.type(node.props); current = old; return render(result, key, used); }
    return { type: node.type, props: { ...node.props, children: render(node.props.children, `${path}/${String(node.type)}`, used) } };
  }
  function clear(context) { context.live = false; context.slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); }
  const h = {
    calls, writes, get tree() { return tree; }, get props() { return props; }, get navigation() { return navigation; },
    draw(next = props) { props = next; const used = new Set(); tree = render(jsx.jsx(entry.default, props), "root", used); for (const [key, owner] of contexts) if (!used.has(key)) { clear(owner); contexts.delete(key); } return tree; },
    async settle(next) { this.draw(next ?? props); for (let i = 0; i < 6; i++) { effects.splice(0).forEach(effect => effect()); await tick(); this.draw(); } return tree; },
    input(label) { const input = flatten(tree).find(node => ["input", "select"].includes(node?.type) && node.props["aria-label"] === label); assert.ok(input, `Missing input ${label}`); return input; },
    async change(label, value) { this.input(label).props.onChange({ target: { value } }); return this.settle(); },
    async click(label, scope = tree) { const b = buttons(scope, label)[0]; assert.ok(b, `Missing button ${label}`); assert.notEqual(b.props.disabled, true, `Disabled ${label}`); await b.props.onClick(); return this.settle(); },
    async apply() { flatten(tree).find(node => node?.type === "form").props.onSubmit({ preventDefault() {} }); return this.settle(); },
    table(id = "list") { return flatten(tree).find(node => node?.type === "configurable-table" && node.props.tableId === `purchase-receipts.${id}`)?.props; },
    cell(id, key, index = 0) { const t = this.table(id); assert.ok(t, `Missing table ${id}`); return t.columns.find(col => col.key === key).render(t.rows[index], index); },
    async open(index = 0) { await this.cell("list", "actions", index).props.onClick(); return this.settle(); },
    dialog() { return flatten(tree).find(node => node?.props?.role === "dialog"); },
    unmount() { [...contexts.values()].forEach(clear); contexts.clear(); },
  }; return h;
}
async function mounted(t, options) { const h = harness(options); t.after(() => h.unmount()); await h.settle(); return h; }

test("posted receiving uses an independent read endpoint, exact money, stable configurable columns and no mixed-unit total", async t => {
  const h = await mounted(t); assert.equal(h.calls.length, 1); assert.equal(h.calls[0].url, "/api/purchasing/receipts?companyId=7&page=1&pageSize=20");
  assert.equal(h.table().rows.length, 20); assert.equal(h.table().columns.find(col => col.key === "number").requiredVisible, true);
  assert.equal(h.table().columns.find(col => col.key === "actions").allowFreeze, false); assert.match(text(h.tree), /321/); assert.match(text(h.tree), /139\.49/); assert.doesNotMatch(text(h.tree), /总件数/);
  assert.ok(h.calls.every(call => !call.init.method || call.init.method === "GET")); assert.match(text(h.tree), /新增收货请到来源采购单登记/);
});

test("filters use receipt dates, preserve literal query text, reset paging and omit empty IDs", async t => {
  const h = await mounted(t); await h.change("收货关键词", "  P_%测试  "); await h.change("收货开始日期", "2016-01-01"); await h.change("收货结束日期", "2026-11-06"); await h.change("收货供应商", "51"); await h.change("收货仓库", "61"); await h.change("收货退货情况", "partial"); await h.apply();
  const p = h.calls.at(-1).params; assert.equal(p.get("q"), "P_%测试"); assert.equal(p.get("dateFrom"), "2016-01-01"); assert.equal(p.get("dateTo"), "2026-11-06"); assert.equal(p.get("supplierId"), "51"); assert.equal(p.get("warehouseId"), "61"); assert.equal(p.get("returnState"), "partial"); assert.equal(p.get("page"), "1");
  await h.click("重置"); assert.equal(h.calls.at(-1).params.has("supplierId"), false); assert.equal(h.input("收货关键词").props.value, "");
});

test("invalid date ranges and arbitrary page errors remain inline and send no request", async t => {
  const h = await mounted(t); await h.change("收货开始日期", "2026-02-30"); const before = h.calls.length; await h.apply(); assert.equal(h.calls.length, before); assert.match(text(h.tree), /有效收货日期/);
  await h.change("收货开始日期", "2026-11-06"); await h.change("收货结束日期", "2016-01-01"); await h.apply(); assert.equal(h.calls.length, before); assert.match(text(h.tree), /不能晚于/);
  await h.change("采购收货跳转页码", "999"); const pager = flatten(h.tree).find(node => node?.props?.["aria-label"] === "采购收货分页"); await h.click("跳转", pager); assert.equal(h.calls.length, before); assert.match(text(h.tree), /1 到 17/);
});

test("list pagination reaches all 321 receipts and supports 20/50/100 without client truncation", async t => {
  const h = await mounted(t); await h.change("采购收货跳转页码", "17"); await h.click("跳转", flatten(h.tree).find(node => node?.props?.["aria-label"] === "采购收货分页"));
  assert.equal(h.calls.at(-1).params.get("page"), "17"); assert.equal(h.table().rows[0].id, 331); assert.equal(h.table().rows.length, 1);
  for (const size of [50, 100, 20]) { await h.change("采购收货每页条数", String(size)); assert.equal(h.calls.at(-1).params.get("pageSize"), String(size)); assert.equal(h.calls.at(-1).params.get("page"), "1"); assert.equal(h.table().rows.length, size); }
});

test("an out-of-range server page converges to the real last page without a request loop", async t => {
  let limited = false; const h = await mounted(t, { fetcher: call => { const result = listing(call.params); if (limited) { result.total = 0; result.receipts = []; result.summary.receiptCount = 0; } return response(result); } });
  await h.click("采购收货下一页"); limited = true; await h.click("刷新"); assert.equal(h.calls.at(-1).params.get("page"), "1"); assert.equal(h.table().rows.length, 0); assert.ok(h.calls.length <= 4);
});

test("option search can select an archived supplier beyond the first 100 and keeps it when search is cleared", async t => {
  const extra = { id: 160, code: "S160", name: "旧供应商", status: "archived" };
  const h = await mounted(t, { fetcher: call => call.params.has("optionsOnly") ? response({ companyId: 7, ...options, options: { ...options.options, suppliers: [extra] }, optionTotals: { suppliers: 1, warehouses: 1 }, capabilities: { canReadFinancial: true } }) : defaultResponse(call) });
  await h.change("查找供应商选项", "S160"); assert.equal(h.calls.at(-1).params.get("optionsOnly"), "1"); assert.match(text(h.input("收货供应商")), /旧供应商（已停用）/);
  await h.change("收货供应商", "160"); await h.change("查找供应商选项", ""); assert.equal(h.input("收货供应商").props.value, "160"); assert.match(text(h.input("收货供应商")), /已选供应商 #160/); await h.apply(); assert.equal(h.calls.at(-1).params.get("supplierId"), "160");
});

test("failed options are visible and retry is an actual read, not a dead button", async t => {
  let fail = true; const h = await mounted(t, { fetcher: call => call.params.has("optionsOnly") && fail ? Promise.reject(new Error("选项连接失败")) : defaultResponse(call) });
  await h.change("查找仓库选项", "W061"); assert.match(text(h.tree), /选项连接失败/); fail = false; await h.click("重试供应商和仓库选项"); assert.match(text(h.input("收货仓库")), /测试仓库/); assert.equal(h.calls.filter(call => call.params.has("optionsOnly")).length, 2);
});

test("original 100 lines paginate without rounding decimals or confusing net receipts with stock", async t => {
  const h = await mounted(t); await h.open(); assert.equal(h.table("lines").rows.length, 20); assert.equal(h.cell("lines", "quantity"), "999999999999.123456"); assert.equal(h.cell("lines", "price"), "¥123,456,789,012.123456"); assert.match(text(h.dialog()), /不代表仓库当前库存/);
  await h.change("收货原始明细跳转页码", "5"); await h.click("跳转", flatten(h.tree).find(node => node?.props?.["aria-label"] === "收货原始明细分页")); assert.equal(h.table("lines").rows[0].lineNumber, 81);
  await h.change("收货原始明细每页条数", "100"); assert.equal(h.table("lines").rows.length, 100); assert.equal(h.table("lines").rows.at(-1).lineNumber, 100); assert.equal(h.calls.filter(call => call.params.has("id") && !call.params.has("section")).length, 1);
});

test("returns and bills load independently from receipt ID and paginate on the server", async t => {
  const h = await mounted(t); await h.open(); assert.equal(h.table("returns").rows[0].id, 301); assert.equal(h.table("bills").rows[0].id, 501);
  await h.click("关联采购退货下一页"); assert.equal(h.table("returns").rows[0].id, 321); assert.equal(h.table("bills").rows[0].id, 501); assert.equal(h.calls.at(-1).params.get("id"), "11"); assert.equal(h.calls.at(-1).params.get("section"), "returns");
  await h.click("关联应付账单下一页"); assert.equal(h.table("bills").rows[0].id, 521); assert.equal(h.calls.at(-1).params.get("section"), "bills");
});

for (const [label, expected, prop] of [["打开原采购订单", 101, "onOpenPurchaseOrder"], ["打开原入库单", 201, "onOpenInventoryDocument"], ["RT-301", 301, "onOpenReturn"], ["退货库存单 #401", 401, "onOpenInventoryDocument"], ["AP-501", 501, "onOpenSettlementBill"]]) test(`source link ${label} passes the exact real ID then closes only after accepted navigation`, async t => {
  const calls = []; const h = await mounted(t, { props: { ...initial, [prop]: id => { calls.push(id); return true; } } }); await h.open();
  let control = buttons(h.tree, label)[0]; if (!control) control = label.startsWith("RT") ? h.cell("returns", "number") : label.startsWith("AP") ? h.cell("bills", "number") : h.cell("returns", "inventory");
  control.props.onClick(); await h.settle(); assert.deepEqual(calls, [expected]); assert.equal(h.navigation, 1); assert.equal(h.dialog(), undefined);
});

test("a declined workspace navigation preserves the receipt and no-callback cells are plain text", async t => {
  const h = await mounted(t, { props: { ...initial, onOpenPurchaseOrder: () => false } }); await h.open(); await h.click("打开原采购订单"); assert.ok(h.dialog()); assert.equal(h.navigation, 0);
  assert.equal(typeof h.cell("returns", "number"), "string"); assert.equal(typeof h.cell("bills", "number"), "string"); assert.equal(buttons(h.tree, "打开原入库单").length, 0);
});

test("registering a receipt opens the existing PO workflow and never sends a duplicate receiving mutation", async t => {
  const calls = []; const h = await mounted(t, { props: { ...initial, onOpenPurchasing: () => { calls.push("list"); }, onOpenPurchaseOrder: id => { calls.push(id); } } });
  await h.click("到采购订单登记收货"); await h.open(); await h.click("到原采购单登记收货"); assert.deepEqual(calls, ["list", 101]); assert.equal(h.calls.some(call => call.init.method === "POST"), false);
});

test("closed purchase order still shows true receipt but does not pretend it can receive again", async t => {
  const h = await mounted(t, { props: { ...initial, onOpenPurchaseOrder() {} }, fetcher: call => { if (!call.params.has("id") || call.params.has("section")) return defaultResponse(call); const value = detail(call.params); value.receipt.purchaseOrder.currentStatus = "closed"; return response(value); } });
  await h.open(); assert.match(text(h.dialog()), /剩余采购已结束/); assert.ok(buttons(h.tree, "打开原采购订单").length); assert.equal(buttons(h.tree, "到原采购单登记收货").length, 0);
});

test("missing either read permission sends no request; no finance.read neither displays nor requests payable data", async t => {
  for (const permissions of [[], ["suppliers.read"], ["inventory.read"], ["finance.read", "reports.export"]]) { const denied = await mounted(t, { props: { companyId: 7, permissions, targetId: 11 } }); assert.equal(denied.calls.length, 0); assert.match(text(denied.tree), /没有查看采购收货/); }
  const h = await mounted(t, { props: { companyId: 7, permissions: ["suppliers.read", "inventory.read"] } }); await h.open(); assert.equal(h.table("bills"), undefined); assert.equal(h.calls.some(call => call.params.get("section") === "bills"), false); assert.equal(buttons(h.tree, "打开原入库单").length, 0); assert.equal(typeof h.cell("returns", "number"), "string");
});

test("server financial capability denial also hides financial requests even if local permission is stale", async t => {
  const h = await mounted(t, { fetcher: call => { if (call.params.has("id") && !call.params.has("section")) { const value = detail(call.params); value.capabilities.canReadFinancial = false; delete value.receipt.billCount; return response(value); } return defaultResponse(call); } });
  await h.open(); assert.equal(h.table("bills"), undefined); assert.equal(h.calls.some(call => call.params.get("section") === "bills"), false);
});

for (const kind of ["company", "permissions", "unmount"]) test(`pending receipt responses and retained navigation cannot leak after ${kind} change`, async t => {
  let resolve, opened = 0; const original = { ...initial, onOpenPurchaseOrder: () => { opened++; } }; const h = await mounted(t, { props: original }); await h.open(); const stale = buttons(h.tree, "打开原采购订单")[0];
  // A fresh detail request remains unresolved when its owner is removed.
  const other = harness({ props: { ...original, targetId: 11 }, fetcher: call => call.params.has("id") ? new Promise(done => { resolve = () => done(response(detail(call.params))); }) : defaultResponse(call) }); t.after(() => other.unmount()); await other.settle();
  const pendingCall = other.calls.find(call => call.params.has("id")); assert.ok(pendingCall);
  if (kind === "unmount") { h.unmount(); other.unmount(); } else { const next = kind === "company" ? { ...original, companyId: 8 } : { ...original, permissions: [] }; await h.settle(next); await other.settle(next); }
  assert.equal(pendingCall.init.signal.aborted, true); const before = other.writes.length; resolve(); await tick(); assert.equal(other.writes.slice(before).some(item => !item.live), false); stale.props.onClick(); assert.equal(opened, 0);
  if (kind !== "unmount") assert.equal(h.dialog(), undefined);
});

test("closing a pending detail aborts the read and a late response does not reopen it", async t => {
  let resolve; const h = await mounted(t, { fetcher: call => call.params.has("id") ? new Promise(done => { resolve = () => done(response(detail(call.params))); }) : defaultResponse(call) });
  await h.open(); const call = h.calls.at(-1); await h.click("关闭"); assert.equal(call.init.signal.aborted, true); resolve(); await h.settle(); assert.equal(h.dialog(), undefined);
});

test("target IDs and repeat target request keys load the exact requested receipt and reset line pagination", async t => {
  const h = await mounted(t, { props: { ...initial, targetId: 11, targetRequestKey: 1 } }); assert.equal(h.table("lines").rows[0].lineNumber, 1);
  await h.click("收货原始明细下一页"); assert.equal(h.table("lines").rows[0].lineNumber, 21);
  await h.settle({ ...initial, targetId: 12, targetRequestKey: 2 }); assert.match(text(h.dialog()), /IN-202/); assert.equal(h.table("lines").rows[0].lineNumber, 1);
  const before = h.calls.filter(call => call.params.get("id") === "12" && !call.params.has("section")).length;
  await h.settle({ ...initial, targetId: 12, targetRequestKey: 3 }); assert.equal(h.calls.filter(call => call.params.get("id") === "12" && !call.params.has("section")).length, before + 1);
});

test("overlapping filter ABA reads cannot let an old response overwrite the current query", async t => {
  const pending = []; const h = await mounted(t, { fetcher: call => call.params.has("q") ? new Promise(done => pending.push({ call, done })) : defaultResponse(call) });
  await h.change("收货关键词", "A"); await h.apply(); await h.change("收货关键词", "B"); await h.apply(); await h.change("收货关键词", "A"); await h.apply();
  assert.equal(pending.length, 3); pending[2].done(response(listing(pending[2].call.params, { receipts: [row(33)] }))); await h.settle(); assert.equal(h.table().rows[0].id, 33);
  pending[0].done(response(listing(pending[0].call.params, { receipts: [row(77)] }))); pending[1].done(response(listing(pending[1].call.params, { receipts: [row(88)] }))); await h.settle(); assert.equal(h.table().rows[0].id, 33); assert.equal(pending[0].call.init.signal.aborted, true);
});

for (const scenario of ["invalid-json", "empty-success", "company-mismatch", "page-mismatch", "numeric-money"]) test(`malformed list ${scenario} is a visible failure, not empty success`, async t => {
  const h = await mounted(t, { fetcher: call => { const value = listing(call.params); if (scenario === "invalid-json") return { ok: true, status: 200, json: async () => { throw Error("bad json"); } }; if (scenario === "empty-success") return response({}); if (scenario === "company-mismatch") value.companyId = 99; if (scenario === "page-mismatch") value.page = 2; if (scenario === "numeric-money") value.receipts[0].amountIncludingTax = 139.49; return response(value); } });
  assert.ok(flatten(h.tree).some(node => node?.props?.role === "alert")); assert.equal(h.table().rows.length, 0); assert.equal(h.table().loading, false);
});

test("wrong detail or bill source IDs are rejected rather than becoming clickable links", async t => {
  const h = await mounted(t, { fetcher: call => { if (call.params.has("id") && !call.params.has("section")) { const value = detail(call.params); value.receipt.id = 999; return response(value); } return defaultResponse(call); } }); await h.open(); assert.match(text(h.dialog()), /收货单信息不一致/); assert.equal(h.table("lines"), undefined);
  const b = await mounted(t, { fetcher: call => { if (call.params.get("section") === "bills") { const value = children(call.params); value.bills[0].sourceId = 999; return response(value); } return defaultResponse(call); } }); await b.open(); assert.match(text(b.dialog()), /账单来源与当前收货单不一致/); assert.equal(b.table("bills").rows.length, 0);
});

test("failed list and child reads retry actual requests while leaving the source receipt visible", async t => {
  let failList = true, failReturns = true; const h = await mounted(t, { fetcher: call => !call.params.has("id") && failList || call.params.get("section") === "returns" && failReturns ? Promise.reject(new Error("暂时无法查询")) : defaultResponse(call) });
  assert.match(text(h.tree), /暂时无法查询/); failList = false; await h.click("刷新"); await h.open(); assert.ok(h.table("lines")); assert.match(text(h.dialog()), /暂时无法查询/); failReturns = false; await h.click("重试关联采购退货"); assert.equal(h.table("returns").rows.length, 20);
});

test("MDI detail uses existing viewport modal layout, inner scroll and bounded table configuration", async t => {
  const h = await mounted(t); await h.open(); const layer = flatten(h.tree).find(node => node?.type === "guarded-layer"); assert.match(layer.props.className, /\bmodal-layer\b/); assert.equal(String(h.dialog().props["aria-modal"]), "true"); assert.ok(buttons(h.tree, "关闭")[0].props["data-dialog-dismiss"]);
  const css = postcss.parse(await readFile(new URL("../app/components/PurchaseReceiptsPage.module.css", import.meta.url), "utf8"));
  const declarations = selector => { const result = {}; css.walkRules(rule => { if (rule.parent.type === "root" && rule.selectors.includes(selector)) rule.walkDecls(decl => { result[decl.prop] = decl.value; }); }); return result; };
  assert.equal(declarations(".modal:global(.modal-card)")["box-sizing"], "border-box"); assert.match(declarations(".modal:global(.modal-card)")["max-height"], /100dvh/); assert.equal(declarations(".modalBody").overflow, "auto"); assert.equal(declarations(".page")["min-width"], "0");
});

test("output actions receive applied filters rather than pending edits, no pagination, and precise receipt ID", async t => {
  const h = await mounted(t); const output = () => flatten(h.tree).filter(node => node?.type === "output-actions").map(node => node.props);
  assert.equal(output()[0].canExport, true); assert.equal(output()[0].disabled, false);
  await h.change("收货关键词", "尚未查询"); assert.equal(output()[0].filters.q, "");
  await h.apply(); assert.equal(output()[0].filters.q, "尚未查询"); assert.equal("page" in output()[0].filters, false);
  await h.click("采购收货下一页"); assert.equal("page" in output()[0].filters, false);
  await h.open(); assert.equal(output().find(item => item.receiptId).receiptId, 31); assert.equal(output().find(item => item.receiptId).filters, undefined);
  await h.settle({ ...initial, permissions: ["suppliers.read", "inventory.read"] }); assert.equal(output()[0].canExport, false);
});

test("output stays disabled while a newly applied query has not succeeded or has failed", async t => {
  let resolve; const h = await mounted(t, { fetcher: call => call.params.has("q") ? new Promise(done => { resolve = done; }) : defaultResponse(call) });
  await h.change("收货关键词", "等待查询"); await h.apply(); const output = () => flatten(h.tree).find(node => node?.type === "output-actions").props;
  assert.equal(output().disabled, true); resolve({ ok: false, status: 500, json: async () => ({ error: "查询失败" }) }); await h.settle(); assert.equal(output().disabled, true); assert.match(text(h.tree), /查询失败/);
});

for (const kind of ["truncated", "duplicate"]) test(`original detail ${kind} lines are rejected instead of displaying a misleading complete receipt`, async t => {
  const h = await mounted(t, { fetcher: call => { if (!call.params.has("id") || call.params.has("section")) return defaultResponse(call); const value = detail(call.params); if (kind === "truncated") value.receipt.lines.pop(); else value.receipt.lines[1] = value.receipt.lines[0]; return response(value); } });
  await h.open(); assert.match(text(h.dialog()), /原始明细不完整或重复/); assert.equal(h.table("lines"), undefined);
});

test("switching receipt targets aborts a pending old read; late source links cannot reopen the wrong document", async t => {
  let resolve; const h = await mounted(t, { props: { ...initial, targetId: 11, targetRequestKey: 1 }, fetcher: call => call.params.get("id") === "11" && !call.params.has("section") ? new Promise(done => { resolve = () => done(response(detail(call.params))); }) : defaultResponse(call) });
  const oldCall = h.calls.find(call => call.params.get("id") === "11"); await h.settle({ ...initial, targetId: 12, targetRequestKey: 2 }); assert.match(text(h.dialog()), /IN-202/); assert.equal(oldCall.init.signal.aborted, true); resolve(); await h.settle(); assert.match(text(h.dialog()), /IN-202/); assert.doesNotMatch(text(h.dialog()), /IN-201/);
});
