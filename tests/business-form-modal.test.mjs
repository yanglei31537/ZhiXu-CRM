import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import postcss from "postcss";

const source = await readFile(new URL("../app/components/BusinessFormModal.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/components/BusinessFormModal.module.css", import.meta.url), "utf8");
const ast = ts.createSourceFile("BusinessFormModal.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const modal = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "BusinessFormModal");
assert.ok(modal);
const code = ts.transpileModule(`${modal.getText(ast)}\nexport { BusinessFormModal as Modal };`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const text = node => typeof node === "string" ? node : Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : "";

function harness(initialBusy = false) {
  const slots = [], effects = [], calls = { closed: 0, returned: 0, restored: 0, native: 0 };
  let cursor = 0, tree, busy = initialBusy, live = true;
  const same = (a, b) => a && b && a.length === b.length && a.every((item, index) => item === b[index]);
  const hooks = {
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { assert.equal(live, true, "unmounted modal must not set state"); slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useLayoutEffect(effect, deps) { const index = cursor++, old = slots[index]; if (!old || !same(old.deps, deps)) effects.push(() => { old?.cleanup?.(); slots[index] = { deps, cleanup: effect(), effect: true }; }); },
  };
  const exports = {}, jsx = (type, props) => ({ type, props });
  vm.runInNewContext(code, { exports, ...hooks, ModalLayer: "portal", X: "close-icon", styles: new Proxy({}, { get: (_target, key) => String(key) }), window: { confirm() { calls.native++; throw new Error("native confirm must not be used"); } }, require: dependency => { assert.equal(dependency, "react/jsx-runtime"); return { jsx, jsxs: jsx }; } });
  const close = () => { calls.closed++; }, form = { type: "form", props: { children: { type: "input", props: { value: "sales_order:21" } } } };
  const layerDom = { contains: element => element?.belongs !== false };
  function draw(nextBusy = busy) { busy = nextBusy; cursor = 0; tree = exports.Modal({ title: "确认应收", busy, onClose: close, children: form }); effects.splice(0).forEach(effect => effect()); return tree; }
  function event(matches = [], button = null, contains = true) { return { currentTarget: { ...layerDom, contains: element => contains && layerDom.contains(element) }, target: { closest: selector => selector === "button[data-dialog-dismiss],button[data-dialog-navigation]" ? button : matches.includes(selector) ? {} : null }, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } }; }
  function makeButton(callback = close) { const button = { isConnected: true, disabled: false, belongs: true, matches: () => button.disabled, focus() { calls.restored++; }, click() { const e = event([], button); tree.props.onClickCapture(e); if (!e.stopped) callback(); } }; return button; }
  function clickLabel(label) { const button = nodes(tree).find(node => node.type === "button" && text(node) === label); assert.ok(button, label); button.props.onClick(); return button; }
  function change(matches = ["form"], belongs = true) { tree.props.onChangeCapture(event(matches, null, belongs)); }
  function escape() { tree.props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} }); }
  draw();
  return { calls, draw, change, escape, makeButton, event, clickLabel, form, get tree() { return tree; }, confirm: () => nodes(tree).find(node => node.props?.role === "alertdialog"), unmount() { live = false; slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); } };
}

test("business form cancel shows in-app confirmation, refusal preserves the exact form and input", () => {
  const h = harness(), cancel = h.makeButton(); h.change(); cancel.click(); h.draw();
  assert.ok(h.confirm()); assert.equal(h.calls.closed, 0); assert.equal(h.calls.native, 0);
  assert.ok(nodes(h.tree).includes(h.form)); assert.equal(nodes(h.tree).find(node => node.props?.inert)?.props["aria-hidden"], true);
  const keep = h.clickLabel("继续编辑"); assert.equal(keep.props.autoFocus, true); h.draw();
  assert.equal(h.confirm(), undefined); assert.ok(nodes(h.tree).includes(h.form)); assert.equal(h.calls.closed, 0); assert.equal(h.calls.restored, 1);
  cancel.click(); h.draw(); assert.ok(h.confirm(), "rejecting does not mark the draft clean");
});

for (const action of ["cancel", "return"]) test(`${action}: accepting resumes only the original action once, without saving`, () => {
  const h = harness(), button = h.makeButton(action === "return" ? () => { h.calls.returned++; } : undefined);
  h.change(); button.click(); h.draw(); const approve = nodes(h.tree).find(node => node.type === "button" && text(node) === "放弃并返回");
  approve.props.onClick(); approve.props.onClick(); h.draw();
  assert.equal(h.calls.closed, action === "cancel" ? 1 : 0); assert.equal(h.calls.returned, action === "return" ? 1 : 0); assert.equal(h.calls.native, 0);
});

