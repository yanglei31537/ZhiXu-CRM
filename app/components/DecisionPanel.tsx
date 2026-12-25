"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, FileText, History, RefreshCw, Search, SlidersHorizontal } from "lucide-react";
import type { GrowthProps } from "../../lib/growth-types";
import { conditionsOf, defaults, factors, levers, presets, standard,
  type Conditions, type Plan } from "../../lib/decision-model";
import { actionNames, money, offerFromPhrase, planLabel, present, quoteNames, stateNames, when } from "../../lib/decision-display";
import type { Catalog, DecisionState, Preview, QuoteOption } from "../../lib/decision-watch";
import { CashTimeline, Comparison, Evidence, FlagList, Negotiation } from "./DecisionReportView";
import css from "./DecisionPanel.module.css";

type Props=GrowthProps & {initialPhrase?:string};
type Data=Catalog & {ai:null|{ready:boolean;target:string;serviceName:string;model:string}};
type Identity=Pick<Props,"companyId"|"currentUserId">;
type Selection={key:number;id?:number;q:string;draft?:Conditions;message?:string};
type Action="save"|"watch"|"pause"|"recheck"|"advice";
const api="/api/growth/decision";
class AccessChange extends Error {}
const readError=(e:unknown)=>e instanceof Error?e.message:"请求未完成，请刷新后核对。";
async function invoke<T>({companyId,currentUserId}:Identity,signal:AbortSignal,arg:URLSearchParams|Record<string,unknown>) {
  const get=arg instanceof URLSearchParams;
  let response:Response;
  try {
    response=await fetch(api+(get?"?companyId="+companyId+"&"+arg.toString():""),{signal,credentials:"same-origin",
      method:get?"GET":"POST",cache:"no-store",headers:{"content-type":"application/json","x-zhixu-account":String(currentUserId)},
      body:get?undefined:JSON.stringify({companyId,...arg})});
  } catch {throw new Error("连接中断，请刷新后核对最新状态。");}
  const value=await response.json().catch(()=>null);
  if(response.status===401||response.status===403)throw new AccessChange("账号或权限已变化，请重新进入。");
  if(!response.ok||!value)throw new Error(value?.error||"暂时无法取得业务数据，请刷新后重试。");
  return value as T;
}
function config(c:Conditions){
  try {return {token:JSON.stringify(conditionsOf(c)),issue:""};}
  catch(e){return {token:"",issue:readError(e)};}
}
function valueOf(n:number){return Number.isFinite(n)?n:"";}
const actionText={save:"仅保存方案",watch:"委托数字员工跟进",pause:"暂停跟进",recheck:"立即复核",advice:"请 AI 复核"};
const isActive=(state?:DecisionState)=>state==="attention"||state==="watching";

