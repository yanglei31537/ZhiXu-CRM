import { createHash } from "node:crypto";
import { createId, ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import {
  analyzeDepartmentSuggestions,
  analyzeCustomerSuggestions,
  analyzeImportMapping,
  normalizeImportRows,
  publicNormalizedRow,
  type DataImportTargetType,
} from "../../../../lib/data-import-mapping";
import {
  applyDepartmentSuggestions,
  applyCustomerSuggestions,
  customerCandidatesForResolution,
  departmentCandidatesForResolution,
  loadOrganizationContext,
  resolveImportOrganizations,
} from "../../../../lib/data-import-organization";
import {
  DATA_IMPORT_MAX_BYTES,
  DATA_IMPORT_MAX_MIB,
  DATA_IMPORT_MAX_MULTIPART_BYTES,
  DATA_IMPORT_MAX_MULTIPART_MIB,
} from "../../../../lib/data-import-limits.js";
import { parseDataImportFile } from "../../../../lib/data-import-parser";
import { encryptSecret } from "../../../../lib/secrets";
import { getObjectStorage, type ObjectStorage } from "../../../../lib/storage";

export const runtime = "nodejs";

const TARGETS = new Set<DataImportTargetType>(["customers", "orders"]);

export async function POST(request: Request) {
  let pendingStorage: ObjectStorage | undefined;
  let pendingObjectKey = "";
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > DATA_IMPORT_MAX_MULTIPART_BYTES) {
      return Response.json({ error: `上传请求超过 ${DATA_IMPORT_MAX_MULTIPART_MIB} MiB 限制` }, { status: 413 });
    }
    const form = await request.formData();
    const file = form.get("file");
    const companyId = Number(form.get("companyId"));
    const targetType = String(form.get("targetType") ?? "") as DataImportTargetType;
    const sourceProvider = String(form.get("sourceProvider") ?? "").trim().slice(0, 200);
    if (!(file instanceof File)) return Response.json({ error: "请选择历史数据文件" }, { status: 400 });
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    if (!TARGETS.has(targetType)) return Response.json({ error: "导入目标必须是客户档案或订单" }, { status: 400 });
    if (file.size <= 0 || file.size > DATA_IMPORT_MAX_BYTES) {
      return Response.json({ error: `文件大小必须在 ${DATA_IMPORT_MAX_MIB} MiB 以内` }, { status: 413 });
    }

    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    await requireCompanyPermission(request, companyId, targetType === "customers" ? "customers.write" : "orders.write");
    if (targetType === "orders") await requireCompanyPermission(request, companyId, "customers.write");

    const bytes = new Uint8Array(await file.arrayBuffer());
    const workbook = await parseDataImportFile({ name: file.name, type: file.type, buffer: bytes });
    const fileFormat = extension(file.name);
    const fileHash = createHash("sha256").update(bytes).digest("hex");
    const db = await ensureDatabase();
    const company = await db.prepare("SELECT id FROM companies WHERE id=? AND status='active'").bind(companyId).first();
    if (!company) return Response.json({ error: "公司不存在或已停用" }, { status: 404 });
    const duplicate = await db.prepare(`SELECT id,status FROM data_import_batches
      WHERE company_id=? AND target_type=? AND file_hash=? AND status IN ('ready','committing','committed')
      ORDER BY created_at DESC LIMIT 1`).bind(companyId, targetType, fileHash).first<{ id: string; status: string }>();
    if (duplicate) return Response.json({ error: `同一文件已经${duplicate.status === "committed" ? "完成导入" : "分析过且等待确认"}`, existingBatchId: duplicate.id }, { status: 409 });

    const documentId = createId("DOC");
    const batchId = createId("IMP");
    const safeName = file.name.replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(-120) || `import.${fileFormat}`;
    const objectKey = `companies/${companyId}/data-imports/${new Date().toISOString().slice(0, 10)}/${batchId}-${safeName}`;
    const storage = getObjectStorage();
    pendingStorage = storage;
    pendingObjectKey = objectKey;
    await storage.put(objectKey, bytes, {
      contentType: file.type || contentType(fileFormat),
      originalName: file.name,
      metadata: { documentId, batchId, targetType, fileHash },
    });

    await db.transaction(async transaction => {
      await transaction.prepare(`INSERT INTO source_documents
        (id,company_id,object_key,original_name,content_type,size,status,extraction_json)
        VALUES (?,?,?,?,?,?,'uploaded',?)`).bind(
        documentId, companyId, objectKey, file.name, file.type || contentType(fileFormat), file.size,
        JSON.stringify({ purpose: "historical_data_import", targetType, fileHash, sourceProvider }),
      ).run();
      await transaction.prepare(`INSERT INTO data_import_batches
        (id,company_id,source_document_id,target_type,source_provider,file_hash,file_format,status,created_by_user_id,created_by_name)
        VALUES (?,?,?,?,?,?,?,'analyzing',?,?)`).bind(
        batchId, companyId, documentId, targetType, sourceProvider, fileHash, fileFormat, auth.user.id, auth.user.displayName,
      ).run();
      await transaction.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
        companyId, auth.user.id, auth.user.displayName, "start_data_import_analysis", "data_import_batch", batchId,
        JSON.stringify({ targetType, fileHash, fileFormat, fileName: safeName, sourceProvider, sheetCount: workbook.sheets.length }),
      ).run();
    });
    pendingObjectKey = "";

    try {
      const analyzed = await analyzeImportMapping(companyId, targetType, workbook);
      const normalizedRows = normalizeImportRows(targetType, workbook, analyzed.mapping);
      if (!normalizedRows.length) throw new Error("文件中没有可导入的数据行");
      const context = await loadOrganizationContext(db, companyId);
      let resolutions = resolveImportOrganizations(targetType, normalizedRows, context);
      const globalWarnings = [...workbook.warnings];
      if (targetType === "orders") {
        const customerInputs = customerCandidatesForResolution(resolutions, context);
        if (customerInputs.length) {
          try {
            const suggestions = await analyzeCustomerSuggestions(companyId, customerInputs);
            applyCustomerSuggestions(resolutions, context, suggestions);
            resolutions = resolveImportOrganizations(targetType, normalizedRows, context);
          } catch (error) {
            globalWarnings.push(`AI 采购主体自动匹配未完成：${safeMessage(error)}；未匹配订单仍保留为待确认状态`);
          }
        }
      }
      const departmentInputs = departmentCandidatesForResolution(resolutions, context);
      if (departmentInputs.length) {
        try {
          const suggestions = await analyzeDepartmentSuggestions(companyId, departmentInputs);
          resolutions = applyDepartmentSuggestions(resolutions, context, suggestions);
        } catch (error) {
          globalWarnings.push(`AI 部门辅助匹配未完成：${safeMessage(error)}；未匹配部门已保留为待确认的新部门`);
        }
      }

      const protectedRows = await Promise.all(resolutions.map(async resolution => ({
        ...resolution,
        rawEncrypted: await encryptSecret(JSON.stringify({ raw: resolution.row.raw, normalized: resolution.row.normalized })),
        publicNormalized: publicNormalizedRow(resolution.row.normalized),
      })));
      const orderDates = targetType === "orders"
        ? protectedRows
          .flatMap(row => "orderDate" in row.row.normalized && row.row.normalized.rowType === "detail"
            ? [String(row.row.normalized.orderDate ?? "")]
            : [])
          .filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date))
          .sort()
        : [];
      const summary = {
        totalRows: protectedRows.length,
        ...(orderDates.length ? { orderDateRange: `${orderDates[0]} 至 ${orderDates.at(-1)}` } : {}),
        readyRows: protectedRows.filter(row => row.status === "ready").length,
        blockedRows: protectedRows.filter(row => row.status === "blocked").length,
        skippedRows: protectedRows.filter(row => row.status === "skipped").length,
        newCustomers: new Set(protectedRows.filter(row => row.proposed.action === "create_customer").map(row => `${row.row.normalized.taxNumber}|${row.row.normalized.customerName}`)).size,
        newDepartments: new Set(protectedRows.filter(row => row.proposed.action === "create_department" || (row.proposed.action === "create_customer" && row.proposed.departmentPath)).map(row => `${row.customerId ?? row.row.normalized.taxNumber}|${row.proposed.departmentPath}`)).size,
        warnings: globalWarnings.slice(0, 100),
      };
      await db.transaction(async transaction => {
        for (let offset = 0; offset < protectedRows.length; offset += 150) {
          const chunk = protectedRows.slice(offset, offset + 150);
          const placeholders = chunk.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",");
          const values = chunk.flatMap(item => [
            companyId, batchId, item.row.sheetName, item.row.rowNumber, item.row.rowKey, targetType,
            item.rawEncrypted, JSON.stringify(item.publicNormalized), JSON.stringify(item.proposed), JSON.stringify(item.warnings),
            item.customerGroupId, item.customerId, item.orgUnitId, item.row.confidence, item.status,
          ]);
          await transaction.prepare(`INSERT INTO data_import_rows
            (company_id,batch_id,source_sheet,source_row_number,row_key,target_type,raw_encrypted,normalized_json,proposed_json,warnings_json,
             customer_group_id,customer_id,org_unit_id,confidence,status) VALUES ${placeholders}`).bind(...values).run();
        }
        await transaction.prepare(`UPDATE data_import_batches SET status='ready',ai_provider=?,ai_model=?,mapping_json=?,summary_json=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND status='analyzing'`).bind(analyzed.provider, analyzed.model, JSON.stringify(analyzed.mapping), JSON.stringify(summary), batchId, companyId).run();
        await transaction.prepare("UPDATE source_documents SET status='analyzed' WHERE id=? AND company_id=?").bind(documentId, companyId).run();
        await transaction.prepare(`INSERT INTO audit_logs
          (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
          companyId, auth.user.id, auth.user.displayName, "analyze_data_import", "data_import_batch", batchId,
          JSON.stringify({ targetType, provider: analyzed.provider, model: analyzed.model, ...summary }),
        ).run();
      });
      const storedRows = await db.prepare(`SELECT id,row_key FROM data_import_rows WHERE company_id=? AND batch_id=? ORDER BY id`).bind(companyId, batchId).all<{ id: number; row_key: string }>();
      const idByKey = new Map(storedRows.results.map(row => [String(row.row_key), Number(row.id)]));
      return Response.json({
        batch: { id: batchId, status: "ready", targetType, sourceProvider, fileName: file.name, aiProvider: analyzed.provider, aiModel: analyzed.model, revision: 2, summary },
        rows: protectedRows.map(item => ({
          id: idByKey.get(item.row.rowKey), sheetName: item.row.sheetName, rowNumber: item.row.rowNumber,
          status: item.status, confidence: item.row.confidence, warnings: item.warnings,
          normalized: targetType === "customers" ? item.row.normalized : item.publicNormalized, proposed: item.proposed,
        })),
      }, { status: 201, headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      const duplicateReadyBatch = isUniqueViolation(error);
      const message = duplicateReadyBatch ? "同一文件已有一个分析完成的迁移批次" : safeMessage(error);
      await db.transaction(async transaction => {
        await transaction.prepare(`UPDATE data_import_batches SET status='failed',error_message=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND status='analyzing'`).bind(message.slice(0, 1000), batchId, companyId).run();
        await transaction.prepare("UPDATE source_documents SET status='analysis_failed' WHERE id=? AND company_id=?").bind(documentId, companyId).run();
        await transaction.prepare(`INSERT INTO audit_logs
          (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
          companyId, auth.user.id, auth.user.displayName, "data_import_analysis_failed", "data_import_batch", batchId,
          JSON.stringify({ targetType, fileHash, error: message.slice(0, 300) }),
        ).run();
      }).catch(() => undefined);
      if (duplicateReadyBatch) {
        const existing = await db.prepare(`SELECT id FROM data_import_batches
          WHERE company_id=? AND target_type=? AND file_hash=? AND status IN ('ready','committing','committed')
          ORDER BY created_at DESC LIMIT 1`).bind(companyId, targetType, fileHash).first<{ id: string }>();
        return Response.json({ error: message, existingBatchId: existing?.id }, { status: 409 });
      }
      return Response.json({ error: message, batchId }, { status: 502 });
    }
  } catch (error) {
    if (pendingStorage && pendingObjectKey) await pendingStorage.delete(pendingObjectKey).catch(() => undefined);
    if (isUniqueViolation(error)) {
      return Response.json({ error: "同一文件已有正在分析、等待确认或已完成的迁移批次" }, { status: 409 });
    }
    return jsonError(error);
  }
}

function extension(name: string) {
  const value = name.toLocaleLowerCase();
  if (value.endsWith(".xlsx")) return "xlsx";
  if (value.endsWith(".json")) return "json";
  if (value.endsWith(".csv")) return "csv";
  throw new Error("仅支持 CSV、XLSX 或 JSON 文件；不支持旧版 XLS 和含宏的 XLSM");
}

function contentType(format: string) {
  if (format === "xlsx") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (format === "json") return "application/json";
  return "text/csv";
}

function safeMessage(error: unknown) {
  return error instanceof Error ? error.message : "历史数据分析失败，请检查文件和 AI 服务配置";
}

function isUniqueViolation(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "23505");
}
