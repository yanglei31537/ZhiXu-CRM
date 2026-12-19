import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireMutationOrigin } from "../../../../lib/auth";
import { aiScopeFor, auditAi, auditFailure } from "../../../../lib/ai-audit";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore, plainObject, positiveInteger } from "../../../../lib/enterprise-api-security";
import { aiUuid, type AiScope } from "../../../../lib/ai-assistant-service";
import { mutateAiBusinessDraft, readAiBusinessOptions } from "../../../../lib/ai-business-service";
import { captureAiDiagnostic } from "../../../../lib/ai-assistant-diagnostics";

export async function GET(request: Request) {
  let scope: AiScope | undefined;
  try {
    const params = new URL(request.url).searchParams;
    scope = await aiScopeFor(request, positiveInteger(params.get("companyId"), "公司"));
    return noStore(Response.json(await readAiBusinessOptions(await ensureDatabase(), scope, aiUuid(params.get("taskId"), "任务"), params)));
  } catch (error) {
    await auditAi(scope, "ai_business_options", auditFailure(error));
    return noStore(jsonError(error));
  }
}
export async function POST(request: Request) {
  let failedScope: AiScope | undefined, failedTaskId = "";
  let saving = false;
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request, 64 * 1024));
    saving = body.action === "save";
    const scope = await aiScopeFor(request, positiveInteger(body.companyId, "公司"));
    failedScope = scope; failedTaskId = aiUuid(body.taskId, "任务");
    return noStore(Response.json(await mutateAiBusinessDraft(await ensureDatabase(), scope, failedTaskId, body)));
  } catch (error) {
    await auditAi(failedScope, saving ? "ai_draft_save" : "ai_confirm", auditFailure(error), { taskId: failedTaskId });
    if (failedScope && failedTaskId) {
      const diagnostic = captureAiDiagnostic(error, "business.review");
      const {companyId, userId} = failedScope;
      await ensureDatabase().then(db => db.prepare("UPDATE ai_tasks SET diagnostic_json=?::jsonb WHERE id=? AND company_id=? AND user_id=? AND result_json->'draft'->>'status'='draft'")
        .bind(JSON.stringify(diagnostic), failedTaskId, companyId, userId).run()).catch(() => undefined);
    }
    return noStore(jsonError(error));
  }
}
