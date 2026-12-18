import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as runtime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";

const source = await readFile(new URL("../app/components/OrderItemChangeHistory.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const text = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : "";
const find = (tree, type, test = () => true) => { const node = nodes(tree).find(node => node.type === type && test(node.props)); assert.ok(node, `${type} missing`); return node; };
const button = (tree, label) => find(tree, "button", props => text(props.children) === label);
const tick = () => new Promise(resolve => setImmediate(resolve));
const response = data => ({ ok: true, json: async () => data });
const result = (page = 1, pageSize = 20, total = 41) => ({ orderId: 12, auditId: 39, previousRevision: 1, nextRevision: 2, page, pageSize, total, changes: Array.from({ length: Math.min(pageSize, Math.max(0, total - (page - 1) * pageSize)) }, (_, index) => ({ key: `id-${(page - 1) * pageSize + index + 1}`, lineNumber: (page - 1) * pageSize + index + 1, sourceRowNumber: index + 2, sourceDocumentId: "SRC", kind: "changed", before: { productName: "旧商品", specification: "原规格", quantity: "1.2345" }, after: { productName: "旧商品", specification: "新规格", quantity: "1.2345" }, changedFields: ["specification"] })) });
function harness(fetch) {
  let cursor = 0; const slots = [], effects = [], exports = {};
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);
  const react = { ...React,
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useEffect(effect, deps) { const i = cursor++, prior = slots[i]; if (!prior || !same(prior.deps, deps)) effects.push(() => { prior?.cleanup?.(); slots[i] = { deps, cleanup: effect(), effect: true }; }); },
  };
  vm.runInNewContext(compiled + "\nexports.testing=HistoryContent;", { exports, fetch, AbortController, Error, require: name => name === "react" ? react : name === "react/jsx-runtime" ? runtime : { default: {} } });
  return { exports, draw(props = {}) { cursor = 0; return exports.testing({ orderId: 12, auditId: 39, beforeItemCount: 5000, afterItemCount: 5000, ...props }); }, effects() { effects.splice(0).forEach(fn => fn()); }, unmount() { slots.filter(x => x?.effect).forEach(x => x.cleanup?.()); } };
}
async function open(h) { let tree = h.draw(); h.effects(); button(tree, "查看商品明细修改").props.onClick(); tree = h.draw(); h.effects(); await tick(); return h.draw(); }

test("history does not request big snapshots until expanded and only renders the requested change page", async () => {
  const calls = [], h = harness(async (url, init) => { calls.push({ url, init }); return response(result()); });
  let tree = h.draw(); h.effects(); assert.equal(calls.length, 0); assert.match(text(tree), /原 5000 行/);
  tree = await open(h); assert.equal(calls.length, 1); assert.equal(calls[0].url, "/api/orders/12/history/39?page=1&pageSize=20"); assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(nodes(tree).filter(n => n.type === "tr").length, 21); assert.match(text(tree), /原规格新规格/); assert.match(text(tree), /共 41 个变化行/); assert.doesNotMatch(text(tree), /\[object Object\]/);
});

test("history jump and page-size controls are bounded and never submit the enclosing correction form", async () => {
  const calls = [], h = harness(async url => { calls.push(url); const query = new URL(url, "http://local").searchParams; return response(result(Number(query.get("page")), Number(query.get("pageSize")))); });
  let tree = await open(h);
  for (const value of ["", "0", "4", "1.5", "1e2"]) { find(tree, "input").props.onChange({ target: { value } }); tree = h.draw(); assert.equal(button(tree, "跳转").props.disabled, true); }
  find(tree, "input").props.onChange({ target: { value: "3" } }); tree = h.draw(); let prevented = false, stopped = false;
  find(tree, "input").props.onKeyDown({ key: "Enter", preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } }); tree = h.draw(); h.effects(); await tick(); tree = h.draw();
  assert.ok(prevented && stopped); assert.equal(nodes(tree).filter(n => n.type === "tr").length, 2); assert.match(text(tree), /第 41 行/); assert.equal(button(tree, "末页").props.disabled, true);
  find(tree, "select").props.onChange({ target: { value: "100" } }); tree = h.draw(); h.effects(); await tick(); tree = h.draw(); assert.match(calls.at(-1), /page=1&pageSize=100$/); assert.equal(nodes(tree).filter(n => n.type === "tr").length, 42);
  assert.equal(nodes(tree).filter(n => n.type === "form").length, 0); assert.ok(nodes(tree).filter(n => n.type === "button").every(n => n.props.type === "button")); assert.equal(tree.props["data-workspace-filter"], true);
});

