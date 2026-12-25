"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, ChevronLeft, ChevronRight, Inbox, Plus, RefreshCw, Search, Settings2, X } from "lucide-react";
import type { GrowthProps } from "../../lib/growth-types";
import { FIRST_FOLLOW_HOURS, type MailDetail, type PendingMail, type PoolEntry, type PoolOption, type PoolPage, type PoolResult, type PoolView } from "../../lib/lead-pool-types";
import s from "./LeadPoolPanel.module.css";

type Save = (action: string, fields: object) => void;
type Mode = "create" | "customer" | "opportunity" | "rules";
type Filter = { view: PoolView; page: number; q: string; id?: number };
const eventNames: Record<string,string> = {add:"入池",claim:"领取",assign:"指派",rotate:"轮转",release:"退回",recover:"回收",retire:"移出",follow:"跟进"};
const views: Record<PoolView,string> = {all:"全部在池",available:"待领取",mine:"我负责的",overdue:"首次跟进超时",retired:"已移出或结束",mail:"待认领来信",resolved:"已处理来信"};
const time = new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const stamp = (value: string | null) => value ? time.format(new Date(value)) : "—";
const formValues = (e: FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  return Object.fromEntries(new FormData(e.currentTarget).entries()) as Record<string,string>;
};
async function request<T>(url: string, signal: AbortSignal, body?: object): Promise<T> {
  const response = await fetch(url,{credentials:"include",cache:"no-store",signal,
    ...(body ? {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)} : {})});
  if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "操作失败，请刷新重试");
  return result;
}

function useRemote<T>(url: string): {data?:T;error?:string} {
  const [state,setState] = useState<{url:string;data?:T;error?:string}>();
  useEffect(() => {
    const controller = new AbortController();
    request<T>(url,controller.signal).then(data => {
      if (!controller.signal.aborted) setState({url,data});
    }).catch(err => {
      if (!controller.signal.aborted) setState({url,error:err.message || "暂时无法读取，请重试"});
    });
    return () => controller.abort();
  },[url]);
  return state?.url === url ? state : {};
}

function Picker({url,kind}:{url:string;kind:"link" | "customer" | "opportunity"}) {
  const [query,setQuery] = useState("");
  const {data,error} = useRemote<PoolOption[]>(url+"&lookup="+kind+"&q="+encodeURIComponent(query));
  const title = kind === "opportunity" ? "商机" : "客户";
  return <>
    <label>查找{title}<input placeholder="名称或编号" value={query} maxLength={100} onChange={e=>setQuery(e.target.value)} /></label>
    <label>选择{title}<select required name="target" key={query} defaultValue="">
      <option value="">{!data ? "正在查询…" : data.length ? "请选择" : "未找到可选资料"}</option>
      {data?.map(m=><option value={m.id+"-"+(m.revision ?? "")} key={m.id}>{m.label}</option>)}
    </select></label>
    {error && <span role="alert" className={s.error}>{error}</span>}
  </>;
}

function LeadFields() {
  return <>
    <label>线索标题<input required name="title" maxLength={200} placeholder="例如 采购咨询" /></label>
    <label>潜在客户名称<input required name="prospectName" maxLength={200} placeholder="无需先建客户档案" /></label>
  </>;
}

