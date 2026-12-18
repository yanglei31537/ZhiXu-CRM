import { jsonError } from "../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../../lib/auth";
import { isMaintenanceAction, prepareMaintenanceAction } from "../../../../../lib/maintenance-actions";
import { collectMaintenanceOverview } from "../../../../../lib/maintenance-agent";
import { localMaintenanceConflict } from "../server-mode";

const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" };
const allowedFields = new Set(["companyId", "action"]);

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = await readStrictObject(request, allowedFields);
    const companyId = positiveInteger(payload.companyId);
    if (!companyId) return Response.json({ error: "请选择有效的公司" }, { status: 400, headers: noStoreHeaders });
    if (!isMaintenanceAction(payload.action)) {
      return Response.json({ error: "维护动作不在固定白名单中", code: "maintenance_action_not_allowed" }, { status: 400, headers: noStoreHeaders });
    }
    const auth = await requireCompanyPermission(request, companyId, "maintenance.execute");
    const conflict = localMaintenanceConflict();
    if (conflict) return conflict;
    const overview = await collectMaintenanceOverview(companyId);
    const result = await prepareMaintenanceAction({
      companyId,
      actorUserId: auth.user.id,
      actor: auth.user.displayName,
      action: payload.action,
      overview,
    });
    return Response.json({ ...result, eligibleActions: overview.eligibleActions }, { status: 201, headers: noStoreHeaders });
  } catch (error) {
    return jsonError(error, "维护计划准备失败");
  }
}

async function readStrictObject(request: Request, fields: Set<string>) {
  const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!payload || Array.isArray(payload)) throw invalidRequest("请求必须是 JSON 对象");
  if (Object.keys(payload).some(key => !fields.has(key))) throw invalidRequest("请求包含未允许的维护字段");
  return payload;
}

function invalidRequest(message: string) {
  const error = new Error(message) as Error & { status: number; code: string };
  error.status = 400;
  error.code = "maintenance_request_invalid";
  return error;
}

function positiveInteger(value: unknown) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}
