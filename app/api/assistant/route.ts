import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { readBoundedJsonRequest } from "../../../lib/bounded-json-request";
import { assertOnlyKeys, enumValue, noStore, optionalText, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { AI_CAPABILITY_IDS } from "../../../lib/ai-assistant-types";
import { aiCapability } from "../../../lib/ai-assistant-registry";
import { aiUuid, createAiConversation, listAiConversations, readAiConversation, sendAiMessage, type AiScope } from "../../../lib/ai-assistant-service";

export const runtime = "nodejs";

async function scopeFor(request: Request, companyId: number): Promise<AiScope> {
  const auth = await requireCompanyPermission(request, companyId, "company.read");
  return { companyId, userId: auth.user.id, permissions: auth.permissions,
    authorize: async permission => { await requireCompanyPermission(request, companyId, permission); } };
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const scope = await scopeFor(request, positiveInteger(params.get("companyId"), "公司"));
    const db = await ensureDatabase();
    const id = params.get("conversationId");
    return noStore(Response.json(id ? await readAiConversation(db, scope, aiUuid(id, "会话")) : await listAiConversations(db, scope)));
  } catch (error) { return noStore(jsonError(error)); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request, 16 * 1024));
    const action = enumValue(body.action, ["create", "message"] as const, "AI 操作");
    assertOnlyKeys(body, action === "create" ? ["action", "companyId", "conversationId"] : ["action", "companyId", "conversationId", "requestId", "text", "module", "capability", "source"]);
    const scope = await scopeFor(request, positiveInteger(body.companyId, "公司"));
    const db = await ensureDatabase(), conversationId = aiUuid(body.conversationId, "会话");
    if (action === "create") return noStore(Response.json(await createAiConversation(db, scope, conversationId)));
    const selected = body.capability == null ? null : enumValue(body.capability, AI_CAPABILITY_IDS, "AI 能力");
    const text = optionalText(body.text, "输入内容", 4000);
    let source;
    if (body.source != null) {
      const ref = plainObject(body.source);
      assertOnlyKeys(ref, ["taskId","card","row"]);
      source = { taskId:aiUuid(ref.taskId,"来源任务"), card:positiveInteger(ref.card,"结果表"), row:positiveInteger(ref.row,"行") };
      if (source.card > 4 || source.row > 20 || selected !== "crm.followup") {
        return noStore(Response.json({error:"请选择查询结果中的一位客户登记跟进"},{status:400}));
      }
    }
    if (!text && !selected) return noStore(Response.json({ error: "请输入需求或选择查询能力" }, { status: 400 }));
    const capability = selected ? aiCapability(selected)!.id : null;
    if (capability) for (const permission of aiCapability(capability)!.permissions) await scope.authorize(permission);
    return noStore(Response.json(await sendAiMessage(db, scope, { conversationId, requestId: aiUuid(body.requestId, "请求"), text, module: optionalText(body.module, "当前模块", 80), capability, source })));
  } catch (error) { return noStore(jsonError(error)); }
}
