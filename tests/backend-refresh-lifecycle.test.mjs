import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import * as runtime from "react/jsx-runtime";
import { createScopedRefresh, readRefreshJson, refreshRows } from "../lib/scoped-refresh.ts";

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
const ok = data => ({ ok: true, status: 200, json: async () => data });
const failed = (message = "server failed", status = 503) => ({ ok: false, status, json: async () => ({ error: message }) });

function controller(enabled = true) {
  const calls = [], events = [];
  const instance = createScopedRefresh({ enabled, load(signal) { const job = deferred(); calls.push({ ...job, signal }); return job.promise; },
    onStart() { events.push(["start"]); }, onData(value) { events.push(["data", value]); }, onError(error) { events.push(["error", error.message]); } });
  instance.activate(); return { instance, calls, events };
}

test("controller: background requests join; strict requests wait for a post-call trailing read", async () => {
  const h = controller(); const old = h.instance.refresh(), joined = h.instance.refresh(); let settled = false;
  const strict = h.instance.refreshRequired().then(() => { settled = true; }); const strict2 = h.instance.refreshRequired();
  assert.equal(h.calls.length, 1); h.calls[0].resolve("before mutation"); await old; await joined;
  assert.equal(settled, false); assert.equal(h.calls.length, 2);
  h.calls[1].resolve("after mutation"); await strict; await strict2;
  assert.deepEqual(h.events.filter(event => event[0] === "data"), [["data", "before mutation"], ["data", "after mutation"]]);
});

test("controller: a second save after trailing read starts needs another read", async () => {
  const h = controller(); const initial = h.instance.refresh(); const firstSave = h.instance.refreshRequired();
  h.calls[0].resolve(0); await initial; assert.equal(h.calls.length, 2);
  let secondSettled = false; const secondSave = h.instance.refreshRequired().then(() => { secondSettled = true; });
  h.calls[1].resolve(1); await firstSave; assert.equal(secondSettled, false); assert.equal(h.calls.length, 3);
  h.calls[2].resolve(2); await secondSave;
});

test("controller: earlier failure does not fail or skip the queued post-save refresh", async () => {
  const h = controller(); const silent = h.instance.refresh(); const strict = h.instance.refreshRequired();
  h.calls[0].reject(new Error("before read failed")); await silent; assert.equal(h.calls.length, 2);
  h.calls[1].resolve("fresh"); await strict;
  assert.deepEqual(h.events.at(-1), ["data", "fresh"]);
});

test("controller: strict fails visibly while all legacy background callers resolve", async () => {
  const h = controller(); const strict = h.instance.refreshRequired(), silent = h.instance.refresh();
  const rejection = assert.rejects(strict, /network lost/); h.calls[0].reject(new Error("network lost")); await rejection; await silent;
  assert.equal(h.calls[0].signal.aborted, true); assert.deepEqual(h.events.at(-1), ["error", "network lost"]);
  const next = h.instance.refreshRequired(); h.calls[1].resolve("recovered"); await next;
});

test("controller: dispose rejects current and trailing waiters immediately, even when fetch ignores abort", async () => {
  const h = controller(); const current = assert.rejects(h.instance.refreshRequired(), error => error.code === "refresh_scope_ended");
  const queued = assert.rejects(h.instance.refreshRequired(), error => error.code === "refresh_scope_ended");
  h.instance.dispose(); await current; await queued; assert.equal(h.calls[0].signal.aborted, true);
  h.calls[0].resolve("must not publish"); await tick(); assert.equal(h.events.filter(row => row[0] === "data").length, 0);
  await assert.rejects(h.instance.refreshRequired(), error => error.code === "refresh_scope_ended"); await h.instance.refresh();
});

test("controller: StrictMode activation after cleanup ignores old response/finally without unlocking new run", async () => {
  const h = controller(); const old = h.instance.refresh(); h.instance.dispose(); h.instance.activate();
  const current = h.instance.refresh(); h.calls[0].resolve("stale"); await old; await tick();
  const joined = h.instance.refresh(), strict = h.instance.refreshRequired(); assert.equal(h.calls.length, 2);
  h.calls[1].resolve("new"); await current; await joined; assert.equal(h.calls.length, 3);
  h.calls[2].resolve("trailing"); await strict;
  assert.deepEqual(h.events.filter(row => row[0] === "data").map(row => row[1]), ["new", "trailing"]);
});

test("controller: disabled scope never reads and strict callers cannot get false success", async () => {
  const h = controller(false); await h.instance.refresh();
  await assert.rejects(h.instance.refreshRequired(), error => error.code === "refresh_disabled"); assert.equal(h.calls.length, 0);
});

