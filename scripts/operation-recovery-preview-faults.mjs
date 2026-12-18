import assert from "node:assert/strict";
import { readFile, writeFile, realpath, lstat } from "node:fs/promises";
import { resolve, dirname, basename } from "node:path";

// Faults belong exclusively to a uniquely owned, disposable source snapshot.
// The real API still performs every successful business write and authorization.
export function recoveryFaultWrapper(plan) {
  return `
const previewFaults = new Map<string, string>();
export async function POST(request: Request) {
  const database = new URL(process.env.DATABASE_URL || "").pathname.slice(1);
  const address = new URL(request.url);
  if (process.env.ZHIXU_VALIDATION_MODE !== "1" || !/^zhixu_validation_ui_production_[a-f0-9]{32}$/.test(database)
      || !["localhost", "127.0.0.1"].includes(address.hostname) || address.port !== "3002") {
    return Response.json({ error: "Isolated fault fixture is unavailable" }, { status: 503 });
  }
  const body = await request.clone().json().catch(() => null);
  const plan: Record<string, string> = ${JSON.stringify(plan)};
  const action = typeof body?.action === "string" ? body.action : "";
  const mode = plan[action];
  if (!mode || previewFaults.has(action)) return originalPOST(request);
  previewFaults.set(action, mode);
  if (mode === "before") return Response.json({ error: "隔离验收：模拟请求未到达业务处理器", code: "preview_request_not_forwarded" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  const response = await originalPOST(request);
  if (!response.ok) { previewFaults.delete(action); return response; }
  return Response.json({ error: "隔离验收：业务已处理，但模拟成功回执丢失", code: "preview_response_lost" }, { status: 503, headers: { "Cache-Control": "no-store" } });
}
`;
}

export async function installRecoveryPreviewFaults(snapshot, databaseName) {
  assert.match(databaseName, /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
  assert.equal(snapshot.runId, databaseName.slice("zhixu_validation_ui_production_".length));
  const root = await realpath(snapshot.snapshotRoot), runRoot = await realpath(snapshot.runRoot);
  assert.equal(root, resolve(runRoot, "source"));
  assert.equal(basename(runRoot), `historical-preview-${snapshot.runId}`);
  assert.equal(dirname(runRoot), await realpath(snapshot.workRoot));
  assert.equal((await lstat(root)).isSymbolicLink(), false);
  const owner = JSON.parse(await readFile(resolve(runRoot, "preview-owner.json"), "utf8"));
  assert.equal(owner.runId, snapshot.runId);
  assert.notEqual(root, await realpath(owner.repoRoot));
  const plans = {
    "sales-fulfillment": { bind_product: "before", ship: "after" },
    settlements: { create_account: "after", create_bill: "before" },
  };
  for (const [module, plan] of Object.entries(plans)) {
    const path = resolve(root, "app", "api", module, "route.ts");
    assert.equal(await realpath(path), path);
    const original = await readFile(path, "utf8"), marker = "export async function POST(request: Request)";
    assert.equal(original.split(marker).length, 2, "Expected one original POST handler");
    // Mechanical transformation of the isolated generated copy; no repository route is changed.
    await writeFile(path, original.replace(marker, "async function originalPOST(request: Request)") + recoveryFaultWrapper(plan), "utf8");
  }
  return { firstBindBeforeProcessing: true, firstShipAfterCommit: true, firstAccountAfterCommit: true, firstBillBeforeProcessing: true, productionRoutesChanged: false };
}
