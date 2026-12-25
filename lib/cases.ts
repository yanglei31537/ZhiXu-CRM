import { createHash } from "node:crypto";
import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError, isCompanyRole, permissionsForMembership, type CompanyPermission } from "./auth";
import { assertOnlyKeys, enumValue, optionalText, positiveInteger, requiredText } from "./enterprise-api-security";
import { settlementCreditSql, settlementPaidSql } from "./settlement-return-service";
import type { CaseDetail, CaseList, CaseMail, CaseOptions, CaseRow, ShippedLine } from "./cases-model";

type Member = { id: number; name: string; role: string; access_policy: unknown };
type Scope = { company: number; user: number; name: string; admin: boolean; rights: CompanyPermission[] };
type Stored = CaseRow & { shipment_line_id: number | null; replacement_line_id: number | null; thread_key: string | null };
type Body = Record<string, unknown>;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function missing(): never { throw new AuthError("记录不存在或不在当前可见范围内", 404, "case_not_found"); }
function denied(): never { throw new AuthError("当前账号没有处理此工单的权限", 403, "case_denied"); }
function conflict(reason: string): never { throw new AuthError(reason, 409, "case_conflict"); }
function invalid(reason: string): never { throw new AuthError(reason, 400, "invalid_case"); }
export function caseId(value: unknown, label: string) {
  if ((typeof value !== "number" && typeof value !== "string") || !/^[1-9]\d{0,9}$/.test(String(value)) || Number(value)>2147483647) invalid(label+"无效");
  return positiveInteger(value, label);
}

const memberQuery = `SELECT u.id,u.display_name AS name,cm.role,cm.access_policy
  FROM company_members cm JOIN users u ON u.id=cm.user_id JOIN companies co ON co.id=cm.company_id
  WHERE cm.company_id=? AND cm.status='active' AND u.status='active' AND co.status='active'`;
function rightsOf(member: Member) {
  return isCompanyRole(member.role) ? permissionsForMembership(member.role,member.access_policy) : [];
}
function writable(rights: CompanyPermission[]) {
  return rights.includes("crm.read") && rights.includes("customers.read") && rights.includes("customers.write");
}
async function scope(tx: Db, company: number, user: number, write = false): Promise<Scope> {
  const member = await tx.prepare(memberQuery+" AND u.id=? FOR SHARE OF cm,u,co").bind(company,user).first<Member>();
  if (!member) denied();
  const rights = rightsOf(member);
  if (!rights.includes("crm.read") || !rights.includes("customers.read") || (write && !writable(rights))) denied();
  return { company, user, rights, name: member.name, admin: ["owner","admin"].includes(member.role) };
}
function stock(s: Scope) { return s.rights.includes("orders.read") && s.rights.includes("inventory.read"); }
function canReadMail(s: Scope) { return s.rights.includes("email.read"); }