export default function DecisionPanel(props:Props) {
  return <QuoteBrowser key={[props.companyId,props.currentUserId,props.targetId,props.permissions.join("|")].join(":")} {...props}/>;
}
function QuoteBrowser(props:Props) {
  const {companyId,currentUserId,targetId,onOpen}=props;
  const [selection,choose]=useState<Selection>({key:0,id:targetId,q:""});
  const [query,type]=useState("");
  const [result,setResult]=useState<{key:number;data?:Data;error?:string}>();
  const [busy,block]=useState(false);
  const [dirty,mark]=useState(false);
  const data=result?.key===selection.key?result.data:undefined;
  const selected=data?.quotes.find(q=>q.id===data.selected);
  const problem=result?.key===selection.key?result.error:"";
  useEffect(()=>{
    const ac=new AbortController();
    const params=new URLSearchParams({q:selection.q});
    if(selection.id)params.set("quoteId",String(selection.id));
    invoke<Data>({companyId,currentUserId},ac.signal,params).then(value=>{
      if(!ac.signal.aborted)setResult({key:selection.key,data:value});
    }).catch(e=>{if(!ac.signal.aborted)setResult({key:selection.key,error:readError(e)});});
    return ()=>ac.abort();
  },[selection,companyId,currentUserId]);
  function next(id?:number,q="",draft?:Conditions,message?:string,force=false){
    if(!force&&dirty&&!window.confirm("当前方案有未保存的改动，继续会放弃这些改动。"))return;
    type(q);mark(false);block(false);
    choose(previous=>({id,q,draft,message,key:previous.key+1}));
  }
  return <div className={css.root} aria-label="接单推演工作区">
    <header className={css.header}>
      <div className={css.heading}><div>
        <h2>接单推演</h2><p>比较交期、毛利与现金。试算不改动订单或账目。</p>
      </div>
      <form className={css.search} data-workspace-filter onSubmit={e=>{e.preventDefault();next(undefined,query.trim());}}>
        <label className={css.searchInput}><Search size={15}/><input type="search" aria-label="搜索报价或方案" maxLength={60}
          placeholder="报价单号、客户或待办编号" value={query} onChange={e=>type(e.target.value)}/></label>
        <button type="submit" disabled={busy}>查找</button>
        <button type="button" disabled={busy} title="刷新报价与方案" aria-label="刷新报价与方案" onClick={()=>next(selected?.id,selection.q)}><RefreshCw size={15}/></button>
      </form></div>
      {data&&<div className={css.picker}>
        <label>报价单<select value={selected?.id??""} disabled={!data.quotes.length||busy} aria-label="选择报价单"
          onChange={e=>next(Number(e.target.value),selection.q)}>
          {!selected&&<option value="">没有匹配的报价</option>}
          {data.quotes.map(q=><option key={q.id} value={q.id}>{q.no} · {q.customer} · {quoteNames[q.status]}</option>)}
        </select></label>
        <label>我的方案<select disabled={!data.watches.length||busy} aria-label="我的方案" value="" onChange={e=>e.target.value&&next(Number(e.target.value))}>
          <option value="">{data.watches.length?`查看方案（${data.watches.length}）`:"暂无已保存方案"}</option>
          {data.watches.map(w=><option key={w.id} value={w.id}>{stateNames[w.state]} · {w.no} · {w.customer}{w.taskId?" · #"+w.taskId:""}</option>)}
        </select></label>
        {selected&&onOpen&&<button type="button" disabled={busy} onClick={()=>onOpen("quotation",selected.id)}><FileText size={15}/>查看原报价</button>}
      </div>}
      {(selection.q||data?.more)&&<div className={css.searchNote}><span>{selection.q?"筛选结果 · "+selection.q:""}{data?.more?" 每栏最多显示 40 条，请细化搜索词。":""}</span>
        {selection.q&&<button type="button" disabled={busy} onClick={()=>next()}>清除筛选</button>}</div>}
    </header>
    {problem?<div className={css.problem} role="alert">{problem} <button type="button" onClick={()=>next()}>重新加载</button></div>:
      !data?<p className={css.blank} role="status">正在读取报价和个人方案…</p>:
      !selected?<p className={css.blank}>{selection.q?"没有匹配的待处理报价。可从「我的方案」选择历史记录。":"暂无可推演的报价。可先到销售报价创建一张含商品明细的报价单，或查看已保存的方案。"}</p>:
      <Workspace key={selection.key} {...props} data={data} quote={selected} initial={selection.draft}
        message={selection.message} busy={busy} block={block} mark={mark}
        denied={()=>{block(false);mark(false);setResult({key:selection.key,error:"当前账号或权限已变化，请重新加载。"});}}
        refresh={(msg,draft)=>next(selected.id,selection.q,draft,msg,true)}/>}
  </div>;
}

