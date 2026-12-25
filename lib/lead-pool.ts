import { randomUUID } from "node:crypto";
import { mutateCrm, syncPoolOpportunityOwner } from "./crm-service";
import { assertOnlyKeys, enumValue, optionalText, requiredText } from "./enterprise-api-security";
import { purchaseRequestFingerprint } from "./purchasing-input";
import {
  audit, currentActor, eligibleMembers, fail, integer, lockCompany, member, rulesFor,
  type Actor, type Db, type SavedRules, type Scope,
} from "./lead-pool-access";
import { activeEntry, lastActivity, loadsFor, poolFrom } from "./lead-pool-read";
import { resolvePendingMail } from "./lead-pool-mail";
import type { PoolResult } from "./lead-pool-types";

type Body = Record<string, unknown>;
type Entry = { id: number; company_id: number; owner_user_id: number | null; customer_id: number | null;
  opportunity_id: number | null; previous_owner_id: number | null; revision: number };
type Change = "add" | "claim" | "assign" | "rotate" | "release" | "recover" | "retire" | "follow";

async function record(tx: Db, actor: Actor, row: Entry, action: Change, previous: number | null, reason: string, activityId: number | null = null) {
  await tx.prepare(`INSERT INTO crm_pool_events
    (company_id,entry_id,revision,action,actor_id,owner_id,previous_owner_id,reason,activity_id)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(row.company_id,row.id,row.revision,action,actor.id,row.owner_user_id,previous,reason,activityId).run();
  await audit(tx,row.company_id,actor,"pool_"+action,row.id, {
    revision:row.revision, previousOwnerUserId:previous, ownerUserId:row.owner_user_id,activityId,
    customerId:row.customer_id, opportunityId:row.opportunity_id,reason,
  });
}

async function enter(tx: Db, companyId: number, actor: Actor, customerId: number | null, opportunityId: number | null,
                     reason: string, revision?: number): Promise<Entry> {
  let previous = null;
  if (opportunityId) {
    const target = await tx.prepare(`SELECT o.owner_user_id,o.revision FROM crm_opportunities o
      LEFT JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      WHERE o.company_id=? AND o.id=? AND o.status='active' AND o.closed_at IS NULL
        AND (c.id IS NULL OR c.status<>'archived') FOR UPDATE OF o`)
      .bind(companyId,opportunityId).first<{owner_user_id:number;revision:number}>();
    if (!target) fail("商机已结束、已归档或不可用");
    if (!actor.canCorrect && target.owner_user_id !== actor.id) fail("只能移入自己负责的商机",403);
    if (target.revision !== revision) fail("商机已被修改，请重新选择");
    previous = target.owner_user_id;
  } else {
    if (!actor.canCorrect) fail("移入已有客户需要更正权限",403);
    if (!await tx.prepare("SELECT id FROM customers WHERE company_id=? AND id=? AND status<>'archived' FOR UPDATE")
      .bind(companyId,customerId).first()) fail("客户不存在或已归档",404);
  }
  const row = await tx.prepare(`INSERT INTO crm_pool_entries(company_id,customer_id,opportunity_id,previous_owner_id)
    VALUES (?,?,?,?) ON CONFLICT DO NOTHING RETURNING *`).bind(companyId,customerId,opportunityId,previous).first<Entry>();
  if (!row) fail("这条资料已在线索池，请刷新");
  await record(tx,actor,row,"add",previous,reason);
  return row;
}

async function createLead(tx: Db, companyId: number, actor: Actor, body: Body, mail: boolean) {
  const lead = await mutateCrm(tx,companyId,actor,{
    companyId, requestId:"pool-"+randomUUID(), entity:"opportunity", action:"create",
    title:requiredText(body.title,"线索标题",200), prospectName:requiredText(body.prospectName,"潜在客户名称",200),
    source:mail ? "来信核实" : optionalText(body.source,"来源",100) || "手动录入",
    notes:mail ? "" : optionalText(body.notes,"需求说明",2000),reason:mail ? "核实来信后建立线索" : "在线索池录入",
  });
  return lead.record;
}

async function updateEntry(tx: Db, actor: Actor, row: Entry, action: Exclude<Change,"add">, next: number | null,
                          reason: string, activityId: number | null = null) {
  const nextRow = await tx.prepare(`UPDATE crm_pool_entries SET owner_user_id=?,
    previous_owner_id=CASE WHEN owner_user_id IS DISTINCT FROM ?::integer THEN coalesce(owner_user_id,previous_owner_id) ELSE previous_owner_id END,
    claimed_at=CASE WHEN ?::integer IS NULL THEN NULL WHEN owner_user_id=? THEN claimed_at ELSE now() END,
    retired_at=CASE WHEN ?::boolean THEN now() ELSE NULL END, revision=revision+1,updated_at=now()
    WHERE company_id=? AND id=? AND revision=? AND retired_at IS NULL RETURNING *`)
    .bind(next,next,next,next,action==="retire",row.company_id,row.id,row.revision).first<Entry>();
  if (!nextRow) fail("线索已变化，请刷新再试");
  if (row.opportunity_id && next && next !== row.owner_user_id) {
    await syncPoolOpportunityOwner(tx,row.company_id,actor,row.id);
  }
  await record(tx,actor,nextRow,action,row.owner_user_id,reason,activityId);
}

function available(rules: SavedRules, load = {owned:0,today:0}) {
  return load.owned < rules.holdingLimit && load.today < rules.dailyLimit;
}

async function change(tx: Db, co: number, actor: Actor, action: "claim" | "assign" | "release" | "retire" | "follow", body: Body) {
  const id = integer(body.id,"线索");
  const row = await tx.prepare(`SELECT p.* ${poolFrom} WHERE p.company_id=? AND p.id=? AND ${activeEntry} FOR UPDATE OF p`)
    .bind(co,id).first<Entry>();
  if (!row || row.revision !== integer(body.revision,"资料版本")) fail("资料已变化或被领取，请刷新");
  if (action === "claim" || action === "assign") {
    if (action === "claim" && row.owner_user_id) fail("这条资料已有人负责");
    const target = action === "claim" ? actor : await member(tx,co,integer(body.ownerId,"负责人"));
    if (!target?.canWrite) fail("负责人须为本公司有 CRM 读写权限的在职成员");
    if (target.id === row.owner_user_id) fail("这条资料已由所选成员负责");
    const rules = await rulesFor(tx,co);
    const load = (await loadsFor(tx,co)).get(target.id);
    if (!available(rules,load)) fail("负责人已达今日领取或在手上限");
    await updateEntry(tx,actor,row,action,target.id,action === "claim" ? "主动领取" : requiredText(body.reason,"指派原因",200));
  } else if (action === "follow") {
    if (row.owner_user_id !== actor.id) fail("只能跟进自己已领取的资料",403);
    const saved = await mutateCrm(tx,co,actor,{
      companyId:co,requestId:"pool-"+randomUUID(),entity:"activity",action:"create",
      customerId:row.customer_id,opportunityId:row.opportunity_id,
      kind:enumValue(body.kind,["call","meeting","note","email"] as const,"跟进方式"),
      subject:requiredText(body.subject,"跟进主题",200),content:optionalText(body.content,"跟进内容",3000),
    });
    await updateEntry(tx,actor,row,"follow",actor.id,"已登记跟进",saved.record.id);
    return {id,activityId:saved.record.id};
  } else {
    if (action === "release" && !row.owner_user_id) fail("资料已在待领取区");
    if (!actor.canCorrect && actor.id !== row.owner_user_id) fail("只能退回自己领取的资料",403);
    await updateEntry(tx,actor,row,action,action === "retire" ? row.owner_user_id : null,requiredText(body.reason,"操作原因",200));
  }
  return {id};
}

async function saveRules(tx: Db, companyId: number, actor: Actor, body: Body) {
  const previous = await rulesFor(tx,companyId);
  if (previous.revision !== integer(body.revision,"规则版本",2147483647,0)) fail("规则已更新，请刷新");
  const holding = integer(body.holdingLimit,"在手上限",5000);
  const daily = integer(body.dailyLimit,"每日上限",5000);
  const days = integer(body.recycleDays,"回收天数",365,0);
  if (!Array.isArray(body.rotation) || body.rotation.length > 100) fail("轮转成员最多 100 人",400);
  const rotation = body.rotation.map(id => integer(id,"轮转成员"));
  const eligible = new Set((await eligibleMembers(tx,companyId)).map(a => a.id));
  if (new Set(rotation).size !== rotation.length || rotation.some(id => !eligible.has(id))) {
    fail("轮转成员重复、已停用或没有 CRM 读写权限",400);
  }
  await tx.prepare(`INSERT INTO crm_pool_rules(company_id,holding_limit,daily_limit,recycle_days,rotation,updated_by)
    VALUES (?,?,?,?,?::jsonb,?) ON CONFLICT(company_id) DO UPDATE SET
    holding_limit=excluded.holding_limit,daily_limit=excluded.daily_limit,recycle_days=excluded.recycle_days,
    cursor_index=CASE WHEN crm_pool_rules.rotation=excluded.rotation THEN crm_pool_rules.cursor_index ELSE 0 END,
    rotation=excluded.rotation,updated_by=excluded.updated_by,revision=crm_pool_rules.revision+1,updated_at=now()`)
    .bind(companyId,holding,daily,days,JSON.stringify(rotation),actor.id).run();
  await audit(tx,companyId,actor,"pool_rules",companyId,{
    revision:previous.revision+1,holdingLimit:holding,dailyLimit:daily,recycleDays:days,rotation,
  });
  return {};
}

async function maintain(tx: Db, co: number, rules: SavedRules, actor: Actor) {
  let recovered = 0, assigned = 0;
  if (rules.recycleDays) {
    const stale = await tx.prepare(`SELECT p.* ${poolFrom} WHERE p.company_id=? AND p.owner_user_id IS NOT NULL
      AND ${activeEntry} AND ${lastActivity} <= now()-(?::integer * interval '24 hours')
      ORDER BY p.claimed_at,p.id LIMIT 100 FOR UPDATE OF p`).bind(co,rules.recycleDays).all<Entry>();
    for (const row of stale.results) {
      await updateEntry(tx,actor,row,"recover",null,`连续 ${rules.recycleDays} 天未跟进`);
      recovered++;
    }
  }
  if (rules.rotation.length) {
    const allowed = new Set((await eligibleMembers(tx,co)).map(a => a.id));
    const loads = await loadsFor(tx,co);
    const eligible = rules.rotation.filter(id => allowed.has(id) && available(rules,loads.get(id)));
    if (!eligible.length) return {recovered,assigned};
    // If only the previous holder has room, move past their returned rows.
    // Otherwise a full page of ineligible rows could starve all subsequent leads.
    const onlyCandidate = eligible.length === 1 ? eligible[0] : null;
    const batch = await tx.prepare(`SELECT p.* ${poolFrom} WHERE p.company_id=? AND p.owner_user_id IS NULL AND ${activeEntry}
      AND (?::integer IS NULL OR p.revision=1 OR p.previous_owner_id IS DISTINCT FROM ?::integer)
      ORDER BY p.updated_at,p.id LIMIT 100 FOR UPDATE OF p`).bind(co,onlyCandidate,onlyCandidate).all<Entry>();
    const queue = rules.rotation;
    let cursor = rules.cursor;
    for (const row of batch.results) {
      for (let k = 0; k < queue.length; k++) {
        const index = (cursor+k) % queue.length;
        const userId = queue[index];
        const load = loads.get(userId) ?? {owned:0,today:0};
        if (!allowed.has(userId) || !available(rules,load)) continue;
        if (row.previous_owner_id === userId && row.revision > 1) continue;
        await updateEntry(tx,actor,row,"rotate",userId,"按公司规则轮转");
        loads.set(userId,{owned:load.owned+1,today:load.today+1});
        cursor = (index+1) % queue.length;
        assigned++;
        break;
      }
    }
    if (assigned) await tx.prepare("UPDATE crm_pool_rules SET cursor_index=? WHERE company_id=?").bind(cursor,co).run();
  }
  return {recovered,assigned};
}

// Each active company is isolated and serialized with normal CRM mutations.
// A revoked rule author cannot continue to act through an unattended job.
export async function runPoolMaintenance(db: Db, companyId?: number) {
  const targets = await db.prepare(`SELECT r.company_id FROM crm_pool_rules r JOIN companies c ON c.id=r.company_id
    WHERE c.status='active' AND (r.recycle_days>0 OR jsonb_array_length(r.rotation)>0)
      AND (?::integer IS NULL OR r.company_id=?) ORDER BY r.company_id`)
    .bind(companyId ?? null,companyId ?? null).all<{company_id:number}>();
  const totals = {companies:0,recovered:0,assigned:0};
  for (const {company_id:co} of targets.results) {
    const result = await db.transaction(async tx => {
      await lockCompany(tx,co);
      const rules = await rulesFor(tx,co);
      const actor = rules.updatedBy ? await member(tx,co,rules.updatedBy) : null;
      return actor?.canCorrect ? maintain(tx,co,rules,actor) : null;
    });
    if (!result) continue;
    totals.companies++;
    totals.assigned += result.assigned;
    totals.recovered += result.recovered;
  }
  return totals;
}

const fields = {
  create:["title","prospectName","source","notes"], customer:["customerId","reason"], opportunity:["opportunityId","revision","reason"],
  claim:["id","revision"], assign:["id","revision","ownerId","reason"], release:["id","revision","reason"],
  retire:["id","revision","reason"], follow:["id","revision","kind","subject","content"],
  rules:["revision","holdingLimit","dailyLimit","recycleDays","rotation"], maintain:[],
  lead:["id","revision","verified","title","prospectName"], link:["id","revision","verified","customerId","contactId","contactRevision","contactName"],
  dismiss:["id","revision"],
} as const;

export async function mutatePool(db: Db, scope: Scope, body: Body): Promise<PoolResult> {
  const action = enumValue(body.action,Object.keys(fields) as (keyof typeof fields)[],"线索操作");
  assertOnlyKeys(body,["action","companyId","requestId",...fields[action]]);
  const co = scope.companyId;
  if (integer(body.companyId,"公司") !== co) fail("当前公司已切换",403);
  const requestId = requiredText(body.requestId,"保存编号",120);
  if (!/^[\w-]{8,120}$/.test(requestId)) fail("保存编号无效",400);
  const hash = purchaseRequestFingerprint(body);
  return db.transaction(async tx => {
    await lockCompany(tx,co);
    const actor = await currentActor(tx,scope,true);
    if (["customer","assign","retire","rules","maintain"].includes(action) && !actor.canCorrect) fail("此操作需要更正权限",403);
    if (["lead","link","dismiss"].includes(action) && !actor.canMail) fail("无权处理陌生来信",403);
    const existing = await tx.prepare("SELECT request_hash,actor_id,result FROM crm_pool_requests WHERE company_id=? AND request_id=?")
      .bind(co,requestId).first<{request_hash:string;actor_id:number;result:PoolResult}>();
    if (existing) {
      if (existing.actor_id !== actor.id || existing.request_hash !== hash) fail("保存编号已用于其他操作，请核实上次结果");
      return {...existing.result,replayed:true};
    }
    let result: PoolResult;
    switch (action) {
      case "create": {
        const lead = await createLead(tx,co,actor,body,false);
        result = {id:(await enter(tx,co,actor,null,lead.id,"新线索入池",lead.revision)).id};
        break;
      }
      case "customer": case "opportunity": {
        const isCustomer = action === "customer";
        const entry = await enter(tx,co,actor,isCustomer ? integer(body.customerId,"客户") : null,
          isCustomer ? null : integer(body.opportunityId,"商机"),requiredText(body.reason,"移入原因",200),
          isCustomer ? undefined : integer(body.revision,"商机版本"));
        result = {id:entry.id};
        break;
      }
      case "rules": result = await saveRules(tx,co,actor,body); break;
      case "maintain": result = await maintain(tx,co,await rulesFor(tx,co),actor); break;
      case "lead": case "link": case "dismiss":
        result = await resolvePendingMail(tx,co,actor,action,body,
          () => createLead(tx,co,actor,body,true),
          async lead => (await enter(tx,co,actor,null,lead.id,"人工确认来信后转线索",lead.revision)).id);
        break;
      default: result = await change(tx,co,actor,action,body);
    }
    await tx.prepare(`INSERT INTO crm_pool_requests(company_id,request_id,request_hash,actor_id,result) VALUES (?,?,?,?,?::jsonb)`)
      .bind(co,requestId,hash,actor.id,JSON.stringify(result)).run();
    return {...result,replayed:false};
  });
}
