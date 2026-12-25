import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { safeAuditJson } from "./enterprise-api-security";
import { creditMember } from "./order-credit";
import { mutateCrm } from "./crm-service";
import { canDecide, canTrack, conditionsOf, summaryOf, type Conditions, type Risk, type Summary } from "./decision-model";
import { project, sourceConflict } from "./decision-source";
import { verifyProjection } from "./growth-simulator-engine";

type Actor = NonNullable<Awaited<ReturnType<typeof creditMember>>>;
type User = Pick<Actor,"id"|"displayName">;
export type DecisionState = "watching"|"attention"|"paused"|"closed"|"saved";
type Entry = {
  id:number; revision:number; state:DecisionState; assumptions:Conditions;
  initial:Summary; latest:Summary; reasons:Risk[]; taskId:number|null;
  checkedAt:string; savedAt:string; openTask:boolean; doneTask:boolean; due:boolean;
};
export type History = {
  id:string; revision:number; action:string; reasons:Risk[]; at:string; summary:Summary|null; assumptions:Conditions|null;
};
export type QuoteOption = { id:number; no:string; customer:string; status:string; validUntil:string; revision:number };
export type WatchOption = { id:number; no:string; customer:string; state:DecisionState; revision:number; taskId:number|null; status:string };
export type Catalog = {
  quotes:QuoteOption[]; watches:WatchOption[]; current:Entry|null; history:History[]; selected:number|null;
  tracking:boolean; more:boolean;
};
const active = (s:DecisionState) => s==="watching" || s==="attention";
const denied=()=>new AuthError("当前权限不允许执行此操作",403,"decision_forbidden");
const scope=(companyId:number,userId:number,quoteId:number) => [companyId,userId,quoteId] as const;
async function member(tx:Db,companyId:number,userId:number,lock:boolean) {
  const actor=await creditMember(tx,companyId,userId,lock);
  if(!actor||!canDecide(actor.permissions))throw denied();
  return actor;
}
async function entry(tx:Db,companyId:number,userId:number,quoteId:number,lock:boolean) {
  return tx.prepare(`SELECT w.id,w.revision,w.state,w.assumptions,w.reasons,w.activity_id AS "taskId",
    w.initial_summary AS initial,w.latest_summary AS latest,w.checked_at AS "checkedAt",w.saved_at AS "savedAt",
    COALESCE(w.next_check<=clock_timestamp(),false) AS due,
    EXISTS(SELECT 1 FROM crm_activities a WHERE a.company_id=w.company_id AND a.id=w.activity_id
      AND a.owner_user_id=w.user_id AND a.task_status='open' AND a.status='active') AS "openTask",
    EXISTS(SELECT 1 FROM crm_activities a WHERE a.company_id=w.company_id AND a.id=w.activity_id
      AND a.owner_user_id=w.user_id AND a.task_status='done') AS "doneTask"
    FROM decision_watches w WHERE w.company_id=? AND w.user_id=? AND w.quote_id=? ${lock?"FOR UPDATE OF w":""}`)
    .bind(...scope(companyId,userId,quoteId)).first<Entry>();
}
export async function decisionCatalog(db:Db,companyId:number,userId:number,targetId:number|null,q:string):Promise<Catalog> {
  return db.transaction(async tx=>{
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='15s'").run();
    const actor=await member(tx,companyId,userId,false);
    const rows=(await tx.prepare(`WITH params AS (SELECT ?::int target,?::text search)
      SELECT q.id,q.quote_number AS no,c.name AS customer,q.revision,q.status,q.valid_until::text AS "validUntil"
      FROM sales_quotations q JOIN customers c ON c.id=q.customer_id AND c.company_id=q.company_id CROSS JOIN params p
      WHERE q.company_id=? AND (q.id=p.target OR (q.status NOT IN ('converted','cancelled')
        AND strpos(lower(q.quote_number||' '||c.name),lower(p.search))>0))
      ORDER BY (q.id=p.target) DESC,(q.status='approved') DESC,q.updated_at DESC,q.id DESC LIMIT 41`)
      .bind(targetId,q,companyId).all<QuoteOption>()).results;
    if(targetId && rows[0]?.id!==targetId)throw new AuthError("当前公司找不到这张报价",404,"decision_missing");
    const selected=rows[0]?.id??null;
    const current=selected ? await entry(tx,companyId,userId,selected,false):null;
    const watches=(await tx.prepare(`SELECT w.quote_id AS id,q.quote_number AS no,c.name AS customer,
      w.state,w.revision,w.activity_id AS "taskId",q.status
      FROM decision_watches w JOIN sales_quotations q ON q.id=w.quote_id AND q.company_id=w.company_id
      JOIN customers c ON c.id=q.customer_id AND c.company_id=q.company_id
      WHERE w.company_id=? AND w.user_id=? AND strpos(lower(q.quote_number||' '||c.name||' #'||COALESCE(w.activity_id::text,'')),lower(?))>0
      ORDER BY (w.state='attention') DESC,(w.state='watching') DESC,w.saved_at DESC,w.id DESC LIMIT 41`)
      .bind(companyId,userId,q).all<WatchOption>()).results;
    const history=current?(await tx.prepare(`SELECT id::text AS id,revision,action,reasons,created_at AS at,summary,assumptions
      FROM decision_events WHERE company_id=? AND user_id=? AND watch_id=? ORDER BY decision_events.id DESC LIMIT 20`)
      .bind(companyId,userId,current.id).all<History>()).results:[];
    return {quotes:rows.slice(0,40),more:rows.length>40||watches.length>40,watches:watches.slice(0,40),
      current,history,selected,tracking:canTrack(actor.permissions)};
  });
}