function RuleEditor({page,save}:{page:PoolPage;save:Save}) {
  const r = page.rules;
  const [rotation,setRotation] = useState(r.rotation);
  function submit(e:FormEvent<HTMLFormElement>) {
    const values = formValues(e);
    save("rules",{revision:r.revision,holdingLimit:Number(values.holdingLimit),dailyLimit:Number(values.dailyLimit),recycleDays:Number(values.recycleDays),rotation});
  }
  return <form className={s.stack} onSubmit={submit}>
    <div className={s.fields}>
      <label>每人在手上限<input type="number" required name="holdingLimit" min={1} max={5000} defaultValue={r.holdingLimit}/></label>
      <label>每天领取上限<input type="number" required name="dailyLimit" min={1} max={5000} defaultValue={r.dailyLimit}/></label>
      <label>未跟进回收天数<input type="number" required name="recycleDays" min={0} max={365} defaultValue={r.recycleDays}/></label>
    </div>
    <small>回收天数填 0 可关闭。领取、指派和轮转都计入上限，每天北京时间零点重算。完成跟进才会延长保留期。</small>
    <div className={s.row}><strong>轮转顺序</strong>
      {rotation.map((id,i)=><button type="button" key={id} onClick={()=>setRotation(rotation.filter(v=>v!==id))} title="移除此成员">
        {i+1}. {page.members.find(m=>m.id===id)?.label || "已失效 #"+id}<X size={14}/>
      </button>)}
      <select aria-label="添加轮转成员" value="" onChange={e=>{ if (e.target.value) setRotation([...rotation,Number(e.target.value)]); }}>
        <option value="">添加成员</option>
        {page.members.filter(m=>!rotation.includes(m.id)).map(m=><option key={m.id} value={m.id}>{m.label}</option>)}
      </select>
    </div>
    <small>留空只手动领取。轮转按上方顺序分配，跳过已满额、停用或刚退回该资料的成员。立即执行只使用已保存的规则。</small>
    <div className={s.row}>
      <button className={s.primary}>保存规则</button>
      <button type="button" onClick={()=>save("maintain",{})}>立即执行已保存规则</button>
    </div>
  </form>;
}

function Editor({mode,page,url,save,close}:{mode:Mode;page:PoolPage;url:string;save:Save;close:()=>void}) {
  function submit(e: FormEvent<HTMLFormElement>) {
    const v = formValues(e);
    if (mode==="create") return save("create",v);
    const [target,revision] = v.target.split("-").map(Number);
    if (mode==="opportunity") save(mode,{opportunityId:target,revision,reason:v.reason});
    else save(mode,{customerId:target,reason:v.reason});
  }
  return <section className={s.editor}>
    <div className={s.between}><b>{{create:"录入新线索",customer:"客户移入公海",opportunity:"移入已有商机",rules:"公司分配规则"}[mode]}</b>
      <button type="button" onClick={close} aria-label="关闭编辑"><X size={16}/></button>
    </div>
    {mode==="rules" ? <RuleEditor page={page} save={save}/> : <form className={s.stack} onSubmit={submit}>
      <div className={s.fields}>
        {mode==="create" ? <><LeadFields/><label>来源<input name="source" maxLength={100} placeholder="例如 展会"/></label></> :
          <><Picker url={url} kind={mode}/><label>移入原因<input required name="reason" maxLength={200}/></label></>}
      </div>
      {mode==="create" ? <label>需求说明<textarea name="notes" maxLength={2000} rows={2}/></label> :
        <small>{mode==="customer" ? "只分配该客户的跟进责任。联系人、历史邮件和其他商机仍归原负责人。" : "移入后需重新领取才可推进。已结束或已入池的商机不会重复出现。"}</small>}
      <div><button className={s.primary}>{mode==="create" ? "新建并放入线索池" : "确认移入"}</button></div>
    </form>}
  </section>;
}

