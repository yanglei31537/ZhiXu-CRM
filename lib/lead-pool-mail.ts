import { randomUUID } from "node:crypto";
import { businessToday } from "./business-date";
import { mutateCrm } from "./crm-service";
import { requiredText } from "./enterprise-api-security";
import { audit, fail, integer, type Actor, type Db } from "./lead-pool-access";
import type { PoolResult } from "./lead-pool-types";

type Lead = {id:number;revision:number};
type Body = Record<string,unknown>;

async function verifyContact(tx: Db, co: number, actor: Actor, body: Body, from: string) {
  const customerId = integer(body.customerId,"客户");
  const customer = await tx.prepare("SELECT id FROM customers WHERE company_id=? AND id=? AND status<>'archived' FOR UPDATE")
    .bind(co,customerId).first();
  if (!customer) fail("客户已变化，请重新核实");
  if (body.contactId != null) {
    if (body.contactName) fail("请明确选择现有联系人或新建联系人",400);
    const contact = await tx.prepare(`SELECT ct.id,ct.owner_user_id FROM crm_contacts ct
      JOIN company_members cm ON cm.company_id=ct.company_id AND cm.user_id=ct.owner_user_id JOIN users u ON u.id=cm.user_id
      WHERE ct.company_id=? AND ct.customer_id=? AND ct.id=? AND ct.revision=? AND ct.status='active'
        AND lower(btrim(ct.email))=lower(?) AND cm.status='active' AND u.status='active' FOR SHARE OF ct,cm,u`)
      .bind(co,customerId,integer(body.contactId,"联系人"),integer(body.contactRevision,"联系人版本"),from)
      .first<{id:number;owner_user_id:number}>();
    if (!contact) fail("联系人、邮箱或负责人已变化，请刷新后重新确认");
    return {customerId,contactId:contact.id,ownerUserId:contact.owner_user_id};
  }
  const name = requiredText(body.contactName,"已核实的联系人姓名",100);
  if (await tx.prepare(`SELECT id FROM crm_contacts WHERE company_id=? AND customer_id=? AND status='active'
    AND lower(btrim(email))=lower(?) LIMIT 1`).bind(co,customerId,from).first()) {
    fail("所选客户已有相同邮箱的联系人，请核实负责人并从匹配列表选择");
  }
  const created = await mutateCrm(tx,co,actor,{
    companyId:co,entity:"contact",action:"create",requestId:"pool-"+randomUUID(),customerId,
    name,email:from,reason:"核实来信后新建客户联系人",
  });
  return {customerId,contactId:created.record.id,ownerUserId:actor.id};
}

// The outer mutation owns the company lock, the idempotency receipt and the
// transaction. Neither sender nor message text is ever copied into pool history.
export async function resolvePendingMail(tx: Db, co: number, actor: Actor, action: "lead" | "link" | "dismiss",
  body: Body, createLead: () => Promise<Lead>, addLead: (lead: Lead) => Promise<number>): Promise<PoolResult> {
  if (!actor.canMail || !actor.canWrite) fail("无权处理陌生来信",403);
  const id = integer(body.id,"待认领来信");
  const mail = await tx.prepare(`SELECT id,received_at,from_email FROM crm_inbox_pending
    WHERE company_id=? AND id=? AND revision=? AND decision='pending' FOR UPDATE`)
    .bind(co,id,integer(body.revision,"来信版本")).first<{id:number;received_at:string;from_email:string}>();
  if (!mail) fail("来信已处理或不在当前公司，请刷新");
  if (action !== "dismiss" && body.verified !== true) fail("请先核实发件人身份和归属",400);
  const result: PoolResult = {};
  if (action !== "dismiss") {
    const lead = action === "lead" ? await createLead() : null;
    const link = action === "link" ? await verifyContact(tx,co,actor,body,mail.from_email) : {};
    const activity = await mutateCrm(tx,co,actor,{
      companyId:co,entity:"activity",action:"create",requestId:"pool-"+randomUUID(),kind:"email",
      occurredDate:businessToday(new Date(mail.received_at)),subject:"已核实来信",
      content:lead ? "已登记为线索，原文由收件管理员保管" : "已登记客户来信，原文见客户来信",
      reason:"人工核实来信归属",opportunityId:lead?.id ?? null,...link,
    });
    result.activityId = activity.record.id;
    if (lead) {
      result.id = await addLead(lead);
    } else {
      const saved = await tx.prepare(`INSERT INTO customer_inbox_messages
        (company_id,customer_id,contact_id,activity_id,mailbox_hash,uid_validity,uid,message_id_hash,
         from_email,subject,body_text,received_at,attachments,truncated)
        SELECT p.company_id,a.customer_id,a.contact_id,a.id,p.mailbox_hash,p.uid_validity,p.uid,p.message_id_hash,
          p.from_email,p.subject,p.body_text,p.received_at,p.attachments,p.truncated
        FROM crm_inbox_pending p JOIN crm_activities a ON a.company_id=p.company_id AND a.id=?
        WHERE p.company_id=? AND p.id=? RETURNING id`).bind(result.activityId,co,id).first<{id:number}>();
      if (!saved) fail("来信归档失败，请重试");
      result.messageId = saved.id;
    }
  }
  // Linked mail lives in the normal, access-controlled inbox exactly once.
  // Ignoring keeps only a deduplication tombstone, never a second body copy.
  const clear = action !== "lead";
  await tx.prepare(`UPDATE crm_inbox_pending SET decision=?,resolved_by=?,resolved_at=now(),revision=revision+1,
    message_id=?,entry_id=?,activity_id=?,from_email=CASE WHEN ? THEN '' ELSE from_email END,
    subject=CASE WHEN ? THEN '' ELSE subject END,body_text=CASE WHEN ? THEN '' ELSE body_text END
    WHERE company_id=? AND id=?`).bind(action,actor.id,result.messageId ?? null,result.id ?? null,result.activityId ?? null,clear,clear,clear,co,id).run();
  await audit(tx,co,actor,"inbox_"+action,id,{entryId:result.id,messageId:result.messageId,activityId:result.activityId});
  return result;
}
