import "../scripts/validation-typescript-loader.mjs";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { randomBytes } from "node:crypto";

// Exercise both POST handlers and the production CSV validator with a synthetic session
// and an in-memory SQL recorder. A database connection is never created.
const previousKey = process.env.DATA_ENCRYPTION_KEY;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
const testAuth = {
  user: { id: 10, displayName: "demo" }, session: { tokenHash: "test-only" },
  permissions: ["customers.read", "customers.write", "company.read"],
};
const statements = [];
const accesses = [];
const db = {
  prepare(sql) {
    return { bind(...values) {
      statements.push({ sql, values });
      return {
        all: async () => ({ results: [] }),
        first: async () => sql.includes("next_code FROM customers") ? { next_code: 10001 } : { id: 555 },
        run: async () => ({}),
      };
    } };
  },
  async transaction(callback) {
    statements.push({ sql: "BEGIN" });
    const result = await callback(db);
    statements.push({ sql: "COMMIT" });
    return result;
  },
};
globalThis.stubCustomerImporter = { db, accesses, testAuth };
const hooks = registerHooks({
  load(url, context, nextLoad) {
    const mock = source => ({ format: "module", source, shortCircuit: true });
    if (url.endsWith("/db/runtime.ts")) return mock('export const ensureDatabase=async()=>globalThis.stubCustomerImporter.db; export const createId=prefix=>prefix+"-test"; export const jsonError=err=>Response.json({error:err.message},{status:err.status||500});');
    if (url.endsWith("/lib/auth.ts")) return mock(
      'export class AuthError extends Error { constructor(msg,status) { super(msg); this.status=status; } }' +
      'export function requireMutationOrigin(req) { if(req.headers.get("origin")!=="https://crm.test") throw new AuthError("origin",403); }' +
      'export async function requireCompanyPermission(req, company, perm) { const s=globalThis.stubCustomerImporter; s.accesses.push([company,perm]); if (!s.testAuth.permissions.includes(perm)) throw new AuthError("forbidden",403); return s.testAuth; }'
    );
    return nextLoad(url, context);
  },
});
const { POST } = await import("../app/api/assistant/customers/route.ts");
hooks.deregister();
after(() => {
  delete globalThis.stubCustomerImporter;
  if (previousKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
  else process.env.DATA_ENCRYPTION_KEY = previousKey;
});

const contents = "客户名称,联系人,银行账号\n测试客户甲,甲,0000000000000051";
function post(action, headers = {}, body = contents) {
  return POST(new Request("https://crm.test/api/assistant/customers?companyId=7&format=csv&action=" + action,
    { method: "POST", headers: { Origin: "https://crm.test", ...headers }, body }));
}

test("rejected requests only log attempts by authenticated members", async () => {
  assert.equal((await post("preview", { Origin: "https://other.test" })).status, 403);
  const permissions = testAuth.permissions;
  try {
    testAuth.permissions = ["customers.write", "company.read"];
    assert.equal((await post("preview")).status, 403);
    testAuth.permissions = ["customers.read", "company.read"];
    assert.equal((await post("preview")).status, 403);
  } finally { testAuth.permissions = permissions; }
  assert.equal((await post("preview", {}, new Uint8Array(2 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await post("commit")).status, 400);
  assert.equal(statements.length, 4);
  assert.deepEqual(statements.map(({sql,values}) => {
    assert.match(sql,/^INSERT INTO audit_logs/);
    assert.equal(values[0],7); assert.equal(values.at(-1),10);
    return JSON.parse(values[3]).status;
  }), ["denied","denied","failed","failed"]);
  statements.length = 0;
});

test("preview is read-only; confirmation delegates to the existing transactional and audited customer import", async () => {
  const response = await post("preview");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const preview = await response.json();
  assert.ok(preview.reviewToken);
  assert.equal(statements.length, 2);
  assert.match(statements[0].sql, /^SELECT/);
  assert.equal(statements[1].values[1],"ai_import_preview");
  assert.deepEqual(JSON.parse(statements[1].values[3]), {status:"completed",rowCount:1,errorCount:0});
  const headers = { "x-import-mapping": preview.mapping.join(","), "x-import-review": preview.reviewToken };
  assert.equal((await post("commit", headers, contents + "0")).status, 422);
  assert.equal(statements.some(entry => entry.sql === "BEGIN"), false);
  accesses.length = 0;
  const committed = await post("commit", headers);
  assert.equal(committed.status, 201);
  const receipt = await committed.json();
  assert.deepEqual(receipt, { importId: "CIMP-test", importedCount: 1, firstCode: "KH-10001", lastCode: "KH-10001", needsUpdate: 1 });
  assert.deepEqual(accesses, [[7, "company.read"], [7, "customers.write"], [7, "customers.write"]]);
  assert.equal(statements.filter(entry => entry.sql === "COMMIT").length, 1);
  assert.ok(statements.some(entry => entry.sql.includes("pg_advisory_xact_lock")));
  const audits = statements.filter(entry => entry.sql.includes("INSERT INTO audit_logs"));
  assert.equal(audits.length, 4);
  assert.equal(audits[1].values[1], "ai_import_commit");
  assert.equal(JSON.parse(audits[1].values[3]).status, "failed");
  assert.equal(audits[3].values[3],"bulk_import");
  for (const entry of audits.slice(2)) assert.equal(JSON.parse(entry.values.at(-1)).source,"ai_assistant");
  assert.doesNotMatch(JSON.stringify(audits), /0000000000000051|测试客户甲|test-only/);
  assert.match(statements.find(entry => entry.sql.includes("INSERT INTO customer_tax_profiles")).values.at(-1), /^v1:/);
  assert.doesNotMatch(JSON.stringify(statements), /0000000000000051/);
});
