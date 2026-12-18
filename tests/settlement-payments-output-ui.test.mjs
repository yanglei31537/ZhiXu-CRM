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
vm.runInNewContext(compile(await readFile(new URL("../lib/settlement-payments-output-model.ts", import.meta.url), "utf8")), { exports: model, URLSearchParams });
const compiled = compile(await readFile(new URL("../app/components/SettlementPaymentsExportButton.tsx", import.meta.url), "utf8"));
const nodes = n => !n || typeof n !== "object" ? [] : Array.isArray(n) ? n.flatMap(nodes) : [n, ...nodes(n.props?.children)];
const words = n => typeof n === "string" || typeof n === "number" ? String(n) : Array.isArray(n) ? n.map(words).join("") : n?.props ? words(n.props.children) : "";
const button = tree => { const result = nodes(tree).find(n => n.type === "button"); assert.ok(result); return result; };
const tick = () => new Promise(resolve => setImmediate(resolve));
async function settle() { for (let i = 0; i < 6; i++) await tick(); }
const filters = { q: "", dateFrom: "", dateTo: "", direction: "", cashDirection: "", eventType: "", status: "", accountId: null, billId: null, sourceType: "", sourceId: null };
function harness(fetch, throwClick = false) {
  let cursor = 0; const slots = [], effects = [], cleanups = [], anchors = [], blobs = [], timers = [], revoked = [], exports = {};
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { slots[index] = value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect) { const index = cursor++; if (!(index in slots)) { slots[index] = true; effects.push(effect); } },
  };
  const deps = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/settlement-payments-output-model": model };
  vm.runInNewContext(compiled + "\nexports.testing=ExportButton;", { exports, fetch, URLSearchParams, AbortController, AbortSignal, Error, Uint8Array,
    URL: { createObjectURL(blob) { blobs.push(blob); return `blob:payment-${blobs.length}`; }, revokeObjectURL(url) { revoked.push(url); } },
    document: { body: { appendChild(a) { anchors.push(a); } }, createElement() { return { clicked: 0, removed: false, click() { if (throwClick) throw new Error("浏览器拒绝下载"); this.clicked++; }, remove() { this.removed = true; } }; } },
    window: { setTimeout(fn) { timers.push(fn); } }, require: name => { assert.ok(deps[name], name); return deps[name]; } });
  return { exports, anchors, blobs, revoked, timers, draw(extra = {}) { cursor = 0; return exports.testing({ companyId: 7, filters, canExport: true, ...extra }); }, effects() { effects.splice(0).forEach(fn => cleanups.push(fn())); }, unmount() { cleanups.forEach(fn => fn?.()); } };
}
const body = "\uFEFF流水ID,金额\r\n12,1.00\r\n";
const response = (extra = {}, text = body, selection = filters) => new Response(text, { headers: { "Content-Type": "text/csv; charset=utf-8", "X-Output-Company-Id": "7", "X-Output-Filter-Key": encodeURIComponent(model.settlementPaymentFilterKey(selection)), "X-Export-Row-Count": "1", "X-Export-Summary-Count": "1", "X-Output-Byte-Count": String(Buffer.byteLength(text)), "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent("收付款记录.csv")}`, ...extra } });

test("real download handler uses exact applied filters and synchronous lock, then cleans URL and never claims bank execution", async () => {
  let resolve; const calls = [], selected = { ...filters, q: "退款%_", dateFrom: "2016-01-01", dateTo: "2026-01-01", accountId: 4, direction: "payable", cashDirection: "inflow", eventType: "refund", status: "reversed", sourceType: "purchase_receipt", sourceId: 8, billId: 9 };
  const h = harness((url, init) => { calls.push({ url, init }); return new Promise(done => { resolve = done; }); });
  const tree = h.draw({ filters: selected }); h.effects(); button(tree).props.onClick(); button(tree).props.onClick(); assert.equal(calls.length, 1); assert.equal(button(h.draw({ filters: selected })).props.disabled, true);
  const uri = new URL(calls[0].url, "http://localhost"); assert.equal(uri.pathname, "/api/settlement-payments/output");
  for (const [key, value] of Object.entries(selected)) assert.equal(uri.searchParams.get(key), String(value));
  assert.equal(uri.searchParams.has("page"), false); assert.equal(calls[0].init.credentials, "same-origin");
  resolve(response({}, body, selected)); await settle(); assert.equal(h.anchors.length, 1); assert.equal(h.anchors[0].download, "收付款记录.csv"); assert.equal(h.anchors[0].clicked, 1); assert.equal(h.anchors[0].removed, true);
  assert.match(words(h.draw({ filters: selected })), /1 条收付款记录.*不限当前页/); assert.doesNotMatch(words(h.draw({ filters: selected })), /已付款|银行成功/);
  h.timers.forEach(fn => fn()); assert.equal(h.revoked.length, 1);
});
for (const failure of ["permission", "company", "filters", "format", "rows", "summaries", "bytes", "empty", "oversize", "bom", "filename", "network"]) test(`invalid ${failure} export never downloads`, async () => {
  const h = harness(async () => {
    if (failure === "network") throw new Error("网络中断");
    if (failure === "permission") return Response.json({ error: "没有导出权限" }, { status: 403 });
    const changes = { company: { "X-Output-Company-Id": "9" }, filters: { "X-Output-Filter-Key": "{}" }, format: { "Content-Type": "text/html" }, rows: { "X-Export-Row-Count": "20001" }, summaries: { "X-Export-Summary-Count": "0" }, bytes: { "X-Output-Byte-Count": "5" }, empty: { "X-Output-Byte-Count": "0" }, oversize: { "X-Output-Byte-Count": String(8 * 1024 * 1024 + 1) }, filename: { "Content-Disposition": "attachment; filename*=UTF-8''test.exe" } };
    return response(changes[failure] ?? {}, failure === "bom" ? "no bom" : failure === "empty" ? "" : body);
  });
  button(h.draw()).props.onClick(); await settle(); assert.equal(h.anchors.length, 0); assert.equal(h.blobs.length, 0); assert.ok(nodes(h.draw()).some(n => n.props?.role === "alert"));
});
test("empty matching result is a valid header-only download, not a failed payment action", async () => {
  const h = harness(async () => response({ "X-Export-Row-Count": "0", "X-Export-Summary-Count": "0" }, "\uFEFF流水ID,金额\r\n"));
  button(h.draw()).props.onClick(); await settle(); assert.equal(h.anchors.length, 1); assert.match(words(h.draw()), /0 条收付款记录/);
});
test("unmount, company, permissions and applied query changes suppress late downloads and abort pending fetch", async () => {
  let resolve, signal; const h = harness((_url, init) => { signal = init.signal; return new Promise(done => { resolve = done; }); });
  const tree = h.draw(); h.effects(); button(tree).props.onClick(); h.unmount(); assert.equal(signal.aborted, true); resolve(response()); await settle(); button(tree).props.onClick(); assert.equal(h.anchors.length, 0);
  const props = { companyId: 7, canExport: true, filters }, key = h.exports.default(props).key;
  for (const extra of [{ companyId: 9 }, { canExport: false }, { disabled: true }, { filters: { ...filters, direction: "payable" } }]) assert.notEqual(h.exports.default({ ...props, ...extra }).key, key);
});
test("disabled and unauthorized controls cannot fetch and output filenames are sanitized", async () => {
  const h = harness(() => assert.fail("unexpected fetch")); assert.equal(h.draw({ canExport: false }), null); button(h.draw({ disabled: true })).props.onClick();
  const good = harness(async () => response({ "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent("../收付款:记录.csv")}` })); button(good.draw()).props.onClick(); await settle(); assert.equal(good.anchors[0].download, ".._收付款_记录.csv");
});
test("browser click failure still releases URL and keeps failure inline, not false success", async () => {
  const h = harness(async () => response(), true); button(h.draw()).props.onClick(); await settle(); assert.ok(h.anchors[0].removed); h.timers.forEach(fn => fn()); assert.equal(h.revoked.length, 1); assert.match(words(h.draw()), /浏览器拒绝下载/); assert.doesNotMatch(words(h.draw()), /已生成/);
});
test("filter output identity is stable and excludes arbitrary paging or payload properties", () => {
  const uri = new URL(model.settlementPaymentOutputUrl(7, { ...filters, page: 50, payload: { amount: "999" }, q: "  旧单  " }), "http://local");
  assert.equal(uri.searchParams.get("q"), "旧单"); assert.equal(uri.searchParams.has("page"), false); assert.equal(uri.searchParams.has("payload"), false);
});
