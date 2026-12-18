import { createHash } from "node:crypto";
import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../../lib/auth";
import {
  normalizeInvoiceItems,
  queryInvoiceProviderStatus,
  submitInvoiceToProvider,
  validateInvoiceItemTotals,
  type ProviderCallResult,
} from "../../../../../lib/invoice-providers";
import { decryptSecret, decryptStoredBankAccount, encryptSecret } from "../../../../../lib/secrets";
import { assertInvoiceBalance, getInvoiceBalance, reconcileReturnInvoices } from "../../../../../lib/invoice-return-service";

type RouteContext = { params: Promise<{ id: string }> };
type Action = "submit" | "retry" | "sync";

export async function POST(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "开票申请编号无效" }, { status: 400 });
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) return Response.json({ error: "请求参数不是有效的 JSON 对象" }, { status: 400 });
    const action = String(payload.action ?? "submit") as Action;
    if (!["submit", "retry", "sync"].includes(action)) return Response.json({ error: "平台操作类型无效" }, { status: 400 });

    const db = await ensureDatabase();
    const invoice = await getInvoiceForDispatch(id);
    if (!invoice) return Response.json({ error: "开票申请不存在" }, { status: 404 });
    const companyId = Number(invoice.company_id);
    const auth = await requireCompanyPermission(request, companyId, "invoices.issue");
    const parsedItems = normalizeInvoiceItems(safeJson(invoice.items_json));
    if (!parsedItems.items) return Response.json({ error: `不能发送第三方平台：${parsedItems.error}` }, { status: 422 });
    const totalsError = validateInvoiceItemTotals(parsedItems.items, Number(invoice.amount_including_tax), Number(invoice.tax_amount));
    if (totalsError) return Response.json({ error: `不能发送第三方平台：${totalsError}` }, { status: 422 });
    if (String(invoice.status) !== "requested") return Response.json({ error: "只有处理中的开票申请可以发送或同步第三方平台" }, { status: 409 });

    let preparedSnapshot: { encrypted: string; hash: string } | null = null;
    if (action === "submit") {
      const existingDelivery = await db.prepare("SELECT id FROM invoice_deliveries WHERE invoice_request_id=? AND company_id=?")
        .bind(id, companyId).first();
      if (!existingDelivery) {
        try {
          const outboundPayload = await providerPayload(invoice, parsedItems.items, String(invoice.request_number));
          const serialized = JSON.stringify(outboundPayload);
          preparedSnapshot = { encrypted: await encryptSecret(serialized), hash: sha256(serialized) };
        } catch {
          return Response.json({ error: "无法安全固化本次开票外发快照，请核对公司、客户银行资料和加密密钥" }, { status: 422 });
        }
      }
    }

    const reserved = await db.transaction(async transaction => {
      await transaction.prepare("SELECT id FROM orders WHERE id=? AND company_id=? FOR UPDATE").bind(Number(invoice.order_id), companyId).run();
      const lockedInvoice = await transaction.prepare("SELECT *,amount_including_tax::text AS amount_including_tax,tax_amount::text AS tax_amount FROM invoice_requests WHERE id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<Record<string, unknown>>();
      if (!lockedInvoice) return { kind: "error" as const, status: 404, error: "开票申请不存在" };
      if (String(lockedInvoice.status) !== "requested") return { kind: "error" as const, status: 409, error: "开票申请状态已经变化，请刷新后重试" };
      // Sync only observes an external operation already sent; never send/retry
      // an immutable old snapshot after a return changed its allowed amount.
      if (action !== "sync") assertInvoiceBalance(lockedInvoice, await getInvoiceBalance(transaction, companyId, Number(invoice.order_id)));
      let delivery = await transaction.prepare("SELECT * FROM invoice_deliveries WHERE invoice_request_id=? AND company_id=? FOR UPDATE")
        .bind(id, companyId).first<Record<string, unknown>>();

      if (!delivery) {
        if (action !== "submit") return { kind: "error" as const, status: 409, error: "该申请尚未发送到第三方平台" };
        const config = await transaction.prepare("SELECT * FROM invoice_provider_configs WHERE company_id=? FOR UPDATE")
          .bind(companyId).first<Record<string, unknown>>();
        if (!config || !Boolean(config.enabled)) return { kind: "error" as const, status: 422, error: "公司尚未启用第三方开票平台" };
        const provider = String(config.provider);
        if (provider === "manual") return { kind: "error" as const, status: 422, error: "当前为人工开票模式，无需发送第三方平台" };
        if (provider === "mock" && isProduction()) return { kind: "error" as const, status: 422, error: "正式环境禁止发送到模拟开票平台" };
        if (provider === "generic_http" && String(config.last_test_status) !== "success") return { kind: "error" as const, status: 422, error: "第三方开票平台尚未通过最近一次连接测试" };
        if (!preparedSnapshot) return { kind: "error" as const, status: 409, error: "开票外发快照尚未准备完成，请重新提交" };
        delivery = await transaction.prepare(`INSERT INTO invoice_deliveries
          (company_id,invoice_request_id,provider_config_id,provider,config_revision,base_url,submit_path,status_path_template,auth_type,auth_header_name,timeout_seconds,credential_encrypted,signing_secret_encrypted,payload_snapshot_encrypted,payload_hash,idempotency_key,status,attempt_count,last_attempt_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'sending',1,CURRENT_TIMESTAMP) RETURNING *`).bind(
          companyId, id, Number(config.id), provider, Number(config.revision), String(config.base_url), String(config.submit_path),
          String(config.status_path_template), String(config.auth_type), String(config.auth_header_name), Number(config.timeout_seconds), String(config.credential_encrypted ?? ""),
          String(config.signing_secret_encrypted ?? ""), preparedSnapshot.encrypted, preparedSnapshot.hash, String(lockedInvoice.request_number),
        ).first<Record<string, unknown>>();
        if (!delivery) throw new Error("开票发送记录创建失败");
        return { kind: "work" as const, delivery, attemptNumber: 1 };
      }

      const currentStatus = String(delivery.status);
      if (["issued", "reconciliation_required", "cancelled"].includes(currentStatus)) return { kind: "error" as const, status: 409, error: "该平台记录已经结束，不能重复发送" };
      const staleSending = currentStatus === "sending" && Date.now() - new Date(String(delivery.updated_at)).getTime() >= 5 * 60_000;
      if (currentStatus === "sending" && !staleSending) return { kind: "error" as const, status: 409, error: "已有发送任务正在执行，请稍后刷新" };
      if (staleSending && (action !== "sync" || !String(delivery.provider_request_id ?? ""))) {
        const message = "上次发送进程中断，无法确认第三方是否已受理；为防止重复开票，已转入人工对账且禁止再次提交";
        await transaction.batch([
          transaction.prepare("UPDATE invoice_deliveries SET status='reconciliation_required',last_error_safe=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='sending'")
            .bind(message, Number(delivery.id), companyId),
          transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
            VALUES (?,?,?,'invoice_provider_recovery_required','invoice_request',?,?)`)
            .bind(companyId, auth.user.id, auth.user.displayName, String(lockedInvoice.request_number), JSON.stringify({ provider: String(delivery.provider), providerStatus: "reconciliation_required", outcome: "failed", errorCode: "stale_sending" })),
        ]);
        return { kind: "error" as const, status: 409, error: message };
      }
      if (action === "submit" && ["submitted", "processing"].includes(currentStatus)) return { kind: "existing" as const, delivery };
      if (action === "submit" && currentStatus === "failed") return { kind: "error" as const, status: 409, error: "该记录已有明确失败的发送尝试，请使用重试以复用原幂等键" };
      if (action === "retry" && currentStatus !== "failed") return { kind: "error" as const, status: 409, error: "只有明确未受理的失败记录可以重试" };
      if (action === "retry" && (!String(delivery.payload_snapshot_encrypted ?? "") || !String(delivery.payload_hash ?? ""))) {
        return { kind: "error" as const, status: 409, error: "该历史发送记录缺少不可变外发快照，不能自动重试；请先人工核对第三方结果" };
      }
      if (action === "sync" && !["submitted", "processing", "failed"].includes(currentStatus) && !staleSending) return { kind: "error" as const, status: 409, error: "当前平台状态不能同步" };
      if (action === "sync" && !String(delivery.provider_request_id ?? "")) return { kind: "error" as const, status: 409, error: "尚未取得平台请求号；请使用重试，系统会复用原幂等键" };
      const attemptNumber = Number(delivery.attempt_count) + 1;
      const updated = await transaction.prepare("UPDATE invoice_deliveries SET status='sending',attempt_count=?,last_attempt_at=CURRENT_TIMESTAMP,last_error_safe='',updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? RETURNING *")
        .bind(attemptNumber, Number(delivery.id), companyId).first<Record<string, unknown>>();
      if (!updated) throw new Error("开票发送状态更新失败");
      return { kind: "work" as const, delivery: updated, attemptNumber };
    });

    if (reserved.kind === "error") return Response.json({ error: reserved.error }, { status: reserved.status });
    if (reserved.kind === "existing") return Response.json({ delivery: mapDelivery(reserved.delivery), message: "该申请已发送，未重复提交" });
    const delivery = reserved.delivery;
    const providerConfig = {
      provider: delivery.provider,
      base_url: delivery.base_url,
      submit_path: delivery.submit_path,
      status_path_template: delivery.status_path_template,
      auth_type: delivery.auth_type,
      auth_header_name: delivery.auth_header_name,
      timeout_seconds: delivery.timeout_seconds,
    };
    let result: ProviderCallResult;
    try {
      if (String(providerConfig.provider) === "mock" && isProduction()) throw new Error("production_mock_blocked");
      const credential = await decryptSecret(String(delivery.credential_encrypted ?? ""));
      const signingSecret = await decryptSecret(String(delivery.signing_secret_encrypted ?? ""));
      result = action === "sync"
        ? await queryInvoiceProviderStatus(providerConfig, credential, signingSecret, String(delivery.provider_request_id))
        : await submitInvoiceToProvider(providerConfig, credential, signingSecret, await payloadFromDelivery(delivery));
    } catch (error) {
      result = error instanceof Error && error.message === "production_mock_blocked"
        ? { ok: false, httpStatus: null, providerStatus: "failed", errorCode: "mock_forbidden", errorMessageSafe: "正式环境禁止发送到模拟开票平台" }
        : { ok: false, httpStatus: null, providerStatus: "failed", errorCode: "local_preparation_failed", errorMessageSafe: "本地敏感资料或加密凭据无法安全读取，未发送第三方平台" };
    }
    const finalized = await finalizeAttempt({ invoice, delivery, action, attemptNumber: reserved.attemptNumber, result, actorUserId: auth.user.id, actor: auth.user.displayName });
    return Response.json({ delivery: mapDelivery(finalized.delivery), invoiceStatus: finalized.invoiceStatus, message: finalized.message }, { status: result.ok ? 200 : 502 });
  } catch (error) {
    return jsonError(error, "第三方开票平台操作失败");
  }
}

async function getInvoiceForDispatch(id: number) {
  const db = await ensureDatabase();
  return db.prepare(`SELECT ir.*,o.order_number,o.order_date,o.customer_id,c.name AS customer_name,c.code AS customer_code,
    co.name AS seller_name,co.tax_number AS seller_tax_number,co.invoice_address AS seller_address,co.phone AS seller_phone,
    co.bank_name AS seller_bank_name,co.bank_account_encrypted AS seller_bank_account_encrypted
    FROM invoice_requests ir
    JOIN orders o ON o.id=ir.order_id AND o.company_id=ir.company_id
    JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
    JOIN companies co ON co.id=ir.company_id
    WHERE ir.id=?`).bind(id).first<Record<string, unknown>>();
}

async function providerPayload(invoice: Record<string, unknown>, items: NonNullable<ReturnType<typeof normalizeInvoiceItems>["items"]>, idempotencyKey: string) {
  return {
    schemaVersion: "zhixu.invoice.v1",
    idempotencyKey,
    requestNumber: String(invoice.request_number),
    invoiceType: String(invoice.invoice_type),
    seller: {
      name: String(invoice.seller_name), taxNumber: String(invoice.seller_tax_number), address: String(invoice.seller_address ?? ""),
      phone: String(invoice.seller_phone ?? ""), bankName: String(invoice.seller_bank_name ?? ""),
      bankAccount: await decryptStoredBankAccount(String(invoice.seller_bank_account_encrypted ?? "")),
    },
    buyer: {
      name: String(invoice.buyer_name), taxNumber: String(invoice.buyer_tax_number), addressPhone: String(invoice.buyer_address_phone),
      bankName: String(invoice.buyer_bank_name), bankAccount: await decryptStoredBankAccount(String(invoice.buyer_bank_account ?? "")),
    },
    order: { number: String(invoice.order_number), date: String(invoice.order_date) },
    amounts: { includingTax: Number(invoice.amount_including_tax), tax: Number(invoice.tax_amount), currency: "CNY" },
    items,
    notes: String(invoice.notes ?? ""),
  };
}

async function finalizeAttempt(input: { invoice: Record<string, unknown>; delivery: Record<string, unknown>; action: Action; attemptNumber: number; result: ProviderCallResult; actorUserId: number; actor: string }) {
  const db = await ensureDatabase();
  const companyId = Number(input.invoice.company_id);
  const invoiceRequestId = Number(input.invoice.id);
  return db.transaction(async transaction => {
    await transaction.prepare("SELECT id FROM orders WHERE id=? AND company_id=? FOR UPDATE").bind(Number(input.invoice.order_id), companyId).run();
    const lockedInvoice = await transaction.prepare("SELECT status,invoice_number,order_id FROM invoice_requests WHERE id=? AND company_id=? FOR UPDATE")
      .bind(invoiceRequestId, companyId).first<Record<string, unknown>>();
    const lockedDelivery = await transaction.prepare("SELECT status FROM invoice_deliveries WHERE id=? AND company_id=? FOR UPDATE")
      .bind(Number(input.delivery.id), companyId).first<Record<string, unknown>>();
    if (!lockedInvoice || !lockedDelivery || String(lockedDelivery.status) !== "sending") throw new Error("平台结果写入时业务状态已变化，请人工核对");
    let providerStatus = input.result.ok ? String(input.result.providerStatus ?? "processing") : "failed";
    let errorCode = String(input.result.errorCode ?? "");
    let errorMessageSafe = String(input.result.errorMessageSafe ?? "").slice(0, 500);
    let invoiceStatus = String(lockedInvoice.status);
    if (!input.result.ok && isAmbiguousProviderFailure(input.result)) {
      providerStatus = "reconciliation_required";
      errorCode = `ambiguous_${errorCode || "provider_result"}`;
      errorMessageSafe = "第三方是否已受理无法确定；为防止重复开票，系统已禁止再次提交。请按申请编号到平台查询或人工核对。";
    }
    if (invoiceStatus !== "requested" && ["submitted", "processing", "issued"].includes(providerStatus)) {
      providerStatus = "reconciliation_required";
      errorCode = "local_status_changed";
      errorMessageSafe = "第三方处理期间本地申请已被人工变更；已停止自动同步，请核对第三方平台后人工处理";
    }
    if (providerStatus === "issued") {
      await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-invoice-number'),?)").bind(companyId).run();
      const duplicate = await transaction.prepare("SELECT id FROM invoice_requests WHERE company_id=? AND invoice_number=? AND id<>? LIMIT 1")
        .bind(companyId, String(input.result.invoiceNumber), invoiceRequestId).first<Record<string, unknown>>();
      if (duplicate) {
        providerStatus = "reconciliation_required";
        errorCode = "invoice_number_conflict";
        errorMessageSafe = "第三方已返回开票成功，但发票号码与本公司已有记录冲突；已停止自动处理，请人工核对";
      } else {
        const invoiceUpdated = await transaction.prepare("UPDATE invoice_requests SET status='issued',invoice_number=?,issued_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='requested'")
          .bind(String(input.result.invoiceNumber), invoiceRequestId, companyId).run();
        if (invoiceUpdated.meta.changes !== 1) {
          providerStatus = "reconciliation_required";
          errorCode = "local_status_changed";
          errorMessageSafe = "第三方已开票，但本地申请状态同时发生变化；未自动修改订单，请人工核对";
        } else {
          await transaction.prepare("UPDATE orders SET invoice_status='issued' WHERE id=? AND company_id=?")
            .bind(Number(lockedInvoice.order_id), companyId).run();
          invoiceStatus = "issued";
        }
      }
    }
    const delivery = await transaction.prepare(`UPDATE invoice_deliveries SET status=?,provider_request_id=COALESCE(?,provider_request_id),provider_invoice_number=COALESCE(?,provider_invoice_number),last_http_status=?,last_error_safe=?,last_synced_at=CASE WHEN ?='sync' THEN CURRENT_TIMESTAMP ELSE last_synced_at END,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND company_id=? AND status='sending' RETURNING *`).bind(
      providerStatus, input.result.providerRequestId ?? null, input.result.invoiceNumber ?? null, input.result.httpStatus,
      errorMessageSafe, input.action, Number(input.delivery.id), companyId,
    ).first<Record<string, unknown>>();
    if (!delivery) throw new Error("平台结果写入失败，请刷新后核对，禁止盲目重试");
    const outcome = input.result.ok && providerStatus !== "reconciliation_required" ? "success" : "failed";
    await transaction.batch([
      transaction.prepare(`INSERT INTO invoice_delivery_attempts
        (company_id,delivery_id,invoice_request_id,operation,attempt_number,outcome,http_status,provider_request_id,provider_status,payload_hash,error_code,error_message_safe)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind(companyId, Number(delivery.id), invoiceRequestId, input.action, input.attemptNumber, outcome, input.result.httpStatus, input.result.providerRequestId ?? null, providerStatus, String(input.delivery.payload_hash ?? ""), errorCode || null, errorMessageSafe || null),
      transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,'invoice_provider_operation','invoice_request',?,?)`).bind(companyId, input.actorUserId, input.actor, String(input.invoice.request_number), JSON.stringify({
        operation: input.action, provider: String(delivery.provider), attemptNumber: input.attemptNumber, outcome,
        providerStatus, httpStatus: input.result.httpStatus, payloadHash: String(input.delivery.payload_hash ?? ""), errorCode: errorCode || undefined,
      })),
    ]);
    await reconcileReturnInvoices(transaction, { companyId, orderId: Number(lockedInvoice.order_id), actor: { id: input.actorUserId, displayName: input.actor }, reason: "第三方结果回写后复核退货金额" });
    const finalState = await transaction.prepare("SELECT ir.status,o.invoice_status AS order_invoice_status FROM invoice_requests ir JOIN orders o ON o.id=ir.order_id AND o.company_id=ir.company_id WHERE ir.id=? AND ir.company_id=?").bind(invoiceRequestId, companyId).first<Record<string, unknown>>();
    const finalDelivery = await transaction.prepare("SELECT * FROM invoice_deliveries WHERE id=? AND company_id=?").bind(Number(delivery.id), companyId).first<Record<string, unknown>>();
    invoiceStatus = String(finalState?.status ?? invoiceStatus);
    const message = String(finalState?.order_invoice_status) === "reconciliation_required" ? "平台已开票，但订单发生退货；已保留原票并建立待红字处理核对任务，未自动红冲"
      : String(finalDelivery?.status) === "reconciliation_required" ? String(finalDelivery?.last_error_safe || errorMessageSafe)
      : invoiceStatus === "cancelled" ? "平台明确未受理，退货前的旧申请已关闭；请按净额重新申请"
      : providerStatus === "issued" ? "第三方平台已确认开票，系统状态已同步" : input.result.ok ? "第三方平台操作成功" : errorMessageSafe;
    return { delivery: finalDelivery ?? delivery, invoiceStatus, message };
  });
}

function mapDelivery(row: Record<string, unknown>) {
  return {
    id: Number(row.id), provider: String(row.provider), status: String(row.status), providerRequestId: String(row.provider_request_id ?? ""),
    attemptCount: Number(row.attempt_count), lastHttpStatus: row.last_http_status === null ? null : Number(row.last_http_status),
    lastError: String(row.last_error_safe ?? ""), lastAttemptAt: String(row.last_attempt_at ?? ""), lastSyncedAt: String(row.last_synced_at ?? ""),
  };
}

function safeJson(value: unknown) { try { return JSON.parse(String(value ?? "[]")); } catch { return []; } }
async function payloadFromDelivery(delivery: Record<string, unknown>) {
  const encrypted = String(delivery.payload_snapshot_encrypted ?? "");
  const expectedHash = String(delivery.payload_hash ?? "");
  if (!encrypted || !/^[0-9a-f]{64}$/.test(expectedHash)) throw new Error("payload_snapshot_missing");
  const serialized = await decryptSecret(encrypted);
  if (sha256(serialized) !== expectedHash) throw new Error("payload_snapshot_integrity_error");
  const parsed = JSON.parse(serialized) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("payload_snapshot_invalid");
  return parsed as Record<string, unknown>;
}
function sha256(value: string) { return createHash("sha256").update(value, "utf8").digest("hex"); }
function isProduction() { return String(process.env.APP_ENV ?? "").trim().toLowerCase() === "production"; }
function isAmbiguousProviderFailure(result: ProviderCallResult) {
  const code = String(result.errorCode ?? "");
  const status = result.httpStatus;
  if (["timeout", "network_error", "invalid_response", "redirect_rejected"].includes(code)) return true;
  return code === "provider_http_error" && (status === null || status >= 500 || [408, 409, 425, 429].includes(status));
}
