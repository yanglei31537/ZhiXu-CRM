"use client";

import {useEffect,useRef,useState,type FormEvent} from "react";
import {Inbox,RefreshCw} from "lucide-react";
import styles from "./InboxSettings.module.css";

type Config={revision:number;host:string;username:string;enabled:boolean;summaryEnabled:boolean;received:number;skipped:number;error:string;lastSyncAt:string|null};
async function request<T>(url:string,signal:AbortSignal,body?:unknown):Promise<T>{
  const response=await fetch(url,{credentials:"include",cache:"no-store",signal,...(body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{})});
  const result=await response.json();
  if(!response.ok)throw new Error(result.error||"收件操作失败");
  return result;
}
export default function InboxSettings({companyId}:{companyId:number}){
  const [config,setConfig]=useState<Config>(),[editing,edit]=useState(false),[busy,wait]=useState(false);
  const [error,fail]=useState(""),[notice,notify]=useState("");
  const running=useRef<AbortController|null>(null);
  const url="/api/customer-inbox?settings=1&companyId="+companyId;
  useEffect(()=>{
    const controller=new AbortController();running.current=controller;
    void request<Config>(url,controller.signal).then(value=>{if(!controller.signal.aborted)setConfig(value);})
      .catch(()=>{if(!controller.signal.aborted)fail("读取收件设置失败，请刷新。");})
      .finally(()=>{if(running.current===controller)running.current=null;});
    return ()=>running.current?.abort();
  },[url]);
  async function submit(action:"configure"|"sync"|"disable"|"reload",event?:FormEvent<HTMLFormElement>){
    event?.preventDefault();
    if(running.current)return;
    if(action==="disable"&&!window.confirm("停止同步并清除已保存的收件授权码？已归档的来信会保留。"))return;
    const form=event?new FormData(event.currentTarget):null;
    const controller=new AbortController();running.current=controller;
    wait(true);fail("");notify("");
    try {
      const send=action==="configure"?{companyId,action,revision:config?.revision,host:form?.get("host"),username:form?.get("username"),password:form?.get("password"),summaryEnabled:form?.has("summary")}
        :action==="disable"?{companyId,action,revision:config?.revision}:{companyId,action};
      const result=action!=="reload"?await request<{queued?:number}>(url,controller.signal,send):null;
      const next=await request<Config>(url,controller.signal);
      if(!controller.signal.aborted){
        setConfig(next);edit(false);
        notify(action==="configure"?"连接测试通过，已启用后续来信同步。":action==="disable"?"同步已停止，收件授权码已清除。":action==="sync"?
          (result?.queued?`新增 ${result.queued} 封待认领来信，请到线索池核对。`:"本轮检查已完成。"):"");
      }
    } catch(e){if(!controller.signal.aborted)fail(e instanceof Error?e.message:"收件操作失败");}
    finally{if(running.current===controller){running.current=null;if(!controller.signal.aborted)wait(false);}}
  }
  return <section className={styles.panel} aria-label="客户邮件接收">
    <div className={styles.top}><div className={styles.icon}><Inbox size={21}/></div><div><h2>客户邮件接收</h2><small>IMAP · TLS 993 · 只读收件箱</small></div>
      <span className={styles.badge} data-active={!!config?.enabled}>{!config?"正在读取":config.enabled?"已启用":"未启用"}</span>
    </div>
    {config?.enabled&&<div className={styles.stats}><strong>{config.username}</strong><span>{config.host}</span>
      <span>{config.summaryEnabled?"已开 AI 摘要":"仅在本机归档"}</span>
      <span>最近检查 {config.lastSyncAt?new Date(config.lastSyncAt).toLocaleString("zh-CN"):"尚未检查"}</span>
      <span>最近一次归档 {config.received} 封，跳过 {config.skipped} 封</span></div>}
    <p>启用后每分钟检查一次，只收新信。唯一匹配有效联系人的来信自动进入客户跟进。其他普通来信的发件地址、主题和限长纯文本保存在本机，供公司所有者或管理员到线索池认领，不生成 AI 摘要。超大邮件与附件请到原邮箱查看。</p>
    {editing && config ? <form className={styles.form} onSubmit={event=>void submit("configure",event)}>
      <label>IMAP 收件服务器<input name="host" maxLength={253} required defaultValue={config.host} autoComplete="off" placeholder="邮件服务商提供的域名"/></label>
      <label>共享邮箱账号<input name="username" maxLength={254} required defaultValue={config.username} autoComplete="off" placeholder="通常是完整邮箱地址"/></label>
      <label>收件授权码<input name="password" maxLength={1024} required={!config.enabled} type="password" autoComplete="new-password" placeholder={config.enabled?"同一账号留空可沿用":"在邮箱中启用 IMAP 后获取"}/></label>
      <label className={styles.check}><input type="checkbox" name="summary" defaultChecked={config.summaryEnabled}/>自动生成 AI 摘要（可选）</label>
      <p>打开后，已匹配来信的主题和正文前 3,000 字会发送至「系统设置 → AI 服务」中当前的公司默认服务，可能产生费用。请先确认公司允许。关闭时仍可正常收信。客户邮件不会自动触发业务操作。</p>
      <div className={styles.actions}><button type="submit" className="primary-btn" disabled={busy}>{busy?"连接测试中…":"测试并启用"}</button>
        <button type="button" className="secondary-btn" disabled={busy} onClick={()=>{edit(false);fail("");}}>取消</button></div>
    </form> : <div className={styles.actions}>
      {config&&<button type="button" disabled={busy} className="secondary-btn" onClick={()=>{edit(true);notify("");fail("");}}>{config.enabled?"编辑收件设置":"配置收件"}</button>}
      {config?.enabled&&<button type="button" disabled={busy} className="secondary-btn" onClick={()=>void submit("sync")}>立即同步</button>}
      <button type="button" disabled={busy} className="secondary-btn" onClick={()=>void submit("reload")}><RefreshCw size={14}/>刷新状态</button>
      {config?.enabled&&<button type="button" disabled={busy} className="secondary-btn" onClick={()=>void submit("disable")}>停用收件</button>}
    </div>}
    {(error||config?.error)?<div role="alert" className={styles.error}>{error||config?.error}</div>:notice&&<div role="status" className={styles.ok}>{notice}</div>}
  </section>;
}
