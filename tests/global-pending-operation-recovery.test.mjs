import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
import postcss from "postcss";

const compile = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const files = await Promise.all([
  "../lib/pending-operation.ts", "../app/components/usePendingOperationRecovery.ts",
  "../app/components/PendingOperationRecoveryNotice.tsx", "../app/components/GlobalPendingOperationRecovery.tsx",
].map(path => readFile(new URL(path, import.meta.url), "utf8")));
const storageModule = {};
vm.runInNewContext(compile(files[0]), { exports: storageModule, Date, Object, Error });
const { reservePendingOperation, pendingOperationPrefix } = storageModule;
const actor = { currentUserId: 5, companyId: 7, permissions: [] };
const salesScope = { userId: 5, companyId: 7, module: "sales_fulfillment" };
const settlementScope = { ...salesScope, module: "settlements" };
const salesMarker = { version: 1, requestId: "sales-global-1234", action: "ship", sourceId: 11, startedAt: "2026-01-01T00:00:00.000Z" };
const settlementMarker = { ...salesMarker, requestId: "payment-global-1234", action: "pay", sourceId: 22 };
const fullPermissions = ["orders.read", "inventory.read", "finance.read"];
const tick = () => new Promise(resolve => setImmediate(resolve));
const response = value => ({ ok: true, status: 200, json: async () => value });
function receipt(call, patch = {}) {
  const marker = call.body.module === "sales_fulfillment" ? salesMarker : settlementMarker;
  return { companyId: 7, module: call.body.module, requestId: call.body.requestId, state: "committed", operationAction: marker.action, canReadTarget: false, ...patch };
}
function storage() { const rows = new Map(); return { rows, get length() { return rows.size; }, key: index => [...rows.keys()][index] ?? null, getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key) }; }
function saved(withBoth = true) { const value = storage(); reservePendingOperation(value, salesScope, salesMarker); if (withBoth) reservePendingOperation(value, settlementScope, settlementMarker); return value; }
function flatten(node) { if (node == null || typeof node === "boolean") return []; if (Array.isArray(node)) return node.flatMap(flatten); if (typeof node !== "object") return [node]; return [node, ...flatten(node.props?.children)]; }
function text(node) { return flatten(node).filter(item => typeof item === "string" || typeof item === "number").join(""); }
function buttons(tree, label) { return flatten(tree).filter(node => node?.type === "button" && (text(node) === label || node.props["aria-label"] === label)); }
function section(tree, name) { return flatten(tree).find(node => node?.type === "section" && node.props["aria-label"] === name); }

