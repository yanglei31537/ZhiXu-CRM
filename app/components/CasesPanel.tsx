"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, ArrowRight, Clock3, Plus, RefreshCw, Search } from "lucide-react";
import type { GrowthProps } from "../../lib/growth-types";
import { caseAction, caseStatus, type CaseDetail, type CaseList, type CaseMail, type CaseOptions, type CaseRow, type ShippedLine } from "../../lib/cases-model";
import css from "./CasesPanel.module.css";

const api = "/api/growth/cases";
class RequestError extends Error {
  constructor(message:string,readonly status:number) { super(message); }
}
const fmt = new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const time = (value:string)=>fmt.format(new Date(value));
const formatQty = (value:string)=>value.replace(/(\.\d*?[1-9])0+$|\.0+$/,"$1");
const label = (line:ShippedLine)=>`${line.document_number} · 行 #${line.id} · ${line.product_name} · ${formatQty(line.quantity)} ${line.unit||""} · ${line.batch_number||"无批次"}`;
const due = (form:FormData)=>new Date(String(form.get("dueAt"))+":00+08:00").toISOString();
type Save = (data:Record<string,unknown>)=>void;
type EditorProps = { company:number;user:number;save:Save;busy:boolean };
type Open = GrowthProps["onOpen"];

async function request<T>(path:string,signal:AbortSignal,body?:object):Promise<T>{
  const res=await fetch(path,{cache:"no-store",signal,credentials:"same-origin",
    ...(body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{})});
  if (res.status===401) window.dispatchEvent(new Event("zhixu-auth-expired"));
  const json=await res.json();
  if (!res.ok) throw new RequestError(json.error||"工单操作失败，请刷新重试",res.status);
  return json;
}
function useData<T>(company:number,query:string,version=0) {
  const url=query ? api+"?companyId="+company+"&"+query : "";
  const [result,setResult]=useState<{url:string;version:number;data?:T;error?:string}>();
  useEffect(()=>{
    if(!url) return;
    const controller=new AbortController();
    request<T>(url,controller.signal).then(data=>{
      if(!controller.signal.aborted) setResult({url,version,data});
    }).catch(e=>{
      if(!controller.signal.aborted) setResult({url,version,error:e.message||"读取失败，请重试"});
    });
    return ()=>controller.abort();
  },[url,version]);
  return result?.url===url && result.version===version ? result : {data:undefined,error:""};
}

