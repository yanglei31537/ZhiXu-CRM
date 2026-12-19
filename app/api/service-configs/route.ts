import { ensureDatabase } from "../../../db/runtime";
import type { PostgresDatabase } from "../../../db/postgres-compat";
import { readAiRoutes } from "../../../lib/ai-service-routing";
import { encryptSecret } from "../../../lib/secrets";
import { serviceConfigError, mapServiceConfig, parseServiceConfigPayload } from "../../../lib/service-configs";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../lib/auth";

export async function GET(request: Request) {
  try {
    const companyId = Number(new URL(request.url).searchParams.get("companyId"));
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "services.read");
    const db = await ensureDatabase();
    if (!await companyExists(db, companyId)) return Response.json({ error: "公司不存在" }, { status: 404 });
    const result = await db.prepare(`SELECT * FROM service_configs
      WHERE company_id=? AND service_type='vision_ai'
      ORDER BY enabled DESC,updated_at DESC,id DESC`).bind(companyId).all<Record<string, unknown>>();
    return Response.json({ configs: result.results.map(mapServiceConfig), routing: await readAiRoutes(db, companyId) });
  } catch (error) {
    return serviceConfigError(error, "AI 服务配置加载失败");
  }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) return Response.json({ error: "请求参数不是有效的 JSON 对象" }, { status: 400 });
    const companyId = Number(payload.companyId);
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "services.write");
    const parsed = parseServiceConfigPayload(payload);
    if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });

    if (payload.apiKey !== undefined && typeof payload.apiKey !== "string") return Response.json({ error: "API Key 格式无效" }, { status: 400 });
    const apiKey = typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";
    if (/[\r\n\0]/.test(apiKey)) return Response.json({ error: "API Key 格式无效" }, { status: 400 });
    if (apiKey.length > 8192) return Response.json({ error: "API Key 长度超出限制" }, { status: 400 });
    const apiKeyEncrypted = apiKey ? await encryptSecret(apiKey) : "";
    const values = parsed.value;
    const db = await ensureDatabase();
    if (!await companyExists(db, companyId)) return Response.json({ error: "公司不存在" }, { status: 404 });

    try {
      const inserted = await db.prepare(`INSERT INTO service_configs
          (company_id,service_type,name,provider,protocol,base_url,model,api_key_encrypted,enabled,timeout_seconds,max_retries,status)
          VALUES (?,'vision_ai',?,?,?,?,?,?,?,?,?,?) RETURNING id`).bind(
        companyId, values.name, values.provider, values.protocol, values.baseUrl, values.model, apiKeyEncrypted,
        0, values.timeoutSeconds, values.maxRetries, "inactive"
      ).first<{ id: number }>();
      const id = Number(inserted?.id);
      if (!Number.isInteger(id) || id <= 0) throw new Error("服务配置创建失败");

      await db.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,?,'service_config',?,?)`).bind(companyId, auth.user.id, auth.user.displayName, "create", String(id), JSON.stringify({
        companyId, serviceType: "vision_ai", name: values.name, provider: values.provider,
        protocol: values.protocol, enabled: false, hasApiKey: Boolean(apiKeyEncrypted),
      })).run();
      const created = await db.prepare("SELECT * FROM service_configs WHERE id=?").bind(id).first<Record<string, unknown>>();
      if (!created) throw new Error("服务配置创建失败");
      return Response.json({ config: mapServiceConfig(created) }, { status: 201 });
    } catch (error) {
      if (isUniqueConstraintError(error)) return Response.json({ error: "AI 服务已存在，请刷新后重试" }, { status: 409 });
      throw error;
    }
  } catch (error) {
    return serviceConfigError(error, "AI 服务配置保存失败");
  }
}

function companyExists(db: PostgresDatabase, companyId: number) {
  return db.prepare("SELECT id FROM companies WHERE id=? AND status='active'").bind(companyId).first();
}

function isUniqueConstraintError(error: unknown) {
  return /unique|constraint/i.test(error instanceof Error ? error.message : String(error));
}