type Shared = Pick<GrowthProps,"currentUserId"|"onOpen"|"onTool"> & {page:PoolPage;save:Save};
function EntryDetail({item,page,currentUserId,save,onOpen}:Shared & {item:PoolEntry}) {
  const [action,setAction] = useState<"assign"|"follow"|"retire"|"release"|null>(null);
  const mine = currentUserId===item.ownerId;
  const key = {id:item.id,revision:item.revision};
  const names = {assign:"指派",release:"退回公海",retire:"移出公海",follow:"登记跟进"};
  function submit(e:FormEvent<HTMLFormElement>) {
    const v = formValues(e);
    if (!action) return;
    save(action,{...key,...v,...(action==="assign"?{ownerId:Number(v.ownerId)}:{})});
  }
  return <div className={s.detail}>
    <div className={s.row}>
      {onOpen && item.customerId && <button type="button" onClick={()=>onOpen("customer",item.customerId!)}>客户档案<ArrowUpRight size={14}/></button>}
      {onOpen && item.opportunityId && <button type="button" onClick={()=>onOpen("opportunity",item.opportunityId!)}>商机详情<ArrowUpRight size={14}/></button>}
      {!item.retired && page.canWrite && <>
        {!item.ownerId && <button type="button" className={s.primary} onClick={()=>save("claim",key)}>领取</button>}
        {(["follow","assign","release","retire"] as const).filter(a =>
          a==="follow" ? mine : a==="release" ? item.ownerId && (mine || page.canManage) : page.canManage
        ).map(a=><button type="button" key={a} aria-pressed={action===a} onClick={()=>setAction(action===a?null:a)}>{names[a]}</button>)}
      </>}
    </div>
    {action && <form key={action} className={s.stack} onSubmit={submit}>
      {action==="follow" ? <>
        <div className={s.fields}>
          <label>跟进方式<select name="kind" defaultValue="call"><option value="call">电话</option><option value="meeting">拜访</option><option value="email">邮件记录</option><option value="note">备注</option></select></label>
          <label>主题<input name="subject" required maxLength={200}/></label>
        </div>
        <label>跟进内容<textarea name="content" rows={2} maxLength={3000}/></label>
      </> : <div className={s.fields}>
        {action==="assign" && <label>交给<select required name="ownerId" defaultValue="">
          <option value="">请选择负责人</option>{page.members.filter(m=>m.id!==item.ownerId).map(m=><option key={m.id} value={m.id}>{m.label}</option>)}
        </select></label>}
        <label>{names[action]}原因<input name="reason" required maxLength={200}/></label>
      </div>}
      {action==="retire" && <small>将停止领取和回收，原客户或商机及历史均会保留。</small>}
      <div><button className={s.primary}>确认{names[action]}</button></div>
    </form>}
    <b>流转记录</b>
    {item.events.map(e=><div className={s.event} key={e.revision}>
      <small>{stamp(e.at)}</small><span>{e.actor} · {eventNames[e.action]}{e.previous && e.previous!==e.owner ? " · "+e.previous+" → "+(e.owner || "公海") : e.owner ? " · "+e.owner : ""}</span>
      {onOpen && e.activityId ? <button type="button" onClick={()=>onOpen("activity",e.activityId!)}>查看跟进</button> : <small>{e.reason}</small>}
    </div>)}
    {item.events.length===50 && <small>显示最近 50 次流转。</small>}
  </div>;
}

