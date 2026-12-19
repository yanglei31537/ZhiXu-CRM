import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
import * as icons from "lucide-react";
const navigation = await import("../lib/inventory-source-navigation.ts");
const dates = await import("../lib/business-date.ts");
const numbers = await import("../lib/production-ui.ts");
const transferHelpers = await import("../lib/inventory-transfer-ui.ts");
const documentTypes = await import("../lib/inventory-document-types.ts");

const sources = Object.fromEntries(await Promise.all(["InventoryDocumentsPage", "InventoryTransfersPage"].map(async name => [name, await readFile(new URL(`../app/components/${name}.tsx`, import.meta.url), "utf8")])));
const tick = () => new Promise(resolve => setImmediate(resolve));
const all = ["inventory.read", "suppliers.read", "orders.read", "products.read", "inventory.write"];
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const text = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(text).join("") : text(node?.props?.children ?? "");
const find = (tree, predicate) => { const result = nodes(tree).find(predicate); assert.ok(result, "expected element"); return result; };
const named = (tree, name) => find(tree, node => node.type?.name === name);
const button = (tree, name) => find(tree, node => node.type === "button" && text(node) === name);
const document = { id: 1001, documentNumber: "STOCK-1001", documentType: "purchase_in", status: "posted", businessDate: "2026-01-01", lines: [], movements: [], relatedDocuments: [], sourceLinks: [{ module: "purchasing", id: 7, number: "PO-7", label: "采购订单" }] };
const transfer = { id: 7, transferNumber: "TRANSFER-7", documentId: 1002, revision: 1, status: "draft", sourceWarehouseName: "原料仓", targetWarehouseName: "目标仓", businessDate: "2026-01-01", lines: [], reversal: null };
const ok = body => ({ ok: true, status: 200, json: async () => body });

