import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";

const compile = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const source = await readFile(new URL("../app/components/usePendingOperationRecovery.ts", import.meta.url), "utf8");
const noticeSource = await readFile(new URL("../app/components/PendingOperationRecoveryNotice.tsx", import.meta.url), "utf8");
const storageModule = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/pending-operation.ts", import.meta.url), "utf8")), { exports: storageModule, Date, Error, Object });
const { pendingOperationPrefix, reservePendingOperation, readPendingOperations } = storageModule;
const scope = { userId: 5, companyId: 7, module: "settlements" };
const marker = { version: 1, requestId: "test-request-1234", action: "pay", sourceId: 11, startedAt: "2026-01-01T00:00:00.000Z" };
const input = { requestId: marker.requestId, action: marker.action, sourceId: marker.sourceId };
const scopeKey = pendingOperationPrefix(scope);
const ok = body => ({ ok: true, status: 200, json: async () => body });
const receipt = (state = "committed", patch = {}) => ({ companyId: scope.companyId, module: scope.module, requestId: marker.requestId, state, canReadTarget: state === "committed", ...(state === "committed" ? { operationAction: marker.action, target: { kind: "settlement_bill", id: 11, revision: 3 } } : {}), ...patch });
function memoryStorage() { const rows = new Map(); return { rows, get length() { return rows.size; }, key: index => [...rows.keys()][index] ?? null, getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key) }; }
const tick = () => new Promise(resolve => setImmediate(resolve));
function surface(storage = memoryStorage()) { const target = new EventTarget(); Object.defineProperty(target, "localStorage", { get: () => storage }); return target; }
function harness({ storage = memoryStorage(), window = surface(storage), fetcher, onRecovered } = {}) {
  let cursor = 0, live = true, propsScope = scope; const slots = [], effects = [], writes = [], calls = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]);
  const react = { ...React,
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial; return [slots[i], value => { writes.push({ i, live }); slots[i] = typeof value === "function" ? value(slots[i]) : value; }]; },
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useEffect(effect, deps) { const i = cursor++, old = slots[i]; if (!old || !same(old.deps, deps)) effects.push(() => { old?.cleanup?.(); slots[i] = { deps, effect: true, cleanup: effect() }; }); },
  };
  const exports = {}, dependencies = { react, "../../lib/pending-operation": storageModule };
  vm.runInNewContext(compile(source), { exports, Date, Object, Error, CustomEvent, queueMicrotask, AbortController, AbortSignal, window,
    fetch: async (url, init) => { const call = { url, init, body: JSON.parse(init.body) }; calls.push(call); return fetcher ? fetcher(call, calls) : ok(receipt()); },
    require: name => { assert.ok(name in dependencies, name); return dependencies[name]; },
  });
  return { storage, window, calls, writes, exports,
    draw(nextScope = propsScope, options = { onRecovered }) { propsScope = nextScope; cursor = 0; return exports.usePendingOperationRecovery(nextScope, options); },
    async flush() { effects.splice(0).forEach(effect => effect()); await tick(); },
    unmount() { live = false; slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); },
  };
}
async function mount(h, nextScope = scope) { h.draw(nextScope); await h.flush(); return h.draw(nextScope); }

test("warehouse recovery validates source identity and never accepts a finance or another location target", () => {
  const h = harness(), locationScope = { ...scope, module: "warehouse_locations" };
  const original = { ...marker, action: "update", sourceId: 44 };
  const result = { companyId: 7, module: "warehouse_locations", requestId: original.requestId, state: "committed", operationAction: "update", canReadTarget: true, target: { kind: "warehouse_location", id: 44, revision: 2 } };
  assert.equal(h.exports.checkedRecoveryResult(result, locationScope, original).target.id, 44);
  for (const target of [{ kind: "warehouse_location", id: 45 }, { kind: "order", id: 44 }, { kind: "settlement_bill", id: 44 }]) assert.throws(() => h.exports.checkedRecoveryResult({ ...result, target }, locationScope, original));
  const create = { ...original, action: "create" }; delete create.sourceId;
  assert.equal(h.exports.checkedRecoveryResult({ ...result, operationAction: "create" }, locationScope, create).target.kind, "warehouse_location");
  h.unmount();
});
function persisted() { const storage = memoryStorage(); reservePendingOperation(storage, scope, marker); return storage; }
function storageEvent(window, key) { const event = new Event("storage"); Object.defineProperty(event, "key", { value: key }); window.dispatchEvent(event); }

