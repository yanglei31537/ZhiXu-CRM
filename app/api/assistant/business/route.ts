import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore, plainObject, positiveInteger } from "../../../../lib/enterprise-api-security";
import { aiUuid, type AiScope } from "../../../../lib/ai-assistant-service";
import { mutateAiBusinessDraft, readAiBusinessOptions } from "../../../../lib/ai-business-service";
import { captureAiDiagnostic } from "../../../../lib/ai-assistant-diagnostics";

async function scopeFor(request: Request, companyId: number): Promise<AiScope> {
  const auth = await requireCompanyPermission(request, companyId, "company.read");
  return { companyId, userId: auth.user.id, permissions: auth.permissions, authorize: async permission => { await requireCompanyPermission(request, companyId, permission); } };
}
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const scope = await scopeFor(request, positiveInteger(params.get("companyId"), "公司"));
    return noStore(Response.json(await readAiBusinessOptions(await ensureDatabase(), scope, aiUuid(params.get("taskId"), "任务"), params)));
  } catch (error) { return noStore(jsonError(error)); }
}
export async function POST(request: Request) {
  let failedScope: AiScope | undefined, failedTaskId = "";
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request, 64 * 1024));
    const scope = await scopeFor(request, positiveInteger(body.companyId, "公司"));
    failedScope = scope; failedTaskId = aiUuid(body.taskId, "任务");
    return noStore(Response.json(await mutateAiBusinessDraft(await ensureDatabase(), scope, failedTaskId, body)));
  } catch (error) {
    if (failedScope && failedTaskId) {
      const diagnostic = captureAiDiagnostic(error, "business.review");
      await (await ensureDatabase()).prepare("UPDATE ai_tasks SET diagnostic_json=?::jsonb WHERE id=? AND company_id=? AND user_id=? AND result_json->'draft'->>'status'='draft'")
        .bind(JSON.stringify(diagnostic), failedTaskId, failedScope.companyId, failedScope.userId).run().catch(() => undefined);
    }
    return noStore(jsonError(error));
  }
}
