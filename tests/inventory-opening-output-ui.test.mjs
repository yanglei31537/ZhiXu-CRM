import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";

const source = await readFile(new URL("../app/components/InventoryOpeningOutputActions.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const words = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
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
    URL: { createObjectURL(blob) { blobs.push(blob); return `blob:opening-${blobs.length}`; }, revokeObjectURL() {} },
    document: { body: { appendChild(anchor) { anchors.push(anchor); } }, createElement() { return { clicked: 0, removed: false, click() { this.clicked++; }, remove() { this.removed = true; } }; } },
    window: { setTimeout(fn) { timers.push(fn); } },
    require: name => { assert.ok(dependencies[name], name); return dependencies[name]; },
  });
  const props = { companyId: 5, openingId: 17, revision: 2, canExport: true };
  return { anchors, blobs, exports, draw(extra = {}) { cursor = 0; return exports.testing({ ...props, ...extra }); }, effects() { effects.splice(0).forEach(fn => cleanups.push(fn())); }, unmount() { cleanups.forEach(fn => fn?.()); } };
}
const response = (extra = {}) => new Response("\uFEFF期初单,成本\r\nOP17,3.703701\r\n", { headers: { "Content-Type": "text/csv; charset=utf-8", "X-Opening-Output-Scope": "detail", "X-Opening-Id": "17", "X-Opening-Revision": "2", "X-Export-Row-Count": "1", "X-Snapshot-SHA256": "a".repeat(64), "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent("期初-v2.csv")}`, ...extra } });

test("opening detail preview binds selected id/revision, download has synchronous double-click protection", async () => {
  const calls = []; let resolve;
  const h = harness((url, init) => { calls.push({ url, init }); return new Promise(done => { resolve = done; }); });
  const tree = h.draw(); h.effects();
  const preview = find(tree, "a"); assert.equal(preview.props.href, "/api/inventory/opening/output?companyId=5&id=17&revision=2&format=html"); assert.equal(preview.props.target, "_blank");
  find(tree, "button").props.onClick(); find(tree, "button").props.onClick(); assert.equal(calls.length, 1);
  assert.equal(find(h.draw(), "button").props.disabled, true); assert.equal(find(h.draw(), "a").props.href, undefined);
  resolve(response()); await tick(); await tick();
  assert.equal(h.anchors.length, 1); assert.equal(h.anchors[0].download, "期初-v2.csv"); assert.equal(h.anchors[0].clicked, 1); assert.equal(h.anchors[0].removed, true);
  assert.deepEqual(Array.from(new Uint8Array(await h.blobs[0].arrayBuffer()).slice(0, 3)), [0xef, 0xbb, 0xbf]);
  assert.match(words(h.draw()), /V2 本单 1 行明细.*浏览器将处理下载/);
});
test("list export uses all applied server filters without current-page restriction and no fake print action", async () => {
  const calls = [], props = { openingId: undefined, revision: undefined, q: "已查询 % 关键字", status: "reversed", warehouseId: "6" };
  const h = harness(async url => { calls.push(url); return response({ "X-Opening-Output-Scope": "list", "X-Export-Row-Count": "105" }); });
  const tree = h.draw(props); assert.equal(nodes(tree).filter(n => n.type === "a").length, 0); find(tree, "button").props.onClick(); await tick(); await tick();
  const params = new URL(calls[0], "http://local").searchParams;
  assert.equal(params.get("q"), props.q); assert.equal(params.get("status"), "reversed"); assert.equal(params.get("warehouseId"), "6"); assert.equal(params.has("page"), false); assert.equal(params.has("id"), false);
  assert.match(words(h.draw(props)), /全部 105 张.*不限当前页/);
});
for (const failure of ["permission", "revision", "identity", "scope", "hash", "format", "network", "empty", "oversize"]) test(`opening ${failure} failure creates no misleading download`, async () => {
  const h = harness(async () => {
    if (failure === "permission") return Response.json({ error: "没有导出权限" }, { status: 403 });
    if (failure === "network") throw new Error("网络中断");
    if (failure === "revision") return response({ "X-Opening-Revision": "3" });
    if (failure === "identity") return response({ "X-Opening-Id": "18" });
    if (failure === "scope") return response({ "X-Opening-Output-Scope": "list" });
    if (failure === "hash") return response({ "X-Snapshot-SHA256": "" });
    if (failure === "format") return response({ "Content-Type": "text/html" });
    const result = response(); result.blob = async () => ({ size: failure === "empty" ? 0 : 8 * 1024 * 1024 + 1 }); return result;
  });
  find(h.draw(), "button").props.onClick(); await tick(); await tick();
  assert.equal(h.anchors.length, 0); assert.equal(h.blobs.length, 0); assert.ok(nodes(h.draw()).some(n => n.props?.role === "alert"));
});
test("unmount aborts pending generation; company/filter/version/permission changes remount scoped controls", async () => {
  let resolve, signal; const h = harness((_url, init) => { signal = init.signal; return new Promise(done => { resolve = done; }); });
  find(h.draw(), "button").props.onClick(); h.effects(); h.unmount(); assert.equal(signal.aborted, true); resolve(response()); await tick(); await tick(); assert.equal(h.anchors.length, 0);
  const base = { companyId: 5, openingId: 17, revision: 2, canExport: true }, key = h.exports.default(base).key;
  for (const extra of [{ companyId: 6 }, { revision: 3 }, { canExport: false }, { openingId: undefined, q: "a", status: "", warehouseId: "" }]) assert.notEqual(h.exports.default({ ...base, ...extra }).key, key);
});
test("permission and disabled states cannot generate downloads", () => {
  const h = harness(() => assert.fail("unexpected export request")); assert.equal(h.draw({ canExport: false }), null);
  const tree = h.draw({ disabled: true }); assert.equal(find(tree, "a").props.href, undefined); find(tree, "button").props.onClick(); assert.equal(h.anchors.length, 0);
});