/** Real hooks, shared notice and root component; only React scheduling and portal are simulated. */
function harness({ stored = saved(), fetcher, sharedWindow, initialProps = actor } = {}) {
  const win = sharedWindow ?? new EventTarget();
  if (!sharedWindow) Object.defineProperty(win, "localStorage", { get: () => stored });
  const contexts = new Map(), effects = [], calls = [], writes = [], instances = [];
  let current, props = initialProps, tree, navigation = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => value === b[i]);
  const react = { ...React,
    useState(initial) { const owner = current, i = owner.cursor++; if (!(i in owner.slots)) owner.slots[i] = typeof initial === "function" ? initial() : initial; return [owner.slots[i], value => { writes.push({ live: owner.live, path: owner.path }); owner.slots[i] = typeof value === "function" ? value(owner.slots[i]) : value; }]; },
    useRef(initial) { const i = current.cursor++; return current.slots[i] ??= { current: initial }; },
    useEffect(effect, deps) { const owner = current, i = owner.cursor++, old = owner.slots[i]; if (!old || !same(old.deps, deps)) effects.push(() => { if (!owner.live) return; old?.cleanup?.(); owner.slots[i] = { deps, effect: true, cleanup: effect() }; }); },
  };
  const base = { react, "react/jsx-runtime": jsx };
  function module(code, dependencies) { const exports = {}; vm.runInNewContext(compile(code), { exports, Date, Object, Error, Set, Map, CustomEvent, queueMicrotask, AbortController, AbortSignal, window: win,
    fetch: async (url, init) => { const call = { url, init, body: JSON.parse(init.body) }; calls.push(call); return fetcher ? fetcher(call, calls) : response(receipt(call)); },
    require: name => { assert.ok(name in dependencies, `Unexpected dependency ${name}`); return dependencies[name]; },
  }); return exports; }
  const hook = module(files[1], { ...base, "../../lib/pending-operation": storageModule });
  const notice = module(files[2], { ...base, "./PendingOperationRecoveryNotice.module.css": { default: new Proxy({}, { get: (_, key) => key }) } });
  const Guard = props => jsx.jsx("guarded-modal", props);
  const entry = module(files[3], { ...base,
    "lucide-react": { ClipboardCheck: () => null, X: () => null },
    "./GuardedModalLayer": { default: Guard }, "./ModalLayer": { notifyWorkspaceNavigation() { navigation++; } },
    "./PendingOperationRecoveryNotice": notice, "./usePendingOperationRecovery": hook,
    "./GlobalPendingOperationRecovery.module.css": { default: new Proxy({}, { get: (_, key) => key }) },
  });
  function render(node, path, used) {
    if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") return node;
    if (Array.isArray(node)) return node.map((item, index) => render(item, `${path}/${item?.key ?? index}`, used));
    if (node.type === React.Fragment) return render(node.props.children, `${path}/fragment`, used);
    if (typeof node.type === "function") {
      const key = `${path}:${node.type.name}:${node.key ?? ""}`;
      used.add(key); const context = contexts.get(key) ?? { slots: [], path: key, live: true }; context.cursor = 0; contexts.set(key, context);
      const old = current; current = context; instances.push({ type: node.type.name, props: node.props, path: key }); const output = node.type(node.props); current = old;
      return render(output, key, used);
    }
    return { type: node.type, props: { ...node.props, children: render(node.props.children, `${path}/${String(node.type)}`, used) } };
  }
  function clear(context) { context.live = false; context.slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); }
  return {
    calls, stored, window: win, writes, instances,
    get tree() { return tree; }, get navigation() { return navigation; },
    draw(next = props) { props = next; const used = new Set(); instances.length = 0; tree = render(jsx.jsx(entry.default, props), "root", used); for (const [key, context] of contexts) if (!used.has(key)) { clear(context); contexts.delete(key); } return tree; },
    async flush() { effects.splice(0).forEach(effect => effect()); await tick(); },
    async settle() { this.draw(); await this.flush(); return this.draw(); },
    async open() { buttons(this.draw(), "待核对操作"); const trigger = flatten(tree).find(node => node?.type === "button" && node.props["aria-haspopup"] === "dialog"); trigger.props.onClick(); return this.settle(); },
    async click(label, moduleName) { const scope = moduleName ? section(this.draw(), moduleName) : tree; const button = buttons(scope, label)[0]; assert.ok(button, `Missing ${moduleName ?? ""} ${label}`); assert.equal(button.props.disabled === true, false, `Disabled ${label}`); const promise = button.props.onClick(); await promise; await tick(); return this.settle(); },
    unmount() { [...contexts.values()].forEach(clear); contexts.clear(); },
  };
}
async function mounted(options) { const h = harness(options); await h.settle(); await h.open(); return h; }

test("global entry remains available without any business read permissions and performs only own lookup", async t => {
  const h = await mounted(); t.after(() => h.unmount());
  assert.match(text(h.tree), /销售履约/); assert.match(text(h.tree), /收付款/); assert.equal(h.calls.length, 0);
  await h.click("查询原操作结果", "销售履约");
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].url, "/api/operation-recovery");
  assert.deepEqual(h.calls[0].body, { companyId: 7, module: "sales_fulfillment", requestId: salesMarker.requestId, action: "lookup" });
  assert.match(text(section(h.tree, "销售履约")), /无权查看关联业务详情/); assert.equal(buttons(h.tree, "查看关联记录").length, 0);
  assert.equal(h.stored.rows.has(pendingOperationPrefix(settlementScope) + settlementMarker.requestId), true);
});

test("warehouse location recovery remains separate from finance and navigates only an inventory-authorized target", async t => {
  const stored = storage(), locationScope = { ...salesScope, module: "warehouse_locations" };
  const marker = { ...salesMarker, requestId: "location-global-1234", action: "update", sourceId: 51 };
  reservePendingOperation(stored, locationScope, marker);
  const opened = [], props = { ...actor, permissions: ["inventory.read"], onOpenTarget: target => { opened.push(target); return true; } };
  const h = await mounted({ stored, initialProps: props, fetcher: call => response({ companyId: 7, module: "warehouse_locations", requestId: call.body.requestId, state: "committed", operationAction: "update", canReadTarget: true, target: { kind: "warehouse_location", id: 51, revision: 2 } }) });
  t.after(() => h.unmount());
  assert.match(text(section(h.tree, "仓储位置")), /修改仓储位置/);
  await h.click("查询原操作结果", "仓储位置");
  assert.deepEqual(h.calls[0].body, { companyId: 7, module: "warehouse_locations", requestId: marker.requestId, action: "lookup" });
  await h.click("查看关联记录", "仓储位置");
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [{ kind: "warehouse_location", id: 51, revision: 2 }]);
  assert.equal(stored.length, 0); assert.equal(h.navigation, 1);
});

