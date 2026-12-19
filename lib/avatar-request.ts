import { AVATAR_BYTES, ImageInputError, normalizeImage } from "./safe-image";

const uploads = new Map<number, { attempts: number; expires: number; busy: boolean }>();
let inflight = 0;
const tooLarge = () => new ImageInputError("头像不能超过 5 MB。", 413);

export async function limitAvatarChanges<T>(userId: number, work: () => Promise<T>) {
  const now = Date.now();
  for (const [id, state] of uploads) if (!state.busy && state.expires <= now) uploads.delete(id);
  const state = uploads.get(userId) ?? { attempts: 0, expires: now + 60_000, busy: false };
  if (state.busy || inflight >= 4 || state.attempts >= 12) {
    throw new ImageInputError("头像操作过于频繁，请稍后重试。", 429);
  }
  state.attempts++;
  state.busy = true;
  inflight++;
  uploads.set(userId, state);
  try {
    return await work();
  } finally {
    state.busy = false;
    inflight--;
  }
}

export async function readAvatar(request: Request) {
  const mime = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!["image/jpeg", "image/png", "image/webp"].includes(mime) ||
      (request.headers.get("content-encoding") ?? "identity").toLowerCase() !== "identity") {
    throw new ImageInputError("请选择静态 JPG、PNG 或 WebP 图片。", 415);
  }
  const length = request.headers.get("content-length");
  if (length !== null && !/^\d+$/.test(length)) throw new ImageInputError("无效的文件大小。");
  const capacity = length === null ? AVATAR_BYTES : Number(length);
  if (capacity > AVATAR_BYTES) throw tooLarge();
  if (!capacity || !request.body) throw new ImageInputError("请选择非空图片。");
  const bytes = Buffer.alloc(capacity);
  const reader = request.body.getReader();
  let offset = 0;
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, 20_000);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (expired) throw new ImageInputError("头像上传超时，请重新选择。", 408);
      if (done) break;
      if (offset + value.byteLength > AVATAR_BYTES) throw tooLarge();
      if (offset + value.byteLength > capacity) throw new ImageInputError("文件大小不符，请重新选择。");
      bytes.set(value, offset);
      offset += value.byteLength;
    }
    if (length !== null && offset !== capacity) throw new ImageInputError("图片未上传完整，请重新选择。");
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (error instanceof ImageInputError) throw error;
    throw new ImageInputError("头像上传中断，请重试。");
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  return normalizeImage(bytes.subarray(0, offset), mime, "avatar");
}
