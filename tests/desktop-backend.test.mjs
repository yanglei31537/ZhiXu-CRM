import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { desktopServerUrl, desktopTrustedOrigins, probeDesktopHealth, verifyExistingDatabase, ensureBackend } from "../desktop/backend.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const healthy = { status: "ok", service: "zhixu-enterprise-management" };

async function localServer(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}

test("desktop server accepts only explicit local HTTP roots and normalizes localhost", () => {
  assert.equal(desktopServerUrl().origin, "http://127.0.0.1:3001");
  assert.equal(desktopServerUrl("http://localhost:3005/").origin, "http://127.0.0.1:3005");
  for (const value of ["https://localhost:3001", "http://example.com:3001", "http://127.0.0.1", "http://u:p@127.0.0.1:3001", "http://127.0.0.1:3001/?token=x", "http://127.0.0.1:3001/#x", "http://127.0.0.1:3001/path", "not a url"]) {
    assert.throws(() => desktopServerUrl(value), error => error.name === "DesktopBackendError");
  }
});

test("desktop CSRF origins include both exact loopback names at the actual port", () => {
  const origins = desktopTrustedOrigins("http://127.0.0.1:3001", "http://localhost:3000").split(",");
  assert.deepEqual(origins, ["http://localhost:3000", "http://127.0.0.1:3001", "http://localhost:3001"]);
  assert.equal(new Set(desktopTrustedOrigins("http://localhost:3001", origins.join(",")).split(",")).size, 3);
  assert.deepEqual(desktopTrustedOrigins("http://localhost:3017").split(","), ["http://127.0.0.1:3017", "http://localhost:3017"]);
  for (const value of ["http://outside.invalid:3001", "http://localhost.attacker.invalid:3001", "http://127.0.0.1:3001/?origin=*"]) {
    assert.throws(() => desktopTrustedOrigins(value), error => error.name === "DesktopBackendError");
  }
});

test("desktop origin completion is restricted to the development environment", async () => {
  const source = await readFile(path.join(repo, "desktop", "backend.mjs"), "utf8");
  assert.match(source, /if \(config\.env\.APP_ENV === "development"\)\s*\{\s*config\.env\.AUTH_TRUSTED_ORIGINS = desktopTrustedOrigins\(url\.origin, config\.env\.AUTH_TRUSTED_ORIGINS\);\s*\}/);
});

test("health probe uses only /api/health and verifies exact product identity", async () => {
  const paths = [];
  const server = await localServer((request, response) => { paths.push(request.url); response.end(JSON.stringify(healthy)); });
  try { assert.deepEqual(await probeDesktopHealth(server.url), { ready: true, reachable: true }); assert.deepEqual(paths, ["/api/health"]); }
  finally { await server.close(); }
});

test("an open port is not readiness: wrong product, wrong status, malformed body are rejected", async () => {
  for (const value of [{ ...healthy, service: "another-app" }, { ...healthy, status: "failed" }, "not json"]) {
    const server = await localServer((_request, response) => response.end(typeof value === "string" ? value : JSON.stringify(value)));
    try { assert.deepEqual(await probeDesktopHealth(server.url), { ready: false, reachable: true }); }
    finally { await server.close(); }
  }
});

test("health redirects are not followed and oversized bodies are bounded", async () => {
  let hits = 0;
  const server = await localServer((_request, response) => { hits++; response.writeHead(302, { Location: "/api/ready" }); response.end(JSON.stringify(healthy)); });
  try { assert.equal((await probeDesktopHealth(server.url)).ready, false); assert.equal(hits, 1); }
  finally { await server.close(); }
  const large = await localServer((_request, response) => response.end("x".repeat(20_000)));
  try { assert.equal((await probeDesktopHealth(large.url)).ready, false); }
  finally { await large.close(); }
});

test("unresponsive health request terminates within its budget", async () => {
  const server = await localServer(() => {});
  try {
    const start = Date.now();
    assert.deepEqual(await probeDesktopHealth(server.url, 50), { ready: false, reachable: false });
    assert.ok(Date.now() - start < 1000);
  } finally { await server.close(); }
});

async function fakeDatabase(overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "zhixu-desktop-backend-test-"));
  const sql = "-- isolated migration fixture\nSELECT 1;\n";
  const hash = createHash("sha256").update(sql).digest("hex");
  const state = { queries: [], ended: false, released: false, applied: [{ hash, created_at: "1000" }], core: { company_ready: true, administrator_ready: true }, pending: false, extractionPending: false, ...overrides };
  globalThis.__zhixuDesktopFakeDatabase = state;
  await mkdir(path.join(root, "node_modules", "pg"), { recursive: true });
  await mkdir(path.join(root, "drizzle-postgres", "meta"), { recursive: true });
  await writeFile(path.join(root, "package.json"), '{"type":"module"}');
  await writeFile(path.join(root, "drizzle-postgres", "0000_test.sql"), sql);
  await writeFile(path.join(root, "drizzle-postgres", "meta", "_journal.json"), JSON.stringify({ entries: [{ tag: "0000_test", when: 1000 }] }));
  await writeFile(path.join(root, "node_modules", "pg", "index.js"), `module.exports.Pool = class {
    on() {} async end() { globalThis.__zhixuDesktopFakeDatabase.ended=true; }
    async connect() { const state=globalThis.__zhixuDesktopFakeDatabase; return {
      release(){state.released=true;}, async query(sql){state.queries.push(sql);
        if(sql.startsWith('BEGIN')||sql==='COMMIT'||sql==='ROLLBACK')return{rows:[]};
        if(sql.includes('to_regclass'))return{rows:[{relation:state.missingTable?null:'drizzle.__drizzle_migrations'}]};
        if(sql.includes('SELECT hash,created_at'))return{rows:state.applied};
        if(sql.includes(' AS company_ready'))return{rows:[state.core]};
        if(sql.includes('pg_input_is_valid'))return{rows:[{pending:state.extractionPending}]};
        if(sql.includes('bank_account_encrypted'))return{rows:[{pending:state.pending}]};
        throw Error('Unexpected preflight SQL');
      }
    }; }
  };`);
  return { root, state, dispose: async () => { delete globalThis.__zhixuDesktopFakeDatabase; await rm(root, { recursive: true, force: true }); } };
}

