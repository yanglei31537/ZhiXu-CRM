import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const files = ["PurchasingPage", "SalesFulfillmentPage", "SettlementsPage", "ReturnsPage", "ProductionPage"];
const sourceByName = Object.fromEntries(await Promise.all(files.map(async file => [file, await readFile(new URL(`app/components/${file}.tsx`, root), "utf8")])));
const hookSource = await readFile(new URL("app/components/useDialogDismissGuard.ts", root), "utf8");
function compile(source, fileName = "component.tsx") {
  return ts.transpileModule(source, { fileName, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
}
function mount(name, busy = false) {
  const calls = { closed: 0, confirmations: 0, discard: false };
  const react = { useRef: value => ({ current: value }), useEffect() {} };
  const hook = {};
  vm.runInNewContext(compile(hookSource), { exports: hook, require: dependency => { assert.equal(dependency, "react"); return react; }, window: { confirm: () => { calls.confirmations++; return calls.discard; } } });
  const source = sourceByName[name];
  const ast = ts.createSourceFile(`${name}.tsx`, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const modal = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "Modal");
  assert.ok(modal);
  const exports = {}, jsx = (type, props) => ({ type, props });
  vm.runInNewContext(compile(`${modal.getText(ast)}\nexport { Modal };`), {
    exports, ...react, ...hook, X: "close-icon", styles: {}, document: { body: {} },
    ModalLayer: Symbol("body portal"),
    require: dependency => { assert.equal(dependency, "react/jsx-runtime"); return { jsx, jsxs: jsx }; },
  });
  const layer = exports.Modal({ title: "Test", busy, onClose: () => { calls.closed++; }, children: null });
  const backdrop = layer.props.children[0];
  const event = (...matches) => ({ currentTarget: { contains: () => true }, target: { closest: selector => matches.includes(selector) ? {} : null }, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } });
  function clickDismiss(callback = backdrop.props.onClick) {
    const click = event("[data-dialog-dismiss]"); layer.props.onClickCapture(click); if (!click.stopped) callback(); return click;
  }
  return { layer, calls, event, clickDismiss };
}

// Finance and Sales use asynchronous in-app confirmation; actual handlers run in their dismiss tests.
for (const name of files.filter(name => !["SettlementsPage", "SalesFulfillmentPage"].includes(name))) {
  test(`${name}: child portal changes and dismissal are owned by the child dialog`, () => {
    const { layer, calls, event, clickDismiss } = mount(name);
    const child = event("form", "[data-dialog-dismiss]"); child.currentTarget.contains = () => false;
    layer.props.onChangeCapture(child); layer.props.onClickCapture(child);
    assert.equal(calls.confirmations, 0); assert.equal(child.stopped, undefined);
    clickDismiss(); assert.equal(calls.confirmations, 0); assert.equal(calls.closed, 1);
  });
  test(`${name}: untouched/read-only dialog dismisses without an unsaved warning`, () => {
    const { layer, calls, clickDismiss } = mount(name);
    assert.equal(layer.props["data-business-dialog"], "true"); assert.equal(layer.props["data-busy"], "false");
    clickDismiss(); assert.equal(calls.closed, 1); assert.equal(calls.confirmations, 0);
  });
  test(`${name}: form changes guard backdrop, Escape and return/cancel; refusal keeps the draft`, () => {
    const { layer, calls, event, clickDismiss } = mount(name);
    layer.props.onChangeCapture(event("form"));
    clickDismiss();
    let returned = 0; clickDismiss(() => { returned++; });
    const escape = event(); escape.key = "Escape"; layer.props.onKeyDown(escape);
    assert.equal(calls.closed, 0); assert.equal(returned, 0); assert.equal(calls.confirmations, 3);
    calls.discard = true; clickDismiss(() => { returned++; });
    assert.equal(returned, 1, "return-to-detail must keep its own callback, not close the entire dialog");
    assert.equal(calls.closed, 0);
    clickDismiss(); assert.equal(calls.closed, 1); assert.equal(calls.confirmations, 4, "an accepted discard clears the old edit marker");
  });
  test(`${name}: button-only edits are protected, but search/filter and disabled controls are not drafts`, () => {
    const clean = mount(name);
    clean.layer.props.onChangeCapture(clean.event("form", '[data-workspace-filter],input[type="search"],[readonly],:disabled'));
    clean.layer.props.onClickCapture(clean.event("[data-dirty-action]", ":disabled"));
    clean.clickDismiss(); assert.equal(clean.calls.confirmations, 0);
    const dirty = mount(name); dirty.layer.props.onClickCapture(dirty.event("[data-dirty-action]")); dirty.clickDismiss();
    assert.equal(dirty.calls.closed, 0); assert.equal(dirty.calls.confirmations, 1);
  });
  test(`${name}: in-flight submission blocks Escape and cancellation even if discard would be accepted`, () => {
    const { layer, calls, event, clickDismiss } = mount(name, true);
    assert.equal(layer.props["data-busy"], "true"); calls.discard = true;
    layer.props.onChangeCapture(event("form")); clickDismiss();
    const escape = event(); escape.key = "Escape"; layer.props.onKeyDown(escape);
    assert.equal(calls.closed, 0); assert.equal(calls.confirmations, 0);
  });
}

test("all five pages mark user dismiss controls, and business row edits are marked for both dialog and workspace", () => {
  for (const [name, source] of Object.entries(sourceByName)) {
    const ast = ts.createSourceFile(`${name}.tsx`, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let closeCount = 0, lineEditCount = 0, sourceResetCount = 0;
    function visit(node) {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        if (node.tagName.getText(ast) === "button") {
          const attrs = node.attributes.properties;
          const onClick = attrs.find(attr => attr.name?.getText(ast) === "onClick")?.getText(ast) || "";
          const container = node.parent.parent;
          const sourceReset = name === "SettlementsPage" && ts.isJsxElement(container) &&
            container.openingElement.attributes.properties.some(attr => attr.name?.getText(ast) === "data-settlement-source-scope");
          if (sourceReset) {
            // This toolbar resets a filter outside the modal. It must reject all pending form states itself.
            sourceResetCount++;
            assert.match(onClick, /closeModal\(\); setSourceScope\(null\)/);
            assert.match(attrs.find(attr => attr.name?.getText(ast) === "disabled")?.getText(ast) ?? "",
              /locked \|\| recovering \|\| !!mode && mode !== "detail"/);
            const handler = attrs.find(attr => attr.name?.getText(ast) === "onClick").initializer.expression.getText(ast);
            for (const blocker of ["inactive", "busy", "recovering", "uncertain", "draft", "none"]) {
              const calls = [];
              const click = vm.runInNewContext("(" + handler + ")", {
                usable: () => blocker !== "inactive", busyRef: { current: blocker === "busy" },
                recoveryRefreshing: { current: blocker === "recovering" }, requestIdentity: { current: { uncertain: blocker === "uncertain" } },
                hasPendingForm: () => blocker === "draft", closeModal: () => calls.push("close"), setSourceScope: scope => calls.push(scope),
                setPage: page => calls.push(page), setQuery: () => {}, setQueryInput: () => {}, setStatus: () => {},
              });
              click();
              assert.deepEqual(calls, blocker === "none" ? ["close", null, 1] : [], blocker);
            }
          } else if (/onClose|closeModal|backToDetail|returnToDetail|setMode\("detail"\)/.test(onClick)) { closeCount++; assert.ok(attrs.some(attr => attr.name?.getText(ast) === "data-dialog-dismiss"), `${name}: ${onClick}`); }
          if (/setLines\(|setReceiveLines\(|setShipDrafts\(|setQuantities\(|fillAvailable/.test(onClick)) { lineEditCount++; assert.ok(attrs.some(attr => attr.name?.getText(ast) === "data-dirty-action"), `${name}: ${onClick}`); }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ast); assert.ok(closeCount >= 2, name);
    if (name === "SettlementsPage") assert.equal(sourceResetCount, 1);
    if (name !== "SettlementsPage") assert.ok(lineEditCount > 0, `${name} has bulk-fill or add/remove controls`);
    if (name !== "ProductionPage") assert.match(source, /<Modal key=\{mode\}/, "successful save changes mode and resets dialog edit state");
  }
});
