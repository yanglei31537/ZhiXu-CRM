import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { enumValue, noStore, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { mutateWithFields } from "../../../lib/business-fields";
import { getInventoryTransfers, mutateInventoryTransfer } from "../../../lib/inventory-transfer-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "inventory.read");
    return noStore(Response.json(await getInventoryTransfers(await ensureDatabase(), companyId, params)));
  } catch (e) { return jsonError(e); }
}
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const p = plainObject(await request.json()), companyId = positiveInteger(p.companyId, "公司");
    const action = enumValue(p.action, ["create", "approve", "cancel", "reverse"] as const, "操作");
    const auth = await requireCompanyPermission(request, companyId, "inventory.write");
    if (action === "approve" || action === "reverse") await requireCompanyPermission(request, companyId, "inventory.approve");
    if (action === "reverse") await requireCompanyPermission(request, companyId, "records.correct");
    return noStore(Response.json(await mutateWithFields(await ensureDatabase(), companyId, action === "create" ? "transfer" : null,
      p, "transfer", (tx, base) => mutateInventoryTransfer(tx, companyId, auth.user, base))));
  } catch (e) { return jsonError(e); }
}
