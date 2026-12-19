import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
import * as icons from "lucide-react";
import {
  createTablePreferenceStore, deriveTableColumns, moveTableColumn, normalizeTableColumnLayout, readTableColumnLayout,
  TABLE_LAYOUT_EVENT, tableFrozenBudget, tablePreferenceKey,
} from "../lib/table-column-layout.ts";

const columns = [
  { key: "number", label: "单号", defaultWidth: 140, requiredVisible: true },
  { key: "name", label: "名称", defaultWidth: 180 },
  { key: "amount", label: "金额", defaultWidth: 110 },
  { key: "notes", label: "备注", defaultWidth: 200, defaultHidden: true, allowFreeze: false },
];
const base = () => normalizeTableColumnLayout(null, columns);
const storageFixture = () => {
  const values = new Map(), events = new EventTarget(); let writes = 0;
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => { writes++; values.set(key, value); } };
  return { values, events, storage, writes: () => writes, store: createTablePreferenceStore(() => storage, events) };
};
const storageEvent = key => { const event = new Event("storage"); Object.defineProperty(event, "key", { value: key }); return event; };

test("audit: corrupted, future and oversized saved layouts safely fall back without data or prototype injection", () => {
  for (const raw of [null, "{", "null", "[]", "true", "42", '{"version":2,"order":["amount"]}', " ".repeat(100_001)]) {
    assert.deepEqual(readTableColumnLayout(raw, columns), base());
  }
  const saved = JSON.parse('{"version":1,"order":["constructor","amount","amount","missing","number"],"hidden":["number","amount","missing"],"frozen":["amount","notes","constructor"],"widths":{"number":-99,"name":1e300,"amount":"NaN","__proto__":{"polluted":true}}}');
  const normalized = normalizeTableColumnLayout(saved, [...columns, { key: "__proto__", defaultWidth: 50 }, { key: "constructor", defaultWidth: 50 }]);
  assert.deepEqual(normalized.order, ["amount", "number", "name", "notes"]);
  assert.deepEqual(normalized.hidden, ["amount", "notes"]); assert.deepEqual(normalized.frozen, []);
  assert.equal(normalized.widths.number, 70); assert.equal(normalized.widths.name, 600); assert.equal(normalized.widths.amount, 110);
  assert.equal(Object.prototype.polluted, undefined);
});

test("audit: normalization is stable and preserves at least one identifying column", () => {
  for (let seed = 0; seed < 120; seed++) {
    const layout = normalizeTableColumnLayout({ version: 1, order: [...columns.map(c => c.key).reverse(), "name", "unknown"],
      hidden: seed % 2 ? columns.map(c => c.key) : ["notes"], frozen: ["number", "amount", "notes"],
      widths: { number: seed * 17 - 20, name: seed % 3 ? NaN : Infinity, amount: seed / 3 } }, columns);
    assert.deepEqual(normalizeTableColumnLayout(layout, columns), layout);
    assert.ok(!layout.hidden.includes("number")); assert.ok(layout.frozen.every(key => !layout.hidden.includes(key)));
    assert.ok(Object.values(layout.widths).every(width => Number.isInteger(width) && width >= 70 && width <= 600));
  }
});

test("audit: removed permission columns cannot be restored from cached preferences and new columns get safe defaults", () => {
  const cached = { version: 1, order: ["amount", "name", "number"], hidden: [], widths: { amount: 390 }, frozen: ["amount"] };
  const allowed = columns.filter(c => c.key !== "amount"), layout = normalizeTableColumnLayout(cached, allowed);
  assert.ok(!layout.order.includes("amount")); assert.ok(!("amount" in layout.widths)); assert.deepEqual(layout.frozen, []);
  assert.deepEqual(layout.hidden, ["notes"]);
  const saved = normalizeTableColumnLayout({ ...base(), hidden: [] }, columns);
  assert.ok(!saved.hidden.includes("notes"), "explicit display of a default-hidden column must persist");
});

