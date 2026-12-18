import { ensureDatabase, jsonError } from "../../../../db/runtime";
import type { PostgresDatabase } from "../../../../db/postgres-compat";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import { bankAccountForResponse } from "../../../../lib/secrets";
import { assertInvoiceBalance, getInvoiceBalance } from "../../../../lib/invoice-return-service";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext) {
  try {
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "开票申请编号无效" }, { status: 400 });
    await requireUser(request);
    const db = await ensureDatabase();
    const invoice = await getInvoice(db, id);
    if (!invoice) return Response.json({ error: "开票申请不存在" }, { status: 404 });
    const auth = await requireCompanyPermission(request, Number(invoice.company_id), "invoices.read");
    const audit = auth.permissions.includes("audit.read")
      ? await db.prepare(`SELECT actor_user_id,actor,action,detail_json,created_at FROM audit_logs
        WHERE company_id=? AND entity_type='invoice_request' AND entity_id=? ORDER BY id DESC LIMIT 20`).bind(Number(invoice.company_id), String(invoice.request_number)).all<Record<string, unknown>>()
      : { results: [] as Record<string, unknown>[] };
    return Response.json({ invoice: await mapInvoiceDetail(invoice, auth.permissions.includes("invoices.issue")), audit: audit.results });
  } catch (error) {
    return jsonError(error);
  }
}

export async function PUT(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "开票申请编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    const status = String(payload.status ?? "").trim();
    if (!["issued", "rejected", "cancelled"].includes(status)) return Response.json({ error: "开票申请状态无效" }, { status: 400 });
    const reason = String(payload.reason ?? "").trim();
    if (status !== "issued" && (reason.length < 4 || reason.length > 500)) {
      return Response.json({ error: "驳回或取消开票申请时，必须填写 4-500 字的原因" }, { status: 400 });
    }

    const db = await ensureDatabase();
    const existing = await getInvoice(db, id);
    if (!existing) return Response.json({ error: "开票申请不存在" }, { status: 404 });
    const auth = await requireCompanyPermission(request, Number(existing.company_id), "invoices.issue");
    const actor = auth.user.displayName;
    const companyId = Number(existing.company_id);
    const invoiceNumber = status === "issued" ? String(payload.invoiceNumber ?? "").trim() : "";
    if (status === "issued" && !invoiceNumber) return Response.json({ error: "确认已开票时必须填写真实发票号码" }, { status: 400 });
    if (invoiceNumber.length > 100 || /[\r\n]/.test(invoiceNumber)) return Response.json({ error: "发票号码格式无效或超过 100 个字符" }, { status: 400 });
    const orderInvoiceStatus = status === "issued" ? "issued" : "pending";

    let outcome:
      | { kind: "updated" }
      | { kind: "same"; invoice: Record<string, unknown> }
      | { kind: "missing" }
      | { kind: "already"; currentStatus: string }
      | { kind: "number_conflict" }
      | { kind: "external_active"; deliveryStatus: string };
    try {
      outcome = await db.transaction(async transaction => {
        await transaction.prepare("SELECT id FROM orders WHERE id=? AND company_id=? FOR UPDATE").bind(Number(existing.order_id), companyId).run();
        const locked = await transaction.prepare(`SELECT ir.*,o.order_number,o.order_date,o.customer_id,o.invoice_status AS order_invoice_status,
          c.name AS customer_name,c.code AS customer_code,c.tax_number AS current_customer_tax_number
          FROM invoice_requests ir
          JOIN orders o ON o.id=ir.order_id AND o.company_id=ir.company_id
          JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
          WHERE ir.id=? AND ir.company_id=? FOR UPDATE OF ir,o`).bind(id, companyId).first<Record<string, unknown>>();
        if (!locked) return { kind: "missing" as const };
        const currentStatus = String(locked.status);
        if (currentStatus === status) {
          if (status === "issued" && String(locked.invoice_number ?? "") !== invoiceNumber) return { kind: "number_conflict" as const };
          return { kind: "same" as const, invoice: locked };
        }
        if (currentStatus !== "requested") return { kind: "already" as const, currentStatus };
        const delivery = await transaction.prepare("SELECT status FROM invoice_deliveries WHERE invoice_request_id=? AND company_id=? FOR UPDATE")
          .bind(id, companyId).first<{ status: string }>();
        if (delivery) {
          const deliveryStatus = String(delivery.status);
          const canCloseFailedDelivery = status !== "issued" && ["failed", "cancelled"].includes(deliveryStatus);
          if (!canCloseFailedDelivery) return { kind: "external_active" as const, deliveryStatus };
        }
        if (status === "issued") {
          const exactInvoice = await transaction.prepare("SELECT amount_including_tax::text AS amount_including_tax,tax_amount::text AS tax_amount FROM invoice_requests WHERE id=? AND company_id=?").bind(id, companyId).first<Record<string, unknown>>();
          assertInvoiceBalance(exactInvoice!, await getInvoiceBalance(transaction, companyId, Number(locked.order_id)));
          await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-invoice-number'),?)").bind(companyId).run();
        }

        const invoiceUpdate = status === "issued"
          ? transaction.prepare("UPDATE invoice_requests SET status='issued',invoice_number=?,issued_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='requested'").bind(invoiceNumber, id, companyId)
          : transaction.prepare("UPDATE invoice_requests SET status=?,invoice_number=NULL,issued_at=NULL WHERE id=? AND company_id=? AND status='requested'").bind(status, id, companyId);
        const updatedInvoice = await invoiceUpdate.run();
        if (updatedInvoice.meta.changes !== 1) return { kind: "already" as const, currentStatus: "处理" };
        const orderId = Number(locked.order_id);
        const updatedOrder = await transaction.prepare("UPDATE orders SET invoice_status=? WHERE id=? AND company_id=?")
          .bind(orderInvoiceStatus, orderId, companyId).run();
        if (updatedOrder.meta.changes !== 1) throw new Error("开票申请关联的订单不存在");
        const detail = JSON.stringify({ from: currentStatus, to: status, invoiceNumber: invoiceNumber || undefined, reason: reason || undefined });
        await transaction.batch([
          transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
            .bind(companyId, auth.user.id, actor, statusAction(status), "invoice_request", String(locked.request_number), detail),
          transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
            .bind(companyId, auth.user.id, actor, `invoice_${status}`, "order", String(orderId), JSON.stringify({ requestNumber: locked.request_number, invoiceNumber: invoiceNumber || undefined })),
        ]);
        return { kind: "updated" as const };
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) return Response.json({ error: "发票号码已被其他开票记录使用" }, { status: 409 });
      throw error;
    }

    if (outcome.kind === "missing") return Response.json({ error: "开票申请不存在" }, { status: 404 });
    if (outcome.kind === "number_conflict") return Response.json({ error: "该申请已经使用另一发票号码完成开票，请刷新后核对" }, { status: 409 });
    if (outcome.kind === "external_active") return Response.json({ error: `该申请已有第三方平台记录（${outcome.deliveryStatus}），为避免重复开票，不能人工变更；请先同步并核对平台状态` }, { status: 409 });
    if (outcome.kind === "already") return Response.json({ error: `该申请已${statusLabel(outcome.currentStatus)}，不能再次处理` }, { status: 409 });
    if (outcome.kind === "same") return Response.json({ invoice: await mapInvoiceDetail(outcome.invoice, true) });
    const updated = await getInvoice(db, id);
    if (!updated || String(updated.status) !== status) return Response.json({ error: "申请状态已被其他操作修改，请刷新后重试" }, { status: 409 });
    return Response.json({ invoice: await mapInvoiceDetail(updated, true) });
  } catch (error) {
    return jsonError(error);
  }
}

