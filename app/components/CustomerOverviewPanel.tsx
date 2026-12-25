"use client";

import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CustomerOverview, CustomerOverviewItem, CustomerOverviewSection, CustomerOverviewTarget } from "../../lib/customer-overview-types";
import styles from "./CustomerOverviewPanel.module.css";

type Props = { companyId: number; customerId: number; onNavigate?: (target: CustomerOverviewTarget) => void };
type Tab = "crm" | "sales" | "finance";
const GROUPS: Record<Tab, string[]> = { crm: ["contacts", "opportunities", "tasks", "activities"], sales: ["quotations", "orders", "fulfillment", "shipments", "returns"], finance: ["bills", "payments"] };
const money = (value: string) => { const [whole, fraction = ""] = (value || "0").split("."); return `¥${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction.padEnd(2, "0")}`; };
function Metric({ label, value }: { label: string; value: string | number | undefined }) { return <div className={styles.metric}><span>{label}</span><strong>{value}</strong></div>; }
function RecordContent({ item }: { item: CustomerOverviewItem }) { return <><div className={styles.itemTitle}><strong>{item.title}</strong>{item.status && <span>{item.status}</span>}</div><div className={styles.itemMeta}>{item.sourceName && <span>来源 · {item.sourceName}</span>}{item.date && <span>{item.date}</span>}{item.owner && <span>{item.owner}</span>}{item.amount != null && <b>{money(item.amount)}</b>}</div>{item.description && <p>{item.description}</p>}</>; }
function Section({ section, aliases, onNavigate }: { section: CustomerOverviewSection; aliases: CustomerOverview["aliases"]; onNavigate?: Props["onNavigate"] }) {
  return <section className={styles.section}><header className={styles.sectionHeader}><h4>{section.title}<small>共 {section.total} 条</small></h4>{onNavigate && <button type="button" onClick={() => onNavigate(section.target)}>{aliases.length ? "查看主档" : "进入模块"}</button>}</header>
    {onNavigate && aliases.length > 0 && <details className={styles.note}><summary>按原档案查阅</summary>{aliases.map(alias => <button type="button" className={styles.item} key={alias.id} onClick={() => onNavigate({ ...section.target, customerId: alias.id })}>{alias.name} · {alias.code}</button>)}</details>}
    {section.items.length ? section.items.map(item => onNavigate ? <button type="button" className={styles.item} key={item.id} onClick={() => onNavigate(item.target)}><RecordContent item={item} /></button> : <div className={styles.item} key={item.id}><RecordContent item={item} /></div>) : <p className={styles.empty}>暂无记录</p>}
    {section.hasMore && <p className={styles.empty}>这里只展示前 {section.limit} 条；其余记录请进入对应模块查看。</p>}
  </section>;
}

