import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireMutationOrigin } from "../../../../lib/auth";
import { aiScopeFor, auditAi, auditFailure } from "../../../../lib/ai-audit";
import { aiUuid, type AiScope } from "../../../../lib/ai-assistant-service";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore, optionalPositiveInteger, plainObject, positiveInteger } from "../../../../lib/enterprise-api-security";
import { mutateCustomerMail, readCustomerMail } from "../../../../lib/ai-customer-mail";

export const runtime = "nodejs";

export async function GET(request:Request) {
  let scope: AiScope | undefined;
  try {
    const params=new URL(request.url).searchParams;
    scope=await aiScopeFor(request,positiveInteger(params.get("companyId"),"公司"));
    await scope.authorize("email.send");
    const result=await readCustomerMail(await ensureDatabase(),scope,aiUuid(params.get("taskId"),"邮件"),{
      q:params.get("q") ?? undefined, customerId:optionalPositiveInteger(params.get("customerId"),"客户") ?? undefined,
    });
    return noStore(Response.json(result));
  } catch(error){
    await auditAi(scope, "ai_mail_options", auditFailure(error));
    return noStore(jsonError(error,"邮件资料读取失败"));
  }
}

export async function POST(request:Request) {
  let scope: AiScope | undefined, taskId: string | undefined, sending = false;
  try {
    requireMutationOrigin(request);
    const body=plainObject(await readBoundedJsonRequest(request,32*1024));
    sending = body.action === "send";
    scope=await aiScopeFor(request,positiveInteger(body.companyId,"公司"));
    await scope.authorize("email.send");
    taskId=aiUuid(body.taskId,"邮件");
    const result=await mutateCustomerMail(await ensureDatabase(),scope,taskId,body);
    return noStore(Response.json(result));
  } catch(error){
    const failure = auditFailure(error);
    await auditAi(scope, sending ? "ai_mail_send" : "ai_mail_save",
      sending && failure !== "denied" && !(error instanceof Error && "status" in error) ? "unknown" : failure, {taskId});
    return noStore(jsonError(error,"未能取得邮件回执，请刷新核对，避免重复发送"));
  }
}
