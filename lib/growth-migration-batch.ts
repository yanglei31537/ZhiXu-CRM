import { isDeepStrictEqual } from "node:util";
import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { createId } from "../db/runtime";
import { encryptSecret, decryptSecret } from "./secrets";
import { protectJsonRecord } from "./enterprise-api-security";
import { commitMigrationWorkspace, validateMigrationWorkspace } from "./migration-workspace-service";
import { fault, key, normalize, prepare, type Row } from "./migration-workspace-model";
import { commitHistoricalOrderMigration, previewHistoricalMigrationBatch } from "./historical-order-migration-service";
import { historicalSum } from "./historical-order-migration-input";
import { purchaseRequestFingerprint } from "./purchasing-input";
import { mappedRecord, type InputRow } from "./growth-migration-input";
import { phases, type Config, type Manifest, type Phase, type Report } from "./growth-migration-config";

export type Actor = { id: number; displayName: string };
export type JobRow = {
  id: string; provider: string; export_version: string; manifest: Manifest; settings: Config;
  template_revision: number; revision: number; state: string; phase: Phase; reason: string; approved_by: number | null;
};
export type BatchRow = { sequence: number; phase: Phase; payload_encrypted: string; row_count: number; report: Report; state: string };

export async function readBatch(batch: BatchRow): Promise<InputRow[]> {
  const rows = JSON.parse(await decryptSecret(batch.payload_encrypted));
  if (!Array.isArray(rows) || rows.length !== batch.row_count) throw fault("批次行数不符，请重新核对");
  return rows;
}

// A previously linked source may only be reused when its entire normalized
// content still matches. The original service checks the live target as well.
async function linkedMasters(db: Db, companyId: number, job: JobRow, records: ReturnType<typeof mappedRecord>[]) {
  if (!job.settings.reuseLinked || job.phase === "orders") return new Map<string, Row>();
  const result = await db.prepare(`SELECT r.*,l.local_entity_id FROM migration_entity_links l JOIN migration_records r
    ON r.company_id=l.company_id AND r.id=l.record_id
    WHERE l.company_id=? AND lower(btrim(l.source_provider))=? AND l.entity_type=?
    AND upper(btrim(l.external_key)) IN (SELECT jsonb_array_elements_text(?::jsonb))`)
    .bind(companyId, job.provider, job.phase, JSON.stringify(records.map(r => key(r.externalKey)))).all<Row>();
  return new Map(result.results.map(r => [key(r.external_key), r]));
}

