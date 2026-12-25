import type { PostgresBindValue } from "../db/postgres-compat";
import { enumValue, optionalText, positiveInteger } from "./enterprise-api-security";
import { currentActor, eligibleMembers, fail, member, rulesFor, type Actor, type Db, type Scope } from "./lead-pool-access";
import { FIRST_FOLLOW_HOURS, poolViews, type MailDetail, type PendingMail, type PoolEntry, type PoolEvent, type PoolOption, type PoolPage } from "./lead-pool-types";

export const poolFrom = `FROM crm_pool_entries p
  LEFT JOIN crm_opportunities o ON o.company_id=p.company_id AND o.id=p.opportunity_id
  LEFT JOIN customers c ON c.company_id=p.company_id AND c.id=coalesce(p.customer_id,o.customer_id)`;
export const activeEntry = `(p.retired_at IS NULL AND
  (p.opportunity_id IS NULL OR (o.status='active' AND o.closed_at IS NULL))
  AND (c.id IS NULL OR c.status<>'archived'))`;
// Only a completed, non-archived CRM activity by the current assignee extends
// the deadline. Creating a task, editing the card or receiving mail does not.
const completedFor = (column: "opportunity_id" | "customer_id") => `(
  SELECT a.completed_at FROM crm_activities a
  WHERE a.company_id=p.company_id AND a.owner_user_id=p.owner_user_id
    AND a.status='active' AND a.task_status='done' AND a.completed_at>=p.claimed_at
    AND a.${column}=p.${column}
    AND NOT EXISTS (SELECT 1 FROM customer_inbox_messages m WHERE m.company_id=a.company_id AND m.activity_id=a.id)
    AND NOT EXISTS (SELECT 1 FROM crm_inbox_pending q WHERE q.company_id=a.company_id AND q.activity_id=a.id)
    ORDER BY a.completed_at DESC LIMIT 1)`;
const completedSinceClaim = `CASE WHEN p.opportunity_id IS NULL
  THEN ${completedFor("customer_id")} ELSE ${completedFor("opportunity_id")} END`;
export const lastActivity = `greatest(p.claimed_at,${completedSinceClaim})`;
const firstFollowOverdue = `p.owner_user_id IS NOT NULL AND p.claimed_at<=now()-interval '${FIRST_FOLLOW_HOURS} hours'
  AND (${completedSinceClaim}) IS NULL`;

// Count only. The workbench must not get subjects, addresses, titles or row IDs.
async function reminders(tx: Db, companyId: number, actor: Actor | null) {
  if (!actor?.canMail && !actor?.canCorrect) return {pendingMail:0,overdueFirstFollow:0};
  const pending = actor.canMail ? `(SELECT count(*)::integer FROM crm_inbox_pending
    WHERE company_id=? AND decision='pending')` : "0";
  const overdue = actor.canCorrect ? `(SELECT count(*)::integer ${poolFrom}
    WHERE p.company_id=? AND ${activeEntry} AND ${firstFollowOverdue})` : "0";
  const counts = await tx.prepare(`SELECT ${pending} AS "pendingMail",${overdue} AS "overdueFirstFollow"`)
    .bind(...(actor.canMail ? [companyId] : []),...(actor.canCorrect ? [companyId] : []))
    .first<{pendingMail:number;overdueFirstFollow:number}>();
  return {pendingMail:counts?.pendingMail ?? 0,overdueFirstFollow:counts?.overdueFirstFollow ?? 0};
}

export async function getPoolReminders(db: Db, companyId: number, userId: number) {
  return db.transaction(async tx => reminders(tx,companyId,await member(tx,companyId,userId)));
}
const grantsToday = `FROM crm_pool_events WHERE company_id=? AND action IN ('claim','assign','rotate')
  AND created_at>=date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai'`;

