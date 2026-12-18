import assert from "node:assert/strict";
import test from "node:test";
import { clearPendingOperation, pendingOperationPrefix, readPendingOperations, reservePendingOperation } from "../lib/pending-operation.ts";

const scope = { userId: 4, companyId: 8, module: "settlements" };
const marker = { version: 1, requestId: "safe-request-1234", action: "pay", sourceId: 21, startedAt: "2026-11-06T16:00:00.000Z" };
function memoryStorage() {
  const rows = new Map(); return { rows, get length() { return rows.size; }, key: index => [...rows.keys()][index] ?? null,
    getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key) };
}

test("pending operation survives remount without storing business payload or secrets", () => {
  const storage = memoryStorage(); reservePendingOperation(storage, scope, marker);
  assert.deepEqual(readPendingOperations(storage, { ...scope }), [marker]);
  assert.deepEqual(Object.keys(JSON.parse([...storage.rows.values()][0])).sort(), ["action", "requestId", "sourceId", "startedAt", "version"]);
});
test("sales reserve and release retain only scoped receipt identities for recovery", () => {
  const salesScope = { ...scope, module: "sales_fulfillment" };
  for (const action of ["reserve_stock", "release_stock"]) {
    const storage = memoryStorage(), pending = { ...marker, action };
    reservePendingOperation(storage, salesScope, pending);
    assert.deepEqual(readPendingOperations(storage, salesScope), [pending]);
    assert.deepEqual(readPendingOperations(storage, scope), []);
    assert.throws(() => reservePendingOperation(memoryStorage(), scope, pending), { code: "invalid_marker" });
    assert.throws(() => reservePendingOperation(memoryStorage(), salesScope, { ...pending, lines: [] }), { code: "invalid_marker" });
  }
});
test("pending identity is isolated by actor, company and module", () => {
  const storage = memoryStorage(); reservePendingOperation(storage, scope, marker);
  for (const other of [{ ...scope, userId: 5 }, { ...scope, companyId: 9 }, { ...scope, module: "sales_fulfillment" }]) {
    assert.deepEqual(readPendingOperations(storage, other), []); clearPendingOperation(storage, other, marker.requestId);
  }
  assert.deepEqual(readPendingOperations(storage, scope), [marker]);
});
test("retry uses exact identity and preserves original start time", () => {
  const storage = memoryStorage(); reservePendingOperation(storage, scope, marker);
  assert.deepEqual(reservePendingOperation(storage, scope, { ...marker, startedAt: "2026-11-07T16:00:00.000Z" }), marker);
  assert.throws(() => reservePendingOperation(storage, scope, { ...marker, sourceId: 22 }), { code: "invalid_marker" });
  assert.throws(() => reservePendingOperation(storage, scope, { ...marker, action: "refund" }), { code: "invalid_marker" });
  assert.throws(() => reservePendingOperation(storage, scope, { ...marker, requestId: "new-request-1234" }), { code: "pending_exists" });
});
test("unknown requests never expire or silently disappear; only exact confirmed marker is cleared", () => {
  const storage = memoryStorage(); reservePendingOperation(storage, scope, { ...marker, startedAt: "2000-01-01T00:00:00.000Z" });
  assert.equal(readPendingOperations(storage, scope).length, 1);
  clearPendingOperation(storage, scope, "different-request-1234"); assert.equal(storage.length, 1);
  clearPendingOperation(storage, scope, marker.requestId); assert.equal(storage.length, 0);
});
test("invalid scope and unexpected sensitive properties cannot enter the store", () => {
  for (const other of [{ ...scope, userId: 0 }, { ...scope, companyId: -1 }, { ...scope, module: "__proto__" }]) assert.throws(() => pendingOperationPrefix(other), { code: "invalid_scope" });
  for (const change of [{ amount: "40" }, { payload: {} }, { accountId: 2 }, { password: "not-a-real-password" }, { requestId: "bad" }, { sourceId: 0 }, { action: "ship" }, { startedAt: "2026-02-30T00:00:00.000Z" }]) {
    const storage = memoryStorage(); assert.throws(() => reservePendingOperation(storage, scope, { ...marker, ...change }), { code: "invalid_marker" }); assert.equal(storage.length, 0);
  }
});
test("corrupted, renamed, or enriched persisted marker blocks new submission rather than being ignored", () => {
  for (const [suffix, raw] of [[marker.requestId, "{"], ["wrong-key-123", JSON.stringify(marker)], [marker.requestId, JSON.stringify({ ...marker, amount: "40" })]]) {
    const storage = memoryStorage(); storage.setItem(`${pendingOperationPrefix(scope)}${suffix}`, raw);
    assert.throws(() => readPendingOperations(storage, scope), { code: "invalid_marker" });
    assert.throws(() => reservePendingOperation(storage, scope, { ...marker, requestId: "new-request-1234" }), { code: "invalid_marker" });
    assert.equal(storage.length, 1);
  }
});
test("blocked or silently failing browser storage fails closed before a new POST", () => {
  const blocked = memoryStorage(); blocked.setItem = () => { throw new Error("QuotaExceededError"); };
  assert.throws(() => reservePendingOperation(blocked, scope, marker), { code: "storage_unavailable" });
  const silent = memoryStorage(); silent.setItem = () => {};
  assert.throws(() => reservePendingOperation(silent, scope, marker), { code: "storage_unavailable" });
  const unreadable = memoryStorage(); unreadable.key = () => { throw new Error("SecurityError"); }; unreadable.rows.set("anything", "anything");
  assert.throws(() => readPendingOperations(unreadable, scope), { code: "storage_unavailable" });
});
test("failed cleanup retains the credential for read-only recovery instead of permitting a second write", () => {
  const storage = memoryStorage(); reservePendingOperation(storage, scope, marker); storage.removeItem = () => {};
  assert.throws(() => clearPendingOperation(storage, scope, marker.requestId), { code: "storage_unavailable" });
  assert.deepEqual(readPendingOperations(storage, scope), [marker]);
});
test("independent simultaneous tab records are all retained, not overwritten by one shared slot", () => {
  const storage = memoryStorage(), another = { ...marker, requestId: "parallel-request-5678", sourceId: 22 };
  // Simulates two tabs that both passed preflight before either persisted.
  storage.setItem(`${pendingOperationPrefix(scope)}${marker.requestId}`, JSON.stringify(marker));
  storage.setItem(`${pendingOperationPrefix(scope)}${another.requestId}`, JSON.stringify(another));
  assert.equal(readPendingOperations(storage, scope).length, 2);
  clearPendingOperation(storage, scope, marker.requestId); assert.deepEqual(readPendingOperations(storage, scope), [another]);
});
