import { ensureDatabase } from "../../../../../db/runtime";
import { AuthError, requireCompanyPermission } from "../../../../../lib/auth";
import { noStore } from "../../../../../lib/enterprise-api-security";
import { reviewSourceImage, type ReviewSource } from "../../../../../lib/review-source-image";
import { ImageInputError } from "../../../../../lib/safe-image";

export const runtime = "nodejs";

const privacy = {
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
};
const fail = (status: number, error: string) => noStore(Response.json({ error }, { status, headers: privacy }));

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const query = new URL(request.url).searchParams;
    const company = query.get("companyId") ?? "";
    const companyId = Number(company);
    if (!/^RV-\d{8}-[A-F0-9]{16}$/.test(id) || query.size !== 1 ||
        !/^[1-9]\d{0,9}$/.test(company) || companyId > 2147483647) {
      return fail(400, "请指定有效的公司和审核任务。");
    }
    const site = request.headers.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") return fail(403, "请在审核中心查看原图。");
    const auth = await requireCompanyPermission(request, companyId, "reviews.read");
    const expected = request.headers.get("x-zhixu-account");
    if (!auth.permissions.includes("reviews.approve") || (expected !== null && expected !== String(auth.user.id))) {
      return fail(403, "当前账号无权查看审核原图。");
    }
    const db = await ensureDatabase();
    const source = await db.prepare(
      "SELECT d.id,d.object_key,d.original_name,d.content_type,d.size,i.preview_encrypted FROM review_tasks r " +
      "JOIN source_documents d ON d.company_id=r.company_id AND d.id=r.source_document_id " +
      "LEFT JOIN capture_images i ON i.company_id=d.company_id AND i.document_id=d.id " +
      "WHERE r.company_id=? AND r.id=?"
    ).bind(companyId, id).first<ReviewSource>();
    if (!source) return fail(404, "本公司没有对应的审核原件。");
    const jpeg = await reviewSourceImage(companyId, source);
    if (!jpeg) return noStore(new Response(null, { status: 204, headers: privacy }));
    return noStore(new Response(new Uint8Array(jpeg), { headers: { ...privacy, "Content-Type": "image/jpeg" } }));
  } catch (error) {
    if (error instanceof AuthError || error instanceof ImageInputError) return fail(error.status, error.message);
    return fail(500, "审核原图读取失败，请稍后重试。");
  }
}