test("audit: company, user and table keys are isolated; unavailable scope cannot touch shared persistent storage", () => {
  const keys = [tablePreferenceKey({ companyId: 1, userId: 1 }, "orders"), tablePreferenceKey({ companyId: 2, userId: 1 }, "orders"),
    tablePreferenceKey({ companyId: 1, userId: 2 }, "orders"), tablePreferenceKey({ companyId: 1, userId: 1 }, "returns"),
    tablePreferenceKey({ companyId: 1, userId: "a:b" }, "c"), tablePreferenceKey({ companyId: 1, userId: "a" }, "b:c")];
  assert.equal(new Set(keys).size, keys.length);
  for (const scope of [null, { companyId: 0, userId: 1 }, { companyId: NaN, userId: 1 }, { companyId: 1, userId: null }, { companyId: 1, userId: " " }]) assert.equal(tablePreferenceKey(scope, "orders"), null);
  const h = storageFixture(); h.store.snapshot(null); h.store.subscribe(null, () => assert.fail("null key must not subscribe"))(); assert.equal(h.writes(), 0);
});

test("audit: reading and synchronizing mounted MDI instances does not write defaults or cause feedback loops", () => {
  const h = storageFixture(), key = tablePreferenceKey({ companyId: 1, userId: 2 }, "orders");
  const initial = JSON.stringify({ ...base(), order: ["name", "number", "amount", "notes"] }); h.values.set(key, initial);
  assert.equal(h.store.snapshot(key), initial); assert.equal(h.writes(), 0);
  let first = 0, second = 0, unrelated = 0;
  const unsubscribe = h.store.subscribe(key, () => { first++; h.store.snapshot(key); });
  h.store.subscribe(key, () => { second++; h.store.snapshot(key); }); h.store.subscribe(`${key}-different`, () => { unrelated++; });
  assert.equal(h.writes(), 0); assert.equal(h.store.write(key, base()).persisted, true);
  assert.deepEqual([first, second, unrelated, h.writes()], [1, 1, 0, 1]);
  unsubscribe(); h.events.dispatchEvent(storageEvent(key)); assert.deepEqual([first, second, h.writes()], [1, 2, 1]);
  h.events.dispatchEvent(new CustomEvent(TABLE_LAYOUT_EVENT, { detail: { key: "unrelated" } })); assert.equal(second, 2);
});

test("audit: blocked browser storage keeps local-session preferences and notifies other mounted instances", () => {
  const events = new EventTarget(), store = createTablePreferenceStore(() => { throw new Error("storage denied"); }, events);
  let notified = 0; store.subscribe("scope-a", () => { notified++; });
  assert.equal(store.snapshot("scope-a"), null); assert.equal(store.write("scope-a", base()).persisted, false);
  assert.deepEqual(JSON.parse(store.snapshot("scope-a")), base()); assert.equal(notified, 1); assert.equal(store.snapshot("scope-b"), null);
});

test("audit: remount after another browser tab changes a closed MDI table reads the latest persisted layout", () => {
  const h = storageFixture(), key = "closed-table";
  const unmount = h.store.subscribe(key, () => {}); h.store.write(key, base()); unmount();
  const latest = { ...base(), widths: { ...base().widths, name: 321 } };
  // A browser sends this event only to listeners that exist at that time. The
  // table is closed, so its next snapshot must not trust an old memory cache.
  h.values.set(key, JSON.stringify(latest)); h.events.dispatchEvent(storageEvent(key));
  assert.equal(JSON.parse(h.store.snapshot(key)).widths.name, 321);
});

test("audit: freezing uses exact pixel offsets without covering the scrolling strip or settings", () => {
  const saved = { ...base(), hidden: [], order: ["amount", "name", "number", "notes"], frozen: ["name", "number", "amount"] };
  for (const viewport of [0, 80, 164, 250, 350, 600, 1024, 2500]) {
    const derived = deriveTableColumns(columns, saved, viewport); let offset = 0;
    for (const column of derived.columns.filter(c => derived.frozen.includes(c.key))) { assert.equal(derived.offsets[column.key], offset); offset += derived.layout.widths[column.key]; }
    assert.equal(offset, derived.frozenWidth); assert.ok(offset <= tableFrozenBudget(viewport));
    assert.equal(derived.tableWidth, derived.columns.reduce((sum, c) => sum + derived.layout.widths[c.key], 44));
    assert.deepEqual(saved.frozen, ["name", "number", "amount"], "shrinking a viewport must not persist suspension as unfreezing");
  }
  const copy = base(); const moved = moveTableColumn(copy, "amount", -1); assert.deepEqual(copy.order, ["number", "name", "amount", "notes"]); assert.deepEqual(moved.order, ["number", "amount", "name", "notes"]);
});