test("JSON/list reader rejects successful malformed or missing payloads rather than returning empty success", async () => {
  for (const value of [null, [], "login page"]) await assert.rejects(readRefreshJson(ok(value), "failed"), /格式无效/);
  await assert.rejects(readRefreshJson({ ok: true, json() { throw new Error("bad JSON"); } }, "failed"), /格式无效/);
  await assert.rejects(readRefreshJson(failed("permission revoked", 403), "failed"), /permission revoked/);
  for (const value of [undefined, {}, [null], [1], [[]]]) assert.throws(() => refreshRows(value), /列表不完整/);
  assert.deepEqual(refreshRows([]), []);
});

// Execute the real BackendProvider and real normalizers, not a duplicate model.
const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
const parsed = ts.createSourceFile("page.tsx", page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const names = new Set(["BackendProvider", "apiFetch", "money", "orderPresentation", "normalizeOrderRow", "formatRelative", "emptyOverview", "emptyBackendData", "BackendContext", "AUTH_EXPIRED_EVENT"]);
const selected = parsed.statements.filter(node => ts.isFunctionDeclaration(node) ? names.has(node.name?.text) : ts.isVariableStatement(node) && node.declarationList.declarations.some(item => names.has(item.name.getText(parsed))));
assert.equal(selected.length, names.size);
const compiled = ts.transpileModule(selected.map(node => node.getText(parsed)).join("\n") + "\nexport { BackendProvider, BackendContext, emptyOverview };", { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;

function provider(initial = {}) {
  const slots = [], effects = [], calls = [], events = [], timers = new Map(), listeners = new Map();
  const access = { user: { id: 7 } }; const props = { companyId: 5, permissions: ["orders.read"], children: { preserved: true }, ...initial };
  let cursor = 0, unmounted = false, lateSets = 0, timerId = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => value === b[index]);
  const hooks = {
    createContext: React.createContext, useContext: () => access,
    useState(initialValue) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initialValue === "function" ? initialValue() : initialValue; return [slots[index], value => { if (unmounted) lateSets++; slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useMemo(factory, deps) { const index = cursor++; if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { deps, value: factory() }; return slots[index].value; },
    useEffect(effect, deps) { const index = cursor++; const previous = slots[index]; if (!previous || !same(previous.deps, deps)) effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, effect, cleanup: effect() }; }); },
  };
  const win = { dispatchEvent(event) { events.push(event.type); }, setInterval(fn) { timers.set(++timerId, fn); return timerId; }, clearInterval(id) { timers.delete(id); }, addEventListener(name, handler) { listeners.set(`window:${name}`, handler); }, removeEventListener(name) { listeners.delete(`window:${name}`); } };
  const doc = { visibilityState: "visible", addEventListener(name, handler) { listeners.set(`document:${name}`, handler); }, removeEventListener(name) { listeners.delete(`document:${name}`); } };
  const exported = {};
  vm.runInNewContext(compiled, { exports: exported, ...hooks, createScopedRefresh, readRefreshJson, refreshRows, AccessContext: Symbol("AccessContext"),
    fetch(url, init) { const job = deferred(); calls.push({ url, init, ...job }); return job.promise; }, window: win, document: doc, URL, Event, Date, Intl, Error, Set,
    require(name) { assert.equal(name, "react/jsx-runtime"); return runtime; },
  });
  return { calls, events, timers, listeners, doc, access, props, exported,
    draw(extra = {}) { Object.assign(props, extra); cursor = 0; const element = exported.BackendProvider(props); assert.equal(element.props.children, props.children); return element.props.value; },
    flush() { effects.splice(0).forEach(effect => effect()); },
    strictEffectCycle() { const mountedEffects = slots.filter(slot => slot?.effect); mountedEffects.forEach(slot => slot.cleanup?.()); mountedEffects.forEach(slot => { slot.cleanup = slot.effect(); }); },
    unmount() { unmounted = true; slots.filter(slot => slot?.effect).forEach(slot => slot.cleanup?.()); }, get lateSets() { return lateSets; },
  };
}
const orderPayload = (id = 1) => ({ orders: [{ id, no: `SO-${id}`, customerId: 2, customer: `客户-${id}`, date: "2026-11-06", amount: 10, tax: 1 }] });
const bootstrapPayload = h => ({ customers: [], orders: [], reviews: [], overview: { ...h.exported.emptyOverview }, reports: { monthly: [] } });
function mount(h) { const value = h.draw(); h.flush(); return value; }

test("actual Provider: initial data is empty, background requests share a read, required refresh waits for trailing GET", async () => {
  const h = provider(); const value = mount(h); assert.equal(value.customers.length, 0); assert.equal(value.orders.length, 0);
  const background = value.refresh(); const saved = value.refreshRequired(); let settled = false; void saved.then(() => { settled = true; });
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].init.credentials, "include");
  h.calls[0].resolve(ok(orderPayload(1))); await background; assert.equal(h.calls.length, 2); assert.equal(settled, false);
  h.calls[1].resolve(ok(orderPayload(2))); await saved; const updated = h.draw(); assert.equal(updated.orders[0].id, 2); assert.equal(updated.loading, false);
});

