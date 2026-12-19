import { mutateWithFields } from "./business-fields";
import { ensureDatabase, jsonError } from "../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "./auth";
import { enumValue, noStore, plainObject, positiveInteger } from "./enterprise-api-security";
import { getProduction, mutateProduction, PRODUCTION_ACTIONS } from "./production-workflow-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "inventory.read");
    await requireCompanyPermission(request, companyId, "products.read");
    if (params.has("historyRevision") && !params.has("id") && !params.has("bomId")) throw new AuthError("读取历史修订必须指定单据", 400, "production_history_target_required");
    if (params.has("id") && params.has("bomId")) throw new AuthError("请指定一种单据类型", 400, "production_ambiguous_target");
    const db = await ensureDatabase();
    const result = await db.transaction(async tx => {
      await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
      return getProduction(tx, companyId, params);
    });
    return noStore(Response.json(result));
  } catch (error) { return jsonError(error); }
}
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    let input: unknown;
    try { input = await request.json(); } catch { throw new AuthError("请求内容不是有效 JSON", 400, "invalid_json"); }
    const payload = plainObject(input), companyId = positiveInteger(payload.companyId, "公司");
    const action = enumValue(payload.action, PRODUCTION_ACTIONS, "生产操作");
    const auth = await requireCompanyPermission(request, companyId, "inventory.read");
    await requireCompanyPermission(request, companyId, "products.read");
    if (["create_bom", "revise_bom", "copy_bom", "archive_bom"].includes(action)) await requireCompanyPermission(request, companyId, "products.write");
    else await requireCompanyPermission(request, companyId, "inventory.write");
    if (["approve", "issue", "complete", "return_all_and_close"].includes(action)) await requireCompanyPermission(request, companyId, "inventory.approve");
    if (["cancel", "return_all_and_close"].includes(action)) await requireCompanyPermission(request, companyId, "records.correct");
    const entity = ["create_bom", "revise_bom", "copy_bom"].includes(action) ? "production_bom"
      : ["create_work_order", "copy_work_order", "update_work_order_draft"].includes(action) ? "production_work" : null;
    const result = await mutateWithFields(await ensureDatabase(), companyId, entity, payload, entity === "production_bom" ? "bom" : "workOrder",
      (tx, base) => mutateProduction(tx, companyId, auth.user, base), action === "update_work_order_draft");
    return noStore(Response.json(result));
  } catch (error) { return jsonError(error); }
}
