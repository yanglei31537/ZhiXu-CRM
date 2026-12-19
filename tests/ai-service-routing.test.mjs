import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { isAiRouting, readAiRoutes, resolveAiService } from "../lib/ai-service-routing.ts";
import { aiServiceTemplate, readServiceConfigFile } from "../lib/service-config-input.ts";

function file(value, name = "settings.json") {
  const bytes = typeof value === "string" || value instanceof Uint8Array ? value : JSON.stringify(value);
  return new File([bytes], name, { type: "application/json" });
}

test("JSON template and legacy file service import as local, inactive drafts", async () => {
  const template = await readServiceConfigFile(file("\uFEFF" + JSON.stringify(aiServiceTemplate, null, 2), "MODEL.JSON"));
  assert.deepEqual(template, { ...aiServiceTemplate, apiKey: "", enabled: false });
  const draft = await readServiceConfigFile(file({
    name: " 文件识别 ", provider: "custom", protocol: "multipart_json", baseUrl: "https://recognize.example.com/api/",
  }));
  assert.equal(draft.name, "文件识别");
  assert.equal(draft.baseUrl, "https://recognize.example.com/api");
  assert.equal(draft.model, "");
  assert.equal(draft.enabled, false);
  assert.equal(draft.timeoutSeconds, 60);
  assert.equal(draft.maxRetries, 1);
});

test("JSON import rejects wrong file types, invalid UTF-8 and oversized files before decoding", async () => {
  await assert.rejects(readServiceConfigFile(file(aiServiceTemplate, "settings.json.txt")));
  await assert.rejects(readServiceConfigFile(file(new Uint8Array([0xff, 0xfe]))), /UTF-8/);
  await assert.rejects(readServiceConfigFile(file("")));
  let read = false;
  await assert.rejects(readServiceConfigFile({ name: "settings.json", size: 32769, arrayBuffer() { read = true; } }), /32 KB/);
  assert.equal(read, false);
});

test("no unknown, duplicate, nested, or unsafe fields, and no file contents in parser errors", async () => {
  const template = JSON.stringify(aiServiceTemplate);
  const invalid = [
    "[]", "null", "false", '{"apiKey":"never-echo",',
    template.replace("{", '{"__proto__":{"polluted":true},'),
    template.replace("{", '{"construct\\u006fr":{},'),
    template.replace("{", '{"\\u006eame":"duplicate",'),
    ...[{ enabled: true }, { companyId: 1 }, { revision: 2 }, { id: 2 }, { defaultId: 2 },
      { provider: "other" }, { protocol: "arbitrary" }, { model: "" }, { model: ["x"] },
      { name: "test\u202etxt" }, { name: {} }, { apiKey: "secret\nheader" }, { apiKey: "******" },
      { timeoutSeconds: "10" }, { timeoutSeconds: 301 }, { maxRetries: 4 }, { maxRetries: null },
    ].map(fields => file({ ...aiServiceTemplate, ...fields })),
  ];
  for (const item of invalid) {
    await assert.rejects(readServiceConfigFile(typeof item === "string" ? file(item) : item), error => {
      assert.doesNotMatch(error.message, /never-echo|secret|duplicate|polluted/);
      return true;
    });
  }
  assert.equal(({}).polluted, undefined);
});

test("JSON addresses accept only public HTTPS without credentials, fragments or URL parameters", async () => {
  for (const baseUrl of ["http://api.example.com", "file:///config", "https://user:pass@api.example.com",
    "https://example.com/?apiKey=x", "https://example.com/#a", "https://localhost", "https://127.0.0.1",
    "https://0x7f000001", "https://[::1]", "https://[::ffff:127.0.0.1]", "https://10.0.0.1",
    "https://169.254.169.254", "https://metadata.google.internal"]) {
    await assert.rejects(readServiceConfigFile(file({ ...aiServiceTemplate, baseUrl })), /HTTPS/);
  }
});

test("route payload accepts explicit null values only, never invalid company service ids", () => {
  const route = { defaultId: 3, intakeId: 4, assistantId: null, revision: 0 };
  assert.equal(isAiRouting(route), true);
  for (const value of ["3", undefined, false, {}, 0, -1, 2.5, 2 ** 31]) {
    assert.equal(isAiRouting({ ...route, assistantId: value }), false);
  }
  assert.equal(isAiRouting({ ...route, revision: -1 }), false);
});

test("one scoped query chooses a dedicated target before checking availability, with no second provider retry", async () => {
  let queries = 0;
  let row = { id: 2, company_id: 3, protocol: "openai_compatible", model: "text-and-image" };
  const db = { prepare(sql) {
    queries++;
    assert.match(sql, /c.company_id=r.company_id/);
    assert.match(sql, /'assistant' THEN COALESCE\(r.assistant_id,r.default_id\)/);
    assert.match(sql, /'intake' THEN COALESCE\(r.intake_id,r.default_id\)/);
    assert.match(sql, /r.company_id=\?/);
    assert.match(sql, /c.enabled=1 AND c.status='active' AND c.last_test_status='success'/);
    return { bind(role, companyId) {
      assert.equal(companyId, 3);
      assert.ok(["assistant", "intake", "default"].includes(role));
      return { first: async () => row };
    } };
  } };
  assert.equal(await resolveAiService(db, 3, "assistant"), row);
  row = { ...row, company_id: 8 };
  assert.equal(await resolveAiService(db, 3, "assistant"), null);
  row = { ...row, company_id: 3, protocol: "multipart_json", model: "" };
  assert.equal(await resolveAiService(db, 3, "assistant"), null);
  assert.equal(await resolveAiService(db, 3, "default"), null);
  assert.equal(await resolveAiService(db, 3, "intake"), row);
  row = null;
  assert.equal(await resolveAiService(db, 3, "assistant"), null);
  assert.equal(await resolveAiService(db, 0, "assistant"), null);
  assert.equal(await resolveAiService(db, 3, "unknown"), null);
  assert.equal(queries, 6);
  const empty = { prepare: () => ({ bind: () => ({ first: async () => null }) }) };
  assert.deepEqual(await readAiRoutes(empty, 3), { defaultId: null, intakeId: null, assistantId: null, revision: 0 });
});