function Brief({preview:{report:r}}:{preview:Preview}){
  const shortage=r.b.lines.filter(l=>l.need!=="0");
  return <aside className={css.brief}>
    <div><strong>预计毛利</strong><span className={css.green}>A {money(r.a.profit)}</span><span className={css.red}>B {money(r.b.profit)}</span></div>
    <p>{shortage.length?("B 缺货 "+shortage.length+" 项，现货另付 "+money(r.b.spent)+"。"):
      r.b.flags.includes("supply")?"B 交付依赖在途采购。":"B 按账面可备齐。"}
      {r.b.cash?.gap==null?"":" B "+(r.b.cash.gap==="0"?"日末无缺口。":"资金缺口 "+money(r.b.cash.gap)+"。")}</p>
  </aside>;
}

function Inputs({value:c,edit,phrase,busy,overdue}:{value:Conditions;edit:(value:Conditions)=>void;phrase?:string;busy:boolean;overdue?:string}) {
  const [open,toggle]=useState(Boolean(phrase));
  const suggested=offerFromPhrase(phrase);
  return <fieldset className={css.inputs} disabled={busy}>
    <legend className={css.screenReader}>推演条件</legend>
    <div className={css.titleRow}><h3><SlidersHorizontal size={16}/>推演条件</h3>
      <button type="button" className={css.fold} aria-expanded={open} onClick={()=>toggle(!open)}>{open?"收起条件":"调整条件"}</button>
      <button type="button" className={css.textBtn} onClick={()=>edit(defaults)}>恢复默认</button></div>
    {!open&&<div className={css.compactPlans}>
      <p><strong className={css.green}>A</strong> {planLabel(c.a)}</p>
      <p><strong className={css.red}>B</strong> {planLabel(c.b)}</p>
      {present(overdue)&&<p>{c.holdOverdue?"已排除":"纳入"}逾期应收 {money(overdue)}。</p>}
    </div>}
    <div className={css.conditions} data-open={open}>
    <div className={css.common}>
      <label>期初可用资金（元）<input inputMode="decimal" maxLength={17} placeholder="留空表示未知" value={c.opening}
        onChange={e=>edit({...c,opening:e.target.value.trim()})}/></label>
      <label>毛利率底线（%）<input type="number" min={0} max={100} value={valueOf(c.marginFloor)}
        onChange={e=>edit({...c,marginFloor:e.target.valueAsNumber})}/></label>
      <label>额外付款（元）<input inputMode="decimal" maxLength={17} value={c.expense}
        onChange={e=>edit({...c,expense:e.target.value.trim()})}/></label>
      <label>付款日（天后）<input type="number" min={0} max={90} value={valueOf(c.expenseDay)}
        onChange={e=>edit({...c,expenseDay:e.target.valueAsNumber})}/></label>
    </div>
    <div className={css.overdue}>
      <label>逾期应收{present(overdue)?" · "+money(overdue):""}<select aria-label="逾期应收" value={String(c.holdOverdue)}
        onChange={e=>edit({...c,holdOverdue:e.target.value==="true"})}>
        <option value="true">暂不计入可用资金</option><option value="false">假设今天收回，再应用晚付</option>
      </select></label>
    </div>
    <div className={css.presets}>
      <label>套用到 B<select value="" aria-label="套用方案 B 预设" onChange={e=>{const v=presets[e.target.value];if(v)edit({...c,b:{...v}});}}>
        <option value="">选择情景</option>{Object.keys(presets).map(label=><option key={label}>{label}</option>)}</select></label>
      <button type="button" onClick={()=>edit({...c,b:{...c.a}})}>复制 A 到 B</button>
    </div>
    {suggested&&<div className={css.proposal}><p>{suggested.message}</p>
      {suggested.draft&&<><p>{planLabel(suggested.draft)}</p><button type="button" onClick={()=>edit({...c,b:suggested.draft!})}>套用提问条件到 B</button></>}
    </div>}
    <div className={css.matrix}>
      <b>调整项</b><b className={css.green}>方案 A</b><b className={css.red}>方案 B</b>
      {levers.map(k=><div className={css.adjustment} key={k}>
        <span>{factors[k][0]}</span>
        {(["a","b"] as const).map(v=><input key={v} aria-label={"方案 "+v.toUpperCase()+" "+factors[k][0]}
          type="number" min={factors[k][1]} max={factors[k][2]} step={1} value={valueOf(c[v][k])}
          data-modified={c[v][k]!==standard[k]} onChange={e=>edit({...c,[v]:{...c[v],[k]:e.target.valueAsNumber}})}/>)}
      </div>)}
    </div>
    <p className={css.note}>100% 表示原报价数量。晚付同时影响新单尾款与该客户已有应收。金额按元，日期从今天算起。</p>
    <button type="button" className={css.fold} onClick={()=>toggle(false)}>收起条件，查看对比</button>
    </div>
  </fieldset>;
}