export async function loadsFor(db: Db, companyId: number) {
  const usage = await db.prepare(`SELECT owner_id,sum(owned)::integer AS owned,sum(today)::integer AS today FROM (
    SELECT p.owner_user_id AS owner_id,count(*) AS owned,0 AS today ${poolFrom}
      WHERE p.company_id=? AND p.owner_user_id IS NOT NULL AND ${activeEntry} GROUP BY p.owner_user_id
    UNION ALL SELECT owner_id,0,count(*) ${grantsToday} GROUP BY owner_id
  ) totals GROUP BY owner_id`).bind(companyId, companyId).all<{owner_id:number; owned:number; today:number}>();
  return new Map(usage.results.map(l => [l.owner_id, {owned:l.owned,today:l.today}]));
}

async function lookup(db: Db, companyId: number, actor: Actor, params: URLSearchParams) {
  if (!actor.canWrite) fail("无权选择入池资料", 403);
  const kind = enumValue(params.get("lookup"), ["customer","opportunity","link"] as const, "查找类型");
  const q = optionalText(params.get("q"), "关键词", 100);
  if (kind === "link" && !actor.canMail) fail("无权核对来信", 403);
  const sql = kind === "opportunity"
    ? `SELECT o.id,o.title||' · '||coalesce(c.name,o.prospect_name)||' · #'||o.id AS label,o.revision
       FROM crm_opportunities o LEFT JOIN customers c ON o.company_id=c.company_id AND o.customer_id=c.id
       WHERE o.company_id=? AND o.status='active' AND o.closed_at IS NULL AND (c.id IS NULL OR c.status<>'archived')
         AND (?::boolean OR o.owner_user_id=?)
         AND NOT EXISTS (SELECT 1 FROM crm_pool_entries p WHERE p.company_id=o.company_id AND p.opportunity_id=o.id AND p.retired_at IS NULL)
         AND strpos(lower(concat_ws(' ',o.title,o.prospect_name,c.name,c.code,o.id)),lower(?))>0 ORDER BY o.updated_at DESC,o.id DESC LIMIT 40`
    : `SELECT c.id,c.code||' · '||c.name AS label FROM customers c
       WHERE c.company_id=? AND c.status<>'archived'
         ${kind === "customer" ? "AND NOT EXISTS (SELECT 1 FROM crm_pool_entries p WHERE p.company_id=c.company_id AND p.customer_id=c.id AND p.retired_at IS NULL)" : ""}
         AND strpos(lower(concat_ws(' ',c.name,c.code)),lower(?))>0 ORDER BY c.name,c.id LIMIT 40`;
  if (kind === "customer" && !actor.canCorrect) fail("移入已有客户需要更正权限", 403);
  return (await db.prepare(sql).bind(companyId, ...(kind === "opportunity" ? [actor.canCorrect, actor.id] : []), q).all<PoolOption>()).results;
}

async function mailDetail(db: Db, companyId: number, actor: Actor, id: number): Promise<MailDetail> {
  if (!actor.canMail) fail("无权核对来信", 403);
  const mail = await db.prepare(`SELECT coalesce(m.body_text,q.body_text) AS text,q.decision
    FROM crm_inbox_pending q LEFT JOIN customer_inbox_messages m ON m.company_id=q.company_id AND m.id=q.message_id
    WHERE q.company_id=? AND q.id=? AND q.decision<>'dismiss'`).bind(companyId,id).first<{text:string;decision:string}>();
  if (!mail) fail("来信不存在或已忽略", 404);
  const candidates = mail.decision === "pending" ? (await db.prepare(`SELECT ct.id,ct.revision,ct.customer_id AS "customerId",
    c.code||' · '||c.name||' · '||ct.name||' · #'||ct.id AS label
    FROM crm_inbox_pending q JOIN crm_contacts ct ON ct.company_id=q.company_id AND lower(btrim(ct.email))=lower(q.from_email)
    JOIN customers c ON c.id=ct.customer_id AND c.company_id=ct.company_id
    JOIN company_members cm ON cm.user_id=ct.owner_user_id AND cm.company_id=ct.company_id JOIN users u ON u.id=cm.user_id
    WHERE q.company_id=? AND q.id=? AND ct.status='active' AND c.status<>'archived' AND cm.status='active' AND u.status='active'
    ORDER BY c.name,ct.id LIMIT 100`).bind(companyId,id).all<PoolOption>()).results : [];
  return {text:mail.text, candidates};
}

