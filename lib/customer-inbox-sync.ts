import {randomUUID} from "node:crypto";
import type {PostgresDatabase as Db} from "../db/postgres-compat";
import {AuthError} from "./auth";
import {encryptSecret,decryptSecret} from "./secrets";
import {readInbox} from "./inbound-imap";
import {storeIncoming} from "./customer-inbox-store";
import {summarizeIncoming} from "./ai-assistant-model";
import {optionalText} from "./enterprise-api-security";
import {validateSmtpHost} from "./email-service";

type Row = Record<string,unknown>;
const problem=(message:string,status=409):never=>{throw new AuthError(message,status,"inbox_config");};
const cfgUnavailable="无法收取新邮件。请核对 IMAP 服务地址、网络、账号和授权码。";
const stale="收件设置已更新或同步已结束，请刷新。";

async function adminActive(db:Db,companyId:number,actorId:number) {
  return !!await db.prepare("SELECT 1 FROM company_members m JOIN users u ON u.id=m.user_id JOIN companies c ON c.id=m.company_id WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND m.role IN ('owner','admin') AND u.status='active' AND c.status='active'")
    .bind(companyId,actorId).first();
}
export async function inboxConfig(db:Db,companyId:number) {
  const row=await db.prepare("SELECT host,username,enabled,summary_enabled,revision,last_sync_at,last_error,last_received,last_skipped FROM company_inbox_configs WHERE company_id=?")
    .bind(companyId).first<Row>();
  return {host:String(row?.host ?? ""),username:String(row?.username ?? ""),revision:Number(row?.revision ?? 0),
    enabled:Number(row?.enabled)===1,summaryEnabled:Number(row?.summary_enabled)===1,
    lastSyncAt:row?.last_sync_at ? String(row.last_sync_at) : null, error:String(row?.last_error ?? ""),
    received:Number(row?.last_received ?? 0),skipped:Number(row?.last_skipped ?? 0)};
}

async function audit(tx:Db,companyId:number,userId:number,action:string,summary:boolean) {
  await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) SELECT ?,id,display_name,?,'company_inbox',?,?::jsonb FROM users WHERE id=?")
    .bind(companyId,action,String(companyId),JSON.stringify({summary}),userId).run();
}

// Only an explicit connection test may enable collection. Passwords are never shared with SMTP.
export async function configureInbox(db:Db, companyId:number, userId:number, body:Row, read=readInbox) {
  if(!await adminActive(db,companyId,userId)) return problem("仅当前公司的管理员可以配置收件。",403);
  const old=await db.prepare("SELECT * FROM company_inbox_configs WHERE company_id=?").bind(companyId).first<Row>();
  const revision=Number(old?.revision ?? 0);
  if(body.revision!==revision)return problem(stale);
  if(body.action==="disable") {
    await db.transaction(async tx=>{
      const row=await tx.prepare("UPDATE company_inbox_configs SET enabled=0,summary_enabled=0,password_encrypted='',updated_by_user_id=?,sync_token='',sync_until=NULL,last_error='',revision=revision+1,updated_at=now() WHERE company_id=? AND revision=? RETURNING company_id")
        .bind(userId,companyId,revision).first();
      if(!row)return problem(stale);
      await audit(tx,companyId,userId,"inbox_disable",false);
    });
    return inboxConfig(db,companyId);
  }
  if(body.action!=="configure" || typeof body.summaryEnabled!=="boolean")return problem("请确认是否启用云端摘要。",400);
  const hostCheck=validateSmtpHost(optionalText(body.host,"收件服务器",253));
  if(!hostCheck.ok)return problem("请填写有效的 IMAP 服务器域名。",400);
  const host=hostCheck.host;
  const username=optionalText(body.username,"收件账号",254);
  if(!username || /[\r\n\0]/.test(username))return problem("请填写收件账号。",400);
  const same=old?.host===host && old?.username===username && Number(old?.enabled)===1;
  let password=typeof body.password==="string"?body.password.trim():"";
  if(!password && same)password=await decryptSecret(String(old.password_encrypted));
  if(!password || password.length>1024 || /[\r\n\0]/.test(password))return problem("启用或更换收件邮箱时请填写专用授权码。",400);
  const encrypted=await encryptSecret(password);
  const current=await read({host,username,password},null).catch(()=>problem(cfgUnavailable,400));
  const last=same && old.uid_validity===current.uidValidity ? Number(old.last_uid) : current.lastUid;
  const summary=body.summaryEnabled;
  if(!await adminActive(db,companyId,userId)) return problem("收件权限已变化。",403);
  await db.transaction(async tx=>{
    const saved=await tx.prepare("INSERT INTO company_inbox_configs(company_id,host,username,password_encrypted,enabled,summary_enabled,updated_by_user_id,uid_validity,last_uid,last_sync_at) VALUES(?,?,?,?,1,?,?,?,?,now()) ON CONFLICT(company_id) DO UPDATE SET host=excluded.host,username=excluded.username,password_encrypted=excluded.password_encrypted,enabled=1,summary_enabled=excluded.summary_enabled,updated_by_user_id=excluded.updated_by_user_id,revision=company_inbox_configs.revision+1,uid_validity=excluded.uid_validity,last_uid=excluded.last_uid,sync_token='',sync_until=NULL,last_sync_at=now(),last_error='',last_received=0,last_skipped=0,updated_at=now() WHERE company_inbox_configs.revision=? RETURNING company_id")
      .bind(companyId,host,username,encrypted,summary?1:0,userId,current.uidValidity,last,revision).first();
    if(!saved)return problem(stale);
    await audit(tx,companyId,userId,"inbox_enable",summary);
  });
  return inboxConfig(db,companyId);
}

