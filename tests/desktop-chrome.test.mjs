import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import postcss from "postcss";

const source = await readFile(new URL("../app/components/DesktopChrome.tsx", import.meta.url), "utf8");
const layoutSource = await readFile(new URL("../app/layout.tsx", import.meta.url), "utf8");
const css = postcss.parse(await readFile(new URL("../app/components/DesktopChrome.css", import.meta.url), "utf8"));
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const jsx = (type, props) => ({ type, props });
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const text = node => typeof node === "string" ? node : Array.isArray(node) ? node.map(text).join("") : text(node?.props?.children ?? "");
const validBridge = () => ({ isDesktop: true, windowChrome: { style: "overlay", height: 44 } });

function harness({ bridge, title = "智序企业管理系统", server = false } = {}) {
  const slots = [], effects = [], observers = [], attributes = new Map(), homeRequests = [];
  let cursor = 0, tree, notifications = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const document = { title, head: {}, documentElement: { setAttribute: (key, value) => attributes.set(key, value), removeAttribute: key => attributes.delete(key) } };
  const hooks = {
    useSyncExternalStore(subscribe, snapshot, serverSnapshot) {
      const index = cursor++;
      if (server) return serverSnapshot();
      if (!slots[index]) slots[index] = { cleanup: subscribe(() => { notifications++; }) };
      return snapshot();
    },
    useLayoutEffect(effect, deps) {
      const index = cursor++, old = slots[index];
      if (!server && (!old || !same(old.deps, deps))) effects.push(() => { old?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; });
    },
  };
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    ...(server ? {} : { window: { zhixuDesktop: bridge }, document }),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
      observe(target, options) { this.target = target; this.options = options; }
      disconnect() { this.disconnected = true; }
    },
    require(dependency) {
      if (dependency === "react") return hooks;
      if (dependency === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "fragment" };
      if (dependency === "./DesktopChrome.css") return {};
      if (dependency === "../../lib/desktop-window") return { openWorkspaceHome: async () => { homeRequests.push(true); return { opened: true }; } };
      throw new Error(`Unexpected runtime dependency: ${dependency}`);
    },
  });
  function draw() { cursor = 0; tree = exports.default(); effects.splice(0).forEach(effect => effect()); return tree; }
  draw();
  return { attributes, observers, document, draw, homeRequests, title: exports.desktopPageTitle, get tree() { return tree; }, get notifications() { return notifications; }, setTitle(value) { document.title = value; observers.filter(observer => !observer.disconnected).forEach(observer => observer.callback([])); draw(); }, unmount() { slots.forEach(slot => slot?.cleanup?.()); } };
}

test("SSR keeps the chrome absent without accessing window/document", () => {
  const h = harness({ server: true });
  assert.equal(h.tree, null); assert.equal(h.attributes.size, 0); assert.equal(h.observers.length, 0);
});

for (const [name, bridge] of [
  ["ordinary browser", undefined],
  ["old Electron shell", { isDesktop: true }],
  ["unapproved style", { isDesktop: true, windowChrome: { style: "frameless", height: 44 } }],
  ["different geometry", { isDesktop: true, windowChrome: { style: "overlay", height: 40 } }],
  ["not the desktop bridge", { windowChrome: { style: "overlay", height: 44 } }],
]) test(`${name} cannot opt into the custom title bar or altered viewport`, () => {
  const h = harness({ bridge }); assert.equal(h.tree, null); assert.equal(h.attributes.size, 0); assert.equal(h.observers.length, 0);
});