async function mailList(db: Db, companyId: number, resolved: boolean, q: string, limit: number, offset: number) {
  const from = `FROM crm_inbox_pending p
    LEFT JOIN customer_inbox_messages m ON m.company_id=p.company_id AND m.id=p.message_id
    LEFT JOIN users u ON p.resolved_by=u.id WHERE p.company_id=?
    AND p.decision${resolved ? "<>" : "="}'pending'
    AND strpos(lower(concat_ws(' ',coalesce(m.from_email,p.from_email),coalesce(m.subject,p.subject))),lower(?))>0`;
  const count = await db.prepare("SELECT count(*)::integer AS n " + from).bind(companyId,q).first<{n:number}>();
  const rows = await db.prepare(`SELECT p.id,p.revision,coalesce(m.from_email,p.from_email) AS "from",
    coalesce(m.subject,p.subject) AS subject,p.received_at AS "receivedAt",p.cause,p.truncated=1 AS truncated,
    p.attachments,p.decision,coalesce(u.display_name,'') AS "resolvedBy",p.resolved_at AS "resolvedAt",
    p.entry_id AS "entryId",p.message_id AS "messageId",p.activity_id AS "activityId"
    ${from} ORDER BY ${resolved ? "p.resolved_at" : "p.received_at"} DESC,p.id DESC LIMIT ? OFFSET ?`)
    .bind(companyId,q,limit,offset).all<PendingMail>();
  return {messages:rows.results, total:count?.n ?? 0};
}

async function entries(db: Db, companyId: number, actor: Actor, view: string, q: string, pageSize: number, offset: number, target?: number) {
  const args: PostgresBindValue[] = [companyId];
  let where = "p.company_id=?";
  if (target) {
    where += " AND p.id=?";
    args.push(target);
  } else {
    where += view === "retired" ? " AND NOT " + activeEntry : " AND " + activeEntry;
    if (view === "available") where += " AND p.owner_user_id IS NULL";
    if (view === "overdue") where += " AND " + firstFollowOverdue;
    if (view === "mine") { where += " AND p.owner_user_id=?"; args.push(actor.id); }
    if (q) {
      where += " AND strpos(lower(concat_ws(' ',c.name,c.code,o.title,o.prospect_name,o.source)),lower(?))>0";
      args.push(q);
    }
  }
  const count = await db.prepare(`SELECT count(*)::integer AS n ${poolFrom} WHERE ${where}`).bind(...args).first<{n:number}>();
  const result = await db.prepare(`SELECT p.id,p.revision,coalesce(o.title,c.name) AS title,
    CASE WHEN p.opportunity_id IS NULL THEN 'customer' WHEN o.customer_id IS NULL THEN 'lead' ELSE 'opportunity' END AS kind,
    CASE WHEN p.opportunity_id IS NULL THEN c.code ELSE concat_ws(' · ',coalesce(c.name,o.prospect_name),nullif(o.source,'')) END AS subtitle,
    c.id AS "customerId",p.opportunity_id AS "opportunityId",p.owner_user_id AS "ownerId",coalesce(u.display_name,'') AS owner,
    coalesce(prev.display_name,'') AS previous,p.claimed_at AS "claimedAt",${lastActivity} AS "idleSince",p.updated_at AS "updatedAt",
    NOT ${activeEntry} AS retired
    ${poolFrom} LEFT JOIN users u ON p.owner_user_id=u.id LEFT JOIN users prev ON p.previous_owner_id=prev.id
    WHERE ${where} ORDER BY ${view==="overdue" ? "p.claimed_at,p.id" : "p.updated_at DESC,p.id DESC"} LIMIT ? OFFSET ?`)
    .bind(...args,pageSize,offset).all<PoolEntry>();
  if (result.results.length) {
    const events = await db.prepare(`SELECT e.entry_id,e.revision,e.action,coalesce(u.display_name,'') AS owner,
      coalesce(prev.display_name,'') AS previous,a.display_name AS actor,e.reason,e.activity_id AS "activityId",e.created_at AS at
      FROM unnest(?::integer[]) ids(id) CROSS JOIN LATERAL (SELECT * FROM crm_pool_events
        WHERE company_id=? AND entry_id=ids.id ORDER BY revision DESC LIMIT 50) e
      JOIN users a ON e.actor_id=a.id LEFT JOIN users u ON e.owner_id=u.id LEFT JOIN users prev ON e.previous_owner_id=prev.id
      ORDER BY e.entry_id,e.revision DESC`)
      .bind("{" + result.results.map(e => e.id).join(",") + "}",companyId).all<PoolEvent & {entry_id:number}>();
    for (const e of result.results) e.events = events.results.filter(row => row.entry_id === e.id);
  }
  return {entries:result.results, total:count?.n ?? 0};
}

