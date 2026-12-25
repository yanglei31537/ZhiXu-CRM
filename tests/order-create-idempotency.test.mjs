import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "../scripts/validation-typescript-loader.mjs";
const { parseOrderCreateRequest } = await import("../lib/order-create-idempotency.ts");
const { createSalesOrder, prepareSalesOrder } = await import("../lib/order-create.ts");

const sample = {
  requestId: "ai-lab-00001", customerId: 17, orderDate: "2025-04-05", taxRate: "0.13",
  items: [{ productId: 2, productName: "示例", quantity: "7", unitPrice: "23.45" }],
};
const requester = { id: 4, displayName: "销售员" };
const grants = ["company.read", "customers.read", "products.read", "orders.read", "orders.write"];
function readMembershipOnly(permissions) {
  return { prepare(sql) {
    assert.match(sql, /FROM company_members[\s\S]*FOR SHARE OF m,u,c/);
    return { bind(companyId, userId) {
      assert.deepEqual([companyId,userId], [3,requester.id]);
      return { first: async () => ({
        role: "viewer", display_name: requester.displayName,
        access_policy: { template: "custom", customRoleId: 1, permissions },
      }) };
    } };
  } };
}

test("order entry retains legacy amount-only support, exact line sums and strict dates", () => {
  const legacy = prepareSalesOrder({ companyId: 3, customerId: 17, amountIncludingTax: "5.00" }, requester.id);
  assert.equal(legacy.requestIdentity, null);
  assert.equal(legacy.amountIncludingTax, 5);
  assert.equal(prepareSalesOrder({ ...sample, companyId: 3 }, requester.id).amountIncludingTax, 164.15);
  for (const patch of [{ amountIncludingTax: "164.16" }, { orderDate: "04/05/2025" }, { taxRate: 1.1 }])
    assert.throws(() => prepareSalesOrder({ ...sample, companyId: 3, ...patch }, requester.id), RangeError);
});

test("assistant confirmations recheck employee grants before reading a receipt or writing", async () => {
  for (const missing of grants) {
    const tx = readMembershipOnly(grants.filter(p => p !== missing));
    await assert.rejects(createSalesOrder(tx, 3, requester, sample, "ai_assistant"), { status: 403 });
  }
  const tx = readMembershipOnly(grants);
  await assert.rejects(createSalesOrder(tx, 3, requester, { ...sample, companyId: 5 }, "ai_assistant"), { status: 403 });
  await assert.rejects(createSalesOrder(tx, 3, requester, { ...sample, creditDueDate: "2025-05-05" }, "ai_assistant"), { status: 403 });
  for (const patch of [{ requestId: undefined }, { orderDate: undefined }, { taxRate: undefined },
    { items: [], amountIncludingTax: "164.15" }, { items: [{ ...sample.items[0], productId: null }] }]) {
    await assert.rejects(createSalesOrder(tx, 3, requester, { ...sample, ...patch }, "ai_assistant"), RangeError);
  }
});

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
  const service = await readFile(new URL("../lib/order-create.ts", import.meta.url), "utf8");
  const helper = await readFile(new URL("../lib/order-create-idempotency.ts", import.meta.url), "utf8");
  const migration = await readFile(new URL("../drizzle-postgres/0043_order_create_idempotency.sql", import.meta.url), "utf8");
  assert.match(route, /db\.transaction\(async transaction => \{\s*const receipt = await commitPreparedSalesOrder\(transaction, order\);\s*if \(!receipt\.replayed && evidence\.length\) await saveEvidence\(transaction, companyId, receipt\.order\.id, evidence\);\s*return receipt;\s*\}\)/);
  const id = { companyId: 1, requestId: "evidence-001" };
  assert.notEqual(parseOrderCreateRequest({ ...id, evidence: {note:"甲"} }).requestHash,
    parseOrderCreateRequest({ ...id, evidence: {note:"乙"} }).requestHash);
  assert.match(service, /replayOrderCreate\(transaction, companyId, requestIdentity\)[\s\S]*INSERT INTO orders[\s\S]*recordOrderCreate\(transaction, companyId, requestIdentity/);
  assert.match(service, /idempotencyProtected: requestIdentity !== null/);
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