test("collapse and unmount abort pending fetch and late responses never replace another view", async () => {
  let resolve; const calls = [], h = harness((url, init) => { calls.push({ url, init }); return new Promise(done => { resolve = done; }); });
  let tree = await open(h); button(tree, "收起商品明细修改").props.onClick(); tree = h.draw(); h.effects(); assert.equal(calls[0].init.signal.aborted, true);
  resolve(response(result())); await tick(); tree = h.draw(); assert.equal(nodes(tree).filter(n => n.type === "table").length, 0);
  button(tree, "查看商品明细修改").props.onClick(); tree = h.draw(); h.effects(); h.unmount(); assert.equal(calls[1].init.signal.aborted, true); resolve(response(result())); await tick();
  const a = h.exports.default({ orderId: 1, auditId: 1 }), b = h.exports.default({ orderId: 2, auditId: 1 }), c = h.exports.default({ orderId: 1, auditId: 2 }); assert.notEqual(a.key, b.key); assert.notEqual(a.key, c.key);
});

test("unavailable snapshots and access errors stay inline with a safe read-only retry", async () => {
  let attempts = 0; const h = harness(async () => ++attempts === 1 ? { ok: false, json: async () => ({ error: "此历史记录缺少完整快照" }) } : response(result(1, 20, 0)));
  let tree = await open(h); assert.match(text(tree), /缺少完整快照/); assert.equal(nodes(tree).filter(n => n.type === "table").length, 0);
  button(tree, "重试读取").props.onClick(); tree = h.draw(); h.effects(); await tick(); tree = h.draw(); assert.match(text(tree), /未发现商品字段变化/); assert.equal(attempts, 2);
});

test("scope or page mismatch and oversized API pages are refused rather than displayed as history", async () => {
  for (const patch of [{ orderId: 55 }, { auditId: 88 }, { page: 2 }, { pageSize: 100 }, { total: -1 }, { changes: result(1, 100).changes }]) {
    const h = harness(async () => response({ ...result(), ...patch })); const tree = await open(h); assert.match(text(tree), /返回范围不一致/); assert.equal(nodes(tree).filter(n => n.type === "table").length, 0);
  }
});

test("changed values remain escaped and decimal text is never rounded for display", async () => {
  const data = result(1, 20, 1); data.changes[0].changedFields = ["quantity", "specification"]; data.changes[0].after.quantity = "999999999999.1234"; data.changes[0].after.specification = "<script>bad()</script>";
  const tree = await open(harness(async () => response(data))); const html = renderToStaticMarkup(tree); assert.ok(html.includes("999999999999.1234")); assert.ok(html.includes("&lt;script&gt;")); assert.doesNotMatch(html, /<script|dangerouslySetInnerHTML/);
});

test("order and customer order views both provide their exact order identity to change history", async () => {
  const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.match(page, /ChangeHistory rows=\{orderAudit\} orderId=\{Number\(orderDetail\.id\)\}/); assert.match(page, /ChangeHistory rows=\{groupOrderAudit\} orderId=\{Number\(groupOrderDetail\.id\)\}/);
  assert.match(page, /fields\.filter\(field => field !== "items"\)/); assert.match(page, /OrderItemChangeHistory orderId=\{orderId\} auditId=\{row\.id\}/);
});
