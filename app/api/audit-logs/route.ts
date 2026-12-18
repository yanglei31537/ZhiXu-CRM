import { ensureDatabase, jsonError } from "../../../db/runtime";
import { presentAuditLog } from "../../../lib/audit-log";
import { requireCompanyPermission } from "../../../lib/auth";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"));
    if (!companyId) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "audit.read");

    const beforeId = optionalPositiveInteger(params.get("beforeId"));
    if (beforeId === false) return Response.json({ error: "日志游标无效" }, { status: 400 });
    const limit = Math.min(100, Math.max(20, Number.parseInt(params.get("limit") ?? "50", 10) || 50));
    const db = await ensureDatabase();
    const result = beforeId
      ? await db.prepare(`SELECT a.id,a.company_id,a.actor_user_id,a.actor,a.action,a.entity_type,a.entity_id,a.detail_json,a.created_at,
          c.name AS company_name,COALESCE(u.username,'') AS actor_username
        FROM audit_logs a JOIN companies c ON c.id=a.company_id
        LEFT JOIN users u ON u.id=a.actor_user_id
        WHERE a.company_id=? AND a.id<? ORDER BY a.id DESC LIMIT ?`).bind(companyId, beforeId, limit + 1).all<Record<string, unknown>>()
      : await db.prepare(`SELECT a.id,a.company_id,a.actor_user_id,a.actor,a.action,a.entity_type,a.entity_id,a.detail_json,a.created_at,
          c.name AS company_name,COALESCE(u.username,'') AS actor_username
        FROM audit_logs a JOIN companies c ON c.id=a.company_id
        LEFT JOIN users u ON u.id=a.actor_user_id
        WHERE a.company_id=? ORDER BY a.id DESC LIMIT ?`).bind(companyId, limit + 1).all<Record<string, unknown>>();

    const hasMore = result.results.length > limit;
    const rows = result.results.slice(0, limit);
    const logs = rows.map(presentAuditLog);
    return Response.json({
      logs,
      hasMore,
      nextCursor: hasMore && logs.length ? logs[logs.length - 1].id : null,
      refreshedAt: new Date().toISOString(),
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return jsonError(error, "操作日志加载失败");
  }
}

function positiveInteger(value: string | null) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function optionalPositiveInteger(value: string | null): number | false | null {
  if (value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : false;
}
