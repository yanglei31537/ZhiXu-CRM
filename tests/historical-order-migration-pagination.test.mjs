import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";

const source = await readFile(new URL("../app/components/HistoricalOrderMigrationPanel.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(count = 5000) {
  const group = {
    externalOrderKey: "OLD-5000", sourceOrderNumber: "原系统完整订单", businessDate: "2016-01-01", lineCount: count, headerCount: 0,
    recordIds: Array.from({ length: count }, (_, i) => i + 1), groupFingerprint: "a".repeat(64), state: "committed", amountIncludingTax: "617250.00", includesLines: true,
    lines: Array.from({ length: count }, (_, i) => ({ recordId: i + 1, externalLineKey: `LINE-${i + 1}`, productCode: `P-${i + 1}`, productName: `商品${i + 1}`, sourceSheet: "明细", sourceRowNumber: i + 2, quantity: "1.0000", unit: "件", unitPrice: "123.4500", taxRate: "0.130000", amountExcludingTax: "109.25", taxAmount: "14.20", amountIncludingTax: "123.45" })),
    sourceRecords: Array.from({ length: count }, (_, i) => ({ recordId: i + 1, fileId: "FILE-1", fileName: "完整原单.xlsx", sourceDocumentId: `DOC-${i + 1}`, sourceSheet: "明细", sourceRowNumber: i + 2, entityType: "order_item", revision: 1 })),
    partitions: Array.from({ length: count }, (_, i) => ({ partitionKey: `PART-${i + 1}`, customerId: i + 1, customerName: `客户${i + 1}`, orgUnitName: "部门A", taxRate: "0.130000", lineCount: 1, amountExcludingTax: "109.25", taxAmount: "14.20", amountIncludingTax: "123.45" })),
    issues: Array.from({ length: count }, (_, i) => ({ code: `ISSUE-${i + 1}`, recordId: i + 1, message: `需核对来源${i + 1}` })),
    committed: { sourceGroupId: 1, orders: Array.from({ length: count }, (_, i) => ({ id: i + 1, orderNumber: `ARCH-${i + 1}`, customerId: i + 1, orgUnitId: 2, taxRate: "0.130000", amountIncludingTax: "123.45" })) },
  };
  return { projectRevision: 7, groups: [group], issues: group.issues.map(issue => ({ ...issue, message: `项目问题${issue.recordId}` })), counts: { ready: 0, blocked: 0, committed: 1 }, pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 }, capabilities: { mode: "archive_only", maxCommitGroups: 20 } };
}
function harness(data, extra = {}) {
  let activeSlots, cursor, timerId = 0;
  const states = new Map(), effects = [], timers = new Map(), calls = [], navigation = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const react = { ...React,
    useState(initial) { const slots = activeSlots, index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { return activeSlots[cursor++] ??= { current: initial }; },
    useCallback(fn, deps) { const slots = activeSlots, index = cursor++; if (!same(slots[index]?.deps, deps)) slots[index] = { deps, fn }; return slots[index].fn; },
    useEffect(effect, deps) { const slots = activeSlots, index = cursor++, previous = slots[index]; if (!previous || !same(previous.deps, deps)) effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect(), effect: true }; }); },
  };
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons,
    "./GuardedModalLayer": { default: ({ children }) => React.createElement("div", {}, children), notifyWorkspaceFormSaved() {} },
    "./ConfigurableDataTable": { default: () => null },
    "./HistoricalOrderMigrationPanel.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) },
  };
  const exports = {};
  vm.runInNewContext(code + "\nexports.testing={GroupDetails,Issues,ResultOrders,useRowsPage,RowsPager};", { exports, Date, Error, URLSearchParams, AbortController, AbortSignal,
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => data }; },
    window: { setTimeout(fn) { timers.set(++timerId, fn); return timerId; } }, clearTimeout: id => timers.delete(id),
    require: name => { assert.ok(name in dependencies, name); return dependencies[name]; },
  });
  let props = { companyId: 5, projectId: "MIG-TEST", externalOrderKey: "OLD-5000", currency: "CNY", priceBasis: "tax_inclusive", onClose: () => navigation.push("close"), onOpenOrder: id => navigation.push(`order:${id}`), onOpenRecord: id => navigation.push(`record:${id}`), ...extra };
  function draw(next = {}) {
    props = { ...props, ...next }; const mounted = new Set();
    function render(node, path) {
      if (Array.isArray(node)) return node.map((child, index) => render(child, `${path}/${index}`));
      if (!React.isValidElement(node)) return node;
      const key = `${path}:${node.key ?? ""}`;
      if (typeof node.type === "function") { mounted.add(key); activeSlots = states.get(key) ?? []; states.set(key, activeSlots); cursor = 0; return render(node.type(node.props), `${key}/body`); }
      return React.cloneElement(node, { key: node.key ?? key, children: render(node.props.children, `${key}/children`) });
    }
    const tree = render(React.createElement(exports.testing.GroupDetails, { ...props, key: `${props.companyId}:${props.projectId}:${props.externalOrderKey}` }), "root");
    for (const [key, slots] of states) if (!mounted.has(key)) { slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); states.delete(key); }
    return tree;
  }
  return { draw, calls, navigation, setData(next) { data = next; }, async settle(next) { draw(next); effects.splice(0).forEach(fn => fn()); const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); await tick(); return draw(); } };
}
const nodes = (node, predicate = () => true) => Array.isArray(node) ? node.flatMap(child => nodes(child, predicate)) : !React.isValidElement(node) ? [] : [...(predicate(node) ? [node] : []), ...nodes(node.props.children, predicate)];
const byLabel = (tree, label) => { const result = nodes(tree, node => node.props["aria-label"] === label)[0]; assert.ok(result, label); return result; };
const textOf = node => Array.isArray(node) ? node.map(textOf).join("") : React.isValidElement(node) ? textOf(node.props.children) : node == null ? "" : String(node);
const button = (tree, label) => { const result = nodes(tree, node => node.type === "button" && textOf(node.props.children) === label)[0]; assert.ok(result, label); return result; };
const rows = (tree, label) => nodes(byLabel(tree, label), node => node.type === "tbody").flatMap(body => nodes(body, node => node.type === "tr"));
const html = tree => renderToStaticMarkup(tree);
function jump(h, label, value) { let tree = h.draw(); byLabel(tree, `${label}跳转页码`).props.onChange({ target: { value } }); tree = h.draw(); button(byLabel(tree, `${label}分页`), "跳转").props.onClick(); return h.draw(); }

