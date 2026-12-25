import sharp from "sharp";

export class ImageInputError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ImageInputError";
    this.status = status;
  }
}

export const AVATAR_BYTES = 5 * 1024 * 1024;
export const ASSISTANT_IMAGE_BYTES = 8 * 1024 * 1024;
export const PAPER_IMAGE_BYTES = 20 * 1024 * 1024;
const invalid = () => new ImageInputError("图片已损坏或格式不受支持，请重新导出为 JPG、PNG 或 WebP。");
const animated = () => new ImageInputError("请使用单张静态图片，不能上传动图或多页图片。");
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

function verifyContainer(input: Buffer, mime: string) {
  if (mime === "image/jpeg" && input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff) {
    if (input.at(-2) !== 0xff || input.at(-1) !== 0xd9) throw invalid();
    return "jpeg";
  }
  if (mime === "image/png" && input.subarray(0, 8).equals(pngSignature)) {
    // libpng may decode just the first frame of APNG, without reporting pages.
    for (let at = 8; at + 12 <= input.length;) {
      const size = input.readUInt32BE(at);
      const kind = input.toString("latin1", at + 4, at + 8);
      if (kind === "acTL" || kind === "fcTL" || kind === "fdAT") throw animated();
      at += 12 + size;
      if (kind === "IEND" && !size && at === input.length) return "png";
    }
    throw invalid();
  }
  if (mime === "image/webp" && input.toString("latin1", 0, 4) === "RIFF" && input.toString("latin1", 8, 12) === "WEBP") {
    if (input.readUInt32LE(4) + 8 !== input.length) throw invalid();
    if (input.toString("latin1", 12, 16) === "VP8X" && (input[20] & 2)) throw animated();
    return "webp";
  }
  throw new ImageInputError("仅接受文件内容与格式相符的 JPG、PNG 或 WebP 图片。", 415);
}

// Shared ceiling for CPU-intensive decode work across image entry points in a process.
let decoding = 0;
export async function normalizeImage(bytes: Uint8Array, mime: string, purpose: "avatar" | "assistant" | "paper"): Promise<Buffer> {
  const avatar = purpose === "avatar";
  const limit = avatar ? AVATAR_BYTES : purpose === "paper" ? PAPER_IMAGE_BYTES : ASSISTANT_IMAGE_BYTES;
  if (!bytes.length) throw invalid();
  if (bytes.length > limit) {
    throw new ImageInputError((avatar ? "头像" : "图片") + "不能超过 " + (limit / 1048576) + " MB。", 413);
  }
  if (decoding >= 2) throw new ImageInputError("图片处理中，请稍后再试。", 429);
  const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const expected = verifyContainer(input, mime.trim().toLowerCase());
  const limitInputPixels = avatar ? 16_000_000 : 24_000_000;
  decoding++;
  try {
    const pipeline = sharp(input, { limitInputPixels, failOn: "warning", unlimited: false, ignoreIcc: true });
    const meta = await pipeline.metadata();
    if (meta.format !== expected || !meta.width || !meta.height) throw invalid();
    if ((meta.pages ?? 1) !== 1) throw animated();
    if (meta.width > 16384 || meta.height > 16384 || meta.width * meta.height > limitInputPixels) {
      throw new ImageInputError("图片分辨率过高，请先缩小后再上传。", 413);
    }
    // Apply EXIF orientation before resizing. Never copy EXIF, GPS, ICC, XMP or the original stream.
    const normalized = pipeline.autoOrient().flatten({ background: "#fff" }).toColourspace("srgb");
    if (avatar) normalized.resize(384, 384, { fit: "contain", background: "#fff" });
    else {
      const edge = purpose === "paper" ? 3200 : 2048;
      normalized.resize(edge, edge, { fit: "inside", withoutEnlargement: true });
    }
    const jpeg = await normalized.jpeg({ quality: avatar ? 88 : 90 }).timeout({ seconds: 6 }).toBuffer();
    if (jpeg.byteLength > (avatar ? 262144 : ASSISTANT_IMAGE_BYTES)) throw invalid();
    return jpeg;
  } catch (error) {
    if (error instanceof ImageInputError) throw error;
    if (error instanceof Error && /pixel limit/i.test(error.message)) {
      throw new ImageInputError("图片分辨率过高，请先缩小后再上传。", 413);
    }
    throw invalid();
  } finally {
    decoding--;
  }
}
