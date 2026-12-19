import { ensureDatabase } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import { serviceConfigError } from "../../../../lib/service-configs";
import { isAiRouting, readAiRoutes } from "../../../../lib/ai-service-routing";

export async function PUT(request: Request) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    const companyId = payload?.companyId;
    const versions = payload?.serviceRevisions;
    if (!isAiRouting(payload) || typeof companyId !== "number" || !Number.isSafeInteger(companyId) || companyId <= 0
      || !versions || typeof versions !== "object" || Array.isArray(versions)) {
      return Response.json({ error: "公司、服务或分流版本无效，请刷新后重试" }, { status: 400 });
    }
    const auth = await requireCompanyPermission(request, companyId, "services.write");
    const { defaultId, intakeId, assistantId, revision } = payload;
    const db = await ensureDatabase();
    return await db.transaction(async tx => {
      // Activation, deletion and routing changes lock the same company row first.
      const company = await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
      if (!company) return Response.json({ error: "公司不存在" }, { status: 404 });
      const previous = await readAiRoutes(tx, companyId);
      if (previous.revision !== revision) return Response.json({ error: "分流已由其他管理员更改，请刷新后重试" }, { status: 409 });
      for (const id of new Set([defaultId, intakeId, assistantId])) {
        if (id === null) continue;
        const service = await tx.prepare(`SELECT protocol,model,revision FROM service_configs
          WHERE id=? AND company_id=? AND service_type='vision_ai' AND enabled=1
            AND status='active' AND last_test_status='success' FOR SHARE`).bind(id, companyId)
          .first<{ protocol: string; model: string; revision: number }>();
        if (!service || service.revision !== (versions as Record<string, unknown>)[id]) {
          return Response.json({ error: "所选服务已变化或不可用，请刷新并选择已通过测试且已启用的服务" }, { status: 409 });
        }
        if ((id === assistantId || id === defaultId) && (service.protocol !== "openai_compatible" || !service.model.trim())) {
          return Response.json({ error: "公司默认和 AI 助手需要指定模型的 OpenAI 兼容服务" }, { status: 400 });
        }
      }
      await tx.prepare(`INSERT INTO ai_service_routes (company_id, default_id, intake_id, assistant_id)
        VALUES (?, ?, ?, ?) ON CONFLICT (company_id) DO UPDATE SET
          default_id=EXCLUDED.default_id, intake_id=EXCLUDED.intake_id, assistant_id=EXCLUDED.assistant_id,
          revision=ai_service_routes.revision+1, updated_at=CURRENT_TIMESTAMP`)
        .bind(companyId, defaultId, intakeId, assistantId).run();
      const routing = await readAiRoutes(tx, companyId);
      await tx.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,'update','service_config',?,?)`)
        .bind(companyId, auth.user.id, auth.user.displayName, "routing-" + companyId, JSON.stringify({ name: "服务分流", previous, routing })).run();
      return Response.json({ routing });
    });
  } catch (error) {
    return serviceConfigError(error, "AI 服务分流保存失败");
  }
}
