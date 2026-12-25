import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { AuthError, requireCompanyPermission } from "../../../../../lib/auth";
import { noStore, positiveInteger } from "../../../../../lib/enterprise-api-security";
import { decryptSecret } from "../../../../../lib/secrets";
import { reviewSourceImage, type ReviewSource } from "../../../../../lib/review-source-image";
import { ImageInputError } from "../../../../../lib/safe-image";

export async function GET(request: Request, ctx: {params: Promise<{id: string}>}) {
  try {
    const params = new URL(request.url).searchParams;
    const company = positiveInteger(params.get("companyId"), "公司");
    const order = positiveInteger((await ctx.params).id, "订单");
    const auth = await requireCompanyPermission(request, company, "orders.read");
    const db = await ensureDatabase();
    const missing = () => noStore(Response.json({error:"没有找到此订单或附件"}, {status:404}));
    const requested = params.has("image");
    // Resolve the source through the posted order, never through a caller-provided document ID.
    // An approved statement can generate several orders. They all reference the same photograph.
    const captured = await db.prepare(`SELECT d.id,d.object_key,d.original_name,d.content_type,d.size,
        i.actor_id,i.origin,${requested ? "i.preview_encrypted" : "NULL AS preview_encrypted"}
      FROM orders o
      JOIN source_documents d ON d.id=o.source_document_id AND d.company_id=o.company_id
      JOIN review_tasks r ON r.source_document_id=d.id AND r.company_id=d.company_id AND r.status='approved'
      LEFT JOIN capture_images i ON i.document_id=d.id AND i.company_id=d.company_id
      WHERE o.company_id=? AND o.id=? AND d.content_type IN ('image/jpeg','image/png','image/webp')`)
      .bind(company,order).first<ReviewSource & {actor_id:number|null;origin:string|null}>();
    if (captured) {
      const allowed = captured.actor_id === auth.user.id ||
        (auth.permissions.includes("reviews.read") && auth.permissions.includes("reviews.approve"));
      if (!requested) {
        const origin = captured.origin === "ai_assistant" ? "AI 助手" : captured.origin === "intake" ? "智能采集" : "纸质单据";
        const note = origin + " · 审核入库" + (allowed ? "，下附客户订单照片。" : "，原图仅限上传人和有审核权限的成员查看。");
        return noStore(Response.json({note, count:allowed ? 1 : 0}));
      }
      if (!allowed) return noStore(Response.json({error:"当前账号无权查看单据原图。"},{status:403}));
      if (params.get("image") !== "1") return missing();
      const jpeg = await reviewSourceImage(company, captured);
      if (!jpeg) return missing();
      return noStore(new Response(new Uint8Array(jpeg), {headers:{"Content-Type":"image/jpeg",
        "Cross-Origin-Resource-Policy":"same-origin", "X-Content-Type-Options":"nosniff"}}));
    }
    if (params.has("image")) {
      const part = positiveInteger(params.get("image"), "图片");
      if (part > 4) throw new AuthError("图片编号无效", 400, "invalid_image");
      const image = await db.prepare("SELECT body_encrypted FROM order_evidence WHERE company_id=? AND order_id=? AND part=?")
        .bind(company, order, part).first<{body_encrypted:string}>();
      if (!image) return missing();
      const bytes = Buffer.from(await decryptSecret(image.body_encrypted), "base64");
      return noStore(new Response(new Uint8Array(bytes), {headers:{"Content-Type":"image/jpeg","X-Content-Type-Options":"nosniff"}}));
    }
    const record = await db.prepare(`SELECT n.body_encrypted AS note,
        (SELECT count(*)::int FROM order_evidence p WHERE p.company_id=o.company_id AND p.order_id=o.id AND p.part>0) AS count
      FROM orders o LEFT JOIN order_evidence n ON n.company_id=o.company_id AND n.order_id=o.id AND n.part=0
      WHERE o.company_id=? AND o.id=?`).bind(company,order).first<{note:string|null;count:number}>();
    if (!record) return missing();
    return noStore(Response.json({note:record.note ? await decryptSecret(record.note) : "", count:Number(record.count)}));
  } catch (error) {
    if (error instanceof ImageInputError) return noStore(Response.json({error:error.message},{status:error.status}));
    return noStore(jsonError(error));
  }
}
