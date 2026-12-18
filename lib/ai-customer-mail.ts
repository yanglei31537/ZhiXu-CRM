import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { aiCapability } from "./ai-assistant-registry";
import type { AiScope } from "./ai-assistant-service";
import type { AiMailDraft, AiMailOptions, AiResult } from "./ai-assistant-types";
import { assertOnlyKeys, enumValue, optionalPositiveInteger, optionalText, positiveInteger } from "./enterprise-api-security";
import { decryptSecret } from "./secrets";
import { emailContentHash, emailDeliveryStatusForFailure, sendEmailWithConfig, validateEmailAddress, validateEmailHeader, validateEmailMessage, type EmailOperationResult } from "./email-service";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type MailResult = AiResult & {mail:AiMailDraft};
const fail = (message:string, status = 409):never => { throw new AuthError(message,status,"customer_email_invalid"); };

async function authorize(scope:AiScope) {
  for (const p of ["company.read" as const,...aiCapability("crm.email")!.permissions]) await scope.authorize(p);
}
async function ownedMail(db:Db, scope:AiScope, taskId:string, lock=false):Promise<MailResult> {
  const row = await db.prepare("SELECT result_json FROM ai_tasks WHERE id=? AND company_id=? AND user_id=? AND status='completed'" + (lock ? " FOR UPDATE" : ""))
    .bind(taskId,scope.companyId,scope.userId).first<{result_json:AiResult}>();
  const result = row?.result_json;
  if (result?.capability !== "crm.email" || !result.mail) return fail("邮件草稿不存在或无权查看",404);
  for(const p of result.requiredPermissions ?? []) await scope.authorize(p);
  return result as MailResult;
}
function senderView(config:Row|null|undefined):AiMailOptions["sender"] {
  const from = String(config?.from_email ?? "").trim();
  const reason = !config ? "请管理员在系统设置中配置公司发件邮箱并通过连接测试。"
    : Number(config.enabled)!==1 ? "公司发件邮箱未启用，请联系管理员。"
    : config.last_test_status!=="success" ? "公司发件邮箱尚未通过连接测试，请联系管理员。"
    : validateEmailAddress(from,"发件邮箱");
  return {ready:!reason,from,reason,revision:Number(config?.revision ?? 0)};
}

// The provider supplies no recipient addresses, customer IDs or SMTP options.
// Contact lookup and message delivery stay inside the active company.
export async function readCustomerMail(db:Db,scope:AiScope,taskId:string,search:{q?:string;customerId?:number}={}) {
  await authorize(scope);
  const {mail}=await ownedMail(db,scope,taskId);
  if(mail.status!=="draft")return {mail};
  const q=optionalText(search.q ?? mail.query,"客户搜索词",120);
  const chosen=search.customerId ?? (search.q===undefined ? mail.customerId : undefined);
  const where=chosen ? "id=?" : q ? "(strpos(lower(code),lower(?))>0 OR strpos(lower(name),lower(?))>0)" : "true";
  const [config,batch]=await Promise.all([
    db.prepare("SELECT enabled,last_test_status,from_email,revision FROM email_service_configs WHERE company_id=?")
      .bind(scope.companyId).first<Row>(),
    db.prepare("SELECT id,name,code FROM customers WHERE company_id=? AND status!='archived' AND "+where+
      " ORDER BY CASE WHEN lower(code)=lower(?) OR lower(name)=lower(?) THEN 0 ELSE 1 END,code,id LIMIT 41")
      .bind(scope.companyId,...(chosen?[chosen]:q?[q,q]:[]),q,q).all<{id:number;name:string;code:string}>(),
  ]);
  const customers=batch.results.slice(0,40).map(r=>({...r,id:Number(r.id)}));
  const exact=customers.filter(c=>c.code.toLowerCase()===q.toLowerCase() || c.name.toLowerCase()===q.toLowerCase());
  const customerId=chosen ? customers.find(c=>c.id===chosen)?.id : exact.length===1 ? exact[0].id : undefined;
  const contacts=customerId ? (await db.prepare("SELECT id,name,btrim(email) AS email FROM crm_contacts WHERE company_id=? AND customer_id=? AND status='active' AND btrim(email)<>'' ORDER BY name,id")
    .bind(scope.companyId,customerId).all<{id:number;name:string;email:string}>()).results
    .filter(r=>!validateEmailAddress(r.email)).map(r=>({id:Number(r.id),customerId,name:r.name,email:r.email})) : [];
  const preferred=mail.contactName ? contacts.filter(c=>c.name===mail.contactName) : contacts;
  const contactId=mail.contactId && customerId===mail.customerId
    ? contacts.find(c=>c.id===mail.contactId && c.email===mail.recipient)?.id
    : preferred.length===1 ? preferred[0].id : undefined;
  const options:AiMailOptions={sender:senderView(config),customers,contacts,customerId,contactId,truncated:batch.results.length>40};
  return {mail,options};
}

async function saveState(db:Db,scope:AiScope,taskId:string,result:MailResult,mail:AiMailDraft,code?:string) {
  await db.prepare("UPDATE ai_tasks SET result_json=?::jsonb,updated_at=now() WHERE id=? AND company_id=? AND user_id=?")
    .bind(JSON.stringify({...result,mail,text:mail.receipt || "邮件草稿已保留，尚未发送。"}),taskId,scope.companyId,scope.userId).run();
  await db.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) SELECT ?,u.id,u.display_name,?,'ai_task',?,?::jsonb FROM users u WHERE u.id=?")
    .bind(scope.companyId,"ai_customer_email_"+mail.status,taskId,
      JSON.stringify({revision:mail.revision,customerId:mail.customerId,contactId:mail.contactId,status:mail.status,code}),scope.userId).run();
}

