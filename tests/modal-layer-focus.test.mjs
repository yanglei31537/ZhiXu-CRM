import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const source = await readFile(new URL("app/components/ModalLayer.tsx", root), "utf8");
const guardedSource = await readFile(new URL("app/components/GuardedModalLayer.tsx", root), "utf8");
const hookSource = await readFile(new URL("app/components/useDialogDismissGuard.ts", root), "utf8");
const pageSource = await readFile(new URL("app/page.tsx", root), "utf8");
const compile = (text, fileName = "component.tsx") => ts.transpileModule(text, { fileName, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const jsx = (type, props) => ({ type, props });

function fixture() {
  const listeners = new Map(), effects = [], microtasks = [], exports = {};
  const flushMicrotasks = () => { microtasks.splice(0).forEach(fn => fn()); };
  const document = {
    activeElement: null,
    addEventListener(type, fn) { const set = listeners.get(type) ?? new Set(); set.add(fn); listeners.set(type, set); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatchEvent(event) { for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event); },
  };
  class Element {
    constructor(tag = "button", { hidden = false, disabled = false, tabIndex = tag === "div" ? -1 : 0, parent = null } = {}) { this.tag = tag; this.hidden = hidden; this.disabled = disabled; this.tabIndex = tabIndex; this.isConnected = true; this.parent = parent; this.children = []; this.listeners = new Map(); parent?.children.push(this); }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    closest() { return this.hidden ? this : this.parent?.closest() ?? null; }
    matches(selector) { return selector.split(",").includes(this.tag); }
    getClientRects() { return this.hidden || !this.isConnected ? [] : [{}]; }
    querySelectorAll() { return this.children.flatMap(node => [node, ...node.querySelectorAll()]).filter(node => !node.disabled && ["button", "input", "select", "textarea", "a"].includes(node.tag)); }
    focus() { if (!this.isConnected || this.disabled) return; this.focusCount = (this.focusCount ?? 0) + 1; document.activeElement = this; document.dispatchEvent({ type: "focusin", target: this }); }
    addEventListener(type, fn) { const set = this.listeners.get(type) ?? new Set(); set.add(fn); this.listeners.set(type, set); }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
    dispatchEvent(event) { event.target ??= this; for (const fn of [...(this.listeners.get(event.type) ?? [])]) fn(event); if (event.bubbles) this.parent?.dispatchEvent(event); }
  }
  class Form extends Element { constructor(parent) { super("form", { parent, tabIndex: -1 }); } }
  document.body = new Element("body"); document.activeElement = document.body;
  class CustomEvent { constructor(type, options) { this.type = type; Object.assign(this, options); } }
  vm.runInNewContext(compile(source), { exports, document, HTMLElement: Element, HTMLFormElement: Form, Node: Element, CustomEvent, queueMicrotask: fn => microtasks.push(fn),
    require: name => name === "react" ? { useRef: current => ({ current }), useLayoutEffect: callback => effects.push(callback) } : name === "react-dom" ? { createPortal: node => node } : { jsx, jsxs: jsx },
  });
  function mount(props = {}, options = {}) {
    effects.length = 0;
    const result = exports.default(props);
    const layer = new Element("div", { parent: document.body });
    const first = new Element("button", { parent: layer }), input = new Element("input", { parent: layer }), last = new Element("button", { parent: layer });
    if (options.empty) layer.children = [];
    if (options.hiddenInput) input.hidden = true;
    if (options.autofocus) document.activeElement = last;
    result.props.ref.current = layer;
    const mountedEffects = [...effects]; let cleanups = mountedEffects.map(fn => fn()).filter(Boolean);
    return { layer, first, input, last, props: result.props,
      replayEffects() { cleanups.reverse().forEach(fn => fn()); cleanups = mountedEffects.map(fn => fn()).filter(Boolean); flushMicrotasks(); },
      unmount(defer = false) { cleanups.reverse().forEach(fn => fn()); layer.isConnected = false; layer.children.forEach(node => { node.isConnected = false; }); if (!defer) flushMicrotasks(); } };
  }
  return { document, Element, Form, mount, flushMicrotasks, saved: exports.notifyWorkspaceFormSaved, navigate: exports.notifyWorkspaceNavigation };
}
const key = (value = "Tab", shiftKey = false) => ({ key: value, shiftKey, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} });

test("ModalLayer focuses an editable field and restores the real trigger, retaining existing autofocus", () => {
  const f = fixture(), opener = new f.Element(); opener.focus();
  const dialog = f.mount(); assert.equal(f.document.activeElement, dialog.input);
  dialog.unmount(); assert.equal(f.document.activeElement, opener);
  const autofocus = f.mount({}, { autofocus: true }); assert.equal(f.document.activeElement, autofocus.last);
});

test("StrictMode replay does not refocus the old business window and real close still restores its original trigger", () => {
  const f = fixture(), opener = new f.Element(); opener.focus(); const dialog = f.mount();
  dialog.replayEffects(); assert.equal(f.document.activeElement, dialog.input); assert.equal(opener.focusCount, 1);
  dialog.unmount(); assert.equal(f.document.activeElement, opener); assert.equal(opener.focusCount, 2);
});

test("a replacement dialog gaining focus before cleanup completes is not displaced by the old trigger", () => {
  const f = fixture(), opener = new f.Element(); opener.focus(); const old = f.mount(); old.unmount(true);
  f.document.activeElement = f.document.body; const replacement = f.mount(); f.flushMicrotasks();
  assert.equal(f.document.activeElement, replacement.input); assert.equal(opener.focusCount, 1);
});

test("accepted business navigation never restores the departed window while the new detail is loading", () => {
  const f = fixture(), oldWindowTrigger = new f.Element(); oldWindowTrigger.focus();
  const source = f.mount(); source.replayEffects();
  f.navigate(); source.unmount(true); f.document.activeElement = f.document.body;
  f.flushMicrotasks(); assert.equal(oldWindowTrigger.focusCount, 1);
  assert.equal(f.document.activeElement, f.document.body);
  const destination = f.mount(); assert.equal(f.document.activeElement, destination.input);
});

test("Tab and Shift+Tab wrap the top dialog; empty/hidden/disabled candidates do not leak focus", () => {
  const f = fixture(), dialog = f.mount({}, { hiddenInput: true });
  assert.equal(f.document.activeElement, dialog.first);
  dialog.last.focus(); const forward = key(); dialog.props.onKeyDown(forward); assert.ok(forward.defaultPrevented); assert.equal(f.document.activeElement, dialog.first);
  const backward = key("Tab", true); dialog.props.onKeyDown(backward); assert.ok(backward.defaultPrevented); assert.equal(f.document.activeElement, dialog.last);
  const empty = f.mount({}, { empty: true }), event = key(); empty.props.onKeyDown(event); assert.ok(event.defaultPrevented); assert.equal(f.document.activeElement, empty.layer);
});

test("nested dialogs exclusively own keyboard/focus, restoring the parent field when closed", () => {
  const f = fixture(); let outerKeys = 0;
  const outer = f.mount({ onKeyDown: () => { outerKeys++; } }); outer.last.focus();
  const inner = f.mount(); const event = key("Escape"); outer.props.onKeyDown(event); assert.equal(outerKeys, 0);
  outer.first.focus(); assert.equal(f.document.activeElement, inner.input, "background focus is redirected only by the upper dialog");
  inner.unmount(); assert.equal(f.document.activeElement, outer.last);
  outer.props.onKeyDown(event); assert.equal(outerKeys, 1);
});

test("existing keyboard handler prevents duplicate trapping; cleanup never steals focus from a newer dialog", () => {
  const f = fixture(); let handled = 0;
  const older = f.mount({ onKeyDown: event => { handled++; event.preventDefault(); } });
  older.last.focus(); older.props.onKeyDown(key()); assert.equal(handled, 1); assert.equal(f.document.activeElement, older.last);
  const newer = f.mount(); older.unmount(); assert.equal(f.document.activeElement, newer.input);
  newer.unmount();
});

test("a hidden or detached opener falls back to the remaining dialog without focusing an invisible control", () => {
  const f = fixture(), outer = f.mount(); outer.last.focus();
  const inner = f.mount(); outer.last.hidden = true; inner.unmount(); assert.equal(f.document.activeElement, outer.input);
});

test("successful persistent-form save bubbles a clean event only to its containing dialog", () => {
  const f = fixture(); let outerClean = 0, innerClean = 0;
  const outer = f.mount({ onFormSaved: () => { outerClean++; } }), inner = f.mount({ onFormSaved: () => { innerClean++; } });
  const form = new f.Form(inner.layer); f.saved(form); assert.equal(innerClean, 1); assert.equal(outerClean, 0);
  const notAForm = new f.Element("div", { parent: inner.layer }); f.saved(notAForm); assert.equal(innerClean, 1);
  outer.unmount(); inner.unmount();
});

function guardedFixture(busy = false) {
  const hook = {}, exports = {}, calls = { closed: 0, confirms: 0, accepted: false, clicks: 0 }, react = { useRef: current => ({ current }) };
  vm.runInNewContext(compile(hookSource), { exports: hook, require: () => react, window: { confirm() { calls.confirms++; return calls.accepted; } } });
  const ModalLayer = Symbol("portal");
  vm.runInNewContext(compile(guardedSource), { exports, require: name => name === "./ModalLayer" ? { default: ModalLayer } : name === "./useDialogDismissGuard" ? hook : { jsx, jsxs: jsx } });
  const result = exports.default({ busy, onClose: () => { calls.closed++; }, onClickCapture: () => { calls.clicks++; } });
  const event = (...matches) => ({ currentTarget: { contains: () => true }, target: { closest: selector => matches.includes(selector) ? {} : null }, defaultPrevented: false, stopped: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, isPropagationStopped() { return this.stopped; } });
  return { props: result.props, calls, event };
}

test("GuardedModalLayer refuses dirty dismiss/navigation once, accepts explicit discard and supports clean save", () => {
  const f = guardedFixture(); f.props.onChangeCapture(f.event("form"));
  const dismiss = f.event("[data-dialog-dismiss]"); f.props.onClickCapture(dismiss); assert.ok(dismiss.stopped); assert.equal(f.calls.clicks, 0); assert.equal(f.calls.confirms, 1);
  const navigation = f.event("[data-dialog-navigation]", "button"); f.props.onClickCapture(navigation); assert.ok(navigation.stopped); assert.equal(f.calls.confirms, 2);
  f.props.onFormSaved(); const escape = f.event(); escape.key = "Escape"; f.props.onKeyDown(escape); assert.equal(f.calls.closed, 1); assert.equal(f.calls.confirms, 2);
  f.props.onChangeCapture(f.event("form")); f.calls.accepted = true; f.props.onClickCapture(f.event("[data-dialog-dismiss]")); assert.equal(f.calls.confirms, 3); assert.equal(f.calls.clicks, 1);
  f.props.onKeyDown(escape); assert.equal(f.calls.confirms, 3, "accepted discard does not cause a second confirmation");
});

test("GuardedModalLayer blocks in-flight Escape and dismiss without prompting or invoking callbacks", () => {
  const f = guardedFixture(true); assert.equal(f.props["data-busy"], "true");
  const event = f.event("[data-dialog-dismiss]"); f.props.onClickCapture(event); assert.ok(event.stopped);
  const escape = f.event(); escape.key = "Escape"; f.props.onKeyDown(escape); assert.equal(f.calls.closed, 0); assert.equal(f.calls.confirms, 0); assert.equal(f.calls.clicks, 0);
});

test("customer and tax dialogs bind guarded close, mark row edits, and persistent forms clear only after a successful response", () => {
  const ast = ts.createSourceFile("page.tsx", pageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  for (const name of ["CustomersPage", "TaxPage"]) {
    const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name); assert.ok(fn);
    let dialogs = 0, dismissals = 0;
    function visit(node) {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(ast), attrs = node.attributes.properties, attr = key => attrs.find(value => value.name?.getText(ast) === key);
        assert.notEqual(tag, "ModalLayer", `${name} must not retain unguarded legacy dialogs`);
        if (tag === "GuardedModalLayer") {
          dialogs++;
          assert.ok(attr("onClose"));
          if (name === "TaxPage" && attr("aria-label")?.initializer?.text === "开票申请详情") {
            assert.doesNotMatch(node.parent.getText(ast), /<(?:input|form|select|textarea)\b|onSubmit=/, "invoice details may omit busy only while read-only");
          } else assert.ok(attr("busy"));
        }
        if (tag === "button" && /setShowForm\(false\)|setGroupDetail\(null\)|setCustomerDetail\(null\)|closeImportModal|closeRequest|setEmailInvoice\(null\)|setShowProvider\(false\)/.test(attr("onClick")?.getText(ast) ?? "")) { dismissals++; assert.ok(attr("data-dialog-dismiss")); }
      }
      ts.forEachChild(node, visit);
    }
    visit(fn); assert.equal(dialogs, 4); assert.ok(dismissals >= 8);
    if (name === "CustomersPage") for (const update of ["updateGroup", "updateProcurementEntity", "updateOrgUnit", "createProcurementEntity", "createOrgUnit"]) {
      const handler = fn.body.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === update); const text = handler.getText(ast);
      assert.match(text, /const submittedForm = event.currentTarget/);
      assert.ok(text.indexOf("notifyWorkspaceFormSaved(submittedForm)") > text.indexOf("if (!response.ok) throw"));
      assert.ok(text.indexOf("notifyWorkspaceFormSaved(submittedForm)") < text.indexOf("await reloadGroupWorkspace"));
    }
  }
  assert.match(pageSource, /<button data-dirty-action[^\n]+onClick=\{addInvoiceItem\}/);
  assert.match(pageSource, /<button data-dirty-action[^\n]+removeInvoiceItem\(index\)/);
  assert.match(pageSource, /本月订单税额/);
});

