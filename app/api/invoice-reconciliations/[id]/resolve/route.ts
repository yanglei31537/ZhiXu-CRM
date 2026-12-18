import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../../lib/auth";
import { parseInvoiceReconciliationResolution } from "../../../../../lib/invoice-reconciliations";
import { getInvoiceBalance, invoiceMatchesBalance } from "../../../../../lib/invoice-return-service";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: RouteContext) {
  return resolveInvoiceReconciliation(request, context);
}

export async function PUT(request: Request, context: RouteContext) {
  return resolveInvoiceReconciliation(request, context);
}

async function resolveInvoiceReconciliation(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const id = String((await context.params).id ?? "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,99}$/.test(id)) return Response.json({ error: "对账任务编号无效" }, { status: 400 });
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) return Response.json({ error: "请求参数不是有效的 JSON 对象" }, { status: 400 });
    const companyId = Number(payload.companyId);
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "records.correct");
    const db = await ensureDatabase();
    const taskReference = await db.prepare("SELECT order_id FROM invoice_reconciliations WHERE id=? AND company_id=?")
      .bind(id, companyId).first<{ order_id: number }>();
    if (!taskReference) return Response.json({ error: "对账任务不存在" }, { status: 404 });

    const outcome = await db.transaction(async transaction => {
      const order = await transaction.prepare("SELECT id,order_number,invoice_status,revision FROM orders WHERE id=? AND company_id=? FOR UPDATE")
        .bind(Number(taskReference.order_id), companyId).first<Record<string, unknown>>();
      if (!order) return { kind: "missing_order" as const };
      const task = await transaction.prepare("SELECT * FROM invoice_reconciliations WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<Record<string, unknown>>();
      if (!task || Number(task.order_id) !== Number(taskReference.order_id)) return { kind: "missing" as const };
      if (String(task.status) !== "pending") return { kind: "resolved" as const };
      if (String(order.invoice_status) !== "reconciliation_required") return { kind: "order_state_conflict" as const, currentStatus: String(order.invoice_status) };

      const originalInvoice = await transaction.prepare(`SELECT ir.id,ir.request_number,ir.status,ir.invoice_number,ir.amount_including_tax::text AS amount_including_tax,ir.tax_amount::text AS tax_amount,
          ir.invoice_number AS effective_invoice_number
        FROM invoice_requests ir WHERE ir.id=? AND ir.company_id=? AND ir.order_id=? FOR UPDATE`)
        .bind(Number(task.original_invoice_request_id), companyId, Number(task.order_id)).first<Record<string, unknown>>();
      if (!originalInvoice || String(originalInvoice.status) !== "issued") return { kind: "invoice_state_conflict" as const };
      const effectiveInvoiceNumber = String(originalInvoice.effective_invoice_number ?? "").trim();
      if (!effectiveInvoiceNumber || effectiveInvoiceNumber !== String(task.old_invoice_number).trim()) return { kind: "invoice_number_conflict" as const };

      const correctionAudit = await transaction.prepare("SELECT detail_json FROM audit_logs WHERE id=? AND company_id=?")
        .bind(Number(task.correction_audit_id), companyId).first<{ detail_json: string | null }>();
      if (!correctionAudit) return { kind: "correction_audit_missing" as const };
      const correctionDetail = parseAuditDetail(correctionAudit.detail_json);
      const changedFields = Array.isArray(correctionDetail.changedFields)
        ? correctionDetail.changedFields.map(value => String(value))
        : [];
      const balance = await getInvoiceBalance(transaction, companyId, Number(task.order_id));
      const materiallyChanged = (balance.returnCount > 0 && !invoiceMatchesBalance(originalInvoice, balance))
        || changedFields.some(field => ["customerId", "amountExcludingTax", "taxAmount", "amountIncludingTax", "taxRate"].includes(field))
        || String((correctionDetail.after as Record<string, unknown> | undefined)?.status ?? "") === "cancelled";

      const parsed = parseInvoiceReconciliationResolution(payload, effectiveInvoiceNumber);
      if (!parsed.value) return { kind: "validation" as const, error: parsed.error };
      const resolution = parsed.value;
      if (resolution.resolutionType === "no_invoice_change" && materiallyChanged) {
        return { kind: "material_change_requires_red_flush" as const, changedFields };
      }

      const resolvedTask = await transaction.prepare(`UPDATE invoice_reconciliations SET
          status='resolved',resolution_type=?,new_invoice_number=?,resolved_by_user_id=?,resolved_by=?,
          resolved_at=CURRENT_TIMESTAMP,resolution_note=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND status='pending' RETURNING *`).bind(
        resolution.resolutionType,
        resolution.newInvoiceNumber,
        auth.user.id,
        auth.user.displayName,
        resolution.resolutionNote,
        id,
        companyId,
      ).first<Record<string, unknown>>();
      if (!resolvedTask) return { kind: "resolved" as const };

      if (resolution.resolutionType === "red_only") {
        const redFlushedInvoice = await transaction.prepare(`UPDATE invoice_requests SET status='red_flushed'
          WHERE id=? AND company_id=? AND order_id=? AND status='issued' RETURNING id`)
          .bind(Number(task.original_invoice_request_id), companyId, Number(task.order_id)).first<{ id: number }>();
        if (!redFlushedInvoice) throw new Error("原开票记录红冲状态写入失败");
      }

      const updatedOrder = await transaction.prepare(`UPDATE orders SET invoice_status=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND invoice_status='reconciliation_required' RETURNING revision`).bind(
        resolution.nextInvoiceStatus,
        Number(task.order_id),
        companyId,
      ).first<{ revision: number }>();
      if (!updatedOrder) throw new Error("订单对账状态写入失败");

      const auditDetail = {
        reason: resolution.resolutionNote,
        changedFields: resolution.resolutionType === "red_only"
          ? ["invoiceStatus", "invoiceRecordStatus", "invoiceNumber"]
          : ["invoiceStatus"],
        before: { invoiceStatus: "reconciliation_required", invoiceRecordStatus: "issued", invoiceNumber: effectiveInvoiceNumber },
        after: {
          invoiceStatus: resolution.nextInvoiceStatus,
          invoiceRecordStatus: resolution.resolutionType === "red_only" ? "red_flushed" : "issued",
          invoiceNumber: resolution.resolutionType === "red_only" ? "" : effectiveInvoiceNumber,
        },
        reconciliationTaskId: id,
        orderId: Number(task.order_id),
        orderNumber: String(order.order_number),
        originalInvoiceRequestId: Number(task.original_invoice_request_id),
        originalRequestNumber: String(originalInvoice.request_number),
        resolutionType: resolution.resolutionType,
        resolutionNote: resolution.resolutionNote,
        oldInvoiceNumber: effectiveInvoiceNumber,
        newInvoiceNumber: resolution.newInvoiceNumber,
        fromInvoiceStatus: "reconciliation_required",
        toInvoiceStatus: resolution.nextInvoiceStatus,
        previousRevision: Number(order.revision),
        nextRevision: Number(updatedOrder.revision),
      };
      const auditStatements = [
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
          .bind(companyId, auth.user.id, auth.user.displayName, "resolve_reconciliation", "invoice_reconciliation", id, JSON.stringify(auditDetail)),
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
          .bind(companyId, auth.user.id, auth.user.displayName, "invoice_reconciliation_resolved", "order", String(task.order_id), JSON.stringify(auditDetail)),
      ];
      if (resolution.resolutionType === "red_only") {
        auditStatements.push(transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
          .bind(companyId, auth.user.id, auth.user.displayName, "invoice_red_flushed", "invoice_request", String(originalInvoice.request_number), JSON.stringify(auditDetail)));
      }
      await transaction.batch(auditStatements);
      return { kind: "updated" as const, task: resolvedTask, orderRevision: Number(updatedOrder.revision), invoiceStatus: resolution.nextInvoiceStatus };
    });

    if (outcome.kind === "missing") return Response.json({ error: "对账任务不存在" }, { status: 404 });
    if (outcome.kind === "resolved") return Response.json({ error: "该对账任务已经处理，不能重复提交" }, { status: 409 });
    if (outcome.kind === "missing_order") return Response.json({ error: "对账任务关联的订单不存在" }, { status: 409 });
    if (outcome.kind === "order_state_conflict") return Response.json({ error: `订单当前开票状态为 ${outcome.currentStatus}，与待对账任务不一致` }, { status: 409 });
    if (outcome.kind === "invoice_state_conflict") return Response.json({ error: "原开票记录已发生变化，不能自动完成对账" }, { status: 409 });
    if (outcome.kind === "invoice_number_conflict") return Response.json({ error: "原发票号码与任务快照不一致，请先人工核对" }, { status: 409 });
    if (outcome.kind === "correction_audit_missing") return Response.json({ error: "订单校正审计记录缺失，不能完成对账" }, { status: 409 });
    if (outcome.kind === "material_change_requires_red_flush") return Response.json({ error: "本次校正或退货改变了开票金额，不能标记无需变票。请核对平台所需红字处理；本系统仅记录经人工确认的整票红冲，不自动开红票。", changedFields: outcome.changedFields }, { status: 409 });
    if (outcome.kind === "validation") return Response.json({ error: outcome.error }, { status: 400 });
    return Response.json({
      reconciliation: mapResolvedTask(outcome.task),
      orderRevision: outcome.orderRevision,
      invoiceStatus: outcome.invoiceStatus,
    });
  } catch (error) {
    if ((error as { code?: unknown })?.code === "23505") return Response.json({ error: "该对账任务已被其他管理员处理，请刷新后核对" }, { status: 409 });
    return jsonError(error, "开票校正对账处理失败");
  }
}

function mapResolvedTask(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    companyId: Number(row.company_id),
    orderId: Number(row.order_id),
    originalInvoiceRequestId: Number(row.original_invoice_request_id),
    status: String(row.status),
    correctionAuditId: Number(row.correction_audit_id),
    correctionReason: String(row.correction_reason),
    resolutionType: String(row.resolution_type),
    oldInvoiceNumber: String(row.old_invoice_number),
    newInvoiceNumber: row.new_invoice_number ? String(row.new_invoice_number) : null,
    resolvedByUserId: Number(row.resolved_by_user_id),
    resolvedBy: String(row.resolved_by),
    resolvedAt: String(row.resolved_at),
    resolutionNote: String(row.resolution_note),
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