function Deadline() {
  const [initial]=useState(()=>new Date(Date.now()+(24+8)*3600000).toISOString().slice(0,16));
  return <label>答复期限（北京时间）<input name="dueAt" type="datetime-local" defaultValue={initial} required /></label>;
}
function Owner({options,id}:{options:CaseOptions;id:number}) {
  return <label>负责人<select name="ownerId" required defaultValue={id} disabled={!options.admin}>
    {options.owners.map(owner=><option key={owner.id} value={owner.id}>{owner.name}</option>)}
  </select></label>;
}
function Note({placeholder,optional=false}:{placeholder:string;optional?:boolean}) {
  return <label>处理说明{optional?"（选填）":""}<textarea rows={3} name="note" maxLength={1000} placeholder={placeholder} required={!optional}/></label>;
}
function Create({company,user,save,busy,messageId,open}:{messageId:number;open:(id:number)=>void}&EditorProps) {
  const [q,setQ]=useState("");
  const {data:options,error}=useData<CaseOptions>(company,"view=options&q="+encodeURIComponent(q));
  const mail=useData<CaseMail>(company,messageId?"view=message&messageId="+messageId:"");
  const message=mail.data,match=message?.matched;
  const restart=match && (match.status==="answered"||match.status==="closed");
  function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    if(match) save({action:"attach",id:match.id,revision:match.revision,messageId,...(restart?{dueAt:due(form)}:{})});
    else save({action:"create",customerId:message?.customer_id||Number(form.get("customerId")),
      title:form.get("title"),note:form.get("note"),ownerId:Number(form.get("ownerId")||user),
      dueAt:due(form),...(message?{messageId}:{})});
  }
  if (mail.error) return <p role="alert">{mail.error}</p>;
  if(messageId && !message) return <p role="status">正在核对来信…</p>;
  return <form className={css.box} onSubmit={submit}><fieldset disabled={busy}>
    {message && <div className={css.hint}>
      <b>{message.customer} · {message.contact}</b>
      <div>外部来信 · <bdi>{message.subject||"（无主题）"}</bdi></div>
      <small>请先核实发件人。正文不会复制到工单，也不会自动回信。</small>
    </div>}
    {match ? <>
      <h3>{match.linked?"来信已关联":"发现同一联系人、同主题的工单"}</h3>
      <div>#{match.id} · {match.title} · {caseStatus[match.status]}</div>
      {!match.linked && <>
        <p>请确认是否同一件事。若是其他问题，返回列表手工建单。</p>
        {restart && <Deadline/>}
      </>}
      <div className={css.row}>
        <button type="button" onClick={()=>open(match.id)}>查看原工单</button>
        {!match.linked && <button className={css.primary}>{restart?"关联来信并重新受理":"确认关联此来信"}</button>}
      </div>
    </> : <>
      <h3>新建售后工单</h3>
      {!message && <>
        <label>查找客户<input type="search" maxLength={100} placeholder="输入客户名称或编码" value={q} onChange={e=>setQ(e.target.value)}/></label>
        <label>选择客户<select key={q} name="customerId" required defaultValue="">
          <option value="">{!options?"正在查询…":options.customers.length?"请选择客户":"没有可用客户"}</option>
          {options?.customers.map(c=><option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
        </select></label>
      </>}
      <label>问题标题<input name="title" maxLength={120} required placeholder="如：到货包装破损，需核对批次"/></label>
      <div className={css.grid}>{options && <Owner options={options} id={user}/>}<Deadline/></div>
      <Note optional placeholder="记录问题和客户诉求，避免填写付款信息等敏感内容"/>
      {error && <p role="alert">{error}</p>}
      <div><button className={css.primary} disabled={!options}>创建工单</button></div>
    </>}
  </fieldset></form>;
}

function LinkLines({company,detail}:{company:number;detail:CaseDetail}) {
  const [q,setQ]=useState("");
  const {data,error}=useData<{lines:ShippedLine[]}>(company,"view=lines&id="+detail.item.id+"&q="+encodeURIComponent(q));
  const [origin,setOrigin]=useState(detail.shipping?.original??null);
  const [replacement,setReplacement]=useState(detail.shipping?.replacement??null);
  const lines=Array.from(new Map([origin,replacement,...(data?.lines??[])].filter((l):l is ShippedLine=>!!l).map(l=>[l.id,l])).values());
  return <>
    <label>查找已过账发货行<input type="search" maxLength={100} placeholder="订单号、发货单号、商品、批次或行号" value={q} onChange={e=>setQ(e.target.value)}/></label>
    {error && <p role="alert">{error}</p>}
    <small>{data ? data.lines.length ? "同客户最近 50 条匹配结果。请选择实际发货行。" : "没有匹配的发货行。" : "正在读取发货行…"}</small>
    <label>原发货行<select name="shipmentLineId" value={origin?.id??""} required={!detail.shipping?.original}
      onChange={e=>{setOrigin(lines.find(l=>l.id===Number(e.target.value))??null);setReplacement(null);}}>
      <option value="">{detail.shipping?.original?"解除关联":"请选择"}</option>
      {lines.map(l=><option key={l.id} value={l.id}>{label(l)}</option>)}
    </select></label>
    {origin && <><div className={css.hint}>{origin.order_number} · {label(origin)}</div>
      <label>已补发行（选填）<select name="replacementLineId" value={replacement?.id??""}
        onChange={e=>setReplacement(lines.find(l=>l.id===Number(e.target.value))??null)}>
        <option value="">未关联补发</option>
        {lines.filter(l=>l.id>origin.id && l.business_date>=origin.business_date && l.product_id===origin.product_id)
          .map(l=><option key={l.id} value={l.id}>{label(l)}</option>)}
      </select></label>
      {replacement && <div className={css.hint}>{replacement.order_number} · {label(replacement)}</div>}
    </>}
    <small>只关联已发货的记录。实际退货或补发请按原业务流程办理。</small>
  </>;
}

function Editor({company,save,busy,detail}:{detail:CaseDetail}&EditorProps) {
  const item=detail.item;
  const closed=item.status==="closed",answered=item.status==="answered";
  const [action,setAction]=useState<keyof typeof caseAction>(closed?"reopen":"follow");
  const {data,error}=useData<CaseOptions>(company,action==="assign"?"view=options":"");
  const choices: (keyof typeof caseAction)[]=closed?["reopen"]:["follow",...(answered?["close","reopen"] as const:["answer"] as const)];
  if(detail.shipping&&!closed) choices.push("shipping");
  if(detail.admin&&!closed) choices.push("assign");
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f=new FormData(event.currentTarget);
    save({action,id:item.id,revision:item.revision,note:f.get("note"),
      ...(action==="reopen"?{dueAt:due(f)}:{}),
      ...(action==="assign"?{ownerId:Number(f.get("ownerId"))}:{}),
      ...(action==="shipping"?{shipmentLineId:Number(f.get("shipmentLineId"))||null,replacementLineId:Number(f.get("replacementLineId"))||null}:{})});
  }
  return <form className={css.box} onSubmit={submit}><fieldset disabled={busy}>
    <div className={css.row}>{choices.map(a=><button type="button" key={a} aria-pressed={action===a} onClick={()=>setAction(a)}>{caseAction[a]}</button>)}</div>
    {action==="assign" && (data?<Owner options={data} id={item.owner_user_id}/>:<p>{error||"正在读取负责人…"}</p>)}
    {action==="reopen" && <Deadline/>}
    {action==="shipping" && <LinkLines company={company} detail={detail}/>}
    {action==="answer" && <p className={css.hint}>请在实际回复客户后登记。智序不会代发邮件。</p>}
    {action==="close" && <p className={css.hint}>结案仅结束工单。退货、补发与退款需在相应业务单据中另行核对。</p>}
    <Note key={action} placeholder={action==="answer"?"记录已答复的方式和内容":"写下此次处理结果或原因"}/>
    <div><button className={css.primary} disabled={action==="assign"&&!data}>{busy?"正在保存…":"确认"+caseAction[action]}</button></div>
  </fieldset></form>;
}
function Trace({shipping,onOpen}:{shipping:NonNullable<CaseDetail["shipping"]>;onOpen:Open}) {
  const {original,replacement,returns,bills}=shipping;
  return <section className={css.box}>
    <h3>发货与退货核对</h3>
    {!original ? <p>尚未关联原发货行。</p>:<>
      {[original,replacement].map((l,i)=>l && <div key={l.id}>
        <div className={css.row}><strong>{i?"补发":"原发货"}</strong>
          <button type="button" onClick={()=>onOpen?.("order",l.order_id)}>{l.order_number}<ArrowRight size={13}/></button>
          <small>{l.business_date}</small></div>
        <p>{label(l)}</p>
      </div>)}
      {!returns.length?<p>原发货行暂无退货单。</p>:<>
        {returns.map(r=><div key={r.id} className={css.record}>
          <div className={css.row}><button type="button" onClick={()=>onOpen?.("return",r.id)}>{r.return_number}<ArrowRight size={13}/></button>
            <span>本行退回 {formatQty(r.quantity)} {original.unit}</span><small>{r.business_date}</small></div>
          {bills && <p>{r.credit_number ? `整单贷项 ${r.credit_number} · ${r.credit_total}，已冲减 ${r.credited}`:"暂无贷项"}</p>}
        </div>)}
        {bills && <>
          <h3>相关账单 · 退款与冲销</h3>
          <small>退款按整张账单核对，可能还包含其他退货。退货本身不能证明已退款。</small>
          {bills.length===0 && <p>尚无关联的冲减账单。</p>}
          {bills.map(b=><div className={css.record} key={b.id}>
            <button type="button" onClick={()=>onOpen?.("bill",b.id)}>{b.bill_number}<ArrowRight size={13}/></button>
            <p>相关贷项冲减 {b.allocated} · 账单已登记退款 {b.refunded} · 冲销 {b.reversed}</p>
            <strong>净退款 {b.net_refund} · 待退 {b.due}</strong>
          </div>)}
        </>}
      </>}
    </>}
  </section>;
}

