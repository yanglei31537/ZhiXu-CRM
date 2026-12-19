import { ensureDatabase } from "../../../../../db/runtime";
import { decryptSecret } from "../../../../../lib/secrets";
import { serviceConfigError, mapServiceConfig, normalizeModelsUrl, validateResolvedServiceUrlSecurity, validateServiceUrlSecurity } from "../../../../../lib/service-configs";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../../lib/auth";

type RouteContext = { params: Promise<{ id: string }> };
type ProbeResult = { success: boolean; httpStatus: number | null; message: string; retryable: boolean };

export async function POST(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "服务配置编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) return Response.json({ error: "请求参数不是有效的 JSON 对象" }, { status: 400 });
    const db = await ensureDatabase();
    const config = await db.prepare("SELECT * FROM service_configs WHERE id=?").bind(id).first<Record<string, unknown>>();
    if (!config) return Response.json({ error: "服务配置不存在" }, { status: 404 });
    const companyId = Number(config.company_id);
    if (Number(payload.companyId) !== companyId) return Response.json({ error: "服务配置不存在" }, { status: 404 });
    const auth = await requireCompanyPermission(request, companyId, "services.write");

    if (payload.revision !== undefined && payload.revision !== Number(config.revision)) {
      return Response.json({ error: "配置已由其他管理员更改，请刷新后重新测试" }, { status: 409 });
    }
    let result: ProbeResult;
    const address = validateServiceUrlSecurity(String(config.base_url));
    if (!address.ok) {
      result = { success: false, httpStatus: null, message: `服务地址未通过安全校验：${address.error}`, retryable: false };
    } else {
      try {
        const apiKey = await decryptSecret(String(config.api_key_encrypted ?? ""));
        result = await testWithRetries({ ...config, base_url: address.normalizedUrl }, apiKey);
      } catch {
        result = { success: false, httpStatus: null, message: "密钥配置无效或服务端加密密钥不可用，请重新保存 API Key", retryable: false };
      }
    }

    const testedAt = new Date().toISOString();
    const testStatus = result.success ? "success" : "failed";
    const saved = await db.transaction(async transaction => {
      const updated = await transaction.prepare(`UPDATE service_configs SET last_tested_at=?,last_test_status=?,last_test_message=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? RETURNING id`).bind(
        testedAt, testStatus, result.message, id, companyId, Number(config.revision ?? 1)
      ).first<{ id: number }>();
      if (!updated) return false;
      await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,?,'service_config',?,?)`).bind(companyId, auth.user.id, auth.user.displayName, "test_connection", String(id), JSON.stringify({
        companyId: Number(config.company_id), protocol: String(config.protocol), success: result.success,
        httpStatus: result.httpStatus, message: result.message, revision: Number(config.revision ?? 1),
      })).run();
      return true;
    });
    if (!saved) return Response.json({ error: "连接测试期间配置已被其他管理员修改，请重新测试" }, { status: 409 });
    const updated = await db.prepare("SELECT * FROM service_configs WHERE id=? AND company_id=?").bind(id, companyId).first<Record<string, unknown>>();
    return Response.json({
      success: result.success,
      ok: result.success,
      message: result.message,
      lastTestStatus: testStatus,
      lastTestMessage: result.message,
      testedAt,
      result: { success: result.success, status: testStatus, httpStatus: result.httpStatus, message: result.message, testedAt },
      config: updated ? mapServiceConfig(updated) : undefined,
    });
  } catch (error) {
    return serviceConfigError(error, "AI 服务连接测试失败");
  }
}

async function testWithRetries(config: Record<string, unknown>, apiKey: string) {
  const retries = Math.min(3, Math.max(0, Number(config.max_retries ?? 1)));
  let result: ProbeResult = { success: false, httpStatus: null, message: "连接测试失败", retryable: false };
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    result = String(config.protocol) === "openai_compatible"
      ? await probeOpenAiCompatible(String(config.base_url), apiKey, Number(config.timeout_seconds))
      : await probeMultipartService(String(config.base_url), apiKey, Number(config.timeout_seconds));
    if (result.success || !result.retryable) return result;
  }
  return result;
}

async function probeOpenAiCompatible(baseUrl: string, apiKey: string, timeoutSeconds: number) {
  let endpoint: string;
  try {
    endpoint = normalizeModelsUrl(baseUrl);
  } catch {
    return { success: false, httpStatus: null, message: "服务地址无效，请检查配置", retryable: false };
  }
  const result = await requestEndpoint(endpoint, "GET", apiKey, timeoutSeconds);
  if (result.success) return { ...result, message: `服务地址与鉴权可访问，模型列表接口返回 HTTP ${result.httpStatus}。尚未验证模型的对话或图像能力` };
  return result;
}

async function probeMultipartService(baseUrl: string, apiKey: string, timeoutSeconds: number) {
  const optionsResult = await requestEndpoint(baseUrl, "OPTIONS", apiKey, timeoutSeconds);
  if (optionsResult.success) return { ...optionsResult, message: `服务地址可访问，带鉴权头的探测请求返回 HTTP ${optionsResult.httpStatus}；尚未验证实际文件识别协议` };
  if (optionsResult.httpStatus === 401 || optionsResult.httpStatus === 403) return optionsResult;

  const getResult = await requestEndpoint(baseUrl, "GET", apiKey, timeoutSeconds);
  if (getResult.success) return { ...getResult, message: `服务地址可访问，带鉴权头的探测请求返回 HTTP ${getResult.httpStatus}；尚未验证实际文件识别协议` };
  if (getResult.httpStatus === 405) {
    return { success: true, httpStatus: 405, message: "服务地址可访问（HTTP 405），接口要求 POST；尚未执行实际文件识别", retryable: false };
  }
  return getResult;
}

async function requestEndpoint(url: string, method: "GET" | "OPTIONS", apiKey: string, configuredTimeout: number): Promise<ProbeResult> {
  const address = await validateResolvedServiceUrlSecurity(url);
  if (!address.ok) return { success: false, httpStatus: null, message: `服务地址未通过运行时网络校验：${address.error}`, retryable: false };
  const timeoutSeconds = Math.min(60, Math.max(5, Number.isFinite(configuredTimeout) ? configuredTimeout : 30));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  try {
    const response = await fetch(address.normalizedUrl, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      redirect: "manual",
      signal: controller.signal,
    });
    response.body?.cancel();
    if (response.status >= 300 && response.status < 400) {
      return { success: false, httpStatus: response.status, message: "服务返回重定向；为防止请求转发，连接测试未通过", retryable: false };
    }
    if (response.ok) {
      return { success: true, httpStatus: response.status, message: `连接成功，服务返回 HTTP ${response.status}`, retryable: false };
    }
    if (response.status === 401 || response.status === 403) {
      return { success: false, httpStatus: response.status, message: `鉴权失败，服务返回 HTTP ${response.status}，请检查 API Key`, retryable: false };
    }
    if (response.status === 404) {
      return { success: false, httpStatus: 404, message: "服务接口不存在（HTTP 404），请检查服务地址", retryable: false };
    }
    return {
      success: false,
      httpStatus: response.status,
      message: `服务返回 HTTP ${response.status}，连接测试未通过`,
      retryable: response.status >= 500,
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { success: false, httpStatus: null, message: `请求超过 ${timeoutSeconds} 秒，请检查服务状态或调整超时设置`, retryable: true };
    }
    return { success: false, httpStatus: null, message: "无法访问服务地址，请检查网络和服务地址", retryable: true };
  } finally {
    clearTimeout(timeout);
  }
}
