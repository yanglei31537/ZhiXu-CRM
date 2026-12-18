import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";

type RouteContext = { params: Promise<{ id: string }> };

export async function PUT(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = (await context.params).id;
    if (!id) return Response.json({ error: "审核任务编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json() as { status?: string; reason?: string };
    if (payload.status !== "rejected") return Response.json({ error: "该接口仅允许驳回待审核任务" }, { status: 400 });
    const nextStatus = "rejected" as const;
    const db = await ensureDatabase();
    const review = await db.prepare("SELECT id,company_id,source_document_id,status FROM review_tasks WHERE id=?").bind(id).first<Record<string, unknown>>();
    if (!review) return Response.json({ error: "审核任务不存在" }, { status: 404 });
    const companyId = Number(review.company_id);
    const auth = await requireCompanyPermission(request, companyId, "reviews.approve");
    const outcome = await db.transaction(async transaction => {
      const locked = await transaction.prepare("SELECT status FROM review_tasks WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<{ status: string }>();
      if (!locked) return "missing" as const;
      if (locked.status !== "pending") return "processed" as const;
      await transaction.batch([
        transaction.prepare("UPDATE review_tasks SET status=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status=?")
          .bind(nextStatus, id, companyId, locked.status),
        transaction.prepare("UPDATE document_extraction_rows SET status='rejected',updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND source_document_id=? AND status='pending'")
          .bind(companyId, String(review.source_document_id)),
        transaction.prepare("UPDATE source_documents SET status='rejected' WHERE id=? AND company_id=? AND status='extracted'")
          .bind(String(review.source_document_id), companyId),
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
          .bind(companyId, auth.user.id, auth.user.displayName, nextStatus, "review", id, JSON.stringify({ reason: String(payload.reason ?? "").slice(0, 1000), from: locked.status })),
      ]);
      return "updated" as const;
    });
    if (outcome === "missing") return Response.json({ error: "审核任务不存在" }, { status: 404 });
    if (outcome === "processed") return Response.json({ error: "该审核任务已处理，不能再次驳回" }, { status: 409 });
    return Response.json({ ok: true });
  } catch (error) { return jsonError(error); }
}
