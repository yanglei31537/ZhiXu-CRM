import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore, plainObject } from "../../../../lib/enterprise-api-security";
import { checkRepeatAccess, mutateRepeat, parseRepeatQuery, readRepeat, repeatAction } from "../../../../lib/growth-repeat-service";

export async function GET(request: Request) {
  try {
    const filters = parseRepeatQuery(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, filters.companyId, "orders.read");
    checkRepeatAccess(auth.permissions);
    return noStore(Response.json(await readRepeat(await ensureDatabase(), filters)));
  } catch (error) { return noStore(jsonError(error)); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request, 8192));
    const { companyId, action } = repeatAction(body);
    const auth = await requireCompanyPermission(request, companyId, "orders.read");
    checkRepeatAccess(auth.permissions, action);
    const result = await mutateRepeat(await ensureDatabase(), auth.user.id, body);
    return noStore(Response.json(result, { status: !result.replayed && result.quotationId ? 201 : 200 }));
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "23505" || code === "23503") return noStore(Response.json({
      error: "该别名或包装已存在，或关联资料已变化，请刷新核对", code: "repeat_conflict",
    }, { status: 409 }));
    return noStore(jsonError(error));
  }
}
