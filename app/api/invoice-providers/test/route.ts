import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import { mapInvoiceProviderConfig, testInvoiceProviderConnection } from "../../../../lib/invoice-providers";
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
    const db = await ensureDatabase();
    const config = await db.prepare("SELECT * FROM invoice_provider_configs WHERE company_id=?").bind(companyId).first<Record<string, unknown>>();
    if (!config) return Response.json({ error: "请先保存开票平台配置" }, { status: 404 });
    if (String(config.provider) === "mock" && String(process.env.APP_ENV ?? "").toLowerCase() === "production") {
      return Response.json({ error: "正式环境禁止测试或使用模拟开票平台" }, { status: 422 });
    }
    const credential = await decryptSecret(String(config.credential_encrypted ?? ""));
    const signingSecret = await decryptSecret(String(config.signing_secret_encrypted ?? ""));
    if (String(config.provider) === "generic_http" && String(config.auth_type) !== "none" && !credential) {
      return Response.json({ error: "当前鉴权方式需要平台凭据，请先保存凭据" }, { status: 422 });
    }
    const result = await testInvoiceProviderConnection(config, credential, signingSecret);
    const message = String(config.provider) === "manual"
      ? "人工开票模式已就绪，不会向外部网络发送数据"
      : String(config.provider) === "mock"
        ? "模拟模式已就绪：不会访问外部网络，也不会生成真实发票"
        : result.ok ? `通用 HTTP 网关连接成功（HTTP ${result.httpStatus}）` : String(result.errorMessageSafe ?? "连接测试失败");
    const testedAt = new Date().toISOString();
    const lastTestStatus = result.ok ? "success" : "failed";
    const saved = await db.transaction(async transaction => {
      const updated = await transaction.prepare(`UPDATE invoice_provider_configs SET last_tested_at=?,last_test_status=?,last_test_message=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? RETURNING *`).bind(testedAt, lastTestStatus, message, Number(config.id), companyId, Number(config.revision)).first<Record<string, unknown>>();
      if (!updated) return null;
      await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,'test_invoice_provider','invoice_provider_config',?,?)`).bind(companyId, auth.user.id, auth.user.displayName, String(config.id), JSON.stringify({
        provider: String(config.provider),
        success: result.ok,
        httpStatus: result.httpStatus,
        errorCode: result.errorCode,
      })).run();
      return updated;
    });
    if (!saved) return Response.json({ error: "测试期间平台配置已被其他管理员修改，请重新测试" }, { status: 409 });
    return Response.json(
      { success: result.ok, message, config: mapInvoiceProviderConfig(saved), ...(result.ok ? {} : { error: message }) },
      { status: result.ok ? 200 : 502 },
    );
  } catch (error) {
    return jsonError(error, "开票平台连接测试失败");
  }
}
