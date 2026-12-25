import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore, plainObject } from "../../../../lib/enterprise-api-security";
import { caseId, mutateCase, readCases } from "../../../../lib/cases";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const company = caseId(params.get("companyId"),"公司");
    const auth = await requireCompanyPermission(request,company,"crm.read");
    return noStore(Response.json(await readCases(await ensureDatabase(),company,auth.user.id,params)));
  } catch (error) { return noStore(jsonError(error,"工单读取失败，请刷新重试")); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request,12*1024));
    const company = caseId(body.companyId,"公司");
    const auth = await requireCompanyPermission(request,company,"customers.write");
    return noStore(Response.json(await mutateCase(await ensureDatabase(),company,auth.user.id,body)));
  } catch (error) { return noStore(jsonError(error,"未能确认工单操作结果，请刷新核对")); }
}
