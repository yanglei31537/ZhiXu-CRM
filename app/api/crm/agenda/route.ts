import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission } from "../../../../lib/auth";
import { getCrmAgenda, parseAgendaQuery } from "../../../../lib/crm-agenda";
import { noStore } from "../../../../lib/enterprise-api-security";

export async function GET(request: Request) {
  try {
    const input = parseAgendaQuery(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, input.companyId, "crm.read");
    if (!auth.permissions.includes("customers.read")) {
      throw new AuthError("当前角色没有查看客户的权限", 403, "permission_denied");
    }
    return noStore(Response.json(await getCrmAgenda(await ensureDatabase(), auth.user.id, input)));
  } catch (error) {
    return jsonError(error);
  }
}
