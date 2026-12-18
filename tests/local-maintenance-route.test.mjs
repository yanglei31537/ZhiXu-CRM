import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import vm from "node:vm";
import ts from "typescript";
import { isLocalDesktopRuntime } from "../lib/local-desktop-mode.ts";

const source = await readFile(new URL("../app/api/maintenance/local/route.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const company = { customers: 12, products: 89, orders: 41, pendingReviews: 5, customersToReview: 7 };
const snapshot = { db: { ok: true }, storage: { writable: true }, company };
const backups = { latest: { createdAt: "2026-01-01", verifiedAt: null, bytes: 1024, attachmentCount: 8 }, legacyCount: 2 };
const business = ["customers.read", "orders.read", "products.read", "reviews.read"];
const maintenance = ["maintenance.read", "maintenance.run", "maintenance.execute"];
const create = { companyId: 7, action: "create", confirm: true };
const verify = { ...create, action: "verify" };
const endpoint = "https://example.invalid/api/maintenance/local";

// No real process, storage, database, credentials or network are available inside the route.
function mount({ role = "owner", globalRole = "platform_admin", permissions = [...maintenance, ...business], server = false } = {}) {
  const env = {
    APP_ENV: "production", ZHIXU_LOCAL_DESKTOP: server ? "0" : "1", HOSTNAME: "127.0.0.1",
    ZHIXU_LOCAL_RESOURCES: "C:\\mock\\resources", LOCAL_STORAGE_PATH: "C:\\mock\\profile\\attachments",
    ZHIXU_LOCAL_VERSION: "test", DATABASE_URL: "postgresql://mock:fake-secret@127.0.0.1:54387/mock",
    DATA_ENCRYPTION_KEY: "fake-secret", PATH: "C:\\mock\\runtime",
  };
  const auth = { user: { id: 11, displayName: "test", globalRole }, membership: { companyId: 7, role }, permissions };
  const calls = [], audit = [], jobs = [];
  const state = { run: async () => backups, failAudit: null };
  const execFile = () => assert.fail("The route must use promisified execFile");
  execFile[promisify.custom] = async (exe, args, options) => {
    const action = args[1];
    calls.push(action);
    jobs.push({ exe, args, options });
    return { stdout: JSON.stringify(await state.run(action)) };
  };
  const db = { prepare(sql) {
    assert.match(sql, /^INSERT INTO audit_logs/);
    return { bind(companyId, userId, actor, action, type, id, detail) {
      return { async run() {
        const data = JSON.parse(detail);
        calls.push(data.status);
        if (state.failAudit === data.status) throw Error("mock audit failure");
        audit.push({ companyId, userId, actor, action, type, id, ...data });
      } };
    } };
  } };
  const denied = () => { throw Object.assign(Error("forbidden"), { status: 403 }); };
  const dependencies = {
    "node:path": { default: path.win32 },
    "node:util": { promisify },
    "node:child_process": { execFile },
    "../../../../db/runtime": {
      ensureDatabase: async () => db,
      jsonError(error, fallback) {
        if (error.status !== 403 && error.message !== "mock audit failure") throw error;
        return Response.json({ error: fallback }, { status: error.status ?? 500 });
      },
    },
    "../../../../lib/auth": {
      requireMutationOrigin(request) {
        calls.push("origin");
        if (request.headers.get("origin") !== "https://example.invalid") denied();
      },
      async requireCompanyPermission(_request, companyId, permission) {
        calls.push(permission);
        if (companyId !== auth.membership.companyId || !permissions.includes(permission)) denied();
        return auth;
      },
    },
    "../../../../lib/local-desktop-mode": { isLocalDesktopRuntime: () => isLocalDesktopRuntime(env) },
    "../../../../lib/local-maintenance": {
      async collectLocalMaintenance(companyId) { calls.push(["snapshot", companyId]); return snapshot; },
    },
  };
  const exports = {};
  let nextId = 0;
  vm.runInNewContext(outputText, {
    exports, Response, URL, process: { execPath: "mock-node", env },
    crypto: { randomUUID: () => "run-" + ++nextId },
    require(name) { assert.ok(Object.hasOwn(dependencies, name), name); return dependencies[name]; },
  });
  return {
    get: (id = 7) => exports.GET(new Request(endpoint + "?companyId=" + id)),
    post: (body, origin = "https://example.invalid") => exports.POST(new Request(endpoint, {
      method: "POST", headers: { origin }, body: typeof body === "string" ? body : JSON.stringify(body),
    })),
    audit, jobs, calls, state,
  };
}

test("server edition checks access and returns the server fallback without local work", async () => {
  const h = mount({ server: true });
  const response = await h.get();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /private, no-store/);
  assert.deepEqual(await response.json(), { mode: "server" });
  assert.equal((await h.post(create)).status, 409);
  assert.deepEqual(h.calls, ["maintenance.read", "origin"]);
  assert.equal((await mount({ server: true, permissions: [] }).get()).status, 403);
});

test("maintainers see host health only, even if the snapshot includes business data", async () => {
  const h = mount({ role: "maintainer", globalRole: "user", permissions: maintenance });
  const response = await h.get();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    mode: "local", db: snapshot.db, storage: snapshot.storage, version: "test",
    company: null, businessVisible: false, canBackup: false, busy: null, backups: null, backupError: null,
  });
  assert.deepEqual(h.calls, ["maintenance.read", ["snapshot", 7]]);
  for (const missing of business) {
    const partial = mount({ globalRole: "user", permissions: [...maintenance, ...business.filter(p => p !== missing)] });
    const data = await (await partial.get()).json();
    assert.equal(data.company, null);
    assert.equal(data.businessVisible, false);
  }
});