test("warehouse recovery stop requires confirmation and does not need finance or current inventory read permission", async t => {
  const stored = storage(), scope = { ...salesScope, module: "warehouse_locations" };
  reservePendingOperation(stored, scope, { ...salesMarker, requestId: "location-stop-1234", action: "create", sourceId: undefined });
  const h = await mounted({ stored, fetcher: call => response({ companyId: 7, module: "warehouse_locations", requestId: call.body.requestId, state: "stopped", canReadTarget: false }) });
  t.after(() => h.unmount());
  await h.click("安全终止尚未执行的请求", "仓储位置"); assert.equal(h.calls.length, 0);
  await h.click("确认安全终止", "仓储位置");
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].body.action, "stop"); assert.equal(stored.length, 0);
  assert.equal(buttons(h.tree, "查看关联记录").length, 0);
});

test("both modules require explicit inline stop confirmation, never reconstruct a business payload", async t => {
  const h = await mounted({ fetcher: call => response({ companyId: 7, module: call.body.module, requestId: call.body.requestId, state: "stopped", canReadTarget: false }) }); t.after(() => h.unmount());
  for (const name of ["销售履约", "收付款"]) {
    const before = h.calls.length; await h.click("安全终止尚未执行的请求", name); assert.equal(h.calls.length, before);
    await h.click("继续等待并核对", name); assert.equal(h.calls.length, before);
    await h.click("安全终止尚未执行的请求", name); await h.click("确认安全终止", name);
    assert.equal(h.calls.at(-1).body.action, "stop"); assert.deepEqual(Object.keys(h.calls.at(-1).body).sort(), ["action", "companyId", "module", "requestId"]);
  }
  assert.equal(h.stored.length, 0); assert.match(text(h.tree), /原请求已安全终止/);
});

test("receipt grants and current permissions must both authorize exact target navigation", async t => {
  const opened = [], h = await mounted({ initialProps: { ...actor, permissions: fullPermissions, onOpenTarget: target => { opened.push(target); return true; } }, fetcher: call => response(receipt(call, { canReadTarget: true, target: { kind: "order", id: 11, revision: 3 } })) }); t.after(() => h.unmount());
  await h.click("查询原操作结果", "销售履约"); await h.click("查看关联记录", "销售履约");
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [{ kind: "order", id: 11, revision: 3 }]); assert.equal(h.navigation, 1); assert.equal(section(h.tree, "本人待核对操作"), undefined);
});

test("cancelled workspace navigation keeps the global result dialog open", async t => {
  const h = await mounted({ initialProps: { ...actor, permissions: fullPermissions, onOpenTarget: () => false }, fetcher: call => response(receipt(call, { canReadTarget: true, target: { kind: "order", id: 11 } })) }); t.after(() => h.unmount());
  await h.click("查询原操作结果", "销售履约"); await h.click("查看关联记录", "销售履约"); assert.ok(section(h.tree, "本人待核对操作")); assert.equal(h.navigation, 0);
});

test("permission revocation preserves identity and outcome but hides target and rejects retained stale handler", async t => {
  let opened = 0; const original = { ...actor, permissions: fullPermissions, onOpenTarget: () => { opened++; } };
  const h = await mounted({ initialProps: original, fetcher: call => response(receipt(call, { canReadTarget: true, target: { kind: "order", id: 11 } })) }); t.after(() => h.unmount());
  await h.click("查询原操作结果", "销售履约"); const oldButton = buttons(h.tree, "查看关联记录")[0];
  h.draw({ ...original, permissions: [] }); await h.flush(); h.draw();
  assert.ok(section(h.tree, "本人待核对操作")); assert.equal(buttons(h.tree, "查看关联记录").length, 0); assert.match(text(h.tree), /无权查看/);
  oldButton.props.onClick(); assert.equal(opened, 0); assert.equal(h.stored.length, 1);
  await h.click("安全终止尚未执行的请求", "收付款"); assert.ok(buttons(h.tree, "确认安全终止").length);
});

