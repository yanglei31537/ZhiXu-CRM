import { mutateWithFields } from "../../../lib/business-fields";
import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { enumValue, noStore, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { getInventoryReturns, postInventoryReturn } from "../../../lib/inventory-returns-service";
import { applyReturnCredit } from "../../../lib/settlement-return-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司");
    const auth = await requireCompanyPermission(request, companyId, "inventory.read"), db = await ensureDatabase();
    let kind: string | null = null;
    if (params.has("id")) {
      const row = await db.prepare("SELECT kind FROM inventory_returns WHERE id=? AND company_id=?")
        .bind(positiveInteger(params.get("id"), "退货单"), companyId).first<{ kind: string }>();
      if (!row) throw new AuthError("退货单不存在或不属于当前公司", 404, "return_not_found");
      kind = row.kind;
    } else if (params.has("sourceId")) {
      kind = enumValue(params.get("sourceType"), ["sales_shipment", "purchase_receipt"] as const, "来源类型") === "sales_shipment" ? "sales_return" : "purchase_return";
    } else if (params.get("kind")) {
      kind = enumValue(params.get("kind"), ["sales_return", "purchase_return"] as const, "退货类型");
    }
    const salesAllowed = auth.permissions.includes("orders.read"), purchaseAllowed = auth.permissions.includes("suppliers.read");
    if (kind === "sales_return" && !salesAllowed || kind === "purchase_return" && !purchaseAllowed || !salesAllowed && !purchaseAllowed) {
      throw new AuthError("当前角色没有查看此类退货及原单的权限", 403, "permission_denied");
    }
    if (!kind && !(salesAllowed && purchaseAllowed)) params.set("kind", salesAllowed ? "sales_return" : "purchase_return");
    const response = await getInventoryReturns(db, companyId, params);
    if (!auth.permissions.includes("finance.read") && "returnDocument" in response && response.returnDocument) {
      response.returnDocument.financial = null;
    }
    return noStore(Response.json(response));
  } catch (error) { return jsonError(error); }
}
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await request.json()), companyId = positiveInteger(payload.companyId, "公司");
    const auth = await requireCompanyPermission(request, companyId, "inventory.write");
    await requireCompanyPermission(request, companyId, "inventory.approve");
    await requireCompanyPermission(request, companyId, "records.correct");
    const sourceType = enumValue(payload.sourceType, ["sales_shipment", "purchase_receipt"] as const, "来源类型");
    await requireCompanyPermission(request, companyId, sourceType === "sales_shipment" ? "orders.read" : "suppliers.read");
    const response = await mutateWithFields(await ensureDatabase(),companyId,sourceType==="sales_shipment"?"sales_return":"purchase_return",payload,"returnDocument",
      (tx,base)=>postInventoryReturn(tx,companyId,auth.user,base,applyReturnCredit));
    if (!auth.permissions.includes("finance.read")) {
      const document = "returnDocument" in response ? response.returnDocument : undefined;
      return noStore(Response.json({ ...response, financial: null, returnDocument: document && typeof document === "object" ? { ...document, financial: null } : document }));
    }
    return noStore(Response.json(response));
  } catch (error) { return jsonError(error); }
}
