import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { recoveryFaultWrapper, installRecoveryPreviewFaults } from "../scripts/operation-recovery-preview-faults.mjs";

function harness(plan, environment = {}) {
  let calls = 0;
  const context = vm.createContext({ URL, Response, process: { env: { DATABASE_URL: `postgres://127.0.0.1:55432/zhixu_validation_ui_production_${"a".repeat(32)}`, ZHIXU_VALIDATION_MODE: "1", ...environment } }, originalPOST: async () => { calls++; return Response.json({ committed: true }); } });
  const code = ts.transpileModule(recoveryFaultWrapper(plan).replace("export async function", "async function"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  vm.runInContext(code, context);
  return { run: (action, port = 3002) => context.POST(new Request(`http://127.0.0.1:${port}/api/test`, { method: "POST", body: JSON.stringify({ action }), headers: { "content-type": "application/json" } })), calls: () => calls };
}
test("before fault does not execute the first request; later calls reach the real handler", async () => {
  const h = harness({ bind_product: "before" });
  assert.equal((await h.run("bind_product")).status, 503); assert.equal(h.calls(), 0);
  assert.equal((await h.run("bind_product")).status, 200); assert.equal(h.calls(), 1);
});
test("after fault executes once and loses only the first successful response", async () => {
  const h = harness({ ship: "after" });
  assert.equal((await h.run("ship")).status, 503); assert.equal(h.calls(), 1);
  assert.equal((await h.run("ship")).status, 200); assert.equal(h.calls(), 2);
});
test("fault wrapper cannot execute real handler outside the isolated environment", async () => {
  for (const env of [{ ZHIXU_VALIDATION_MODE: "0" }, { DATABASE_URL: "postgres://127.0.0.1:55432/system_management" }]) {
    const h = harness({}, env); assert.equal((await h.run("ship")).status, 503); assert.equal(h.calls(), 0);
  }
  const h = harness({}); assert.equal((await h.run("ship", 3001)).status, 503); assert.equal(h.calls(), 0);
});
test("installer refuses the real database before touching any file", async () => {
  await assert.rejects(installRecoveryPreviewFaults({}, "system_management"));
  await assert.rejects(installRecoveryPreviewFaults({ runId: "b".repeat(32) }, `zhixu_validation_ui_production_${"a".repeat(32)}`));
});
