import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../lib/historical-order-migration-http.ts", import.meta.url), "utf8");
class ApiError extends Error { constructor(message, status = 400, code = "invalid", detail = {}) { super(message); Object.assign(this, { status, code, detail }); } }
const permissions = ["migrations.read", "migrations.commit", "orders.read", "orders.write", "records.correct"];
function setup(options = {}) {
  const calls = [], exported = {}, user = { id: 17, displayName: "隔离测试" };
  const noStore = response => { response.headers.set("Cache-Control", "no-store"); return response; };
  const dependencies = {
    "../db/runtime": { ensureDatabase: async () => { calls.push(["db"]); return { tag: "isolated" }; } },
    "./auth": {
      AuthError: ApiError,
      requireMutationOrigin: request => { calls.push(["origin"]); if (request.headers.get("origin") !== "http://localhost:3001") throw new ApiError("跨域", 403, "origin"); },
      requireCompanyPermission: async (_request, companyId, permission) => { calls.push(["auth", companyId, permission]); if (options.deny || !(options.permissions || permissions).includes(permission)) throw new ApiError("无权限", 403, "permission_denied"); return { user, permissions: options.permissions || permissions }; },
    },
    "./enterprise-api-security": {
      noStore,
      plainObject: value => { if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiError("对象无效"); return value; },
      positiveInteger: value => { if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new ApiError("编号无效"); return Number(value); },
    },
    "./migration-v2": { MigrationV2Error: ApiError },
    "./migration-workspace-http": { migrationWorkspaceError: error => noStore(Response.json({ error: error.message, code: error.code, detail: error.detail }, { status: error.status || 500 })) },
    "./migration-workspace-service": { validateMigrationProjectId: id => { if (!/^[A-Za-z0-9_-]{3,100}$/.test(id)) throw new ApiError("项目编号无效"); } },
    "./historical-order-migration-service": {
      getHistoricalOrderMigration: async (_db, companyId, projectId, params) => { calls.push(["preview", companyId, projectId, params.toString()]); if (options.failure) throw options.failure; return { groups: [], projectRevision: 1 }; },
      commitHistoricalOrderMigration: async (_db, companyId, projectId, actor, payload) => { calls.push(["commit", companyId, projectId, actor, payload]); if (options.failure) throw options.failure; return { replayed: Boolean(options.replayed), projectRevision: 2, results: [] }; },
    },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, {
    exports: exported, URL, Request, Response, Buffer, TextDecoder, Uint8Array,
    require: name => { assert.ok(dependencies[name], name); return dependencies[name]; },
  });
  return { ...exported, calls, user };
}
const context = { params: Promise.resolve({ id: "MIG-test" }) };
const post = (body, headers = {}) => new Request("http://localhost:3001/api/migrations/projects/MIG-test/orders/commit", { method: "POST", headers: { origin: "http://localhost:3001", "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

test("historical preview enforces tenant + orders read before service access", async () => {
  const api = setup();
  const response = await api.historicalOrderMigrationGet(new Request("http://localhost:3001/?companyId=2&currency=CNY&priceBasis=tax_inclusive"), context);
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(api.calls[0], ["auth", 2, "migrations.read"]);
  assert.deepEqual(api.calls[2].slice(0, 3), ["preview", 2, "MIG-test"]);
  for (const allowed of [["migrations.read"], ["orders.read"]]) {
    const denied = setup({ permissions: allowed });
    assert.equal((await denied.historicalOrderMigrationGet(new Request("http://localhost:3001/?companyId=2"), context)).status, 403);
    assert.ok(!denied.calls.some(c => c[0] === "preview" || c[0] === "db"));
  }
});

test("duplicate filters, unknown keys, invalid company and invalid project never reach service", async () => {
  for (const query of ["companyId=2&companyId=3", "companyId=2&recordIds=1", "companyId=0", "companyId=2&currency=CNY&currency=USD"]) {
    const api = setup(); assert.equal((await api.historicalOrderMigrationGet(new Request(`http://localhost:3001/?${query}`), context)).status, 400); assert.equal(api.calls.length, 0);
  }
  const api = setup();
  assert.equal((await api.historicalOrderMigrationGet(new Request("http://localhost:3001/?companyId=2"), { params: Promise.resolve({ id: "../test" }) })).status, 400);
  assert.equal(api.calls.length, 0);
});

test("commit requires the complete permission intersection before idempotent service replay", async () => {
  for (const missing of permissions) {
    const api = setup({ permissions: permissions.filter(p => p !== missing), replayed: true });
    const response = await api.historicalOrderMigrationCommit(post({ companyId: 2 }), context);
    assert.equal(response.status, 403, missing); assert.ok(!api.calls.some(c => c[0] === "commit" || c[0] === "db"));
  }
});

test("first commit is 201 and durable replay is 200, binding actor and untouched payload", async () => {
  for (const replayed of [false, true]) {
    const api = setup({ replayed }), payload = { companyId: 2, projectRevision: 1, requestId: "same-request", mode: "archive_only", groups: [{ externalOrderKey: "2016/SO1", confirmComplete: true }] };
    const response = await api.historicalOrderMigrationCommit(post(payload), context);
    assert.equal(response.status, replayed ? 200 : 201); assert.equal(response.headers.get("cache-control"), "no-store");
    const call = api.calls.find(c => c[0] === "commit"); assert.equal(call[1], 2); assert.equal(call[2], "MIG-test"); assert.equal(call[3].id, 17);
    assert.deepEqual(JSON.parse(JSON.stringify(call[4])), payload);
  }
});

test("foreign origins fail before parsing or invoking business service", async () => {
  const api = setup();
  assert.equal((await api.historicalOrderMigrationCommit(post("not-json", { origin: "https://foreign.invalid" }), context)).status, 403);
  assert.deepEqual(api.calls, [["origin"]]);
});

test("malformed JSON, arrays, null, missing and malformed UTF8 bodies return 400", async () => {
  for (const body of ["{", "null", "[]", ""]) {
    const api = setup(); assert.equal((await api.historicalOrderMigrationCommit(post(body), context)).status, 400); assert.ok(!api.calls.some(c => c[0] === "commit"));
  }
  const api = setup();
  await assert.rejects(() => api.readHistoricalOrderRequest(new Request("http://localhost/", { method: "POST", body: new Uint8Array([0xff]) })), error => error.code === "historical_order_request_invalid");
  await assert.rejects(() => api.readHistoricalOrderRequest(new Request("http://localhost/", { method: "POST" })), error => error.code === "historical_order_request_invalid");
});

test("body limit is checked before allocation and counts streamed bytes even with missing or forged length", async () => {
  for (const length of ["131073", "0"]) {
    const api = setup(), response = await api.historicalOrderMigrationCommit(post(JSON.stringify({ companyId: 2, reason: "a".repeat(131073) }), { "content-length": length }), context);
    assert.equal(response.status, 413); assert.ok(!api.calls.some(c => c[0] === "auth"));
  }
  const api = setup();
  assert.equal((await api.historicalOrderMigrationCommit(post({ companyId: 2 }, { "content-length": "-1" }), context)).status, 400);
  assert.equal((await api.historicalOrderMigrationCommit(post({ companyId: 2, reason: "中".repeat(45000) }), context)).status, 413);
});

test("known database conflicts are public and generic failures do not masquerade as success", async () => {
  for (const [code, expected] of [["23505", "historical_order_duplicate"], ["23503", "historical_order_reference_changed"], ["40001", "historical_order_concurrent_change"], ["40P01", "historical_order_concurrent_change"]]) {
    const api = setup({ failure: Object.assign(new Error("sensitive database detail"), { code }) });
    const response = await api.historicalOrderMigrationCommit(post({ companyId: 2 }), context), body = await response.json();
    assert.equal(response.status, 409); assert.equal(body.code, expected); assert.ok(!JSON.stringify(body).includes("sensitive"));
  }
  const error = new ApiError("某一原单有问题", 409, "validation", { issues: [{ field: "quantity", message: "超出精度" }] });
  const response = await setup({ failure: error }).historicalOrderMigrationCommit(post({ companyId: 2 }), context);
  assert.equal((await response.json()).detail.issues[0].field, "quantity");
});