const componentSource = await readFile(new URL("../app/components/ConfigurableDataTable.tsx", import.meta.url), "utf8");
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const layoutModule = await import("../lib/table-column-layout.ts");
function dialogHarness() {
  const slots = []; let cursor = 0;
  const react = { ...React, useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(value) { const index = cursor++; return slots[index] ??= { current: value }; }, useEffect() {} };
  const exports = {}, dependencies = { react, "react/jsx-runtime": jsx, "lucide-react": icons, "../../lib/table-column-layout": layoutModule,
    "./CustomFieldValuesEditor": {useCustomFieldDefinitions:()=>({fields:[]})},
    "./BusinessFields":{useBusinessValues:()=>({values:{}})}, "../../lib/business-field-types":{isExtended:()=>false},
    "./InlineFieldSettings":{FieldSetupButton:()=>null},
    "./ModalLayer": { default: Symbol("modal") }, "./useDialogDismissGuard": { useDialogDismissGuard: ({ onClose }) => ({ markClean() {}, requestClose: onClose, captureProps: {} }) },
    "./ConfigurableDataTable.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) } };
  vm.runInNewContext(compile(componentSource) + "\nexports.auditColumnSettings=ColumnSettings;", { exports, require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; }, window: { setTimeout() {}, clearTimeout() {} } });
  return { draw(props) { cursor = 0; return exports.auditColumnSettings(props); } };
}
const nodes = value => !value || typeof value !== "object" ? [] : Array.isArray(value) ? value.flatMap(nodes) : [value, ...nodes(value.props?.children)];
const words = node => typeof node === "string" ? node : Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : "";
const find = (tree, type, predicate) => { const result = nodes(tree).find(n => n.type === type && predicate(n.props)); assert.ok(result, `missing ${type}`); return result; };

test("audit: cancel after resizing, hiding and reordering never calls save or mutates the initial layout", () => {
  const h = dialogHarness(), initial = base(), before = structuredClone(initial); let saved = 0, closed = 0;
  const props = { columns, initial, viewportWidth: 1000, tableLabel: "审查表格", onSave() { saved++; }, onClose() { closed++; } };
  let tree = h.draw(props); find(tree, "input", p => p["aria-label"] === "名称列宽").props.onChange({ target: { value: "222" } });
  tree = h.draw(props); find(tree, "input", p => p["aria-label"] === "显示金额").props.onChange();
  tree = h.draw(props); find(tree, "button", p => p["aria-label"] === "上移名称").props.onClick();
  tree = h.draw(props); find(tree, "button", p => words(p.children) === "取消").props.onClick();
  assert.equal(saved, 0); assert.equal(closed, 1); assert.deepEqual(initial, before);
});

test("audit: invalid pixel width cannot save and confirmation persists a normalized draft once", () => {
  const h = dialogHarness(), initial = base(); let saved;
  const props = { columns, initial, viewportWidth: 1000, tableLabel: "审查表格", onSave(value) { saved = value; }, onClose() {} };
  let tree = h.draw(props); find(tree, "input", p => p["aria-label"] === "名称列宽").props.onChange({ target: { value: "1e3" } });
  tree = h.draw(props); find(tree, "form", () => true).props.onSubmit({ preventDefault() {} }); assert.equal(saved, undefined);
  tree = h.draw(props); assert.match(words(tree), /列宽必须为/); find(tree, "input", p => p["aria-label"] === "名称列宽").props.onChange({ target: { value: "222" } });
  tree = h.draw(props); find(tree, "form", () => true).props.onSubmit({ preventDefault() {} }); assert.equal(saved.widths.name, 222); assert.equal(initial.widths.name, 180);
});
