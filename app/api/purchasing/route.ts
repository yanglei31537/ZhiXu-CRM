import { mutateWithFields } from "../../../lib/business-fields";
import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { enumValue, noStore, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { getPurchasing, mutatePurchasing } from "../../../lib/purchasing-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "suppliers.read");
    const db = await ensureDatabase();
    const result = await db.transaction(async tx => {
      await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
      return getPurchasing(tx, companyId, params);
    });
    return noStore(Response.json(result));
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    let json: unknown;
    try { json = await request.json(); } catch { throw new AuthError("请求内容不是有效 JSON", 400, "invalid_json"); }
    const payload = plainObject(json);
    const companyId = positiveInteger(payload.companyId, "公司");
    const action = enumValue(payload.action, ["create", "approve", "receive", "cancel", "update_draft", "copy", "close_remaining"] as const, "采购操作");
    const auth = await requireCompanyPermission(request, companyId,
      action === "receive" ? "inventory.write" : action === "approve" ? "inventory.approve" : "suppliers.write");
    if (action === "receive" || action === "approve" || action === "update_draft" || action === "copy" || action === "close_remaining") await requireCompanyPermission(request, companyId, "suppliers.read");
    if (action === "close_remaining") await requireCompanyPermission(request, companyId, "inventory.approve");
    const entity = action === "receive" ? "purchase_receipt" : ["create", "copy", "update_draft"].includes(action) ? "purchase_order" : null;
    const result = await mutateWithFields(await ensureDatabase(), companyId, entity, payload, action === "receive" ? "receipt" : "order",
      (tx, base) => mutatePurchasing(tx, companyId, auth.user, base, auth.permissions.includes("payments.write")), action === "update_draft");
    return noStore(Response.json(result, { status: ["create", "copy"].includes(action) && !result.replayed ? 201 : 200 }));
  } catch (error) {
    if (error instanceof AuthError && "fieldErrors" in error) return noStore(Response.json({ error: error.message, code: error.code, fieldErrors: error.fieldErrors }, { status: error.status }));
    const code = (error as { code?: string }).code;
    if (code === "23505") return Response.json({ error: "单据号或请求标识重复，请刷新后重试", code: "purchase_duplicate" }, { status: 409 });
    if (code === "22003") return Response.json({ error: "数量或金额超过系统可保存范围，请减小数值", code: "purchase_numeric_overflow" }, { status: 400 });
    return jsonError(error);
  }
}
