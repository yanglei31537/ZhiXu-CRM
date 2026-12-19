import { randomUUID } from "node:crypto";
import { ensureDatabase } from "../db/runtime";
import { AuthError, requireCompanyPermission } from "./auth";
import type { AiScope } from "./ai-assistant-service";

// Check membership before a more specific permission so denied attempts can be
// attributed without trusting an employee, company name or role from the client.
export async function aiScopeFor(request: Request, companyId: number): Promise<AiScope> {
  const auth = await requireCompanyPermission(request, companyId, "company.read");
  return { companyId, userId: auth.user.id, permissions: auth.permissions,
    authorize: async permission => {
      const current = await requireCompanyPermission(request, companyId, permission);
      if (current.user.id !== auth.user.id || !auth.permissions.includes(permission)
        || auth.permissions.some(grant => !current.permissions.includes(grant))) {
        throw new AuthError("账号或权限已变化，请刷新重试", 403, "permission_denied");
      }
    } };
}

// A public request cannot supply this marker in headers or JSON. Only the
// in-process handoff to the regular CSV importer is marked.
export const assistantImports = new WeakSet<Request>();

type AiAction = "ai_batch_read" | "ai_batch_preview" | "ai_query_request" | "ai_chat" | "ai_file_chat" | "ai_draft_save" | "ai_confirm"
  | "ai_mail_save" | "ai_mail_send" | "ai_import_preview" | "ai_import_commit" | "ai_paper"
  | "ai_business_options" | "ai_mail_options";
type AiStatus = "completed" | "failed" | "denied" | "needs_input" | "unknown";
type AuditScope = Pick<AiScope, "companyId" | "userId">;
type AuditMeta = { taskId?: string; rowCount?: number; errorCount?: number; fileCount?: number; capability?: string };

export function auditFailure(error: unknown): AiStatus {
  return error instanceof AuthError && [401, 403].includes(error.status) ? "denied" : "failed";
}

// Only for attempts without their own transactional audit entry. Never retry a
// completed action or discard its receipt if writing this extra event fails.
export async function auditAi(scope: AuditScope | undefined, action: AiAction, status: AiStatus, meta: AuditMeta = {}) {
  if (!scope) return;
  try {
    const db = await ensureDatabase();
    const { rowCount, errorCount, fileCount, capability } = meta;
    await db.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) SELECT ?,id,display_name,?,'ai_task',?,? FROM users WHERE id=?")
      .bind(scope.companyId, action, meta.taskId || randomUUID(), JSON.stringify({ status, rowCount, errorCount, fileCount, capability }), scope.userId).run();
  } catch {
    console.warn("AI 操作记录写入失败", action);
  }
}