for (const kind of ["network", "http403", "invalid-json", "missing-orders"]) test(`actual Provider: ${kind} rejects strict refresh, shows error, preserves scoped data, and legacy refresh stays silent`, async () => {
  const h = provider(); mount(h); h.calls[0].resolve(ok(orderPayload(1))); await tick(); const value = h.draw();
  const strict = value.refreshRequired(), quiet = value.refresh(); const rejected = assert.rejects(strict);
  if (kind === "network") h.calls[1].reject(new Error("network failed"));
  else if (kind === "http403") h.calls[1].resolve(failed("权限已撤销", 403));
  else if (kind === "invalid-json") h.calls[1].resolve({ ok: true, status: 200, json: async () => { throw new Error("JSON invalid"); } });
  else h.calls[1].resolve(ok({}));
  await rejected; await quiet; const current = h.draw(); assert.ok(current.error); assert.equal(current.loading, false); assert.equal(current.orders[0].id, 1);
});

for (const change of ["company", "permissions", "actor", "disabled"]) test(`actual Provider: ${change} change masks old data before effects and rejects old in-flight/queued refreshes`, async () => {
  const h = provider(); mount(h); h.calls[0].resolve(ok(orderPayload(1))); await tick(); const old = h.draw(); assert.equal(old.orders.length, 1);
  const running = assert.rejects(old.refreshRequired(), error => error.code === "refresh_scope_ended");
  const queued = assert.rejects(old.refreshRequired(), error => error.code === "refresh_scope_ended");
  if (change === "actor") h.access.user.id = 8;
  const next = h.draw(change === "company" ? { companyId: 9 } : change === "permissions" ? { permissions: ["reviews.read"] } : change === "disabled" ? { enabled: false } : {});
  assert.equal(next.orders.length, 0); assert.equal(next.customers.length, 0); h.flush(); await running; await queued;
  assert.equal(h.calls[1].init.signal.aborted, true);
  if (change === "disabled") { await assert.rejects(next.refreshRequired(), error => error.code === "refresh_disabled"); assert.equal(h.calls.length, 2); }
  else { h.calls[2].resolve(ok(change === "permissions" ? { reviews: [] } : orderPayload(9))); await tick(); }
  h.calls[1].resolve(ok(orderPayload(99))); await tick(); assert.notEqual(h.draw().orders[0]?.id, 99); assert.equal(h.draw().error, "");
  await assert.rejects(old.refreshRequired(), error => error.code === "refresh_scope_ended");
});

test("actual Provider: returning to the same company cannot resurface its previous scoped snapshot", async () => {
  const h = provider(); mount(h); h.calls[0].resolve(ok(orderPayload(1))); await tick(); assert.equal(h.draw().orders.length, 1);
  h.draw({ companyId: 9 }); h.flush(); h.calls[1].resolve(ok(orderPayload(9))); await tick(); assert.equal(h.draw().orders[0].id, 9);
  assert.equal(h.draw({ companyId: 5 }).orders.length, 0); h.flush(); assert.equal(h.draw().orders.length, 0);
  h.calls[2].resolve(ok(orderPayload(5))); await tick(); assert.equal(h.draw().orders[0].id, 5);
});

test("actual Provider: reordered equivalent permissions do not discard the active refresh", async () => {
  const h = provider({ permissions: ["orders.read", "orders.write"] }); const original = mount(h);
  const same = h.draw({ permissions: ["orders.write", "orders.read", "orders.read"] }); h.flush(); assert.equal(original.refreshRequired, same.refreshRequired);
  assert.equal(h.calls.length, 1); h.calls[0].resolve(ok(orderPayload())); await tick();
});