test("new submission is blocked until scope credentials load; begin synchronously persists identifiers only", async () => {
  const h = harness(); let state = h.draw(); assert.equal(state.ready, false); assert.equal(state.begin(input), false); assert.equal(state.blocksNewOperation(), true); assert.equal(h.storage.length, 0);
  await h.flush(); state = h.draw(); assert.equal(state.begin(input), true); assert.equal(h.storage.length, 1); assert.equal(h.calls.length, 0); assert.deepEqual(Object.keys(JSON.parse([...h.storage.rows.values()][0])).sort(), ["action", "requestId", "sourceId", "startedAt", "version"]);
  state = h.draw(); assert.equal(state.blocksNewOperation(), true); assert.equal(state.blocksNewOperation(marker.requestId), false); assert.equal(state.begin(input), true); assert.equal(state.begin({ ...input, requestId: "another-key-1234" }), false);
});

test("restored markers are unknown and cannot be resubmitted or cleared by a later first rejection", async () => {
  const h = harness({ storage: persisted() }); const state = await mount(h); assert.equal(state.pending.length, 1); assert.equal(state.begin(input), false); assert.equal(state.finish(marker.requestId, "first_definitive_rejection"), false); assert.equal(h.storage.length, 1); assert.equal(h.calls.length, 0);
});

test("fresh first rejection can clear but sticky unknown cannot", async () => {
  const h = harness(); let state = await mount(h); assert.equal(state.begin(input), true); state = h.draw(); assert.equal(state.finish(marker.requestId, "first_definitive_rejection"), true); assert.equal(h.storage.length, 0);
  assert.equal(h.draw().begin(input), true); state = h.draw(); state.markUncertain(marker.requestId); assert.equal(state.finish(marker.requestId, "first_definitive_rejection"), false); assert.equal(h.storage.length, 1); assert.equal(state.finish(marker.requestId, "verified_success"), true); assert.equal(h.storage.length, 0);
});

for (const failure of ["quota", "silent-write", "read-back", "corrupt"]) test(`storage ${failure} never allows a business POST`, async () => {
  const storage = memoryStorage(); if (failure === "corrupt") storage.rows.set(scopeKey + marker.requestId, "{");
  const h = harness({ storage }); let state = await mount(h);
  if (failure === "quota") storage.setItem = () => { throw new Error("Quota"); };
  if (failure === "silent-write") storage.setItem = () => {};
  if (failure === "read-back") storage.getItem = () => { throw new Error("SecurityError"); };
  assert.equal(state.begin(input), false); state = h.draw(); assert.equal(state.blocksNewOperation(), true); assert.ok(state.error); assert.equal(h.calls.length, 0);
});

test("invalid user/company scope and sensitive marker input fail closed", async () => {
  const h = harness(); let state = await mount(h, null); assert.equal(state.ready, false); assert.equal(state.begin(input), false); assert.ok(state.error);
  state = await mount(h, { ...scope, userId: 0 }); assert.equal(state.begin(input), false);
  state = await mount(h); assert.equal(state.begin({ ...input, amount: "100" }), false); assert.equal(h.storage.length, 0);
});

test("unresolved lookup retains marker and later committed lookup clears exact key without resubmitting", async () => {
  let callbacks = 0; const h = harness({ storage: persisted(), onRecovered: () => { callbacks++; }, fetcher: (_call, calls) => ok(receipt(calls.length === 1 ? "unresolved" : "committed")) });
  let state = await mount(h); await state.lookup(marker.requestId); state = h.draw(); assert.equal(h.storage.length, 1); assert.equal(state.outcomes[marker.requestId].result.state, "unresolved"); assert.equal(callbacks, 0); await state.lookup(marker.requestId); assert.equal(h.storage.length, 0); assert.equal(callbacks, 1);
  assert.equal(h.calls.length, 2); for (const call of h.calls) assert.deepEqual(call.body, { companyId: 7, module: "settlements", requestId: marker.requestId, action: "lookup" });
});