test("account receipt is never routed using its ID as a settlement bill", async t => {
  const stored = storage(), marker = { ...settlementMarker, action: "create_account" }; delete marker.sourceId; reservePendingOperation(stored, settlementScope, marker); const opened = [];
  const h = await mounted({ stored, initialProps: { ...actor, permissions: fullPermissions, onOpenTarget: target => { opened.push(target); return true; } }, fetcher: call => response(receipt(call, { operationAction: "create_account", canReadTarget: true, target: { kind: "cash_account", id: 30 } })) }); t.after(() => h.unmount());
  await h.click("查询原操作结果", "收付款"); assert.match(text(h.tree), /资金账户已创建成功/); assert.match(text(h.tree), /财务 → 资金账户/); assert.equal(buttons(h.tree, "查看关联记录").length, 0); assert.equal(opened.length, 0);
  await h.click("查看资金账户", "收付款"); assert.equal(opened.length, 1); assert.equal(opened[0].kind, "cash_account"); assert.equal(opened[0].id, 30);
  assert.equal(h.navigation, 1); assert.equal(section(h.tree, "本人待核对操作"), undefined);
});

test("account recovery navigation preserves the dialog when rejected and rechecks current permission", async t => {
  const stored = storage(), marker = { ...settlementMarker, action: "create_account" }; delete marker.sourceId; reservePendingOperation(stored, settlementScope, marker); let attempts = 0;
  const props = { ...actor, permissions: fullPermissions, onOpenTarget: () => { attempts++; return false; } };
  const h = await mounted({ stored, initialProps: props, fetcher: call => response(receipt(call, { operationAction: "create_account", canReadTarget: true, target: { kind: "cash_account", id: 30 } })) }); t.after(() => h.unmount());
  await h.click("查询原操作结果", "收付款"); const retained = buttons(h.tree, "查看资金账户")[0];
  await h.click("查看资金账户", "收付款"); assert.equal(attempts, 1); assert.equal(h.navigation, 0); assert.ok(section(h.tree, "本人待核对操作"));
  h.draw({ ...props, permissions: [] }); await h.flush(); h.draw(); assert.equal(buttons(h.tree, "查看资金账户").length, 0);
  retained.props.onClick(); assert.equal(attempts, 1);
});

test("synchronous duplicate lookup is one request and busy modal refuses close", async t => {
  let resolve; const h = await mounted({ fetcher: () => new Promise(done => { resolve = done; }) }); t.after(() => h.unmount());
  const button = buttons(section(h.tree, "销售履约"), "查询原操作结果")[0]; button.props.onClick(); button.props.onClick(); await h.settle();
  assert.equal(h.calls.length, 1); const layer = flatten(h.tree).find(node => node?.type === "guarded-modal"); assert.equal(layer.props.busy, true); layer.props.onClose(); await h.settle(); assert.ok(section(h.tree, "本人待核对操作"));
  assert.ok(buttons(h.tree, "关闭待核对操作").every(node => node.props.disabled));
  resolve(response(receipt(h.calls[0]))); await tick(); await h.settle(); assert.equal(flatten(h.tree).find(node => node?.type === "guarded-modal").props.busy, false);
});

for (const change of ["company", "actor", "unmount"]) test(`late response after ${change} cannot clear old marker or populate a new scope`, async t => {
  let resolve; const h = await mounted({ fetcher: () => new Promise(done => { resolve = done; }) }); t.after(() => h.unmount());
  buttons(section(h.tree, "销售履约"), "查询原操作结果")[0].props.onClick(); await h.settle();
  if (change === "unmount") h.unmount(); else { h.draw({ ...actor, ...(change === "actor" ? { currentUserId: 8 } : { companyId: 9 }) }); await h.flush(); h.draw(); }
  const writes = h.writes.length; assert.equal(h.calls[0].init.signal.aborted, true); resolve(response(receipt(h.calls[0]))); await tick(); await tick();
  assert.equal(h.stored.length, 2); assert.equal(h.writes.slice(writes).some(write => !write.live), false);
  if (change !== "unmount") { await h.open(); assert.match(text(h.tree), /没有待核对/); assert.doesNotMatch(text(h.tree), /sales-global-1234/); }
});

