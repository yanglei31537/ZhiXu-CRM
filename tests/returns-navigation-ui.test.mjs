import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
const bill = { billId: 92, billNumber: "AR-92", direction: "receivable", status: "refund_due", allocatedAmount: "20.00", amount: "50.00", paidAmount: "50.00", creditedAmount: "20.00", outstandingAmount: "0.00", refundDueAmount: "20.00" };
const detail = { id: 8, returnNumber: "RT-8", kind: "sales_return", sourceType: "sales_shipment", sourceId: 11, sourceNumber: "SHIP-11", sourceInventoryDocument: { id: 711, documentNumber: "OUT-711" }, inventoryDocument: { id: 712, documentNumber: "IN-712" }, warehouseId: 2, warehouseName: "主仓", partyName: "客户", businessDate: "2026-01-05", reason: "验收部分退货", amountExcludingTax: "20.00", taxAmount: "0.00", amountIncludingTax: "20.00", stockCostAmount: "4.00", costDifferenceAmount: "16.00", financialStatus: "credited", createdBy: "审核人", createdAt: "2026-01-05", lines: [], financial: { creditId: 30, creditNumber: "CR-30", amount: "20.00", appliedAmount: "20.00", unallocatedAmount: "0.00", refundDueAmount: "20.00", bills: [bill] } };
const permissions = ["inventory.read", "orders.read", "suppliers.read", "finance.read"];
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate = () => true) => { const result = nodes(tree).find(node => node.type === type && predicate(node.props)); assert.ok(result, `missing ${String(type)}`); return result; };
const button = (tree, label) => find(tree, "button", props => words(props.children) === label);
const named = (tree, name) => { const result = nodes(tree).find(node => node.type?.name === name); assert.ok(result, `missing ${name}`); return result; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function harness(component = "ReturnTraceLinks", props = {}) {
  const slots = [], effects = [], timers = new Map(), calls = []; let cursor = 0, timerId = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) { const index = cursor++, previous = slots[index]; if (!previous || !same(previous.deps, deps)) effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; }); },
    useCallback(callback, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, callback }; return slots[index].callback; },
  };
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons,
    "./BusinessFields": {
      BusinessFields: Symbol("business-fields"), BusinessValues: Symbol("business-values"),
      businessFieldPayload: form => form?.businessFields ? { businessFields: form.businessFields } : {},
    },
    "../../lib/business-date": dates,
    "./OperationsExportButton": { default: Symbol("export") }, "./ConfigurableDataTable": { default: Symbol("table") }, "./ModalLayer": { default: Symbol("portal") },
    "./useDialogDismissGuard": { useDialogDismissGuard: () => ({ captureProps: {}, requestClose() {} }) },
    "./PurchasingPage.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) }, "./ReturnsPage.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) },
  }, exports = {};
  vm.runInNewContext(compile(source) + "\nexports.test={ReturnTraceLinks,ReturnsWorkspace};", { exports, Date, Intl, Error, AbortController, URLSearchParams,
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => url.includes("&id=") ? { returnDocument: detail } : { returns: [detail], total: 1, page: 1, pageSize: 20, sources: [] } }; },
    window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); }, requestAnimationFrame() { return 0; }, cancelAnimationFrame() {} },
    require: name => { assert.ok(name in dependencies, name); return dependencies[name]; },
  });
  return { calls, tableType: dependencies["./ConfigurableDataTable"].default,
    draw(extra = {}) { cursor = 0; return exports.test[component]({ companyId: 5, detail, permissions, busy: false, ...props, ...extra }); },
    flush() { effects.splice(0).forEach(effect => effect()); }, runTimers() { const jobs = [...timers.values()]; timers.clear(); jobs.forEach(job => job()); },
  };
}

test("return links use real inventory document ids, never shipment/receipt ids, and explicit bill ids", () => {
  const opened = [], h = harness("ReturnTraceLinks", { onInventory: id => opened.push(["inventory", id]), onBill: id => opened.push(["bill", id]) });
  const tree = h.draw(); button(tree, "OUT-711").props.onClick(); button(tree, "IN-712").props.onClick(); button(tree, "查看抵减账单 AR-92").props.onClick();
  assert.deepEqual(opened, [["inventory", 711], ["inventory", 712], ["bill", 92]]);
  for (const label of ["OUT-711", "IN-712", "查看抵减账单 AR-92"]) { const props = button(tree, label).props; assert.equal(props.type, "button"); assert.equal(props["data-dialog-dismiss"], true); }
  assert.match(words(tree), /原销售发货库存单.*本次退货入库单/); assert.doesNotMatch(source, /href="#\/settlements"/);
});

test("purchase returns label the original receipt and new outbound stock document", () => {
  const tree = harness("ReturnTraceLinks", { detail: { ...detail, kind: "purchase_return", sourceType: "purchase_receipt" } }).draw();
  assert.match(words(tree), /原采购收货库存单.*本次退货出库单/);
});

