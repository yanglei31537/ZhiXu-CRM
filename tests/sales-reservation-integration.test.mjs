import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
const { assertOrderReservationEditable } = await import("../lib/sales-reservation-order-guard.ts");
const { AuthError } = await import("../lib/auth.ts");
const security = await import("../lib/enterprise-api-security.ts");

function guardDb({ reservations = true, events = true, active = false, references = [] } = {}) {
  const calls = [];
  return { calls, prepare(sql) {
    let bindings = [];
    const statement = { bind(...values) { bindings = values; return statement; }, async first() {
      calls.push({ sql, bindings });
      return sql.includes("to_regclass") ? { reservations, events } : active ? { id: 1 } : null;
    }, async all() { calls.push({ sql, bindings }); return { results: references }; } };
    return statement;
  } };
}
test("order correction remains compatible before reservation migration and rejects partial structure", async () => {
  const old = guardDb({ reservations: false, events: false });
  await assertOrderReservationEditable(old, 7, 11, []); assert.equal(old.calls.length, 1);
  for (const schema of [{ reservations: true, events: false }, { reservations: false, events: true }]) {
    const db = guardDb(schema);
    await assert.rejects(assertOrderReservationEditable(db, 7, 11), e => e.status === 409 && e.code === "sales_reservations_upgrade_required");
    assert.equal(db.calls.length, 1);
  }
});
test("outstanding reservation blocks both correction and cancellation within the selected tenant", async () => {
  for (const lines of [undefined, [{ id: 9, productId: 3, unit: "个" }]]) {
    const db = guardDb({ active: true });
    await assert.rejects(assertOrderReservationEditable(db, 7, 11, lines), e => e.code === "sales_reservation_active");
    assert.deepEqual(db.calls[1].bindings, [7, 11]);
    assert.match(db.calls[1].sql, /e.company_id=r.company_id AND e.reservation_id=r.id/);
    assert.equal(db.calls.length, 2);
  }
});
test("fully released history permits quantity and price correction but never replaces source identity", async () => {
  const references = [{ order_item_id: 9, product_id: 3, unit: "个" }];
  await assertOrderReservationEditable(guardDb({ references }), 7, 11, [{ id: 9, productId: 3, unit: "个", quantity: "1", unitPrice: "9" }]);
  await assertOrderReservationEditable(guardDb({ references }), 7, 11);
  for (const lines of [[], [{ id: 9, productId: 4, unit: "个" }], [{ id: 9, productId: 3, unit: "盒" }], [{ id: 10, productId: 3, unit: "个" }]]) {
    await assert.rejects(assertOrderReservationEditable(guardDb({ references }), 7, 11, lines), e => e.code === "sales_reservation_source_locked");
  }
});
test("correction and cancellation use the same inventory then source-order lock order as posting", async () => {
  const source = await readFile(new URL("../app/api/orders/[id]/route.ts", import.meta.url), "utf8");
  for (const method of ["PUT", "DELETE"]) {
    const body = source.slice(source.indexOf(`export async function ${method}`));
    const transaction = body.slice(body.indexOf("const outcome = await db.transaction"));
    assert.ok(transaction.indexOf("zhixu-inventory-adjust-v1") < transaction.indexOf("FOR UPDATE"));
    assert.ok(transaction.indexOf("FOR UPDATE") < transaction.indexOf("await assertOrderReservationEditable("));
    assert.ok(transaction.indexOf("await assertOrderReservationEditable(") < transaction.indexOf("UPDATE orders SET"));
  }
});

const routeSource = await readFile(new URL("../app/api/sales-fulfillment/route.ts", import.meta.url), "utf8");
function routeHarness(denied = "", originDenied = false) {
  const calls = [], exports = {};
  const mocks = {
    "../../../db/runtime": { ensureDatabase: async () => { calls.push("database"); return {}; }, jsonError: e => Response.json({ code: e.code }, { status: e.status ?? 500 }) },
    "../../../lib/auth": { requireMutationOrigin: () => { calls.push("origin"); if (originDenied) throw new AuthError("origin", 403, "invalid_origin"); },
      requireCompanyPermission: async (_request, companyId, permission) => { calls.push(permission); assert.equal(companyId, 7); if (permission === denied) throw new AuthError("denied", 403, "permission_denied"); return { user: { id: 5, displayName: "测试" } }; } },
    "../../../lib/enterprise-api-security": security,
    "../../../lib/business-fields": { mutateWithFields: async (db, companyId, entity, payload, key, run) => {
      assert.equal(companyId, 7);
      assert.equal(entity, payload.action === "reserve_stock" ? "reservation" : null);
      assert.equal(key, "reservations");
      return run(db, payload);
    } },
    "../../../lib/sales-fulfillment-service": { mutateSalesFulfillment: async (_db, companyId, actor, payload) => { calls.push("mutation"); assert.equal(companyId, 7); assert.equal(actor.id, 5); return { action: payload.action }; } },
  };
  vm.runInNewContext(ts.transpileModule(routeSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, Request, Response, require(name) { assert.ok(Object.hasOwn(mocks, name), name); return mocks[name]; } });
  return { ...exports, calls };
}
for (const action of ["reserve_stock", "release_stock"]) test(`${action} actual route enforces origin and every required permission before mutation`, async () => {
  const request = () => new Request("http://localhost/api/sales-fulfillment", { method: "POST", body: JSON.stringify({ companyId: 7, action }) });
  const allowed = routeHarness(); assert.equal((await allowed.POST(request())).status, 200);
  assert.deepEqual(allowed.calls, ["origin", "orders.read", "inventory.read", "inventory.write", "inventory.approve", "database", "mutation"]);
  for (const denied of ["orders.read", "inventory.read", "inventory.write", "inventory.approve"]) {
    const blocked = routeHarness(denied); assert.equal((await blocked.POST(request())).status, 403);
    assert.equal(blocked.calls.includes("database"), false); assert.equal(blocked.calls.includes("mutation"), false);
  }
  const origin = routeHarness("", true); assert.equal((await origin.POST({ json() { throw new Error("must not read payload"); } })).status, 403);
  assert.deepEqual(origin.calls, ["origin"]);
});