for (const kind of ["http-401", "http-403", "http-409", "http-500", "network", "json", "empty", "scope", "module", "key", "action", "target", "permission", "state"]) test(`recovery ${kind} preserves marker and never calls refreshed-success callback`, async () => {
  let callbacks = 0; const h = harness({ storage: persisted(), onRecovered: () => { callbacks++; }, fetcher: () => {
    if (kind.startsWith("http")) return { ok: false, status: Number(kind.slice(5)), json: async () => ({ error: "不可确认" }) };
    if (kind === "network") throw new Error("offline"); if (kind === "json") return { ok: true, status: 200, json: async () => { throw new Error("invalid"); } }; if (kind === "empty") return ok({});
    return ok(receipt("committed", { scope: { companyId: 8 }, module: { module: "sales_fulfillment" }, key: { requestId: "different-key-1234" }, action: { operationAction: "refund" }, target: { target: { kind: "settlement_bill", id: 99 } }, permission: { canReadTarget: false }, state: { state: "failed" } }[kind]));
  } });
  const state = await mount(h); await state.lookup(marker.requestId); assert.equal(h.storage.length, 1); assert.equal(callbacks, 0); assert.ok(h.draw().outcomes[marker.requestId].error);
});

test("low permission may confirm own execution without exposing or requiring target details", async () => {
  let recovered; const value = receipt("committed", { canReadTarget: false }); delete value.target;
  const h = harness({ storage: persisted(), onRecovered: result => { recovered = result; }, fetcher: () => ok(value) }); const state = await mount(h); await state.lookup(marker.requestId); assert.equal(h.storage.length, 0); assert.equal(recovered.canReadTarget, false); assert.equal(recovered.target, undefined);
});

test("global and business recovery hooks notify the verified terminal result once without another POST", async () => {
  const storage = persisted(), window = surface(storage); let globalRefresh = 0, pageRefresh = 0;
  const global = harness({ storage, window, onRecovered() { globalRefresh++; } }), page = harness({ storage, window, onRecovered() { pageRefresh++; } });
  const g = await mount(global); await mount(page); await g.lookup(marker.requestId); await tick();
  assert.equal(storage.length, 0); assert.equal(globalRefresh, 1); assert.equal(pageRefresh, 1); assert.equal(page.calls.length, 0);
  assert.equal(page.draw().outcomes[marker.requestId].result.state, "committed"); assert.equal(page.draw().blocksNewOperation(), false);
  const terminal = { key: scopeKey, marker, result: receipt(), cleared: true }; window.dispatchEvent(new CustomEvent("zhixu:pending-operation-terminal", { detail: terminal })); await tick(); assert.equal(pageRefresh, 1);
});

test("terminal events reject unknown identities and mismatched results, storage disappearance alone is not proof", async () => {
  let refreshed = 0; const storage = persisted(), window = surface(storage), h = harness({ storage, window, onRecovered() { refreshed++; } }); await mount(h);
  storage.rows.clear(); storageEvent(window, scopeKey + marker.requestId);
  for (const detail of [
    { key: scopeKey, marker, result: receipt("unresolved"), cleared: true },
    { key: scopeKey, marker, result: receipt("committed", { companyId: 99 }), cleared: true },
    { key: scopeKey, marker: { ...marker, action: "refund" }, result: receipt(), cleared: true },
    { key: scopeKey + "other", marker, result: receipt(), cleared: true },
  ]) window.dispatchEvent(new CustomEvent("zhixu:pending-operation-terminal", { detail }));
  await tick(); assert.equal(refreshed, 0); assert.deepEqual(Object.keys(h.draw().outcomes), []);
});

