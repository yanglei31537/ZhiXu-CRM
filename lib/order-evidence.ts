import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { assertOnlyKeys, optionalText, plainObject } from "./enterprise-api-security";
import { normalizeImage, ImageInputError } from "./safe-image";
import { encryptSecret } from "./secrets";
import { decodeUpload } from "./upload-bytes";

type Part = { part: number; body: string };

// Decode before opening the database transaction. Persist only normalized images.
export async function prepareEvidence(value: unknown): Promise<Part[]> {
  if (value === undefined) return [];
  const input = plainObject(value, "订单附件");
  assertOnlyKeys(input, ["note", "images"]);
  const note = optionalText(input.note, "订单备注", 2000);
  const images = input.images ?? [];
  if (!Array.isArray(images) || images.length > 4)
    throw new AuthError("订单最多附 4 张图片。", 400, "order_image_count");
  const parts: Part[] = [];
  if (note) parts.push({part: 0, body: await encryptSecret(note)});
  let size = 0;
  for (const [index, raw] of images.entries()) {
    const img = plainObject(raw, "客户订单图片");
    assertOnlyKeys(img, ["mime", "data"]);
    const bytes = decodeUpload(img.data, 8 * 1024 * 1024);
    size += bytes.length;
    if (size > 12 * 1024 * 1024) throw new AuthError("图片合计不能超过 12 MB。", 413, "order_images_size");
    try {
      const jpeg = await normalizeImage(bytes, String(img.mime), "assistant");
      parts.push({part: index + 1, body: await encryptSecret(jpeg.toString("base64"))});
    } catch (err) {
      if (err instanceof ImageInputError) throw new AuthError("第 " + (index+1) + " 张图片：" + err.message, err.status, "invalid_order_image");
      throw err;
    }
  }
  return parts;
}

export async function saveEvidence(tx: PostgresDatabase, companyId: number, orderId: number, parts: Part[]) {
  for (const {part, body} of parts) {
    await tx.prepare("INSERT INTO order_evidence(company_id, order_id, part, body_encrypted) VALUES (?,?,?,?)")
      .bind(companyId, orderId, part, body).run();
  }
}
