import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission } from "../../../lib/auth";

const reconciliationStatuses = new Set(["pending", "resolved", "all"]);

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = Number(params.get("companyId"));
    const status = String(params.get("status") ?? "pending").trim();
    const orderId = optionalPositiveInteger(params.get("orderId"));
    const limit = Math.min(200, Math.max(1, Number.parseInt(params.get("limit") ?? "100", 10) || 100));
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    if (!reconciliationStatuses.has(status)) return Response.json({ error: "对账任务状态无效" }, { status: 400 });
    if (orderId === false) return Response.json({ error: "订单编号无效" }, { status: 400 });

    await requireCompanyPermission(request, companyId, "records.correct");
    const db = await ensureDatabase();
    const baseSql = `SELECT r.*,o.order_number,o.invoice_status AS order_invoice_status,o.revision AS order_revision,
        c.id AS customer_id,c.code AS customer_code,c.name AS customer_name,
        ir.request_number AS original_request_number,ir.status AS original_request_status,ir.buyer_name AS original_buyer_name,
        (EXISTS(SELECT 1 FROM inventory_returns ret WHERE ret.company_id=o.company_id AND ret.order_id=o.id AND ret.kind='sales_return') AND
          (ir.amount_including_tax<>o.amount_including_tax-COALESCE((SELECT SUM(ret.amount_including_tax) FROM inventory_returns ret WHERE ret.company_id=o.company_id AND ret.order_id=o.id AND ret.kind='sales_return'),0)
          OR ir.tax_amount<>o.tax_amount-COALESCE((SELECT SUM(ret.tax_amount) FROM inventory_returns ret WHERE ret.company_id=o.company_id AND ret.order_id=o.id AND ret.kind='sales_return'),0))) AS return_amount_changed,
        ca.actor AS correction_actor,ca.actor_user_id AS correction_actor_user_id,ca.created_at AS correction_at,
        ca.detail_json AS correction_detail_json
      FROM invoice_reconciliations r
      JOIN orders o ON o.id=r.order_id AND o.company_id=r.company_id
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      JOIN invoice_requests ir ON ir.id=r.original_invoice_request_id AND ir.company_id=r.company_id
      JOIN audit_logs ca ON ca.id=r.correction_audit_id AND ca.company_id=r.company_id
      WHERE r.company_id=?`;
    const statusSql = status === "all" ? "" : " AND r.status=?";
    const orderSql = orderId ? " AND r.order_id=?" : "";
    const statement = db.prepare(`${baseSql}${statusSql}${orderSql} ORDER BY CASE WHEN r.status='pending' THEN 0 ELSE 1 END,r.created_at DESC,r.id DESC LIMIT ?`);
    const values: Array<string | number> = [companyId];
    if (status !== "all") values.push(status);
    if (orderId) values.push(orderId);
    values.push(limit);
    const result = await statement.bind(...values).all<Record<string, unknown>>();

    return Response.json({
      reconciliations: result.results.map(mapInvoiceReconciliation),
      status,
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return jsonError(error, "开票校正对账任务加载失败");
  }
}

function mapInvoiceReconciliation(row: Record<string, unknown>) {
  const correctionDetail = parseAuditDetail(row.correction_detail_json);
  const changedFields = Array.isArray(correctionDetail.changedFields)
    ? correctionDetail.changedFields.map(value => String(value))
    : [];
  const materiallyChanged = Boolean(row.return_amount_changed) || changedFields.some(field => ["customerId", "amountExcludingTax", "taxAmount", "amountIncludingTax", "taxRate"].includes(field))
    || String((correctionDetail.after as Record<string, unknown> | undefined)?.status ?? "") === "cancelled";
  return {
    id: String(row.id),
    companyId: Number(row.company_id),
    orderId: Number(row.order_id),
    orderNumber: String(row.order_number),
    orderInvoiceStatus: String(row.order_invoice_status),
    orderRevision: Number(row.order_revision),
    customerId: Number(row.customer_id),
    customerCode: String(row.customer_code),
    customerName: String(row.customer_name),
    originalInvoiceRequestId: Number(row.original_invoice_request_id),
    originalRequestNumber: String(row.original_request_number),
    originalRequestStatus: String(row.original_request_status),
    originalBuyerName: String(row.original_buyer_name),
    status: String(row.status),
    correctionAuditId: Number(row.correction_audit_id),
    correctionReason: String(row.correction_reason),
    correctionActorUserId: Number(row.correction_actor_user_id),
    correctionActor: String(row.correction_actor),
    correctionAt: String(row.correction_at),
    changedFields,
    canConfirmNoInvoiceChange: !materiallyChanged,
    resolutionType: row.resolution_type ? String(row.resolution_type) : null,
    oldInvoiceNumber: String(row.old_invoice_number),
    newInvoiceNumber: row.new_invoice_number ? String(row.new_invoice_number) : null,
    resolvedByUserId: row.resolved_by_user_id == null ? null : Number(row.resolved_by_user_id),
    resolvedBy: row.resolved_by ? String(row.resolved_by) : null,
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function parseAuditDetail(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function optionalPositiveInteger(value: string | null): number | false | null {
  if (value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : false;
}
