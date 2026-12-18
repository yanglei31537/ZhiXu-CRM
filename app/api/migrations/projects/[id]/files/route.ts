import { createHash } from "node:crypto";
import { createId, ensureDatabase, jsonError } from "../../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../../../lib/auth";
import {
  MIGRATION_MODULES,
  MIGRATION_V2_DIRECT_MAX_BYTES,
  MIGRATION_V2_MULTIPART_MAX_BYTES,
  MigrationV2Error,
  jsonObject,
  positiveCompanyId,
} from "../../../../../../lib/migration-v2";
import { getObjectStorage, type ObjectStorage } from "../../../../../../lib/storage";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const companyId = positiveCompanyId(new URL(request.url).searchParams.get("companyId"));
    await requireCompanyPermission(request, companyId, "migrations.read");
    const db = await ensureDatabase();
    const project = await db.prepare("SELECT id FROM migration_projects WHERE id=? AND company_id=?")
      .bind(id, companyId).first();
    if (!project) return Response.json({ error: "迁移项目不存在或不属于当前公司" }, { status: 404 });
    const result = await db.prepare(`SELECT f.id,f.source_document_id,f.module,f.file_format,f.file_hash,f.status,
        f.sort_order,f.mapping_json,f.created_at,f.updated_at,d.original_name,d.content_type,d.size
      FROM migration_files f JOIN source_documents d ON d.id=f.source_document_id AND d.company_id=f.company_id
      WHERE f.company_id=? AND f.project_id=? ORDER BY f.sort_order,f.created_at,f.id`)
      .bind(companyId, id).all<Record<string, unknown>>();
    return Response.json({ files: result.results.map(file => ({
      id: String(file.id), sourceDocumentId: String(file.source_document_id), module: String(file.module),
      fileFormat: String(file.file_format), fileHash: String(file.file_hash), status: String(file.status),
      sortOrder: Number(file.sort_order), mapping: jsonObject(file.mapping_json), originalName: String(file.original_name),
      contentType: String(file.content_type), size: Number(file.size), createdAt: file.created_at, updatedAt: file.updated_at,
    })) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  let pendingStorage: ObjectStorage | undefined;
  let pendingObjectKey = "";
  try {
    requireMutationOrigin(request);
    const { id: projectId } = await context.params;
    if (!/^[A-Za-z0-9_-]{3,100}$/.test(projectId)) return Response.json({ error: "迁移项目编号无效" }, { status: 400 });
    const rawContentLength = request.headers.get("content-length")?.trim();
    if (!rawContentLength) {
      return Response.json({ error: "当前非分片上传接口必须提供 Content-Length" }, { status: 411 });
    }
    if (!/^[1-9]\d*$/.test(rawContentLength)) {
      return Response.json({ error: "Content-Length 格式无效" }, { status: 400 });
    }
    const declaredLength = Number(rawContentLength);
    if (!Number.isSafeInteger(declaredLength)) {
      return Response.json({ error: "Content-Length 超出安全范围" }, { status: 400 });
    }
    if (declaredLength > MIGRATION_V2_MULTIPART_MAX_BYTES) {
      return tooLarge();
    }
    const form = await request.formData();
    const companyId = positiveCompanyId(form.get("companyId"));
    const auth = await requireCompanyPermission(request, companyId, "migrations.create");
    const file = form.get("file");
    const moduleType = String(form.get("module") ?? "").trim();
    const sortOrder = integerInRange(form.get("sortOrder"), 0, 1_000_000, 0);
    if (!(file instanceof File)) return Response.json({ error: "请选择要登记的迁移文件" }, { status: 400 });
    if (!MIGRATION_MODULES.includes(moduleType as typeof MIGRATION_MODULES[number])) {
      return Response.json({ error: "迁移模块无效" }, { status: 400 });
    }
    if (file.size <= 0 || file.size > MIGRATION_V2_DIRECT_MAX_BYTES) return tooLarge();
    const fileFormat = migrationFormat(file.name, file.type);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const fileHash = createHash("sha256").update(bytes).digest("hex");
    const fileId = createId("MFILE");
    const documentId = createId("DOC");
    const safeName = file.name.replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(-120) || `migration.${fileFormat}`;
    const objectKey = `companies/${companyId}/migration-v2/${projectId}/${fileId}-${safeName}`;
    const storage = getObjectStorage();
    pendingStorage = storage;
    pendingObjectKey = objectKey;
    await storage.put(objectKey, bytes, {
      contentType: file.type || contentType(fileFormat), originalName: file.name,
      metadata: { documentId, projectId, fileId, module: moduleType, fileHash },
    });

    const db = await ensureDatabase();
    await db.transaction(async transaction => {
      await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext(?))")
        .bind(`migration-v2:${companyId}:${moduleType}:${fileHash}`).run();
      const project = await transaction.prepare(`SELECT id,status,summary_json FROM migration_projects
        WHERE id=? AND company_id=? FOR UPDATE`).bind(projectId, companyId).first<Record<string, unknown>>();
      if (!project) throw new MigrationV2Error("迁移项目不存在或不属于当前公司", 404, "project_not_found");
      if (!["draft", "uploading", "ready", "failed"].includes(String(project.status))) {
        throw new MigrationV2Error("当前项目状态不允许登记新文件", 409, "project_state_conflict");
      }
      const projectSummary = jsonObject(project.summary_json);
      const moduleTypes = Array.isArray(projectSummary.requestedModuleTypes)
        ? projectSummary.requestedModuleTypes : projectSummary.moduleTypes;
      if (Array.isArray(moduleTypes) && moduleTypes.length && !moduleTypes.includes(moduleType)) {
        throw new MigrationV2Error("该模块不在项目创建时选择的迁移范围内", 409, "module_not_selected");
      }
      const duplicate = await transaction.prepare(`SELECT id,project_id,status FROM migration_files
        WHERE company_id=? AND module=? AND file_hash=? AND status NOT IN ('failed','cancelled')
        ORDER BY created_at DESC LIMIT 1`).bind(companyId, moduleType, fileHash).first<Record<string, unknown>>();
      if (duplicate) {
        throw new MigrationV2Error("同一公司、同一模块已登记内容完全相同的文件", 409, "duplicate_file", {
          existingFileId: String(duplicate.id), existingProjectId: String(duplicate.project_id), existingStatus: String(duplicate.status),
        });
      }
      await transaction.prepare(`INSERT INTO source_documents
        (id,company_id,object_key,original_name,content_type,size,status,extraction_json)
        VALUES (?,?,?,?,?,?,'uploaded',?)`).bind(
        documentId, companyId, objectKey, file.name, file.type || contentType(fileFormat), file.size,
        JSON.stringify({ purpose: "migration_v2", projectId, fileId, module: moduleType, fileHash }),
      ).run();
      await transaction.prepare(`INSERT INTO migration_files
        (id,company_id,project_id,source_document_id,module,file_format,file_hash,status,sort_order,mapping_json)
        VALUES (?,?,?,?,?,?,?,'uploaded',?,?)`).bind(
        fileId, companyId, projectId, documentId, moduleType, fileFormat, fileHash, sortOrder,
        JSON.stringify({ schemaVersion: 1, analysis: { state: "not_requested" } }),
      ).run();
      await transaction.prepare(`UPDATE migration_projects SET status='uploading',revision=revision+1,
        updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`).bind(projectId, companyId).run();
      await transaction.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
        companyId, auth.user.id, auth.user.displayName, "register_migration_file", "migration_file", fileId,
        JSON.stringify({ projectId, module: moduleType, fileFormat, fileHash, size: file.size, originalName: safeName }),
      ).run();
    });
    pendingObjectKey = "";
    return Response.json({ file: {
      id: fileId, projectId, sourceDocumentId: documentId, module: moduleType, fileFormat, fileHash,
      status: "uploaded", sortOrder, originalName: file.name, size: file.size,
    }, next: { action: "request_analysis", endpoint: `/api/migrations/projects/${projectId}/analyze` },
    limitation: "当前直接上传上限为 20 MiB；10GB 文件的分片上传和独立 Worker 尚未实现。" }, { status: 201 });
  } catch (error) {
    if (pendingStorage && pendingObjectKey) await pendingStorage.delete(pendingObjectKey).catch(() => undefined);
    if (error instanceof MigrationV2Error) {
      return Response.json({ error: error.message, code: error.code, ...error.detail }, { status: error.status });
    }
    return jsonError(error);
  }
}

