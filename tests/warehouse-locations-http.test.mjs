import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
const { AuthError } = await import("../lib/auth.ts");
const { readBoundedJsonRequest } = await import("../lib/bounded-json-request.ts");
const { parseWarehouseLocationMutation, WarehouseLocationError } = await import("../lib/warehouse-locations-input.ts");
const { parseWarehouseLocationsReadQuery } = await import("../lib/warehouse-locations-read.ts");

const code = ts.transpileModule(await readFile(new URL("../app/api/warehouse-locations/route.ts", import.meta.url), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const permissions = ["inventory.read", "inventory.write", "inventory.approve"];
const payload = (extra = {}) => ({ companyId: 7, action: "create", requestId: "location-request-123", warehouseId: 3, parentId: null, kind: "zone", code: "a-1", name: "第一库区", reason: "建立仓储位置", ...extra });
const post = (body, headers = {}) => new Request("http://localhost:3001/api/warehouse-locations", { method: "POST", headers: { origin: "http://localhost:3001", "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
function setup(options = {}) {
  const calls = [], exported = {}, user = { id: 8, displayName: "仓储测试" }, allowed = options.permissions ?? permissions;
  const dependencies = {
    "../../../db/runtime": { ensureDatabase: async () => { calls.push(["db"]); return {}; }, jsonError: e => Response.json({ error: e instanceof AuthError ? e.message : "服务器处理失败", code: e instanceof AuthError ? e.code : "internal_error" }, { status: e instanceof AuthError ? e.status : 500 }) },
    "../../../lib/auth": { AuthError, requireMutationOrigin: request => { calls.push(["origin"]); if (request.headers.get("origin") !== "http://localhost:3001") throw new AuthError("跨域", 403, "invalid_origin"); }, requireCompanyPermission: async (_request, company, permission) => { calls.push(["auth", company, permission]); if (!allowed.includes(permission)) throw new AuthError("无权限", 403, "permission_denied"); return { user, permissions: allowed }; } },
    "../../../lib/bounded-json-request": { readBoundedJsonRequest },
    "../../../lib/enterprise-api-security": { noStore: response => { response.headers.set("Cache-Control", "no-store"); return response; } },
    "../../../lib/warehouse-locations-input": { parseWarehouseLocationMutation, WarehouseLocationError },
    "../../../lib/warehouse-locations-read": { parseWarehouseLocationsReadQuery, getWarehouseLocations: async (_db, query, granted) => { calls.push(["read", query, granted]); if (options.error) throw options.error; return { companyId: query.companyId, mode: query.mode, rows: [] }; } },
    "../../../lib/warehouse-locations-mutations": { mutateWarehouseLocations: async (_db, company, actor, body) => { calls.push(["write", company, actor, body]); if (options.error) throw options.error; return { companyId: company, requestId: body.requestId, actorUserId: actor.id, action: body.action, replayed: options.replayed ?? false, location: { id: 12 } }; } },
  };
  vm.runInNewContext(code, { exports: exported, URL, Request, Response, require: name => { assert.ok(dependencies[name], name); return dependencies[name]; } });
  return { ...exported, calls };
}

test("location GET authenticates company inventory read before service and never caches failures", async () => {
  for (const mode of ["list", "warehouses", "children"]) {
    const api = setup(), query = `companyId=7&mode=${mode}${mode === "children" ? "&warehouseId=3&parentId=0" : ""}`;
    const response = await api.GET(new Request(`http://localhost/?${query}`));
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store"); assert.deepEqual(api.calls[0], ["auth", 7, "inventory.read"]);
  }
  const denied = setup({ permissions: ["inventory.write"] }); const response = await denied.GET(new Request("http://localhost/?companyId=7"));
  assert.equal(response.status, 403); assert.equal(response.headers.get("cache-control"), "no-store"); assert.ok(!denied.calls.some(c => ["db", "read"].includes(c[0])));
});
test("location query rejects unknown/duplicate/invalid identifiers before data access", async () => {
  for (const query of ["companyId=0", "companyId=7&companyId=8", "companyId=7&actorId=8", "companyId=7&mode=history", "companyId=7&page=-1"]) {
    const api = setup(), response = await api.GET(new Request(`http://localhost/?${query}`)); assert.equal(response.status, 400); assert.equal(api.calls.length, 0); assert.equal(response.headers.get("cache-control"), "no-store");
  }
});
test("location POST requires read/write for all actions and approve only for lifecycle changes", async () => {
  for (const action of ["create", "update", "archive", "restore"]) {
    const body = action === "create" ? payload() : action === "update" ? { companyId: 7, action, id: 12, revision: 1, parentId: null, code: "A-1", name: "修正名称", reason: "修正位置资料", requestId: "location-update" } : { companyId: 7, action, id: 12, revision: 1, reason: "调整使用状态", requestId: "location-status" };
    const required = ["inventory.read", "inventory.write", ...(["archive", "restore"].includes(action) ? ["inventory.approve"] : [])];
    for (const missing of required) { const api = setup({ permissions: permissions.filter(p => p !== missing), replayed: true }); const response = await api.POST(post(body)); assert.equal(response.status, 403, `${action}:${missing}`); assert.ok(!api.calls.some(c => ["db", "write"].includes(c[0]))); }
    const api = setup({ permissions: required }); assert.equal((await api.POST(post(body))).status, action === "create" ? 201 : 200);
  }
});
test("first create/replay bind authenticated actor and original raw content, not client normalization", async () => {
  for (const replayed of [false, true]) { const api = setup({ replayed }), body = payload(); const response = await api.POST(post(body)); assert.equal(response.status, replayed ? 200 : 201); assert.equal(response.headers.get("cache-control"), "no-store"); const call = api.calls.find(c => c[0] === "write"); assert.equal(call[1], 7); assert.equal(call[2].id, 8); assert.deepEqual(call[3], body); }
});
test("foreign origin and malformed or oversized JSON never reach business service", async () => {
  const invalid = [[post("{", { origin: "https://external.invalid" }), 403], [post("{"), 400], [post("null"), 400], [post("[]"), 400], [post(payload(), { "content-type": "text/plain" }), 415], [post(payload(), { "content-length": "-1" }), 400], [post(payload(), { "content-length": "131073" }), 413], [post(" ".repeat(131073), { "content-length": "1" }), 413], [post(payload({ quantity: "100" })), 400]];
  for (const [request, expected] of invalid) { const api = setup(), response = await api.POST(request); assert.equal(response.status, expected); assert.equal(response.headers.get("cache-control"), "no-store"); assert.ok(!api.calls.some(c => ["db", "write"].includes(c[0]))); }
});
test("invalid UTF8 and empty streams are invalid JSON, including byte-based multibyte limits", async () => {
  for (const body of [undefined, new Uint8Array([0xff])]) await assert.rejects(readBoundedJsonRequest(new Request("http://localhost/", { method: "POST", headers: { "content-type": "application/json" }, body }), 1024), error => error.status === 400);
  await assert.rejects(readBoundedJsonRequest(post(JSON.stringify("汉".repeat(400))), 1024), error => error.status === 413);
  assert.deepEqual(await readBoundedJsonRequest(post(payload()), 4096), payload());
});
test("field conflicts are inline 409 while internal SyntaxError stays 500 and hides internals", async () => {
  let api = setup({ error: new WarehouseLocationError("编码重复", 409, "warehouse_location_code_conflict", { code: "编码重复" }) }), response = await api.POST(post(payload()));
  assert.equal(response.status, 409); assert.deepEqual((await response.json()).fieldErrors, { code: "编码重复" });
  api = setup({ error: new SyntaxError("private internal data") }); response = await api.POST(post(payload())); assert.equal(response.status, 500); assert.doesNotMatch(await response.text(), /private internal data/); assert.equal(response.headers.get("cache-control"), "no-store");
});
