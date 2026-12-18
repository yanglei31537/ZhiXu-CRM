import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const sources = Object.fromEntries(await Promise.all(["CrmPage", "QuotationsPage"].map(async name => [name, await readFile(new URL(`app/components/${name}.tsx`, root), "utf8")])));
const guardSource = await readFile(new URL("app/components/GuardedModalLayer.tsx", root), "utf8");
const hookSource = await readFile(new URL("app/components/useDialogDismissGuard.ts", root), "utf8");

function mountModal(name, { busy = false } = {}) {
  const source = sources[name];
  const ast = ts.createSourceFile(`${name}.tsx`, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const modal = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "Modal");
  assert.ok(modal, "test must exercise the real component function");
  const compiled = ts.transpileModule(`${modal.getText(ast)}\nexport { Modal };`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX }, fileName: `${name}.tsx`,
  }).outputText;
  const calls = { close: 0, confirmations: 0, answer: false };
  const exports = {}, ModalLayer = Symbol("body portal");
  const jsx = (type, props) => ({ type, props });
  const react = { useRef: current => ({ current }), useEffect: () => {} };
  const window = { confirm: () => { calls.confirmations += 1; return calls.answer; } };
  const hook = {}, guarded = {};
  const transpile = text => ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  vm.runInNewContext(transpile(hookSource), { exports: hook, window, require: () => react });
  vm.runInNewContext(transpile(guardSource), { exports: guarded, require: name => ({ "react/jsx-runtime": { jsx, jsxs: jsx }, "./ModalLayer": { default: ModalLayer }, "./useDialogDismissGuard": hook })[name] });
  vm.runInNewContext(compiled, {
    exports, ...react, ModalLayer, GuardedModalLayer: guarded.default, X: Symbol("close icon"), styles: {},
    window, document: { activeElement: null },
    require: dependency => { assert.equal(dependency, "react/jsx-runtime"); return { jsx, jsxs: jsx }; },
  });
  let layer = exports.Modal({ title: "Example", busy, onClose: () => { calls.close += 1; }, children: null });
  if (layer.type === guarded.default) layer = guarded.default(layer.props);
  assert.equal(layer.type, ModalLayer);
  const backdrop = layer.props.children[0];
  const event = selector => ({ currentTarget: { contains: () => true }, target: { closest: match => match === selector ? {} : null }, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, isPropagationStopped() { return Boolean(this.stopped); } });
  function clickBackdrop() { const click = event("[data-dialog-dismiss]"); layer.props.onClickCapture(click); if (!click.stopped) backdrop.props.onClick(); }
  return { layer, backdrop, calls, event, clickBackdrop };
}

for (const name of Object.keys(sources)) {
  test(`${name}: read-only details use the portal and close without a false unsaved prompt`, () => {
    const { layer, calls, clickBackdrop } = mountModal(name);
    assert.equal(layer.props.role, "dialog"); assert.equal(layer.props["aria-modal"], "true");
    clickBackdrop(); assert.equal(calls.close, 1); assert.equal(calls.confirmations, 0);
  });

  test(`${name}: dirty form protects backdrop, Escape and footer cancel; explicit discard closes`, () => {
    const { layer, calls, event, clickBackdrop } = mountModal(name);
    layer.props.onChangeCapture(event("form"));
    clickBackdrop();
    layer.props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    const cancel = event("[data-dialog-dismiss]"); layer.props.onClickCapture(cancel);
    assert.equal(cancel.prevented, true); assert.equal(cancel.stopped, true);
    assert.equal(calls.close, 0); assert.equal(calls.confirmations, 3);
    calls.answer = true; clickBackdrop(); assert.equal(calls.close, 1);
  });

  test(`${name}: posting prevents every guarded close and never prompts to discard`, () => {
    const { layer, backdrop, calls, event, clickBackdrop } = mountModal(name, { busy: true });
    layer.props.onChangeCapture(event("form")); calls.answer = true;
    assert.equal(backdrop.props.disabled, true);
    clickBackdrop(); layer.props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    layer.props.onClickCapture(event("[data-dialog-dismiss]"));
    assert.equal(calls.close, 0); assert.equal(calls.confirmations, 0);
  });

  test(`${name}: list search and pagination are excluded from workspace draft tracking`, () => {
    assert.match(sources[name], /<form data-workspace-filter className="search-box"/);
    const ast = ts.createSourceFile(`${name}.tsx`, sources[name], ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let paginationFound = false;
    function visit(node) {
      if (ts.isJsxElement(node) && node.openingElement.tagName.getText(ast) === "form" && node.getText(ast).includes('aria-label="跳转页码"')) {
        paginationFound = true; assert.ok(node.openingElement.attributes.properties.some(property => property.name?.getText(ast) === "data-workspace-filter"));
      }
      ts.forEachChild(node, visit);
    }
    visit(ast); assert.ok(paginationFound);
  });
}

test("quotation add/remove line actions mark the draft dirty even without an input change", () => {
  const { layer, calls, event, clickBackdrop } = mountModal("QuotationsPage");
  layer.props.onClickCapture(event("[data-dirty-action]")); clickBackdrop();
  assert.equal(calls.close, 0); assert.equal(calls.confirmations, 1);
  assert.match(sources.QuotationsPage, /data-dirty-action aria-label=\{`删除第/);
  const ast = ts.createSourceFile("QuotationsPage.tsx", sources.QuotationsPage, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let addFound = false;
  function visit(node) {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(ast) === "button" && node.getText(ast).includes("添加商品行")) {
      addFound = true; assert.ok(node.openingElement.attributes.properties.some(property => property.name?.getText(ast) === "data-dirty-action"));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast); assert.ok(addFound);
});

test("cross-module jumps close only read-only detail before activating the destination", () => {
  for (const callback of ["onOpenQuotation", "onOpenOrder"]) assert.match(sources.CrmPage, new RegExp(`setDetail\\(null\\); ${callback}\\(`));
  for (const callback of ["onOpenOrder", "onOpenOpportunity"]) assert.match(sources.QuotationsPage, new RegExp(`setMode\\(null\\); ${callback}\\(`));
  for (const source of Object.values(sources)) {
    assert.match(source, /if \(editing.current && !window.confirm\(/);
    assert.match(source, /querySelector\('[^']+\[data-busy="true"\]'/);
  }
});
