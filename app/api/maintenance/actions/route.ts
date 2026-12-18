import { jsonError } from "../../../../db/runtime";
import { requireCompanyPermission } from "../../../../lib/auth";
import { getMaintenanceBrokerStatus, listMaintenancePlans } from "../../../../lib/maintenance-actions";
import { localMaintenanceConflict } from "./server-mode";

const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" };

export async function GET(request: Request) {
  try {
    const companyId = positiveInteger(new URL(request.url).searchParams.get("companyId"));
    if (!companyId) return Response.json({ error: "请选择有效的公司" }, { status: 400, headers: noStoreHeaders });
    const auth = await requireCompanyPermission(request, companyId, "maintenance.read");
    const conflict = localMaintenanceConflict();
    if (conflict) return conflict;
    const [plans, broker] = await Promise.all([
      listMaintenancePlans(companyId, auth.user.id),
      getMaintenanceBrokerStatus(),
    ]);
    return Response.json({ plans, broker }, { headers: noStoreHeaders });
  } catch (error) {
    return jsonError(error, "维护动作记录加载失败");
  }
}

function positiveInteger(value: unknown) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}
