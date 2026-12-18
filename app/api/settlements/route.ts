import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { enumValue, noStore, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { getSettlements, mutateSettlements } from "../../../lib/settlement-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "finance.read");
    return noStore(Response.json(await getSettlements(await ensureDatabase(), companyId, params)));
  } catch (error) { return jsonError(error); }
}
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await request.json()), companyId = positiveInteger(payload.companyId, "公司");
    const action = enumValue(payload.action, ["create_account", "create_bill", "pay", "reverse_payment", "refund", "reverse_refund", "cancel_bill"] as const, "账款操作");
    const auth = await requireCompanyPermission(request, companyId, "payments.write");
    if (["reverse_payment", "refund", "reverse_refund", "cancel_bill"].includes(action)) await requireCompanyPermission(request, companyId, "finance.correct");
    return noStore(Response.json(await mutateSettlements(await ensureDatabase(), companyId, auth.user, payload)));
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return Response.json({ error: "账户编码、请求标识或冲销记录重复，请刷新后重试", code: "settlement_duplicate" }, { status: 409 });
    return jsonError(error);
  }
}
