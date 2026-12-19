import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import * as helpers from "../lib/table-column-layout.ts";

const columns = [
  { key: "number", label: "单号", defaultWidth: 160, requiredVisible: true },
  { key: "party", label: "客户", defaultWidth: 200 },
  { key: "amount", label: "金额", defaultWidth: 120 },
  { key: "actions", label: "操作", defaultWidth: 100, requiredVisible: true, allowFreeze: false },
];
const normalized = value => helpers.normalizeTableColumnLayout(value, columns);

test("defaults preserve identifying columns and exact default widths", () => {
  const result = normalized(null);
  assert.deepEqual(result.order, ["number", "party", "amount", "actions"]);
  assert.deepEqual(result.hidden, []);
  assert.deepEqual(result.widths, { number: 160, party: 200, amount: 120, actions: 100 });
});
test("untrusted preferences discard unknown and duplicate keys, protected keys and impossible widths", () => {
  const result = normalized({ version: 1, order: ["party", "party", "__proto__", "unknown"], hidden: ["number", "party", "party", "missing"], frozen: ["party", "actions", "amount", "amount"], widths: { number: Infinity, party: -30, amount: 1e20, actions: "999" } });
  assert.deepEqual(result.order, ["party", "number", "amount", "actions"]);
  assert.deepEqual(result.hidden, ["party"]);
  assert.deepEqual(result.frozen, ["amount"]);
  assert.deepEqual(result.widths, { number: 160, party: 70, amount: 600, actions: 100 });
});
test("malformed, oversized and unsupported-version JSON safely returns defaults", () => {
  for (const value of ["{", "x".repeat(100001), '{"version":99,"hidden":["party"]}', "null", "[]"]) {
    assert.deepEqual(helpers.readTableColumnLayout(value, columns), normalized(null));
  }
});
test("at least the first column remains visible when caller omitted identifying flags", () => {
  const defs = columns.map(column => ({ ...column, requiredVisible: false }));
  const result = helpers.normalizeTableColumnLayout({ version: 1, hidden: defs.map(c => c.key) }, defs);
  assert.equal(result.hidden.includes("number"), false);
  assert.equal(result.hidden.includes("actions"), true);
});
test("new columns receive defaults without losing saved order or settings", () => {
  const saved = normalized({ version: 1, order: ["amount", "number", "party", "actions"], hidden: ["party"], widths: { amount: 175 } });
  const expanded = helpers.normalizeTableColumnLayout(saved, [...columns, { key: "new", defaultWidth: 150 }, { key: "optional", defaultWidth: 180, defaultHidden: true }]);
  assert.deepEqual(expanded.order, ["amount", "number", "party", "actions", "new", "optional"]);
  assert.deepEqual(expanded.hidden, ["party", "optional"]);
  assert.equal(expanded.widths.amount, 175);
  assert.equal(expanded.widths.new, 150);
  assert.deepEqual(helpers.normalizeTableColumnLayout(expanded, columns).order, saved.order);
});
test("column movement is real, bounded and never mutates the saved layout", () => {
  const original = normalized(null), moved = helpers.moveTableColumn(original, "amount", -1);
  assert.deepEqual(moved.order, ["number", "amount", "party", "actions"]);
  assert.deepEqual(original.order, ["number", "party", "amount", "actions"]);
  assert.equal(helpers.moveTableColumn(original, "number", -1), original);
  assert.equal(helpers.moveTableColumn(original, "missing", 1), original);
});
test("frozen columns use final visible order and exact pixel offsets", () => {
  const layout = normalized({ version: 1, order: ["party", "amount", "number", "actions"], frozen: ["number", "amount"] });
  const view = helpers.deriveTableColumns(columns, layout, 1000);
  assert.deepEqual(view.columns.map(c => c.key), ["amount", "number", "party", "actions"]);
  assert.deepEqual(view.offsets, { amount: 0, number: 120 });
  assert.equal(view.tableWidth, 624);
  assert.equal(view.frozenWidth, 280);
});
test("MDI narrow and hidden surfaces suspend freezing without changing saved preference", () => {
  const layout = normalized({ version: 1, frozen: ["number", "party", "amount"] });
  const before = JSON.stringify(layout);
  for (const width of [0, 100, 200, 480, 800]) {
    const view = helpers.deriveTableColumns(columns, layout, width);
    assert.ok(view.frozenWidth <= helpers.tableFrozenBudget(width));
    if (width >= 164) assert.ok(view.frozenWidth + 44 + 120 <= width);
  }
  assert.equal(JSON.stringify(layout), before);
  assert.deepEqual(helpers.deriveTableColumns(columns, layout, 1000).frozen, ["number", "party", "amount"]);
});
test("hiding optional columns reduces actual table width rather than stretching survivors", () => {
  const layout = normalized({ version: 1, hidden: ["party", "amount"] });
  const view = helpers.deriveTableColumns(columns, layout, 1400);
  assert.equal(view.tableWidth, 160 + 100 + 44);
  assert.equal(view.layout.widths.number, 160);
});
test("preference keys isolate company, authenticated user and individual table", () => {
  const variants = [[1, 1, "purchase.list"], [2, 1, "purchase.list"], [1, 2, "purchase.list"], [1, 1, "purchase.lines"]];
  assert.equal(new Set(variants.map(([companyId, userId, id]) => helpers.tablePreferenceKey({ companyId, userId }, id))).size, 4);
  for (const scope of [null, { companyId: 1, userId: null }, { companyId: 1, userId: "" }, { companyId: 1, userId: 0 }, { companyId: 1, userId: NaN }, { companyId: 0, userId: 1 }]) assert.equal(helpers.tablePreferenceKey(scope, "list"), null);
  assert.notEqual(helpers.tablePreferenceKey({ companyId: 1, userId: "a:b" }, "c"), helpers.tablePreferenceKey({ companyId: 1, userId: "a" }, "b:c"));
});
function storeFixture(fail = false) {
  const values = new Map(), events = new EventTarget(), writes = [];
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => { if (fail) throw new Error("QuotaExceededError"); values.set(key, value); writes.push(key); } };
  const store = helpers.createTablePreferenceStore(() => storage, events);
  return { store, values, events, writes };
}
test("same-document MDI subscriptions synchronize once without echo writes or unrelated table events", () => {
  const { store, writes } = storeFixture(); let first = 0, second = 0, unrelated = 0;
  const a = store.subscribe("one", () => { first++; store.snapshot("one"); }), b = store.subscribe("one", () => second++), c = store.subscribe("two", () => unrelated++);
  assert.equal(store.snapshot("one"), null); assert.equal(writes.length, 0);
  assert.deepEqual(store.write("one", normalized(null)), { persisted: true });
  assert.equal(first, 1); assert.equal(second, 1); assert.equal(unrelated, 0); assert.equal(writes.length, 1);
  a(); b(); c(); store.write("one", normalized(null)); assert.equal(first, 1);
});
test("cross-tab storage changes and clear invalidate the current-document memory copy", () => {
  const { store, values, events } = storeFixture(); let calls = 0;
  const unsubscribe = store.subscribe("one", () => calls++);
  store.write("one", normalized(null));
  values.set("one", '{"version":1,"hidden":["party"]}');
  const event = new Event("storage"); Object.defineProperty(event, "key", { value: "one" }); events.dispatchEvent(event);
  assert.equal(store.snapshot("one"), values.get("one")); assert.equal(calls, 2);
  values.clear(); const clear = new Event("storage"); Object.defineProperty(clear, "key", { value: null }); events.dispatchEvent(clear);
  assert.equal(store.snapshot("one"), null); unsubscribe();
});
test("blocked or full browser storage keeps current-session layout functional", () => {
  const { store } = storeFixture(true), layout = normalized({ version: 1, hidden: ["party"] });
  assert.deepEqual(store.write("one", layout), { persisted: false });
  assert.deepEqual(JSON.parse(store.snapshot("one")), layout);
  const inaccessible = helpers.createTablePreferenceStore(() => { throw new Error("SecurityError"); }, new EventTarget());
  assert.equal(inaccessible.snapshot("one"), null);
  assert.equal(inaccessible.write("one", layout).persisted, false);
  assert.deepEqual(JSON.parse(inaccessible.snapshot("one")), layout);
  assert.equal(inaccessible.snapshot(null), null);
});

