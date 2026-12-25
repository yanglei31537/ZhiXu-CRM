"use client";

import { useEffect, useState } from "react";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import type { GrowthProps, GrowthTarget } from "../../lib/growth-types";
import styles from "./GrowthCenter.module.css";

type Brief = { review?:{count:number;id:number|null}; trial?: { quoteId: number; orderId: number | null; expired: boolean }; items: { title: string; reason: string; action: string; target: GrowthTarget; id: number }[]; more: boolean; pool?: { pendingMail: number; overdueFirstFollow: number } | null };

export default function GrowthPulse({ companyId, onOpen, onTool }: Pick<GrowthProps, "companyId" | "onOpen" | "onTool">) {
  const [data, setData] = useState<Brief>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let last = 0;
    let pending = false;
    const controller = new AbortController();
    async function load() {
      if (pending || (last && Date.now() - last < 60_000) || document.visibilityState === "hidden") return;
      pending = true;
      try {
        const result = await fetch("/api/growth/briefing?companyId=" + companyId, { signal: controller.signal, cache: "no-store", credentials: "same-origin" });
        if (result.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
        if (!result.ok) throw new Error("提醒暂时无法加载");
        const brief = await result.json() as Brief;
        if (!controller.signal.aborted) { setData(brief); setError(""); last = Date.now(); }
      } catch {
        if (!controller.signal.aborted) { setError("提醒暂时无法加载"); setData(undefined); }
      } finally { pending = false; }
    }
    void load();
    const timer = window.setInterval(load, 300_000);
    document.addEventListener("visibilitychange", load);
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [companyId, refresh]);
  const pending = data?.pool?.pendingMail ?? 0;
  const overdue = data?.pool?.overdueFirstFollow ?? 0;
  const review=data?.review;
  const attention=review?.count??0;
  const slots = 3 - Number(attention>0) - Number(pending > 0) - Number(overdue > 0);
  const sample = data?.trial;
  return <><section className={styles.pulse} aria-label="今日经营提醒">
    <div className={styles.lead}>
      <h2>今日关注</h2>
      <button type="button" onClick={() => onTool?.("automation")}>{data && (data.more || data.items.length > slots) ? "全部提醒" : "经营中心"}<ArrowUpRight size={14}/></button>
    </div>
    {error ? <p role="alert">{error}</p> : !data ? <p role="status">正在核对业务记录…</p> :
      data.items.length || pending || overdue || attention ? <div className={styles.briefs}>
        {attention > 0 && <button type="button" onClick={()=>onTool?.("decision",review?.id??undefined)}><b>{attention} 份接单方案待复核</b><span>查看数字员工发现的变化</span></button>}
        {pending > 0 && <button type="button" onClick={() => onTool?.("pool", -1)}><b>{pending} 封来信待认领</b><span>核对客户或转为新线索</span></button>}
        {overdue > 0 && <button type="button" onClick={() => onTool?.("pool", -2)}><b>{overdue} 条首次跟进超时</b><span>分配后 24 小时仍未跟进</span></button>}
        {data.items.slice(0, slots).map((item, i) => <button key={[item.target, item.id, i].join(":")} type="button"
        onClick={() => onOpen?.(item.target, item.id)} title={item.reason + " · " + item.action}>
        <b>{item.title}</b><span>{item.reason}</span>
      </button>)}</div> : <p>当前没有需要处理的经营提醒。<button type="button" onClick={() => onTool?.("automation")}>查看规则</button></p>}
    <button className={styles.reload} type="button" title="刷新经营提醒" aria-label="刷新经营提醒" onClick={() => setRefresh(v => v + 1)}><RefreshCw size={15}/></button>
  </section>
  {sample && <aside className={styles.example} aria-label="示例业务演练">
    <div>
      <span>虚构示例</span><b>青岚包装 · 联合补货</b>
      <p>{sample.orderId ? "已转为销售订单。核对销售预测中的关联订单和净回款，商机仍需单独结案。"
        : sample.expired ? "原报价已过有效期，可查看回执和销售预测。请按当前情况重新制单。"
        : "先核对 580 千克卷膜和 4,000 只自立袋能否按时交货，再确认客户回复。转单后可回这里看结果。"}</p>
    </div>
    <div className={styles.exampleSteps}>
      {review && !sample.orderId && <button type="button" onClick={()=>onTool?.("decision",sample.quoteId)}>比较接单方案</button>}
      <button type="button" onClick={()=>onTool?.("receipts",sample.quoteId)}>查看回签</button>
      {sample.orderId
        ? <button type="button" onClick={()=>onOpen?.("order",sample.orderId!)}>查看销售订单</button>
        : <button type="button" onClick={()=>onOpen?.("quotation",sample.quoteId)}>{sample.expired?"查看原报价":"打开报价试算"}</button>}
      <button type="button" onClick={()=>onTool?.("forecast")}>核对销售预测</button>
    </div>
  </aside>}</>;
}