function Flag({item}:{item:CaseRow}) {
  return <span className={css.flag} data-late={item.overdue}>{caseStatus[item.status]}{item.overdue?(item.escalated_at?" · 超时已升级":" · 超时"):""}</span>;
}
function Detail({id,company,user,save,busy,canWrite,onOpen}:EditorProps&{id:number;canWrite:boolean;onOpen:Open}) {
  const [cursor,setCursor]=useState<number[]>([]);
  const {data,error}=useData<CaseDetail>(company,"view=detail&id="+id+(cursor.length?"&before="+cursor[cursor.length-1]:""));
  if(error) return <p role="alert">{error}</p>;
  if(!data) return <p role="status">正在读取工单…</p>;
  const item=data.item;
  return <div className={css.stack}>
    <section className={css.box}>
      <div className={css.row}><Flag item={item}/><h3>#{id} · {item.title}</h3></div>
      <div className={css.row}>
        <button type="button" onClick={()=>onOpen?.("customer",item.customer_id)}>{item.customer}<ArrowRight size={13}/></button>
        <span>负责人 {item.owner}</span><span>答复期限 {time(item.due_at)}</span>
      </div>
      {item.answered_at && <small>已登记答复 {time(item.answered_at)}{item.closed_at?" · 结案 "+time(item.closed_at):""}</small>}
    </section>
    <div className={css.columns}>
    {(canWrite||data.shipping) && <div className={css.stack}>
      {canWrite && <Editor key={item.revision} company={company} user={user} save={save} busy={busy} detail={data}/>}
      {data.shipping && <Trace shipping={data.shipping} onOpen={onOpen}/>}
    </div>}
    <section className={css.box}>
      <h3>处理记录</h3>
      {data.events.map(e=><article key={e.revision} className={css.record}>
        <div className={css.row}><strong>{caseAction[e.action]}</strong><small>{e.actor} · {time(e.created_at)}</small></div>
        {e.note && <div className={css.note}>{e.note}</div>}
        {(e.action==="assign"||e.action==="create") && <small>负责人 {e.owner}</small>}
        {["create","reopen","attach"].includes(e.action) && <small>答复期限 {time(e.due_at)}</small>}
        {e.action==="shipping" && data.shipping && <small>{e.shipment_line_id?"原发货行 #"+e.shipment_line_id:"解除关联"}{e.replacement_line_id?" · 补发行 #"+e.replacement_line_id:""}</small>}
        {e.subject!==null && <div>来信 · <bdi>{e.subject||"（无主题）"}</bdi></div>}
      </article>)}
      {(cursor.length>0 || data.hasOlder) && <div className={css.row}>
        <button type="button" disabled={busy||!cursor.length} onClick={()=>setCursor(cursor.slice(0,-1))}>较新记录</button>
        <button type="button" disabled={busy||!data.hasOlder} onClick={()=>setCursor([...cursor,data.events[data.events.length-1].revision])}>更早记录</button>
      </div>}
    </section></div>
  </div>;
}

