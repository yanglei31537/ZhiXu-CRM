import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as limits from "../lib/data-import-limits.js";

async function compile(path) {
  const source = await readFile(new URL("../" + path, import.meta.url), "utf8");
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
}
const [route, security, fields, types] = await Promise.all([
  "app/api/migrations/projects/route.ts", "lib/enterprise-api-security.ts", "lib/business-fields.ts", "lib/business-field-types.ts",
].map(compile));
function load(source, dependencies) {
  const exports = {};
  vm.runInNewContext(source, { exports, Buffer, Response, require(name) {
    assert.ok(Object.hasOwn(dependencies, name), name); return dependencies[name];
  } });
  return exports;
}
const projectId = "MIG-20260811-A0123456789ABCDE";
const definition = { field_key: "contact_note", data_type: "text", label: "对接说明", required: 1, validation_json: {} };
async function create(businessFields, { allowed = true, definitions = [definition] } = {}) {
  const writes = [], checks = [], protectedValues = [];
  class AuthError extends Error {
    constructor(message, status, code) { super(message); this.status = status; this.code = code; }
  }
  const auth = {
    AuthError, requireMutationOrigin() { checks.push("origin"); },
    async requireCompanyPermission(_request, companyId, permission) {
      checks.push([companyId, permission]);
      if (!allowed) throw new AuthError("无权限", 403, "permission_denied");
      return { user: { id: 2, displayName: "操作员" } };
    },
  };
  const secrets = { async encryptSecret(value) { protectedValues.push(value); return "encrypted"; } };
  const validation = load(security, { "./auth": auth, "./secrets": secrets });
  const store = load(fields, { "./auth": auth, "./enterprise-api-security": validation,
    "./business-field-types": load(types, {}), "node:util": { isDeepStrictEqual } });
  const db = { async transaction(fn) {
    checks.push("transaction");
    const pending = [];
    const result = await fn({ prepare(sql) { return { bind(...args) {
      if (/FROM companies/.test(sql)) return { first: async () => ({ id: 5 }) };
      if (/INSERT INTO migration_projects/.test(sql)) return { first: async () => {
        pending.push(["project", ...args]); return { id: args[0], status: "draft", revision: 1 };
      } };
      if (/FROM custom_field_definitions/.test(sql)) return { all: async () => {
        checks.push(args); return { results: definitions };
      } };
      if (/INSERT INTO business_field_values/.test(sql)) return { run: async () => pending.push(["fields", ...args]) };
      if (/INSERT INTO audit_logs/.test(sql)) return { run: async () => pending.push(["audit", ...args]) };
      assert.fail(sql);
    } }; } });
    writes.push(...pending);
    return result;
  } };
  const api = load(route, {
    "../../../../db/runtime": { createId: () => projectId, ensureDatabase: async () => db,
      jsonError(error) { if (!error.status) throw error; return Response.json({ code: error.code }, { status: error.status }); } },
    "../../../../lib/business-fields": store, "../../../../lib/auth": auth, "../../../../lib/secrets": secrets,
    "../../../../lib/enterprise-api-security": validation, "../../../../lib/data-import-limits.js": limits,
  });
  const response = await api.POST(new Request("http://localhost/api/migrations/projects", { method: "POST",
    body: JSON.stringify({ companyId: 5, name: "试迁移", moduleTypes: ["products"], businessFields }) }));
  return { status: response.status, body: await response.json(), checks, writes, protectedValues };
}

test("manual migration project fields are protected under the generated string ID, outside project summary and audit", async () => {
  const value = { contact_note: "模拟资料" };
  const r = await create(value);
  assert.equal(r.status, 201);
  assert.equal(r.body.project.id, projectId);
  assert.deepEqual(r.checks, ["origin", [5, "migrations.create"], "transaction", [5, "migration_project"]]);
  assert.deepEqual(r.writes.map(row => row[0]), ["project", "fields", "audit"]);
  assert.deepEqual(r.writes[1].slice(1, 4), [5, "migration_project", projectId]);
  assert.deepEqual(JSON.parse(r.writes[0].at(-1)), { requestedModuleTypes: ["products"] });
  assert.deepEqual(r.protectedValues, [JSON.stringify(value)]);
  assert.doesNotMatch(JSON.stringify([r.writes, r.body]), /模拟资料|contact_note/);
});

test("migration project fields are permission gated, validated atomically and optional without definitions", async () => {
  const denied = await create({}, { allowed: false });
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.checks, ["origin", [5, "migrations.create"]]);
  for (const [input, code] of [[undefined, "required_custom_field_missing"], [{ wrong: true }, "unknown_custom_fields"]]) {
    const r = await create(input);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, code);
    assert.deepEqual(r.writes, []);
  }
  const legacy = await create(undefined, { definitions: [] });
  assert.equal(legacy.status, 201);
  assert.deepEqual(legacy.writes.map(row => row[0]), ["project", "audit"]);
});
