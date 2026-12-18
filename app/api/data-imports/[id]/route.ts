import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission } from "../../../../lib/auth";
import { decryptSecret } from "../../../../lib/secrets";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const companyId = Number(new URL(request.url).searchParams.get("companyId"));
    if (!id || id.length > 100 || !Number.isSafeInteger(companyId) || companyId <= 0) {
      return Response.json({ error: "公司或导入批次编号无效" }, { status: 400 });
    }
    await requireCompanyPermission(request, companyId, "records.correct");
    const db = await ensureDatabase();
    const batch = await db.prepare(`SELECT b.id,b.target_type,b.source_provider,b.file_format,b.status,b.ai_provider,b.ai_model,b.summary_json,
        b.error_message,b.revision,b.created_by_name,b.created_at,b.updated_at,b.committed_at,d.original_name
      FROM data_import_batches b JOIN source_documents d ON d.id=b.source_document_id AND d.company_id=b.company_id
      WHERE b.id=? AND b.company_id=?`).bind(id, companyId).first<Record<string, unknown>>();
    if (!batch) return Response.json({ error: "导入批次不存在或不属于当前公司" }, { status: 404 });
    const rows = await db.prepare(`SELECT id,source_sheet,source_row_number,status,confidence,raw_encrypted,normalized_json,proposed_json,warnings_json
      FROM data_import_rows WHERE company_id=? AND batch_id=? ORDER BY id`).bind(companyId, id).all<Record<string, unknown>>();
    const targetType = String(batch.target_type);
    const previewRows = await Promise.all(rows.results.map(async row => ({
      id: Number(row.id), sheetName: String(row.source_sheet), rowNumber: Number(row.source_row_number), status: String(row.status),
      confidence: Number(row.confidence), normalized: await previewNormalized(row, targetType), proposed: parseJson(row.proposed_json, {}),
      warnings: parseJson(row.warnings_json, []),
    })));
    return Response.json({
      batch: {
        id: String(batch.id), targetType: String(batch.target_type), sourceProvider: String(batch.source_provider ?? ""),
        fileName: String(batch.original_name ?? ""), fileFormat: String(batch.file_format), status: String(batch.status),
        aiProvider: String(batch.ai_provider ?? ""), aiModel: String(batch.ai_model ?? ""), summary: parseJson(batch.summary_json, {}),
        error: String(batch.error_message ?? ""), revision: Number(batch.revision), createdBy: String(batch.created_by_name ?? ""),
        createdAt: batch.created_at, updatedAt: batch.updated_at, committedAt: batch.committed_at,
      },
      rows: previewRows,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return jsonError(error);
  }
}

function parseJson(value: unknown, fallback: Record<string, unknown> | unknown[]) {
  try { return JSON.parse(String(value ?? "")) as unknown; }
  catch { return fallback; }
}

async function previewNormalized(row: Record<string, unknown>, targetType: string) {
  const publicValue = parseJson(row.normalized_json, {});
  const normalized = publicValue && typeof publicValue === "object" && !Array.isArray(publicValue)
    ? { ...publicValue as Record<string, unknown> }
    : {};
  if (targetType !== "customers") return normalized;
  const protectedValue = JSON.parse(await decryptSecret(String(row.raw_encrypted))) as unknown;
  if (!protectedValue || typeof protectedValue !== "object" || Array.isArray(protectedValue)) throw new Error("客户迁移暂存数据结构无效");
  const sourceNormalized = (protectedValue as Record<string, unknown>).normalized;
  if (!sourceNormalized || typeof sourceNormalized !== "object" || Array.isArray(sourceNormalized)) throw new Error("客户迁移标准化资料缺失");
  normalized.bankAccount = String((sourceNormalized as Record<string, unknown>).bankAccount ?? "");
  return normalized;
}
