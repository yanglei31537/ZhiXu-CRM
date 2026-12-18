import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../lib/local-maintenance.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const storagePath = "C:/fake-private-path";
const counts = { customers: 12, products: 150000, orders: 0, pendingReviews: 6, customersToReview: 3 };
const fault = async () => { throw new Error("do not return private database or path information"); };
const stalled = () => new Promise(() => {});

function fixture(overrides = {}) {
  const events = [], statements = [], delays = [];
  const db = {
    prepare(sql) {
      const call = { sql, args: [] };
      statements.push(call);
      return {
        bind(...args) { call.args = args; return this; },
        async first() {
          if (sql.includes("server_version")) return { version: "17.10 (private build)" };
          if (sql.includes("pg_database_size")) return overrides.size ? overrides.size() : { bytes: "8589934592" };
          return overrides.counts ? overrides.counts() : { ...counts, orders: "0", secret: "private" };
        },
      };
    },
  };
  const mocks = {
    "../db/runtime": { ensureDatabase: overrides.ensure ?? (async () => db) },
    "node:fs": { constants: { W_OK: 2 } },
    "node:fs/promises": {
      access: overrides.access ?? (async (...args) => { events.push(["access", ...args]); }),
      statfs: overrides.statfs ?? (async path => { events.push(["statfs", path]); return { bavail: 4, bfree: 8, bsize: 4096 }; }),
    },
  };
  const exports = {};
  vm.runInNewContext(code, {
    exports, process: { env: { LOCAL_STORAGE_PATH: overrides.root ?? storagePath } },
    require(name) { assert.ok(Object.hasOwn(mocks, name), name); return mocks[name]; },
    performance, clearTimeout,
    setTimeout(fn, ms) { delays.push(ms); return setTimeout(fn, 5); },
  });
  return { statements, delays, events, collect: async (id = 27) => JSON.parse(JSON.stringify(await exports.collectLocalMaintenance(id))) };
}

test("local checks only read current database and bind each company predicate", async () => {
  const { statements, events, collect } = fixture();
  const result = await collect();
  assert.equal(new Date(result.checkedAt).toISOString(), result.checkedAt);
  assert.equal(result.db.ok, true);
  assert.equal(result.db.version, "17.10");
  assert.equal(result.db.bytes, 8589934592);
  assert.ok(Number.isSafeInteger(result.db.latencyMs) && result.db.latencyMs >= 0);
  assert.deepEqual(result.company, counts);
  assert.deepEqual(result.storage, { writable: true, freeBytes: 16384 });
  assert.deepEqual(events, [["access", storagePath, 2], ["statfs", storagePath]]);
  assert.doesNotMatch(JSON.stringify(result), /private|secret/);
  assert.equal(statements.length, 3);
  for (const { sql } of statements) {
    assert.match(sql, /^SELECT /i);
    assert.doesNotMatch(sql, /;|\b(?:INSERT|UPDATE|DELETE|ALTER|SET|COPY|CREATE|DROP|TRUNCATE)\b/i);
  }
  assert.ok(statements.some(s => s.sql.includes("pg_database_size(current_database())")));
  const stats = statements.find(s => s.args.length > 0);
  assert.deepEqual(stats.args, [27, 27, 27, 27]);
  for (const table of ["products", "orders", "review_tasks", "customers"]) {
    assert.ok(stats.sql.includes("FROM " + table + " WHERE company_id=?"));
  }
  assert.match(stats.sql, /status='needs_update'/);
  assert.match(stats.sql, /status='pending'/);
  assert.equal(stats.sql.match(/status!='archived'/g).length, 2);
});

test("timeouts remain local to the failed metric and never substitute zero for an unknown count", async () => {
  const { collect, delays } = fixture({ counts: stalled, size: fault, statfs: fault });
  const result = await collect();
  assert.equal(result.db.ok, true);
  assert.equal(result.db.bytes, null);
  assert.equal(result.company, null);
  assert.deepEqual(result.storage, { writable: true, freeBytes: null });
  assert.ok(delays.every(ms => ms > 0 && ms <= 3000));
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const malformed = await fixture({ counts: async () => ({ ...counts, orders: null }) }).collect();
  assert.equal(malformed.company, null);
});

test("stalled database initialization does not prevent storage diagnosis or start late queries", async () => {
  const denied = async () => { throw Object.assign(new Error("private"), { code: "EACCES" }); };
  const { collect, statements } = fixture({ ensure: stalled, access: denied });
  const result = await collect();
  assert.deepEqual(result.db, { ok: false, version: null, latencyMs: null, bytes: null });
  assert.equal(result.company, null);
  assert.deepEqual(result.storage, { writable: false, freeBytes: 16384 });
  assert.deepEqual(statements, []);
});

test("no fallback path, network share, or unscoped company query", async () => {
  for (const root of ["", "//fileserver/data", "\\\\fileserver\\data"]) {
    const { collect, events } = fixture({ root });
    assert.deepEqual((await collect()).storage, { writable: null, freeBytes: null });
    assert.deepEqual(events, []);
  }
  const { collect, events, statements } = fixture();
  await assert.rejects(collect(0), /公司编号无效/);
  await assert.rejects(collect(1.5), /公司编号无效/);
  assert.deepEqual(events, []);
  assert.deepEqual(statements, []);
});
