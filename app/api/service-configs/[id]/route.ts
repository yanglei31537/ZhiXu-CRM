import { ensureDatabase, jsonError } from "../../../../db/runtime";
import type { PostgresDatabase } from "../../../../db/postgres-compat";
import { encryptSecret } from "../../../../lib/secrets";
import { mapServiceConfig, parseServiceConfigPayload } from "../../../../lib/service-configs";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext) {
  try {
    const id = parseId((await context.params).id);
    if (!id) return Response.json({ error: "服务配置编号无效" }, { status: 400 });
    await requireUser(request);
    const db = await ensureDatabase();
    const config = await getConfig(db, id);
    if (!config) return Response.json({ error: "服务配置不存在" }, { status: 404 });
    await requireCompanyPermission(request, Number(config.company_id), "services.read");
    return Response.json({ config: mapServiceConfig(config) });
  } catch (error) {
    return jsonError(error, "AI 服务配置加载失败");
  }
}

export async function PUT(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = parseId((await context.params).id);
    if (!id) return Response.json({ error: "服务配置编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) return Response.json({ error: "请求参数不是有效的 JSON 对象" }, { status: 400 });
    const db = await ensureDatabase();
    const current = await getConfig(db, id);
    if (!current) return Response.json({ error: "服务配置不存在" }, { status: 404 });
    const companyId = Number(current.company_id);
    if (payload.companyId !== undefined && Number(payload.companyId) !== companyId) return Response.json({ error: "服务配置不存在" }, { status: 404 });
    const auth = await requireCompanyPermission(request, companyId, "services.write");
    const expectedRevision = Number(payload.revision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      return Response.json({ error: "配置版本无效，请刷新后重试" }, { status: 400 });
    }

    const parsed = parseServiceConfigPayload(payload, current);
    if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });
    if (payload.apiKey !== undefined && typeof payload.apiKey !== "string") return Response.json({ error: "API Key 格式无效" }, { status: 400 });
    const apiKey = typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";
    if (apiKey.length > 8192) return Response.json({ error: "API Key 长度超出限制" }, { status: 400 });
    const apiKeyEncrypted = apiKey ? await encryptSecret(apiKey) : String(current.api_key_encrypted ?? "");
    const values = parsed.value;
    const connectionChanged = apiKey.length > 0
      || values.provider !== String(current.provider)
      || values.protocol !== String(current.protocol)
      || values.baseUrl !== String(current.base_url)
      || values.model !== String(current.model ?? "")
      || values.timeoutSeconds !== Number(current.timeout_seconds)
      || values.maxRetries !== Number(current.max_retries);
    const requestedEnabled = values.enabled;
    const enabling = requestedEnabled && !Boolean(current.enabled) && !connectionChanged;
    if (enabling && String(current.last_test_status) !== "success") {
      return Response.json({ error: "启用前必须先完成连接测试并取得成功结果" }, { status: 409 });
    }
    const effectiveEnabled = connectionChanged ? false : requestedEnabled;
    const status = effectiveEnabled ? "active" : "inactive";
    const updateSql = connectionChanged
      ? `UPDATE service_configs SET name=?,provider=?,protocol=?,base_url=?,model=?,api_key_encrypted=?,enabled=?,timeout_seconds=?,max_retries=?,status=?,
          last_tested_at=NULL,last_test_status='not_tested',last_test_message='连接参数已更新，请重新测试地址与鉴权',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND revision=?`
      : `UPDATE service_configs SET name=?,provider=?,protocol=?,base_url=?,model=?,api_key_encrypted=?,enabled=?,timeout_seconds=?,max_retries=?,status=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND revision=?`;

    try {
      await db.transaction(async transaction => {
        await transaction.prepare(`UPDATE service_configs SET enabled=0,status='inactive',revision=revision+1,updated_at=CURRENT_TIMESTAMP
          WHERE ?=1 AND company_id=? AND service_type='vision_ai' AND enabled=1 AND id<>?`).bind(effectiveEnabled ? 1 : 0, companyId, id).run();
        const updatedTarget = await transaction.prepare(updateSql).bind(
          values.name, values.provider, values.protocol, values.baseUrl, values.model, apiKeyEncrypted,
          effectiveEnabled ? 1 : 0, values.timeoutSeconds, values.maxRetries, status, id, companyId, expectedRevision
        ).run();
        if (updatedTarget.meta.changes !== 1) throw configRevisionConflict();
        await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
          VALUES (?,?,?,?,'service_config',?,?)`).bind(companyId, auth.user.id, auth.user.displayName, "update", String(id), JSON.stringify({
          companyId, name: values.name, provider: values.provider, protocol: values.protocol,
          requestedEnabled, enabled: effectiveEnabled, apiKeyUpdated: Boolean(apiKey), connectionChanged, previousRevision: expectedRevision,
        })).run();
      });
    } catch (error) {
      if ((error as { code?: unknown })?.code === "CONFIG_REVISION_CONFLICT") return Response.json({ error: "配置已被其他管理员修改，请刷新后重试" }, { status: 409 });
      if (isUniqueConstraintError(error)) return Response.json({ error: "同一公司只能启用一个智能采集服务" }, { status: 409 });
      throw error;
    }

    const updated = await getConfig(db, id);
    if (!updated) return Response.json({ error: "服务配置已被删除，请刷新后重试" }, { status: 409 });
    return Response.json({ config: mapServiceConfig(updated), requiresRetest: connectionChanged });
  } catch (error) {
    return jsonError(error, "AI 服务配置更新失败");
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const id = parseId((await context.params).id);
    if (!id) return Response.json({ error: "服务配置编号无效" }, { status: 400 });
    await requireUser(request);
    const db = await ensureDatabase();
    const current = await getConfig(db, id);
    if (!current) return Response.json({ error: "服务配置不存在" }, { status: 404 });
    const companyId = Number(current.company_id);
    const requestedCompanyId = Number(new URL(request.url).searchParams.get("companyId"));
    if (requestedCompanyId !== companyId) return Response.json({ error: "服务配置不存在" }, { status: 404 });
    const expectedRevision = Number(new URL(request.url).searchParams.get("revision"));
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      return Response.json({ error: "配置版本无效，请刷新后重试" }, { status: 400 });
    }
    const auth = await requireCompanyPermission(request, companyId, "services.write");
    try {
      await db.transaction(async transaction => {
        const deleted = await transaction.prepare("DELETE FROM service_configs WHERE id=? AND company_id=? AND revision=?")
          .bind(id, companyId, expectedRevision).run();
        if (deleted.meta.changes !== 1) throw configRevisionConflict();
        await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
          VALUES (?,?,?,?,'service_config',?,?)`).bind(companyId, auth.user.id, auth.user.displayName, "delete", String(id), JSON.stringify({
          companyId: Number(current.company_id), name: String(current.name), provider: String(current.provider), previousRevision: expectedRevision,
        })).run();
      });
    } catch (error) {
      if ((error as { code?: unknown })?.code === "CONFIG_REVISION_CONFLICT") return Response.json({ error: "配置已被其他管理员修改，请刷新后重试" }, { status: 409 });
      throw error;
    }
    return Response.json({ ok: true });
  } catch (error) {
    return jsonError(error, "AI 服务配置删除失败");
  }
}

function getConfig(db: PostgresDatabase, id: number) {
  return db.prepare("SELECT * FROM service_configs WHERE id=?").bind(id).first<Record<string, unknown>>();
}

function parseId(value: string) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : 0;
}

function isUniqueConstraintError(error: unknown) {
  return /unique|constraint/i.test(error instanceof Error ? error.message : String(error));
}

function configRevisionConflict() {
  return Object.assign(new Error("service config revision conflict"), { code: "CONFIG_REVISION_CONFLICT" });
}