function MailReview({url,item,save,onTool,onOpen,openEntry}:Shared & {url:string;item:PendingMail;openEntry:(id:number)=>void}) {
  const {data,error} = useRemote<MailDetail>(url+"&mailId="+item.id);
  const [mode,choose] = useState<"lead"|"link"|"new"|"dismiss"|null>(null);
  if (error) return <div role="alert" className={s.error}>{error}</div>;
  if (!data) return <small>正在读取来信…</small>;
  const matches = data.candidates;
  function submit(e:FormEvent<HTMLFormElement>) {
    const v = formValues(e);
    const key = {id:item.id,revision:item.revision};
    if (mode==="dismiss") return save("dismiss",key);
    const verified = v.verified==="on";
    if (mode==="lead") return save("lead",{...key,title:v.title,prospectName:v.prospectName,verified});
    if (mode==="new") return save("link",{...key,verified,customerId:Number(v.target.split("-")[0]),contactName:v.contactName});
    const contact = matches.find(m=>m.id===Number(v.contactId));
    if (contact) save("link",{...key,verified,customerId:contact.customerId,contactId:contact.id,contactRevision:contact.revision});
  }
  const labels = {lead:"转为线索",link:"关联已有联系人",new:"在客户下新建联系人",dismiss:"忽略来信"};
  return <div className={s.detail}>
    <small>发件人 {item.from} · {stamp(item.receivedAt)} · 附件 {item.attachments} 个{item.truncated?" · 内容截断，完整原文请到原邮箱核对":""}</small>
    <pre>{data.text}</pre>
    {item.decision==="pending" ? <>
      <small>请通过可信渠道核对身份和客户归属。原文不会复制到线索或跟进记录。</small>
      <div className={s.row}>
        {(["lead","link","new","dismiss"] as const).filter(a=>a!=="link" || matches.length).map(a=>
          <button type="button" aria-pressed={mode===a} key={a} onClick={()=>choose(mode===a?null:a)}>{labels[a]}</button>)}
      </div>
      {mode && <form key={mode} onSubmit={submit} className={s.stack}>
        <div className={s.fields}>
          {mode==="lead" && <LeadFields/>}
          {mode==="new" && <><Picker url={url} kind="link"/><label>联系人姓名<input name="contactName" maxLength={100} required/></label></>}
          {mode==="link" && <label>核实后的客户和联系人<select name="contactId" required defaultValue="">
            <option value="">请选择</option>{matches.map(m=><option value={m.id} key={m.id}>{m.label}</option>)}
          </select></label>}
        </div>
        {mode==="new" && <small>会创建由你负责的客户联系人，使用本封发件地址。以后该地址唯一匹配时将自动归档。</small>}
        {mode==="dismiss" ? <small>忽略会清除本机暂存的主题、发件地址和正文，仅保留处理及去重记录。原邮箱不受影响。</small> :
          <label className={s.check}><input type="checkbox" required name="verified"/>我已核实发件人身份和归属{mode==="lead"?"，已确认线索字段可对公司 CRM 成员展示":"，确认原文可进入客户来信"}</label>}
        <div><button className={s.primary}>确认{labels[mode]}</button></div>
      </form>}
    </> : <div className={s.row}>
      {item.entryId && <button type="button" onClick={()=>openEntry(item.entryId!)}>查看线索</button>}
      {item.activityId && onOpen && <button type="button" onClick={()=>onOpen("activity",item.activityId!)}>查看跟进</button>}
      {item.messageId && onTool && <button type="button" onClick={()=>onTool("cases",-item.messageId!)}>转售后工单</button>}
    </div>}
  </div>;
}