/** Safe to embed inside the existing customer edit form: no nested forms and all buttons are non-submit. */
export default function CustomerOverviewPanel({ companyId, customerId, onNavigate }: Props) {
  const [state, setState] = useState<CustomerOverview | null>(null), [error, setError] = useState(""), [loading, setLoading] = useState(false), [tab, setTab] = useState<Tab>("crm"), [limit, setLimit] = useState(5);
  const sequence = useRef(0);
  const load = useCallback(async () => {
    const id = ++sequence.current; setLoading(true); setError("");
    try {
      const response = await fetch(`/api/customers/${customerId}/overview?companyId=${companyId}&limit=${limit}`, { credentials: "same-origin", cache: "no-store" });
      const data = await response.json(); if (!response.ok) throw new Error(data.error || "客户业务概览加载失败"); if (id === sequence.current) setState(data);
    } catch (failure) { if (id === sequence.current) setError(failure instanceof Error ? failure.message : "客户业务概览加载失败"); }
    finally { if (id === sequence.current) setLoading(false); }
  }, [companyId, customerId, limit]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => clearTimeout(timer); }, [load]);
  const data = state?.customer.companyId === companyId && state.customer.id === customerId ? state : null;
  const activeTab = data?.permissions[tab] ? tab : data?.permissions.crm ? "crm" : data?.permissions.sales ? "sales" : null, summary = data?.summary;
  return <section className={styles.panel} aria-label="客户全业务概览"><div className={styles.heading}><div><h3>客户业务全览</h3><small>{data ? `更新于 ${new Date(data.asOf).toLocaleString("zh-CN")}` : "联系人、商机、订单及账款"}</small></div><div className={styles.tools} data-workspace-filter><select aria-label="各类记录展示条数" value={limit} onChange={event => setLimit(Number(event.target.value))}>{[5, 10, 20].map(value => <option key={value} value={value}>每类 {value} 条</option>)}</select><button type="button" className="secondary-btn" disabled={loading} onClick={() => void load()}><RefreshCw size={14} />刷新</button></div></div>
    {error && <p className="form-error" role="alert">{error}</p>}{loading && !data && <p className={styles.empty}>正在读取客户关联业务...</p>}
    {data && summary && <>
    {data.mergedInto && <p className={styles.note}>本档案已归入「{data.mergedInto.name} · {data.mergedInto.code}」。这里仅列原档案历史，新业务请选主档。</p>}
    {data.aliases.length > 0 && <details className={styles.note}><summary>已合计主档及 {data.aliases.length} 个来源档案，历史单据归属不变</summary>
      {data.aliases.map(alias => <div key={alias.id}>{alias.name} · {alias.code}</div>)}</details>}
    <div className={styles.metrics}>{data.permissions.crm && <><Metric label="有效联系人" value={summary.contactCount} /><Metric label="未结束商机" value={summary.activeOpportunityCount} /><Metric label="未完成待办" value={summary.openTaskCount} /><Metric label="逾期待办" value={summary.overdueTaskCount} /></>}{summary.sales && <><Metric label="已确认订单数" value={summary.sales.confirmedOrderCount} /><Metric label="已确认订单额（含税）" value={money(summary.sales.confirmedOrderAmount)} /></>}{summary.finance && <><Metric label="已确认账款待收" value={money(summary.finance.outstanding)} /><Metric label="账款净收款" value={money(summary.finance.netCollected)} /></>}</div>
    <nav className={styles.tabs} aria-label="客户业务分类">{([ ["crm", "关系与跟进"], ["sales", "报价与销售履约"], ["finance", "应收与收退款"] ] as const).filter(([key]) => data.permissions[key]).map(([key, label]) => <button type="button" className={activeTab === key ? styles.active : ""} key={key} onClick={() => setTab(key)}>{label}</button>)}</nav>
    {activeTab === "crm" && <p className={styles.note}>未结束商机预计金额 {money(summary.expectedOpportunityAmount ?? "0")}。商机与报价金额不计入已确认订单额。</p>}
    {activeTab === "sales" && <><p className={styles.note}>已确认订单额仅统计已入库、已完成订单，排除待审核与作废；这是订单口径，不代表收入确认或实收款。待审核 {summary.sales?.pendingOrderCount ?? 0} 笔，已作废 {summary.sales?.cancelledOrderCount ?? 0} 笔。</p>{summary.inventory && <p className={styles.note}>累计发货 {summary.inventory.shipmentCount} 笔，销售退货 {summary.inventory.returnCount} 笔，退货含税金额 {money(summary.inventory.returnAmount)}。发货进度为历史累计，退货单单独列示。</p>}</>}
    {activeTab === "finance" && summary.finance && <><div className={styles.metrics}><Metric label="确认应收原额" value={money(summary.finance.grossReceivable)} /><Metric label="已分配退货抵扣" value={money(summary.finance.allocatedCredit)} /><Metric label="净应收" value={money(summary.finance.netReceivable)} /><Metric label="净收款（含冲销/退款）" value={money(summary.finance.netCollected)} /><Metric label="待收款" value={money(summary.finance.outstanding)} /><Metric label="逾期待收" value={money(summary.finance.overdue)} /><Metric label="应退客户款" value={money(summary.finance.refundDue)} /><Metric label="尚未分配退货贷项" value={money(summary.finance.unallocatedReturnCredit)} /></div><p className={styles.note}>账款金额仅来自已建立的有效应收账单；未建账订单不冒充已确认应收。流水为系统登记，不代表系统已操作银行。</p></>}
    <div className={styles.sections}>{activeTab && GROUPS[activeTab].filter(key => data.sections[key]).map(key => <Section key={key} section={data.sections[key]} aliases={data.aliases} onNavigate={onNavigate} />)}</div>
    {(!data.permissions.crm || !data.permissions.quotations || !data.permissions.sales || !data.permissions.inventory || !data.permissions.finance) && <p className={`${styles.note} ${styles.warning}`}>按当前账号权限隐藏：{[!data.permissions.crm ? "联系人和跟进" : "", !data.permissions.quotations ? "报价" : "", !data.permissions.sales ? "订单" : "", !data.permissions.inventory ? "履约与退货" : "", !data.permissions.finance ? "应收与资金流水" : ""].filter(Boolean).join("、")}。</p>}</>}
  </section>;
}