const source = await readFile(new URL("../app/components/ConfigurableDataTable.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const css = { default: new Proxy({}, { get: (_target, key) => String(key) }) };
function load(react = React, extras = {}) {
  const exports = {};
  const dependencies = { react, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/table-column-layout": helpers,
    "./CustomFieldValuesEditor": {useCustomFieldDefinitions:()=>({fields:[]})},
    "./BusinessFields":{useBusinessValues:()=>({values:{}})}, "../../lib/business-field-types":{isExtended:()=>false},
    "./InlineFieldSettings":{FieldSetupButton:()=>null},
    "./ModalLayer": { default: ({ children, ...props }) => React.createElement("div", props, children) },
    "./ConfigurableDataTable.module.css": css, ...extras };
  vm.runInNewContext(compiled + "\nexports.testComponents={ColumnSettings};", { exports, require: name => { assert.ok(dependencies[name], name); return dependencies[name]; }, console });
  return exports;
}
test("real React server render retains row keys, custom cells, labels and exact-width table scaffold", () => {
  const { default: Table, TablePreferenceScopeProvider: Provider } = load();
  const defs = columns.map(c => ({ ...c, render: row => c.key === "number" ? React.createElement("button", null, row.number) : row[c.key] }));
  const html = renderToStaticMarkup(React.createElement(Provider, { scope: { companyId: 1, userId: 7 } },
    React.createElement(Table, { tableId: "purchase.list", columns: defs, rows: [{ id: 3, number: "PO-001", party: "甲公司", amount: "10.20", actions: "详情" }], rowKey: "id", tableLabel: "采购单", className: "original-table" })));
  assert.match(html, /width:624px;min-width:624px;max-width:624px;table-layout:fixed/);
  assert.match(html, /aria-label="采购单列设置"/); assert.match(html, /<button>PO-001<\/button>/);
  assert.match(html, /original-table/); assert.match(html, /甲公司/);
});
test("loading is aria-busy but preserves existing caller rows; empty and loading text remain distinct", () => {
  const { default: Table } = load(), defs = columns.map(c => ({ ...c, render: row => row[c.key] }));
  const render = extra => renderToStaticMarkup(React.createElement(Table, { tableId: "list", columns: defs, rows: [], rowKey: "id", empty: "没有符合筛选条件的库存单", ...extra }));
  assert.match(render({}), /没有符合筛选条件的库存单/);
  assert.match(render({ loading: true }), /正在加载/);
  const retained = render({ loading: true, rows: [{ id: 1, number: "OLD-ROW", party: "", amount: "", actions: "" }] });
  assert.match(retained, /OLD-ROW/); assert.match(retained, /aria-busy="true"/);
});
function dialogHarness(initial = normalized(null)) {
  const states = [], refs = []; let cursor = 0, refCursor = 0, saved = null, closed = 0;
  const react = { ...React, useState: init => { const index = cursor++; if (!(index in states)) states[index] = typeof init === "function" ? init() : init; return [states[index], value => { states[index] = typeof value === "function" ? value(states[index]) : value; }]; },
    useRef: init => { const index = refCursor++; return refs[index] ??= { current: init }; }, useEffect() {} };
  const components = load(react);
  const props = { columns: columns.map(c => ({ ...c, render() {} })), initial, viewportWidth: 900, tableLabel: "采购", onSave: value => { saved = value; }, onClose() { closed++; } };
  const render = () => { cursor = 0; refCursor = 0; return components.testComponents.ColumnSettings(props); };
  const all = node => { if (!node || typeof node !== "object") return []; const children = node.props?.children; return [node, ...(Array.isArray(children) ? children : [children]).flatMap(child => Array.isArray(child) ? child.flatMap(all) : all(child))]; };
  return { render, nodes: () => all(render()), get saved() { return saved; }, get closed() { return closed; }, props };
}
test("column settings cancel never calls save; confirm applies real order, visibility and pixel draft", () => {
  const h = dialogHarness();
  h.nodes().find(n => n.props?.["aria-label"] === "单号列宽").props.onChange({ target: { value: "190" } });
  h.nodes().find(n => n.type === "button" && n.props?.children === "取消").props.onClick();
  assert.equal(h.saved, null); assert.equal(h.closed, 1);
  h.nodes().find(n => n.props?.["aria-label"] === "上移金额").props.onClick();
  h.nodes().find(n => n.props?.["aria-label"] === "显示客户").props.onChange();
  h.nodes().find(n => n.type === "form").props.onSubmit({ preventDefault() {} });
  assert.equal(h.saved.widths.number, 190);
  assert.deepEqual(h.saved.order, ["number", "amount", "party", "actions"]);
  assert.deepEqual(h.saved.hidden, ["party"]);
});
test("invalid widths stay in the dialog, while restore defaults is only a draft until confirmed", () => {
  const h = dialogHarness(normalized({ version: 1, hidden: ["party"], widths: { number: 300 }, frozen: ["number"] }));
  h.nodes().find(n => n.props?.["aria-label"] === "金额列宽").props.onChange({ target: { value: "1.5" } });
  h.nodes().find(n => n.type === "form").props.onSubmit({ preventDefault() {} });
  assert.equal(h.saved, null); assert.ok(h.nodes().some(n => n.props?.role === "alert"));
  h.nodes().find(n => n.type === "button" && Array.isArray(n.props?.children) && n.props.children.includes("恢复默认")).props.onClick();
  assert.equal(h.saved, null);
  h.nodes().find(n => n.type === "form").props.onSubmit({ preventDefault() {} });
  assert.deepEqual(h.saved, normalized(null));
});
test("required identity and operation columns cannot be hidden and forbidden freezing remains disabled", () => {
  const h = dialogHarness();
  assert.equal(h.nodes().find(n => n.props?.["aria-label"] === "显示单号").props.disabled, true);
  assert.equal(h.nodes().find(n => n.props?.["aria-label"] === "显示操作").props.disabled, true);
  assert.equal(h.nodes().find(n => n.props?.["aria-label"] === "冻结操作").props.disabled, true);
});

test("every close handler directly discards a modified display draft without native confirm or persistence", () => {
  assert.doesNotMatch(source, /useDialogDismissGuard|window\.confirm|confirm\s*\(|data-dirty-action/);
  for (const action of ["cancel", "header", "backdrop", "escape"]) {
    const original = normalized(null), snapshot = JSON.stringify(original), h = dialogHarness(original);
    h.nodes().find(n => n.props?.["aria-label"] === "单号列宽").props.onChange({ target: { value: "299" } });
    h.nodes().find(n => n.props?.["aria-label"] === "显示客户").props.onChange();
    h.nodes().find(n => n.props?.["aria-label"] === "上移金额").props.onClick();
    const nodes = h.nodes();
    if (action === "escape") {
      let prevented = false;
      nodes[0].props.onKeyDown({ key: "Escape", preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
    } else {
      const button = action === "cancel"
        ? nodes.find(n => n.type === "button" && n.props?.children === "取消")
        : nodes.find(n => n.type === "button" && n.props?.["aria-label"] === "关闭列设置" && n.props.className === (action === "header" ? "icon-only" : "modal-backdrop"));
      assert.equal(button.props.onClick, h.props.onClose);
      button.props.onClick();
    }
    assert.equal(h.closed, 1, action);
    assert.equal(h.saved, null, action);
    assert.equal(JSON.stringify(original), snapshot, action);
    assert.ok(nodes.find(n => n.type === "form").props["data-workspace-filter"]);
    assert.equal(nodes[0].props.onChangeCapture, undefined);
    assert.equal(nodes[0].props.onClickCapture, undefined);
  }
});