function harness(name, initialProps = {}, override) {
  let cursor = 0, navEpoch = 0; const slots = [], pending = [], calls = [];
  const props = { companyId: 5, permissions: all, ...initialProps };
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const react = { ...React,
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial; return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }]; },
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useEffect(effect, deps) { const i = cursor++, previous = slots[i]; if (!previous || !same(previous.deps, deps)) pending.push(() => { previous?.cleanup?.(); slots[i] = { deps, cleanup: effect() }; }); },
  };
  const exports = {}, component = name.replace("Page", "Workspace");
  const dependencies = { react, "react/jsx-runtime": jsx, "lucide-react": icons, "../../lib/inventory-source-navigation": navigation,
    "../../lib/business-date": dates, "../../lib/production-ui": numbers, "../../lib/inventory-transfer-ui": transferHelpers, "../../lib/inventory-document-types": documentTypes,
    "./CustomFieldValuesEditor": {default:Symbol("fields"),useCustomFieldDefinitions:()=>({ready:true,fields:[]})},
    "./InlineFieldSettings":{FieldSetupButton:Symbol("settings")},
    "./BusinessFields":{BusinessFields:Symbol("businessFields"),BusinessValues:Symbol("businessValues"),businessFieldPayload:()=>({})},
    "./ModalLayer": { default: Symbol("portal"), notifyWorkspaceNavigation() { navEpoch++; } }, "./ConfigurableDataTable": { default: Symbol("table") },
    "./useDialogDismissGuard": { useDialogDismissGuard: ({ onClose }) => ({ captureProps: {}, requestClose: onClose }) }, [`./${name}.module.css`]: { default: new Proxy({}, { get: (_, key) => String(key) }) },
  };
  vm.runInNewContext(ts.transpileModule(sources[name], { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText + `\nexports.Workspace=${component};`, {
    exports, Date, Intl, Error, URLSearchParams, AbortController, AbortSignal, queueMicrotask,
    fetch: async (url, init) => { calls.push({ url, init }); const result = override?.(url, init); if (result !== undefined) return result;
      if (name === "InventoryDocumentsPage") return ok(url.includes("&id=") ? { document } : { documents: [], total: 0, page: 1, pageSize: 20, options: { warehouses: [] } });
      return ok(url.includes("&id=") ? { transfer } : { transfers: [], total: 0, page: 1, pageSize: 20, options: { warehouses: [{ id: 1 }, { id: 2 }], products: [] } }); },
    require: name => { assert.ok(name in dependencies, name); return dependencies[name]; },
  });
  const h = { calls, get navigationCount() { return navEpoch; }, draw(extra = {}) { Object.assign(props, extra); cursor = 0; return exports.Workspace(props); }, flush() { pending.splice(0).forEach(effect => effect()); },
    async settle(extra = {}) { let tree = h.draw(extra); for (let i = 0; i < 4; i++) { h.flush(); await tick(); tree = h.draw(); } return tree; }, unmount() { slots.forEach(slot => slot?.cleanup?.()); } }; return h;
}

test("navigation permission matrix requires inventory plus the real business module and ignores unknown or invalid targets", () => {
  const expectations = [["purchasing", undefined, "suppliers.read"], ["purchase-receipts", undefined, "suppliers.read"], ["sales-fulfillment", undefined, "orders.read"], ["production", undefined, "products.read"], ["returns", "sales_return", "orders.read"], ["returns", "purchase_return", "suppliers.read"]];
  for (const [sourceModule, kind, permission] of expectations) {
    const link = { module: sourceModule, kind, id: 7, number: "X", label: "X" };
    assert.equal(navigation.canOpenInventorySource(link, ["inventory.read"]), false); assert.equal(navigation.canOpenInventorySource(link, [permission]), false);
    assert.equal(navigation.canOpenInventorySource(link, ["inventory.read", permission]), true);
  }
  for (const sourceModule of ["inventory-opening", "inventory-transfers", "inventory-stocktakes"]) {
    assert.equal(navigation.canOpenInventorySource({ module: sourceModule, id: 7 }, ["inventory.read"]), true);
    assert.equal(navigation.canOpenInventorySource({ module: sourceModule, id: 7 }, []), false);
  }
  for (const id of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) assert.equal(navigation.canOpenInventorySource({ module: "purchasing", id }, all), false);
  assert.equal(navigation.canOpenInventorySource({ module: "returns", id: 1 }, all), false);
  assert.equal(navigation.canOpenInventorySource({ module: "made-up", id: 1 }, all), false);
});

test("request identity is exact and supports a fresh request for the same positive safe ID", () => {
  assert.equal(navigation.inventorySourceRequestKey(7, "1"), '[7,"1"]'); assert.notEqual(navigation.inventorySourceRequestKey(7, "1"), navigation.inventorySourceRequestKey(7, 1));
  for (const id of [undefined, null, 0, -1, 1.2, NaN, Number.MAX_SAFE_INTEGER + 1]) assert.equal(navigation.inventorySourceRequestKey(id, 1), null);
});

test("stock source click carries genuine business ID, closes the old detail and suppresses focus restoration", async () => {
  const opened = [], h = harness("InventoryDocumentsPage", { targetId: 1001, targetRequestKey: 1, onOpenSource: target => opened.push(target) });
  let tree = await h.settle(); const body = named(tree, "DetailBody"), rendered = body.type(body.props);
  button(rendered, "查看采购订单来源 · PO-7").props.onClick(); tree = await h.settle();
  assert.deepEqual(opened, document.sourceLinks); assert.equal(h.navigationCount, 1); assert.equal(nodes(tree).some(node => node.type?.name === "Modal"), false);
});

test("source links without module permissions or callback stay non-actionable and opening-only legacy callback never exposes inert purchase buttons", async () => {
  for (const props of [{ permissions: ["inventory.read"], onOpenSource() {} }, { onOpenOpening() {} }, {}]) {
    const h = harness("InventoryDocumentsPage", { targetId: 1001, ...props }); const tree = await h.settle(); const body = named(tree, "DetailBody");
    assert.equal(nodes(body.type(body.props)).some(node => node.type === "button" && text(node).includes("采购订单来源")), false);
  }
  const opened = [], opening = { module: "inventory-opening", id: 17, number: "OPEN-17", label: "库存期初" };
  const h = harness("InventoryDocumentsPage", { targetId: 1001, onOpenOpening: id => opened.push(id) }, url => url.includes("&id=") ? ok({ document: { ...document, sourceLinks: [opening] } }) : undefined);
  const body = named(await h.settle(), "DetailBody"); button(body.type(body.props), "查看库存期初来源 · OPEN-17").props.onClick(); assert.deepEqual(opened, [17]);
});

test("transfer target opens exact transfer, reopens for new key and protects unsaved create form", async () => {
  const h = harness("InventoryTransfersPage", { targetId: 7, targetRequestKey: 1 }); let tree = await h.settle(); assert.equal(named(tree, "Summary").props.transfer.id, 7);
  named(tree, "Modal").props.onClose(); await h.settle(); const count = () => h.calls.filter(call => call.url.includes("&id=7")).length;
  const previous = count(); tree = await h.settle({ targetRequestKey: 2 }); assert.equal(count(), previous + 1);
  named(tree, "Modal").props.onClose(); tree = await h.settle(); button(tree, "新增调拨").props.onClick();
  tree = await h.settle({ targetRequestKey: 3 }); assert.ok(named(tree, "CreateForm")); assert.match(text(tree), /当前表单保留/); assert.equal(count(), previous + 1);
  named(tree, "CreateForm").props.onClose(); tree = await h.settle(); assert.equal(named(tree, "Summary").props.transfer.id, 7); assert.equal(count(), previous + 2);
  assert.equal(h.calls.some(call => call.init?.method === "POST"), false);
});

test("slow transfer details cannot overwrite a newer target or reopen a closed window", async () => {
  let late; const h = harness("InventoryTransfersPage", { targetId: 8, targetRequestKey: 1 }, url => url.includes("&id=8") ? new Promise(resolve => { late = resolve; }) : undefined);
  await h.settle(); let tree = await h.settle({ targetId: 7, targetRequestKey: 2 }); assert.equal(named(tree, "Summary").props.transfer.id, 7);
  late(ok({ transfer: { ...transfer, id: 8, transferNumber: "OLD-8" } })); tree = await h.settle(); assert.equal(named(tree, "Summary").props.transfer.id, 7);
  named(tree, "Modal").props.onClose(); tree = await h.settle(); assert.equal(nodes(tree).some(node => node.type?.name === "Modal"), false);
  h.unmount();
});
