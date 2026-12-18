import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../lib/auth";
import { mapEmailConfig, parseEmailConfigPayload } from "../../../lib/email-service";
import { encryptSecret } from "../../../lib/secrets";

export async function GET(request: Request) {
  try {
    const companyId = Number(new URL(request.url).searchParams.get("companyId"));
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "services.read");
    const db = await ensureDatabase();
    const config = await db.prepare("SELECT * FROM email_service_configs WHERE company_id=?")
      .bind(companyId).first<Record<string, unknown>>();
    return Response.json({ config: config ? mapEmailConfig(config) : null });
  } catch (error) {
    return jsonError(error, "邮件服务配置加载失败");
  }
}

export async function PUT(request: Request) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) return Response.json({ error: "请求参数不是有效的 JSON 对象" }, { status: 400 });
    const companyId = Number(payload.companyId);
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "services.write");
    const db = await ensureDatabase();
    const company = await db.prepare("SELECT id FROM companies WHERE id=? AND status='active'").bind(companyId).first();
    if (!company) return Response.json({ error: "公司不存在" }, { status: 404 });
    const current = await db.prepare("SELECT * FROM email_service_configs WHERE company_id=?")
      .bind(companyId).first<Record<string, unknown>>();
    const parsed = parseEmailConfigPayload(payload, current ?? undefined);
    if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });
    const values = parsed.value;

    if (payload.password !== undefined && typeof payload.password !== "string") return Response.json({ error: "SMTP 密码格式无效" }, { status: 400 });
    if (payload.clearPassword !== undefined && typeof payload.clearPassword !== "boolean") return Response.json({ error: "清除密码参数无效" }, { status: 400 });
    const passwordInput = typeof payload.password === "string" ? payload.password : "";
    if (passwordInput.length > 4096 || /[\r\n\0]/.test(passwordInput)) return Response.json({ error: "SMTP 密码包含控制字符或长度超过 4096 个字符" }, { status: 400 });
    const clearPassword = payload.clearPassword === true;
    if (clearPassword && passwordInput) return Response.json({ error: "不能同时填写和清除 SMTP 密码" }, { status: 400 });
    const passwordEncrypted = clearPassword
      ? ""
      : passwordInput
        ? await encryptSecret(passwordInput)
        : String(current?.password_encrypted ?? "");
    if (values.authMode === "password" && values.enabled && !passwordEncrypted) {
      return Response.json({ error: "启用密码鉴权前必须填写 SMTP 密码或授权码" }, { status: 422 });
    }

    const connectionChanged = !current
      || values.host !== String(current.host)
      || values.port !== Number(current.port)
      || values.security !== String(current.security)
      || values.authMode !== String(current.auth_mode)
      || values.username !== String(current.username ?? "")
      || values.fromEmail !== String(current.from_email)
      || values.timeoutSeconds !== Number(current.timeout_seconds)
      || Boolean(passwordInput || clearPassword);
    const requestedEnabled = values.enabled;
    if (requestedEnabled && !connectionChanged && String(current?.last_test_status) !== "success") {
      return Response.json({ error: "启用邮件服务前必须先完成连接测试并取得成功结果" }, { status: 422 });
    }
    const effectiveEnabled = connectionChanged ? false : requestedEnabled;
    const lastTestedAt = connectionChanged || !current?.last_tested_at ? null : String(current.last_tested_at);
    const lastTestStatus = connectionChanged ? "not_tested" : String(current?.last_test_status ?? "not_tested");
    const lastTestMessage = connectionChanged ? "连接参数已更新，请重新测试" : String(current?.last_test_message ?? "");
    const expectedRevision = Number(payload.revision ?? current?.revision ?? 0);
    if (current && (!Number.isInteger(expectedRevision) || expectedRevision !== Number(current.revision))) {
      return Response.json({ error: "邮件配置已被其他管理员修改，请刷新后重试" }, { status: 409 });
    }

    const saved = await db.transaction(async transaction => {
      let row: Record<string, unknown> | null;
      if (current) {
        row = await transaction.prepare(`UPDATE email_service_configs SET
          name=?,host=?,port=?,security=?,auth_mode=?,username=?,password_encrypted=?,from_name=?,from_email=?,reply_to=?,enabled=?,timeout_seconds=?,
          last_tested_at=?,last_test_status=?,last_test_message=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND revision=? RETURNING *`).bind(
          values.name, values.host, values.port, values.security, values.authMode, values.username, passwordEncrypted,
          values.fromName, values.fromEmail, values.replyTo, effectiveEnabled ? 1 : 0, values.timeoutSeconds,
          lastTestedAt, lastTestStatus, lastTestMessage, Number(current.id), companyId, expectedRevision,
        ).first<Record<string, unknown>>();
      } else {
        row = await transaction.prepare(`INSERT INTO email_service_configs
          (company_id,name,host,port,security,auth_mode,username,password_encrypted,from_name,from_email,reply_to,enabled,timeout_seconds,last_test_status,last_test_message)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'not_tested','连接参数已保存，请完成连接测试') RETURNING *`).bind(
          companyId, values.name, values.host, values.port, values.security, values.authMode, values.username, passwordEncrypted,
          values.fromName, values.fromEmail, values.replyTo, 0, values.timeoutSeconds,
        ).first<Record<string, unknown>>();
      }
      if (!row) return null;
      await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,'configure_email_service','email_service_config',?,?)`).bind(
        companyId, auth.user.id, auth.user.displayName, String(row.id), JSON.stringify({
          host: values.host,
          port: values.port,
          security: values.security,
          authMode: values.authMode,
          fromEmail: values.fromEmail,
          requestedEnabled,
          enabled: effectiveEnabled,
          connectionChanged,
          passwordChanged: Boolean(passwordInput || clearPassword),
          revision: Number(row.revision),
        }),
      ).run();
      return row;
    });
    if (!saved) return Response.json({ error: "邮件配置已被其他管理员修改，请刷新后重试" }, { status: 409 });
    return Response.json({ config: mapEmailConfig(saved), requiresRetest: connectionChanged });
  } catch (error) {
    if (/unique|constraint/i.test(error instanceof Error ? error.message : String(error))) {
      return Response.json({ error: "该公司已有邮件服务配置，请刷新后重试" }, { status: 409 });
    }
    return jsonError(error, "邮件服务配置保存失败");
  }
}