test("storage access failure is visible globally and does not claim no pending operations", async t => {
  const stored = storage(); Object.defineProperty(stored, "length", { get() { throw new Error("Storage blocked"); } });
  const h = await mounted({ stored }); t.after(() => h.unmount());
  assert.ok(flatten(h.tree).some(node => node?.props?.role === "alert")); assert.doesNotMatch(text(h.tree), /没有待核对/); assert.equal(h.calls.length, 0);
  assert.ok(buttons(h.tree, "重新读取凭据").length); await h.click("重新读取凭据", "销售履约"); assert.equal(h.calls.length, 0);
});

test("failed marker cleanup stays visible and same key lookup resolves without duplicate business submission", async t => {
  const stored = saved(false), remove = stored.removeItem; stored.removeItem = () => { throw new Error("locked"); };
  const h = await mounted({ stored }); t.after(() => h.unmount()); await h.click("查询原操作结果", "销售履约");
  assert.match(text(h.tree), /凭据未能清理/); assert.equal(stored.length, 1); stored.removeItem = remove;
  await h.click("重试核对并清理凭据", "销售履约"); assert.equal(stored.length, 0); assert.equal(h.calls.length, 2); assert.deepEqual(h.calls[0].body, h.calls[1].body);
});

test("duplicate global notices share verified results and removal without triggering a second lookup", async t => {
  const stored = saved(false), win = new EventTarget(); Object.defineProperty(win, "localStorage", { get: () => stored });
  const first = await mounted({ stored, sharedWindow: win }), second = await mounted({ stored, sharedWindow: win }); t.after(() => { first.unmount(); second.unmount(); });
  await first.click("查询原操作结果", "销售履约"); await second.settle();
  assert.equal(first.calls.length, 1); assert.equal(second.calls.length, 0); assert.equal(buttons(section(second.tree, "销售履约"), "查询原操作结果").length, 0); assert.match(text(section(second.tree, "销售履约")), /原操作已执行成功/);
});

test("server denied target stays hidden even when local permission list permits business reads", async t => {
  const h = await mounted({ initialProps: { ...actor, permissions: fullPermissions, onOpenTarget() { assert.fail("must not navigate"); } } }); t.after(() => h.unmount());
  await h.click("查询原操作结果", "销售履约"); assert.equal(buttons(h.tree, "查看关联记录").length, 0);
});

test("the actual secure topbar mounts recovery outside business module read gates and wires exact target types", async () => {
  const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  const ast = ts.createSourceFile("page.tsx", page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), matches = [];
  function walk(node) { if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "GlobalPendingOperationRecovery") matches.push(node); ts.forEachChild(node, walk); } walk(ast);
  assert.equal(matches.length, 1); const node = matches[0];
  assert.equal(ts.isVariableDeclaration(node.parent), true); assert.equal(node.parent.name.getText(ast), "recoveryEntry");
  const placements = [];
  function placement(current) { if (ts.isJsxExpression(current) && current.expression?.getText(ast) === "recoveryEntry") placements.push(current); ts.forEachChild(current, placement); } placement(ast);
  assert.equal(placements.length, 1); assert.match(placements[0].parent.openingElement.getText(ast), /topbar-right/);
  assert.match(page, /\{standalone && recoveryEntry\}/, "independent windows retain the same global recovery capability");
  const value = node.getText(ast); assert.match(value, /currentUserId=\{user.id\}/); assert.match(value, /companyId=\{company.id\}/); assert.match(value, /recoveredWorkspaceTarget\(target\)/); assert.match(value, /destination \? openBusinessTarget\(destination\) : false/);
  assert.match(files[3], /key=\{`\$\{props.currentUserId\}:\$\{props.companyId\}`\}/);
});

function declarations(sheet, selector) {
  const values = {};
  sheet.walkRules(rule => {
    if (rule.parent.type !== "root" || !rule.selectors.includes(selector)) return;
    rule.walkDecls(declaration => { values[declaration.prop] = declaration.value; });
  });
  return values;
}

