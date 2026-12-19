"use client";

import { useEffect, useRef, useState } from "react";
import { batchTemplates, tableActions, type BatchModule } from "../../lib/ai-table";
import type { AiBatchView } from "../../lib/ai-assistant-types";
import styles from "./AiBatch.module.css";

async function request<T>(path:string, signal:AbortSignal, body?:File|object):Promise<T> {
  const response = await fetch("/api/assistant/batch"+path, {
    signal,credentials:"include",cache:"no-store",...(body ? {method:"POST",
      ...(body instanceof File ? {body} : {body:JSON.stringify(body),headers:{"Content-Type":"application/json"}})} : {})
  });
  if (response.status===401) window.dispatchEvent(new Event("zhixu-auth-expired"));
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "请求未完成，请刷新会话核对。");
  return result;
}

type PreviewProps = {
  companyId:number; permissions:readonly string[]; close:()=>void;
  preview:(rows:unknown[],id:string)=>Promise<void>;
};

export function BatchInput({companyId,permissions,close,preview}:PreviewProps) {
  const [modules,setModules]=useState<BatchModule[]>([]);
  const [index,setIndex]=useState(0);
  const [text,setText]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [loading,setLoading]=useState(true);
  const requestId = useRef("");
  const life = useRef<AbortController|null>(null);
  const options = batchTemplates(permissions,modules);
  const template = options[index];
  const path = "?companyId="+companyId;
  useEffect(()=>{
    const ctrl = new AbortController(); life.current = ctrl;
    request<{modules:BatchModule[]}>(path,ctrl.signal).then(data=>{if(!ctrl.signal.aborted)setModules(data.modules);})
      .catch(()=>{if(!ctrl.signal.aborted)setError("无法获取自定义功能，请重新打开。");})
      .finally(()=>{if(!ctrl.signal.aborted)setLoading(false);});
    return ()=>ctrl.abort();
  },[path]);
  function change(value:string){setText(value);requestId.current="";setError("");}
  async function load(file:File) {
    if(!life.current || busy) return;
    const ext=file.name.split(".").pop()?.toLowerCase();
    if((ext!=="xlsx" && ext!=="csv") || file.size>2*1024*1024) {setError("支持 2 MiB 以内的 XLSX 或 CSV 文件。");return;}
    setBusy(true);
    try {
      const data=await request<{text:string}>(path+"&action=sheet&format="+ext,life.current.signal,file);
      change(data.text);
    } catch(e){setError(e instanceof Error?e.message:"表格读取失败");}
    finally{setBusy(false);}
  }
  async function submit(){
    if (!template || busy) return;
    setError("");setBusy(true);
    try {
      const rows=tableActions(template,text);
      requestId.current ||= crypto.randomUUID();
      await preview(rows,requestId.current);
    } catch(e){setError(e instanceof Error?e.message:"请检查表格内容。");requestId.current="";}
    finally{setBusy(false);}
  }
  const header=template?.columns.map(([,label])=>label).join("\t");
  return <section className={styles.box} data-assistant-unsaved={!!text || busy}>
    <div className={styles.line}><strong>表格批量办理</strong><button type="button" disabled={busy} onClick={close}>返回会话</button></div>
    {loading ? <p>正在读取可用功能…</p> : template ? <>
      <label>办理内容<select aria-label="办理内容" value={index} disabled={busy} onChange={event=>{
        setIndex(Number(event.target.value));requestId.current="";setError("");
      }}>{options.map((option,i)=><option key={option.kind+":"+i} value={i}>{option.label}</option>)}</select></label>
      <p>从 Excel 连表头一起复制，或选择一张工作表。每次最多 200 行。表格由公司服务器解析，不发给模型。</p>
      <div className={styles.hint}>可用列名（可调换顺序）<br/>{header?.split("\t").join(" · ")}</div>
      {template.module?.fields.map(f=>f.options?.length ? <small key={f.key}>{f.label} 可选 {f.options.join("、")}</small> : null)}
      <small>日期写成 2026-01-15。税率可填 13% 或 0.13。</small>
      {template.kind==="orders.create" && <small>确认后生成正式销售订单。客户、商品、日期、数量、含税单价和税率必填。同一订单多行商品请用文字开单。{template.columns.some(([key])=>key==="creditDueDate")?"填写赊销应收到期日会同时登记应收。":""}</small>}
      {template.kind==="products.create" && <small>含有分类行的多级商品表，请在数据迁移中整表预检，避免拆开父级与子级。</small>}
      {template.kind==="products.update" && <small>只填写要改的列，空白保持原值，必须写原因。</small>}
      <div className={styles.line}>
        <button type="button" disabled={busy || !!text} onClick={()=>change(header+"\n")}>填入表头</button>
        <input aria-label="选择 Excel 或 CSV 表格" disabled={busy} type="file" accept=".xlsx,.csv" onChange={event=>{
          const file=event.target.files?.[0]; event.target.value=""; if(file)void load(file);
        }}/>
      </div>
      <textarea aria-label="粘贴表格数据" disabled={busy} value={text} spellCheck={false} placeholder="在此粘贴表头和数据" rows={6}
        onPaste={event=>event.stopPropagation()} onChange={event=>change(event.target.value)}/>
      <div className={styles.line}><small>共 {Math.max(0,text.split(/\r?\n/).filter(l=>l.trim()).length-1)} 行 · 预览不会写入业务数据</small>
        <button type="button" className="primary-btn" disabled={busy || !text.trim()} onClick={()=>void submit()}>{busy?"正在核对…":"检查并预览"}</button></div>
    </> : <p>当前岗位没有可批量办理的业务。</p>}
    {error && <p className={styles.error} role="alert">{error}</p>}
  </section>;
}

