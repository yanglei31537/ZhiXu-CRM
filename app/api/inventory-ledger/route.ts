import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission } from "../../../lib/auth";
import { noStore, positiveInteger } from "../../../lib/enterprise-api-security";
import { getInventoryLedger } from "../../../lib/inventory-ledger-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "inventory.read");
    return noStore(Response.json(await getInventoryLedger(await ensureDatabase(), companyId, params, true)));
  } catch (error) { return jsonError(error); }
}