test("unavailable documents and unallocated or legacy credit summaries never invent links", () => {
  for (const financial of [null, { ...detail.financial, bills: undefined }, { ...detail.financial, bills: [] }]) {
    const tree = harness("ReturnTraceLinks", { detail: { ...detail, sourceInventoryDocument: null, inventoryDocument: null, financial }, onInventory() { assert.fail(); }, onBill() { assert.fail(); } }).draw();
    assert.equal(nodes(tree).filter(node => node.type === "button").length, 0); assert.match(words(tree), /不会用发货 \/ 收货编号代替/);
    assert.match(words(tree), financial === null ? /尚无退货信用摘要/ : financial.bills === undefined ? /刷新处理状态/ : /没有可定位的抵减账单/);
  }
});

test("finance privilege is checked again by rendering even if an old DTO carries credit and bills", () => {
  const tree = harness("ReturnTraceLinks", { permissions: ["inventory.read"], onInventory() {}, onBill() { assert.fail(); } }).draw();
  assert.doesNotMatch(words(tree), /AR-92|CR-30|实际抵减账单|20\.00/); assert.equal(nodes(tree).filter(node => node.type === "button").length, 2);
  const noInventory = harness("ReturnTraceLinks", { permissions: ["finance.read"], onInventory() { assert.fail(); }, onBill() {} }).draw();
  assert.equal(nodes(noInventory).filter(node => node.type === "button").length, 1); assert.match(words(noInventory), /没有查看库存单据的权限/);
});

test("multiple allocated bills remain separate, show current balances, and paginate without form dirtiness", () => {
  const opened = [], bills = Array.from({ length: 41 }, (_unused, i) => ({ ...bill, billId: 100 + i, billNumber: `AR-${100 + i}`, allocatedAmount: `${i + 1}.00` }));
  const h = harness("ReturnTraceLinks", { detail: { ...detail, financial: { ...detail.financial, bills } }, onBill: id => opened.push(id) }); let tree = h.draw();
  assert.match(words(tree), /已分配到 41 张账单，请选择/); assert.match(words(tree), /可能含其他退货或收付款影响/);
  assert.equal(nodes(tree).filter(node => node.type === "tr").length, 21); assert.ok(find(tree, "div", props => props["data-workspace-filter"]));
  find(tree, "input", props => props["aria-label"] === "抵减账单页码").props.onChange({ target: { value: "3" } }); tree = h.draw(); button(tree, "跳转").props.onClick(); tree = h.draw();
  assert.equal(nodes(tree).filter(node => node.type === "tr").length, 2); button(tree, "查看抵减账单 AR-140").props.onClick(); assert.deepEqual(opened, [140]);
  assert.doesNotMatch(words(tree), /AR-100/);
});

test("busy trace navigation cannot be clicked and absent destination adapters remain honest", () => {
  const tree = harness("ReturnTraceLinks", { busy: true, onInventory() {}, onBill() {} }).draw();
  for (const node of nodes(tree).filter(node => node.type === "button")) assert.equal(node.props.disabled, true);
  const disconnected = harness().draw(); assert.equal(nodes(disconnected).filter(node => node.type === "button").length, 0);
  assert.match(words(disconnected), /库存单据窗口未连接/); assert.match(words(disconnected), /账单窗口未连接/);
});

for (const target of ["inventory", "bill"]) test(`workspace closes the source detail before opening the exact ${target} MDI target`, async () => {
  const opened = []; let h;
  h = harness("ReturnsWorkspace", { onOpenInventoryDocument: id => { assert.ok(!nodes(h.draw()).some(node => node.type?.name === "Modal")); opened.push(["inventory", id]); }, onOpenSettlementBill: id => { assert.ok(!nodes(h.draw()).some(node => node.type?.name === "Modal")); opened.push(["bill", id]); } });
  h.draw(); h.flush(); h.runTimers(); await tick(); let tree = h.draw(); const table = find(tree, h.tableType);
  table.props.columns[0].render(detail).props.onClick(); await tick(); tree = h.draw(); assert.ok(named(tree, "Modal")); const trace = named(tree, "ReturnTraceLinks");
  trace.props[target === "inventory" ? "onInventory" : "onBill"](target === "inventory" ? 711 : 92);
  assert.deepEqual(opened, [[target, target === "inventory" ? 711 : 92]]); assert.ok(h.calls.every(call => !call.init?.method || call.init.method === "GET"));
});

test("workspace callbacks validate permissions and IDs as well as hiding inaccessible buttons", async () => {
  const opened = [], h = harness("ReturnsWorkspace", { permissions: ["orders.read"], onOpenInventoryDocument: id => opened.push(id), onOpenSettlementBill: id => opened.push(id) });
  h.draw(); h.flush(); h.runTimers(); await tick(); find(h.draw(), h.tableType).props.columns[0].render(detail).props.onClick(); await tick();
  const trace = named(h.draw(), "ReturnTraceLinks"); trace.props.onInventory(711); trace.props.onBill(92); trace.props.onBill(-1); assert.deepEqual(opened, []); assert.ok(named(h.draw(), "Modal"));
});