export async function mutateCustomerMail(db:Db,scope:AiScope,taskId:string,body:Row,send=sendEmailWithConfig) {
  await authorize(scope);
  assertOnlyKeys(body,["companyId","taskId","action","revision","customerId","contactId","subject","content","query","recipient","senderRevision"]);
  if(body.companyId!==scope.companyId || body.taskId!==taskId) return fail("请求与当前邮件不一致",400);
  const action=enumValue(body.action,["save","send"] as const,"邮件操作");
  const revision=positiveInteger(body.revision,"草稿版本");
  const customerId=optionalPositiveInteger(body.customerId,"客户") ?? undefined;
  const contactId=optionalPositiveInteger(body.contactId,"联系人") ?? undefined;
  const subject=optionalText(body.subject,"主题",200), content=optionalText(body.content,"正文",4000);
  const query=optionalText(body.query,"客户",120), recipient=optionalText(body.recipient,"收件地址",254);
  if ([query,content,recipient,subject].some(v=>v.includes("\0")) || (subject && validateEmailHeader(subject,"邮件主题",200))) return fail("请核对主题和正文，不要在主题中换行",400);
  const message={recipient,subject,text:content};
  const hash=emailContentHash(message);
  if (action==="send") {
    if (!customerId || !contactId) return fail("请先从客户档案中选择联系人",400);
    const issue=validateEmailMessage(message);
    if(issue)return fail(issue,400);
  }

  // Commit the claim before SMTP. A lost reply or a stopped process must never
  // trigger automatic redelivery. Concurrent confirmations share one receipt.
  const claim=await db.transaction(async tx=>{
    const result=await ownedMail(tx,scope,taskId,true);
    const old=result.mail;
    if(old.status!=="draft") {
      if(action!=="send" || old.fingerprint!==hash || old.contactId!==contactId || old.customerId!==customerId)
        return fail("这份邮件已经处理，请刷新后查看原回执。");
      return {mail:old,replayed:true};
    }
    if(old.revision!==revision)return fail("草稿已被修改，请刷新并重新核对。");
    if (contactId && !customerId) return fail("联系人与客户不一致",400);
    if(customerId) {
      const customer=await tx.prepare("SELECT id FROM customers WHERE company_id=? AND id=? AND status!='archived' FOR SHARE")
        .bind(scope.companyId,customerId).first();
      if(!customer)return fail("客户已变更或归档，请重新选择。");
    }
    if(contactId && customerId) {
      const contact=await tx.prepare("SELECT id,btrim(email) AS email FROM crm_contacts WHERE company_id=? AND customer_id=? AND id=? AND status='active' FOR SHARE")
        .bind(scope.companyId,customerId,contactId).first<{email:string}>();
      if(!contact || contact.email!==recipient || validateEmailAddress(recipient))return fail("收件人或地址已变化，请刷新后重新核对。");
    }
    const draft:AiMailDraft={status:"draft",revision:revision+1,query,subject,content,customerId,contactId,
      ...(contactId ? {recipient} : {contactName:old.contactName})};
    if(action==="save") {
      await saveState(tx,scope,taskId,result,draft);
      return {mail:draft,replayed:false};
    }
    const config=await tx.prepare("SELECT * FROM email_service_configs WHERE company_id=? FOR SHARE").bind(scope.companyId).first<Row>();
    const sender=senderView(config);
    if(!config || !sender.ready)return fail(sender.reason);
    if(sender.revision!==body.senderRevision)return fail("发件配置已变化，请刷新核对发件邮箱。");
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").bind("customer-mail:"+scope.companyId+":"+hash).run();
    const duplicate=await tx.prepare("SELECT id FROM ai_tasks WHERE company_id=? AND updated_at>now()-interval '10 minutes' AND result_json->'mail'->>'fingerprint'=? AND result_json->'mail'->>'status' IN ('sending','sent','unknown') LIMIT 1")
      .bind(scope.companyId,hash).first();
    if(duplicate)return fail("近期已有相同邮件发往该地址，请先核实发件记录，避免重复发送。");
    const mail:AiMailDraft={...draft,status:"sending",fingerprint:hash,receipt:"已提交发送。若长时间未更新，请核对共享邮箱发件记录，勿重复发送。"};
    await saveState(tx,scope,taskId,result,mail);
    return {mail,config,replayed:false};
  });
  if(!claim.config)return {mail:claim.mail,replayed:claim.replayed};
  let outcome:EmailOperationResult;
  let handedOff=false;
  try {
    const password=claim.config.auth_mode==="password" ? await decryptSecret(String(claim.config.password_encrypted ?? "")) : "";
    await authorize(scope);
    handedOff=true;
    outcome=await send(claim.config,password,message);
  } catch {
    outcome={ok:false,messageId:"",errorCode:handedOff ? "smtp_failed" : "not_authorized",errorMessageSafe:""};
  }
  const status=outcome.ok ? "sent" : emailDeliveryStatusForFailure(outcome.errorCode);
  const receipt=status==="sent" ? "公司邮件服务器已接受，实际到达请以收件方为准。"
    : status==="unknown" ? "无法确认邮件是否发出。请核对共享邮箱发件记录，系统不会自动重发。"
    : "邮件未发出。请核对收件人、发送权限和公司邮箱配置。";
  const final=await db.transaction(async tx=>{
    const current=await ownedMail(tx,scope,taskId,true);
    if(current.mail.status!=="sending" || current.mail.fingerprint!==hash) return fail("发送状态已变化，请刷新确认。");
    const mail:AiMailDraft={...current.mail,revision:current.mail.revision+1,status,receipt};
    await saveState(tx,scope,taskId,current,mail,outcome.ok?undefined:outcome.errorCode);
    return mail;
  });
  await authorize(scope);
  return {mail:final,replayed:false};
}