export async function decisionPreview(db:Db,companyId:number,userId:number,quoteId:number,c:Conditions) {
  const {report,stamp,inputs}=await db.transaction(async tx=>{
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='15s'").run();
    await member(tx,companyId,userId,false);
    return project(tx,companyId,userId,quoteId,c);
  });
  // Never hold a SQL transaction open for a subprocess or model request.
  const engine=await verifyProjection(inputs,[report.base,report.a.cash,report.b.cash]);
  if(engine==="mismatch") throw new AuthError("两次资金核算结果不一致，已停止展示，请联系管理员。",503,"decision_mismatch");
  return {report,stamp,engine};
}
export type Preview=Awaited<ReturnType<typeof decisionPreview>>;
export async function decisionAudit(tx:Db,companyId:number,user:User,id:number,action:string,revision:number,taskId:number|null,modeLabel:string) {
  await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?,'decision_watch',?,?)`)
    .bind(companyId,user.id,user.displayName,action,String(id),safeAuditJson({revision,taskId,modeLabel})).run();
}
async function record(tx:Db,companyId:number,user:User,id:number,revision:number,taskId:number|null,action:string,
  reasons:Risk[],mode:string,summary:Summary|null,conditions?:Conditions) {
  await tx.prepare(`INSERT INTO decision_events(company_id,user_id,watch_id,revision,action,reasons,assumptions,summary)
    VALUES(?,?,?,?,?,?::jsonb,?::jsonb,?::jsonb)`)
    .bind(companyId,user.id,id,revision,action,JSON.stringify(reasons),conditions?JSON.stringify(conditions):null,
      summary?JSON.stringify(summary):null).run();
  await decisionAudit(tx,companyId,user,id,action,revision,taskId,mode);
}
async function task(tx:Db,companyId:number,actor:Actor,customerId:number,today:string) {
  // Task information is accessible to the wider team. Keep financial figures and
  // the customer's own text in the owner's authenticated review only.
  const created=await mutateCrm(tx,companyId,{id:actor.id,displayName:actor.displayName,
    canCorrect:actor.permissions.includes("records.correct")},{
    companyId,entity:"activity",action:"create",kind:"task",customerId,opportunityId:null,ownerUserId:actor.id,
    occurredDate:today,dueDate:today,requestId:"decision-"+randomUUID(),subject:"经营复核 · 接单条件",
    content:"请到销售 → 经营中心 → 接单推演，按本待办编号查看我的方案。处理前请核对来源。",
    reason:"数字员工创建本人待办",
  });
  return created.record.id;
}
function risks(baseline:Summary,now:Summary):Risk[] {
  const flags=new Set<Risk>([...now.a.flags,...now.b.flags]);
  for(const key of ["a","b"] as const) {
    const old=baseline[key],current=now[key];
    if((["profit","spent","need","gap"] as const).some(k=>current[k]!==old[k]) ||
      current.projected!==old.projected || current.first!==old.first)flags.add("drift");
  }
  return [...flags];
}

async function writing<T>(db:Db,companyId:number,fn:(tx:Db)=>Promise<T>) {
  try {
    return await db.transaction(async tx=>{
      await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").run();
      await tx.prepare("SET LOCAL statement_timeout='15s'").run();
      await tx.prepare("SELECT id FROM companies WHERE id=? FOR UPDATE").bind(companyId).run();
      return fn(tx);
    });
  } catch(e) {
    if(e && typeof e==="object" && "code" in e && ["23505","40001","40P01"].includes(String(e.code)))throw sourceConflict();
    throw e;
  }
}
export async function saveDecision(db:Db,companyId:number,userId:number,quoteId:number,c:Conditions,
  stamp:string,expected:number,watch:boolean) {
  return writing(db,companyId,async tx=>{
    const actor=await member(tx,companyId,userId,true);
    if(watch&&!canTrack(actor.permissions))throw denied();
    const existing=await entry(tx,companyId,userId,quoteId,true);
    if((existing?.revision??0)!==expected)throw sourceConflict();
    const fresh=await project(tx,companyId,userId,quoteId,c);
    if(fresh.stamp!==stamp)throw sourceConflict("报价、库存、资金或假设已有变化。请重新推演后确认。");
    const {report}=fresh;
    const latest=summaryOf(report);
    const reasons=watch?risks(latest,latest):[];
    const state:DecisionState=watch?(reasons.length?"attention":"watching"):"saved";
    let taskId=existing?.openTask?existing.taskId:null;
    if(reasons.length&&!taskId)taskId=await task(tx,companyId,actor,report.customerId,report.today);
    const revision=expected+1;
    const result=await tx.prepare(`INSERT INTO decision_watches AS w(company_id,user_id,quote_id,revision,assumptions,
      initial_summary,latest_summary,stamp,state,reasons,activity_id,next_check)
      VALUES (?,?,?,?,?::jsonb,?::jsonb,?::jsonb,?,?,?::jsonb,?,CASE WHEN ? THEN clock_timestamp()+interval '4 minutes' END)
      ON CONFLICT(company_id,user_id,quote_id) DO UPDATE SET revision=EXCLUDED.revision,assumptions=EXCLUDED.assumptions,
        initial_summary=EXCLUDED.initial_summary,latest_summary=EXCLUDED.latest_summary,stamp=EXCLUDED.stamp,state=EXCLUDED.state,
        reasons=EXCLUDED.reasons,activity_id=EXCLUDED.activity_id,checked_at=clock_timestamp(),saved_at=clock_timestamp(),
        next_check=EXCLUDED.next_check WHERE w.revision=? RETURNING id`)
      .bind(companyId,userId,quoteId,revision,JSON.stringify(report.conditions),JSON.stringify(latest),JSON.stringify(latest),
        stamp,state,JSON.stringify(reasons),taskId,watch,expected).first<{id:number}>();
    if(!result)throw sourceConflict();
    await record(tx,companyId,actor,result.id,revision,taskId,watch?"decision_watch":"decision_saved",reasons,
      watch?"员工主动委托":"仅保存方案",latest,report.conditions);
    return {state,revision,taskId,reasons};
  });
}

type ReviewMode="pause"|"recheck"|"scheduled";
async function review(tx:Db,companyId:number,userId:number,quoteId:number,mode:ReviewMode,expected?:number) {
  const auto=mode==="scheduled";
  const actor=await creditMember(tx,companyId,userId,true);
  if(!auto&&(!actor||!canDecide(actor.permissions)))throw denied();
  const old=await entry(tx,companyId,userId,quoteId,true);
  if(!old||!active(old.state)||(!auto&&expected!==old.revision)) {
    if(auto)return null;
    throw sourceConflict("跟进状态已变化，请刷新后确认。");
  }
  if(auto&&!old.due)return null;
  const user=actor??{id:userId,displayName:"原委托成员"};
  const modeLabel=auto?"按员工委托自动复核":mode==="pause"?"员工暂停":"员工手动复核";
  let state:DecisionState="paused",action="decision_pause",latest=old.latest,taskId=old.taskId;
  let reasons:Risk[]=[];
  if(mode==="pause") {
    // An existing CRM task is independent and remains visible to its assignee.
  } else if(!actor||!canTrack(actor.permissions)) {
    if(!auto)throw denied();
    reasons=["unavailable"];
  } else {
    const quote=await tx.prepare("SELECT revision,status FROM sales_quotations WHERE company_id=? AND id=? FOR SHARE")
      .bind(companyId,quoteId).first<{revision:number;status:string}>();
    if(!quote||["cancelled","converted"].includes(quote.status)){
      state="closed";reasons=["closed"];action="decision_closed";
    } else if(quote.revision!==old.initial.revision){
      reasons=["changed"];
    } else {
      const fresh=await project(tx,companyId,userId,quoteId,conditionsOf(old.assumptions)).catch(e=>{
        if(e instanceof RangeError || (e instanceof AuthError&&[404,409].includes(e.status)))return null;
        throw e;
      });
      if(fresh){
        latest=summaryOf(fresh.report);
        reasons=risks(old.initial,latest);
        // A finished CRM task acknowledges the exact previous finding. An unchanged
        // daily rerun neither reopens the alert nor creates another task. A change
        // in the result can require a new review even with the same risk labels.
        const changed=!isDeepStrictEqual({...old.latest,today:latest.today},latest)||reasons.join()!==old.reasons.join();
        const acknowledged=old.doneTask&&!changed;
        state=reasons.length&&!acknowledged?"attention":"watching";
        const transition=old.state!==state||changed;
        if(state==="attention"&&transition&&!old.openTask)taskId=await task(tx,companyId,actor,fresh.report.customerId,latest.today);
        action=state==="attention"&&transition?"decision_attention":
          acknowledged&&old.state==="attention"?"decision_noted":"decision_check";
      }else reasons=["unavailable"];
    }
  }
  const revision=old.revision+Number(!active(state));
  await tx.prepare(`UPDATE decision_watches SET state=?,revision=?,reasons=?::jsonb,latest_summary=?::jsonb,activity_id=?,
      checked_at=clock_timestamp(),next_check=CASE WHEN ? THEN clock_timestamp()+interval '4 minutes' END
      WHERE company_id=? AND user_id=? AND id=?`)
    .bind(state,revision,JSON.stringify(reasons),JSON.stringify(latest),taskId,active(state),companyId,userId,old.id).run();
  if(!auto||state!==old.state||action==="decision_attention"||reasons.join()!==old.reasons.join()||taskId!==old.taskId)
    await record(tx,companyId,user,old.id,revision,taskId,action,reasons,modeLabel,active(state)?latest:null);
  return {state,revision,taskId,reasons};
}
export function reviewDecision(db:Db,companyId:number,userId:number,quoteId:number,mode:"pause"|"recheck",expected:number) {
  return writing(db,companyId,tx=>review(tx,companyId,userId,quoteId,mode,expected));
}

export async function runDecisionTick(db:Db) {
  const due=await db.prepare(`SELECT company_id,user_id,quote_id FROM decision_watches WHERE next_check<=clock_timestamp()
    ORDER BY next_check,id LIMIT 20`).all<{company_id:number;user_id:number;quote_id:number}>();
  const stats={checked:0,failed:0};
  for(const row of due.results) {
    try {
      const result=await writing(db,row.company_id,tx=>review(tx,row.company_id,row.user_id,row.quote_id,"scheduled"));
      if(result)stats.checked++;
    } catch {
      stats.failed++;
      // Failing rows must not starve newer watches. A concurrent pause wins.
      await db.prepare(`UPDATE decision_watches SET next_check=clock_timestamp()+interval '5 minutes'
        WHERE company_id=? AND user_id=? AND quote_id=? AND next_check<=clock_timestamp()`)
        .bind(row.company_id,row.user_id,row.quote_id).run().catch(()=>undefined);
    }
  }
  return stats;
}
