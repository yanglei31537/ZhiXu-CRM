import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { assertOnlyKeys, enumValue, noStore, optionalText, plainObject } from "../../../../lib/enterprise-api-security";
import { normalizeScenario, type Scenario } from "../../../../lib/growth-simulator";
import { checkSimulatorAccess, simulatorSource } from "../../../../lib/growth-simulator-source";
import { runSimulation } from "../../../../lib/growth-simulator-engine";

const kinds = ["cash", "cost", "order"] as const;
function id(value: unknown) {
  if ((typeof value !== "string" && typeof value !== "number") || !/^[1-9]\d{0,9}$/.test(String(value)) || Number(value) > 2147483647)
    throw new AuthError("请选择有效的公司或记录", 400, "invalid_identifier");
  return Number(value);
}
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    for (const key of params.keys()) {
      if (!["companyId", "kind", "targetId", "q"].includes(key) || params.getAll(key).length !== 1)
        throw new AuthError("仅支持单个公司、情景、对象和搜索词", 400, "invalid_query");
    }
    const companyId = id(params.get("companyId")), kind = enumValue(params.get("kind"), kinds, "情景");
    const { permissions } = await requireCompanyPermission(request, companyId, "reports.read");
    const source = await simulatorSource(await ensureDatabase(), permissions, { companyId, kind,
      targetId: params.has("targetId") ? id(params.get("targetId")) : null, q: optionalText(params.get("q"), "搜索词", 60) });
    return noStore(Response.json(source));
  } catch (error) { return noStore(jsonError(error)); }
}

// This endpoint is a numeric calculator only. Supplied assumptions are never
// treated as official figures and cannot write, reserve inventory or send data.
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request, 24 * 1024));
    assertOnlyKeys(body, ["companyId", "scenario"]);
    const companyId = id(body.companyId), input = plainObject(body.scenario);
    const kind = enumValue(input.kind, kinds, "情景");
    const { permissions } = await requireCompanyPermission(request, companyId, "reports.read");
    checkSimulatorAccess(permissions, kind);
    const scenario = normalizeScenario(input as Scenario);
    return noStore(Response.json({ companyId, ...(await runSimulation(scenario)) }));
  } catch (error) {
    if (error instanceof RangeError) return noStore(Response.json({ error: error.message }, { status: 400 }));
    return noStore(jsonError(error));
  }
}