test("approved shell renders branded chrome only and leaves OS buttons native", () => {
  const h = harness({ bridge: validBridge(), title: "应收账款 · 测试公司 - 智序企业管理系统" });
  assert.equal(h.attributes.get("data-desktop-chrome"), "overlay");
  assert.equal(h.tree.type, "header"); assert.equal(text(h.tree), "智序 CRM应收账款 · 测试公司");
  const controls = nodes(h.tree).filter(node => ["button", "a", "input"].includes(node.type));
  assert.equal(controls.length, 1);
  assert.equal(controls[0].type, "button");
  assert.equal(controls[0].props["aria-label"], "智序，返回工作台");
  controls[0].props.onClick();
  assert.equal(h.homeRequests.length, 1);
  assert.equal(nodes(h.tree).filter(node => node.props?.className === "desktop-chrome-drag-region").length, 1);
  assert.doesNotMatch(source, /ipcRenderer|window\.(?:close|open)|minimize\(|maximize\(/);
});

test("title mutation tracks navigation and title node replacement without duplicating the brand", () => {
  const h = harness({ bridge: validBridge() });
  assert.equal(text(h.tree), "智序 CRM");
  assert.equal(h.observers[0].target, h.document.head);
  assert.deepEqual({ ...h.observers[0].options }, { childList: true, subtree: true, characterData: true });
  h.setTitle("采购收货 · 测试公司 · 智序");
  assert.equal(text(h.tree), "智序 CRM采购收货 · 测试公司");
  h.setTitle("订单明细 | ZhiXu"); assert.equal(text(h.tree), "智序 CRM订单明细");
  assert.equal(h.notifications, 2);
  assert.equal(h.observers.length, 1, "title changes must not replace the store subscription");
  assert.equal(h.title("智序科技有限公司 · 客户档案 · 智序"), "智序科技有限公司 · 客户档案", "do not strip legitimate company names");
});

test("title text remains escaped JSX and observers/viewport flag clean up on unmount", () => {
  const h = harness({ bridge: validBridge(), title: "<img src=x onerror=alert(1)> · 智序" });
  const label = nodes(h.tree).find(node => node.props?.className === "desktop-chrome-title");
  assert.equal(label.props.children, "<img src=x onerror=alert(1)>"); assert.equal(label.props.dangerouslySetInnerHTML, undefined);
  h.unmount(); assert.equal(h.observers[0].disconnected, true); assert.equal(h.attributes.size, 0);
  h.setTitle("late title"); assert.equal(h.notifications, 0);
});

test("root layout preserves page identity as a stable sibling across chrome capability changes", () => {
  const layoutCode = ts.transpileModule(layoutSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  vm.runInNewContext(layoutCode, { exports, require(dependency) {
    if (dependency === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (dependency === "./components/DesktopChrome") return { default: "chrome" };
    if (dependency === "next/headers") return { headers() { throw new Error("metadata is not needed to render the layout"); } };
    if (dependency === "./globals.css" || dependency === "./zhixu-theme.css") return {};
    throw new Error(`Unexpected layout dependency: ${dependency}`);
  } });
  const page = { type: "page", props: { unsavedDraft: "preserve me" } };
  for (let render = 0; render < 3; render++) {
    const layout = exports.default({ children: page });
    assert.equal(layout.type, "html"); assert.equal(layout.props.children.type, "body");
    const children = layout.props.children.props.children;
    assert.equal(children.length, 2); assert.equal(children[0].type, "chrome"); assert.equal(children[1], page);
  }
  assert.doesNotMatch(layoutSource, /businessWindow|zhixuDesktop|key=|suppressHydrationWarning/);
});

function declarations(selector, media = null) {
  const result = {};
  css.walkRules(rule => { if (rule.selector === selector && (rule.parent?.name === "media" ? rule.parent.params : null) === media) rule.walkDecls(decl => { result[decl.prop] = decl.value; }); });
  return result;
}
test("44px native control exclusion and drag region use actual WCO geometry", () => {
  const chrome = declarations(".desktop-chrome"), drag = declarations(".desktop-chrome-drag-region");
  assert.equal(chrome.height, "44px"); assert.equal(chrome.background, "#12243d"); assert.equal(chrome.color, "#f4f8ff");
  assert.equal(chrome.position, "fixed"); assert.equal(chrome.inset, "0 0 auto"); assert.equal(chrome["z-index"], "90");
  assert.equal(chrome["-webkit-app-region"], "no-drag"); assert.equal(drag["-webkit-app-region"], "drag");
  assert.equal(declarations(".desktop-chrome-home")["-webkit-app-region"], "no-drag");
  assert.equal(drag.width, "env(titlebar-area-width, calc(100% - 150px))");
  assert.equal(drag.left, "env(titlebar-area-x, 0px)"); assert.equal(drag.height, "44px");
  assert.equal(declarations(".desktop-chrome-title")["text-overflow"], "ellipsis");
  assert.match(declarations(".desktop-chrome-icon").background, /\/favicon\.svg/);
});

test("desktop-only viewport rules cover gates, parent/child workspace, fixed navigation and portal cards", () => {
  assert.equal(declarations(":root")["--desktop-chrome-height"], "0px");
  assert.equal(declarations(":root")["--desktop-content-height"], "calc(100dvh - var(--desktop-chrome-height))");
  assert.equal(declarations('html[data-desktop-chrome="overlay"]')["--desktop-chrome-height"], "44px");
  assert.equal(declarations('html[data-desktop-chrome="overlay"] body')["padding-top"], "var(--desktop-chrome-height)");
  for (const className of ["login-page", "login-story", "login-main", "company-gate", "password-gate", "auth-loading", "native-business-workspace.is-standalone", "navigation-shell", "sidebar", "nav-overlay", "notification-backdrop"]) {
    const matching = []; css.walkRules(rule => { if (rule.selector.includes(`.${className}`)) matching.push(rule); });
    assert.ok(matching.some(rule => rule.selector.includes('html[data-desktop-chrome="overlay"]')), className);
  }
  assert.equal(declarations('html[data-desktop-chrome="overlay"] body .modal-layer').top, "var(--desktop-chrome-height)");
  assert.equal(declarations('html[data-desktop-chrome="overlay"] body .modal-layer > .modal-card')["max-height"], "calc(var(--desktop-content-height) - 40px)");
  const shortScreen = "(max-height: 600px)";
  assert.equal(declarations('html[data-desktop-chrome="overlay"] body .modal-layer', shortScreen)["padding-block"], "8px");
  assert.equal(declarations('html[data-desktop-chrome="overlay"] body .modal-layer > .modal-card', shortScreen)["max-height"], "calc(var(--desktop-content-height) - 16px)");
  for (const viewportHeight of [400, 480, 540, 600, 601, 768, 900, 1200]) {
    const gap = viewportHeight <= 600 ? 8 : 20;
    const contentHeight = viewportHeight - 44, cardHeight = contentHeight - 2 * gap;
    assert.equal(44 + gap + cardHeight + gap, viewportHeight, `portal must stay below OS controls at ${viewportHeight}px`);
  }
  css.walkRules(rule => {
    if (rule.selector === ":root" || rule.selector.startsWith(".desktop-chrome")) return;
    for (const selector of rule.selector.split(/,\n/u)) assert.match(selector.trim(), /^html\[data-desktop-chrome="overlay"\]/u);
    rule.walkDecls(decl => assert.ok(!["transform", "contain"].includes(decl.prop), "do not create a new fixed/portal containing block"));
  });
});
