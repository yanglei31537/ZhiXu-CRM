"use client";

import { useEffect, useImperativeHandle, useState, type Ref } from "react";
import { qty, units, type StockLot } from "../../lib/order-check-model";
import CustomFieldValuesEditor, { customValuesFromForm, useCustomFieldDefinitions } from "./CustomFieldValuesEditor";
import styles from "./OrderCheckPanel.module.css";

type Line = {id:number;productId:number;lineNumber:number;productName:string;productCode:string;quantity:string;unit:string};
type Pick = {lineId:number;lotIndex:number;quantity:string};
type Props = {
  companyId:number;
  quote:{id:number;revision:number;customerId:number;amountIncludingTax:string;lines?:Line[]};
  ref:Ref<(form:HTMLFormElement)=>Record<string,unknown>>;
};
const zero = BigInt(0);
const minimum = (a:bigint,b:bigint) => a<b ? a : b;
const label = (l:StockLot) => l.warehouse + (l.batch ? " / "+l.batch : " / 普通仓");
const errorMessage = (e:unknown) => e instanceof Error ? e.message : "读取失败，请重试";

export function QuoteStockReservation({companyId,quote,ref}:Props) {
  const [lots,setLots] = useState<StockLot[]>();
  const [picks,setPicks] = useState<Pick[]>([]);
  const [accepted,setAccepted] = useState(false);
  const [error,setError] = useState("");
  const [attempt,setAttempt] = useState(0);
  const fields = useCustomFieldDefinitions(companyId,"reservation");
  const lines = quote.lines ?? [];
  useEffect(()=>{
    const controller = new AbortController();
    const body = {companyId,action:"preview",channel:"quotation",customerId:quote.customerId,quotationId:quote.id,
      quotationRevision:quote.revision,amountIncludingTax:quote.amountIncludingTax,
      items:quote.lines?.map(({productId,quantity,unit})=>({productId,quantity,unit}))};
    fetch("/api/growth/orders",{method:"POST",headers:{"Content-Type":"application/json"},cache:"no-store",
      body:JSON.stringify(body),signal:controller.signal}).then(async response=>{
      const value = await response.json();
      if (!response.ok || !Array.isArray(value.stock?.lots)) throw new Error(value.error || "无法读取可用现货，请核对库存查看权限");
      if (!controller.signal.aborted) setLots(value.stock.lots);
    }).catch(e=>{ if (!controller.signal.aborted) setError(errorMessage(e)); });
    return ()=>controller.abort();
  },[companyId,quote.id,quote.revision,quote.customerId,quote.amountIncludingTax,quote.lines,attempt]);

  const needed = new Map(lines.map(line=>[line.id,units(line.quantity)]));
  const free = (lots ?? []).map(l=>units(l.onHand)-units(l.reserved));
  let issue = "";
  for (const pick of picks) {
    if (!/^\d{1,14}(?:\.\d{1,6})?$/.test(pick.quantity) || units(pick.quantity)<=zero) {
      issue = "预占数量须为正数，最多 6 位小数"; continue;
    }
    const n = units(pick.quantity);
    needed.set(pick.lineId,needed.get(pick.lineId)!-n);
    free[pick.lotIndex] -= n;
    if (free[pick.lotIndex]<zero) issue = "同一仓批分配总数超过当前可用量";
    if (needed.get(pick.lineId)!<zero) issue = "同一行分配总数超过报价数量";
  }
  const partial = [...needed.values()].some(n=>n>zero);
  function update(next:Pick[]) { setAccepted(false); setPicks(next); }
  useImperativeHandle(ref,()=>form=>{
    if (!lots || !fields.ready) throw new Error("请先完成库存和预占字段加载");
    if (!picks.length || issue) throw new Error(issue || "请至少选择一条现货分配，或取消一起预占");
    if (partial && !accepted) throw new Error("请确认接受仅预占部分商品");
    return { lines:picks.map(p=>({quotationLineId:p.lineId,warehouseId:lots[p.lotIndex].warehouseId,
      batchNumber:lots[p.lotIndex].batch,quantity:p.quantity})),allowPartial:partial && accepted,
      businessFields:customValuesFromForm(new FormData(form),fields.fields,"reserve_") };
  });
  return <div className={styles.preview}>
    <div className={styles.wrap}>
      <strong className={styles.grow}>分配可用现货</strong>
      <button type="button" disabled={!error && !lots} onClick={()=>{
        update([]); setError(""); setLots(undefined); setAttempt(n=>n+1);
      }}>{picks.length ? "清空分配并刷新" : "刷新现货"}</button>
    </div>
    <small>提交成功前尚未锁货。仅预占选中的现货，不含在途。仓批冲突会撤回整次转单。</small>
    {error && <div className={styles.bad} role="alert">{error}</div>}
    {!lots && !error && <small>正在读取可用现货…</small>}
    {lots && lines.map(line=>{
      const left = needed.get(line.id)!;
      const allocated = picks.filter(p=>p.lineId===line.id);
      const choices = lots.map((lot,index)=>({lot,index})).filter(({lot,index})=>lot.productId===line.productId &&
        free[index]>zero && !allocated.some(p=>p.lotIndex===index));
      return <section key={line.id} className={styles.box}>
        <strong>{line.lineNumber}. {line.productCode} · {line.productName}</strong>
        <small>需要 {qty(units(line.quantity))} {line.unit} · 本次拟锁 {qty(units(line.quantity)-left)} · {left<zero ? "分配超量" : "仍未分配 "+qty(left)}</small>
        {allocated.map(p=><div className={styles.wrap} key={p.lotIndex}>
          <span className={styles.grow}>{label(lots[p.lotIndex])} · 可用 {qty(units(lots[p.lotIndex].onHand)-units(lots[p.lotIndex].reserved))}</span>
          <label>拟锁数量<input value={p.quantity} inputMode="decimal" maxLength={21} onChange={e=>
            update(picks.map(item=>item===p ? {...p,quantity:e.target.value} : item))}/></label>
          <button type="button" onClick={()=>update(picks.filter(item=>item!==p))}>移除</button>
        </div>)}
        {left>zero && (choices.length ? <div className={styles.wrap}><label className={styles.grow}>添加仓库 / 批次
          <select value="" aria-label={`第 ${line.lineNumber} 行选择仓批`} disabled={picks.length>=200}
            onChange={e=>{
              if (!e.target.value) return;
              const index = Number(e.target.value);
              update([...picks,{lineId:line.id,lotIndex:index,quantity:qty(minimum(free[index],left))}]);
            }}>
            <option value="">选择仓批后可改数量</option>
            {choices.map(({lot,index})=><option key={index} value={index}>{label(lot)} · 还可分配 {qty(free[index])}</option>)}
          </select></label></div> : <small>暂无其他可用仓批</small>)}
      </section>;
    })}
    {issue && <div role="alert" className={styles.bad}>{issue}</div>}
    {picks.length>0 && !issue && partial && <label className={styles.check}>
      <input type="checkbox" checked={accepted} onChange={e=>setAccepted(e.target.checked)}/>我确认只预占上述现货，剩余数量尚未锁货
    </label>}
    <CustomFieldValuesEditor {...fields} title="预占自定义字段（所选分配共用）" prefix="reserve_" onRetry={fields.retry}/>
  </div>;
}

