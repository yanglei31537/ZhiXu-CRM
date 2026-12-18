import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/QuotationOutputActions.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" ? node : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const find = (tree, type) => { const found = nodes(tree).find(node => node.type === type); assert.ok(found); return found; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function harness(fetch) {
  let cursor = 0; const slots = [], effects = [], cleanups = [], anchors = [], blobs = [], timers = [], exports = {};
  const react = { ...React,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { slots[index] = value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect) { const index = cursor++; if (!(index in slots)) { slots[index] = true; effects.push(effect); } },
  };
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons };
  vm.runInNewContext(compiled + "\nexports.testing=OutputActions;", {
    exports, fetch, URLSearchParams, AbortController, AbortSignal, Error,
    URL: { createObjectURL(blob) { blobs.push(blob); return `blob:output-${blobs.length}`; }, revokeObjectURL() {} },
    document: { body: { appendChild(anchor) { anchors.push(anchor); } }, createElement() { return { clicked: 0, removed: false, click() { this.clicked++; }, remove() { this.removed = true; } }; } },
    window: { setTimeout(fn) { timers.push(fn); } },
    require: name => { assert.ok(dependencies[name], name); return dependencies[name]; },
  });
  const props = { companyId: 5, quotationId: 17, revision: 2, canExport: true };
  return { anchors, blobs, timers, exports, draw(extra = {}) { cursor = 0; return exports.testing({ ...props, ...extra }); }, effects() { effects.splice(0).forEach(fn => cleanups.push(fn())); }, unmount() { cleanups.forEach(fn => fn?.()); } };
}
const csvResponse = (extra = {}) => new Response("\uFEFF报价单号,金额\r\nQT-17,339.00\r\n", { headers: { "Content-Type": "text/csv; charset=utf-8", "X-Quotation-Revision": "2", "X-Export-Row-Count": "1", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent("报价-v2.csv")}`, ...extra } });

test("actual output controls bind immutable version in preview and lock double-download synchronously", async () => {
  const calls = []; let resolve;
  const h = harness((url, init) => { calls.push({ url, init }); return new Promise(done => { resolve = done; }); });
  let tree = h.draw(); h.effects();
  const preview = find(tree, "a"); assert.equal(preview.props.target, "_blank"); assert.equal(preview.props.rel, "noopener noreferrer");
  assert.equal(preview.props.href, "/api/quotations/document?companyId=5&id=17&revision=2&format=html");
  const button = find(tree, "button"); assert.equal(button.props.type, "button"); button.props.onClick(); button.props.onClick();
  assert.equal(calls.length, 1); assert.ok(calls[0].url.endsWith("revision=2&format=csv")); assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(find(h.draw(), "button").props.disabled, true); assert.equal(find(h.draw(), "a").props.href, undefined);
  resolve(csvResponse()); await tick(); await tick(); tree = h.draw();
  assert.equal(h.anchors.length, 1); assert.equal(h.anchors[0].download, "报价-v2.csv"); assert.equal(h.anchors[0].clicked, 1); assert.equal(h.anchors[0].removed, true);
  assert.deepEqual(Array.from(new Uint8Array(await h.blobs[0].arrayBuffer()).slice(0, 3)), [0xef, 0xbb, 0xbf]);
  assert.match(words(tree), /已生成 v2 本单 1 行明细/); assert.equal(find(tree, "button").props.disabled, false);
});

for (const failure of ["permission", "format", "revision", "network"]) test(`quotation download ${failure} failure shows inline error without creating a misleading file`, async () => {
  const h = harness(async () => {
    if (failure === "permission") return Response.json({ error: "没有导出权限" }, { status: 403 });
    if (failure === "format") return csvResponse({ "Content-Type": "text/html" });
    if (failure === "revision") return csvResponse({ "X-Quotation-Revision": "3" });
    throw new Error("网络中断，请重试");
  });
  find(h.draw(), "button").props.onClick(); await tick(); await tick(); const tree = h.draw();
  assert.equal(h.anchors.length, 0); assert.equal(h.blobs.length, 0);
  assert.ok(nodes(tree).some(node => node.props?.role === "alert")); assert.doesNotMatch(words(tree), /已生成 v/);
});

test("changing company/version or closing quotation aborts pending download and suppresses late browser side effects", async () => {
  let resolve, signal; const h = harness((_url, init) => { signal = init.signal; return new Promise(done => { resolve = done; }); });
  const tree = h.draw(); h.effects(); find(tree, "button").props.onClick(); h.unmount();
  assert.equal(signal.aborted, true); resolve(csvResponse()); await tick(); await tick();
  assert.equal(h.anchors.length, 0); assert.equal(h.blobs.length, 0);
  const a = h.exports.default({ companyId: 5, quotationId: 17, revision: 2, canExport: true });
  const b = h.exports.default({ companyId: 6, quotationId: 17, revision: 2, canExport: true });
  const c = h.exports.default({ companyId: 5, quotationId: 17, revision: 3, canExport: true });
  assert.notEqual(a.key, b.key); assert.notEqual(a.key, c.key);
});

test("no-export or disabled state cannot trigger output via the component", () => {
  const h = harness(() => assert.fail("unexpected output request"));
  assert.equal(h.draw({ canExport: false }), null);
  const tree = h.draw({ disabled: true }); assert.equal(find(tree, "a").props.href, undefined); assert.equal(find(tree, "button").props.disabled, true);
  find(tree, "button").props.onClick(); assert.equal(h.anchors.length, 0);
});