test("5000-line group renders bounded independent tables, issues and archived links, without mutating full source data", async () => {
  const data = fixture(), unchanged = JSON.stringify(data), h = harness(data), tree = await h.settle();
  for (const label of ["原单商品明细", "来源凭据", "归档拆分预览"]) assert.equal(rows(tree, label).length, 20, label);
  assert.equal(nodes(tree, node => node.type === "tr").length, 63);
  for (const label of ["项目校验问题", "原单校验问题"]) assert.equal(nodes(byLabel(tree, label), node => node.type === "li").length, 20);
  assert.equal(nodes(byLabel(tree, "已归档订单"), node => node.type === "button" && /^ARCH-/.test(String(node.props.children))).length, 20);
  const markup = html(tree); assert.match(markup, /617250.00/); assert.match(markup, /5000 \/ 0/); assert.match(markup, /完整性校验仍按全部记录/);
  assert.ok(markup.indexOf('aria-label="已归档订单"') < markup.indexOf('aria-label="归档拆分预览"'));
  assert.doesNotMatch(markup, /LINE-5000|DOC-5000|ARCH-5000/);
  assert.equal(JSON.stringify(data), unchanged); assert.equal(h.calls.length, 1); assert.equal(h.calls[0].init.method, undefined);
});

test("all detail collections can jump to page 250 independently and navigate exact last source/order", async () => {
  const h = harness(fixture()); await h.settle(); let tree = jump(h, "原单商品明细", "250");
  assert.match(html(byLabel(tree, "原单商品明细")), /LINE-5000/); assert.doesNotMatch(html(byLabel(tree, "来源凭据")), /DOC-5000/);
  tree = jump(h, "来源凭据", "250"); button(byLabel(tree, "来源凭据"), "#5000").props.onClick(); assert.deepEqual(h.navigation, ["close", "record:5000"]);
  tree = jump(h, "归档拆分预览", "250"); assert.match(html(byLabel(tree, "归档拆分预览")), /客户5000/);
  for (const label of ["项目校验问题", "原单校验问题", "已归档订单"]) tree = jump(h, label, "250");
  assert.match(html(byLabel(tree, "项目校验问题")), /项目问题5000/); assert.match(html(byLabel(tree, "原单校验问题")), /需核对来源5000/);
  button(byLabel(tree, "已归档订单"), "ARCH-5000").props.onClick(); assert.deepEqual(h.navigation.slice(2), ["close", "order:5000"]);
  assert.equal(h.calls.length, 1, "local pagination never posts or replaces the complete original group request");
});