type EditorProps=Props & {
  data:Data;quote:QuoteOption;initial?:Conditions;message?:string;busy:boolean;block:(v:boolean)=>void;
  mark:(v:boolean)=>void;denied:()=>void;refresh:(message:string,draft?:Conditions)=>void;
};
function Workspace({data,quote,initial,message,busy,block,mark,denied,refresh,companyId,currentUserId,
  initialPhrase,onChanged,onOpen}:EditorProps) {
  const saved=data.current,watching=isActive(saved?.state);
  const closed=["converted","cancelled"].includes(quote.status);
  const [form,setForm]=useState<Conditions>(initial??saved?.assumptions??defaults);
  const {token,issue}=config(form);
  const [version,bump]=useState(0);
  const [preview,update]=useState<{token:string;value?:Preview;error?:string}>();
  const [confirm,ask]=useState<Action>();
  const [note,notify]=useState(message??"");
  const [problem,warn]=useState("");
  const [advice,answer]=useState("");
  const submitted=useRef<AbortController|null>(null);
  const ready=preview?.token===token?preview.value:undefined;
  const previewError=preview?.token===token?preview.error:"";
  const dirty=token!==config(saved?.assumptions??defaults).token;
  const rejectRef=useRef(denied);
  useEffect(()=>{rejectRef.current=denied;},[denied]);
  useEffect(()=>{mark(dirty);},[dirty,mark]);
  useEffect(()=>{
    if(!dirty&&!busy)return;
    function beforeLeave(event:Event){
      const current=(event as CustomEvent<{moduleId?:string}>).detail?.moduleId;
      if(event.defaultPrevented||(current&&current!=="growth"))return;
      if(busy||!window.confirm("当前接单条件尚未保存。确定放弃这些改动？"))event.preventDefault();
    }
    function beforeUnload(event:BeforeUnloadEvent){event.preventDefault();event.returnValue="";}
    window.addEventListener("zhixu:workspace-before-leave",beforeLeave);
    window.addEventListener("beforeunload",beforeUnload);
    return ()=>{
      window.removeEventListener("zhixu:workspace-before-leave",beforeLeave);
      window.removeEventListener("beforeunload",beforeUnload);
    };
  },[dirty,busy]);
  useEffect(()=>()=>{submitted.current?.abort();},[]);
  useEffect(()=>{
    if(!token||closed)return;
    const ac=new AbortController();
    const timer=setTimeout(()=>{
      invoke<Preview>({companyId,currentUserId},ac.signal,{action:"preview",quoteId:quote.id,conditions:JSON.parse(token)})
        .then(value=>{if(!ac.signal.aborted)update({token,value});})
        .catch(e=>{
          if(ac.signal.aborted)return;
          if(e instanceof AccessChange)rejectRef.current();
          else update({token,error:readError(e)});
        });
    },220);
    return ()=>{clearTimeout(timer);ac.abort();};
  },[companyId,currentUserId,quote.id,token,version,closed]);
  function edit(next:Conditions) {
    setForm(next);ask(undefined);answer("");notify("");warn("");
  }
  function rerun() {update(undefined);ask(undefined);warn("");answer("");bump(v=>v+1);}
  async function perform(action:Action) {
    if(submitted.current)return;
    const save=action==="save"||action==="watch";
    if((save||action==="advice")&&!ready)return;
    const base={quoteId:quote.id,revision:saved?.revision??0};
    const args=action==="advice"?{action,quoteId:quote.id,conditions:ready!.report.conditions,stamp:ready!.stamp,target:data.ai?.target}:
      save?{...base,action:"save",conditions:ready!.report.conditions,stamp:ready!.stamp,watch:action==="watch"}:{...base,action};
    block(true);notify("");warn("");ask(undefined);answer("");
    const ac=new AbortController();
    submitted.current=ac;
    try{
      const result=await invoke<{state:DecisionState;taskId:number|null;answer?:string}>({companyId,currentUserId},ac.signal,args);
      if(ac.signal.aborted)return;
      if(action==="advice"){answer(result.answer??"");return;}
      const info=actionText[action]+" · "+stateNames[result.state]+(result.taskId?" · 关联待办 #"+result.taskId:"");
      refresh(info,save?undefined:form);
      void Promise.resolve(onChanged?.()).catch(()=>undefined);
    } catch(e) {
      if(ac.signal.aborted)return;
      if(e instanceof AccessChange){denied();return;}
      warn(readError(e));
    } finally {submitted.current=null;if(!ac.signal.aborted)block(false);}
  }
  function act(action:Action,disabled=false,style=""){
    return <button type="button" disabled={busy||disabled} className={style} onClick={()=>{
      if(action==="recheck"||(action==="save"&&!watching&&!saved))void perform(action);
      else ask(action);
    }}>{actionText[action]}</button>;
  }
  return <>
    <div className={css.document}>
      <div className={css.identification}><b>{quote.customer}</b><span className={css.quoteTag}>{quote.no} · 报价 v{quote.revision}</span>
        <span>{quoteNames[quote.status]} · 有效至 {quote.validUntil}</span></div>
      {!closed&&<div className={css.inline}>
        {data.ai?.ready&&act("advice",!ready)}
        {act("save",!ready)}
        {data.tracking&&act("watch",!ready,css.primary)}
        {!data.tracking&&<span>跟进另需客户编辑与 CRM 查看权限</span>}
      </div>}
    </div>
    {saved&&<section className={css.saved}>
      <div className={css.titleRow}>
        <div className={css.identification}><strong className={saved.state==="attention"?css.red:css.green}>{stateNames[saved.state]}</strong>
          <span>记录 v{saved.revision} · {when(saved.checkedAt)} 更新</span>
          {saved.reasons.length>0&&<FlagList flags={saved.reasons}/>}
        </div>
        <div className={css.inline}>
          {saved.taskId&&onOpen&&data.tracking&&<button type="button" onClick={()=>onOpen("activity",saved.taskId!)}>待办 #{saved.taskId}{saved.doneTask?" · 已完成":!saved.openTask?" · 非当前待办":""}<ArrowUpRight size={13}/></button>}
          {watching&&data.tracking&&act("recheck")}{watching&&act("pause")}
          {dirty&&<button type="button" onClick={()=>edit(saved.assumptions)} disabled={busy}>还原已存条件</button>}
        </div>
      </div>
      {saved.doneTask&&watching&&<p className={css.note}>待办已完成，复核结果不变时不再重复提醒。</p>}
      {saved.state==="attention"&&saved.openTask&&<p className={css.note}>处理后在 CRM 完成待办。下一次复核若结果不变，将保留跟进并解除提醒。</p>}
      {dirty&&<p className={css.note}>当前改动未保存。复核仍使用上次保存的条件。</p>}
      {saved.initial.revision!==quote.revision&&<p className={css.red}>原方案基于 v{saved.initial.revision} 报价，请按当前版本重新核对。</p>}
      <details className={css.method}><summary><History size={14}/> 我的方案记录 · 最近 {data.history.length} 条</summary>
        <p>保存时的 B 毛利 {money(saved.initial.b.profit)}，最近复核 {money(saved.latest.b.profit)}。
          最低期初资金 {money(saved.initial.b.need)} → {money(saved.latest.b.need)}。
          现货另购 {money(saved.initial.b.spent)} → {money(saved.latest.b.spent)}。</p>
        {data.history.map(ev=><div key={ev.id} className={css.event}>
          <span>{when(ev.at)}</span><b>{actionNames[ev.action]} · v{ev.revision}</b>
          {ev.summary&&<span>B 毛利 {money(ev.summary.b.profit)} · 另购 {money(ev.summary.b.spent)}</span>}
          {ev.reasons.length>0&&<FlagList flags={ev.reasons}/>}
          {ev.assumptions&&!closed&&<button type="button" disabled={busy} onClick={()=>edit(ev.assumptions!)}>取用这版条件</button>}
        </div>)}
      </details>
    </section>}
    {confirm&&<div className={css.confirm} role="group" aria-label="操作确认">
      <p>{confirm==="watch"?"按当前条件执行业务复核。服务运行时定期重算，任一方案有风险会创建或沿用一条本人 CRM 待办。报价改版会暂停，转单或作废会结束。不会自动发邮件、改账或下单。":
        confirm==="pause"?"停止后续复核。已创建的待办保留，请在 CRM 单独处理。":
        confirm==="save"?"保存为新版本，保留旧记录。只保存将停止本报价的自动跟进，现有待办保留。":
        "仅发送风险类别和高低比较到 "+data.ai?.serviceName+" · "+data.ai?.model+"。不发送金额、客户名、原始单据或自由文本。服务可能计费。"}</p>
      <div className={css.inline}><button type="button" className={css.primary} onClick={()=>void perform(confirm)}>确认{actionText[confirm]}</button>
        <button type="button" onClick={()=>ask(undefined)}>取消</button></div>
    </div>}
    {(note||busy)&&<p className={css.info} role="status"><Check size={15}/>{busy?"正在核对，请稍候…":note}</p>}
    {advice&&ready&&<aside className={css.advice} aria-live="polite"><b>AI 复核建议 · {data.ai?.serviceName}</b>
      <p>{advice}</p><small>仅基于风险类别与相对变化。请核对原始单据，建议不会自动执行。</small></aside>}
    {problem&&<div className={css.problem} role="alert">{problem} <button type="button" onClick={()=>refresh("",form)}>保留条件并刷新</button></div>}
    {closed?<p className={css.blank}>当前报价{quoteNames[quote.status]}，不再作为新增订单推演。可查看上面的历史记录。</p>:
      <div className={css.workspace}>
        {ready&&<Brief preview={ready}/>}
        <Inputs value={form} edit={edit} phrase={initialPhrase} busy={busy} overdue={ready?.report.overdueIncoming}/>
        <div className={css.output} aria-busy={!ready&&!previewError&&!issue}>
          {issue||previewError?<div className={css.problem} role="alert">{issue||previewError}
            {!issue&&<button type="button" onClick={rerun}>重新推演</button>}</div>:!ready?
            <div className={css.blank} role="status">正在核对库存、授信和未来 90 天资金…</div>:<>
            <Comparison report={ready.report}/>
            <Negotiation report={ready.report} disabled={busy} apply={(b:Plan)=>edit({...form,b})}/>
            <CashTimeline report={ready.report}/>
            <Evidence report={ready.report}/>
            <div className={css.footer}>
              <span>{!data.ai?.ready&&"当前未启用公司 AI 助手 · "}{ready.engine==="rust"?"日末资金经 Rust 交叉核对":"日末资金由内置引擎核算"} · 结果供决策参考</span>
              <button type="button" onClick={rerun} disabled={busy}>更新数据</button>
            </div>
          </>}
        </div>
      </div>}
  </>;
}