test("global cleanup failure remains blocking in every hook, later cleanup clears all without duplicate callbacks", async () => {
  const storage = persisted(), window = surface(storage); let refreshed = 0; const original = storage.removeItem;
  const global = harness({ storage, window }), page = harness({ storage, window, onRecovered() { refreshed++; } }); await mount(global); await mount(page);
  storage.removeItem = () => { throw new Error("locked"); }; await global.draw().lookup(marker.requestId); await tick(); assert.equal(page.draw().blocksNewOperation(), true); assert.match(page.draw().error, /凭据未能清理/);
  storage.removeItem = original; await global.draw().lookup(marker.requestId); await tick(); assert.equal(page.draw().blocksNewOperation(), false); assert.equal(page.draw().pending.length, 0); assert.equal(refreshed, 1);
});

test("permission callback changes during a lookup use the latest callback without discarding its marker", async () => {
  let resolve, old = 0, latest = 0; const h = harness({ storage: persisted(), onRecovered() { old++; }, fetcher: () => new Promise(done => { resolve = done; }) }); const state = await mount(h); const waiting = state.lookup(marker.requestId);
  h.draw(scope, { onRecovered() { latest++; } }); await h.flush(); resolve(ok(receipt())); await waiting;
  assert.equal(old, 0); assert.equal(latest, 1); assert.equal(h.storage.length, 0);
});

for (const evidence of ["verified_success", "first_definitive_rejection"]) test(`ordinary local ${evidence} clears the global badge without inventing a server target`, async () => {
  const storage = memoryStorage(), window = surface(storage); let globalCalls = 0; const page = harness({ storage, window }), global = harness({ storage, window, onRecovered() { globalCalls++; } });
  let p = await mount(page); await mount(global); assert.equal(p.begin(input), true); assert.equal(global.draw().pending.length, 1);
  p = page.draw(); assert.equal(p.finish(marker.requestId, evidence), true); await tick(); assert.equal(global.draw().pending.length, 0); assert.equal(global.draw().blocksNewOperation(), false); assert.equal(globalCalls, 0); assert.equal(global.calls.length, 0);
});

test("cross-tab deletion retains known unknown identity for explicit server lookup", async () => {
  const h = harness({ storage: persisted() }); await mount(h); h.storage.rows.clear(); storageEvent(h.window, scopeKey + marker.requestId);
  assert.equal(h.draw().pending.length, 1); await h.draw().lookup(marker.requestId); assert.equal(h.calls.length, 1); assert.equal(h.draw().pending.length, 0);
});

test("captured begin cannot bypass known unknown markers after cross-tab deletion before a rerender", async () => {
  const h = harness(); const captured = await mount(h); assert.equal(captured.begin(input), true); captured.markUncertain(marker.requestId);
  h.storage.rows.clear(); storageEvent(h.window, scopeKey + marker.requestId);
  assert.equal(captured.begin({ ...input, requestId: "another-new-key-1234" }), false); assert.equal(h.storage.length, 0);
  assert.equal(captured.begin({ ...input, action: "refund" }), false); assert.equal(h.storage.length, 0);
  assert.equal(captured.begin(input), true); assert.equal(h.storage.length, 1);
});

test("a restored same key is never treated as fresh just because another tab removed its storage entry", async () => {
  const h = harness({ storage: persisted() }); const captured = await mount(h); h.storage.rows.clear(); storageEvent(h.window, scopeKey + marker.requestId);
  assert.equal(captured.begin(input), false); assert.equal(captured.begin({ ...input, requestId: "other-request-5678" }), false); assert.equal(h.storage.length, 0); assert.equal(h.calls.length, 0);
});

test("safe stop requires explicit confirmation and does not send business action, body or a fabricated reason", async () => {
  const h = harness({ storage: persisted(), fetcher: () => ok(receipt("stopped")) }); let state = await mount(h); await state.stop(marker.requestId, { confirmed: false }); assert.equal(h.calls.length, 0); await state.stop(marker.requestId, { confirmed: true }); state = h.draw(); assert.equal(h.storage.length, 0); assert.equal(state.outcomes[marker.requestId].result.state, "stopped"); assert.deepEqual(h.calls[0].body, { companyId: 7, module: "settlements", requestId: marker.requestId, action: "stop" });
});

