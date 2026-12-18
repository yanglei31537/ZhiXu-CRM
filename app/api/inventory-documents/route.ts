import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission } from "../../../lib/auth";
import { noStore, positiveInteger } from "../../../lib/enterprise-api-security";
import { getInventoryDocuments } from "../../../lib/inventory-documents-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司");
    const auth = await requireCompanyPermission(request, companyId, "inventory.read");
    return noStore(Response.json(await getInventoryDocuments(await ensureDatabase(), companyId, params, auth.permissions)));
  } catch (error) { return jsonError(error); }
}
