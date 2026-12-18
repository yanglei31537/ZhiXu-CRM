import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission } from "../../../lib/auth";
import { extractionForResponse } from "../../../lib/secrets";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const status = params.get("status") ?? "pending";
    const companyId = Number(params.get("companyId"));
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "reviews.read");
    const db = await ensureDatabase();
    const result = await db.prepare(`SELECT r.*,d.original_name,d.extraction_json,c.name AS customer_name,c.code AS customer_code
      FROM review_tasks r JOIN source_documents d ON d.id=r.source_document_id AND d.company_id=r.company_id
      LEFT JOIN customers c ON c.id=r.customer_id AND c.company_id=r.company_id WHERE r.company_id=? AND r.status=?
      ORDER BY r.risk_count DESC,r.created_at ASC`).bind(companyId, status).all();
    const extractedRows = await db.prepare(`SELECT e.* FROM document_extraction_rows e
      JOIN review_tasks r ON r.source_document_id=e.source_document_id AND r.company_id=e.company_id
      WHERE r.company_id=? AND r.status=? ORDER BY e.source_document_id,e.source_row_number`).bind(companyId, status).all<Record<string, unknown>>();
    const rowsByDocument = new Map<string, Record<string, unknown>[]>();
    for (const row of extractedRows.results) {
      const documentId = String(row.source_document_id);
      const rows = rowsByDocument.get(documentId) ?? [];
      rows.push(row);
      rowsByDocument.set(documentId, rows);
    }
    const reviews = await Promise.all(result.results.map(async (row: Record<string, unknown>) => {
      const safeRow = { ...row };
      delete safeRow.extraction_json;
      const extraction = await extractionForResponse(safeParse(String(row.extraction_json ?? "{}")), auth.permissions.includes("reviews.approve"));
      const extractionRows = rowsByDocument.get(String(row.source_document_id)) ?? [];
      return {
        ...safeRow,
        extraction: {
          ...extraction,
          rows: extractionRows.map(item => ({
            ...safeParse(String(item.raw_json ?? "{}")),
            extractionRowId: Number(item.id),
            rowKey: String(item.row_key),
            rowNumber: Number(item.source_row_number),
            rowType: String(item.row_type),
            customerGroupId: item.customer_group_id == null ? null : Number(item.customer_group_id),
            customerId: item.customer_id == null ? null : Number(item.customer_id),
            orgUnitId: item.org_unit_id == null ? null : Number(item.org_unit_id),
            riskCount: Number(item.risk_count ?? 0),
            status: String(item.status),
          })),
        },
      };
    }));
    return Response.json({ reviews });
  } catch (error) { return jsonError(error); }
}

function safeParse(value: string): Record<string, unknown> { try { return JSON.parse(value) as Record<string, unknown>; } catch { return {}; } }
