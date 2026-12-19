import { createId, ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { encryptSecret } from "../../../../lib/secrets";
import { storeBusinessFields } from "../../../../lib/business-fields";
import {
  DATA_IMPORT_MAX_BYTES, DATA_IMPORT_MAX_COLUMNS, DATA_IMPORT_MAX_ROWS,
  DATA_IMPORT_MAX_SHEET_ROWS,
} from "../../../../lib/data-import-limits.js";
import {
  assertOnlyKeys, boundedStringArray, enumValue, noStore, optionalText, plainObject,
  positiveInteger, requiredText, safeAuditJson,
} from "../../../../lib/enterprise-api-security";

const PROJECT_STATUS = ["draft", "uploading", "analyzing", "ready", "committing", "committed", "failed", "cancelled"] as const;
const MODULE_TYPES = [
  "company_departments", "employees", "product_categories", "product_brands", "suppliers", "products", "warehouses",
  "inventory_opening", "inventory_documents", "customer_groups", "customers", "customer_org_units", "orders",
] as const;
const SUPPORTED_ENTITY_TYPES = [
  ["company_department", "\u672c\u516c\u53f8\u90e8\u95e8"], ["employee", "\u5458\u5de5"], ["product_category", "\u5546\u54c1\u5206\u7c7b"],
  ["product_brand", "\u54c1\u724c"], ["supplier", "\u4f9b\u5e94\u5546"], ["product", "\u5546\u54c1"], ["warehouse", "\u4ed3\u5e93"],
  ["inventory_opening", "\u5e93\u5b58\u671f\u521d"], ["inventory_document", "\u5e93\u5b58\u5355\u636e"], ["customer_group", "\u5ba2\u6237\u516c\u53f8"],
  ["customer", "\u91c7\u8d2d\u4e3b\u4f53"], ["customer_org_unit", "\u5ba2\u6237\u90e8\u95e8"], ["order", "\u8ba2\u5355"], ["order_item", "\u8ba2\u5355\u660e\u7ec6"],
] as const;

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"), "\u516c\u53f8");
    const status = params.get("status") ? enumValue(params.get("status"), PROJECT_STATUS, "\u8fc1\u79fb\u9879\u76ee\u72b6\u6001") : null;
    await requireCompanyPermission(request, companyId, "migrations.read");
    const db = await ensureDatabase();
    const result = await db.prepare(`SELECT p.id,p.name,p.source_provider,p.status,p.mapping_schema_version,p.revision,p.created_at,p.updated_at,p.committed_at,
        u.display_name AS created_by_name,
        (SELECT COUNT(*) FROM migration_files f WHERE f.company_id=p.company_id AND f.project_id=p.id) AS file_count,
        (SELECT COUNT(*) FROM migration_records r WHERE r.company_id=p.company_id AND r.project_id=p.id) AS record_count,
        (SELECT COUNT(*) FROM migration_issues i WHERE i.company_id=p.company_id AND i.project_id=p.id AND i.status='open') AS issue_count
      FROM migration_projects p JOIN users u ON u.id=p.created_by_user_id
      WHERE p.company_id=?${status ? " AND p.status=?" : ""} ORDER BY p.created_at DESC,p.id DESC`)
      .bind(...(status ? [companyId, status] : [companyId])).all<Record<string, unknown>>();
    const projects = result.results.map(row => ({
      id: String(row.id), name: String(row.name), sourceProvider: String(row.source_provider ?? ""), status: String(row.status),
      fileCount: Number(row.file_count ?? 0), recordCount: Number(row.record_count ?? 0), issueCount: Number(row.issue_count ?? 0),
      createdByName: String(row.created_by_name), mappingSchemaVersion: Number(row.mapping_schema_version), revision: Number(row.revision),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at), committedAt: String(row.committed_at ?? ""),
    }));
    return noStore(Response.json({
      projects,
      supportedEntityTypes: SUPPORTED_ENTITY_TYPES.map(([key, label]) => ({ key, label })),
      supportedModuleTypes: MODULE_TYPES,
      uploadCapabilities: {
        directUpload: true,
        directUploadMaxBytes: DATA_IMPORT_MAX_BYTES,
        acceptedFormats: ["csv", "xlsx", "json"],
        resumableUpload: false,
        tenGigabyteUpload: false,
        durableExternalWorker: false,
        backgroundWorkerCommit: false,
        masterDataCommit: true,
        maxCommitRecords: 500,
        historicalOrderCommit: true,
        historicalOrderModes: ["archive_only"],
        historicalOrderMaxCommitGroups: 20,
        historicalOrderMaxProjectRecords: 5000,
        inventoryCommit: false,
        parserLimits: {
          maxTotalRows: DATA_IMPORT_MAX_ROWS, maxSheetRows: DATA_IMPORT_MAX_SHEET_ROWS,
          maxColumns: DATA_IMPORT_MAX_COLUMNS,
        },
      },
    }));
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await request.json());
    assertOnlyKeys(payload, ["companyId", "name", "sourceProvider", "description", "moduleTypes", "businessFields"]);
    const companyId = positiveInteger(payload.companyId, "\u516c\u53f8");
    const auth = await requireCompanyPermission(request, companyId, "migrations.create");
    const name = requiredText(payload.name, "\u9879\u76ee\u540d\u79f0", 200);
    const sourceProvider = optionalText(payload.sourceProvider, "\u539f\u670d\u52a1\u5546\u6216\u7cfb\u7edf", 100);
    const description = optionalText(payload.description, "\u9879\u76ee\u8bf4\u660e", 1000);
    const moduleTypes = parseModuleTypes(payload.moduleTypes);
    const summary: Record<string, unknown> = { requestedModuleTypes: moduleTypes };
    if (description) summary.descriptionEncrypted = await encryptSecret(description);
    const id = createId("MIG");
    const db = await ensureDatabase();
    const row = await db.transaction(async transaction => {
      const company = await transaction.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
      if (!company) throw new AuthError("\u516c\u53f8\u4e0d\u5b58\u5728\u6216\u5df2\u505c\u7528", 404, "company_not_found");
      const inserted = await transaction.prepare(`INSERT INTO migration_projects
        (id,company_id,name,source_provider,status,created_by_user_id,mapping_schema_version,summary_json)
        VALUES (?,?,?,?,'draft',?,1,?::jsonb) RETURNING id,status,revision,created_at`)
        .bind(id, companyId, name, sourceProvider, auth.user.id, JSON.stringify(summary)).first<Record<string, unknown>>();
      if (!inserted) throw new Error("\u8fc1\u79fb\u9879\u76ee\u521b\u5efa\u5931\u8d25");
      await storeBusinessFields(transaction, companyId, "migration_project", id, payload.businessFields);
      await transaction.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'create','migration_project',?,?)`)
        .bind(companyId, auth.user.id, auth.user.displayName, id, safeAuditJson({ name, sourceProvider, moduleTypes, hasDescription: Boolean(description), status: "draft" })).run();
      return inserted;
    });
    return Response.json({ project: {
      id: String(row.id), companyId, name, sourceProvider, status: String(row.status), fileCount: 0, recordCount: 0, issueCount: 0,
      createdByName: auth.user.displayName, createdAt: String(row.created_at), revision: Number(row.revision), moduleTypes,
    }, next: {
      action: "register_files", available: true,
      endpoint: `/api/migrations/projects/${id}/files`,
      directUploadMaxBytes: DATA_IMPORT_MAX_BYTES,
      acceptedFormats: ["csv", "xlsx", "json"],
    } }, { status: 201 });
  } catch (error) { return jsonError(error); }
}

function parseModuleTypes(value: unknown) {
  const values = boundedStringArray(value, "\u8fc1\u79fb\u6a21\u5757", MODULE_TYPES.length, 40);
  for (const item of values) enumValue(item, MODULE_TYPES, "\u8fc1\u79fb\u6a21\u5757");
  return values;
}