type Filters = {q:string;filter:string;page:number};
function Queue({company,version,open,filters,update}:{company:number;version:number;open:(id:number)=>void;filters:Filters;update:(f:Filters)=>void}) {
  const {q,filter,page}=filters;
  const {data,error}=useData<CaseList>(company,`view=list&q=${encodeURIComponent(q)}&filter=${filter}&page=${page}`,version);
  return <div className={css.stack}>
    <div className={css.row}>
      {[["all","全部"],["mine","我负责的"],["pending","待答复"],["overdue","超时"],["answered","已答复"],["closed","已结案"]].map(([key,name])=>
        <button type="button" key={key} aria-pressed={filter===key} onClick={()=>update({q,filter:key,page:1})}>
          {name}{data && (key==="pending"?" "+data.pending:key==="overdue"?" "+data.late:"")}</button>)}
      <label className={css.search}><Search size={15}/><input type="search" value={q} aria-label="搜索工单" placeholder="标题、客户、负责人或工单号" maxLength={100}
        onChange={e=>update({q:e.target.value,filter,page:1})}/></label>
    </div>
    {error ? <p role="alert">{error}</p>:!data?<p role="status">正在读取工单…</p>:<>
      {!data.items.length?<div className={css.empty}>{q||filter!=="all"?"没有符合条件的工单":"暂无工单，可手工创建或从客户来信转入。"}</div>:
        <div className={css.queue}>
          {data.items.map(k=><button type="button" key={k.id} onClick={()=>open(k.id)}>
            <span><strong>#{k.id} · {k.title}</strong><small>{k.customer} · {k.owner}</small></span>
            <span><Flag item={k}/><small><Clock3 size={13}/>答复期限 {time(k.due_at)}</small></span>
          </button>)}
        </div>}
      {(page>1||data.more)&&<div className={css.row}><button type="button" disabled={page<=1} onClick={()=>update({q,filter,page:page-1})}>上一页</button>
        <span>第 {page} 页</span><button type="button" disabled={!data.more} onClick={()=>update({q,filter,page:page+1})}>下一页</button></div>}
    </>}
  </div>;
}

