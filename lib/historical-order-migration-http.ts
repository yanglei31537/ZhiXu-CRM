import { ensureDatabase } from "../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "./auth";
import { noStore, plainObject, positiveInteger } from "./enterprise-api-security";
import { MigrationV2Error } from "./migration-v2";
import { migrationWorkspaceError } from "./migration-workspace-http";
import { validateMigrationProjectId } from "./migration-workspace-service";
import { commitHistoricalOrderMigration, getHistoricalOrderMigration } from "./historical-order-migration-service";

type Context = { params: Promise<{ id: string }> };
const MAX_REQUEST_BYTES = 128 * 1024;
const QUERY_KEYS = new Set(["companyId", "page", "pageSize", "state", "externalOrderKey", "currency", "priceBasis"]);

/** Read at most the bounded request; Content-Length alone is not trusted. */
export async function readHistoricalOrderRequest(request: Request) {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) {
    throw new MigrationV2Error("请求长度无效", 400, "historical_order_request_invalid");
  }
  if (length !== null && Number(length) > MAX_REQUEST_BYTES) {
    throw new MigrationV2Error("整单归档请求不得超过128 KiB", 413, "historical_order_request_too_large");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new MigrationV2Error("请求内容不能为空", 400, "historical_order_request_invalid");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REQUEST_BYTES) {
        await reader.cancel();
        throw new MigrationV2Error("整单归档请求不得超过128 KiB", 413, "historical_order_request_too_large");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new MigrationV2Error("请求必须是有效UTF-8 JSON", 400, "historical_order_request_invalid"); }
  return plainObject(parsed);
}

export async function historicalOrderMigrationGet(request: Request, context: Context) {
  try {
    const params = new URL(request.url).searchParams;
    for (const key of params.keys()) if (!QUERY_KEYS.has(key) || params.getAll(key).length !== 1) {
      throw new MigrationV2Error("归档预览包含不支持或重复的筛选参数", 400, "historical_order_query_invalid");
    }
    const companyId = positiveInteger(params.get("companyId"), "公司"), { id } = await context.params;
    validateMigrationProjectId(id);
    const auth = await requireCompanyPermission(request, companyId, "migrations.read");
    if (!auth.permissions.includes("orders.read")) throw new AuthError("当前角色没有查看历史订单的权限", 403, "permission_denied");
    const result = await getHistoricalOrderMigration(await ensureDatabase(), companyId, id, params);
    return noStore(Response.json(result));
  } catch (error) { return migrationWorkspaceError(error); }
}

export async function historicalOrderMigrationCommit(request: Request, context: Context) {
  try {
    requireMutationOrigin(request);
    const payload = await readHistoricalOrderRequest(request), companyId = positiveInteger(payload.companyId, "公司"), { id } = await context.params;
    validateMigrationProjectId(id);
    const auth = await requireCompanyPermission(request, companyId, "migrations.commit");
    for (const permission of ["migrations.read", "orders.read", "orders.write", "records.correct"] as const) {
      if (!auth.permissions.includes(permission)) throw new AuthError("历史订单归档需要管理员的迁移、订单和历史校正权限", 403, "permission_denied");
    }
    const result = await commitHistoricalOrderMigration(await ensureDatabase(), companyId, id, auth.user, payload);
    return noStore(Response.json(result, { status: result.replayed ? 200 : 201 }));
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    if (code === "23505") return noStore(Response.json({ error: "此来源原单、来源行或业务单号已有归档记录，请刷新核对；未重复写入", code: "historical_order_duplicate" }, { status: 409 }));
    if (code === "23503") return noStore(Response.json({ error: "来源或关联档案已经变化，请刷新后重新核对", code: "historical_order_reference_changed" }, { status: 409 }));
    if (code === "40001" || code === "40P01") return noStore(Response.json({ error: "其他操作正在修改关联资料，本次事务已回滚；请刷新预览后重试", code: "historical_order_concurrent_change" }, { status: 409 }));
    return migrationWorkspaceError(error);
  }
}