test("the opened global dialog traverses the real guarded layer into a body portal using the existing viewport modal class", async t => {
  const h = await mounted(); t.after(() => h.unmount());
  const rendered = flatten(h.tree).find(node => node?.type === "guarded-modal");
  assert.ok(rendered, "exercise the opened entry, not an independently constructed modal fixture");
  const source = await Promise.all(["useDialogDismissGuard.ts", "ModalLayer.tsx", "GuardedModalLayer.tsx"].map(file => readFile(new URL(`../app/components/${file}`, import.meta.url), "utf8")));
  const document = { body: { nodeName: "BODY" } };
  const react = { useRef: current => ({ current }), useLayoutEffect() {} };
  function load(code, dependencies) {
    const exports = {};
    vm.runInNewContext(compile(code), { exports, document, window: {}, require: name => {
      assert.ok(name in dependencies, `Unexpected real modal dependency ${name}`); return dependencies[name];
    } });
    return exports;
  }
  const hook = load(source[0], { react });
  const modal = load(source[1], { react, "react/jsx-runtime": jsx, "react-dom": { createPortal: (children, container) => ({ children, container }) } });
  const guard = load(source[2], { "react/jsx-runtime": jsx, "./useDialogDismissGuard": hook, "./ModalLayer": modal });
  const guardedNode = guard.default(rendered.props), portal = guardedNode.type(guardedNode.props);
  assert.equal(portal.container, document.body, "must escape topbar/nav/MDI stacking contexts");
  assert.equal(portal.children.type, "div");
  assert.ok(portal.children.props.className.split(/\s+/).includes("modal-layer"), "modal-overlay has no project CSS and leaves the portal in normal document flow");
  assert.equal(portal.children.props["data-business-dialog"], "true");
  const children = flatten(portal.children);
  assert.equal(children.filter(node => node?.props?.className === "modal-backdrop").length, 1);
  assert.equal(children.filter(node => node?.props?.role === "dialog" && node.props["aria-modal"] === "true").length, 1);
});

test("the actual global modal styles cover and center above navigation without an invented z-index escalation", async t => {
  const h = await mounted(); t.after(() => h.unmount());
  const global = postcss.parse(await readFile(new URL("../app/globals.css", import.meta.url), "utf8"));
  const scoped = postcss.parse(await readFile(new URL("../app/components/GlobalPendingOperationRecovery.module.css", import.meta.url), "utf8"));
  const rendered = flatten(h.tree).find(node => node?.type === "guarded-modal");
  const globalClass = rendered.props.className.split(/\s+/).find(name => Object.keys(declarations(global, `.${name}`)).length);
  const base = declarations(global, `.${globalClass}`), local = declarations(scoped, ".layer:global(.modal-layer)");
  const effective = { ...base, ...local };
  assert.equal(effective.position, "fixed"); assert.equal(effective.inset, "0");
  assert.equal(effective.display, "grid"); assert.equal(effective["place-items"], "center");
  assert.ok(Number(effective["z-index"]) > Number(declarations(global, ".navigation-shell")["z-index"]));
  assert.equal(local["z-index"], undefined, "reuse the project dialog layer rather than increase the stacking ladder");
  assert.equal(effective.overflow, "auto");
  assert.equal(declarations(global, ".modal-backdrop").position, "absolute");
  assert.equal(declarations(global, ".modal-backdrop").inset, "0");
});

test("global recovery keeps header and close actions visible while long notices scroll inside a viewport-bounded card", async t => {
  const h = await mounted(); t.after(() => h.unmount());
  const scoped = postcss.parse(await readFile(new URL("../app/components/GlobalPendingOperationRecovery.module.css", import.meta.url), "utf8"));
  const dialog = section(h.tree, "本人待核对操作");
  assert.ok(dialog.props.className.split(/\s+/).includes("modal-card"));
  const card = declarations(scoped, ".dialog:global(.modal-card)");
  assert.equal(card.width, "min(760px, 100%)"); assert.equal(card["max-width"], "100%");
  assert.equal(card["max-height"], "calc(100dvh - 40px)"); assert.equal(card["box-sizing"], "border-box");
  assert.equal(card.display, "flex"); assert.equal(card["flex-direction"], "column"); assert.equal(card.overflow, "hidden");
  assert.equal(card.padding, "0", "do not stack the legacy card padding onto internal header/body padding");
  const body = flatten(dialog).find(node => node?.props?.className === "body");
  assert.ok(body); assert.ok(section(body, "销售履约")); assert.ok(section(body, "收付款"));
  const bodyStyle = declarations(scoped, ".body");
  assert.equal(bodyStyle.flex, "1 1 auto"); assert.equal(bodyStyle["min-height"], "0");
  assert.equal(bodyStyle["min-width"], "0"); assert.equal(bodyStyle.overflow, "auto");
  assert.equal(bodyStyle["overscroll-behavior"], "contain");
  assert.equal(declarations(scoped, ".heading:global(.panel-title)")["flex-shrink"], "0");
  assert.equal(declarations(scoped, ".footer")["flex-shrink"], "0");
  assert.equal(buttons(body, "关闭").length, 0, "the close action is outside the scrolling notice body");
  assert.equal(buttons(dialog, "关闭").length, 1);
});