type CaseProps = GrowthProps & { initialPhrase?: string };
function CaseWorkspace({companyId:company,currentUserId:user,permissions,targetId,onChanged,onOpen,initialPhrase}:CaseProps){
  const [view,setView]=useState<number|"new">(targetId??0);
  const [filters,setFilters]=useState<Filters>({q:"",filter:initialPhrase?.replace(/\s/g,"").includes("超时工单")?"overdue":"all",page:1});
  const [version,setVersion]=useState(0),[busy,setBusy]=useState(false);
  const [error,setError]=useState(""),[notice,setNotice]=useState("");
  const current=useRef<AbortController|null>(null);
  const pending=useRef<{id:string;body:Record<string,unknown>}|null>(null);
  const [retry,setRetry]=useState(false);
  useEffect(()=>()=>current.current?.abort(),[]);
  const canWrite=permissions.includes("customers.write");
  function open(next:number|"new"){
    if(current.current) return;
    pending.current=null; setRetry(false);setError("");setNotice("");setView(next);
  }
  async function save(body:Record<string,unknown>){
    if(current.current || !canWrite) return;
    const controller=new AbortController(); current.current=controller;
    setBusy(true);setError("");setNotice("");
    try {
      const task=pending.current??{id:crypto.randomUUID(),body};
      pending.current=task;
      const result=await request<{id:number;replay:boolean}>(api,controller.signal,{companyId:company,...task.body,requestId:task.id});
      if(controller.signal.aborted) return;
      pending.current=null; setRetry(false);
      setView(result.id);setVersion(v=>v+1);
      setNotice(result.replay?"此操作已处理，未重复登记。":"工单已保存。");
      void Promise.resolve().then(()=>onChanged?.()).catch(()=>{});
    } catch(e) {
      if(controller.signal.aborted) return;
      const uncertain=e instanceof TypeError || e instanceof SyntaxError || (e instanceof RequestError && e.status>=500);
      if(e instanceof RequestError && [401,403].includes(e.status)) setView(0);
      if (!uncertain) pending.current=null;
      setRetry(uncertain);
      setError(uncertain?"无法确认保存结果，请用同一请求重试。":e instanceof Error?e.message:"工单操作未完成");
    } finally {
      if(!controller.signal.aborted){setBusy(false);current.current=null;}
    }
  }
  const editor={company,user,save,busy:busy||retry};
  return <div className={css.workspace}>
    <div className={css.row}>
      {view===0 ? canWrite && <button type="button" className={css.primary} onClick={()=>open("new")}><Plus size={16}/>新建工单</button>:
        <button type="button" disabled={busy} onClick={()=>open(0)}><ArrowLeft size={15}/>工单列表</button>}
      {targetId!=null && targetId<0 && typeof view==="number" && view>0 &&
        <button type="button" disabled={busy} onClick={()=>open(targetId)}>返回来信核对</button>}
      <button type="button" disabled={busy} onClick={()=>{open(view);setVersion(v=>v+1);}}><RefreshCw size={14}/>刷新</button>
      <small>北京时间 · 超时工单优先显示</small>
    </div>
    {notice && <div role="status" className={css.hint}>{notice}</div>}
    {error && <div role="alert">{error} {retry && <button type="button" disabled={busy} onClick={()=>void save({})}>重试确认</button>}</div>}
    {view===0?<Queue company={company} open={open} version={version} filters={filters} update={setFilters}/>:view==="new"||view<0?
      canWrite?<Create key={version} {...editor} messageId={view==="new"?0:-view} open={open}/>:<p role="alert">没有创建工单的权限</p>:
      <Detail key={view+"-"+version} id={view} {...editor} canWrite={canWrite} onOpen={onOpen}/>}
  </div>;
}

export default function CasesPanel(props:CaseProps) {
  if(!props.permissions.includes("crm.read")||!props.permissions.includes("customers.read")) return <p>当前账号无权查看售后工单。</p>;
  return <CaseWorkspace key={[props.companyId,props.currentUserId,props.targetId,...props.permissions].join("/")} {...props}/>;
}