test("stop racing a real commit displays committed and does not claim reversal", async () => {
  const h = harness({ storage: persisted() }); const state = await mount(h); await state.stop(marker.requestId, { confirmed: true }); assert.equal(h.draw().outcomes[marker.requestId].result.state, "committed"); assert.equal(h.storage.length, 0);
});

test("failed cleanup remains blocking, retries cleanup and refreshes confirmed outcome only once", async () => {
  const storage = persisted(), remove = storage.removeItem; let refreshed = 0; storage.removeItem = () => {};
  const h = harness({ storage, onRecovered: () => { refreshed++; } }); let state = await mount(h); await state.lookup(marker.requestId); state = h.draw(); assert.equal(storage.length, 1); assert.equal(state.pending.length, 1); assert.equal(state.blocksNewOperation(), true); assert.match(state.error, /凭据未能清理/); assert.equal(refreshed, 1); assert.equal(state.begin({ ...input, requestId: "new-request-9876" }), false);
  state.refresh(); state = h.draw(); assert.equal(state.blocksNewOperation(), true); storage.removeItem = remove; await state.lookup(marker.requestId); assert.equal(storage.length, 0); assert.equal(refreshed, 1); assert.equal(h.draw().blocksNewOperation(), false);
});

test("cleanup read-back failure best-effort restores marker and remains blocked", async () => {
  const storage = persisted(), remove = storage.removeItem, get = storage.getItem; let readsFail = false;
  storage.removeItem = key => { remove(key); readsFail = true; }; storage.getItem = key => { if (readsFail) throw new Error("read-back unavailable"); return get(key); };
  const h = harness({ storage }); const state = await mount(h); await state.lookup(marker.requestId); assert.equal(storage.length, 1); assert.equal(h.draw().pending.length, 1); assert.equal(h.draw().blocksNewOperation(), true); assert.equal(h.draw().outcomes[marker.requestId].result.state, "committed");
});

test("only exact confirmed marker clears when simultaneous tabs have independent keys", async () => {
  const storage = persisted(), other = { ...marker, requestId: "other-request-9876", sourceId: 22 }; storage.rows.set(scopeKey + other.requestId, JSON.stringify(other));
  const h = harness({ storage }); const state = await mount(h); await state.lookup(marker.requestId); assert.equal(storage.length, 1); assert.equal(readPendingOperations(storage, scope)[0].requestId, other.requestId);
});

test("same-page custom events and browser storage events synchronize without writing or loops", async () => {
  const storage = memoryStorage(), window = surface(storage), a = harness({ storage, window }), b = harness({ storage, window }); let count = 0; window.addEventListener("zhixu:pending-operation-changed", () => { count++; }); await mount(a); await mount(b);
  assert.equal(a.draw().begin(input), true); assert.equal(b.draw().pending.length, 1); assert.equal(count, 1); assert.equal(b.draw().begin(input), false);
  storage.removeItem(scopeKey + marker.requestId); storageEvent(window, scopeKey + marker.requestId); assert.equal(a.draw().pending.length, 0); assert.equal(b.draw().pending.length, 1); assert.equal(count, 1);
  storage.rows.set(pendingOperationPrefix({ ...scope, userId: 99 }) + marker.requestId, JSON.stringify(marker)); storageEvent(window, pendingOperationPrefix({ ...scope, userId: 99 }) + marker.requestId); assert.equal(a.draw().pending.length, 0);
});

for (const change of ["company", "user", "module", "unmount"]) test(`late recovery after ${change} scope change cannot clear previous scope or refresh UI`, async () => {
  let resolve, refreshed = 0; const h = harness({ storage: persisted(), onRecovered: () => { refreshed++; }, fetcher: () => new Promise(done => { resolve = done; }) }); const state = await mount(h), request = state.lookup(marker.requestId);
  if (change === "unmount") h.unmount(); else { const newScope = change === "company" ? { ...scope, companyId: 8 } : change === "user" ? { ...scope, userId: 9 } : { ...scope, module: "sales_fulfillment" }; h.draw(newScope); await h.flush(); }
  const writes = h.writes.length; resolve(ok(receipt())); await request; assert.equal(h.storage.length, 1); assert.equal(h.writes.length, writes); assert.equal(refreshed, 0); assert.equal(h.calls[0].init.signal.aborted, true);
});

