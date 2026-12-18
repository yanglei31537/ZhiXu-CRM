import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { noStore, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { getCrm, mutateCrm } from "../../../lib/crm-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"), "公司");
    const auth = await requireCompanyPermission(request, companyId, "customers.read");
    await requireCompanyPermission(request, companyId, "crm.read");
    return noStore(Response.json(await getCrm(await ensureDatabase(), companyId, { ...auth.user, canCorrect: auth.permissions.includes("records.correct"), canReadOrders: auth.permissions.includes("orders.read") }, params)));
  } catch (error) { return jsonError(error); }
}

async function mutation(request: Request, create: boolean) {
  try {
    requireMutationOrigin(request);
    const body = plainObject(await request.json());
    const companyId = positiveInteger(body.companyId, "公司");
    if (create ? body.action !== "create" : body.action === "create") return Response.json({ error: "请求方法与操作不匹配" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "customers.write");
    await requireCompanyPermission(request, companyId, "crm.read");
    const result = await mutateCrm(await ensureDatabase(), companyId, { ...auth.user, canCorrect: auth.permissions.includes("records.correct"), canReadOrders: auth.permissions.includes("orders.read") }, body);
    return noStore(Response.json(result, { status: create && !result.replayed ? 201 : 200 }));
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "23505") return Response.json({ error: "记录版本重复，请刷新后重试" }, { status: 409 });
    if (code === "23503") return Response.json({ error: "关联资料已变化或不属于当前公司，请刷新后重选" }, { status: 409 });
    if (code === "22003") return Response.json({ error: "金额超出可保存范围" }, { status: 400 });
    return jsonError(error);
  }
}
export async function POST(request: Request) { return mutation(request, true); }
export async function PATCH(request: Request) { return mutation(request, false); }
