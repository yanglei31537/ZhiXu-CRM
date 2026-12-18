import { ensureDatabase, jsonError } from "../db/runtime";
import { AuthError, requireMutationOrigin, requireUser } from "./auth";
import { noStore } from "./enterprise-api-security";
import { lookupOperationReceipt, parseOperationRecoveryInput, stopOperationRequest } from "./operation-recovery-service";

export async function readOperationRecoveryRequest(request: Request) {
  const limit = 4096, length = request.headers.get("content-length");
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) throw new AuthError("请求必须使用JSON", 415, "invalid_content_type");
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) throw new AuthError("请求长度无效", 400, "invalid_request_length");
  if (length !== null && Number(length) > limit) throw new AuthError("请求不得超过4 KiB", 413, "operation_recovery_too_large");
  const reader = request.body?.getReader();
  if (!reader) throw new AuthError("请求不能为空", 400, "invalid_json");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new AuthError("请求不得超过4 KiB", 413, "operation_recovery_too_large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new AuthError("请求必须是有效UTF-8 JSON", 400, "invalid_json"); }
}

export async function operationRecoveryPost(request: Request) {
  try {
    requireMutationOrigin(request);
    const auth = await requireUser(request);
    if (auth.user.mustChangePassword) throw new AuthError("请先修改初始密码", 403, "password_change_required");
    const body = parseOperationRecoveryInput(await readOperationRecoveryRequest(request)), db = await ensureDatabase();
    const response = body.action === "stop" ? await stopOperationRequest(db, auth.user, body) : await lookupOperationReceipt(db, auth.user, body);
    return noStore(Response.json(response));
  } catch (error) { return noStore(jsonError(error)); }
}