test("whole-machine backup needs platform and company administration plus execute permission", async () => {
  for (const config of [
    { globalRole: "user", role: "owner" }, { globalRole: "user", role: "admin" },
    { role: "maintainer" }, { permissions: ["maintenance.read", ...business] },
  ]) {
    const h = mount(config);
    const data = await (await h.get()).json();
    assert.equal(data.canBackup, false);
    assert.equal(data.backups, null);
    for (const action of [create, verify]) assert.equal((await h.post(action)).status, 403);
    assert.deepEqual(h.calls, ["maintenance.read", ["snapshot", 7], "origin", "maintenance.execute", "origin", "maintenance.execute"]);
  }
});

test("origin, exact payload, positive company ID and active company access are checked before side effects", async () => {
  const h = mount();
  assert.equal((await h.post(create, "https://foreign.invalid")).status, 403);
  assert.deepEqual(h.calls.splice(0), ["origin"]);
  for (const body of [
    "{", null, [], {}, { ...create, confirm: false }, { ...create, confirm: "true" },
    { ...create, companyId: "7" }, { ...create, companyId: 0 }, { ...create, companyId: 1.5 },
    { ...create, action: "restore" }, { ...create, path: "other" }, { ...verify, port: 6543 },
  ]) {
    assert.equal((await h.post(body)).status, 400);
    assert.deepEqual(h.calls.splice(0), ["origin"]);
  }
  assert.equal((await h.get(0)).status, 400);
  assert.equal((await h.get(8)).status, 403);
  assert.equal((await h.post({ ...create, companyId: 8 })).status, 403);
  assert.deepEqual(h.calls, ["maintenance.read", "origin", "maintenance.execute"]);
});

test("administrator status and both actions use the private runtime and paired per-action audit records", async () => {
  const h = mount({ role: "admin" });
  const status = await (await h.get()).json();
  assert.equal(status.canBackup, true);
  assert.equal(status.businessVisible, true);
  assert.deepEqual(status.company, company);
  assert.deepEqual(status.backups, backups);
  assert.equal(status.backupError, null);
  assert.deepEqual(h.calls.splice(0), ["maintenance.read", ["snapshot", 7], "status"]);
  for (const body of [create, verify]) {
    const response = await h.post(body);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { backups, logged: true });
    assert.deepEqual(h.calls.splice(0), ["origin", "maintenance.execute", "开始", body.action, "完成"]);
    const pair = h.audit.slice(-2);
    assert.deepEqual(pair, ["开始", "完成"].map(phase => ({
      companyId: 7, userId: 11, actor: "test", action: "local_backup_" + body.action,
      type: "local_backup", id: pair[0].id, status: phase,
    })));
  }
  assert.notEqual(h.audit[0].id, h.audit[2].id);
  for (const { exe, args, options } of h.jobs) {
    assert.equal(exe, "mock-node");
    assert.equal(args[0], "C:\\mock\\resources\\local-runtime\\local-backup-cli.mjs");
    assert.equal(args.length, 2);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.ZHIXU_BACKUP_PORT, "54387");
    assert.equal(options.env.ZHIXU_BACKUP_PROFILE, "C:\\mock\\profile");
    assert.doesNotMatch(JSON.stringify(options.env), /fake-secret|DATABASE_URL|DATA_ENCRYPTION_KEY/);
  }
});

test("backup errors are sanitized and audited, status failures preserve host health", async () => {
  const h = mount();
  h.state.run = async () => { throw Error("sensitive mock error"); };
  const overview = await (await h.get()).json();
  assert.deepEqual(overview.db, snapshot.db);
  assert.equal(overview.backups, null);
  assert.ok(overview.backupError);
  assert.doesNotMatch(overview.backupError, /sensitive/);
  for (const [error, code, expected] of [
    ["local_backup_busy", "local_backup_busy", 409],
    ["local_backup_checksum", "local_backup_checksum", 422],
    ["sensitive mock error", "local_backup_failed", 422],
  ]) {
    h.state.run = async () => ({ error });
    const response = await h.post(verify);
    const payload = await response.json();
    assert.equal(response.status, expected);
    assert.equal(payload.code, code);
    assert.doesNotMatch(payload.error, /sensitive/);
    const [start, failure] = h.audit.slice(-2);
    assert.equal(start.id, failure.id);
    assert.equal(failure.status, "未完成");
    assert.equal(failure.resultCode, code);
  }
  h.state.run = async () => ({ latest: null });
  assert.equal((await (await h.post(create)).json()).code, "local_backup_invalid");
});

test("audit start failure prevents execution, completion failure still reports the backup and releases the lock", async () => {
  const h = mount();
  h.state.failAudit = "开始";
  assert.equal((await h.post(create)).status, 500);
  assert.equal(h.jobs.length, 0);
  h.state.failAudit = "完成";
  assert.deepEqual(await (await h.post(create)).json(), { backups, logged: false });
  h.state.failAudit = null;
  assert.deepEqual(await (await h.post(verify)).json(), { backups, logged: true });
});

test("overlapping actions are rejected without a second audit or job", { timeout: 3000 }, async () => {
  const h = mount();
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  h.state.run = async action => {
    if (action === "create") { started.resolve(); await finish.promise; }
    return backups;
  };
  const initial = h.post(create);
  await Promise.race([started.promise, initial.then(() => { throw Error("backup never started"); })]);
  try {
    assert.equal((await h.post(verify)).status, 409);
    assert.equal((await (await h.get()).json()).busy, "create");
    assert.deepEqual(h.jobs.map(job => job.args[1]), ["create", "status"]);
    assert.equal(h.audit.length, 1);
  } finally {
    finish.resolve();
    assert.equal((await initial).status, 200);
  }
  assert.equal((await (await h.get()).json()).busy, null);
});