test("Escape asks once; Escape or backdrop in confirmation only returns to editing", () => {
  const h = harness(); h.change(); h.escape(); h.draw(); assert.ok(h.confirm());
  h.escape(); h.draw(); assert.equal(h.confirm(), undefined); assert.equal(h.calls.closed, 0);
  h.escape(); h.draw(); const backdrop = nodes(h.tree).find(node => node.props?.["aria-label"] === "继续编辑，不放弃草稿");
  assert.equal(backdrop.props.tabIndex, -1); backdrop.props.onClick(); h.draw(); assert.equal(h.calls.closed, 0);
  h.escape(); h.draw(); h.clickLabel("放弃并返回"); h.draw(); assert.equal(h.calls.closed, 1);
});

test("pristine, search, readonly and nested portal changes do not prompt", () => {
  for (const kind of ["pristine", "search", "readonly", "child"]) {
    const h = harness();
    if (kind === "search" || kind === "readonly") h.change(["form", '[data-workspace-filter],input[type="search"],[readonly],:disabled']);
    if (kind === "child") h.change(["form"], false);
    h.makeButton().click(); h.draw(); assert.equal(h.calls.closed, 1, kind); assert.equal(h.confirm(), undefined, kind);
  }
});

test("button edits mark dirty; repeated cancel cannot replace the pending action", () => {
  const h = harness(); h.tree.props.onClickCapture(h.event(["[data-dirty-action]"]));
  h.makeButton(() => { h.calls.returned++; }).click(); h.makeButton().click(); h.draw(); h.clickLabel("放弃并返回"); h.draw();
  assert.equal(h.calls.returned, 1); assert.equal(h.calls.closed, 0);
});

test("busy and unknown-result lock forbid dismiss, including a previously opened confirmation", () => {
  const locked = harness(true); locked.change(); locked.makeButton().click(); locked.escape(); locked.draw();
  assert.equal(locked.calls.closed, 0); assert.equal(locked.confirm(), undefined);
  const h = harness(); h.change(); h.makeButton().click(); h.draw(); const oldAccept = nodes(h.tree).find(node => text(node) === "放弃并返回");
  h.draw(true); oldAccept.props.onClick(); h.draw(true); assert.equal(h.calls.closed, 0); assert.ok(h.confirm());
  assert.equal(nodes(h.tree).find(node => text(node) === "放弃并返回").props.disabled, true);
  h.draw(false); h.clickLabel("放弃并返回"); h.draw(); assert.equal(h.calls.closed, 1);
});

test("unmounted, removed or disabled original buttons cannot be replayed", () => {
  for (const condition of ["unmount", "removed", "disabled"]) {
    const h = harness(), button = h.makeButton(); h.change(); button.click(); h.draw(); const accept = nodes(h.tree).find(node => text(node) === "放弃并返回");
    if (condition === "unmount") h.unmount(); else if (condition === "removed") button.isConnected = false; else button.disabled = true;
    accept.props.onClick(); if (condition !== "unmount") h.draw(); assert.equal(h.calls.closed, 0, condition);
  }
});

test("verified successful save clears pending confirmation without replaying cancellation", () => {
  const h = harness(); h.change(); h.makeButton().click(); h.draw(); h.tree.props.onFormSaved(); h.draw();
  assert.equal(h.calls.closed, 0); assert.equal(h.confirm(), undefined); h.makeButton().click(); assert.equal(h.calls.closed, 1);
});

test("shared confirmation stays in the existing fixed modal layer, scrolls and has no native confirm dependency", () => {
  assert.doesNotMatch(modal.getText(ast), /window\.confirm|useDialogDismissGuard/);
  const rules = new Map(); postcss.parse(css).walkRules(rule => { rules.set(rule.selector, Object.fromEntries(rule.nodes.filter(node => node.type === "decl").map(node => [node.prop, node.value]))); });
  assert.equal(rules.get(".discardOverlay").position, "absolute"); assert.equal(rules.get(".discardOverlay").inset, "0"); assert.equal(rules.get(".discardOverlay")["z-index"], "1"); assert.equal(rules.get(".discardOverlay")["place-items"], "center");
  assert.equal(rules.get(".discardCard").overflow, "auto"); assert.equal(rules.get(".discardCard").width, "min(440px, 100%)");
});