test("preflight transaction is READ ONLY and only inspects an already initialized database", async () => {
  const fixture = await fakeDatabase();
  try {
    assert.deepEqual(await verifyExistingDatabase(fixture.root, { env: { DATABASE_URL: "postgres://isolated:unused@127.0.0.1:65430/test" } }), { migrationCount: 1 });
    assert.equal(fixture.state.queries[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    assert.equal(fixture.state.queries.at(-1), "COMMIT");
    const bootstrap = fixture.state.queries.find(sql => sql.includes("AS company_ready"));
    assert.match(bootstrap, /NOT EXISTS\(SELECT 1 FROM companies c WHERE NOT EXISTS/);
    assert.doesNotMatch(bootstrap, /tax_number/);
    assert.ok(fixture.state.queries.every(sql => /^(?:BEGIN|SELECT|COMMIT)/.test(sql)));
    assert.equal(fixture.state.ended, true); assert.equal(fixture.state.released, true);
  } finally { await fixture.dispose(); }
});

test("missing/mismatched migration or bootstrap data fails closed, rolls back, and does not repair", async () => {
  for (const [override, code] of [
    [{ missingTable: true }, "database_not_initialized"],
    [{ applied: [] }, "database_version_mismatch"],
    [{ applied: [{ hash: "altered", created_at: "1000" }] }, "database_version_mismatch"],
    [{ core: { company_ready: false, administrator_ready: true } }, "database_bootstrap_required"],
    [{ core: { company_ready: true, administrator_ready: false } }, "database_bootstrap_required"],
    [{ pending: true }, "database_legacy_update_required"],
    [{ extractionPending: true }, "database_legacy_update_required"],
  ]) {
    const fixture = await fakeDatabase(override);
    try {
      await assert.rejects(verifyExistingDatabase(fixture.root, { env: { DATABASE_URL: "postgres://isolated:unused@127.0.0.1:65430/test" } }), error => error.code === code);
      assert.equal(fixture.state.queries.at(-1), "ROLLBACK");
      assert.ok(fixture.state.queries.every(sql => /^(?:BEGIN|SELECT|ROLLBACK)/.test(sql)));
      assert.equal(fixture.state.ended, true);
    } finally { await fixture.dispose(); }
  }
});

test("healthy server with missing project config is not silently accepted as database readiness", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "zhixu-desktop-empty-test-"));
  const server = await localServer((_request, response) => response.end(JSON.stringify(healthy)));
  try { await assert.rejects(ensureBackend({ projectRoot: root, serverUrl: server.url }), error => error.code === "configuration_missing"); }
  finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

test("backend never invokes old initialization or readiness entry points and only stops owned Next explicitly", async () => {
  const source = await readFile(path.join(repo, "desktop", "backend.mjs"), "utf8");
  assert.doesNotMatch(source, /spawn\([^\n]*(?:initdb|createdb|Start-Local-Development|Initialize-Local-DevDatabase)/);
  assert.doesNotMatch(source, /new URL\("\/api\/ready"/);
  assert.match(source, /stopOwnedNext = false/);
  assert.match(source, /if \(!stopOwnedNext \|\| !child \|\| child.exitCode !== null/);
  assert.match(source, /detached: true, windowsHide: true/);
  assert.doesNotMatch(source, /\["stop".*pg_ctl|"\/F"/);
});

test("double-click launchers are ASCII, local-only and clear inherited Electron-as-Node flags", async () => {
  const ps = await readFile(path.join(repo, "scripts", "Start-Desktop.ps1"), "utf8");
  const cmd = await readFile(path.join(repo, "Start-ZhiXu-Desktop.cmd"), "utf8");
  assert.ok([...ps + cmd].every(character => character.charCodeAt(0) < 128));
  assert.match(cmd, /%~dp0scripts\\Start-Desktop\.ps1/);
  assert.match(ps, /Remove-Item Env:ELECTRON_RUN_AS_NODE/);
  assert.match(ps, /Remove-Item Env:NODE_OPTIONS/);
  assert.match(ps, /Start-Process -FilePath \$electronPath.*-WindowStyle Hidden/);
  assert.doesNotMatch(ps + cmd, /npm install|npx |Invoke-WebRequest|Start-Process[^\n]*https?:|\-Verb RunAs/);
});
