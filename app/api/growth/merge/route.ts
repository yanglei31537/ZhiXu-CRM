import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { mergePermissions } from "../../../../lib/customer-merge";
import { findMergeCustomer, mergeId, mergePage } from "../../../../lib/customer-merge-query";
import { mergePair, mutateMerge, previewMerge } from "../../../../lib/customer-merge-service";
import { enumValue, noStore, plainObject } from "../../../../lib/enterprise-api-security";

async function authorize(request: Request, company: number) {
  const auth = await requireCompanyPermission(request, company, "records.correct");
  if (!["owner", "admin"].includes(auth.membership.role) || !mergePermissions.every(key => auth.permissions.includes(key)))
    throw new AuthError("仅具备业务核对权限的企业所有者或管理员可归并客户", 403, "merge_permission");
  return auth.user;
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const company = mergeId(params.get("companyId"), "公司");
    await authorize(request, company);
    const mode = enumValue(params.get("mode") ?? "list", ["list", "find", "preview"] as const, "查询类型");
    const db = await ensureDatabase();
    if (mode === "find") return noStore(Response.json(await findMergeCustomer(db, company, params)));
    if (mode === "preview") {
      const pair = mergePair(params.get("masterId"), params.get("sourceId"), params.get("undoId"));
      return noStore(Response.json(await previewMerge(db, company, pair)));
    }
    return noStore(Response.json(await mergePage(db, company, params)));
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await readBoundedJsonRequest(request, 8 * 1024));
    const company = mergeId(payload.companyId, "公司");
    const actor = await authorize(request, company);
    return noStore(Response.json(await mutateMerge(await ensureDatabase(), company, actor, payload)));
  } catch (error) {
    if (["40001", "40P01", "23505"].includes(String((error as { code?: string })?.code)))
      return noStore(Response.json({ error: "客户归属或版本已变化，请重新预览。" }, { status: 409 }));
    return jsonError(error);
  }
}
