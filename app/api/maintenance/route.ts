import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import {
  acquireMaintenanceScanSlot,
  collectMaintenanceOverview,
  generateLocalMaintenanceReport,
  reserveMaintenanceScan,
  releaseMaintenanceScanSlot,
} from "../../../lib/maintenance-agent";
import { localMaintenanceConflict } from "./actions/server-mode";

const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" };
const allowedPostFields = new Set(["companyId"]);

export async function GET(request: Request) {
  try {
    const companyId = positiveInteger(new URL(request.url).searchParams.get("companyId"));
    if (!companyId) return Response.json({ error: "请选择有效的公司" }, { status: 400, headers: noStoreHeaders });
    await requireCompanyPermission(request, companyId, "maintenance.read");
    const conflict = localMaintenanceConflict();
    if (conflict) return conflict;
    const [overview, recentRuns] = await Promise.all([
      collectMaintenanceOverview(companyId),
      loadRecentRuns(companyId),
    ]);
    return Response.json({ overview, recentRuns }, { headers: noStoreHeaders });
  } catch (error) {
    return jsonError(error, "系统运维状态加载失败");
  }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) return Response.json({ error: "运维请求不是有效的 JSON 对象" }, { status: 400, headers: noStoreHeaders });
    if ("mode" in payload || "question" in payload) {
      return Response.json({ error: "本地手动巡检与 AI 问答功能已停用，请使用系统状态页或一键处理", code: "maintenance_interaction_removed" }, { status: 410, headers: noStoreHeaders });
    }
    if (Object.keys(payload).some(key => !allowedPostFields.has(key))) {
      return Response.json({ error: "运维请求包含未允许的字段" }, { status: 400, headers: noStoreHeaders });
    }
    const companyId = positiveInteger(payload.companyId);
    if (!companyId) return Response.json({ error: "请选择有效的公司" }, { status: 400, headers: noStoreHeaders });
    const auth = await requireCompanyPermission(request, companyId, "maintenance.run");
    const conflict = localMaintenanceConflict();
    if (conflict) return conflict;
    const retryAfter = reserveMaintenanceScan(companyId, auth.user.id);
    if (retryAfter) return Response.json({ error: "本地主机巡检请求过于频繁，请稍后再试", retryAfter }, { status: 429, headers: { ...noStoreHeaders, "Retry-After": String(retryAfter) } });

    if (!acquireMaintenanceScanSlot(companyId)) {
      return Response.json({ error: "当前公司已有一项系统运维巡检正在运行，请稍后再试" }, { status: 429, headers: { ...noStoreHeaders, "Retry-After": "10" } });
    }
    try {
      const overview = await collectMaintenanceOverview(companyId);
      const report = generateLocalMaintenanceReport(overview);
      const runId = crypto.randomUUID();
      const db = await ensureDatabase();
      await db.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,?,?,?,?)`).bind(
        companyId,
        auth.user.id,
        auth.user.displayName,
        "run_maintenance_diagnostics",
        "maintenance_agent",
        runId,
        JSON.stringify({
          success: true,
          mode: "one_click_preflight",
          aiUsed: false,
          provider: "rules",
          model: "内置主机规则巡检",
          riskLevel: report.riskLevel,
          findingCount: overview.findings.length,
          policyVersion: overview.assistant.policyVersion,
        }),
      ).run();
      return Response.json({ runId, overview, report }, { headers: noStoreHeaders });
    } finally {
      releaseMaintenanceScanSlot(companyId);
    }
  } catch (error) {
    return jsonError(error, "系统运维巡检失败");
  }
}

async function loadRecentRuns(companyId: number) {
  const db = await ensureDatabase();
  const result = await db.prepare(`SELECT id,actor,action,entity_id,detail_json,created_at
    FROM audit_logs WHERE company_id=? AND entity_type='maintenance_agent'
    ORDER BY id DESC LIMIT 12`).bind(companyId).all<Record<string, unknown>>();
  return result.results.map(row => {
    const detail = safeDetail(row.detail_json);
    return {
      auditId: Number(row.id),
      runId: String(row.entity_id),
      actor: String(row.actor).slice(0, 100),
      action: row.action === "ask_maintenance_agent" ? "历史 AI 运维问答（已停用）" : "系统巡检",
      riskLevel: detail.riskLevel === "degraded" || detail.riskLevel === "attention" || detail.riskLevel === "healthy" ? detail.riskLevel : "attention",
      findingCount: nonNegativeInteger(detail.findingCount),
      aiUsed: detail.aiUsed === true,
      model: typeof detail.model === "string" ? detail.model.slice(0, 100) : "内置规则巡检",
      createdAt: new Date(String(row.created_at)).toISOString(),
    };
  });
}

function safeDetail(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function positiveInteger(value: unknown) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function nonNegativeInteger(value: unknown) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}
