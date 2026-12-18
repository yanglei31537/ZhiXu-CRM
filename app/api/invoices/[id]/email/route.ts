import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../../lib/auth";
import {
  emailContentHash,
  emailDeliveryStatusForFailure,
  maskEmailAddress,
  sendEmailWithConfig,
  validateEmailAddress,
  validateEmailHeader,
} from "../../../../../lib/email-service";
import { decryptSecret } from "../../../../../lib/secrets";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext) {
  try {
    const invoiceId = Number((await context.params).id);
    const companyId = Number(new URL(request.url).searchParams.get("companyId"));
    if (!Number.isInteger(invoiceId) || invoiceId <= 0) return Response.json({ error: "开票申请编号无效" }, { status: 400 });
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "invoices.read");
    const db = await ensureDatabase();
    const invoice = await db.prepare("SELECT id FROM invoice_requests WHERE id=? AND company_id=?")
      .bind(invoiceId, companyId).first();
    if (!invoice) return Response.json({ error: "开票申请不存在" }, { status: 404 });
    const result = await db.prepare(`SELECT * FROM email_delivery_logs
      WHERE company_id=? AND invoice_request_id=? AND purpose='invoice'
      ORDER BY id DESC LIMIT 50`).bind(companyId, invoiceId).all<Record<string, unknown>>();
    return Response.json({ deliveries: result.results.map(mapDelivery) });
  } catch (error) {
    return jsonError(error, "发票邮件记录加载失败");
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const invoiceId = Number((await context.params).id);
    if (!Number.isInteger(invoiceId) || invoiceId <= 0) return Response.json({ error: "开票申请编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) return Response.json({ error: "请求参数不是有效的 JSON 对象" }, { status: 400 });
    const companyId = Number(payload.companyId);
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "invoices.issue");

    const recipient = String(payload.recipient ?? "").trim().toLowerCase();
    const recipientError = validateEmailAddress(recipient, "收件邮箱");
    if (recipientError) return Response.json({ error: recipientError }, { status: 400 });
    const customMessage = String(payload.message ?? "").trim();
    if (customMessage.length > 2000 || customMessage.includes("\0")) return Response.json({ error: "附言不能超过 2000 个字符且不能包含 NUL 字符" }, { status: 400 });
    const idempotencyKey = String(request.headers.get("Idempotency-Key") ?? payload.idempotencyKey ?? "").trim();
    if (!/^[A-Za-z0-9:_-]{16,128}$/.test(idempotencyKey)) {
      return Response.json({ error: "请提供 16-128 位 Idempotency-Key，避免网络重试导致重复发送" }, { status: 400 });
    }

    const db = await ensureDatabase();
    const invoice = await db.prepare(`SELECT ir.*,o.order_number,o.order_date,
      co.name AS seller_name,co.tax_number AS seller_tax_number,co.phone AS seller_phone
      FROM invoice_requests ir
      JOIN orders o ON o.id=ir.order_id AND o.company_id=ir.company_id
      JOIN companies co ON co.id=ir.company_id
      WHERE ir.id=? AND ir.company_id=?`).bind(invoiceId, companyId).first<Record<string, unknown>>();
    if (!invoice) return Response.json({ error: "开票申请不存在" }, { status: 404 });
    if (String(invoice.status) !== "issued" || !String(invoice.invoice_number ?? "").trim()) {
      return Response.json({ error: "只有已开票且已登记真实发票号码的申请才能发送邮件" }, { status: 409 });
    }
    const config = await db.prepare("SELECT * FROM email_service_configs WHERE company_id=?")
      .bind(companyId).first<Record<string, unknown>>();
    if (!config) return Response.json({ error: "该公司尚未配置邮件服务" }, { status: 409 });
    if (!Boolean(config.enabled) || String(config.last_test_status) !== "success") {
      return Response.json({ error: "该公司的邮件服务未启用或尚未通过连接测试" }, { status: 409 });
    }

    const defaultSubject = `发票通知｜${String(invoice.seller_name)}｜${String(invoice.invoice_number)}`;
    const subject = String(payload.subject ?? defaultSubject).trim();
    const subjectError = validateEmailHeader(subject, "邮件主题", 200);
    if (subjectError) return Response.json({ error: subjectError }, { status: 400 });
    const content = buildInvoiceEmail(invoice, customMessage);
    const contentHash = emailContentHash({ recipient, subject, text: content.text, html: content.html });

    const existing = await db.prepare("SELECT * FROM email_delivery_logs WHERE company_id=? AND idempotency_key=?")
      .bind(companyId, idempotencyKey).first<Record<string, unknown>>();
    if (existing) return existingDeliveryResponse(existing, invoiceId, recipient, subject, contentHash);

    let deliveryLog: Record<string, unknown> | null;
    try {
      deliveryLog = await db.transaction(async transaction => {
        await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext(?))")
          .bind(`system-management-email-rate:${companyId}:${auth.user.id}`).run();
        const usage = await transaction.prepare(`SELECT COUNT(*) AS count,MIN(created_at) AS oldest
          FROM email_delivery_logs
          WHERE company_id=? AND actor_user_id=?
            AND created_at>=CURRENT_TIMESTAMP-INTERVAL '1 hour'`).bind(companyId, auth.user.id)
          .first<{ count: number; oldest: string | null }>();
        if (Number(usage?.count ?? 0) >= 30) throw emailRateLimitError(usage?.oldest);
        return transaction.prepare(`INSERT INTO email_delivery_logs
          (company_id,email_config_id,invoice_request_id,actor_user_id,purpose,recipient_email,subject,idempotency_key,content_hash,config_revision,status)
          VALUES (?,?,?,?,'invoice',?,?,?,?,?,'sending') RETURNING *`).bind(
          companyId, Number(config.id), invoiceId, auth.user.id, recipient, subject, idempotencyKey, contentHash, Number(config.revision),
        ).first<Record<string, unknown>>();
      });
    } catch (error) {
      if (!/unique|constraint/i.test(error instanceof Error ? error.message : String(error))) throw error;
      const raced = await db.prepare("SELECT * FROM email_delivery_logs WHERE company_id=? AND idempotency_key=?")
        .bind(companyId, idempotencyKey).first<Record<string, unknown>>();
      if (raced) return existingDeliveryResponse(raced, invoiceId, recipient, subject, contentHash);
      throw error;
    }
    if (!deliveryLog) throw new Error("邮件发送记录创建失败");

    let result;
    try {
      const password = await decryptSecret(String(config.password_encrypted ?? ""));
      result = await sendEmailWithConfig(config, password, { recipient, subject, text: content.text, html: content.html });
    } catch {
      result = {
        ok: false,
        messageId: "",
        errorCode: "credential_decryption_failed",
        errorMessageSafe: "SMTP 密码无法解密，请由管理员重新保存密码并检查 DATA_ENCRYPTION_KEY",
      };
    }
    const deliveryStatus = result.ok ? "sent" : emailDeliveryStatusForFailure(result.errorCode);
    const updated = await db.transaction(async transaction => {
      const terminal = await transaction.prepare(`UPDATE email_delivery_logs SET status=?,message_id=?,error_code=?,error_message_safe=?,
        sent_at=CASE WHEN ?='sent' THEN CURRENT_TIMESTAMP ELSE NULL END,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND status='sending' RETURNING *`).bind(
        deliveryStatus, result.messageId || null, result.errorCode || null, result.errorMessageSafe || null,
        deliveryStatus, Number(deliveryLog.id), companyId,
      ).first<Record<string, unknown>>();
      if (!terminal) throw new Error("邮件发送结果无法安全落库，禁止自动重发");
      await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,'send_invoice_email','invoice_request',?,?)`).bind(
        companyId, auth.user.id, auth.user.displayName, String(invoice.request_number), JSON.stringify({
          invoiceId,
          invoiceNumber: String(invoice.invoice_number),
          recipientMasked: maskEmailAddress(recipient),
          deliveryId: Number(terminal.id),
          deliveryStatus,
          errorCode: result.errorCode || undefined,
          configRevision: Number(config.revision),
        }),
      ).run();
      return terminal;
    });

    if (result.ok) {
      return Response.json({ success: true, message: "发票通知邮件已发送", delivery: mapDelivery(updated) });
    }
    const status = deliveryStatus === "unknown" ? 502 : 422;
    return Response.json({
      success: false,
      error: result.errorMessageSafe,
      errorCode: result.errorCode,
      deliveryStatus,
      canRetry: deliveryStatus === "failed",
      message: deliveryStatus === "unknown"
        ? "邮件服务返回结果不确定，为避免重复发送，系统不会自动重试；请先向收件人核实"
        : result.errorMessageSafe,
      delivery: mapDelivery(updated),
    }, { status });
  } catch (error) {
    return jsonError(error, "发票邮件发送失败");
  }
}

function existingDeliveryResponse(row: Record<string, unknown>, invoiceId: number, recipient: string, subject: string, contentHash: string) {
  if (Number(row.invoice_request_id) !== invoiceId
    || String(row.recipient_email) !== recipient
    || String(row.subject) !== subject
    || String(row.content_hash) !== contentHash) {
    return Response.json({ error: "Idempotency-Key 已被同公司另一封邮件使用，请生成新的键" }, { status: 409 });
  }
  const status = String(row.status);
  if (status === "sent") {
    return Response.json({ success: true, alreadySent: true, message: "该邮件已发送，未重复提交", delivery: mapDelivery(row) });
  }
  if (status === "unknown" || status === "sending") {
    return Response.json({
      error: status === "unknown" ? "此前发送结果不确定，请先向收件人核实，系统不会自动重发" : "该邮件正在发送或结果尚未落库，请勿重复提交",
      deliveryStatus: status,
      canRetry: false,
      delivery: mapDelivery(row),
    }, { status: 409 });
  }
  return Response.json({
    error: "此前发送已明确失败；确认配置无误后，请使用新的 Idempotency-Key 重新发起",
    deliveryStatus: status,
    canRetry: true,
    delivery: mapDelivery(row),
  }, { status: 409 });
}

function emailRateLimitError(oldest: string | null | undefined) {
  const oldestTime = oldest ? new Date(oldest).getTime() : Number.NaN;
  const retryAfter = Number.isFinite(oldestTime)
    ? Math.max(1, Math.ceil((oldestTime + 60 * 60_000 - Date.now()) / 1000))
    : 3600;
  return Object.assign(new Error("一小时内最多发送 30 封发票通知邮件，请稍后再试"), {
    status: 429,
    code: "email_rate_limited",
    retryAfter,
  });
}

function mapDelivery(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    invoiceId: row.invoice_request_id ? Number(row.invoice_request_id) : null,
    recipient: String(row.recipient_email),
    subject: String(row.subject),
    status: String(row.status),
    messageId: String(row.message_id ?? ""),
    errorCode: String(row.error_code ?? ""),
    errorMessage: String(row.error_message_safe ?? ""),
    sentAt: String(row.sent_at ?? ""),
    createdAt: String(row.created_at),
  };
}

function buildInvoiceEmail(invoice: Record<string, unknown>, customMessage: string) {
  const invoiceNumber = String(invoice.invoice_number);
  const sellerName = String(invoice.seller_name);
  const buyerName = String(invoice.buyer_name);
  const orderNumber = String(invoice.order_number);
  const requestNumber = String(invoice.request_number);
  const issuedAt = String(invoice.issued_at ?? "").slice(0, 10);
  const amount = currency(Number(invoice.amount_including_tax));
  const taxAmount = currency(Number(invoice.tax_amount));
  const itemLines = invoiceItems(invoice.items_json).map((item, index) => {
    const name = String(item.name ?? `明细 ${index + 1}`);
    const quantity = Number(item.quantity ?? 0);
    const lineAmount = currency(Number(item.amountIncludingTax ?? 0));
    return `${index + 1}. ${name}，数量 ${quantity}，含税金额 ${lineAmount}`;
  });
  const messageText = customMessage ? `${customMessage}\n\n` : "";
  const text = [
    `${buyerName}：`,
    "",
    messageText.trimEnd(),
    `${sellerName} 已完成发票登记，信息如下：`,
    `发票号码：${invoiceNumber}`,
    `开票日期：${issuedAt || "以票面为准"}`,
    `订单编号：${orderNumber}`,
    `开票申请：${requestNumber}`,
    `价税合计：${amount}`,
    `税额：${taxAmount}`,
    itemLines.length ? `\n明细：\n${itemLines.join("\n")}` : "",
    "",
    "本邮件为系统发送的发票登记通知，不替代法定电子发票文件；如需票面文件，请联系发件企业。",
  ].filter(Boolean).join("\n");

  const itemRows = invoiceItems(invoice.items_json).map((item, index) => `<tr>
    <td style="padding:8px;border-bottom:1px solid #e5e7eb">${index + 1}</td>
    <td style="padding:8px;border-bottom:1px solid #e5e7eb">${escapeHtml(String(item.name ?? ""))}</td>
    <td style="padding:8px;border-bottom:1px solid #e5e7eb;text-align:right">${escapeHtml(String(item.quantity ?? ""))}</td>
    <td style="padding:8px;border-bottom:1px solid #e5e7eb;text-align:right">${escapeHtml(currency(Number(item.amountIncludingTax ?? 0)))}</td>
  </tr>`).join("");
  const html = `<!doctype html><html lang="zh-CN"><body style="margin:0;background:#f5f7fa;font-family:Arial,'Microsoft YaHei',sans-serif;color:#172033">
    <div style="max-width:680px;margin:24px auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden">
      <div style="padding:24px;background:#173b57;color:#fff"><h1 style="margin:0;font-size:22px">发票登记通知</h1><p style="margin:8px 0 0">${escapeHtml(sellerName)}</p></div>
      <div style="padding:24px"><p>${escapeHtml(buyerName)}：</p>
        ${customMessage ? `<p style="white-space:pre-wrap">${escapeHtml(customMessage)}</p>` : ""}
        <table role="presentation" style="width:100%;border-collapse:collapse;background:#f8fafc;border-radius:8px">
          ${detailRow("发票号码", invoiceNumber)}${detailRow("开票日期", issuedAt || "以票面为准")}${detailRow("订单编号", orderNumber)}
          ${detailRow("开票申请", requestNumber)}${detailRow("价税合计", amount)}${detailRow("税额", taxAmount)}
        </table>
        ${itemRows ? `<h2 style="font-size:16px;margin-top:24px">货物或服务明细</h2><table style="width:100%;border-collapse:collapse"><thead><tr><th>#</th><th>名称</th><th>数量</th><th>含税金额</th></tr></thead><tbody>${itemRows}</tbody></table>` : ""}
        <p style="margin-top:24px;color:#64748b;font-size:13px">本邮件为系统发送的发票登记通知，不替代法定电子发票文件；如需票面文件，请联系发件企业。</p>
      </div>
    </div></body></html>`;
  return { text, html };
}

function invoiceItems(value: unknown): Record<string, unknown>[] {
  try {
    const parsed = JSON.parse(String(value ?? "[]"));
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === "object") as Record<string, unknown>[] : [];
  } catch {
    return [];
  }
}

function detailRow(label: string, value: string) {
  return `<tr><th style="padding:8px 12px;text-align:left;width:110px;color:#64748b">${escapeHtml(label)}</th><td style="padding:8px 12px">${escapeHtml(value)}</td></tr>`;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[character] ?? character);
}

function currency(value: number) {
  return new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" }).format(Number.isFinite(value) ? value : 0);
}