type SummaryJob={id:number;subject:string;text:string};
async function writeSummaries(db:Db,companyId:number,revision:number,actorId:number,jobs:SummaryJob[],summarize:typeof summarizeIncoming) {
  // A bounded queue is best effort. Neither model downtime nor its output can delay archiving.
  for (const job of jobs) {
    if(!await db.prepare("SELECT 1 FROM company_inbox_configs WHERE company_id=? AND enabled=1 AND revision=? AND summary_enabled=1").bind(companyId,revision).first()
      || !await adminActive(db,companyId,actorId))return;
    const summary=await summarize(db,companyId,job.subject,job.text).catch(()=>"");
    if(summary)await db.prepare("UPDATE customer_inbox_messages SET summary=? WHERE company_id=? AND id=? AND EXISTS (SELECT 1 FROM company_inbox_configs WHERE company_id=? AND revision=? AND enabled=1 AND summary_enabled=1)")
      .bind(summary,companyId,job.id,companyId,revision).run();
  }
}
export async function syncInbox(db:Db,companyId:number, read=readInbox,summarize=summarizeIncoming) {
  const token=randomUUID();
  const cfg=await db.prepare("UPDATE company_inbox_configs SET sync_token=?,sync_until=now()+interval '3 minutes' WHERE company_id=? AND enabled=1 AND (sync_until IS NULL OR sync_until<now()) RETURNING *")
    .bind(token,companyId).first<Row>();
  if(!cfg)return problem("当前未启用收件或已有同步任务，请稍后刷新。");
  const revision=Number(cfg.revision),actorId=Number(cfg.updated_by_user_id),username=String(cfg.username);
  let issue=cfgUnavailable;
  let received=0, skipped=0, queued=0;
  try {
    if(!await adminActive(db,companyId,actorId)) {
      issue="原配置管理员已失去权限，收件已暂停，请管理员重新测试并启用。";
      return problem(issue);
    }
    const uidValidity=String(cfg.uid_validity),lastUid=Number(cfg.last_uid);
    const incoming=await read({host:String(cfg.host),username,password:await decryptSecret(String(cfg.password_encrypted))},{uidValidity,lastUid});
    const changed=incoming.uidValidity!==uidValidity;
    const jobs:SummaryJob[]=[];
    issue="来信归档中断，保留上次同步进度。请稍后重试。";
    if(!changed)for(const item of incoming.items) {
      if(item.uid<=lastUid || item.uid>incoming.lastUid)continue;
      if(!item.message){skipped++;continue;}
      const saved=await storeIncoming(db,{companyId,revision,uidValidity,username,actorId,uid:item.uid},item.message);
      if(saved.status==="stored"){
        received++;
        if(Number(cfg.summary_enabled)===1 && saved.id)jobs.push({id:saved.id,subject:item.message.subject,text:item.message.text});
      } else if(saved.status==="queued") queued++;
      else if(saved.status==="skipped") skipped++;
    }
    const warning=changed?"邮箱索引已重建，本次起只接收此后的新邮件。请在原邮箱核对期间来信。":"";
    const saved=await db.prepare("UPDATE company_inbox_configs SET last_uid=?,uid_validity=?,last_sync_at=now(),last_error=?,last_received=?,last_skipped=?,sync_token='',sync_until=NULL WHERE company_id=? AND revision=? AND sync_token=? AND enabled=1 RETURNING company_id")
      .bind(changed?incoming.lastUid:Math.max(lastUid,incoming.lastUid),incoming.uidValidity,warning,received,skipped,companyId,revision,token).first();
    if(!saved)return problem(stale);
    if(jobs.length)void writeSummaries(db,companyId,revision,actorId,jobs,summarize).catch(()=>undefined);
    return {ok:true,received,skipped,queued,warning};
  } catch {
    await db.prepare("UPDATE company_inbox_configs SET sync_token='',sync_until=NULL,last_error=?,last_sync_at=now() WHERE company_id=? AND sync_token=? AND revision=?")
      .bind(issue,companyId,token,revision).run();
    return problem(issue);
  }
}

const state=globalThis as typeof globalThis & {zhixuInboxTimer?:NodeJS.Timeout};
export function startInboxPolling() {
  if(state.zhixuInboxTimer)return;
  let busy=false;
  const tick=async()=>{
    if(busy)return;
    busy=true;
    try {
      const {ensureDatabase}=await import("../db/runtime");
      const db=await ensureDatabase();
      const companies=await db.prepare("SELECT company_id FROM company_inbox_configs WHERE enabled=1 AND (last_sync_at IS NULL OR last_sync_at<=now()-interval '55 seconds') AND (sync_until IS NULL OR sync_until<now()) ORDER BY last_sync_at NULLS FIRST,company_id LIMIT 12").all<{company_id:number}>();
      const queue=companies.results.slice();
      const worker=async()=>{for(let row=queue.shift();row;row=queue.shift())await syncInbox(db,Number(row.company_id)).catch(()=>undefined);};
      await Promise.all([worker(),worker()]);
    } finally { busy=false; }
  };
  state.zhixuInboxTimer=setInterval(()=>{void tick().catch(()=>undefined);},60_000);
  state.zhixuInboxTimer.unref();
}