// No In-Reply-To is persisted by the inbox. A normalized subject is a candidate only.
// Different companies, mailboxes, contacts or senders never share a suggestion.
export function caseThread(mail: { customer_id:number; contact_id:number; mailbox_hash:string; from_email:string; subject:string; id:number }) {
  const subject = mail.subject.trim().replace(/^(?:(?:re|回复|答复)\s*[:：]\s*)+/iu,"")
    .replace(/\s+/gu," ").trim().toLowerCase();
  return hash([mail.customer_id,mail.contact_id,mail.mailbox_hash,mail.from_email.trim().toLowerCase(),subject,subject ? null : mail.id]);
}
async function inspectMail(tx: Db, s: Scope, id: number) {
  if (!canReadMail(s)) denied();
  const mail = await tx.prepare(`SELECT m.id,m.customer_id,m.contact_id,m.mailbox_hash,m.from_email,m.subject,
      c.name AS customer,c.code,ct.name AS contact
    FROM customer_inbox_messages m
    JOIN crm_contacts ct ON ct.id=m.contact_id AND ct.company_id=m.company_id AND ct.customer_id=m.customer_id
    JOIN customers c ON c.id=m.customer_id AND c.company_id=m.company_id
    WHERE m.company_id=? AND m.id=? AND (?::boolean OR (ct.owner_user_id=? AND ct.status='active' AND c.status<>'archived'))
    FOR SHARE OF ct,c,m`).bind(s.company,id,s.admin,s.user).first<Omit<CaseMail,"matched"> & {
      id:number; contact_id:number; mailbox_hash:string; from_email:string;
    }>();
  if (!mail) missing();
  const key = caseThread(mail);
  const hit = await tx.prepare(`SELECT k.id,k.title,k.status,k.revision,k.owner_user_id,
      EXISTS(SELECT 1 FROM service_case_events e WHERE e.company_id=k.company_id AND e.case_id=k.id AND e.message_id=?) AS linked
    FROM service_cases k WHERE k.company_id=? AND k.customer_id=? AND k.thread_key=?`)
    .bind(id,s.company,mail.customer_id,key).first<NonNullable<CaseMail["matched"]> & { owner_user_id:number }>();
  if (hit && !s.admin && hit.owner_user_id!==s.user) denied();
  const preview: CaseMail = {
    customer_id: mail.customer_id, customer: mail.customer, code: mail.code, contact: mail.contact, subject: mail.subject,
    matched: hit ? { id:hit.id, title:hit.title, status:hit.status, revision:hit.revision, linked:hit.linked } : null,
  };
  return {key,preview};
}

const caseSelect = `SELECT k.id,k.customer_id,k.title,k.revision,k.status,k.owner_user_id,k.due_at,k.escalated_at,k.answered_at,k.closed_at,
    c.name AS customer,u.display_name AS owner,(k.status IN ('open','working') AND k.due_at<=now()) AS overdue`;
const visible = `FROM service_cases k JOIN customers c ON c.id=k.customer_id AND c.company_id=k.company_id
    JOIN users u ON u.id=k.owner_user_id WHERE k.company_id=? AND (?::boolean OR k.owner_user_id=?)`;
async function getCase(tx: Db, s: Scope, id: number, lock = false) {
  const item = await tx.prepare(caseSelect+",k.shipment_line_id,k.replacement_line_id,k.thread_key "+visible+
      " AND k.id=? "+(lock?"FOR UPDATE OF k":"FOR SHARE OF k"))
    .bind(s.company,s.admin,s.user,id).first<Stored>();
  if (!item) missing();
  return item;
}

