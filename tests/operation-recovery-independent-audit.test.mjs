import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";

const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const hookSource = await readFile(new URL("../app/components/usePendingOperationRecovery.ts", import.meta.url), "utf8");
const storageModule = {};
vm.runInNewContext(compile(await readFile(new URL("../lib/pending-operation.ts", import.meta.url), "utf8")), { exports: storageModule, Date, Error });
const scope = { userId: 9, companyId: 5, module: "sales_fulfillment" };
const marker = { version: 1, requestId: "audit-pending-request", action: "ship", sourceId: 10, startedAt: "2026-01-02T00:00:00.000Z" };
const nextMarker = { requestId: "audit-new-request", action: "ship", sourceId: 11 };
const tick = () => new Promise(resolve => setImmediate(resolve));
function surface() {
  const rows = new Map(), window = new EventTarget();
  window.localStorage = { rows, get length() { return rows.size; }, key: i => [...rows.keys()][i] ?? null, getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key) };
  return window;
}
function harness(window = surface()) {
  const slots = [], effects = []; let cursor = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => value === b[i]);
  const react = { ...React,
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial; return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }]; },
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useEffect(effect, deps) { const i = cursor++, prior = slots[i]; if (!prior || !same(prior.deps, deps)) effects.push(() => { prior?.cleanup?.(); slots[i] = { deps, cleanup: effect() }; }); },
  };
  const exports = {};
  vm.runInNewContext(compile(hookSource), { exports, Date, Error, CustomEvent, queueMicrotask, AbortSignal, AbortController, window, fetch: () => assert.fail("This audit must not POST"), require: name => name === "react" ? react : name === "../../lib/pending-operation" ? storageModule : assert.fail(name) });
  return { window, draw() { cursor = 0; return exports.usePendingOperationRecovery(scope); }, async flush() { effects.splice(0).forEach(effect => effect()); await tick(); } };
}

test("known unresolved identity must block a stale begin after another tab removes its storage marker", async () => {
  const h = harness(); h.draw(); await h.flush(); const stale = h.draw();
  storageModule.reservePendingOperation(h.window.localStorage, scope, marker);
  const key = storageModule.pendingOperationPrefix(scope) + marker.requestId;
  const added = new Event("storage"); Object.defineProperty(added, "key", { value: key }); h.window.dispatchEvent(added);
  assert.equal(h.draw().pending.length, 1);
  h.window.localStorage.removeItem(key); const deleted = new Event("storage"); Object.defineProperty(deleted, "key", { value: key }); h.window.dispatchEvent(deleted);
  assert.equal(h.draw().pending.length, 1); assert.equal(h.draw().blocksNewOperation(), true);
  assert.equal(stale.begin(nextMarker), false, "begin itself must enforce retained unknown identities, not only the render-time button state");
  assert.equal(h.window.localStorage.length, 0, "must not reserve a new operation while old result remains unknown");
});

test("restored marker deleted in another tab cannot become a fresh replay of the same business ID", async () => {
  const window = surface(); storageModule.reservePendingOperation(window.localStorage, scope, marker); const h = harness(window); h.draw(); await h.flush(); const state = h.draw();
  const key = storageModule.pendingOperationPrefix(scope) + marker.requestId; window.localStorage.removeItem(key);
  const changed = new Event("storage"); Object.defineProperty(changed, "key", { value: key }); window.dispatchEvent(changed);
  assert.equal(h.draw().pending.length, 1);
  assert.equal(state.begin({ requestId: marker.requestId, action: marker.action, sourceId: marker.sourceId }), false, "restored identity must remain non-replayable when its storage record disappears");
});
