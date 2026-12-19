import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { afterEach, test } from "node:test";

// No listener, account or external service. Stop accepted work at the database boundary.
const hooks = registerHooks({
  load(url, context, next) {
    if (url.endsWith("/db/runtime.ts")) {
      return { format: "module", shortCircuit: true, source: `
        export const ensureDatabase = () => globalThis.capacityTestDatabase();
        export const getRuntimeEnv = () => ({ APP_ENV: "test" });
        export const jsonError = error => Response.json({ code: error.code }, { status: error.status || 500 });
      ` };
    }
    return next(url, context);
  },
});
const { authenticateCredentials } = await import("../lib/auth.ts");
const { hashPassword } = await import("../lib/passwords.ts");
const { POST } = await import("../app/api/auth/login/route.ts");
hooks.deregister();

const rates = globalThis.__systemManagementLoginRates;
const cooldowns = globalThis.__systemManagementLoginCooldowns;
const stop = new Error("reached mock database");
const origin = "https://company.test";
const request = body => new Request(origin, {
  method: "POST", headers: { origin, "Content-Type": "application/json" }, body,
});
const admit = () => authenticateCredentials(request("{}"), "fixture", "unused", false);
afterEach(() => {
  rates.clear();
  cooldowns.clear();
  delete globalThis.capacityTestDatabase;
  assert.equal(globalThis.__systemManagementActiveLogins, 0);
});

test("a login cooldown survives a window change and expires at the promised time", async t => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  let checks = 0;
  globalThis.capacityTestDatabase = () => { checks++; throw stop; };
  const key = "no-forwarded-client-ip";
  rates.set(key, { count: 19, windowStartedAt: now - 299_000 });
  await assert.rejects(admit(), error => error === stop);
  await assert.rejects(admit(), { status: 429, code: "login_rate_limited", retryAfter: 600 });
  now += 300_000;
  await assert.rejects(admit(), { status: 429, retryAfter: 300 });
  now += 299_999;
  await assert.rejects(admit(), { status: 429, retryAfter: 1 });
  assert.equal(checks, 1);
  now++;
  await assert.rejects(admit(), error => error === stop);
  assert.equal(checks, 2);
  assert.equal(cooldowns.size, 0);
  assert.equal(rates.get(key).count, 1);
});

test("a saturated worker returns a retry hint, then releases capacity even after an error", async () => {
  const slots = Array.from({ length: 8 }, () => Promise.withResolvers());
  let calls = 0;
  globalThis.capacityTestDatabase = () => slots[calls++].promise;
  const pending = slots.map(() => assert.rejects(admit(), error => error === stop));
  try {
    await assert.rejects(admit(), { status: 429, code: "login_busy", retryAfter: 2 });
    assert.equal(calls, slots.length);
  } finally {
    for (const slot of slots) slot.reject(stop);
    await Promise.all(pending);
  }
  globalThis.capacityTestDatabase = () => { throw stop; };
  await assert.rejects(admit(), error => error === stop);
});

test("capacity bookkeeping stays bounded and preserves other active cooldowns", async () => {
  const now = Date.now();
  cooldowns.set("other", now + 60_000);
  for (let i = 0; i < 9_999; i++) rates.set(String(i), { count: 1, windowStartedAt: now });
  globalThis.capacityTestDatabase = () => { throw stop; };
  await assert.rejects(admit(), error => error === stop);
  assert.equal(rates.size + cooldowns.size, 10_000);
  assert.equal(cooldowns.get("other"), now + 60_000);
  assert.ok(!rates.has("0"));
});

test("login accepts only bounded JSON objects before handing off to the database", async () => {
  let checks = 0;
  globalThis.capacityTestDatabase = () => { checks++; throw stop; };
  const tooLarge = request(" ".repeat(8193));
  assert.equal(tooLarge.headers.get("content-length"), null);
  const announced = request("{}");
  announced.headers.set("content-length", "8193");
  const wrongType = request("{}");
  wrongType.headers.set("content-type", "text/plain");
  for (const [input, status] of [[tooLarge, 413], [announced, 413], [wrongType, 415],
    [request("null"), 400], [request("[]"), 400], [request(" ".repeat(8190) + "{}"), 401]]) {
    const response = await POST(input);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.has("Set-Cookie"), false);
  }
  assert.equal(checks, 0);
});

test("a normal first sign-in still issues one session and withholds company data until password change", async () => {
  const password = randomUUID() + "Z!";
  const account = { id: 1, username: "fixture", display_name: "Test", status: "active",
    password_hash: await hashPassword(password), must_change_password: 1, global_role: "user" };
  let sessions = 0;
  const db = {
    transaction: async work => work(db),
    prepare: sql => ({ bind: () => ({
      first: async () => { assert.match(sql, /FROM users/); return account; },
      run: async () => { if (sql.includes("INSERT INTO sessions")) sessions++; },
    }), run: async () => { assert.match(sql, /DELETE FROM sessions/); } }),
  };
  globalThis.capacityTestDatabase = () => db;
  const response = await POST(request(JSON.stringify({ identifier: account.username, password })));
  assert.equal(response.status, 200);
  assert.equal(sessions, 1);
  assert.match(response.headers.get("Set-Cookie"), /HttpOnly/);
  const result = await response.json();
  assert.equal(result.user.mustChangePassword, true);
  assert.deepEqual(result.companies, []);
  assert.equal(rates.get("no-forwarded-client-ip").count, 1);
});

test("installer, maintenance and build preflight agree on proxy resource limits", async () => {
  for (const name of ["Install-System", "Manage-System", "Build-OfflineBundle"]) {
    const text = await readFile(new URL("../deploy/windows/" + name + ".ps1", import.meta.url), "utf8");
    assert.match(text, /timeouts\s*\{\s*read_header 15s\s*read_body 5m\s*idle 90s\s*\}\s*max_header_size 64KiB/);
    assert.match(text, /request_body\s*\{\s*max_size 22MB/);
  }
});
