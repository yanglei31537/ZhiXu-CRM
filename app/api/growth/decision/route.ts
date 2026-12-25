import { ensureDatabase,jsonError } from "../../../../db/runtime";
import { AuthError,requireCompanyPermission,requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { assertOnlyKeys,enumValue,noStore,optionalText,plainObject,safeAuditJson } from "../../../../lib/enterprise-api-security";
import { orderCheckId } from "../../../../lib/order-check-service";
import { canDecide,conditionsOf } from "../../../../lib/decision-model";
import { comparisonPrompt } from "../../../../lib/decision-advice";
import { sourceConflict } from "../../../../lib/decision-source";
import { decisionCatalog,decisionPreview,reviewDecision,saveDecision } from "../../../../lib/decision-watch";

const bad=()=>new AuthError("请检查报价、操作方式及方案版本。",400,"decision_invalid");
async function authorize(request:Request,companyId:number) {
  const {user,permissions}=await requireCompanyPermission(request,companyId,"reports.read");
  if(!canDecide(permissions)||user.mustChangePassword||request.headers.get("x-zhixu-account")!==String(user.id))
    throw new AuthError("账号或权限已变化，请重新进入经营中心。",403,"decision_denied");
  return user;
}
const json=(data:unknown)=>noStore(Response.json(data));
export async function GET(request:Request) {
  try {
    const params=new URL(request.url).searchParams;
    for(const key of params.keys())
      if(!["companyId","quoteId","q"].includes(key)||params.getAll(key).length!==1)throw bad();
    const companyId=orderCheckId(params.get("companyId"));
    const user=await authorize(request,companyId);
    const quoteId=params.has("quoteId")?orderCheckId(params.get("quoteId")):null;
    const db=await ensureDatabase();
    const catalog=await decisionCatalog(db,companyId,user.id,quoteId,optionalText(params.get("q"),"搜索词",60));
    const ai=await import("../../../../lib/ai-assistant-model").then(m=>m.aiModelAvailability(db,companyId))
      .then(({ready,target,serviceName,model})=>({ready,target,serviceName,model})).catch(()=>null);
    return json({...catalog,ai});
  }catch(e){return noStore(jsonError(e));}
}

const active=new Set<number>();
const last=new Map<number,number>();
function reserve(userId:number) {
  const now=Date.now();
  for(const [id,when] of last)if(now-when>10_000)last.delete(id);
  if(active.has(userId)||active.size>=4||last.has(userId))throw new AuthError("请稍后再请求助手复核。",429,"decision_busy");
  active.add(userId);last.set(userId,now);
}

export async function POST(request:Request) {
  try {
    requireMutationOrigin(request);
    const body=plainObject(await readBoundedJsonRequest(request,10*1024));
    const companyId=orderCheckId(body.companyId),quoteId=orderCheckId(body.quoteId);
    const action=enumValue(body.action,["preview","save","recheck","pause","advice"] as const,"操作");
    const keys=["companyId","quoteId","action"];
    const user=await authorize(request,companyId);
    const db=await ensureDatabase();
    if(action==="pause"||action==="recheck"){
      assertOnlyKeys(body,[...keys,"revision"]);
      return json(await reviewDecision(db,companyId,user.id,quoteId,action,orderCheckId(body.revision)));
    }
    const conditions=conditionsOf(body.conditions);
    keys.push("conditions");
    if(action==="preview"){
      assertOnlyKeys(body,keys);
      return json(await decisionPreview(db,companyId,user.id,quoteId,conditions));
    }
    const stamp=body.stamp;
    if(typeof stamp!=="string"||!/^[0-9a-f]{64}$/.test(stamp))throw bad();
    if(action==="save"){
      assertOnlyKeys(body,[...keys,"stamp","revision","watch"]);
      if(typeof body.watch!=="boolean"||typeof body.revision!=="number")throw bad();
      return json(await saveDecision(db,companyId,user.id,quoteId,conditions,stamp,
        body.revision===0?0:orderCheckId(body.revision),body.watch));
    }
    assertOnlyKeys(body,[...keys,"stamp","target"]);
    const target=body.target;
    if(typeof target!=="string"||!/^[0-9a-f]{64}$/.test(target))throw bad();
    const fresh=await decisionPreview(db,companyId,user.id,quoteId,conditions);
    if(fresh.stamp!==stamp)throw sourceConflict();
    const {aiModelAvailability,answerMediaQuestion}=await import("../../../../lib/ai-assistant-model");
    const ai=await aiModelAvailability(db,companyId);
    if(!ai.ready||ai.target!==target)throw sourceConflict("助手服务已变化，请刷新并重新确认发送目标。");
    reserve(user.id);
    try {
      await authorize(request,companyId);
      await db.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES (?,?,?,'decision_advice','sales_quotation',?,?)`)
        .bind(companyId,user.id,user.displayName,String(quoteId),safeAuditJson({revision:fresh.report.revision})).run();
      const answer=await answerMediaQuestion(db,companyId,{target,question:comparisonPrompt(fresh.report),
        signal:AbortSignal.any([request.signal,AbortSignal.timeout(45000)])}).catch(()=>{
        throw new AuthError("助手未能完成复核，本地推演仍可使用。",502,"decision_ai_failed");
      });
      const current=await authorize(request,companyId);
      if(current.id!==user.id)throw sourceConflict();
      return json({answer:answer.slice(0,1200)});
    }finally{active.delete(user.id);}
  }catch(e){
    if(e instanceof RangeError)return noStore(Response.json({error:e.message},{status:400}));
    return noStore(jsonError(e));
  }
}
