import {randomUUID,createHash} from "node:crypto";
import type {PostgresDatabase} from "../db/postgres-compat";
import {AuthError} from "./auth";
import type {AiResult} from "./ai-assistant-types";
import {validateEmailAddress} from "./email-service";

// Build a blank reply locally. No message text, address, or subject enters AI instructions.
export async function startInboxReply(db:PostgresDatabase,scope:{companyId:number;userId:number;admin:boolean},id:number) {
  const {companyId,userId,admin}=scope;
  return db.transaction(async tx=>{
    const message=await tx.prepare(`SELECT m.subject,m.from_email,m.customer_id,m.contact_id,c.code,ct.email,ct.name
      FROM customer_inbox_messages m JOIN customers c ON c.id=m.customer_id AND c.company_id=m.company_id
      JOIN crm_contacts ct ON ct.id=m.contact_id AND ct.customer_id=c.id AND ct.company_id=c.company_id
      JOIN company_members cm ON cm.company_id=m.company_id AND cm.user_id=? AND cm.status='active'
      WHERE m.company_id=? AND m.id=? AND c.status!='archived' AND ct.status='active'
      AND ${admin?"cm.role IN ('owner','admin')":"ct.owner_user_id=cm.user_id"} FOR SHARE`)
      .bind(userId,companyId,id).first<{subject:string;from_email:string;email:string;name:string;customer_id:number;contact_id:number;code:string}>();
    if(!message)throw new AuthError("来信不可访问或联系人已归档。",404,"inbox_access");
    const recipient=message.email.trim();
    if(validateEmailAddress(recipient) || recipient.toLowerCase()!==message.from_email.trim().toLowerCase())throw new AuthError("档案中的邮箱已经变更，请先核对联系人。",409,"contact_changed");
    const subject=Array.from(message.subject).map(c=>c.charCodeAt(0)<32?" ":c).join("").trim().replace(/^(re|回复)[：:]\s*/i,"");
    const conversationId=randomUUID(),taskId=randomUUID(),input="回复客户来信";
    const result:AiResult={status:"completed",mode:"direct",capability:"crm.email",requiredPermissions:["email.read"],
      text:"请核对来信人和当前档案中的收件地址，写好回复后确认发送。原信不会自动转发。",
      mail:{status:"draft",revision:1,query:message.code,customerId:Number(message.customer_id),contactId:Number(message.contact_id),
        contactName:message.name,recipient,subject:("Re: "+(subject||"来信")).slice(0,200),content:""}};
    await tx.prepare("INSERT INTO ai_conversations(id,company_id,user_id,title) VALUES (?,?,?,?)")
      .bind(conversationId,companyId,userId,input).run();
    await tx.prepare("INSERT INTO ai_tasks(id,conversation_id,company_id,user_id,request_id,fingerprint,input,module,status,result_json,lease_until) VALUES (?,?,?,?,?,?,?,'crm','completed',?::jsonb,now())")
      .bind(taskId,conversationId,companyId,userId,randomUUID(),createHash("sha256").update(taskId).digest("hex"),input,JSON.stringify(result)).run();
    return {conversationId};
  });
}