function migrationFormat(name: string, type: string) {
  const normalized = name.trim().toLocaleLowerCase();
  if (normalized.endsWith(".xls") || type === "application/vnd.ms-excel") {
    throw new MigrationV2Error("不支持旧版 XLS，请另存为 XLSX 或 CSV", 400, "unsupported_xls");
  }
  if (normalized.endsWith(".xlsm") || /macroenabled/i.test(type)) {
    throw new MigrationV2Error("不允许登记含宏的 XLSM 文件", 400, "macro_not_allowed");
  }
  if (normalized.endsWith(".csv")) return "csv";
  if (normalized.endsWith(".xlsx")) return "xlsx";
  if (normalized.endsWith(".json")) return "json";
  throw new MigrationV2Error("当前仅支持 CSV、XLSX 或 JSON", 400, "unsupported_format");
}

function contentType(format: string) {
  if (format === "xlsx") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (format === "json") return "application/json";
  return "text/csv";
}

function integerInRange(value: FormDataEntryValue | null, min: number, max: number, fallback: number) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new MigrationV2Error("排序值无效", 400, "invalid_sort_order");
  return parsed;
}

function tooLarge() {
  return Response.json({
    error: "当前安全验收版直接上传不能超过 20 MiB",
    code: "direct_upload_limit",
    requiredFor10GB: ["对象存储分片上传", "断点续传", "独立持久 Worker", "分片哈希与整文件哈希校验"],
  }, { status: 413 });
}
