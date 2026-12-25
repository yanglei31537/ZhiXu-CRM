import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore, plainObject, positiveInteger } from "../../../../lib/enterprise-api-security";
import { mutatePool } from "../../../../lib/lead-pool";
import { readPool } from "../../../../lib/lead-pool-read";

export const runtime = "nodejs";

async function scope(request: Request, companyId: number, write: boolean, mail: boolean) {
  const auth = await requireCompanyPermission(request, companyId, "crm.read");
  await requireCompanyPermission(request, companyId, "customers.read");
  if (write) await requireCompanyPermission(request, companyId, "customers.write");
  if (mail) await requireCompanyPermission(request, companyId, "email.read");
  return {companyId,userId:auth.user.id};
}

function problem(error: unknown) {
  if (error instanceof AuthError) return noStore(Response.json({error:error.message,code:error.code},{status:error.status}));
  const code = (error as {code?:string}).code;
  if (code === "23505" || code === "23503") return noStore(Response.json({error:"关联资料已变动，请刷新再试"},{status:409}));
  return noStore(jsonError(new Error("pool_request_failed"),"线索操作失败，请刷新后重试"));
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const mail = params.has("mailId") || params.get("lookup") === "link" || ["mail","resolved"].includes(params.get("view") ?? "");
    const who = await scope(request,positiveInteger(params.get("companyId"),"公司"),false,mail);
    return noStore(Response.json(await readPool(await ensureDatabase(),who,params)));
  } catch (error) { return problem(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request,24*1024));
    const who = await scope(request,positiveInteger(body.companyId,"公司"),true,["lead","link","dismiss"].includes(String(body.action)));
    return noStore(Response.json(await mutatePool(await ensureDatabase(),who,body)));
  } catch (error) { return problem(error); }
}