function Workspace({companyId,currentUserId,targetId,onChanged,onOpen,onTool}:GrowthProps) {
  const initialId = targetId && targetId>0 ? targetId : undefined;
  const [filter,setFilter] = useState<Filter>({view:targetId===-1 ? "mail" : targetId===-2 ? "overdue" : "all",page:1,q:"",id:initialId});
  const [version,reload] = useState(0);
  const [expanded,expand] = useState(initialId);
  const [mode,edit] = useState<Mode|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,fail] = useState("");
  const [notice,tell] = useState("");
  const pending = useRef<AbortController|null>(null);
  const receipt = useRef<{payload:string;requestId:string}|null>(null);
  const url = "/api/growth/pool?companyId="+companyId;
  const params = new URLSearchParams({view:filter.view,page:String(filter.page),q:filter.q,refresh:String(version)});
  if (filter.id) params.set("id",String(filter.id));
  const {data:page,error:readError} = useRemote<PoolPage>(url+"&"+params);
  useEffect(()=>()=>pending.current?.abort(),[]);
  const mail = filter.view==="mail" || filter.view==="resolved";
  function show(view:PoolView, page=1, q="", id?:number) {
    setFilter({view,page,q,id});
    edit(null); expand(id); fail(""); tell("");
  }
  async function save(action:string,fields:object) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const payload = JSON.stringify({action,...fields});
    if (receipt.current?.payload !== payload) receipt.current = {
      payload,requestId:crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"),
    };
    setBusy(true); fail(""); tell("");
    try {
      const result = await request<PoolResult>(url,controller.signal,{companyId,action,requestId:receipt.current.requestId,...fields});
      if (controller.signal.aborted) return;
      receipt.current = null;
      if (action==="lead" || action==="link" || action==="dismiss") show("resolved",1,"");
      else if (result.id) show(action==="retire" ? "retired" : "all",1,"");
      else show("all");
      expand(action==="lead" || action==="link" ? expanded : result.id);
      reload(n=>n+1);
      tell(action==="maintain" ? `已回收 ${result.recovered} 条，轮转分配 ${result.assigned} 条。` :
        result.replayed ? "本次操作已保存，无需重复提交。" : "已保存");
      if (onChanged) void Promise.resolve().then(onChanged).catch(()=>undefined);
    } catch (err) {
      if (!controller.signal.aborted) fail(err instanceof Error ? err.message : "操作未完成，请重试");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      pending.current = null;
    }
  }
  const shared = {currentUserId,save,onOpen,onTool};
  const refresh = () => {reload(n=>n+1);fail("");tell("");edit(null);};
  if (readError) return <div className={s.board}><div role="alert" className={s.error}>{readError}</div>
    <div className={s.row}><button type="button" onClick={refresh}>重试</button><button type="button" onClick={()=>show("all")}>返回线索池</button></div></div>;
  if (!page) return <div className={s.board} role="status">正在加载线索…</div>;
  const pages = Math.max(Math.ceil(page.total/page.pageSize),1);
  const modes: Mode[] = page.canManage ? ["create","opportunity","customer","rules"] : ["create","opportunity"];
  const captions = {create:"新建线索",opportunity:"移入商机",customer:"移入客户",rules:"分配规则"};
  return <fieldset className={s.board} disabled={busy} aria-busy={busy}>
    <div className={s.between}>
      <div className={s.row}><strong>待领取 {page.counts.available}</strong>
        {page.canWrite && <><span>我负责 {page.counts.mine} / {page.rules.holdingLimit}</span>
          <span>今日领取 {page.counts.today} / {page.rules.dailyLimit}</span></>}
        <small>{page.rules.recycleDays ? `未跟进 ${page.rules.recycleDays} 天回收` : "未启用超时回收"}</small>
      </div>
      <div className={s.row}>
        {page.canWrite && modes.map(key=><button type="button" key={key} aria-pressed={mode===key} className={key==="create"?s.primary:""}
          onClick={()=>{edit(key===mode?null:key);expand(undefined);fail("");tell("");}}>
          {key==="create"?<Plus size={15}/>:key==="rules"?<Settings2 size={15}/>:null}{captions[key]}</button>)}
        <button type="button" aria-label="刷新线索池" onClick={refresh}><RefreshCw size={15}/></button>
      </div>
    </div>
    {mode && <Editor key={mode} page={page} mode={mode} save={save} url={url} close={()=>edit(null)}/>}
    <div className={s.between}>
      <div className={s.row}>{(Object.keys(views) as PoolView[]).filter(v=>
        v==="overdue" ? page.canManage : (v==="mail" || v==="resolved") ? page.canMail : true
      ).map(v=>
        <button key={v} type="button" aria-pressed={filter.view===v && !filter.id} onClick={()=>show(v)}>
          {v==="mail" && <Inbox size={15}/>}{views[v]}
          {v==="mail" && <b>{page.counts.pending}</b>}
          {v==="overdue" && <b>{page.counts.overdueFirstFollow}</b>}</button>)}
      </div>
      <form className={s.row} key={filter.view+"-"+filter.q} onSubmit={e=>show(filter.view,1,formValues(e).q)}>
        <input aria-label="搜索" name="q" maxLength={100} defaultValue={filter.q} placeholder={mail?"发件人或主题":"名称、编号或来源"}/>
        <button aria-label="搜索"><Search size={15}/></button>
      </form>
    </div>
    {filter.id && <div><button type="button" onClick={()=>show("all")}>显示全部线索</button></div>}
    {mail && <small>仅公司所有者和管理员可处理。请核实来信再关联客户，附件在原邮箱查看。</small>}
    {filter.view==="overdue" && <small>本次分配已满 {FIRST_FOLLOW_HOURS} 小时，负责人尚未完成有效跟进。最早超时的排在前面。新建待办和收到来信不会消除提醒。</small>}
    {error && <div role="alert" className={s.error}>{error}</div>}
    {(notice || busy) && <div role="status" className={s.success}>{busy?"保存中…":notice}</div>}
    <div className={s.list}>
      {page.entries.map(item=><article key={item.id}>
        <div className={s.summary}>
          <div><small>{{lead:"潜在线索",opportunity:"商机",customer:"公海客户"}[item.kind]} · #{item.id}</small>
            <strong>{item.title}</strong><small>{item.subtitle}</small></div>
          <div><b>{item.retired?"已结束":item.owner || "待领取"}</b>
            <small>{item.ownerId?"领取 "+stamp(item.claimedAt):item.previous?"原负责人 "+item.previous:"尚未分配"}</small></div>
          {filter.view==="overdue" && item.claimedAt ?
            <div><small>首次跟进截止</small><b>{time.format(new Date(item.claimedAt).getTime()+FIRST_FOLLOW_HOURS*3600000)}</b></div> :
            <div><small>{item.idleSince?"最近领取或跟进":"最近流转"}</small>{stamp(item.idleSince || item.updatedAt)}</div>}
          <div className={s.row}>
            {page.canWrite && !item.ownerId && !item.retired && expanded!==item.id &&
              <button type="button" className={s.primary} onClick={()=>save("claim",{id:item.id,revision:item.revision})}>领取</button>}
            <button type="button" aria-expanded={expanded===item.id} onClick={()=>{expand(expanded===item.id?undefined:item.id);edit(null);fail("");}}>
              {expanded===item.id?"收起":item.ownerId===currentUserId && !item.retired?"跟进 / 记录":"详情"}</button>
          </div>
        </div>
        {expanded===item.id && <EntryDetail {...shared} page={page} item={item}/>}
      </article>)}
      {page.messages.map(item=><article key={item.id}>
        <div className={s.summary}>
          <div><strong>{item.subject || (item.decision==="dismiss"?"已清除正文":"（无主题）")}</strong><small>{item.from}</small></div>
          <div><b>{item.decision==="pending" ? {unknown:"陌生地址",multiple:"多人共用地址",inactive:"负责人已停用"}[item.cause]
            : {lead:"已转线索",link:"已关联",dismiss:"已忽略"}[item.decision]}</b>
            {item.resolvedBy && <small>{item.resolvedBy} · {stamp(item.resolvedAt)}</small>}</div>
          <div><small>收件时间</small>{stamp(item.receivedAt)}</div>
          {item.decision!=="dismiss" && <div><button type="button" aria-expanded={expanded===item.id}
            onClick={()=>{expand(expanded===item.id?undefined:item.id);edit(null);fail("");}}>
            {expanded===item.id?"收起":item.decision==="pending"?"核对来信":"查看原文"}</button></div>}
        </div>
        {expanded===item.id && item.decision!=="dismiss" &&
          <MailReview {...shared} url={url} item={item} page={page} openEntry={id=>show("all",1,"",id)}/>}
      </article>)}
      {!page.entries.length && !page.messages.length && <div className={s.empty}>{filter.q?"未找到匹配记录":mail?"暂无来信":"暂无记录"}</div>}
    </div>
    <div className={s.row}><small>{page.total} 条 · 第 {page.page} / {pages} 页</small>
      <button type="button" disabled={filter.page<=1} aria-label="上一页" onClick={()=>show(filter.view,filter.page-1,filter.q)}><ChevronLeft size={15}/></button>
      <button type="button" disabled={filter.page>=pages} aria-label="下一页" onClick={()=>show(filter.view,filter.page+1,filter.q)}><ChevronRight size={15}/></button>
    </div>
  </fieldset>;
}

export default function LeadPoolPanel(props: GrowthProps) {
  return <Workspace key={[props.companyId,props.currentUserId,props.permissions.join(","),props.targetId].join("-")} {...props}/>;
}
