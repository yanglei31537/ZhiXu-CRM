import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const model = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/purchase-receipts-output-model.ts", import.meta.url), "utf8")), { exports: model, URLSearchParams });
const compiled = compile(await readFile(new URL("../app/components/PurchaseReceiptOutputActions.tsx", import.meta.url), "utf8"));
const nodes = n => !n || typeof n !== "object" ? [] : Array.isArray(n) ? n.flatMap(nodes) : [n, ...nodes(n.props?.children)];
const words = n => typeof n === "string" || typeof n === "number" ? String(n) : Array.isArray(n) ? n.map(words).join("") : n?.props ? words(n.props.children) : "";
const find = (tree, type, label = "") => { const result = nodes(tree).find(n => n.type === type && words(n).includes(label)); assert.ok(result); return result; };
const tick = () => new Promise(resolve => setImmediate(resolve));
async function settle() { for (let i = 0; i < 6; i++) await tick(); }
function harness(fetch) {
  let cursor = 0; const slots = [], effects = [], cleanups = [], anchors = [], blobs = [], timers = [], revoked = [], exports = {};
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { slots[index] = value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect) { const index = cursor++; if (!(index in slots)) { slots[index] = true; effects.push(effect); } },
  };
  const deps = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/purchase-receipts-output-model": model };
  vm.runInNewContext(compiled + "\nexports.testing=OutputActions;", { exports, fetch, URLSearchParams, AbortController, AbortSignal, Error, Uint8Array,
    URL: { createObjectURL(blob) { blobs.push(blob); return `blob:receipt-${blobs.length}`; }, revokeObjectURL(url) { revoked.push(url); } },
    document: { body: { appendChild(a) { anchors.push(a); } }, createElement() { return { clicked: 0, removed: false, click() { this.clicked++; }, remove() { this.removed = true; } }; } },
    window: { setTimeout(fn) { timers.push(fn); } }, require: name => { assert.ok(deps[name], name); return deps[name]; } });
  return { exports, anchors, blobs, revoked, timers, draw(extra = {}) { cursor = 0; return exports.testing({ companyId: 7, receiptId: 8, canExport: true, ...extra }); }, effects() { effects.splice(0).forEach(fn => cleanups.push(fn())); }, unmount() { cleanups.forEach(fn => fn?.()); } };
}
const body = "\uFEFF收货单,金额\r\nPR8,0.39\r\n";
const response = (extra = {}, text = body) => new Response(text, { headers: { "Content-Type": "text/csv; charset=utf-8", "X-Receipt-Output-Scope": "detail", "X-Receipt-Id": "8", "X-Output-Company-Id": "7", "X-Export-Document-Count": "1", "X-Export-Row-Count": "2", "X-Receipt-Line-Count": "1", "X-Return-Line-Count": "1", "X-Output-Byte-Count": String(Buffer.byteLength(text)), "X-Snapshot-SHA256": "b".repeat(64), "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent("收货-PR8.csv")}`, ...extra } });

test("selected receipt print and download bind exact identity and synchronous double click only downloads once", async () => {
  let resolve; const calls = [], h = harness((url, init) => { calls.push({ url, init }); return new Promise(done => { resolve = done; }); });
  const tree = h.draw(); h.effects(); const link = find(tree, "a");
  assert.equal(new URL(link.props.href, "http://local").searchParams.get("id"), "8"); assert.equal(link.props.target, "_blank");
  find(tree, "button").props.onClick(); find(tree, "button").props.onClick(); assert.equal(calls.length, 1); assert.equal(find(h.draw(), "button").props.disabled, true);
  resolve(response()); await settle(); assert.equal(h.anchors.length, 1); assert.equal(h.anchors[0].download, "收货-PR8.csv"); assert.equal(h.anchors[0].clicked, 1); assert.equal(h.anchors[0].removed, true);
  assert.match(words(h.draw()), /1 行原收货及 1 行当前退货/); h.timers.forEach(fn => fn()); assert.equal(h.revoked.length, 1);
});

test("summary uses all applied receipt date filters and no page limit or unsupported empty parameters", async () => {
  const calls = [], props = { receiptId: undefined, filters: { q: "旧商品%_", dateFrom: "2015-01-01", dateTo: "2026-01-01", supplierId: "2", warehouseId: "3", purchaseOrderId: "4", returnState: "partial" } };
  const h = harness(async url => { calls.push(url); return response({ "X-Receipt-Id": "", "X-Receipt-Output-Scope": "summary", "X-Export-Row-Count": "105", "X-Export-Document-Count": "105", "X-Receipt-Line-Count": "0", "X-Return-Line-Count": "0" }); });
  const tree = h.draw(props); assert.equal(nodes(tree).filter(n => n.type === "a").length, 0); find(tree, "button", "汇总").props.onClick(); await settle();
  const params = new URL(calls[0], "http://local").searchParams;
  for (const [key, value] of Object.entries(props.filters)) assert.equal(params.get(key), value);
  assert.equal(params.has("page"), false); assert.equal(params.has("id"), false); assert.equal(h.anchors.length, 1); assert.match(words(h.draw(props)), /105 张收货单汇总.*不限当前页/);
});

for (const failure of ["permission", "company", "identity", "scope", "hash", "format", "rows", "documents", "bytes", "empty", "oversize", "bom", "filename", "network"]) test(`invalid ${failure} export never downloads or reports success`, async () => {
  const h = harness(async () => {
    if (failure === "network") throw new Error("网络中断");
    if (failure === "permission") return Response.json({ error: "没有导出权限" }, { status: 403 });
    const changes = { company: { "X-Output-Company-Id": "9" }, identity: { "X-Receipt-Id": "9" }, scope: { "X-Receipt-Output-Scope": "summary" }, hash: { "X-Snapshot-SHA256": "" }, format: { "Content-Type": "text/html" }, rows: { "X-Export-Row-Count": "1" }, documents: { "X-Export-Document-Count": "2" }, bytes: { "X-Output-Byte-Count": "5" }, empty: { "X-Output-Byte-Count": "0" }, oversize: { "X-Output-Byte-Count": String(8 * 1024 * 1024 + 1) }, filename: { "Content-Disposition": "attachment; filename*=UTF-8''test.exe" } };
    return response(changes[failure] ?? {}, failure === "bom" ? "no bom" : failure === "empty" ? "" : body);
  });
  find(h.draw(), "button").props.onClick(); await settle(); assert.equal(h.anchors.length, 0); assert.equal(h.blobs.length, 0); assert.ok(nodes(h.draw()).some(n => n.props?.role === "alert"));
});

test("unmount, permission, company and filter changes invalidate pending output, stale handlers cannot download", async () => {
  let resolve, signal; const h = harness((_url, init) => { signal = init.signal; return new Promise(done => { resolve = done; }); });
  const tree = h.draw(); h.effects(); find(tree, "button").props.onClick(); h.unmount(); assert.equal(signal.aborted, true); resolve(response()); await settle(); find(tree, "button").props.onClick(); assert.equal(h.anchors.length, 0);
  const props = { companyId: 7, receiptId: 8, canExport: true }, key = h.exports.default(props).key;
  for (const extra of [{ companyId: 9 }, { canExport: false }, { disabled: true }, { receiptId: 9 }, { receiptId: undefined, filters: { q: "changed" } }]) assert.notEqual(h.exports.default({ ...props, ...extra }).key, key);
});

test("permissions and disabled states do not send a request; filenames are sanitized", async () => {
  const no = harness(() => assert.fail("unexpected export")); assert.equal(no.draw({ canExport: false }), null); const disabled = no.draw({ disabled: true }); find(disabled, "button").props.onClick(); assert.equal(find(disabled, "a").props.href, undefined);
  const h = harness(async () => response({ "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent("../奇怪:名字.csv")}` })); find(h.draw(), "button").props.onClick(); await settle(); assert.equal(h.anchors[0].download, ".._奇怪_名字.csv");
});
