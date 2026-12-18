import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "../scripts/validation-typescript-loader.mjs";
const { parseOrderCreateRequest } = await import("../lib/order-create-idempotency.ts");

test("order creation fingerprints are canonical and legacy requests are explicitly distinguished", () => {
  assert.equal(parseOrderCreateRequest({ companyId: 1 }), null);
  const a = parseOrderCreateRequest({ requestId: "request-0001", companyId: 1, items: [{ quantity: "1", price: "2" }] });
  const b = parseOrderCreateRequest({ items: [{ price: "2", quantity: "1" }], companyId: 1, requestId: "request-0001" });
  assert.equal(a.requestHash, b.requestHash);
  assert.notEqual(a.requestHash, parseOrderCreateRequest({ requestId: "request-0001", companyId: 2, items: [{ quantity: "1", price: "2" }] }).requestHash);
  for (const value of [null, [], { requestId: "" }, { requestId: "bad key value" }, { requestId: 123 }, { requestId: "a".repeat(121) }]) assert.throws(() => parseOrderCreateRequest(value), { status: 400 });
});

test("order request receipts commit with order writes under a tenant-scoped lock", async () => {
  const route = await readFile(new URL("../app/api/orders/route.ts", import.meta.url), "utf8");
  const helper = await readFile(new URL("../lib/order-create-idempotency.ts", import.meta.url), "utf8");
  const migration = await readFile(new URL("../drizzle-postgres/0043_order_create_idempotency.sql", import.meta.url), "utf8");
  assert.match(route, /db\.transaction\(async transaction => \{[\s\S]*replayOrderCreate\(transaction, companyId, requestIdentity\)/);
  assert.match(route, /recordOrderCreate\(transaction, companyId, requestIdentity/);
  assert.match(route, /idempotencyProtected: requestIdentity !== null/);
  assert.match(helper, /pg_advisory_xact_lock\(hashtext\('zhixu-order-create-v1'\),\?\)/);
  assert.match(helper, /WHERE company_id=\? AND request_id=\?/);
  assert.match(migration, /FOREIGN KEY \(order_id,company_id\) REFERENCES orders\(id,company_id\)/);
  assert.match(migration, /BEFORE UPDATE OR DELETE/);
});

test("interactive order submit retains its request ID across failures and prevents fast double submits", async () => {
  const ui = await readFile(new URL("../app/components/SalesOrderCreateModal.tsx", import.meta.url), "utf8");
  assert.match(ui, /if \(submitting\.current\) return/);
  assert.match(ui, /requestId\.current \?\?= crypto\.randomUUID\(\)/);
  assert.match(ui, /requestId: requestId\.current/);
  assert.doesNotMatch(ui, /finally[^\n]*requestId\.current/);
  assert.match(ui, /<GuardedModalLayer busy=\{saving\} onClose=\{onClose\}/);
  assert.equal((ui.match(/data-dialog-dismiss/g) ?? []).length, 3);
  assert.match(ui, /notifyWorkspaceFormSaved\(formElement\)/);
});