type Current = {
  order:{id:number;lines:{id:number;productName:string;remainingQuantity:string;reservedQuantity:string;unit:string}[]};
  stock:{balanceId:number;warehouseName:string;batchNumber:string;lineReservations:{orderItemId:number;remainingQuantity:string}[]}[];
};
export function ConvertedStockStatus({companyId,orderId}:{companyId:number;orderId:number}) {
  const [state,setState] = useState<Current>();
  const [attempt,setAttempt] = useState(0);
  const [error,setError] = useState("");
  useEffect(()=>{
    const controller = new AbortController();
    fetch(`/api/sales-fulfillment?companyId=${companyId}&id=${orderId}`,{cache:"no-store",signal:controller.signal})
      .then(async response=>{
        const value = await response.json();
        if (!response.ok || value.order?.id !== orderId || !value.reservationReady)
          throw new Error(value.error || "当前锁货状态暂不可用");
        if (!controller.signal.aborted) setState(value);
      }).catch(e=>{ if (!controller.signal.aborted) setError(errorMessage(e)); });
    return ()=>controller.abort();
  },[companyId,orderId,attempt]);
  const lines = state?.order.lines.filter(l=>units(l.remainingQuantity)>zero);
  const status = !lines ? "正在读取锁货状态…" : !lines.length ? "已发完" : lines.every(l=>units(l.reservedQuantity)===zero)
    ? "尚未锁货" : lines.every(l=>units(l.reservedQuantity)===units(l.remainingQuantity)) ? "待发数量已锁货" : "部分已锁货";
  return <div className={styles.preview}>
    <div className={styles.wrap}>
      <b className={styles.grow}>{error || status}</b>
      <button type="button" disabled={!state && !error} onClick={()=>{setError("");setState(undefined);setAttempt(n=>n+1);}}>刷新锁货状态</button>
    </div>
    {lines?.map(l=><div key={l.id}>{l.productName} · 待发 {qty(units(l.remainingQuantity))} {l.unit} · 已锁 {qty(units(l.reservedQuantity))}
      {state?.stock.flatMap(b=>b.lineReservations.filter(r=>r.orderItemId===l.id).map(r=>
        <small key={b.balanceId}>{b.warehouseName} {b.batchNumber} · {qty(units(r.remainingQuantity))} {l.unit}</small>))}
    </div>)}
  </div>;
}