async function stage(db: Db, companyId: number, actor: Actor, job: JobRow, batch: BatchRow) {
  const records = await readBatch(batch);
  const normalized = records.map(row => mappedRecord(row, job.manifest, job.settings));
  // Queue only this batch on the workspace's existing migration lock before
  // staging takes a company FK lock. Two staged jobs could otherwise wait on
  // each other's FK / FOR UPDATE locks. The company row lock stays downstream.
  await db.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-migration-workspace-v1'),?)").bind(companyId).run();
  const linked = await linkedMasters(db, companyId, job, normalized);
  const projectId = createId("MIG"), moduleType = { customer_group: "customer_groups", customer: "customers", product: "products", orders: "orders" }[job.phase];
  await db.prepare(`INSERT INTO migration_projects(id,company_id,name,source_provider,status,created_by_user_id,summary_json)
    VALUES (?,?,?,?,'ready',?,?::jsonb)`).bind(projectId, companyId, job.provider + " · " + phases[job.phase] + " #" + batch.sequence,
    job.provider, actor.id, JSON.stringify({ requestedModuleTypes: [moduleType], repeatJob: job.id, batch: batch.sequence, version: job.export_version, templateRevision: job.template_revision })).run();
  const fileIds = new Map<number, string>();
  for (const { sheet } of normalized) {
    if (fileIds.has(sheet.file)) continue;
    const file = job.manifest.files[sheet.file], fileId = createId("MFILE");
    const format = file.name.split(".").at(-1)!.toLowerCase();
    await db.prepare(`INSERT INTO migration_files(id,company_id,project_id,source_document_id,module,file_format,file_hash,status,sort_order,mapping_json)
      VALUES (?,?,?,?,?,?,?,'ready',?,?::jsonb)`).bind(fileId, companyId, projectId, file.documentId, moduleType, format, file.hash, sheet.file,
      JSON.stringify({ schemaVersion: 1, source: { fileHash: file.hash, excelDateSystem: sheet.excelDateSystem }, analysis: { state: "completed", provider: "local_mapping" } })).run();
    fileIds.set(sheet.file, fileId);
  }
  const ids: number[] = [], reuse: [number, number][] = [];
  for (let start = 0; start < records.length; start += 50) {
    const chunk = await Promise.all(records.slice(start, start + 50).map(async (source, i) => {
      const { entity, sheet, mapping, normalized: values, externalKey } = normalized[start + i];
      const file = job.manifest.files[sheet.file], fileId = fileIds.get(sheet.file)!;
      const raw = await encryptSecret(JSON.stringify({ source: { sourceDocumentId: file.documentId, migrationFileId: fileId,
        fileHash: file.hash, sheetName: sheet.name, rowNumber: source.row, excelDateSystem: sheet.excelDateSystem }, values: source.values }));
      const proposal = { fieldMapping: mapping, fieldMappingDirection: "source_to_target", workspace: { initialized: true, decision: "create", targetId: null as number | null } };
      const old = linked.get(key(externalKey));
      if (old) {
        const previous = await prepare(old);
        const current = { ...previous, normalized: { ...values }, dependencies: [], issues: [], decision: "create" };
        normalize(current);
        if (previous.entity === entity && !current.issues.length && isDeepStrictEqual(previous.normalized, current.normalized) && !Object.keys(previous.customValues).length) {
          proposal.workspace = { initialized: true, decision: "reuse", targetId: Number(old.local_entity_id) };
          reuse.push([start + i, Number(old.local_entity_id)]);
        }
      }
      return [companyId, projectId, fileId, sheet.name, source.row, entity, externalKey || null, raw,
        await protectJsonRecord(values, "迁移字段"), JSON.stringify(proposal)];
    }));
    const added = await db.prepare(`INSERT INTO migration_records(company_id,project_id,file_id,source_sheet,source_row_number,
      entity_type,external_key,raw_encrypted,normalized_json,proposed_json)
      VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?::jsonb,?::jsonb)").join(",")} RETURNING id`).bind(...chunk.flat()).all<{id: number}>();
    ids.push(...added.results.map(r => r.id));
  }
  return { projectId, ids, reuse: reuse.sort(([a], [b]) => a - b) };
}

async function reconcile(db: Db, companyId: number, projectId: string, report: Report, rowCount: number) {
  const counts = await db.prepare(`SELECT count(DISTINCT record_id)::int AS total, count(*)::int AS entries
    FROM migration_results WHERE company_id=? AND project_id=?`).bind(companyId, projectId).first<Row>();
  if (counts?.total !== rowCount || counts.entries !== rowCount) throw fault("来源行和实际入库结果未对齐，已回滚本批");
  if (!report.orders) return;
  const totals = await db.prepare(`WITH emitted AS (
      SELECT o.id, o.amount_including_tax, o.amount_excluding_tax, o.tax_amount
      FROM migration_order_outputs mo JOIN orders o ON o.company_id=mo.company_id AND o.id=mo.order_id
      JOIN migration_order_groups g ON g.company_id=mo.company_id AND g.id=mo.group_id
      WHERE mo.company_id=? AND g.project_id=? AND o.migration_mode='archive_only'
    ), details AS (
      SELECT i.order_id, count(*)::int AS lines, sum(i.amount_including_tax) gross, sum(i.amount_excluding_tax) net, sum(i.tax_amount) tax
      FROM order_items i JOIN emitted e ON i.order_id=e.id WHERE i.company_id=? GROUP BY i.order_id
    )
    SELECT count(*)::int AS outputs, sum(d.lines)::int AS lines,
      bool_and(e.amount_including_tax=d.gross AND e.amount_excluding_tax=d.net AND e.tax_amount=d.tax) AS consistent,
      sum(d.gross)=?::numeric AND sum(d.net)=?::numeric AND sum(d.tax)=?::numeric AS matched
    FROM emitted e JOIN details d ON e.id=d.order_id`)
    .bind(companyId, projectId, companyId, report.amountIncludingTax!, report.amountExcludingTax!, report.taxAmount!).first<Row>();
  if (!totals?.consistent || !totals.matched || totals.outputs !== report.outputs || totals.lines !== report.lines)
    throw fault("实写归档子单、明细或税额不平，已回滚本批");
}

