import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../../lib/auth";
import { noStore, plainObject, positiveInteger } from "../../../../../lib/enterprise-api-security";
import { getOrderOpening, mutateOrderOpening } from "../../../../../lib/order-history-service";

type Context = { params: Promise<{ id: string }> };
export async function GET(request: Request, context: Context) {
  try {
    const companyId = positiveInteger(new URL(request.url).searchParams.get("companyId"), "公司");
    const id = positiveInteger((await context.params).id, "订单");
    await requireCompanyPermission(request, companyId, "orders.read");
    await requireCompanyPermission(request, companyId, "finance.read");
    return noStore(Response.json(await getOrderOpening(await ensureDatabase(), companyId, id)));
  } catch (error) { return jsonError(error); }
}
export async function POST(request: Request, context: Context) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await request.json()), companyId = positiveInteger(payload.companyId, "公司");
    const id = positiveInteger((await context.params).id, "订单");
    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    await requireCompanyPermission(request, companyId, "payments.write");
    await requireCompanyPermission(request, companyId, "orders.read");
    return noStore(Response.json(await mutateOrderOpening(await ensureDatabase(), companyId, id, auth.user, payload)));
  } catch (error) { return jsonError(error); }
}
