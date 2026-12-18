import { AuthError } from "./auth";
export async function readBoundedFormRequest(request: Request, limit = 22 * 1024 * 1024) {
  const type = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data;/i.test(type)) throw new AuthError("请使用文件上传表单", 415, "invalid_content_type");
  const length = Number(request.headers.get("content-length") ?? 0);
  if (!Number.isFinite(length) || length > limit) throw new AuthError("上传请求不得超过 22MB", 413, "request_too_large");
  const reader = request.body?.getReader();
  if (!reader) throw new AuthError("请选择文件", 400, "file_missing");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new AuthError("上传请求不得超过 22MB", 413, "request_too_large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return await new Response(Buffer.concat(chunks), { headers: { "Content-Type": type } }).formData(); }
  catch { throw new AuthError("上传表单损坏，请重新选择文件", 400, "invalid_form"); }
}
export async function validatePaperFile(file: File) {
  if (file.size <= 0 || file.size > 20 * 1024 * 1024) throw new AuthError("文件大小必须在 20MB 以内", 413, "file_size");
  const bytes = Buffer.from(await file.slice(0, 16).arrayBuffer());
  const valid = file.type === "image/jpeg" ? bytes.subarray(0, 3).equals(Buffer.from([255,216,255]))
    : file.type === "image/png" ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : file.type === "image/webp" ? bytes.toString("ascii",0,4) === "RIFF" && bytes.toString("ascii",8,12) === "WEBP"
    : file.type === "application/pdf" ? bytes.toString("ascii",0,5) === "%PDF-" : false;
  if (!valid) throw new AuthError("文件内容与图片 / PDF 格式不符，请重新导出或拍照", 415, "file_type_mismatch");
}
