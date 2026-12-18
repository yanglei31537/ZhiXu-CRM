import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import {
  createTestEmailInput,
  emailContentHash,
  emailDeliveryStatusForFailure,
  mapEmailConfig,
  maskEmailAddress,
  testEmailService,
  validateEmailAddress,
} from "../../../../lib/email-service";
import { decryptSecret } from "../../../../lib/secrets";

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) return Response.json({ error: "请求参数不是有效的 JSON 对象" }, { status: 400 });
    const companyId = Number(payload.companyId);
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "services.write");
    const recipient = String(payload.recipient ?? "").trim().toLowerCase();
    if (recipient) {
      const recipientError = validateEmailAddress(recipient, "测试收件邮箱");
      if (recipientError) return Response.json({ error: recipientError }, { status: 400 });
    }

    const db = await ensureDatabase();
    const config = await db.prepare("SELECT * FROM email_service_configs WHERE company_id=?")
      .bind(companyId).first<Record<string, unknown>>();
    if (!config) return Response.json({ error: "请先保存邮件服务配置" }, { status: 404 });
    const expectedRevision = Number(payload.revision ?? config.revision);
    if (!Number.isInteger(expectedRevision) || expectedRevision !== Number(config.revision)) {
      return Response.json({ error: "邮件配置已被其他管理员修改，请刷新后重试" }, { status: 409 });
    }

    const idempotencyKey = `email-test:${crypto.randomUUID()}`;
    let deliveryLogId = 0;
    if (recipient) {
      const testMessage = createTestEmailInput(recipient);
      const inserted = await db.transaction(async transaction => {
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
          VALUES (?,?,NULL,?,'test',?,?,?,?,?,'sending') RETURNING id`).bind(
          companyId, Number(config.id), auth.user.id, recipient, testMessage.subject, idempotencyKey,
          emailContentHash(testMessage), Number(config.revision),
        ).first<{ id: number }>();
      });
      if (!inserted) throw new Error("测试邮件发送记录创建失败");
      deliveryLogId = Number(inserted.id);
    }

    let password = "";
    let result;
    try {
      password = await decryptSecret(String(config.password_encrypted ?? ""));
      result = await testEmailService(config, password, recipient || undefined);
    } catch {
      result = {
        ok: false,
        messageId: "",
        errorCode: "credential_decryption_failed",
        errorMessageSafe: "SMTP 密码无法解密，请由管理员重新保存密码并检查 DATA_ENCRYPTION_KEY",
      };
    }
    const testedAt = new Date().toISOString();
    const lastTestStatus = result.ok ? "success" : "failed";
    const message = result.ok
      ? recipient ? "SMTP 连接成功，测试邮件已发送" : "SMTP 连接与鉴权验证成功"
      : result.errorMessageSafe;
    const deliveryStatus = result.ok ? "sent" : emailDeliveryStatusForFailure(result.errorCode);

    const saved = await db.transaction(async transaction => {
      if (deliveryLogId) {
        const delivery = await transaction.prepare(`UPDATE email_delivery_logs SET status=?,message_id=?,error_code=?,error_message_safe=?,
          sent_at=CASE WHEN ?='sent' THEN CURRENT_TIMESTAMP ELSE NULL END,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND status='sending'`).bind(
          deliveryStatus, result.messageId || null, result.errorCode || null, result.errorMessageSafe || null,
          deliveryStatus, deliveryLogId, companyId,
        ).run();
        if (delivery.meta.changes !== 1) throw new Error("测试邮件发送记录状态异常");
      }
      const updated = await transaction.prepare(`UPDATE email_service_configs SET last_tested_at=?,last_test_status=?,last_test_message=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? RETURNING *`).bind(
        testedAt, lastTestStatus, message, Number(config.id), companyId, Number(config.revision),
      ).first<Record<string, unknown>>();
      await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,'test_email_service','email_service_config',?,?)`).bind(
        companyId, auth.user.id, auth.user.displayName, String(config.id), JSON.stringify({
          success: result.ok,
          testEmailSent: Boolean(recipient),
          recipientMasked: recipient ? maskEmailAddress(recipient) : undefined,
          deliveryStatus: recipient ? deliveryStatus : undefined,
          errorCode: result.errorCode || undefined,
          configRevision: Number(config.revision),
          staleConfig: !updated,
        }),
      ).run();
      return updated;
    });
    if (!saved) {
      return Response.json({ error: "测试期间邮件配置已被其他管理员修改；测试结果未应用，请刷新后重新核对", deliveryStatus: recipient ? deliveryStatus : undefined }, { status: 409 });
    }
    return Response.json({
      success: result.ok,
      message,
      deliveryStatus: recipient ? deliveryStatus : undefined,
      config: mapEmailConfig(saved),
      ...(result.ok ? {} : { error: message, errorCode: result.errorCode }),
    }, { status: result.ok ? 200 : 502 });
  } catch (error) {
    return jsonError(error, "邮件服务连接测试失败");
  }
}

function emailRateLimitError(oldest: string | null | undefined) {
  const oldestTime = oldest ? new Date(oldest).getTime() : Number.NaN;
  const retryAfter = Number.isFinite(oldestTime)
    ? Math.max(1, Math.ceil((oldestTime + 60 * 60_000 - Date.now()) / 1000))
    : 3600;
  return Object.assign(new Error("一小时内最多发送 30 封邮件，请稍后再试"), {
    status: 429,
    code: "email_rate_limited",
    retryAfter,
  });
}
