import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireMutationOrigin, requirePlatformAdmin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore, plainObject } from "../../../../lib/enterprise-api-security";
import { createTrialCompany } from "../../../../lib/growth-demo";
import { isLocalDesktopRuntime } from "../../../../lib/local-desktop-mode";

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    if (!isLocalDesktopRuntime() || process.env.ZHIXU_LOCAL_TRIAL !== "1") {
      throw new AuthError("此操作仅适用于独立体验版。", 404, "trial_unavailable");
    }
    const auth = await requirePlatformAdmin(request);
    const body = plainObject(await readBoundedJsonRequest(request, 1024));
    if (body.confirm !== true || Object.keys(body).length !== 1) {
      throw new AuthError("请确认创建虚构示例公司。", 400, "trial_confirm_required");
    }
    const result = await createTrialCompany(await ensureDatabase(), auth.user);
    return noStore(Response.json(result, { status: result.created ? 201 : 200 }));
  } catch (error) { return noStore(jsonError(error, "示例公司创建未完成，请重试。")); }
}
