import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

const security = await import("../lib/enterprise-api-security.ts");
const { AuthError } = await import("../lib/auth.ts");
const source = await readFile(new URL("../app/api/sales-fulfillment/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function harness({ originError, authenticationError, databaseError, mutationError } = {}) {
  const calls = [], fieldCalls = [], exports = {};
  const mocks = {
    "../../../lib/business-fields": {
      async mutateWithFields(db, companyId, entity, payload, resultKey, mutate) {
        const { businessFields, ...base } = payload;
        fieldCalls.push(["fields", companyId, entity, resultKey, businessFields]);
        return mutate(db, entity ? base : payload);
      },
    },
    "../../../db/runtime": {
      ensureDatabase: async () => { calls.push("database"); if (databaseError) throw databaseError; return {}; },
      jsonError: error => { calls.push("jsonError"); return Response.json({ error: error.status ? error.message : "服务器处理失败", code: error.code }, { status: error.status ?? 500 }); },
    },
    "../../../lib/auth": {
      requireMutationOrigin: () => { calls.push("origin"); if (originError) throw originError; },
      requireCompanyPermission: async (_request, companyId, permission) => {
        calls.push(permission); assert.equal(companyId, 7);
        if (authenticationError) throw authenticationError;
        return { user: { id: 3, displayName: "测试操作人" } };
      },
    },
    "../../../lib/enterprise-api-security": security,
    "../../../lib/sales-fulfillment-service": {
      mutateSalesFulfillment: async (_db, companyId, actor, payload) => {
        calls.push("mutation"); assert.equal(companyId, 7); assert.equal(actor.id, 3);
        if (mutationError) throw mutationError;
        return { order: { id: payload.id, revision: 2 }, replayed: false };
      },
    },
  };
  vm.runInNewContext(compiled, { exports, Request, Response, SyntaxError,
    require(name) { assert.ok(Object.hasOwn(mocks, name), name); return mocks[name]; } });
  return { ...exports, calls, fieldCalls };
}
const request = body => new Request("http://localhost/api/sales-fulfillment", { method: "POST", headers: { "content-type": "application/json" }, body });
const valid = () => request(JSON.stringify({ companyId: 7, action: "reserve_stock", id: 9, revision: 1, requestId: "request-test-key" }));

test("malformed and empty JSON return explicit uncached 400 without entering authentication or business execution", async () => {
  for (const body of ["", "{", '{"companyId":7,}', '{"text":"unterminated}']) {
    const route = harness(), result = await route.POST(request(body));
    assert.equal(result.status, 400); assert.equal((await result.json()).code, "invalid_json");
    assert.match(result.headers.get("cache-control"), /no-store/);
    assert.deepEqual(route.calls, ["origin"]);
  }
});

test("origin rejection still precedes even attempting to parse malformed JSON", async () => {
  const route = harness({ originError: new AuthError("来源不允许", 403, "invalid_origin") });
  const result = await route.POST({ json() { throw new Error("body must not be consumed"); } });
  assert.equal(result.status, 403); assert.equal((await result.json()).code, "invalid_origin");
  assert.deepEqual(route.calls, ["origin", "jsonError"]);
});

test("valid JSON still requires login and selected-company permission before any mutation", async () => {
  for (const error of [new AuthError("未登录", 401, "authentication_required"), new AuthError("不是公司成员", 403, "company_access_denied")]) {
    const route = harness({ authenticationError: error }), result = await route.POST(valid());
    assert.equal(result.status, error.status); assert.equal((await result.json()).code, error.code);
    assert.deepEqual(route.calls, ["origin", "orders.read", "jsonError"]);
  }
});

test("successful parsed payload retains every required reservation permission in its original order", async () => {
  const route = harness(), result = await route.POST(valid());
  assert.equal(result.status, 200); assert.equal((await result.json()).replayed, false);
  assert.deepEqual(route.calls, ["origin", "orders.read", "inventory.read", "inventory.write", "inventory.approve", "database", "mutation"]);
});

test("shipment and reservation routes pass fields to the matching server-selected result scope", async () => {
  const businessFields = { door: "B3", fragile: false };
  for (const [action, entity, resultKey] of [["ship", "shipment", "shipment"], ["reserve_stock", "reservation", "reservations"]]) {
    const route = harness();
    const result = await route.POST(request(JSON.stringify({ companyId: 7, action, id: 9, revision: 1, businessFields })));
    assert.equal(result.status, 200);
    assert.deepEqual(route.fieldCalls, [["fields", 7, entity, resultKey, businessFields]]);
    assert.deepEqual(route.calls, ["origin", "orders.read", "inventory.read", "inventory.write", "inventory.approve", "database", "mutation"]);
  }
});

test("database failures including internal SyntaxError are never misclassified as invalid request JSON", async () => {
  for (const error of [Object.assign(new Error("database unavailable"), { code: "08006" }), new SyntaxError("internal persisted JSON error")]) {
    const route = harness({ databaseError: error }), result = await route.POST(valid());
    assert.equal(result.status, 500); assert.notEqual((await result.json()).code, "invalid_json");
    assert.equal(route.calls.includes("mutation"), false); assert.equal(route.calls.at(-1), "jsonError");
  }
});

test("internal mutation SyntaxError remains a server failure and does not become a definite rejection", async () => {
  const route = harness({ mutationError: new SyntaxError("internal receipt parse") }), result = await route.POST(valid());
  assert.equal(result.status, 500); assert.notEqual((await result.json()).code, "invalid_json");
  assert.equal(route.calls.at(-2), "mutation");
});

test("request stream transport failures are not claimed to be malformed JSON", async () => {
  const route = harness(), result = await route.POST({ async json() { throw new TypeError("stream aborted"); } });
  assert.equal(result.status, 500); assert.notEqual((await result.json()).code, "invalid_json");
  assert.deepEqual(route.calls, ["origin", "jsonError"]);
});

test("syntactically valid non-object JSON still receives existing shape validation rather than invalid_json", async () => {
  for (const body of ["null", "[]", '"text"']) {
    const route = harness(), result = await route.POST(request(body));
    assert.equal(result.status, 400); assert.notEqual((await result.json()).code, "invalid_json");
    assert.deepEqual(route.calls, ["origin", "jsonError"]);
  }
});