export function BatchReview({companyId,taskId,plan,change,disabled}:{
  companyId:number;taskId:string;plan:AiBatchView;change:(value:AiBatchView)=>void;disabled:boolean;
}) {
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [confirmCancel,setConfirmCancel]=useState(false);
  const controller = useRef<AbortController|null>(null);
  const stop = useRef(false);
  useEffect(()=>()=>{stop.current=true;controller.current?.abort();},[]);
  async function run(action:"post"|"cancel",all=false) {
    if(disabled || controller.current)return;
    const ctrl = new AbortController();controller.current=ctrl;
    setConfirmCancel(false);stop.current=false;setBusy(true);setError("");
    let current = plan;
    try {
      do {
        const result=await request<{batch:AiBatchView;replayed:boolean}>("",ctrl.signal,
          {companyId,taskId,revision:current.revision,action});
        if (ctrl.signal.aborted) return;
        const next = result.batch;
        change(next);
        if (result.replayed || next.revision<=current.revision) break;
        current=next;
      } while(all && current.status==="partial" && !stop.current);
    } catch(e) {
      if (!ctrl.signal.aborted) setError((e instanceof Error?e.message:"请求中断")+" 如未收到回执，请刷新后查看。");
    } finally {controller.current=null;setBusy(false);}
  }
  const total=plan.rows.length,active=plan.status==="ready" || plan.status==="partial";
  const nextCount = Math.min(total-plan.completed,plan.size);
  return <section className={styles.box} data-assistant-unsaved={busy}>
    <div className={styles.line}><strong>{plan.status==="done"?"已办完":plan.status==="cancelled"?"已停止":busy?"正在办理":"办理清单"}</strong>
      <span aria-live="polite">已办理 {plan.completed} / {total}</span></div>
    <progress max={total} value={plan.completed} aria-label="办理进度"/>
    <ol className={styles.list}>{plan.rows.map((item,i)=><li key={i}>
      <b>{item.label}</b><div>{item.summary}</div>
      {item.receipt?<strong className={styles.receipt}>{item.receipt}</strong>:<small>{active?"待办理":"已取消"}</small>}
    </li>)}</ol>
    {active && <>
      <small>每批最多 {plan.size} 项。以当前账号办理并记录，遇错回滚本批，已完成的批次保留。</small>
      <div className={styles.buttons}>
        {busy ? <button type="button" onClick={()=>{stop.current=true;}}>本批完成后暂停</button>
        :confirmCancel ? <>
          <span>放弃剩余 {total-plan.completed} 项？</span>
          <button type="button" onClick={()=>void run("cancel")}>确认放弃</button>
          <button type="button" onClick={()=>setConfirmCancel(false)}>返回</button>
        </> : <>
          <button type="button" disabled={disabled} className="primary-btn" onClick={()=>void run("post")}>确认办理 {nextCount} 项</button>
          {nextCount<total-plan.completed && <button type="button" disabled={disabled} onClick={()=>void run("post",true)}>确认连续办理剩余 {total-plan.completed} 项</button>}
          <button type="button" disabled={disabled} onClick={()=>setConfirmCancel(true)}>放弃未办项</button>
        </>}
      </div>
    </>}
    {error && <p className={styles.error} role="alert">{error}</p>}
  </section>;
}
