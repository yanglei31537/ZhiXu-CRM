import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createId } from "../db/runtime";
import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError, type CompanyPermission } from "./auth";
import { encryptSecret } from "./secrets";
import { getObjectStorage } from "./storage";
import { assertOnlyKeys, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { fault, type Row } from "./migration-workspace-model";
import { MigrationV2Error } from "./migration-v2";
import { checkMapping, draftMapping, hashBytes, mappedRecord, parsePackage, planBatches, readPackage, verifyCsvSegment, type SourceFile } from "./growth-migration-input";
import { executeBatch, readBatch, type Actor, type BatchRow, type JobRow } from "./growth-migration-batch";
import { phases, type Batch, type Config, type Job, type MigrationIndex, type Phase, type Report, type Summary } from "./growth-migration-config";

type Context = { companyId: number; user: Actor; permissions: CompanyPermission[] };
const actions = ["confirm", "validate", "approve", "commit", "retry", "cancel", "remap"] as const;
type Action = typeof actions[number];

export function requireMigrationAccess(ctx: Context, ...needed: CompanyPermission[]) {
  for (const permission of needed) if (!ctx.permissions.includes(permission)) throw new AuthError("缺少对应的迁移或业务权限", 403, "permission_denied");
}

function localFiles() {
  if (process.env.STORAGE_DRIVER !== "local" && (process.env.STORAGE_DRIVER || process.env.NODE_ENV === "production" || process.env.APP_ENV === "production"))
    throw fault("本地迁移仅在使用本地文件存储的服务上开放，不会把来源文件发往云端");
  return getObjectStorage();
}
const objectKey = (companyId: number, job: string, document: string) => "companies/" + companyId + "/repeat/" + job + "/" + document;
const summary = (row: Row): Summary => ({
  id: String(row.id), provider: String(row.provider), version: String(row.export_version), revision: Number(row.revision), count: Number(row.count),
  phase: row.phase as Summary["phase"], state: row.state as Summary["state"], updated: String(row.updated_at),
  segment: row.segment as Summary["segment"],
});

async function audit(db: Db, ctx: Context, id: string, action: Action | "upload", detail: Row) {
  await db.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?,'migration_repeat_job',?,?)`).bind(ctx.companyId, ctx.user.id, ctx.user.displayName, "migration_repeat_" + action, id, safeAuditJson(detail)).run();
}

async function loadJob(db: Db, companyId: number, id: string, lock = false) {
  const job = await db.prepare(`SELECT * FROM migration_repeat_jobs WHERE company_id=? AND id=?${lock ? " FOR UPDATE" : ""}`)
    .bind(companyId, id).first<JobRow & { updated_at: string }>();
  if (!job) throw fault("未找到当前公司的迁移任务", "repeat_not_found", 404);
  return job;
}

async function currentTemplate(db: Db, companyId: number, job: JobRow) {
  return db.prepare("SELECT revision,config FROM migration_source_templates WHERE company_id=? AND provider=? AND export_version=?")
    .bind(companyId, job.provider, job.export_version).first<{ revision: number; config: Config }>();
}

export async function migrationIndex(db: Db, companyId: number): Promise<MigrationIndex> {
  const jobs = await db.prepare(`SELECT id,provider,export_version,revision,manifest->>'count' AS count,manifest->'segment' AS segment,phase,state,updated_at
    FROM migration_repeat_jobs WHERE company_id=? ORDER BY (state IN ('complete','cancelled')),updated_at DESC,id LIMIT 500`).bind(companyId).all<Row>();
  const templates = await db.prepare(`SELECT provider,export_version AS version,revision FROM migration_source_templates
    WHERE company_id=? ORDER BY updated_at DESC LIMIT 100`).bind(companyId).all<MigrationIndex["templates"][number]>();
  return { templates: templates.results, jobs: jobs.results.map(summary) };
}

export async function migrationDetail(db: Db, companyId: number, id: string): Promise<Job> {
  return db.transaction(async tx => {
    const job = await loadJob(tx, companyId, id, true);
    const rows = await tx.prepare(`SELECT sequence,phase,state,row_count AS "rowCount",report - 'digest' AS report,project_id AS "projectId"
      FROM migration_repeat_batches WHERE company_id=? AND job_id=? ORDER BY sequence`).bind(companyId, id).all<Batch>();
    const known = job.state === "mapping" ? await currentTemplate(tx, companyId, job) : null;
    const draft = draftMapping(job.manifest, known?.config);
    return { ...summary({ ...job, count: job.manifest.count }), manifest: job.manifest, config: job.settings.rules ? job.settings : draft.config,
      changes: draft.changes, previousRevision: known?.revision ?? (job.state === "mapping" ? 0 : job.template_revision),
      batches: rows.results, approvedBy: job.approved_by };
  });
}

export async function migrationRows(db: Db, companyId: number, id: string, sequence: number, page: number) {
  const job = await loadJob(db, companyId, id);
  const batch = await db.prepare("SELECT * FROM migration_repeat_batches WHERE company_id=? AND job_id=? AND sequence=?")
    .bind(companyId, id, sequence).first<BatchRow>();
  if (!batch || !job.settings.rules || page > Math.ceil(batch.row_count / 50)) throw fault("没有可预览的批次或页码");
  const rows = (await readBatch(batch)).slice((page - 1) * 50, page * 50).map(input => {
    const { entity, normalized, externalKey, sheet } = mappedRecord(input, job.manifest, job.settings);
    const preview = Object.fromEntries(Object.entries(normalized).filter(([field]) => !["bankName","bankAccount","phone","taxNumber","invoiceAddress"].includes(field)));
    return { entity, sheet: sheet.name, file: job.manifest.segment?.name || job.manifest.files[sheet.file].name, row: input.row, externalKey, preview };
  });
  return { rows, page, pages: Math.ceil(batch.row_count / 50) };
}

export async function uploadMigration(db: Db, ctx: Context, system: unknown, version: unknown, file: SourceFile, segment?: unknown) {
  requireMigrationAccess(ctx, "migrations.create", "migrations.analyze");
  const provider = requiredText(system, "来源系统和账套", 100).toLowerCase(), exportVersion = requiredText(version, "导出版本", 60);
  if (/[\x00-\x1f]/.test(provider + exportVersion)) throw fault("来源名称和导出版本不允许控制字符");
  const storage = localFiles(), files = await readPackage(file), { manifest, data } = await parsePackage(files);
  if (segment !== undefined) verifyCsvSegment(segment, manifest, data);
  const fingerprint = manifest.files.map(f => [f.name, f.hash]).sort(([a], [b]) => a.localeCompare(b));
  const digest = hashBytes(JSON.stringify(manifest.segment ? [manifest.segment, fingerprint] : fingerprint));
  const id = createId("RPT"), keys: string[] = [];
  try {
    return await db.transaction(async tx => {
      await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-repeat-upload'),?)").bind(ctx.companyId).run();
      const previous = await tx.prepare(`SELECT id FROM migration_repeat_jobs WHERE company_id=? AND provider=? AND export_version=?
        AND source_hash=? AND state<>'cancelled'`).bind(ctx.companyId, provider, exportVersion, digest).first<{ id: string }>();
      if (previous) return { id: previous.id, existing: true };
      for (const [i, source] of files.entries()) {
        const descriptor = manifest.files[i], doc = createId("DOC"), key = objectKey(ctx.companyId, id, doc);
        keys.push(key);
        const type = /\.xlsx$/i.test(source.name) ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : /\.csv$/i.test(source.name) ? "text/csv" : "application/json";
        await storage.put(key, source.bytes, { originalName: source.name, contentType: type });
        descriptor.documentId = doc;
        await tx.prepare(`INSERT INTO source_documents(id,company_id,object_key,original_name,content_type,size,status,extraction_json)
          VALUES (?,?,?,?,?,?,'uploaded',?)`).bind(doc, ctx.companyId, key, source.name, type, source.bytes.length, JSON.stringify({ purpose: "repeat_migration", fileHash: descriptor.hash, jobId: id })).run();
      }
      await tx.prepare(`INSERT INTO migration_repeat_jobs(id,company_id,provider,export_version,source_hash,manifest,state,created_by)
        VALUES (?,?,?,?,?,?::jsonb,'mapping',?)`).bind(id, ctx.companyId, provider, exportVersion, digest, JSON.stringify(manifest), ctx.user.id).run();
      await audit(tx, ctx, id, "upload", { rowCount: manifest.count });
      return { id, existing: false };
    });
  } catch (error) {
    await Promise.all(keys.map(key => storage.delete(key).catch(() => undefined)));
    throw error;
  }
}

async function confirm(tx: Db, ctx: Context, job: JobRow, payload: Row) {
  if (payload.confirmed !== true) throw fault("请明确确认来源及映射规则");
  const config = checkMapping(payload.config, job.manifest);
  const storage = localFiles(), sources: SourceFile[] = [];
  for (const file of job.manifest.files) {
    const url = await storage.getSignedUrl(objectKey(ctx.companyId, job.id, file.documentId));
    const bytes = await readFile(fileURLToPath(url)).catch(() => null);
    if (!bytes || hashBytes(bytes) !== file.hash) throw fault("本地来源缺失或内容发生变化，请终止任务并重新上传");
    sources.push({ name: file.name, bytes });
  }
  const { data } = await parsePackage(sources);
  const chunks = planBatches(data, job.manifest, config);
  await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-repeat-template'),?)").bind(ctx.companyId).run();
  const prior = await currentTemplate(tx, ctx.companyId, job);
  if (payload.templateRevision !== (prior?.revision ?? 0)) throw fault("同一来源模板已由其他人更新，请刷新核对", "template_conflict", 409);
  const saved = job.manifest.segment ? { ...config, rules: [config.rules[0]] } : config;
  const template = await tx.prepare(`INSERT INTO migration_source_templates(company_id,provider,export_version,config,confirmed_by)
    VALUES (?,?,?,?::jsonb,?) ON CONFLICT(company_id,provider,export_version)
    DO UPDATE SET config=excluded.config,confirmed_by=excluded.confirmed_by,updated_at=now(),
      revision=migration_source_templates.revision+CASE WHEN migration_source_templates.config=excluded.config THEN 0 ELSE 1 END RETURNING revision`)
    .bind(ctx.companyId, job.provider, job.export_version, JSON.stringify(saved), ctx.user.id).first<{ revision: number }>();
  job.template_revision = template!.revision;
  for (const [i, chunk] of chunks.entries()) {
    const encrypted = await encryptSecret(JSON.stringify(chunk.records));
    await tx.prepare(`INSERT INTO migration_repeat_batches(company_id,job_id,sequence,phase,row_count,payload_encrypted)
      VALUES (?,?,?,?,?,?)`).bind(ctx.companyId, job.id, i + 1, chunk.phase, chunk.records.length, encrypted).run();
  }
  job.settings = config; job.phase = chunks[0].phase; job.state = "validating";
}

function batchFailure(error: unknown): Report {
  let message = "本批未写入，请检查来源、关联档案和本地服务后重试";
  if ((error instanceof MigrationV2Error || error instanceof AuthError) && error.status < 500) message = error.message;
  else if ((error as { code?: string })?.code === "23505") message = "来源或业务编码已存在，本批已回滚。请核对来源归属";
  else if ((error as { code?: string })?.code === "23503") message = "关联档案已变化，请重新核对";
  return { issues: [message.slice(0, 500)], issueCount: 1 };
}

async function step(tx: Db, ctx: Context, job: JobRow, commit: boolean) {
  const batch = await tx.prepare(`SELECT * FROM migration_repeat_batches WHERE company_id=? AND job_id=? AND phase=?
    AND state=? ORDER BY sequence LIMIT 1 FOR UPDATE`).bind(ctx.companyId, job.id, job.phase, commit ? "ready" : "pending").first<BatchRow>();
  if (!batch) throw fault("本阶段没有可执行的批次", "migration_repeat_state", 409);
  await tx.prepare("SAVEPOINT migration_repeat_batch").run();
  let report: Report, projectId: string | null = null;
  try {
    const result = await executeBatch(tx, ctx.companyId, ctx.user, job, batch, commit);
    report = result.report;
    if (commit) projectId = result.projectId;
    else await tx.prepare("ROLLBACK TO SAVEPOINT migration_repeat_batch").run();
  } catch (error) {
    await tx.prepare("ROLLBACK TO SAVEPOINT migration_repeat_batch").run();
    report = batchFailure(error);
  }
  await tx.prepare("RELEASE SAVEPOINT migration_repeat_batch").run();
  const state = report.issueCount ? "blocked" : commit ? "committed" : "ready";
  await tx.prepare(`UPDATE migration_repeat_batches SET state=?,report=?::jsonb,project_id=?,approved_by=?,reason=?,
    committed_at=CASE WHEN ? THEN now() ELSE NULL END WHERE company_id=? AND job_id=? AND sequence=?`)
    .bind(state, JSON.stringify(report), projectId, projectId ? job.approved_by : null, projectId ? job.reason : "", Boolean(projectId), ctx.companyId, job.id, batch.sequence).run();
  const next = await tx.prepare(`SELECT state,phase FROM migration_repeat_batches WHERE company_id=? AND job_id=? AND state<>'committed'
    AND (phase<>? OR state IN ('pending','blocked') OR ?) ORDER BY sequence LIMIT 1`)
    .bind(ctx.companyId, job.id, job.phase, commit).first<{ phase: Phase; state: string }>();
  if (report.issueCount) job.state = "blocked";
  else if (!commit) job.state = next?.phase === job.phase ? "validating" : "review";
  else if (!next) job.state = "complete";
  else if (next.phase !== job.phase) { job.phase = next.phase; job.state = "validating"; }
  return { batchNumber: batch.sequence, rowCount: batch.row_count, issueCount: report.issueCount, projectId };
}

function checkApprover(ctx: Context, phase: Phase) {
  requireMigrationAccess(ctx, "migrations.commit");
  if (phase === "orders") requireMigrationAccess(ctx, "orders.read", "orders.write", "records.correct");
  else if (phase === "product") requireMigrationAccess(ctx, "products.write", "products.import");
  else requireMigrationAccess(ctx, "customers.write");
}

export async function changeMigration(db: Db, ctx: Context, payload: Row) {
  const action = payload.action as Action, id = requiredText(payload.id, "任务编号", 100);
  if (!actions.includes(action)) throw fault("无效的迁移操作");
  const extra = action === "confirm" ? ["config", "templateRevision", "confirmed"] : action === "approve" ? ["reason", "confirmed"] : [];
  assertOnlyKeys(payload, ["id", "revision", "action", ...extra]);
  const allowed: Record<Action, string[]> = {
    confirm: ["mapping"], validate: ["validating"], approve: ["review"], commit: ["approved"], retry: ["blocked"],
    cancel: ["mapping", "validating", "blocked", "review", "approved"], remap: ["validating", "blocked", "review"],
  };
  return db.transaction(async tx => {
    const job = await loadJob(tx, ctx.companyId, id, true);
    if (action === "commit" || action === "approve" || (action === "cancel" && job.state === "approved")) checkApprover(ctx, job.phase);
    else requireMigrationAccess(ctx, "migrations.analyze");
    if (action === "confirm") requireMigrationAccess(ctx, "migrations.create");
    if (positiveInteger(payload.revision, "任务版本") !== job.revision || !allowed[action].includes(job.state))
      throw fault("任务进度已变化，请刷新后继续，不会重复提交", "migration_repeat_conflict", 409);
    const detail: Row = { phase: phases[job.phase] };
    if (action === "confirm") {
      await confirm(tx, ctx, job, payload);
      detail.templateRevision = job.template_revision; detail.rowCount = job.manifest.count;
    } else if (action === "validate" || action === "commit") {
      if (action === "commit" && ctx.user.id !== job.approved_by) throw fault("请由本次审批人继续写入", "repeat_approver", 403);
      Object.assign(detail, await step(tx, ctx, job, action === "commit"));
    } else if (action === "approve") {
      const reason = requiredText(payload.reason, "核对依据", 500);
      if (payload.confirmed !== true || reason.length < 4) throw fault("请核对本阶段完整数据、拆单及对账结果，并填写至少四字的依据");
      const result = await tx.prepare(`SELECT count(*)::int AS total, bool_and(state='ready') AS ready FROM migration_repeat_batches
        WHERE company_id=? AND job_id=? AND phase=? AND state<>'committed'`).bind(ctx.companyId, id, job.phase).first<Row>();
      if (!result?.ready || !result.total) throw fault("本阶段未全部校验通过");
      job.state = "approved"; job.approved_by = ctx.user.id; job.reason = reason; detail.reason = reason;
    } else if (action === "retry") {
      await tx.prepare(`UPDATE migration_repeat_batches SET state='pending',report='{}'::jsonb
        WHERE company_id=? AND job_id=? AND phase=? AND state<>'committed'`).bind(ctx.companyId, id, job.phase).run();
      job.state = "validating";
    } else if (action === "remap") {
      if (await tx.prepare("SELECT 1 FROM migration_repeat_batches WHERE company_id=? AND job_id=? AND state='committed'").bind(ctx.companyId, id).first())
        throw fault("已有批次入库，请保留结果并另传修正包");
      await tx.prepare("DELETE FROM migration_repeat_batches WHERE company_id=? AND job_id=?").bind(ctx.companyId, id).run();
      job.state = "mapping"; job.settings = {} as Config;
    } else job.state = "cancelled";
    const approved = job.state === "approved";
    await tx.prepare(`UPDATE migration_repeat_jobs SET state=?,phase=?,settings=?::jsonb,template_revision=?,revision=revision+1,updated_at=now(),
      approved_by=?,reason=? WHERE company_id=? AND id=?`).bind(job.state, job.state === "mapping" ? "" : job.phase, JSON.stringify(job.settings),
      job.template_revision, approved ? job.approved_by : null, approved ? job.reason : "", ctx.companyId, id).run();
    await audit(tx, ctx, id, action, detail);
    return { id, state: job.state, revision: job.revision + 1 };
  });
}
