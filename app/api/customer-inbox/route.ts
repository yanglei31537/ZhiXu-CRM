import {ensureDatabase,jsonError} from "../../../db/runtime";
import {requireCompanyPermission,requireMutationOrigin} from "../../../lib/auth";
import {readBoundedJsonRequest} from "../../../lib/bounded-json-request";
import {assertOnlyKeys,enumValue,noStore,optionalText,plainObject,positiveInteger} from "../../../lib/enterprise-api-security";
import {listIncoming,countIncomingUnread,markIncomingRead} from "../../../lib/customer-inbox-store";
import {configureInbox,inboxConfig,syncInbox} from "../../../lib/customer-inbox-sync";
import {startInboxReply} from "../../../lib/customer-inbox-reply";

export const runtime="nodejs";
const respond=(value:unknown)=>noStore(Response.json(value));

async function viewer(request:Request,companyId:number) {
  await requireCompanyPermission(request,companyId,"crm.read");
  await requireCompanyPermission(request,companyId,"customers.read");
  const auth=await requireCompanyPermission(request,companyId,"email.read");
  return {companyId,userId:auth.user.id,admin:["owner","admin"].includes(auth.membership.role)};
}

export async function GET(request:Request) {
  try {
    const params=new URL(request.url).searchParams;
    const companyId=positiveInteger(params.get("companyId"),"公司");
    if(params.get("settings")==="1"){
      await requireCompanyPermission(request,companyId,"services.write");
      return respond(await inboxConfig(await ensureDatabase(),companyId));
    }
    const scope=await viewer(request,companyId);
    const db=await ensureDatabase();
    const {enabled,lastSyncAt}=await inboxConfig(db,companyId);
    if(params.get("count")==="1")return respond({enabled,lastSyncAt,unreadCount:await countIncomingUnread(db,scope)});
    const page=positiveInteger(params.get("page")||1,"页码");
    const q=optionalText(params.get("q"),"搜索词",120);
    return respond({...await listIncoming(db,scope,{q,page,unread:params.get("unread")==="1"}),enabled,lastSyncAt});
  } catch(error){return noStore(jsonError(error,"客户来信读取失败"));}
}

export async function POST(request:Request) {
  try {
    requireMutationOrigin(request);
    const body=plainObject(await readBoundedJsonRequest(request,12*1024));
    const companyId=positiveInteger(body.companyId,"公司");
    const action=enumValue(body.action,["configure","disable","sync","read","reply"] as const,"收件操作");
    if(action==="read"||action==="reply"){
      assertOnlyKeys(body,["companyId","action","id"]);
      const scope=await viewer(request,companyId);
      const id=positiveInteger(body.id,"来信");
      if(action==="reply"){
        await requireCompanyPermission(request,companyId,"email.send");
        return respond(await startInboxReply(await ensureDatabase(),scope,id));
      }
      return respond(await markIncomingRead(await ensureDatabase(),scope,id));
    }
    const auth=await requireCompanyPermission(request,companyId,"services.write");
    if(action==="sync"){
      assertOnlyKeys(body,["companyId","action"]);
      return respond(await syncInbox(await ensureDatabase(),companyId));
    }
    assertOnlyKeys(body,action==="configure"?["companyId","action","revision","host","username","password","summaryEnabled"]:["companyId","action","revision"]);
    return respond(await configureInbox(await ensureDatabase(),companyId,auth.user.id,body));
  } catch(error){return noStore(jsonError(error,"收件操作未完成，请核对配置后重试"));}
}
