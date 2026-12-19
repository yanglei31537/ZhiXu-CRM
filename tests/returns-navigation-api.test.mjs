import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../app/api/returns/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const doc = { id: 8, sourceInventoryDocument: { id: 711, documentNumber: "OUT-711" }, inventoryDocument: { id: 712, documentNumber: "IN-712" }, financial: { creditId: 4, bills: [{ billId: 92, billNumber: "AR-92", allocatedAmount: "123.45" }] } };
function route({ permissions = ["inventory.read", "orders.read"], kind = "sales_return", companyId = 5, missing = false } = {}) {
  const events = [], exports = {};
  class AuthError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
  const database = { prepare(sql) { events.push(["sql", sql]); return { bind(...values) { events.push(["bind", ...values]); return { first: async () => missing ? null : { kind } }; } }; } };
  const response = () => ({ returnDocument: structuredClone(doc) });
  const dependencies = {
    "../../../lib/business-fields": {
      async mutateWithFields(db, companyId, entity, payload, resultKey, mutate) {
        const { businessFields, ...base } = payload;
        events.push(["fields", companyId, entity, resultKey, businessFields]);
        return mutate(db, entity ? base : payload);
      },
    },
    "../../../db/runtime": { ensureDatabase: async () => { events.push("database"); return database; }, jsonError: error => Response.json({ error: error.message, code: error.code }, { status: error.status || 400 }) },
    "../../../lib/auth": { AuthError, requireMutationOrigin() {}, requireCompanyPermission: async (_request, requestedCompany, permission) => { events.push(["auth", requestedCompany, permission]); if (companyId !== requestedCompany || !permissions.includes(permission)) throw new AuthError("无权限", 403, "permission_denied"); return { permissions, user: { id: 1 } }; } },
    "../../../lib/enterprise-api-security": { positiveInteger(value) { const id = Number(value); if (!Number.isSafeInteger(id) || id < 1) throw new AuthError("invalid", 400, "invalid_id"); return id; }, enumValue(value, choices) { if (!choices.includes(value)) throw new AuthError("invalid", 400, "invalid_enum"); return value; }, plainObject: value => value, noStore: value => { value.headers.set("Cache-Control", "no-store"); return value; } },
    "../../../lib/inventory-returns-service": { getInventoryReturns: async (db, company, params) => { assert.equal(db, database); events.push(["read", company, params.get("id")]); return response(); }, postInventoryReturn: async () => { events.push("post"); return { ...response(), financial: doc.financial, replayed: true }; } },
    "../../../lib/settlement-return-service": { applyReturnCredit() {} },
  };
  vm.runInNewContext(compiled, { exports, URL, Response, require(name) { assert.ok(name in dependencies, name); return dependencies[name]; } });
  return { ...exports, events };
}

test("actual returns GET hides every credit/bill value without finance.read but retains correct inventory links", async () => {
  const h = route(); const result = await h.GET(new Request("http://localhost/api/returns?companyId=5&id=8")); const body = await result.json();
  assert.equal(result.status, 200); assert.equal(result.headers.get("Cache-Control"), "no-store"); assert.equal(body.returnDocument.financial, null);
  assert.equal(body.returnDocument.sourceInventoryDocument.id, 711); assert.equal(body.returnDocument.inventoryDocument.id, 712); assert.doesNotMatch(JSON.stringify(body), /AR-92|123\.45/);
  assert.ok(h.events.some(event => Array.isArray(event) && event[0] === "bind" && event[1] === 8 && event[2] === 5));
});

test("actual returns GET finance readers receive only service-provided allocated bill destinations", async () => {
  const h = route({ permissions: ["inventory.read", "orders.read", "finance.read"] });
  const result = await h.GET(new Request("http://localhost/api/returns?companyId=5&id=8")); assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).returnDocument.financial.bills, doc.financial.bills);
});

test("company and source-domain permission checks happen before revealing return links", async () => {
  for (const config of [{ permissions: ["orders.read"] }, { permissions: ["inventory.read", "suppliers.read"] }, { companyId: 6 }, { kind: "purchase_return", permissions: ["inventory.read", "orders.read"] }]) {
    const h = route(config), result = await h.GET(new Request("http://localhost/api/returns?companyId=5&id=8"));
    assert.equal(result.status, 403); assert.ok(!h.events.some(event => Array.isArray(event) && event[0] === "read")); assert.doesNotMatch(JSON.stringify(await result.json()), /711|712|AR-92/);
  }
  const missing = route({ missing: true }), response = await missing.GET(new Request("http://localhost/api/returns?companyId=5&id=8")); assert.equal(response.status, 404);
});

test("return fields are routed by the authorized sales or purchase source", async () => {
  const businessFields = { inspection_note: "验收", damage_count: 0 };
  for (const [sourceType, entity, permission] of [["sales_shipment", "sales_return", "orders.read"], ["purchase_receipt", "purchase_return", "suppliers.read"]]) {
    const h = route({ permissions: ["inventory.write", "inventory.approve", "records.correct", permission] });
    const result = await h.POST(new Request("http://localhost/api/returns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId: 5, sourceType, businessFields }) }));
    assert.equal(result.status, 200);
    assert.deepEqual(h.events.slice(-4), [["auth", 5, permission], "database", ["fields", 5, entity, "returnDocument", businessFields], "post"]);
  }
});

test("replayed returns POST also strips nested and top-level bill allocations without finance permission", async () => {
  const h = route({ permissions: ["inventory.write", "inventory.approve", "records.correct", "orders.read"] });
  const result = await h.POST(new Request("http://localhost/api/returns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId: 5, sourceType: "sales_shipment" }) }));
  const body = await result.json(); assert.equal(result.status, 200); assert.equal(body.financial, null); assert.equal(body.returnDocument.financial, null); assert.equal(body.replayed, true); assert.doesNotMatch(JSON.stringify(body), /AR-92|123\.45/);
});
