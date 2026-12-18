import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { requireCompanyPermission } from "../../../../../lib/auth";
import { noStore, positiveInteger } from "../../../../../lib/enterprise-api-security";
import { getCustomerOverview } from "../../../../../lib/customer-overview-service";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司"), id = positiveInteger((await context.params).id, "客户");
    const auth = await requireCompanyPermission(request, companyId, "customers.read");
    return noStore(Response.json(await getCustomerOverview(await ensureDatabase(), companyId, id, auth.permissions, params)));
  } catch (error) { return jsonError(error); }
}
