import { mutateWithFields } from "../../../lib/business-fields";
import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { enumValue, noStore, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { getSalesFulfillment, mutateSalesFulfillment } from "../../../lib/sales-fulfillment-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "orders.read");
    await requireCompanyPermission(request, companyId, "inventory.read");
    return noStore(Response.json(await getSalesFulfillment(await ensureDatabase(), companyId, params)));
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    let body: unknown;
    try { body = await request.json(); }
    catch (error) {
      if (error instanceof SyntaxError) return noStore(Response.json({ error: "请求内容必须是有效 JSON", code: "invalid_json" }, { status: 400 }));
      throw error;
    }
    const payload = plainObject(body), companyId = positiveInteger(payload.companyId, "公司");
    const action = enumValue(payload.action, ["bind_product", "ship", "reserve_stock", "release_stock"] as const, "销售履约操作");
    const auth = await requireCompanyPermission(request, companyId, "orders.read");
    if (action === "bind_product") {
      await requireCompanyPermission(request, companyId, "orders.write");
      await requireCompanyPermission(request, companyId, "records.correct");
    } else {
      await requireCompanyPermission(request, companyId, "inventory.read");
      await requireCompanyPermission(request, companyId, "inventory.write");
      await requireCompanyPermission(request, companyId, "inventory.approve");
    }
    return noStore(Response.json(await mutateWithFields(await ensureDatabase(),companyId,action==="ship"?"shipment":action==="reserve_stock"?"reservation":null,payload,action==="ship"?"shipment":"reservations",
      (tx,base)=>mutateSalesFulfillment(tx,companyId,auth.user,base))));
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return Response.json({ error: "单据或请求标识重复，请刷新后重试", code: "shipment_duplicate" }, { status: 409 });
    return jsonError(error);
  }
}
