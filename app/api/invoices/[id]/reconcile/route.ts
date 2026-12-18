import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../../lib/auth";
import { getInvoiceBalance, invoiceMatchesBalance, reconcileReturnInvoices } from "../../../../../lib/invoice-return-service";

type RouteContext = { params: Promise<{ id: string }> };
type ReconciliationOutcome = "issued" | "not_accepted";

export async function POST(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);

    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) {
      return Response.json({ error: "开票申请编号无效" }, { status: 400 });
    }

    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) {
      return Response.json({ error: "请求参数不是有效的 JSON 对象" }, { status: 400 });
    }
    const outcome = String(payload.outcome ?? "").trim() as ReconciliationOutcome;
    if (!isReconciliationOutcome(outcome)) {
      return Response.json({ error: "人工核对结果无效" }, { status: 400 });
    }
    const reason = String(payload.reason ?? "").trim();
    if (reason.length < 4 || reason.length > 500) {
      return Response.json({ error: "人工核对必须填写 4-500 字的核对依据" }, { status: 400 });
    }
    const invoiceNumber = String(payload.invoiceNumber ?? "").trim();
    if (outcome === "issued" && !invoiceNumber) {
      return Response.json({ error: "确认已开票时必须填写真实发票号码" }, { status: 400 });
    }
    if (invoiceNumber.length > 100 || /[\r\n]/.test(invoiceNumber)) {
      return Response.json({ error: "发票号码格式无效或超过 100 个字符" }, { status: 400 });
    }
    if (outcome === "not_accepted" && invoiceNumber) {
      return Response.json({ error: "确认第三方未受理时不能填写发票号码" }, { status: 400 });
    }

    const db = await ensureDatabase();
    const scoped = await db.prepare(`SELECT ir.company_id,ir.order_id
      FROM invoice_requests ir
      JOIN invoice_deliveries d ON d.invoice_request_id=ir.id AND d.company_id=ir.company_id
      WHERE ir.id=?`).bind(id).first<{ company_id: number; order_id: number }>();
    if (!scoped) return Response.json({ error: "未找到需要人工核对的第三方交付记录" }, { status: 404 });

    const companyId = Number(scoped.company_id);
    const auth = await requireCompanyPermission(request, companyId, "invoices.issue");
    const actor = auth.user.displayName;

    let result:
      | { kind: "updated"; requestNumber: string; nextStatus: string }
      | { kind: "idempotent"; requestNumber: string; nextStatus: string }
      | { kind: "missing" }
      | { kind: "invoice_number_conflict" }
      | { kind: "state_conflict"; message: string };

    try {
      result = await db.transaction(async transaction => {
        await transaction.prepare("SELECT id FROM orders WHERE id=? AND company_id=? FOR UPDATE").bind(scoped.order_id, companyId).run();
        const lockedInvoice = await transaction.prepare(`SELECT ir.id,ir.company_id,ir.order_id,ir.request_number,ir.status,ir.invoice_number,
          o.invoice_status AS order_invoice_status,o.order_number
          FROM invoice_requests ir
          JOIN orders o ON o.id=ir.order_id AND o.company_id=ir.company_id
          WHERE ir.id=? AND ir.company_id=? FOR UPDATE OF ir,o`)
          .bind(id, companyId).first<Record<string, unknown>>();
        if (!lockedInvoice) return { kind: "missing" as const };
        const lockedDelivery = await transaction.prepare(`SELECT id,provider,status,provider_invoice_number,attempt_count
          FROM invoice_deliveries WHERE invoice_request_id=? AND company_id=? FOR UPDATE`)
          .bind(id, companyId).first<Record<string, unknown>>();
        if (!lockedDelivery) return { kind: "missing" as const };

        const requestNumber = String(lockedInvoice.request_number);
        const currentInvoiceStatus = String(lockedInvoice.status);
        const currentOrderStatus = String(lockedInvoice.order_invoice_status);
        const currentDeliveryStatus = String(lockedDelivery.status);
        const attemptNumber = Number(lockedDelivery.attempt_count);
        const previousReconciliation = await findPreviousReconciliation(transaction, companyId, requestNumber, attemptNumber);

        if (previousReconciliation) {
          if (previousReconciliation.outcome !== outcome) {
            return { kind: "state_conflict" as const, message: "该平台记录已使用另一人工核对结果处理" };
          }
          if (outcome === "issued" && previousReconciliation.invoiceNumber !== invoiceNumber) {
            return { kind: "invoice_number_conflict" as const };
          }
          const expectedDeliveryStatus = outcome === "issued" ? "issued" : "failed";
          const expectedInvoiceStatus = outcome === "issued" ? "issued" : "requested";
          const expectedOrderStatus = outcome === "issued" ? "issued" : "requested";
          const returnedAfterReconciliation = outcome === "issued" ? currentInvoiceStatus === "issued" && currentOrderStatus === "reconciliation_required"
            : currentInvoiceStatus === "cancelled" && currentOrderStatus === "pending";
          if (currentDeliveryStatus === expectedDeliveryStatus && ((currentInvoiceStatus === expectedInvoiceStatus && currentOrderStatus === expectedOrderStatus) || returnedAfterReconciliation)) {
            return { kind: "idempotent" as const, requestNumber, nextStatus: expectedDeliveryStatus };
          }
          return { kind: "state_conflict" as const, message: "该人工核对结果已记录，但业务状态后续发生了变化，请刷新后处理" };
        }

        if (currentDeliveryStatus !== "reconciliation_required") {
          return { kind: "state_conflict" as const, message: `当前第三方交付状态为 ${currentDeliveryStatus}，无需人工核对` };
        }
        if (currentInvoiceStatus !== "requested" || currentOrderStatus !== "requested") {
          return { kind: "state_conflict" as const, message: "开票申请或订单状态已变化，不能写入人工核对结果" };
        }

        if (outcome === "issued") {
          await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-invoice-number'),?)").bind(companyId).run();
          const duplicate = await transaction.prepare(`SELECT id FROM invoice_requests
            WHERE company_id=? AND invoice_number=? AND id<>? LIMIT 1`)
            .bind(companyId, invoiceNumber, id).first();
          if (duplicate) return { kind: "invoice_number_conflict" as const };

          const invoiceUpdated = await transaction.prepare(`UPDATE invoice_requests
            SET status='issued',invoice_number=?,issued_at=CURRENT_TIMESTAMP
            WHERE id=? AND company_id=? AND status='requested'`)
            .bind(invoiceNumber, id, companyId).run();
          const orderUpdated = await transaction.prepare(`UPDATE orders SET invoice_status='issued'
            WHERE id=? AND company_id=? AND invoice_status='requested'`)
            .bind(Number(lockedInvoice.order_id), companyId).run();
          const deliveryUpdated = await transaction.prepare(`UPDATE invoice_deliveries
            SET status='issued',provider_invoice_number=?,last_error_safe='',last_synced_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND company_id=? AND status='reconciliation_required'`)
            .bind(invoiceNumber, Number(lockedDelivery.id), companyId).run();
          if (invoiceUpdated.meta.changes !== 1 || orderUpdated.meta.changes !== 1 || deliveryUpdated.meta.changes !== 1) {
            throw new ReconciliationWriteConflict("人工核对写入时状态已变化，请刷新后重试");
          }
        } else {
          const deliveryUpdated = await transaction.prepare(`UPDATE invoice_deliveries
            SET status='failed',last_error_safe=?,last_synced_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND company_id=? AND status='reconciliation_required'`)
            .bind(`人工核对确认第三方未受理：${reason}`, Number(lockedDelivery.id), companyId).run();
          if (deliveryUpdated.meta.changes !== 1) {
            throw new ReconciliationWriteConflict("人工核对写入时状态已变化，请刷新后重试");
          }
        }

        const nextStatus = outcome === "issued" ? "issued" : "failed";
        const detail = JSON.stringify({
          operation: "manual_reconciliation",
          attemptNumber,
          reconciliationOutcome: outcome,
          provider: String(lockedDelivery.provider),
          providerStatus: nextStatus,
          invoiceNumber: invoiceNumber || undefined,
          reason,
          before: { invoiceStatus: currentInvoiceStatus, orderInvoiceStatus: currentOrderStatus, deliveryStatus: currentDeliveryStatus },
          after: { invoiceStatus: outcome === "issued" ? "issued" : "requested", orderInvoiceStatus: outcome === "issued" ? "issued" : "requested", deliveryStatus: nextStatus },
        });
        await transaction.batch([
          transaction.prepare(`INSERT INTO audit_logs
            (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
            VALUES (?,?,?,'invoice_provider_operation','invoice_request',?,?)`)
            .bind(companyId, auth.user.id, actor, requestNumber, detail),
          transaction.prepare(`INSERT INTO audit_logs
            (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
            VALUES (?,?,?,'invoice_provider_operation','order',?,?)`)
            .bind(companyId, auth.user.id, actor, String(lockedInvoice.order_id), JSON.stringify({
              operation: "manual_reconciliation", reconciliationOutcome: outcome, requestNumber,
              status: outcome === "issued" ? "issued" : "requested", invoiceNumber: invoiceNumber || undefined, reason,
            })),
        ]);
        await reconcileReturnInvoices(transaction, { companyId, orderId: Number(lockedInvoice.order_id), actor: auth.user, reason: `退货后人工核对第三方结果：${reason}` });
        return { kind: "updated" as const, requestNumber, nextStatus };
      });
    } catch (error) {
      if (error instanceof ReconciliationWriteConflict) {
        return Response.json({ error: error.message }, { status: 409 });
      }
      if (isUniqueConstraintError(error)) {
        return Response.json({ error: "发票号码已被本公司其他开票记录使用" }, { status: 409 });
      }
      throw error;
    }

    if (result.kind === "missing") return Response.json({ error: "需要人工核对的开票记录不存在" }, { status: 404 });
    if (result.kind === "invoice_number_conflict") return Response.json({ error: "发票号码已被本公司其他开票记录使用，或与已保存的核对结果不一致" }, { status: 409 });
    if (result.kind === "state_conflict") return Response.json({ error: result.message }, { status: 409 });
    const current = await db.prepare(`SELECT ir.status,ir.amount_including_tax::text AS amount_including_tax,ir.tax_amount::text AS tax_amount,
      o.invoice_status AS order_invoice_status,d.status AS delivery_status FROM invoice_requests ir
      JOIN orders o ON o.id=ir.order_id AND o.company_id=ir.company_id
      JOIN invoice_deliveries d ON d.invoice_request_id=ir.id AND d.company_id=ir.company_id WHERE ir.id=? AND ir.company_id=?`).bind(id, companyId).first<Record<string, unknown>>();
    const balance = await getInvoiceBalance(db, companyId, scoped.order_id);
    const canRetry = current?.status === "requested" && current.delivery_status === "failed" && invoiceMatchesBalance(current, balance);
    return Response.json({
      success: true,
      idempotent: result.kind === "idempotent",
      requestNumber: result.requestNumber,
      outcome,
      invoiceStatus: current?.status,
      orderInvoiceStatus: current?.order_invoice_status,
      deliveryStatus: current?.delivery_status,
      canRetry,
      message: current?.order_invoice_status === "reconciliation_required" ? "已记录平台真实开票结果；退货差额已建立待红字处理核对任务，未自动红冲"
        : current?.status === "cancelled" ? "已确认平台未受理，旧金额申请已关闭；请按退货后净额重新申请"
        : outcome === "issued" ? "已确认第三方开票成功并同步本地状态" : "已确认第三方未受理，现可安全重试发送",
    });
  } catch (error) {
    return jsonError(error, "第三方开票人工核对失败");
  }
}

