import { jsonError } from "../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../../lib/auth";
import { executeMaintenanceAction } from "../../../../../lib/maintenance-actions";
import { collectMaintenanceOverview } from "../../../../../lib/maintenance-agent";
import { localMaintenanceConflict } from "../server-mode";

const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" };
const allowedFields = new Set(["companyId", "planId", "confirmation", "idempotencyKey"]);

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = await readStrictObject(request, allowedFields);
    const companyId = positiveInteger(payload.companyId);
    if (!companyId) return Response.json({ error: "请选择有效的公司" }, { status: 400, headers: noStoreHeaders });
    const planId = boundedString(payload.planId, 36);
    const idempotencyKey = boundedString(payload.idempotencyKey, 36);
    const confirmation = boundedString(payload.confirmation, 32);
    if (!planId || !idempotencyKey || !confirmation) {
      return Response.json({ error: "维护计划、确认词或幂等键无效", code: "maintenance_execute_invalid" }, { status: 400, headers: noStoreHeaders });
    }
    const auth = await requireCompanyPermission(request, companyId, "maintenance.execute");
    const conflict = localMaintenanceConflict();
    if (conflict) return conflict;
    const overview = await collectMaintenanceOverview(companyId);
    const result = await executeMaintenanceAction({
      companyId,
      actorUserId: auth.user.id,
      actor: auth.user.displayName,
      planId,
      confirmation,
      idempotencyKey,
      overview,
    });
    return Response.json(result, { status: 202, headers: noStoreHeaders });
  } catch (error) {
    return jsonError(error, "维护动作排队失败");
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

function boundedString(value: unknown, limit: number) {
  return typeof value === "string" && value.length <= limit ? value.trim() : "";
}
