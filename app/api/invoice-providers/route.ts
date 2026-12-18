import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../lib/auth";
import { mapInvoiceProviderConfig, parseInvoiceProviderConfigPayload } from "../../../lib/invoice-providers";
import { encryptSecret } from "../../../lib/secrets";

export async function GET(request: Request) {
  try {
    const companyId = Number(new URL(request.url).searchParams.get("companyId"));
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "invoices.read");
    const db = await ensureDatabase();
    const config = await db.prepare("SELECT * FROM invoice_provider_configs WHERE company_id=?").bind(companyId).first<Record<string, unknown>>();
    return Response.json({ config: config ? mapInvoiceProviderConfig(config) : null });
  } catch (error) {
    return jsonError(error, "开票平台配置加载失败");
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
    const current = await db.prepare("SELECT * FROM invoice_provider_configs WHERE company_id=?").bind(companyId).first<Record<string, unknown>>();
    const parsed = parseInvoiceProviderConfigPayload(payload, current ?? undefined);
    if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });
    const values = parsed.value;
    if (values.provider === "mock" && String(process.env.APP_ENV ?? "").toLowerCase() === "production") {
      return Response.json({ error: "正式环境禁止保存或启用模拟开票平台" }, { status: 422 });
    }
    const expectedRevision = Number(payload.revision ?? current?.revision ?? 0);
    if (current && (!Number.isInteger(expectedRevision) || expectedRevision !== Number(current.revision))) {
      return Response.json({ error: "平台配置已被其他管理员修改，请刷新后重试" }, { status: 409 });
    }

    const credentialInput = String(payload.credential ?? "");
    const signingSecretInput = String(payload.signingSecret ?? "");
    if (credentialInput.length > 4096 || signingSecretInput.length > 4096) return Response.json({ error: "平台凭据或签名密钥长度超过限制" }, { status: 400 });
    const clearCredential = payload.clearCredential === true;
    const clearSigningSecret = payload.clearSigningSecret === true;
    const credentialEncrypted = clearCredential ? "" : credentialInput.trim() ? await encryptSecret(credentialInput) : String(current?.credential_encrypted ?? "");
    const signingSecretEncrypted = clearSigningSecret ? "" : signingSecretInput.trim() ? await encryptSecret(signingSecretInput) : String(current?.signing_secret_encrypted ?? "");
    if (values.provider === "generic_http" && values.enabled && values.authType !== "none" && !credentialEncrypted) {
      return Response.json({ error: "启用通用 HTTP 平台前必须填写鉴权凭据" }, { status: 422 });
    }
    if (values.provider === "generic_http" && values.authType === "basic") {
      const basicValue = credentialInput.trim();
      if ((!current || basicValue || String(current.auth_type) !== "basic") && !basicValue.includes(":")) return Response.json({ error: "Basic 凭据必须使用 用户名:密码 格式；切换到 Basic 时需重新填写" }, { status: 400 });
    }
    const connectivityChanged = !current
      || values.provider !== String(current.provider)
      || values.baseUrl !== String(current.base_url)
      || values.submitPath !== String(current.submit_path)
      || values.statusPathTemplate !== String(current.status_path_template)
      || values.testPath !== String(current.test_path)
      || values.authType !== String(current.auth_type)
      || values.authHeaderName !== String(current.auth_header_name)
      || values.timeoutSeconds !== Number(current.timeout_seconds)
      || Boolean(credentialInput.trim() || clearCredential || signingSecretInput.trim() || clearSigningSecret);
    if (values.provider === "generic_http" && values.enabled && (connectivityChanged || String(current?.last_test_status) !== "success")) {
      return Response.json({ error: "启用通用 HTTP 平台前，必须先保存为停用状态并通过最近一次连接测试；连接参数或凭据变更后需重新测试" }, { status: 422 });
    }
    const lastTestStatus = connectivityChanged ? "not_tested" : String(current?.last_test_status ?? "not_tested");
    const lastTestMessage = connectivityChanged ? "" : String(current?.last_test_message ?? "");
    const lastTestedAt = connectivityChanged || !current?.last_tested_at ? null : String(current.last_tested_at);

    const saved = await db.transaction(async transaction => {
      let row: Record<string, unknown> | null;
      if (current) {
        row = await transaction.prepare(`UPDATE invoice_provider_configs SET name=?,provider=?,base_url=?,submit_path=?,status_path_template=?,test_path=?,auth_type=?,auth_header_name=?,credential_encrypted=?,signing_secret_encrypted=?,enabled=?,timeout_seconds=?,last_tested_at=?,last_test_status=?,last_test_message=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND revision=? RETURNING *`).bind(
          values.name, values.provider, values.baseUrl, values.submitPath, values.statusPathTemplate, values.testPath, values.authType,
          values.authHeaderName, credentialEncrypted, signingSecretEncrypted, values.enabled ? 1 : 0, values.timeoutSeconds,
          lastTestedAt, lastTestStatus, lastTestMessage, Number(current.id), companyId, expectedRevision,
        ).first<Record<string, unknown>>();
      } else {
        row = await transaction.prepare(`INSERT INTO invoice_provider_configs
          (company_id,name,provider,base_url,submit_path,status_path_template,test_path,auth_type,auth_header_name,credential_encrypted,signing_secret_encrypted,enabled,timeout_seconds)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).bind(
          companyId, values.name, values.provider, values.baseUrl, values.submitPath, values.statusPathTemplate, values.testPath,
          values.authType, values.authHeaderName, credentialEncrypted, signingSecretEncrypted, values.enabled ? 1 : 0, values.timeoutSeconds,
        ).first<Record<string, unknown>>();
      }
      if (!row) return null;
      await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,'configure_invoice_provider','invoice_provider_config',?,?)`).bind(companyId, auth.user.id, auth.user.displayName, String(row.id), JSON.stringify({
        provider: values.provider,
        authType: values.authType,
        enabled: values.enabled,
        credentialChanged: Boolean(credentialInput.trim() || clearCredential),
        signingSecretChanged: Boolean(signingSecretInput.trim() || clearSigningSecret),
        revision: Number(row.revision),
      })).run();
      return row;
    });
    if (!saved) return Response.json({ error: "平台配置已被其他管理员修改，请刷新后重试" }, { status: 409 });
    return Response.json({ config: mapInvoiceProviderConfig(saved) });
  } catch (error) {
    return jsonError(error, "开票平台配置保存失败");
  }
}
