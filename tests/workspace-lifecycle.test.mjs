import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
await import("../scripts/validation-typescript-loader.mjs");
const layout = await import("../lib/workspace-layout.ts");
const source = readFileSync(new URL("../app/components/DesktopWorkspace.tsx", import.meta.url), "utf8");

function harness() {
  const effects = [], notifications = [], saved = new Map(), windowListeners = new Map(), navigations = [];
  const React = {
    createContext: () => ({ Provider: "provider" }), useContext: () => null,
    useRef: value => ({ current: value }), useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: (fn, deps) => effects.push({ fn, deps }), useLayoutEffect: fn => fn(),
  };
  const jsx = (type, props) => ({ type, props });
  const modules = { react: React, "react/jsx-runtime": { jsx, jsxs: jsx }, "dockview-react": { DockviewReact: "dockview", themeLight: {} }, "lucide-react": new Proxy({}, { get: (_, key) => key }), "../../lib/workspace-layout": layout,
    "./ModalLayer": { notifyWorkspaceNavigation: () => navigations.push(true) } };
  const moduleObject = { exports: {} };
  const storage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
  const scope = { module: moduleObject, exports: moduleObject.exports, require: name => name.endsWith(".css") ? {} : modules[name] ?? assert.fail(`unexpected import ${name}`),
    localStorage: storage, setTimeout: () => 1, clearTimeout: () => {}, console,
    document: { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    CustomEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); this.defaultPrevented = false; } preventDefault() { this.defaultPrevented = true; } },
    window: { localStorage: storage, addEventListener: (name, fn) => windowListeners.set(name, fn), removeEventListener: name => windowListeners.delete(name), confirm: () => true,
      dispatchEvent(event) { windowListeners.get(event.type)?.(event); return !event.defaultPrevented; } },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText, scope);
  const tree = moduleObject.exports.default({ entries: [{ id: "orders", label: "订单", domain: "销售" }, { id: "inventory", label: "库存", domain: "仓储" }], storageKey: "test-layout", request: { id: "orders", token: 0 }, onActive: id => notifications.push(id), renderPage: () => null });
  function find(node, type) { if (!node || typeof node !== "object") return null; if (node.type === type) return node; for (const child of [node.props?.children].flat(Infinity)) { const result = find(child, type); if (result) return result; } return null; }
  const handlers = Object.fromEntries(["layout", "active", "remove", "add"].map(key => [key, new Set()]));
  const subscribe = name => fn => { handlers[name].add(fn); return { dispose: () => handlers[name].delete(fn) }; };
  const api = { panels: [], activePanel: undefined, width: 1000, height: 700, get totalPanels() { return this.panels.length; }, layout: () => {}, toJSON: () => ({ floatingGroups: [] }),
    getPanel(id) { return this.panels.find(panel => panel.id === id); },
    addPanel(options) { const panel = { id: options.id, api: { setActive: () => { api.activePanel = panel; } }, group: { panels: [], api: { setVisible: () => {}, boundingBox: { left: 10, top: 10, width: 600, height: 400 } } } }; panel.group.panels = [panel]; api.panels.push(panel); api.activePanel = panel; return panel; },
    onDidLayoutChange: subscribe("layout"), onDidActivePanelChange: subscribe("active"), onDidRemovePanel: subscribe("remove"), onDidAddPanel: subscribe("add"),
  };
  return { api, handlers, notifications, saved, windowListeners, navigations, navigate: moduleObject.exports.confirmWorkspaceNavigation, lifecycle: effects.find(effect => effect.deps.length === 0).fn, onReady: find(tree, "dockview").props.onReady };
}

test("only accepted navigation suppresses departed dialog focus restoration", () => {
  const h = harness();
  h.windowListeners.set("zhixu:workspace-before-leave", event => event.preventDefault());
  assert.equal(h.navigate("orders"), false); assert.equal(h.navigations.length, 0);
  h.windowListeners.delete("zhixu:workspace-before-leave");
  assert.equal(h.navigate("orders"), true); assert.equal(h.navigations.length, 1);
});

for (const readyFirst of [true, false]) test(`StrictMode effect replay reattaches Dockview listeners (readyFirst=${readyFirst})`, () => {
  const h = harness();
  if (readyFirst) h.onReady({ api: h.api });
  let cleanup = h.lifecycle();
  if (!readyFirst) h.onReady({ api: h.api });
  assert.equal(h.handlers.active.size, 1);
  cleanup();
  assert.equal(h.handlers.active.size, 0);
  cleanup = h.lifecycle();
  assert.equal(h.handlers.active.size, 1, "Dockview does not call onReady again during effect replay");
  const panel = h.api.addPanel({ id: "inventory" });
  h.handlers.active.forEach(fn => fn({ panel }));
  assert.equal(h.notifications.at(-1), "inventory");
  h.windowListeners.get("pagehide")();
  const saved = JSON.parse(h.saved.get("test-layout"));
  assert.equal(saved.activeId, "inventory");
  assert.equal(saved.windows.length, 2);
  cleanup();
  for (const handlers of Object.values(h.handlers)) assert.equal(handlers.size, 0);
});