test("migration preserves legacy targets and company foreign keys and route writes require admin access and current revisions", async () => {
  const sql = await readFile(new URL("../drizzle-postgres/0068_ai_service_routes.sql", import.meta.url), "utf8");
  assert.equal((sql.match(/REFERENCES "service_configs" \("company_id","id"\)/g) ?? []).length, 3);
  assert.match(sql, /CASE WHEN "protocol"='multipart_json' THEN "id" END/);
  assert.doesNotMatch(sql, /api_key/i);
  const put = await readFile(new URL("../app/api/service-configs/routing/route.ts", import.meta.url), "utf8");
  assert.match(put, /requireMutationOrigin\(request\)/);
  assert.match(put, /requireCompanyPermission\(request, companyId, "services.write"\)/);
  assert.match(put, /company_id=\? AND service_type='vision_ai' AND enabled=1/);
  assert.match(put, /previous.revision !== revision/);
  assert.match(put, /service.revision !==/);
  assert.match(put, /INSERT INTO audit_logs/);
  assert.doesNotMatch(put, /api_key|apiKey/);
});

test("routing PUT checks permission, tenant, service protocol, test state and stale versions before any writes", async () => {
  const source = await readFile(new URL("../app/api/service-configs/routing/route.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const configs = [
    { company: 9, id: 5, revision: 3, protocol: "openai_compatible", model: "dialog", enabled: true },
    { company: 9, id: 6, revision: 2, protocol: "multipart_json", model: "", enabled: true },
    { company: 4, id: 7, revision: 1, protocol: "openai_compatible", model: "other", enabled: true },
    { company: 9, id: 8, revision: 1, protocol: "openai_compatible", model: "inactive", enabled: false },
  ];
  const writes = [];
  let authorized = false;
  let route = { default_id: 5, intake_id: null, assistant_id: null, revision: 2 };
  const tx = { prepare(sql) {
    return { bind(...args) {
      return {
        async first() {
          if (/FROM companies/.test(sql)) return { id: 9 };
          if (/FROM ai_service_routes/.test(sql)) return route;
          if (/FROM service_configs/.test(sql)) return configs.find(row => row.id === args[0] && row.company === args[1] && row.enabled);
          assert.fail(sql);
        },
        async run() {
          writes.push({ sql, args });
          if (/INTO ai_service_routes/.test(sql)) {
            route = { default_id: args[1], intake_id: args[2], assistant_id: args[3], revision: route.revision + 1 };
          }
        },
      };
    } };
  } };
  const dependencies = {
    "../../../../db/runtime": { ensureDatabase: async () => {
      assert.equal(authorized, true);
      return { transaction: callback => callback(tx) };
    } },
    "../../../../lib/auth": {
      requireMutationOrigin() {}, requireUser: async () => undefined,
      requireCompanyPermission: async (_, company, permission) => {
        assert.equal(company, 9);
        assert.equal(permission, "services.write");
        if (!authorized) throw Object.assign(new Error("denied"), { status: 403 });
        return { user: { id: 1, displayName: "fixture" } };
      },
    },
    "../../../../lib/service-configs": { serviceConfigError(error) {
      if (error.status !== 403) throw error;
      return Response.json({}, { status: 403 });
    } },
    "../../../../lib/ai-service-routing": { isAiRouting, readAiRoutes },
  };
  const exports = {};
  vm.runInNewContext(compiled, { exports, Response, require(name) { return dependencies[name]; } });
  const body = { companyId: 9, defaultId: 5, intakeId: 6, assistantId: null, revision: 2, serviceRevisions: { 5: 3, 6: 2, 7: 1, 8: 1 } };
  const put = async overrides => exports.PUT(new Request("https://crm.example.com/api/service-configs/routing",
    { method: "PUT", body: JSON.stringify({ ...body, ...overrides }) }));
  assert.equal((await put()).status, 403);
  authorized = true;
  assert.equal((await put({ revision: 1 })).status, 409);
  assert.equal((await put({ serviceRevisions: { 5: 2, 6: 2 } })).status, 409);
  assert.equal((await put({ assistantId: 6 })).status, 400);
  assert.equal((await put({ defaultId: 6 })).status, 400);
  assert.equal((await put({ intakeId: 7 })).status, 409);
  assert.equal((await put({ assistantId: 8 })).status, 409);
  assert.equal(writes.length, 0);
  const accepted = await put();
  assert.equal(accepted.status, 200);
  assert.deepEqual((await accepted.json()).routing, { defaultId: 5, intakeId: 6, assistantId: null, revision: 3 });
  assert.equal(writes.length, 2);
  assert.match(writes[1].sql, /INSERT INTO audit_logs/);
  assert.equal((await put()).status, 409);
  assert.equal(writes.length, 2);
});
