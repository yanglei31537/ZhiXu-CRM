import { randomUUID } from "node:crypto";
import { after } from "next/server";
import { ensureDatabase, jsonError } from "../../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../../../lib/auth";
import {
  MigrationV2Error,
  jsonObject,
  positiveCompanyId,
  processMigrationAnalysisQueue,
} from "../../../../../../lib/migration-v2";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    requireMutationOrigin(request);
    const { id: projectId } = await context.params;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "请求数据无效" }, { status: 400 });
    const input = body as Record<string, unknown>;
    for (const key of Object.keys(input)) {
      if (!["companyId", "fileIds"].includes(key)) return Response.json({ error: `不支持的请求字段：${key}` }, { status: 400 });
    }
    const companyId = positiveCompanyId(input.companyId);
    const auth = await requireCompanyPermission(request, companyId, "migrations.analyze");
    const requestedFileIds = fileIds(input.fileIds);
    const db = await ensureDatabase();
    const queued = await db.transaction(async transaction => {
      const project = await transaction.prepare("SELECT id,status FROM migration_projects WHERE id=? AND company_id=? FOR UPDATE")
        .bind(projectId, companyId).first<Record<string, unknown>>();
      if (!project) throw new MigrationV2Error("迁移项目不存在或不属于当前公司", 404, "project_not_found");
      if (["committing", "committed", "cancelled"].includes(String(project.status))) {
        throw new MigrationV2Error("当前项目状态不允许发起分析", 409, "project_state_conflict");
      }
      const parameters: Array<string | number> = [companyId, projectId];
      let filter = "";
      if (requestedFileIds.length) {
        filter = ` AND id IN (${requestedFileIds.map(() => "?").join(",")})`;
        parameters.push(...requestedFileIds);
      }
      const candidates = await transaction.prepare(`SELECT id,mapping_json FROM migration_files
        WHERE company_id=? AND project_id=? AND status IN ('uploaded','failed')${filter}
        ORDER BY sort_order,created_at,id LIMIT 10 FOR UPDATE`).bind(...parameters).all<Record<string, unknown>>();
      const inProgress = await transaction.prepare(`SELECT id,mapping_json FROM migration_files
        WHERE company_id=? AND project_id=? AND status='analyzing'${filter}
        ORDER BY sort_order,created_at,id LIMIT 10 FOR UPDATE`).bind(...parameters).all<Record<string, unknown>>();
      const staleBefore = Date.now() - 15 * 60_000;
      const stale = inProgress.results.filter(file => {
        const analysis = jsonObject(jsonObject(file.mapping_json).analysis);
        if (!["queued", "running"].includes(String(analysis.state))) return false;
        const heartbeat = Date.parse(String(analysis.startedAt ?? analysis.requestedAt ?? ""));
        return !Number.isFinite(heartbeat) || heartbeat <= staleBefore;
      });
      const queueItems = [
        ...candidates.results.map(file => ({ file, recovered: false })),
        ...stale.map(file => ({ file, recovered: true })),
      ].slice(0, 10);
      if (!queueItems.length) throw new MigrationV2Error("没有可排队分析的文件；新鲜运行中的任务不会重复排队", 409, "no_analyzable_files");
      const queuedAt = new Date().toISOString();
      const recoveredFileIds: string[] = [];
      for (const item of queueItems) {
        const file = item.file;
        const protectedRecord = await transaction.prepare(`SELECT r.id FROM migration_records r WHERE r.company_id=? AND r.project_id=? AND r.file_id=?
          AND (r.revision>1 OR r.status='committed' OR EXISTS (SELECT 1 FROM migration_results mr WHERE mr.company_id=r.company_id AND mr.record_id=r.id)
            OR EXISTS (SELECT 1 FROM migration_record_versions mv WHERE mv.company_id=r.company_id AND mv.record_id=r.id)) LIMIT 1`)
          .bind(companyId, projectId, String(file.id)).first();
        if (protectedRecord) throw new MigrationV2Error("文件已有人工修改或入库记录，不能重新分析覆盖；请在工作区修正", 409, "migration_file_has_history");
        const mapping = jsonObject(file.mapping_json);
        const previous = jsonObject(mapping.analysis);
        const runId = randomUUID();
        mapping.analysis = {
          state: "queued", requestedAt: queuedAt, requestedByUserId: auth.user.id,
          requestedByName: auth.user.displayName, runId,
          ...(item.recovered ? { recoveredAt: queuedAt, recoveredFromState: String(previous.state ?? "") } : {}),
        };
        const allowedStatus = item.recovered ? "status='analyzing'" : "status IN ('uploaded','failed')";
        await transaction.prepare(`UPDATE migration_files SET status='analyzing',mapping_json=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND project_id=? AND company_id=? AND ${allowedStatus}`)
          .bind(JSON.stringify(mapping), String(file.id), projectId, companyId).run();
        if (item.recovered) recoveredFileIds.push(String(file.id));
      }
      await transaction.prepare(`UPDATE migration_projects SET status='analyzing',revision=revision+1,
        updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`).bind(projectId, companyId).run();
      const queuedFileIds = queueItems.map(item => String(item.file.id));
      await transaction.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
        companyId, auth.user.id, auth.user.displayName, "queue_migration_analysis", "migration_project", projectId,
        JSON.stringify({ fileIds: queuedFileIds, recoveredFileIds, queuedAt, backgroundMode: "next_after" }),
      ).run();
      if (recoveredFileIds.length) {
        await transaction.prepare(`INSERT INTO audit_logs
          (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
          companyId, auth.user.id, auth.user.displayName, "recover_migration_analysis", "migration_project", projectId,
          JSON.stringify({ recoveredFileIds, staleAfterMinutes: 15, recoveredAt: queuedAt }),
        ).run();
      }
      return { ids: queuedFileIds, recoveredFileIds };
    });

    // Next.js `after` keeps the response non-blocking on the self-hosted Windows
    // service. Queue state remains in PostgreSQL, so a later request can safely
    // retry; this is not a replacement for the durable Worker needed by 10GB files.
    after(async () => {
      await processMigrationAnalysisQueue({ companyId, projectId, maxFiles: Math.min(queued.ids.length, 10) });
    });
    return Response.json({
      projectId, status: "analyzing", queuedFileIds: queued.ids, recoveredFileIds: queued.recoveredFileIds,
      worker: { mode: "in_process_after", durableExternalWorker: false },
      limitation: "15 分钟无心跳的遗留任务可安全重新排队；10GB 迁移仍必须使用独立持久 Worker。",
    }, { status: 202, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof MigrationV2Error) return Response.json({ error: error.message, code: error.code, ...error.detail }, { status: error.status });
    return jsonError(error);
  }
}

function fileIds(value: unknown) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 10) throw new MigrationV2Error("fileIds 必须是最多 10 项的数组", 400, "invalid_file_ids");
  const result = value.map(item => String(item).trim());
  if (result.some(item => !/^[A-Za-z0-9_-]{3,100}$/.test(item)) || new Set(result).size !== result.length) {
    throw new MigrationV2Error("fileIds 包含无效或重复编号", 400, "invalid_file_ids");
  }
  return result;
}