async function list(tx: Db, s: Scope, params: URLSearchParams): Promise<CaseList> {
  const q = optionalText(params.get("q"),"关键词",100);
  const page = caseId(params.get("page") || 1,"页码");
  if (page>1000000) invalid("页码过大");
  const filters = { all:"true", mine:"k.owner_user_id=?", pending:"k.status IN ('open','working')",
    overdue:"k.status IN ('open','working') AND k.due_at<=now()", answered:"k.status='answered'", closed:"k.status='closed'" };
  const filter = enumValue(params.get("filter")||"all",["all","mine","pending","overdue","answered","closed"] as const,"筛选");
  const args = [s.company,s.admin,s.user];
  const counts = await tx.prepare(`SELECT count(*)::int AS pending,count(*) FILTER (WHERE due_at<=now())::int AS late `+
    visible+" AND k.status IN ('open','working')").bind(...args).first<{ pending:number; late:number }>();
  const rows = await tx.prepare(`${caseSelect} ${visible} AND ${filters[filter]}
    AND (strpos(lower(k.title),lower(?))>0 OR strpos(lower(c.name),lower(?))>0 OR k.id::text=? OR strpos(lower(u.display_name),lower(?))>0)
    ORDER BY overdue DESC, CASE WHEN k.status IN ('open','working') THEN k.due_at END ASC NULLS LAST,
      k.updated_at DESC,k.id DESC LIMIT 21 OFFSET ?`)
    .bind(...args,...(filter==="mine"?[s.user]:[]),q,q,q.replace(/^#/,""),q,(page-1)*20).all<CaseRow>();
  return { items:rows.results.slice(0,20), more:rows.results.length>20, pending:counts?.pending??0, late:counts?.late??0 };
}

async function options(tx: Db,s: Scope,q: string): Promise<CaseOptions> {
  if (!writable(s.rights)) denied();
  const customers = await tx.prepare(`SELECT id,code,name FROM customers WHERE company_id=? AND status<>'archived'
    AND (strpos(lower(name),lower(?))>0 OR strpos(lower(code),lower(?))>0)
    ORDER BY (code=?) DESC,name,id LIMIT 40`).bind(s.company,q,q,q).all<CaseOptions["customers"][number]>();
  const owners = s.admin
    ? (await tx.prepare(memberQuery+" ORDER BY u.display_name,u.id").bind(s.company).all<Member>()).results
      .filter(member=>writable(rightsOf(member))).map(({id,name})=>({id,name}))
    : [{id:s.user,name:s.name}];
  return { customers:customers.results, owners, admin:s.admin };
}

const shipmentSelect = `SELECT l.id,o.id AS order_id,o.order_number,d.document_number,s.business_date::text,
    l.product_id,i.product_name,i.product_code,i.unit,l.quantity::text,l.batch_number
  FROM sales_shipment_lines l
  JOIN orders o ON o.id=l.order_id AND o.company_id=l.company_id
  JOIN order_items i ON i.id=l.order_item_id AND i.order_id=l.order_id AND i.company_id=l.company_id
  JOIN sales_shipments s ON s.id=l.shipment_id AND s.company_id=l.company_id AND s.order_id=l.order_id
  JOIN inventory_documents d ON d.id=l.inventory_document_id AND d.company_id=l.company_id
  WHERE l.company_id=? AND o.customer_id=? AND d.status='posted'`;
async function findLines(tx: Db,s: Scope,k: Stored,q: string) {
  if (!stock(s) || !writable(s.rights)) denied();
  const lines = await tx.prepare(shipmentSelect+`
    AND (strpos(lower(o.order_number),lower(?))>0 OR strpos(lower(d.document_number),lower(?))>0
      OR strpos(lower(i.product_name),lower(?))>0 OR strpos(lower(l.batch_number),lower(?))>0 OR l.id::text=?)
    ORDER BY s.business_date DESC,l.id DESC LIMIT 50`)
    .bind(s.company,k.customer_id,q,q,q,q,q.replace(/^#/,"")).all<ShippedLine>();
  return {lines:lines.results};
}

// A credit is for the whole return. A refund or its reversal is for the bill.
// Neither is allocated to an individual product by the settlement ledger.
async function trace(tx: Db,s: Scope,k: Stored): Promise<CaseDetail["shipping"]> {
  if (!stock(s)) return null;
  const finance = s.rights.includes("finance.read");
  const empty = {original:null,replacement:null,returns:[],bills:finance?[]:null};
  if (!k.shipment_line_id) return empty;
  const lines = (await tx.prepare(shipmentSelect+" AND l.id IN (?,?)")
    .bind(s.company,k.customer_id,k.shipment_line_id,k.replacement_line_id).all<ShippedLine>()).results;
  const original = lines.find(l=>l.id===k.shipment_line_id);
  if (!original) conflict("原发货行已失效，请检查订单和客户归属");
  const replacement = lines.find(l=>l.id===k.replacement_line_id) ?? null;
  const returns = await tx.prepare(`SELECT r.id,r.return_number,r.business_date::text,l.quantity::text
    ${finance ? `,cr.credit_number,cr.amount::text AS credit_total,
      COALESCE((SELECT sum(a.amount) FROM settlement_credit_allocations a WHERE a.company_id=cr.company_id AND a.credit_id=cr.id),0.00)::text AS credited` : ""}
    FROM inventory_return_lines l
    JOIN inventory_returns r ON r.company_id=l.company_id AND r.id=l.return_id
    ${finance ? "LEFT JOIN settlement_return_credits cr ON cr.company_id=r.company_id AND cr.return_id=r.id" : ""}
    WHERE l.company_id=? AND l.sales_shipment_line_id=? AND r.order_id=? AND r.kind='sales_return'
    ORDER BY r.business_date DESC,r.id DESC`).bind(s.company,original.id,original.order_id)
    .all<NonNullable<CaseDetail["shipping"]>["returns"][number]>();
  const bills = finance ? (await tx.prepare(`SELECT b.id,b.bill_number,
      x.allocated::text,f.refunded::text,f.reversed::text,(f.refunded-f.reversed)::text AS net_refund,
      GREATEST(${settlementPaidSql}-(b.amount-${settlementCreditSql}),0.00)::text AS due
    FROM settlement_bills b
    JOIN LATERAL (
      SELECT sum(a.amount) AS allocated FROM settlement_credit_allocations a
      JOIN settlement_return_credits cr ON cr.id=a.credit_id AND cr.company_id=a.company_id
      WHERE a.company_id=b.company_id AND a.bill_id=b.id AND cr.order_id=b.order_id
        AND EXISTS (SELECT 1 FROM inventory_return_lines l WHERE l.company_id=cr.company_id
          AND l.return_id=cr.return_id AND l.sales_shipment_line_id=?)
    ) x ON x.allocated IS NOT NULL
    JOIN LATERAL (
      SELECT COALESCE(sum(p.amount) FILTER (WHERE p.event_type='refund'),0.00) AS refunded,
        COALESCE(sum(p.amount) FILTER (WHERE p.event_type='refund_reversal'),0.00) AS reversed
      FROM settlement_payments p WHERE p.company_id=b.company_id AND p.bill_id=b.id
    ) f ON true
    WHERE b.company_id=? AND b.order_id=? AND b.status='open' ORDER BY b.id`)
    .bind(original.id,s.company,original.order_id)
    .all<NonNullable<NonNullable<CaseDetail["shipping"]>["bills"]>[number]>()).results : null;
  return {original,replacement,returns:returns.results,bills};
}

async function detail(tx: Db,s: Scope,k: Stored,before: number): Promise<CaseDetail> {
  const {shipment_line_id, replacement_line_id, thread_key, ...item} = k;
  // Prevent mail subjects from surfacing after a contact transfer or permission change.
  const mail = canReadMail(s) && !!thread_key;
  const events = await tx.prepare(`SELECT e.revision,e.action,e.note,e.created_at,e.due_at,
    COALESCE(a.display_name,'系统') AS actor,u.display_name AS owner,
    ${stock(s) && shipment_line_id ? "e.shipment_line_id,e.replacement_line_id" : "NULL AS shipment_line_id,NULL AS replacement_line_id"},
    ${mail ? "m.subject,m.activity_id" : "NULL AS subject,NULL AS activity_id"}
    FROM service_case_events e
    LEFT JOIN users a ON a.id=e.actor_user_id JOIN users u ON u.id=e.owner_user_id
    ${mail ? `LEFT JOIN customer_inbox_messages m ON m.id=e.message_id AND m.company_id=e.company_id AND m.customer_id=e.customer_id
      AND (?::boolean OR EXISTS (SELECT 1 FROM crm_contacts ct JOIN customers c ON c.id=ct.customer_id AND c.company_id=ct.company_id
        WHERE ct.id=m.contact_id AND ct.customer_id=m.customer_id AND ct.company_id=m.company_id AND ct.owner_user_id=?
          AND ct.status='active' AND c.status<>'archived'))` : ""}
    WHERE e.company_id=? AND e.case_id=? AND e.revision<? ORDER BY e.revision DESC LIMIT 31`)
    .bind(...(mail?[s.admin,s.user]:[]),s.company,k.id,before).all<CaseDetail["events"][number]>();
  const shipping = await trace(tx,s,{...item,shipment_line_id,replacement_line_id,thread_key});
  return { item,admin:s.admin,events:events.results.slice(0,30),hasOlder:events.results.length>30,shipping };
}

export async function readCases(db: Db,company: number,user: number,params: URLSearchParams) {
  return db.transaction(async tx=>{
    const s = await scope(tx,company,user);
    const q = optionalText(params.get("q"),"关键词",100);
    switch (params.get("view") || "list") {
      case "list": return list(tx,s,params);
      case "options": return options(tx,s,q);
      case "message": return (await inspectMail(tx,s,caseId(params.get("messageId"),"来信"))).preview;
      case "lines": return findLines(tx,s,await getCase(tx,s,caseId(params.get("id"),"工单")),q);
      case "detail": return detail(tx,s,await getCase(tx,s,caseId(params.get("id"),"工单")),
        caseId(params.get("before")||2147483647,"历史游标"));
      default: invalid("工单查询类型无效");
    }
  });
}


function deadline(value: unknown) {
  const str = requiredText(value,"答复期限",32);
  const ms = Date.parse(str);
  if (!Number.isFinite(ms) || new Date(ms).toISOString()!==str || ms<=Date.now()) invalid("答复期限须晚于当前时间");
  return str;
}
async function checkOwner(tx: Db,s: Scope,owner: number) {
  if (!s.admin && owner!==s.user) denied();
  const member = await tx.prepare(memberQuery+" AND u.id=? FOR SHARE OF cm,u").bind(s.company,owner).first<Member>();
  if (!member || !writable(rightsOf(member))) conflict("负责人已停用或缺少工单处理权限");
}
async function checkCustomer(tx: Db,s: Scope,customer: number) {
  const found=await tx.prepare("SELECT id FROM customers WHERE company_id=? AND id=? AND status<>'archived' FOR SHARE")
    .bind(s.company,customer).first();
  if (!found) missing();
}

async function shippingLinks(tx: Db,s: Scope,k: Stored,body: Body) {
  if (!stock(s)) denied();
  const original = body.shipmentLineId===null ? null : caseId(body.shipmentLineId,"原发货行");
  const replacement = body.replacementLineId==null ? null : caseId(body.replacementLineId,"补发行");
  if (original===k.shipment_line_id && replacement===k.replacement_line_id) conflict("发货关联没有变化");
  if (original && !await tx.prepare(shipmentSelect+" AND l.id=? FOR SHARE OF l,o,d")
    .bind(s.company,k.customer_id,original).first()) missing();
  if (replacement) {
    if (!original || original===replacement) invalid("请先选择不同的原发货行");
    const valid = await tx.prepare(shipmentSelect+` AND l.id=? AND EXISTS (
      SELECT 1 FROM sales_shipment_lines src JOIN sales_shipments sh ON sh.id=src.shipment_id AND sh.company_id=src.company_id
      WHERE src.id=? AND src.company_id=l.company_id AND src.product_id=l.product_id
        AND src.shipment_id<>l.shipment_id AND l.quantity<=src.quantity AND l.id>src.id AND sh.business_date<=s.business_date
    ) FOR SHARE OF l,o,d`).bind(s.company,k.customer_id,replacement,original).first();
    if (!valid) invalid("补发须为该客户同商品的另一笔后续发货，数量不能超过原发货行");
    if (await tx.prepare("SELECT id FROM service_cases WHERE company_id=? AND replacement_line_id=? AND id<>?")
      .bind(s.company,replacement,k.id).first()) conflict("补发行已用于其他工单");
  }
  await tx.prepare("UPDATE service_cases SET shipment_line_id=?,replacement_line_id=? WHERE company_id=? AND id=?")
    .bind(original,replacement,s.company,k.id).run();
}

export async function mutateCase(db: Db,company: number,user: number,body: Body) {
  const action = enumValue(body.action,["create","attach","follow","assign","shipping","answer","close","reopen"] as const,"工单操作");
  const extra = {
    create:["customerId","ownerId","title","dueAt","messageId"],attach:["messageId","dueAt"],
    shipping:["shipmentLineId","replacementLineId"],reopen:["dueAt"],assign:["ownerId"],follow:[],answer:[],close:[],
  };
  assertOnlyKeys(body,["companyId","requestId","action","note",...(action==="create"?[]:["id","revision"]),...extra[action]]);
  if (caseId(body.companyId,"公司")!==company) denied();
  const request = requiredText(body.requestId,"请求编号",96);
  if (!/^[A-Za-z0-9_-]{12,96}$/.test(request) || Object.values(body).some(v=>typeof v==="string"&&v.includes("\0"))) invalid("请求编号或内容无效");
  const fingerprint = hash(Object.keys(body).sort().map(key=>[key,body[key]]));
  const note = (action==="create" || action==="attach") ? optionalText(body.note,"说明",1000) : requiredText(body.note,"处理说明",1000);
  return db.transaction(async tx=>{
    // Same lock order as CRM and inbox writes. A racing retry sees the committed event.
    // Serialize company changes without blocking the scheduler's FK key-share locks.
    if (!await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR NO KEY UPDATE").bind(company).first()) denied();
    const s = await scope(tx,company,user,true);
    const previous = await tx.prepare("SELECT case_id,actor_user_id,request_hash FROM service_case_events WHERE company_id=? AND request_id=?")
      .bind(company,request).first<{case_id:number;actor_user_id:number;request_hash:string}>();
    if (previous) {
      if (previous.actor_user_id!==user || previous.request_hash!==fingerprint) conflict("请求编号已用于其他操作");
      await getCase(tx,s,previous.case_id);
      return {id:previous.case_id,replay:true};
    }
    const messageId = action==="attach" || body.messageId!=null ? caseId(body.messageId,"来信") : null;
    const mail = messageId ? await inspectMail(tx,s,messageId) : null;
    const match = mail?.preview.matched;
    let id: number;
    if (action==="create") {
      const customer = caseId(body.customerId,"客户"), owner = caseId(body.ownerId,"负责人");
      if (mail && mail.preview.customer_id!==customer) invalid("来信客户与所选客户不一致");
      if (match?.linked) return {id:match.id,replay:true};
      if (match) conflict("此对话已有候选工单，请刷新并核对后关联");
      await checkCustomer(tx,s,customer);
      await checkOwner(tx,s,owner);
      const saved=await tx.prepare(`INSERT INTO service_cases(company_id,customer_id,owner_user_id,title,due_at,thread_key)
        VALUES(?,?,?,?,?::timestamptz,?) RETURNING id`)
        .bind(company,customer,owner,requiredText(body.title,"问题标题",120),deadline(body.dueAt),mail?.key??null)
        .first<{id:number}>();
      if (!saved) throw new Error("case_insert_failed");
      id=saved.id;
    } else {
      id=caseId(body.id,"工单");
      const k=await getCase(tx,s,id,true);
      if (action==="attach") {
        if (!mail || !match || match.id!==k.id || mail.key!==k.thread_key) missing();
        if (match.linked) return {id,replay:true};
      }
      if (k.revision!==caseId(body.revision,"版本")) conflict("工单已更新，请刷新后核对");
      const finished = k.status==="closed" || k.status==="answered";
      if (k.status==="closed" && action!=="reopen" && action!=="attach") conflict("工单已结案，请先重新受理");
      if (action==="reopen" || (action==="attach" && finished)) {
        if (!finished) conflict("工单仍在处理中");
        await checkCustomer(tx,s,k.customer_id);
        await tx.prepare(`UPDATE service_cases SET status='open',due_at=?::timestamptz,
          closed_at=NULL,answered_at=NULL,escalated_at=NULL WHERE company_id=? AND id=?`)
          .bind(deadline(body.dueAt),company,id).run();
      } else if (action==="answer") {
        if (finished) conflict("已经登记答复");
        await tx.prepare("UPDATE service_cases SET status='answered',answered_at=now() WHERE company_id=? AND id=?").bind(company,id).run();
      } else if (action==="close") {
        if (k.status!=="answered") conflict("请先登记实际答复");
        await tx.prepare("UPDATE service_cases SET status='closed',closed_at=now() WHERE company_id=? AND id=?").bind(company,id).run();
      } else if (action==="assign") {
        if (!s.admin) denied();
        const owner=caseId(body.ownerId,"负责人");
        await checkOwner(tx,s,owner);
        if (owner===k.owner_user_id) conflict("负责人没有变化");
        await tx.prepare("UPDATE service_cases SET owner_user_id=? WHERE company_id=? AND id=?").bind(owner,company,id).run();
      } else if (action==="shipping") {
        await shippingLinks(tx,s,k,body);
      } else if (action==="follow" && k.status==="open") {
        await tx.prepare("UPDATE service_cases SET status='working' WHERE company_id=? AND id=?").bind(company,id).run();
      }
      await tx.prepare("UPDATE service_cases SET revision=revision+1,updated_at=now() WHERE company_id=? AND id=?").bind(company,id).run();
    }
    const event = await tx.prepare(`INSERT INTO service_case_events(company_id,customer_id,case_id,revision,actor_user_id,
      request_id,request_hash,message_id,action,note,status,owner_user_id,due_at,shipment_line_id,replacement_line_id)
      SELECT company_id,customer_id,id,revision,?,?,?,?,?,?,status,owner_user_id,due_at,shipment_line_id,replacement_line_id
      FROM service_cases WHERE company_id=? AND id=? RETURNING revision,owner_user_id`)
      .bind(user,request,fingerprint,messageId,action,note,company,id).first<{revision:number;owner_user_id:number}>();
    if (!event) throw new Error("case_event_failed");
    await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
      VALUES(?,?,?,?,'service_case',?,?)`).bind(company,user,s.name,"service_case_"+action,String(id),
        JSON.stringify({revision:event.revision,ownerUserId:event.owner_user_id})).run();
    return {id,replay:false};
  });
}

// One bounded, atomic batch per tick. Concurrent schedulers skip already-locked cases.
export async function escalateOverdueCases(db: Db,companyId?: number): Promise<number> {
  const result=await db.prepare(`WITH due AS (
      SELECT k.id FROM service_cases k JOIN companies co ON co.id=k.company_id
      WHERE co.status='active' AND k.status IN ('open','working') AND k.escalated_at IS NULL
        AND k.due_at<=now() AND (?::integer IS NULL OR k.company_id=?)
      ORDER BY k.due_at,k.id LIMIT 200 FOR UPDATE OF k SKIP LOCKED
    ), changed AS (
      UPDATE service_cases k SET escalated_at=now(),revision=k.revision+1,updated_at=now()
      FROM due WHERE k.id=due.id RETURNING k.*
    ), events AS (
      INSERT INTO service_case_events(company_id,customer_id,case_id,revision,action,status,owner_user_id,due_at,shipment_line_id,replacement_line_id)
      SELECT company_id,customer_id,id,revision,'escalate',status,owner_user_id,due_at,shipment_line_id,replacement_line_id
      FROM changed RETURNING company_id,case_id,revision,owner_user_id
    )
    INSERT INTO audit_logs(company_id,actor,action,entity_type,entity_id,detail_json)
    SELECT company_id,'系统','service_case_escalate','service_case',case_id::text,
      json_build_object('revision',revision,'ownerUserId',owner_user_id)::text FROM events`)
    .bind(companyId??null,companyId??null).run();
  return result.meta.changes;
}
