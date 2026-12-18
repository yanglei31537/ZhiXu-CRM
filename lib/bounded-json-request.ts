import { AuthError } from "./auth";

/** Bound actual streamed bytes too; Content-Length is not a trusted size limit. */
export async function readBoundedJsonRequest(request: Request, limit: number): Promise<unknown> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid JSON reader limit");
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) throw new AuthError("请求必须使用 JSON", 415, "invalid_content_type");
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) throw new AuthError("请求长度无效", 400, "invalid_request_length");
  const tooLarge = () => new AuthError(`请求不得超过 ${limit / 1024} KiB`, 413, "request_too_large");
  if (length !== null && Number(length) > limit) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) throw new AuthError("请求不能为空", 400, "invalid_json");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw tooLarge(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new AuthError("请求必须是有效 UTF-8 JSON", 400, "invalid_json"); }
}
