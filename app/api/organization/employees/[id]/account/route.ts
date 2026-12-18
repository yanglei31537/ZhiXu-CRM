import { ensureDatabase, jsonError } from "../../../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../../../lib/auth";
import { assignEmployeeAccess, deliverEmployeeInvitation, readEmployeeAccount } from "../../../../../../lib/employee-account-service";
import { readBoundedJsonRequest } from "../../../../../../lib/bounded-json-request";
import { assertOnlyKeys, enumValue, noStore, plainObject, positiveInteger } from "../../../../../../lib/enterprise-api-security";
type Context = { params: Promise<{ id: string }> };
async function authorize(request: Request, companyId: number) {
  const actor = await requireCompanyPermission(request, companyId, "members.manage");
  if (!["owner", "admin"].includes(actor.membership.role)) throw new AuthError("仅公司所有者和管理员可以分配账号", 403, "account_manager_required");
  return actor;
}
export async function GET(request: Request, context: Context) {
  try {
    const companyId = positiveInteger(new URL(request.url).searchParams.get("companyId"), "公司");
    await authorize(request, companyId);
    const account = await readEmployeeAccount(await ensureDatabase(), companyId, positiveInteger((await context.params).id, "员工"));
    return noStore(Response.json({ account }));
  } catch (error) { return noStore(jsonError(error)); }
}
export async function POST(request: Request, context: Context) {
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request, 16 * 1024));
    assertOnlyKeys(body, ["companyId", "action", "role"]);
    const companyId = positiveInteger(body.companyId, "公司"), employeeId = positiveInteger((await context.params).id, "员工");
    const actor = await authorize(request, companyId);
    const action = enumValue(body.action, ["provision", "permissions", "resend"] as const, "账号操作");
    const db = await ensureDatabase();
    if (action !== "resend") await assignEmployeeAccess(db, actor, employeeId, body.role, action);
    const account = action === "permissions" ? await readEmployeeAccount(db, companyId, employeeId) : await deliverEmployeeInvitation(db, actor, employeeId, action === "resend");
    return noStore(Response.json({ account }));
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return noStore(Response.json({ error: "邮箱已被占用，请刷新后核对账号" }, { status: 409 }));
    return noStore(jsonError(error));
  }
}