function getInvoice(db: PostgresDatabase, id: number) {
  return db.prepare(`SELECT ir.*,o.order_number,o.order_date,o.customer_id,o.invoice_status AS order_invoice_status,
    c.name AS customer_name,c.code AS customer_code,c.tax_number AS current_customer_tax_number
    FROM invoice_requests ir
    JOIN orders o ON o.id=ir.order_id AND o.company_id=ir.company_id
    JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
    WHERE ir.id=?`).bind(id).first<Record<string, unknown>>();
}

async function mapInvoiceDetail(row: Record<string, unknown>, revealBankAccount: boolean) {
  return {
    id: Number(row.id),
    companyId: Number(row.company_id),
    requestNumber: String(row.request_number),
    orderId: Number(row.order_id),
    orderNumber: String(row.order_number),
    orderDate: String(row.order_date),
    customerId: Number(row.customer_id),
    customerCode: String(row.customer_code),
    customerName: String(row.customer_name),
    invoiceType: String(row.invoice_type),
    buyerName: String(row.buyer_name),
    buyerTaxNumber: String(row.buyer_tax_number),
    buyerAddressPhone: String(row.buyer_address_phone),
    buyerBankName: String(row.buyer_bank_name),
    buyerBankAccount: await bankAccountForResponse(String(row.buyer_bank_account ?? ""), revealBankAccount),
    amountIncludingTax: Number(row.amount_including_tax),
    taxAmount: Number(row.tax_amount),
    invoiceItems: safeInvoiceItems(row.items_json),
    notes: String(row.notes ?? ""),
    status: String(row.status),
    invoiceNumber: String(row.invoice_number ?? ""),
    requestedBy: String(row.requested_by),
    requestedAt: String(row.requested_at),
    issuedAt: String(row.issued_at ?? ""),
    orderInvoiceStatus: String(row.order_invoice_status),
  };
}

function safeInvoiceItems(value: unknown) {
  try {
    const parsed = JSON.parse(String(value ?? "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function statusAction(status: string) {
  if (status === "issued") return "issue";
  if (status === "rejected") return "reject";
  return "cancel";
}

function statusLabel(status: string) {
  if (status === "issued") return "开票";
  if (status === "rejected") return "驳回";
  if (status === "cancelled") return "取消";
  return "处理";
}

function isUniqueConstraintError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /unique|constraint/i.test(message);
}
