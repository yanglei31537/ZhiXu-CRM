import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { aiUuid, type AiScope } from "../../../../lib/ai-assistant-service";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore, optionalPositiveInteger, plainObject, positiveInteger } from "../../../../lib/enterprise-api-security";
import { mutateCustomerMail, readCustomerMail } from "../../../../lib/ai-customer-mail";

export const runtime = "nodejs";

async function scopeFor(request:Request, companyId:number):Promise<AiScope> {
  const actor = await requireCompanyPermission(request, companyId, "email.send");
  return {companyId,userId:actor.user.id,permissions:actor.permissions,authorize:async permission=>{
    await requireCompanyPermission(request,companyId,permission);
  }};
}

export async function GET(request:Request) {
  try {
    const params=new URL(request.url).searchParams;
    const scope=await scopeFor(request,positiveInteger(params.get("companyId"),"公司"));
    const result=await readCustomerMail(await ensureDatabase(),scope,aiUuid(params.get("taskId"),"邮件"),{
      q:params.get("q") ?? undefined, customerId:optionalPositiveInteger(params.get("customerId"),"客户") ?? undefined,
    });
    return noStore(Response.json(result));
  } catch(error){return noStore(jsonError(error,"邮件资料读取失败"));}
}

export async function POST(request:Request) {
  try {
    requireMutationOrigin(request);
    const body=plainObject(await readBoundedJsonRequest(request,32*1024));
    const scope=await scopeFor(request,positiveInteger(body.companyId,"公司"));
    const result=await mutateCustomerMail(await ensureDatabase(),scope,aiUuid(body.taskId,"邮件"),body);
    return noStore(Response.json(result));
  } catch(error){return noStore(jsonError(error,"未能取得邮件回执，请刷新核对，避免重复发送"));}
}
