import { createHash, randomUUID } from "node:crypto";
import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import { aiScopeFor, auditAi, auditFailure } from "../../../../lib/ai-audit";
import { readBoundedFormRequest, validatePaperFile } from "../../../../lib/bounded-form-request";
import { processIntake } from "../../../../lib/intake-service";
import { aiUuid, readAiConversation, type AiScope } from "../../../../lib/ai-assistant-service";
import { noStore, positiveInteger } from "../../../../lib/enterprise-api-security";
import type { AiResult } from "../../../../lib/ai-assistant-types";
import { captureAiDiagnostic } from "../../../../lib/ai-assistant-diagnostics";
export const runtime = "nodejs";
export async function POST(request: Request) {
  let attempted: AiScope | undefined, claimedId: string | undefined;
  try {
    requireMutationOrigin(request); await requireUser(request);
    const form = await readBoundedFormRequest(request), companyId = positiveInteger(form.get("companyId"), "公司");
    const scope = await aiScopeFor(request, companyId);
    attempted = scope;
    await scope.authorize("intake.create"); await scope.authorize("reviews.read");
    const conversationId = aiUuid(form.get("conversationId"), "会话"), requestId = aiUuid(form.get("requestId"), "请求");
    const file = form.get("file");
    if (!(file instanceof File)) throw new AuthError("请选择纸质单据照片或 PDF", 400, "file_missing");
    await validatePaperFile(file);
    const fingerprint = createHash("sha256").update(Buffer.from(await file.arrayBuffer())).update(`:${file.type}:orders.capture`).digest("hex");
    const db = await ensureDatabase();
    const taskId = await db.transaction(async tx => {
      const conversation = await tx.prepare("SELECT id FROM ai_conversations WHERE id=? AND company_id=? AND user_id=? FOR UPDATE").bind(conversationId, companyId, scope.userId).first();
      if (!conversation) throw new AuthError("会话不存在或不可访问", 404, "conversation_missing");
      const previous = await tx.prepare("SELECT id,fingerprint FROM ai_tasks WHERE conversation_id=? AND request_id=?").bind(conversationId, requestId).first<{ id: string; fingerprint: string }>();
      if (previous) { if (previous.fingerprint !== fingerprint) throw new AuthError("此请求编号已用于其他文件", 409, "request_conflict"); return previous.id; }
      await tx.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").bind(`ai-assistant:${companyId}:${scope.userId}`).run();
      const active = await tx.prepare("SELECT id FROM ai_tasks WHERE company_id=? AND user_id=? AND status='running' AND lease_until>now() LIMIT 2").bind(companyId, scope.userId).all();
      if (active.results.length >= 2) throw new AuthError("请等待正在处理的 AI 任务完成", 429, "ai_rate_limited");
      const expired: AiResult = { status: "failed", capability: "orders.capture", mode: "direct", text: "上次识别已超时，请重新上传。" };
      await tx.prepare("UPDATE ai_tasks SET status='failed',result_json=?::jsonb WHERE conversation_id=? AND status='running' AND lease_until<=now()").bind(JSON.stringify(expired), conversationId).run();
      if (await tx.prepare("SELECT id FROM ai_tasks WHERE conversation_id=? AND status='running'").bind(conversationId).first()) throw new AuthError("当前会话仍有任务处理中", 409, "ai_task_running");
      const id = randomUUID();
      await tx.prepare("INSERT INTO ai_tasks(id,conversation_id,company_id,user_id,request_id,fingerprint,input,module,lease_until) VALUES (?,?,?,?,?,?,?,'intake',now()+interval '5 minutes')")
        .bind(id, conversationId, companyId, scope.userId, requestId, fingerprint, `纸质单据：${file.name.slice(0,120)}`).run();
      return id;
    });
    // Exactly one worker claims intake. Replays return the persisted task.
    const current = await db.prepare("SELECT result_json,status FROM ai_tasks WHERE id=?").bind(taskId).first<{ result_json: AiResult | null; status: string }>();
    const claim = await db.prepare("UPDATE ai_tasks SET diagnostic_json=?::jsonb WHERE id=? AND status='running' AND lease_until>now() AND diagnostic_json IS NULL RETURNING id")
      .bind(JSON.stringify({ stage: "paper.claimed" }), taskId).first();
    if (claim && current?.status === "running") {
      claimedId = taskId;
      const intakeForm = new FormData(); intakeForm.set("companyId", String(companyId)); intakeForm.set("file", file);
      const headers = new Headers(request.headers); headers.delete("content-type"); headers.delete("content-length");
      const intakeRequest = new Request(request.url, { method: "POST", headers, body: intakeForm });
      const response = await processIntake(intakeRequest, async (tx, receipt) => {
        await scope.authorize("intake.create"); await scope.authorize("reviews.read");
        const result: AiResult = { status: "completed", capability: "orders.capture", mode: "model", reviewId: receipt.reviewId,
          text: `已识别并填写审核单 ${receipt.reviewId}。${receipt.riskCount ? `有 ${receipt.riskCount} 项需要核对。` : "请核对原图和明细。"}确认入库前不会产生正式订单。${file.type.startsWith("image/") ? "审核通过后，照片将自动附在订单备注里。" : ""}`,
          card: { title: "纸质订单识别", columns: [{ key: "customer", label: "客户" }, { key: "department", label: "部门" }, { key: "date", label: "订单日期" }, { key: "product", label: "商品" }, { key: "quantity", label: "数量" }],
            rows: receipt.extraction.rows.slice(0,20).map(row => ({ customer: row.customerName, department: row.departmentName, date: row.orderDate, product: row.productName || row.productCode, quantity: String(row.quantity ?? "") })), source: `原始单据 ${receipt.documentId}`, observedAt: new Date().toISOString(), truncated: receipt.extraction.rows.length > 20 } };
        const saved = await tx.prepare("UPDATE ai_tasks SET status='completed',result_json=?::jsonb,diagnostic_json=NULL,updated_at=now() WHERE id=? AND status='running' AND lease_until>now() RETURNING id")
          .bind(JSON.stringify(result), taskId).first();
        if (!saved) throw new AuthError("识别任务已过期，本次入库已取消，请重试", 409, "paper_task_expired");
        await tx.prepare("UPDATE ai_conversations SET pending_json=NULL,updated_at=now(),title=CASE WHEN title='新会话' THEN ? ELSE title END WHERE id=?").bind(`纸质单据 ${file.name.slice(0,60)}`, conversationId).run();
      });
      if (!response.ok) {
        await auditAi(scope, "ai_paper", [401,403].includes(response.status) ? "denied" : "failed", { taskId });
        attempted = undefined;
        const detail = await response.json().catch(() => ({}));
        const result: AiResult = { status: "failed", capability: "orders.capture", mode: "model", text: "纸质单据识别未完成，未创建正式订单。请检查图片清晰度及公司 AI 服务配置后重试。" };
        await db.prepare("UPDATE ai_tasks SET status='failed',result_json=?::jsonb,diagnostic_json=?::jsonb,updated_at=now() WHERE id=? AND status='running'")
          .bind(JSON.stringify(result), JSON.stringify(captureAiDiagnostic(new Error(String(detail.error || "识别失败")), "paper.extract")), taskId).run();
      }
    }
    attempted = undefined;
    await scope.authorize("intake.create"); await scope.authorize("reviews.read");
    const view = await readAiConversation(db, scope, conversationId);
    return noStore(Response.json({ task: view.tasks.find(task => task.id === taskId) }));
  } catch (error) {
    await auditAi(attempted, "ai_paper", auditFailure(error), { taskId: claimedId });
    return noStore(jsonError(error));
  }
}