test("actual Provider: unmount cancels pending work/listeners and late responses cannot set state", async () => {
  const h = provider(); const value = mount(h); const queued = assert.rejects(value.refreshRequired(), error => error.code === "refresh_scope_ended");
  h.unmount(); await queued; assert.equal(h.calls[0].init.signal.aborted, true); assert.equal(h.timers.size, 0); assert.equal(h.listeners.size, 0);
  h.calls[0].resolve(ok(orderPayload())); await tick(); assert.equal(h.lateSets, 0);
});

test("actual Provider: aborted old account 401 cannot broadcast logout against the new account", async () => {
  const h = provider(); mount(h); h.access.user.id = 8; h.draw(); h.flush();
  assert.equal(h.calls[0].init.signal.aborted, true); h.calls[0].resolve(failed("old session expired", 401)); await tick(); assert.deepEqual(h.events, []);
  h.calls[1].resolve(ok(orderPayload(8))); await tick(); assert.equal(h.draw().orders[0].id, 8);
  const rejected = assert.rejects(h.draw().refreshRequired(), /current session expired/);
  h.calls[2].resolve(failed("current session expired", 401)); await rejected; assert.deepEqual(h.events, ["zhixu-auth-expired"]);
  h.unmount();
});

test("actual Provider: StrictMode effect replay does not leave its controller permanently disabled", async () => {
  const h = provider(); mount(h); h.strictEffectCycle(); assert.equal(h.calls.length, 2); assert.equal(h.calls[0].init.signal.aborted, true);
  h.calls[1].resolve(ok(orderPayload(2))); await tick(); h.calls[0].resolve(ok(orderPayload(1))); await tick(); assert.equal(h.draw().orders[0].id, 2);
  const strict = h.draw().refreshRequired(); h.calls[2].resolve(ok(orderPayload(3))); await strict; assert.equal(h.draw().orders[0].id, 3);
});

test("actual Provider: fallback orders/reviews must both finish; partial response is never published", async () => {
  const h = provider({ permissions: ["orders.read", "reviews.read"] }); const value = mount(h); assert.equal(h.calls.length, 2);
  h.calls[0].resolve(ok(orderPayload())); await tick(); assert.equal(h.draw().orders.length, 0);
  h.calls[1].resolve(ok({ reviews: [] })); await tick(); assert.equal(h.draw().orders.length, 1);
  const strict = value.refreshRequired(); const failure = assert.rejects(strict, /审核不可读/); h.calls[3].resolve(failed("审核不可读", 403)); await failure;
  assert.equal(h.calls[2].init.signal.aborted, true); h.calls[2].resolve(ok(orderPayload(99))); await tick(); assert.equal(h.draw().orders[0].id, 1);
});

test("actual Provider: bootstrap validates entire summary and monthly payload, then recovers normally", async () => {
  const h = provider({ permissions: ["reports.read"] }); mount(h); assert.match(h.calls[0].url, /\/api\/bootstrap/);
  h.calls[0].resolve(ok(bootstrapPayload(h))); await tick(); const value = h.draw(); assert.equal(value.loading, false);
  for (const bad of [{ ...bootstrapPayload(h), overview: {} }, { ...bootstrapPayload(h), reports: { monthly: [{ month: "2026-11", sales: "wrong", orderCount: 1 }] } }]) {
    const promise = value.refreshRequired(); const rejection = assert.rejects(promise, /汇总不完整/); h.calls.at(-1).resolve(ok(bad)); await rejection;
  }
  const strict = value.refreshRequired(); h.calls.at(-1).resolve(ok(bootstrapPayload(h))); await strict; assert.equal(h.draw().error, "");
});

test("actual Provider: no permitted endpoint and missing provider context reject strict refresh", async () => {
  const h = provider({ permissions: [] }); const value = mount(h); assert.equal(value.loading, false); assert.equal(h.calls.length, 0);
  await value.refresh(); await assert.rejects(value.refreshRequired(), error => error.code === "refresh_disabled");
  await assert.rejects(h.exported.BackendContext._currentValue.refreshRequired(), /尚未启用/);
});

test("actual Provider: visibility/focus refreshes still work and hidden timer does not fetch", async () => {
  const h = provider(); mount(h); h.calls[0].resolve(ok(orderPayload())); await tick();
  h.doc.visibilityState = "hidden"; h.timers.values().next().value(); assert.equal(h.calls.length, 1);
  h.doc.visibilityState = "visible"; h.listeners.get("window:focus")(); h.listeners.get("document:visibilitychange")(); assert.equal(h.calls.length, 2);
  h.calls[1].resolve(ok(orderPayload(2))); await tick(); assert.equal(h.draw().orders[0].id, 2);
});