// Dispatch to the existing services inside the caller's savepoint. During
// validation only the staging rows are created; the caller rolls them back.
export async function executeBatch(db: Db, companyId: number, actor: Actor, job: JobRow, batch: BatchRow, commit: boolean) {
  const { projectId, ids, reuse } = await stage(db, companyId, actor, job, batch);
  const requestId = "repeat_" + job.id + "_" + batch.sequence;
  const report: Report = { issues: [], issueCount: 0, reused: reuse.length };
  const consent = () => {
    if (!commit) return false;
    if (report.issueCount || !batch.report.digest || batch.report.digest !== report.digest)
      throw fault("核对结果或档案关联发生变化，请重新校验并审批", "migration_repeat_changed", 409);
    return true;
  };
  if (job.phase === "orders") {
    const groups = await previewHistoricalMigrationBatch(db, companyId, projectId);
    report.orders = groups.length;
    report.lines = groups.reduce((n, group) => n + group.lineCount, 0);
    report.outputs = groups.reduce((n, group) => n + group.partitions.length, 0);
    Object.assign(report, historicalSum(groups));
    const splits: string[] = [];
    for (const group of groups) {
      report.issueCount += group.issues.length;
      for (const issue of group.issues.slice(0, 10)) {
        const src = group.sourceRecords.find(s => s.recordId === issue.recordId) ?? group.sourceRecords[0];
        if (report.issues.length < 10) report.issues.push(src.sourceSheet + " 第 " + src.sourceRowNumber + " 行 · " + issue.message);
      }
      if (group.partitions.length > 1) {
        const parts = group.partitions.map(p => "客户 #" + p.customerId + (p.orgUnitId ? " 部门 #" + p.orgUnitId : "")
          + " 税率 " + p.taxRate + " · " + p.lineCount + " 行 · 含税 ¥" + p.amountIncludingTax);
        splits.push(group.sourceOrderNumber + " → " + group.partitions.length + " 张，" + parts.join("，"));
      }
    }
    report.splits = splits;
    // IDs of temporary staging records change after preview. Bind approval to the
    // immutable encrypted batch and all business-level split and reference data.
    report.digest = purchaseRequestFingerprint({ payload: batch.payload_encrypted, groups: groups.map(group => ({
      order: group.externalOrderKey, date: group.businessDate, partitions: group.partitions,
    })) });
    if (consent()) {
      const result = await commitHistoricalOrderMigration(db, companyId, projectId, actor, {
        projectRevision: 1, requestId, reason: job.reason, mode: "archive_only", currency: "CNY", priceBasis: "tax_inclusive",
        groups: groups.map(g => ({ externalOrderKey: g.externalOrderKey, groupFingerprint: g.groupFingerprint, confirmComplete: true, splitPolicy: "customer_department_tax" })),
      });
      report.ids = result.results.flatMap(group => group.orders.map(o => o.id)).slice(0, 20);
    }
  } else {
    const result = await validateMigrationWorkspace(db, companyId, projectId, actor, { projectRevision: 1, recordIds: ids });
    if (result.ready !== ids.length) {
      const issues = await db.prepare(`SELECT count(*) OVER()::int AS total, r.source_sheet,r.source_row_number,i.message
        FROM migration_issues i JOIN migration_records r ON r.company_id=i.company_id AND r.id=i.record_id
        WHERE i.company_id=? AND i.project_id=? AND i.severity='blocking' AND i.status='open' ORDER BY r.id,i.id LIMIT 10`)
        .bind(companyId, projectId).all<Row>();
      report.issueCount = Number(issues.results[0]?.total || 1);
      report.issues = issues.results.map(r => r.source_sheet + " 第 " + r.source_row_number + " 行 · " + r.message);
    }
    report.digest = purchaseRequestFingerprint({ payload: batch.payload_encrypted, reuse });
    if (consent()) await commitMigrationWorkspace(db, companyId, projectId, actor, { projectRevision: result.projectRevision, requestId, recordIds: ids });
  }
  if (commit) await reconcile(db, companyId, projectId, report, batch.row_count);
  return { projectId, report };
}
