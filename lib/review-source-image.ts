import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAPER_IMAGE_BYTES, ImageInputError, normalizeImage } from "./safe-image";
import { decryptSecret } from "./secrets";
import { getObjectStorage } from "./storage";

export type ReviewSource = {
  id: string; object_key: string; original_name: string; content_type: string; size: number;
  preview_encrypted?: string | null;
};

const unavailable = () => new ImageInputError("审核原图不可用，请核对本机原件。", 404);

// Only accept an object created by processIntake for this document and company.
// The browser never supplies a document path, and the storage URL stays server-side.
async function readLocalOriginal(companyId: number, source: ReviewSource) {
  const driver = process.env.STORAGE_DRIVER;
  const production = process.env.APP_ENV === "production" || process.env.NODE_ENV === "production";
  if (driver ? driver !== "local" : production) {
    throw new ImageInputError("此预览仅支持本机存储的审核原图。", 503);
  }
  const key = source.object_key;
  const parts = key.split("/");
  const safeName = source.original_name.replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(-120);
  if (!/^DOC-\d{8}-[A-F0-9]{16}$/.test(source.id) ||
      parts.length !== 5 || parts[0] !== "companies" || parts[1] !== String(companyId) ||
      parts[2] !== "orders" || !/^\d{4}-\d{2}-\d{2}$/.test(parts[3]) ||
      parts[4] !== source.id + "-" + safeName) throw unavailable();

  const root = path.resolve(process.env.LOCAL_STORAGE_PATH || path.join("work", "storage"));
  if (/^[\\/]{2}/.test(root)) throw unavailable();
  const url = new URL(await getObjectStorage().getSignedUrl(key));
  if (url.protocol !== "file:" || url.host) throw unavailable();
  const target = fileURLToPath(url);
  if (path.relative(root, target) !== parts.join(path.sep)) throw unavailable();
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const entry = await lstat(current);
    if (entry.isSymbolicLink() || (current === target ? !entry.isFile() : !entry.isDirectory())) throw unavailable();
  }
  const file = await open(target, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== source.size) throw unavailable();
    // Never allocate according to a changed file's length.
    const bytes = Buffer.alloc(source.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw unavailable();
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

export async function reviewSourceImage(companyId: number, source: ReviewSource) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(source.content_type)) return null;
  if (!Number.isSafeInteger(source.size) || source.size <= 0) throw unavailable();
  if (source.preview_encrypted) return Buffer.from(await decryptSecret(source.preview_encrypted), "base64");
  if (source.size > PAPER_IMAGE_BYTES) throw new ImageInputError("审核原图超过 20 MB 预览上限。", 413);
  const bytes = await readLocalOriginal(companyId, source).catch(error => {
    if (error instanceof ImageInputError) throw error;
    throw unavailable();
  });
  // Strip embedded metadata and re-encode. Visible text still requires approval rights.
  return normalizeImage(bytes, source.content_type, "paper");
}
