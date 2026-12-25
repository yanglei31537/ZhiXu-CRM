import { AuthError } from "./auth";

// Check size before decoding, and reject non-canonical input rather than silently discarding bytes.
export function decodeUpload(data: unknown, maxBytes: number): Buffer {
  if (typeof data !== "string" || !data || data.length % 4)
    throw new AuthError("文件内容不完整，请重新选择。", 400, "invalid_upload");
  if (data.length > 4 * Math.ceil(maxBytes / 3)) throw new AuthError("文件超过大小限制。", 413, "upload_too_large");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > maxBytes) throw new AuthError("文件超过大小限制。", 413, "upload_too_large");
  if (bytes.toString("base64") !== data) throw new AuthError("文件内容无效，请重新选择。", 400, "invalid_upload");
  return bytes;
}
