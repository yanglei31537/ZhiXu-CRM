import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { enumValue, noStore } from "../../../../lib/enterprise-api-security";
import { automationDashboard, changeAutomation } from "../../../../lib/growth-automation";
import { bounded, parseCommand } from "../../../../lib/growth-automation-input";
import { triggerKinds } from "../../../../lib/growth-automation-types";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    for (const key of params.keys()) {
      if (!["companyId", "page", "kind", "taskId"].includes(key) || params.getAll(key).length !== 1)
        throw new AuthError("查询条件无效", 400, "invalid_query");
    }
    const companyId = bounded(Number(params.get("companyId")), "公司");
    const page = bounded(Number(params.get("page") ?? 1), "页码", 1, 100000);
    const kind = params.has("kind") ? enumValue(params.get("kind"), triggerKinds, "触发条件") : undefined;
    const taskId = params.has("taskId") ? bounded(Number(params.get("taskId")), "待办") : undefined;
    const auth = await requireCompanyPermission(request, companyId, "company.read");
    const data = await automationDashboard(await ensureDatabase(), companyId, auth.user.id, auth.permissions, page, kind, taskId);
    return noStore(Response.json(data));
  } catch (error) { return noStore(jsonError(error, "经营提醒读取失败")); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const command = parseCommand(await readBoundedJsonRequest(request, 4096));
    const auth = await requireCompanyPermission(request, command.companyId,
      command.op === "claim" ? "customers.write" : "company.manage");
    const data = await changeAutomation(await ensureDatabase(), auth.user.id, command);
    return noStore(Response.json(data));
  } catch (error) { return noStore(jsonError(error, "经营规则操作失败")); }
}
