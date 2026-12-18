import { jsonError } from "../../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../../../lib/auth";
import {
  getMaintenanceBrokerStatus,
  MaintenanceActionError,
  oneClickMaintenanceAction,
  prepareMaintenanceAction,
} from "../../../../../../lib/maintenance-actions";
import { collectMaintenanceOverview } from "../../../../../../lib/maintenance-agent";
import { localMaintenanceConflict } from "../../server-mode";

const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" };
const allowedFields = new Set(["companyId"]);

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = await readStrictObject(request);
    const companyId = positiveInteger(payload.companyId);
    if (!companyId) return Response.json({ error: "请选择有效的公司" }, { status: 400, headers: noStoreHeaders });

    const auth = await requireCompanyPermission(request, companyId, "maintenance.execute");
    const conflict = localMaintenanceConflict();
    if (conflict) return conflict;
    const broker = await getMaintenanceBrokerStatus();
    if (!broker.available) {
      throw new MaintenanceActionError(`本机运维 Broker 不可执行：${broker.message}`, 503, "maintenance_broker_unavailable");
    }

    // The client never supplies the action. A fresh server snapshot is the sole
    // source for both selection and the frozen plan, closing diagnose/prepare TOCTOU.
    const overview = await collectMaintenanceOverview(companyId);
    const action = oneClickMaintenanceAction(overview);
    if (!action) {
      throw new MaintenanceActionError("服务器复核后不存在可安全自动处理的单一问题，未生成维护计划", 409, "maintenance_one_click_not_eligible");
    }

    const result = await prepareMaintenanceAction({
      companyId,
      actorUserId: auth.user.id,
      actor: auth.user.displayName,
      action,
      overview,
    });
    return Response.json({ ...result, action }, { status: 201, headers: noStoreHeaders });
  } catch (error) {
    return jsonError(error, "一键维护计划准备失败");
  }
}

async function readStrictObject(request: Request) {
  const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!payload || Array.isArray(payload)) throw invalidRequest("请求必须是 JSON 对象");
  if (Object.keys(payload).some(key => !allowedFields.has(key))) throw invalidRequest("请求包含未允许的一键维护字段");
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
