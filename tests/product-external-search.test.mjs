import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const security = await import("../lib/enterprise-api-security.ts");
const mutations = await import("../lib/product-mutations.ts");
const source = await readFile(new URL("../app/api/products/route.ts", import.meta.url), "utf8");
const script = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const terms = String.raw`ERP_10%\A`;
const pattern = String.raw`%ERP\_10\%\\A%`;

// Exercise GET with the real parameter translation and a recording driver.
// The tests inspect both SQL predicates and the separate page-only hydration.
async function request(params, permissions = ["products.read"], found = false) {
  const calls = [];
  const db = new PostgresDatabase({
    async query(sql, values) {
      calls.push({ sql: sql.replace(/\s+/g, " "), values });
      if (!found) return { rows: [] };
      if (sql.startsWith("SELECT COUNT(*)")) return { rows: [{ total: "1" }] };
      if (sql.startsWith("SELECT p.id")) return { rows: [{ id: 88, company_id: 19, code: "P-88", name: "样品", status: "active", custom_values: {} }] };
      if (sql.startsWith("SELECT id,product_id,source_system,external_code")) {
        return { rows: ["旧系统甲", "旧系统乙"].map((source_system, i) => ({ id: 3 + i, product_id: 88, source_system, external_code: terms + (i || "") })) };
      }
      throw Error("Unexpected SQL");
    },
  });
  const exports = {};
  vm.runInNewContext(script, { exports, Request, Response, URL, require(name) {
    if (name.endsWith("/db/runtime")) return { ensureDatabase: async () => db, jsonError: e => Response.json({ error: e.message }, { status: e.status ?? 500 }) };
    if (name.endsWith("/lib/auth")) return { requireCompanyPermission: async (_r, company, permission) => {
      assert.equal(company, 19);
      if (!permissions.includes(permission)) throw Object.assign(new Error("denied"), { status: 403 });
      return { permissions };
    } };
    if (name.endsWith("/lib/enterprise-api-security")) return security;
    if (name.endsWith("/lib/product-mutations")) return mutations;
    if (name.endsWith("/lib/secrets")) return {};
    throw Error("Unexpected import: " + name);
  } });
  const query = new URLSearchParams({ companyId: "19", entity: "products", ...params });
  const response = await exports.GET(new Request("http://localhost/api/products?" + query));
  return { status: response.status, body: await response.json(), calls };
}

test("the count and page both look up tenant-scoped external codes before pagination without joining multiple hits", async () => {
  const { status, body, calls } = await request({ q: terms, pageSize: "1" }, ["products.read"], true);
  assert.equal(status, 200);
  assert.equal(calls.length, 3);
  const [count, page, hydrate] = calls;
  assert.match(count.sql, /^SELECT COUNT\(\*\) AS total FROM products p/);
  const predicate = sql => sql.slice(sql.indexOf("WHERE p.company_id")).split(" ORDER BY ")[0];
  assert.equal(predicate(count.sql), predicate(page.sql));
  for (const { sql } of [count, page]) {
    assert.match(sql, /WHERE p\.company_id=\$1 AND p\.status!='archived'/);
    assert.match(sql, /OR p\.id IN \(SELECT e\.product_id FROM product_external_codes e WHERE e\.company_id=\$9 AND e\.external_code ILIKE \$10/);
    assert.doesNotMatch(sql, /JOIN product_external_codes|JOIN suppliers|s\.name ILIKE/);
    assert.equal(sql.split("ESCAPE E'\\\\'").length - 1, 8);
    assert.ok(!sql.includes(terms));
  }
  const expected = [19, ...Array(7).fill(pattern), 19, pattern];
  assert.deepEqual(count.values, expected);
  assert.deepEqual(page.values, [...expected, 1, 0]);
  assert.match(page.sql, /ORDER BY p.code,p.id LIMIT \$11 OFFSET \$12$/);
  assert.match(hydrate.sql, /FROM product_external_codes WHERE company_id=\$1 AND product_id IN \(\$2\)/);
  assert.deepEqual(hydrate.values, [19, 88]);
  assert.equal(body.pagination.total, 1);
  assert.equal(body.pagination.q, terms);
  assert.equal(body.products.length, 1);
  assert.equal(body.products[0].externalCodes.length, 2);
});

test("supplier-name matching requires permission and its bindings keep the external company scope and page offset", async () => {
  const { status, calls } = await request({ q: terms, page: "3", pageSize: "25", includeArchived: "1" }, ["products.read", "suppliers.read"]);
  assert.equal(status, 200);
  assert.equal(calls.length, 2);
  for (const { sql } of calls) {
    assert.match(sql, /s\.name ILIKE \$9/);
    assert.match(sql, /e\.company_id=\$10 AND e\.external_code ILIKE \$11/);
    assert.doesNotMatch(sql, /status!='archived'/);
  }
  assert.deepEqual(calls[1].values, [19, ...Array(8).fill(pattern), 19, pattern, 25, 50]);
  const denied = await request({ q: terms }, ["suppliers.read"]);
  assert.equal(denied.status, 403);
  assert.equal(denied.calls.length, 0);
});

test("no keyword skips membership scans; full 160-character external codes are searchable", async () => {
  const noSearch = await request({ q: "  " });
  assert.equal(noSearch.status, 200);
  assert.deepEqual(noSearch.calls[1].values, [19, 100, 0]);
  for (const { sql } of noSearch.calls) assert.doesNotMatch(sql, /ILIKE|product_external_codes/);
  assert.equal((await request({ q: "A".repeat(160) })).status, 200);
  const tooLong = await request({ q: "A".repeat(161) });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.calls.length, 0);
});

test("supplier listings also treat %, _ and backslash literally without querying product metadata", async () => {
  const { status, calls } = await request({ entity: "suppliers", q: terms }, ["suppliers.read"]);
  assert.equal(status, 200);
  assert.equal(calls.length, 2);
  for (const { sql, values } of calls) {
    assert.doesNotMatch(sql, /product_external_codes/);
    assert.equal(sql.split("ESCAPE E'\\\\'").length - 1, 7);
    assert.deepEqual(values.slice(0, 8), [19, ...Array(7).fill(pattern)]);
  }
});
