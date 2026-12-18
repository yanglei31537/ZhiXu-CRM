import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { noStore, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { getQuotations, mutateQuotation } from "../../../lib/quotation-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "orders.read");
    await requireCompanyPermission(request, companyId, "quotations.read");
    return noStore(Response.json(await getQuotations(await ensureDatabase(), companyId, params)));
  } catch (error) { return jsonError(error); }
}
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    let parsed: unknown;
    try { parsed = await request.json(); }
    catch { return noStore(Response.json({ error: "请求不是有效的 JSON，请刷新页面后重试", code: "invalid_json" }, { status: 400 })); }
    const body = plainObject(parsed), companyId = positiveInteger(body.companyId, "公司");
    const auth = await requireCompanyPermission(request, companyId, "orders.write");
    await requireCompanyPermission(request, companyId, "quotations.read");
    const result = await mutateQuotation(await ensureDatabase(), companyId, { ...auth.user, canApprove: auth.permissions.includes("records.correct") }, body);
    return noStore(Response.json(result, { status: body.action === "create" && !result.replayed ? 201 : 200 }));
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "23503") return noStore(Response.json({ error: "关联资料已变化或不属于当前公司，请刷新后重试", code: "quotation_reference_conflict" }, { status: 409 }));
    if (code === "23505") return noStore(Response.json({ error: "此报价或请求已处理，请刷新查看结果", code: "quotation_duplicate_conflict" }, { status: 409 }));
    if (code === "22003") return noStore(Response.json({ error: "报价金额超出支持范围", code: "quotation_amount_out_of_range" }, { status: 400 }));
    return jsonError(error);
  }
}