test("synchronous lookup/stop duplicates share one in-flight recovery and await refresh", async () => {
  let resolve, finish; const h = harness({ storage: persisted(), onRecovered: () => new Promise(done => { finish = done; }), fetcher: () => new Promise(done => { resolve = done; }) }); let state = await mount(h); const request = state.lookup(marker.requestId); await state.stop(marker.requestId, { confirmed: true }); await state.lookup(marker.requestId); assert.equal(h.calls.length, 1); resolve(ok(receipt())); await tick(); state = h.draw(); assert.equal(state.busyRequestId, marker.requestId); assert.equal(state.blocksNewOperation(), true); assert.equal(h.storage.length, 0); finish(); await request; assert.equal(h.draw().busyRequestId, null);
});

test("confirmed recovery with failed view refresh is still terminal and never reposts", async () => {
  const h = harness({ storage: persisted(), onRecovered: async () => { throw new Error("view refresh failed"); } }); let state = await mount(h); await state.lookup(marker.requestId); state = h.draw(); assert.equal(h.storage.length, 0); assert.match(state.outcomes[marker.requestId].error, /关联视图刷新失败/); await state.lookup(marker.requestId); assert.equal(h.calls.length, 1);
});

const nodes = value => !value || typeof value !== "object" ? [] : Array.isArray(value) ? value.flatMap(nodes) : [value, ...nodes(value.props?.children)];
const words = value => typeof value === "string" || typeof value === "number" ? String(value) : Array.isArray(value) ? value.map(words).join("") : value?.props ? words(value.props.children) : "";
function noticeHarness() {
  let value = null; const exports = {}; vm.runInNewContext(compile(noticeSource), { exports, require: name => ({ react: { useState: () => [value, next => { value = next; }] }, "react/jsx-runtime": runtime, "./PendingOperationRecoveryNotice.module.css": { default: new Proxy({}, { get: (_o, key) => String(key) }) } }[name]) });
  return props => exports.default(props);
}
const findButton = (tree, text) => { const found = nodes(tree).find(node => node.type === "button" && words(node) === text); assert.ok(found, text); return found; };
test("notice never auto-stops and requires explicit explanation plus second confirmation", () => {
  const calls = [], draw = noticeHarness(), recovery = { ready: true, pending: [marker], error: "", busyRequestId: null, outcomes: {}, lookup: id => calls.push(["lookup", id]), stop: (id, confirmation) => calls.push(["stop", id, confirmation]), refresh() {} };
  let tree = draw({ recovery }); assert.equal(calls.length, 0); findButton(tree, "安全终止尚未执行的请求").props.onClick(); assert.equal(calls.length, 0); tree = draw({ recovery }); assert.match(words(tree), /不会删除、撤销或冲销已经登记的业务/); findButton(tree, "确认安全终止").props.onClick(); assert.deepEqual(JSON.parse(JSON.stringify(calls)), [["stop", marker.requestId, { confirmed: true }]]);
});

test("notice hides current in-memory retry, blocks before ready, and respects busy and target permission", () => {
  const draw = noticeHarness(), recovery = { ready: true, pending: [marker], error: "", busyRequestId: null, outcomes: {}, lookup() {}, stop() {}, refresh() {} };
  assert.equal(draw({ recovery, activeRequestId: marker.requestId }), null); assert.match(words(draw({ recovery: { ...recovery, ready: false } })), /请稍候再开始新操作/);
  assert.ok(nodes(draw({ recovery, busy: true })).filter(node => node.type === "button").every(node => node.props.disabled));
  const low = receipt("committed", { canReadTarget: false }); delete low.target;
  const tree = draw({ recovery: { ...recovery, pending: [], outcomes: { [marker.requestId]: { result: low } } }, onOpenTarget() { throw new Error("must not navigate"); } }); assert.match(words(tree), /当前账号无权查看/); assert.equal(nodes(tree).some(node => node.type === "button" && words(node) === "查看关联记录"), false);
});
