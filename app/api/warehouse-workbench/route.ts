import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { noStore, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { readBoundedJsonRequest } from "../../../lib/bounded-json-request";
import { getWarehouseWorkbench, mutateWarehouseWorkbench } from "../../../lib/warehouse-workbench-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司");
    for (const key of params.keys()) if (!["companyId", "mode", "q", "page", "pageSize", "id"].includes(key) || params.getAll(key).length !== 1) throw new AuthError("查询包含重复或不支持的参数", 400, "invalid_warehouse_query");
    await requireCompanyPermission(request, companyId, "warehouse.read");
    return noStore(Response.json(await getWarehouseWorkbench(await ensureDatabase(), companyId, params)));
  } catch (error) { return noStore(jsonError(error)); }
}
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await readBoundedJsonRequest(request, 131072)), companyId = positiveInteger(payload.companyId, "公司");
    await requireCompanyPermission(request, companyId, "warehouse.read");
    const auth = await requireCompanyPermission(request, companyId, "warehouse.write");
    return noStore(Response.json(await mutateWarehouseWorkbench(await ensureDatabase(), companyId, auth.user, payload)));
  } catch (error) {
    if (error instanceof SyntaxError) return noStore(Response.json({ error: "请求 JSON 格式无效", code: "invalid_json" }, { status: 400 }));
    return noStore(jsonError(error));
  }
}