async function findPreviousReconciliation(
  transaction: Awaited<ReturnType<typeof ensureDatabase>>,
  companyId: number,
  requestNumber: string,
  attemptNumber: number,
) {
  const row = await transaction.prepare(`SELECT detail_json FROM audit_logs
    WHERE company_id=? AND entity_type='invoice_request' AND entity_id=? AND action='invoice_provider_operation'
      AND detail_json::jsonb->>'operation'='manual_reconciliation'
      AND detail_json::jsonb->>'attemptNumber'=?
    ORDER BY id DESC LIMIT 1`).bind(companyId, requestNumber, String(attemptNumber)).first<{ detail_json: string }>();
  if (!row) return null;
  try {
    const detail = JSON.parse(String(row.detail_json)) as Record<string, unknown>;
    const outcome = String(detail.reconciliationOutcome ?? "");
    if (!isReconciliationOutcome(outcome)) return null;
    return { outcome, invoiceNumber: String(detail.invoiceNumber ?? "") };
  } catch {
    return null;
  }
}

function isReconciliationOutcome(value: string): value is ReconciliationOutcome {
  return value === "issued" || value === "not_accepted";
}

function isUniqueConstraintError(error: unknown) {
  const candidate = error as { code?: unknown };
  return String(candidate?.code ?? "") === "23505" || /unique|constraint/i.test(error instanceof Error ? error.message : String(error));
}

class ReconciliationWriteConflict extends Error {}