test("20/50/100 page sizes reset only their own collection and reject unlimited values", async () => {
  const h = harness(fixture()); await h.settle(); let tree = jump(h, "来源凭据", "250");
  for (const size of [50, 100, 20]) { byLabel(tree, "原单商品明细每页条数").props.onChange({ target: { value: String(size) } }); tree = h.draw(); assert.equal(rows(tree, "原单商品明细").length, size); assert.equal(byLabel(tree, "原单商品明细跳转页码").props.value, "1"); assert.equal(byLabel(tree, "来源凭据跳转页码").props.value, "250"); }
  for (const size of ["0", "5000", "NaN", "Infinity", "-20", "20.5"]) { byLabel(tree, "原单商品明细每页条数").props.onChange({ target: { value: size } }); tree = h.draw(); assert.equal(rows(tree, "原单商品明细").length, 20); }
});

test("invalid page jumps do nothing and Enter cannot submit an enclosing business form", async () => {
  const h = harness(fixture()); let tree = await h.settle();
  for (const value of ["", "0", "251", "1.5", "1e2", "text", "99999999999999999999"]) {
    byLabel(tree, "原单商品明细跳转页码").props.onChange({ target: { value } }); tree = h.draw(); const action = button(byLabel(tree, "原单商品明细分页"), "跳转"); assert.equal(action.props.disabled, true, value); action.props.onClick(); tree = h.draw(); assert.match(html(byLabel(tree, "原单商品明细")), /LINE-1</);
  }
  byLabel(tree, "原单商品明细跳转页码").props.onChange({ target: { value: "250" } }); tree = h.draw(); let prevented = false, stopped = false;
  byLabel(tree, "原单商品明细跳转页码").props.onKeyDown({ key: "Enter", preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } }); tree = h.draw();
  assert.ok(prevented && stopped); assert.match(html(byLabel(tree, "原单商品明细")), /LINE-5000/); assert.equal(nodes(tree, node => node.type === "form").length, 0);
  assert.ok(nodes(tree, node => node.type === "button").every(node => node.props.type === "button"));
});

test("changing company/project/group resets pages, cancels old reads and keeps scope-specific IDs", async () => {
  const h = harness(fixture()); await h.settle(); jump(h, "原单商品明细", "250");
  const next = fixture(21); next.groups[0].externalOrderKey = "NEXT-ORDER"; h.setData(next);
  let tree = await h.settle({ companyId: 9, projectId: "MIG-NEXT", externalOrderKey: "NEXT-ORDER" });
  assert.equal(h.calls[0].init.signal.aborted, true); const requestUrl = new URL(h.calls[1].url, "http://localhost"); assert.equal(requestUrl.searchParams.get("companyId"), "9"); assert.equal(requestUrl.searchParams.get("externalOrderKey"), "NEXT-ORDER");
  assert.equal(byLabel(tree, "原单商品明细跳转页码").props.value, "1"); assert.equal(rows(tree, "原单商品明细").length, 20);
  button(byLabel(tree, "原单商品明细分页"), "末页").props.onClick(); tree = h.draw(); assert.equal(rows(tree, "原单商品明细").length, 1); assert.match(html(byLabel(tree, "原单商品明细")), /LINE-21/);
});

test("missing full lines is never disguised as a paginated complete order; empty pages cannot advance", async () => {
  const data = fixture(0); data.groups[0].includesLines = false; const h = harness(data), tree = await h.settle();
  assert.match(html(tree), /响应未包含完整明细/); assert.equal(nodes(tree, node => node.props["aria-label"] === "原单商品明细每页条数").length, 0);
  for (const label of ["来源凭据", "归档拆分预览", "已归档订单"]) for (const action of ["首页", "上一页", "下一页", "末页", "跳转"]) assert.equal(button(byLabel(tree, `${label}分页`), action).props.disabled, true);
});
