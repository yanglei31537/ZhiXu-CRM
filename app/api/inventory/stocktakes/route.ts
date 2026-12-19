import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { noStore, plainObject, positiveInteger } from "../../../../lib/enterprise-api-security";
import { StocktakeError } from "../../../../lib/inventory-stocktake-input";
import { getInventoryStocktakes, mutateInventoryStocktake } from "../../../../lib/inventory-stocktake-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "inventory.read");
    const db = await ensureDatabase();
    const result = await db.transaction(async tx => { await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run(); return getInventoryStocktakes(tx, companyId, params,true); });
    return noStore(Response.json(result));
  } catch (error) { return failure(error); }
}
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const reader = request.body?.getReader(); if (!reader) throw new AuthError("请求内容为空", 400, "invalid_json");
    let bytes = 0; const chunks: Uint8Array[] = [];
    while (true) { const { value, done } = await reader.read(); if (done) break; bytes += value.byteLength; if (bytes > 2_097_152) { await reader.cancel(); throw new AuthError("盘点请求最多2MiB，请缩小自定义字段内容", 413, "stocktake_request_too_large"); } chunks.push(value); }
    let raw: unknown; try { raw = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new AuthError("请求内容不是有效JSON", 400, "invalid_json"); }
    const payload = plainObject(raw), companyId = positiveInteger(payload.companyId, "公司");
    const auth = await requireCompanyPermission(request, companyId, "inventory.read");
    await requireCompanyPermission(request, companyId, "inventory.write");
    if (payload.action === "approve") { await requireCompanyPermission(request, companyId, "inventory.adjust"); await requireCompanyPermission(request, companyId, "inventory.approve"); }
    const result = await mutateInventoryStocktake(await ensureDatabase(), companyId, auth.user, payload);
    return noStore(Response.json(result, { status: payload.action === "create" && !result.replayed ? 201 : 200 }));
  } catch (error) { return failure(error); }
}
function failure(error: unknown) {
  if (error instanceof StocktakeError || error instanceof AuthError) return noStore(Response.json({ error: error.message, code: error.code, ...("fieldErrors" in error ? { fieldErrors: error.fieldErrors } : {}) }, { status: error.status }));
  const code = (error as { code?: string })?.code;
  if (code === "23505") return noStore(Response.json({ error: "盘点明细、版本或请求编号重复，请刷新核对", code: "stocktake_duplicate" }, { status: 409 }));
  if (code === "23514" || code === "23503") return noStore(Response.json({ error: "盘点快照、来源或版本约束不满足，未写入任何盘点差异，请刷新核对", code: "stocktake_integrity_conflict" }, { status: 409 }));
  if (code === "22003") return noStore(Response.json({ error: "数量或成本超过库存精度范围，未执行调整", code: "stocktake_numeric_overflow" }, { status: 400 }));
  return noStore(jsonError(error));
}