test("every editable customer/tax form control becomes disabled while its exact request is in flight", () => {
  const ast = ts.createSourceFile("page.tsx", pageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const configs = {
    CustomersPage: { createCustomer: "saving", updateGroup: "saving", createProcurementEntity: "saving", updateProcurementEntity: "saving", createOrgUnit: "saving", updateOrgUnit: "saving", updateCustomer: "saving" },
    TaxPage: { submitInvoice: "saving", sendInvoiceEmail: "emailBusy", saveProvider: "providerBusy" },
  };
  const checked = new Set(); let controls = 0;
  for (const fn of ast.statements) {
    if (!ts.isFunctionDeclaration(fn) || !configs[fn.name?.text]) continue;
    const config = configs[fn.name.text];
    function visit(node, handler) {
      if (ts.isJsxElement(node) && node.openingElement.tagName.getText(ast) === "form") {
        handler = node.openingElement.attributes.properties.find(property => property.name?.getText(ast) === "onSubmit")?.initializer?.expression?.getText(ast);
      }
      const busy = config[handler];
      if (busy && (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ["input", "select", "textarea"].includes(node.tagName.getText(ast))) {
        controls++; checked.add(handler);
        const disabled = node.attributes.properties.find(property => property.name?.getText(ast) === "disabled");
        assert.ok(disabled, `${handler}: ${node.getText(ast)}`);
        if (disabled.initializer) {
          const expression = disabled.initializer.expression.getText(ast);
          assert.match(expression, new RegExp(`\\b${busy}\\b`), `${handler}: must use its own pending-request flag`);
          assert.equal(vm.runInNewContext(expression, { [busy]: true }), true, `${handler}: pending submission must short-circuit all other conditions`);
        }
      }
      ts.forEachChild(node, child => visit(child, handler));
    }
    visit(fn, null);
  }
  assert.equal(checked.size, 10); assert.ok(controls > 65);
});
