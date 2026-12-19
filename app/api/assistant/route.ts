import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, requireMutationOrigin } from "../../../lib/auth";
import { aiScopeFor, auditAi, auditFailure } from "../../../lib/ai-audit";
import { readBoundedJsonRequest } from "../../../lib/bounded-json-request";
import { assertOnlyKeys, enumValue, noStore, optionalText, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { AI_CAPABILITY_IDS } from "../../../lib/ai-assistant-types";
import { aiCapability } from "../../../lib/ai-assistant-registry";
import { aiUuid, createAiConversation, listAiConversations, readAiConversation, sendAiMessage, type AiScope } from "../../../lib/ai-assistant-service";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const scope = await aiScopeFor(request, positiveInteger(params.get("companyId"), "公司"));
    const db = await ensureDatabase();
    const id = params.get("conversationId");
    const view = id ? await readAiConversation(db, scope, aiUuid(id, "会话")) : await listAiConversations(db, scope);
    await scope.authorize("company.read");
    return noStore(Response.json(view));
  } catch (error) { return noStore(jsonError(error)); }
}

export async function POST(request: Request) {
  let attempted: AiScope | undefined, capabilityId: string | undefined;
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request, 16 * 1024));
    const action = enumValue(body.action, ["create", "message"] as const, "AI 操作");
    assertOnlyKeys(body, action === "create" ? ["action", "companyId", "conversationId"] : ["action", "companyId", "conversationId", "requestId", "text", "module", "capability", "source"]);
    const scope = await aiScopeFor(request, positiveInteger(body.companyId, "公司"));
    if (action === "message") attempted = scope;
    const db = await ensureDatabase(), conversationId = aiUuid(body.conversationId, "会话");
    if (action === "create") return noStore(Response.json(await createAiConversation(db, scope, conversationId)));
    const selected = body.capability == null ? null : enumValue(body.capability, AI_CAPABILITY_IDS, "AI 能力");
    capabilityId = selected ?? undefined;
    const text = optionalText(body.text, "输入内容", 2000);
    let source;
    if (body.source != null) {
      const ref = plainObject(body.source);
      assertOnlyKeys(ref, ["taskId","card","row"]);
      source = { taskId:aiUuid(ref.taskId,"来源任务"), card:positiveInteger(ref.card,"结果表"), row:positiveInteger(ref.row,"行") };
      if (source.card > 8 || source.row > 20 || selected !== "crm.followup") {
        throw new AuthError("请选择查询结果中的一位客户登记跟进", 400, "invalid_ai_source");
      }
    }
    if (!text && !selected) throw new AuthError("请输入需求或选择查询能力", 400, "empty_ai_input");
    const capability = selected ? aiCapability(selected)!.id : null;
    if (capability) for (const permission of aiCapability(capability)!.permissions) await scope.authorize(permission);
    return noStore(Response.json(await sendAiMessage(db, scope, { conversationId, requestId: aiUuid(body.requestId, "请求"), text, module: optionalText(body.module, "当前模块", 80), capability, source })));
  } catch (error) {
    await auditAi(attempted, "ai_query_request", auditFailure(error), { capability: capabilityId });
    return noStore(jsonError(error));
  }
}
