import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore, plainObject } from "../../../../lib/enterprise-api-security";
import { changeOrderCredit, orderCheckId, orderCheckOptions, previewOrderCheck } from "../../../../lib/order-check-service";

async function actorFor(request: Request, companyId: number) {
  const { user, permissions } = await requireCompanyPermission(request,companyId,"orders.read");
  if (!permissions.includes("customers.read")) throw new AuthError("需要客户查看权限",403,"permission_denied");
  return { id:user.id, displayName:user.displayName, permissions };
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = orderCheckId(params.get("companyId"));
    const actor = await actorFor(request,companyId);
    return noStore(Response.json(await orderCheckOptions(await ensureDatabase(),companyId,actor,params)));
  } catch (error) { return noStore(jsonError(error)); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request,160 * 1024)), companyId = orderCheckId(body.companyId);
    const actor = await actorFor(request,companyId);
    const db = await ensureDatabase();
    const result = body.action === "preview" ? await previewOrderCheck(db,companyId,actor,body)
      : await changeOrderCredit(db,companyId,actor.id,body);
    return noStore(Response.json(result));
  } catch (error) { return noStore(jsonError(error)); }
}
