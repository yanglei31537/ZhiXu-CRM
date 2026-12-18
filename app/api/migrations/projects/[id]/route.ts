import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { requireCompanyPermission } from "../../../../../lib/auth";
import { jsonObject, positiveCompanyId } from "../../../../../lib/migration-v2";
import { MIGRATION_COMMIT_ENTITIES } from "../../../../../lib/migration-workspace-model";
import {
  DATA_IMPORT_MAX_BYTES, DATA_IMPORT_MAX_COLUMNS, DATA_IMPORT_MAX_ROWS, DATA_IMPORT_MAX_SHEET_ROWS,
} from "../../../../../lib/data-import-limits.js";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const companyId = positiveCompanyId(new URL(request.url).searchParams.get("companyId"));
    if (!/^[A-Za-z0-9_-]{3,100}$/.test(id)) {
      return Response.json({ error: "迁移项目编号无效" }, { status: 400 });
    }
    await requireCompanyPermission(request, companyId, "migrations.read");
    const db = await ensureDatabase();
    const project = await db.prepare(`SELECT p.id,p.name,p.source_provider,p.status,p.mapping_schema_version,
        p.summary_json,p.revision,p.committed_at,p.created_at,p.updated_at,u.display_name AS created_by_name,
        (SELECT COUNT(*) FROM migration_files f WHERE f.company_id=p.company_id AND f.project_id=p.id) AS file_count,
        (SELECT COUNT(*) FROM migration_records r WHERE r.company_id=p.company_id AND r.project_id=p.id) AS record_count,
        (SELECT COUNT(*) FROM migration_issues i WHERE i.company_id=p.company_id AND i.project_id=p.id AND i.status='open') AS open_issue_count
      FROM migration_projects p JOIN users u ON u.id=p.created_by_user_id
      WHERE p.id=? AND p.company_id=?`).bind(id, companyId).first<Record<string, unknown>>();
    if (!project) return Response.json({ error: "迁移项目不存在或不属于当前公司" }, { status: 404 });

    const files = await db.prepare(`SELECT f.id,f.source_document_id,f.module,f.file_format,f.file_hash,f.status,
        f.sort_order,f.mapping_json,f.created_at,f.updated_at,d.original_name,d.content_type,d.size
      FROM migration_files f JOIN source_documents d ON d.id=f.source_document_id AND d.company_id=f.company_id
      WHERE f.company_id=? AND f.project_id=? ORDER BY f.sort_order,f.created_at,f.id`)
      .bind(companyId, id).all<Record<string, unknown>>();
    const issues = await db.prepare(`SELECT i.id,i.record_id,i.severity,i.code,i.field,i.message,i.status,
        i.resolution_json,i.resolved_at,i.created_at,r.file_id,r.source_sheet,r.source_row_number
      FROM migration_issues i LEFT JOIN migration_records r
        ON r.id=i.record_id AND r.project_id=i.project_id AND r.company_id=i.company_id
      WHERE i.company_id=? AND i.project_id=? ORDER BY
        CASE i.severity WHEN 'blocking' THEN 0 WHEN 'error' THEN 1 WHEN 'warning' THEN 2 ELSE 3 END,i.id LIMIT 200`)
      .bind(companyId, id).all<Record<string, unknown>>();

    return Response.json({
      project: {
        id: String(project.id), name: String(project.name), sourceProvider: String(project.source_provider ?? ""),
        status: String(project.status), mappingSchemaVersion: Number(project.mapping_schema_version),
        summary: jsonObject(project.summary_json), revision: Number(project.revision),
        fileCount: Number(project.file_count), recordCount: Number(project.record_count),
        openIssueCount: Number(project.open_issue_count), createdByName: String(project.created_by_name ?? ""),
        createdAt: project.created_at, updatedAt: project.updated_at, committedAt: project.committed_at,
      },
      files: files.results.map(file => ({
        id: String(file.id), sourceDocumentId: String(file.source_document_id), module: String(file.module),
        fileFormat: String(file.file_format), fileHash: String(file.file_hash), status: String(file.status),
        sortOrder: Number(file.sort_order), mapping: publicMapping(file.mapping_json),
        originalName: String(file.original_name), contentType: String(file.content_type), size: Number(file.size),
        createdAt: file.created_at, updatedAt: file.updated_at,
      })),
      issues: issues.results.map(issue => ({
        id: Number(issue.id), recordId: issue.record_id == null ? null : Number(issue.record_id),
        fileId: issue.file_id == null ? null : String(issue.file_id), severity: String(issue.severity),
        code: String(issue.code), field: issue.field == null ? null : String(issue.field),
        message: String(issue.message), status: String(issue.status), resolution: jsonObject(issue.resolution_json),
        sourceSheet: issue.source_sheet == null ? null : String(issue.source_sheet),
        sourceRowNumber: issue.source_row_number == null ? null : Number(issue.source_row_number),
        resolvedAt: issue.resolved_at, createdAt: issue.created_at,
      })),
      capabilities: {
        directUpload: true,
        directUploadMaxBytes: DATA_IMPORT_MAX_BYTES,
        acceptedFormats: ["csv", "xlsx", "json"],
        resumableUpload: false,
        tenGigabyteUpload: false,
        durableExternalWorker: false,
        commitImplemented: true,
        commitEntityTypes: MIGRATION_COMMIT_ENTITIES,
        maxCommitRecords: 500,
        historicalOrderCommit: true,
        historicalOrderModes: ["archive_only"],
        historicalOrderMaxCommitGroups: 20,
        historicalOrderMaxProjectRecords: 5000,
        inventoryCommit: false,
        parserLimits: {
          maxTotalRows: DATA_IMPORT_MAX_ROWS, maxSheetRows: DATA_IMPORT_MAX_SHEET_ROWS, maxColumns: DATA_IMPORT_MAX_COLUMNS,
        },
        note: "当前闭环仅用于安全验收的小文件；10GB 需要对象存储分片上传、断点续传和独立 Worker，尚未实现。",
      },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return jsonError(error);
  }
}

function publicMapping(value: unknown) {
  const mapping = jsonObject(value);
  const analysis = jsonObject(mapping.analysis);
  return {
    ...mapping,
    analysis: {
      state: String(analysis.state ?? ""), provider: String(analysis.provider ?? ""),
      model: String(analysis.model ?? ""), requestedAt: analysis.requestedAt ?? null,
      startedAt: analysis.startedAt ?? null, completedAt: analysis.completedAt ?? null,
      error: String(analysis.error ?? ""),
    },
  };
}