export async function readPool(db: Db, scope: Scope, params: URLSearchParams) {
  return db.transaction(async tx => {
    const actor = await currentActor(tx,scope);
    const co = scope.companyId;
    if (params.has("lookup")) return lookup(tx,co,actor,params);
    if (params.has("mailId")) return mailDetail(tx,co,actor,positiveInteger(params.get("mailId"),"来信"));
    const view = enumValue(params.get("view") || "all", poolViews, "查看范围");
    const mail = view === "mail" || view === "resolved";
    if (mail && !actor.canMail) fail("仅公司所有者或管理员可以核对陌生来信", 403);
    if (view==="overdue" && !actor.canCorrect) fail("查看全公司首次跟进超时记录需要更正权限",403);
    if (view==="overdue" && params.has("id")) fail("请从首次跟进超时清单选择记录",400);
    const page = Math.min(positiveInteger(params.get("page") || 1, "页码"),1000000);
    const pageSize = 15;
    const q = optionalText(params.get("q"),"搜索词",100);
    const target = params.has("id") ? positiveInteger(params.get("id"),"线索") : undefined;
    const rules = await rulesFor(tx,co);
    const count = await tx.prepare(`SELECT count(*) FILTER (WHERE p.owner_user_id IS NULL)::integer AS available,
      count(*) FILTER (WHERE p.owner_user_id=?)::integer AS mine ${poolFrom}
      WHERE p.company_id=? AND ${activeEntry}`).bind(actor.id,co).first<{available:number;mine:number}>();
    const today = await tx.prepare(`SELECT count(*)::integer AS n ${grantsToday} AND owner_id=?`).bind(co,actor.id).first<{n:number}>();
    const {pendingMail,overdueFirstFollow} = await reminders(tx,co,actor);
    const members = actor.canCorrect ? await eligibleMembers(tx,co) : [];
    const offset = (page-1)*pageSize;
    const rows = mail ? {entries:[],...await mailList(tx,co,view === "resolved",q,pageSize,offset)}
      : {messages:[],...await entries(tx,co,actor,view,q,pageSize,offset,target)};
    return {
      ...rows, page,pageSize,canWrite:actor.canWrite,canManage:actor.canCorrect,canMail:actor.canMail,
      rules:{revision:rules.revision, dailyLimit:rules.dailyLimit, holdingLimit:rules.holdingLimit,
        recycleDays:rules.recycleDays, rotation:actor.canCorrect ? rules.rotation : []},
      members:members.map(a => ({id:a.id,label:a.displayName+" · #"+a.id})),
      counts:{available:count?.available ?? 0, mine:count?.mine ?? 0, today:today?.n ?? 0, pending:pendingMail,overdueFirstFollow},
    } satisfies PoolPage;
  });
}
