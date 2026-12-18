import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { isLocalDesktopRuntime } from "../lib/local-desktop-mode.ts";

const base = new URL("../app/api/maintenance/", import.meta.url);
const desktop = { APP_ENV: "production", ZHIXU_LOCAL_DESKTOP: "1", HOSTNAME: "127.0.0.1" };
const endpoints = [
  ["GET", "", "maintenance.read", "collectMaintenanceOverview"],
  ["POST", "", "maintenance.run", "reserveMaintenanceScan"],
  ["GET", "actions", "maintenance.read", "listMaintenancePlans"],
  ["POST", "actions/prepare", "maintenance.execute", "collectMaintenanceOverview", { action: "dns.flush" }],
  ["POST", "actions/one-click/prepare", "maintenance.execute", "getMaintenanceBrokerStatus"],
  ["POST", "actions/execute", "maintenance.execute", "collectMaintenanceOverview",
    { planId: "plan", confirmation: "确认", idempotencyKey: "nonce" }],
];

// Run the actual handlers with only in-memory request, authorization and host doubles.
async function load(file, dependencies) {
  const url = new URL(file, base);
  const { outputText } = ts.transpileModule(await readFile(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  function require(specifier) {
    const key = new URL(specifier, url).href;
    assert.ok(dependencies.has(key), `Unexpected dependency: ${specifier}`);
    return dependencies.get(key);
  }
  vm.runInNewContext(outputText, { exports, require, URL, Response });
  return exports;
}

for (const [method, suffix, permission, firstHostCall, fields] of endpoints) {
  test(`${method} /api/maintenance/${suffix} respects access checks and only reaches host services outside the local edition`, async () => {
    const events = [];
    let environment = desktop, deny = "";
    function check(step) {
      events.push(step);
      if (deny === step) throw new Error("access denied");
    }
    const host = new Proxy({}, {
      get(_, key) {
        if (key === "isMaintenanceAction") return action => action === "dns.flush";
        return () => { events.push(key); throw new Error("host reached"); };
      },
    });
    const dependencies = new Map([
      ["../../../lib/local-desktop-mode", { isLocalDesktopRuntime: () => isLocalDesktopRuntime(environment) }],
      ["../../../lib/auth", {
        requireMutationOrigin() { check("origin"); },
        requireCompanyPermission(_, companyId, requested) {
          assert.equal(companyId, 7);
          check(requested);
          return { user: { id: 2 } };
        },
      }],
      ["../../../lib/maintenance-agent", host],
      ["../../../lib/maintenance-actions", host],
      ["../../../db/runtime", { jsonError(error) { throw error; }, ensureDatabase: host.ensureDatabase }],
    ].map(([file, mod]) => [new URL(file, base).href, mod]));
    dependencies.set(new URL("actions/server-mode", base).href, await load("actions/server-mode.ts", dependencies));
    const route = await load(suffix ? `${suffix}/route.ts` : "route.ts", dependencies);
    const call = () => route[method](new Request(`https://example.invalid/api/maintenance/${suffix}?companyId=7`, {
      method, body: method === "POST" ? JSON.stringify({ companyId: 7, ...fields }) : undefined,
    }));
    const required = method === "GET" ? [permission] : ["origin", permission];
    for (const step of required) {
      deny = step;
      await assert.rejects(call, /access denied/);
      assert.deepEqual(events.splice(0), required.slice(0, required.indexOf(step) + 1));
    }
    deny = "";
    const response = await call();
    assert.equal(response.status, 409);
    assert.match(response.headers.get("Cache-Control"), /no-store/);
    const payload = await response.json();
    assert.equal(payload.code, "local_maintenance_only");
    assert.match(payload.error, /独立版.*本机维护/);
    assert.deepEqual(events.splice(0), required);

    environment = { ...desktop, ZHIXU_LOCAL_DESKTOP: "0" };
    await assert.rejects(call, /host reached/);
    assert.deepEqual(events, [...required, firstHostCall]);
  });
}
