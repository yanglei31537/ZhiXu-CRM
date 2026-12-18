"use client";

import { useEffect, useState } from "react";
import { ArrowRight, Boxes, ClipboardList, PackageCheck, RefreshCw, Send } from "lucide-react";
import type { WarehouseWorkbenchData } from "../../lib/warehouse-workbench-model";
import styles from "./WarehouseDashboard.module.css";

type Target = "dashboard" | "inventory" | "warehouse-locations" | "inventory-stocktakes" | "inventory-transfers" | "inventory-documents" | "purchase-receipts" | "sales-fulfillment";
type State = { stock: WarehouseWorkbenchData; shipping: WarehouseWorkbenchData; receiving: WarehouseWorkbenchData };
export default function WarehouseDashboard({ companyId, navigate }: { companyId: number; navigate: (target: Target) => void }) {
  const [data, setData] = useState<State | null>(null), [error, setError] = useState(""), [reload, setReload] = useState(0), [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => { if (!controller.signal.aborted) { setLoading(true); setError(""); setData(null); } });
    const read = async (mode: string) => { const response = await fetch(`/api/warehouse-workbench?companyId=${companyId}&mode=${mode}&pageSize=20`, { cache: "no-store", signal: controller.signal }); const value = await response.json(); if (!response.ok) throw new Error(value.error || "读取仓库任务失败"); return value as WarehouseWorkbenchData; };
    Promise.all([read("balances"), read("shipping"), read("receiving")]).then(([stock, shipping, receiving]) => { if (!controller.signal.aborted) setData({ stock, shipping, receiving }); }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [companyId, reload]);
  return <div className={styles.dashboard}>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="metrics-grid workbench-metrics">{[{ title: "启用仓库", value: data?.stock.warehouses.length, target: "inventory", icon: Boxes, tone: "blue", foot: "可查看库存数量" }, { title: "库存记录", value: data?.stock.total, target: "inventory", icon: PackageCheck, tone: "green", foot: "按权限显示数量" }, { title: "待收货采购单", value: data?.receiving.total, target: "purchase-receipts", icon: ClipboardList, tone: "amber", foot: "可登记的采购任务" }, { title: "待发货销售单", value: data?.shipping.total, target: "sales-fulfillment", icon: Send, tone: "blue", foot: "可登记的销售任务" }].map(item => { const Icon = item.icon; return <button type="button" key={item.title} className={`metric-card ${styles.metric}`} onClick={() => navigate(item.target as Target)}><div className="metric-top"><span>{item.title}</span><span className={`metric-icon ${item.tone}`}><Icon size={18} /></span></div><strong>{loading ? "…" : item.value ?? 0}</strong><div className="metric-foot neutral">{item.foot}</div></button>; })}</div>
    <div className={styles.queues}>{(["receiving", "shipping"] as const).map(kind => <section className="panel" key={kind}><div className="panel-title"><h2>{kind === "receiving" ? "待收货任务" : "待发货任务"}</h2><button type="button" className="secondary-btn" title="刷新任务" aria-label="刷新仓库任务" disabled={loading} onClick={() => setReload(value => value + 1)}><RefreshCw size={15} /></button><button className="text-btn" onClick={() => navigate(kind === "receiving" ? "purchase-receipts" : "sales-fulfillment")}>全部任务 <ArrowRight size={15} /></button></div>{loading ? <p role="status">正在读取任务…</p> : error ? <p>任务读取失败，请刷新重试。</p> : !data?.[kind].tasks.length ? <p className={styles.empty}>当前公司暂无待处理任务</p> : <><div className="data-table-wrap"><table className="data-table"><thead><tr><th>单号 / 往来单位</th><th>剩余数量</th><th>操作</th></tr></thead><tbody>{data[kind].tasks.slice(0, 5).map(task => <tr key={task.id}><td>{task.orderNumber}<small className="block-small">{task.partnerName}</small></td><td>{task.remainingQuantity}</td><td><button className="secondary-btn" onClick={() => navigate(kind === "receiving" ? "purchase-receipts" : "sales-fulfillment")}>去处理</button></td></tr>)}</tbody></table></div><small>显示最近 5 条任务，更多请进入全部任务。</small></>}</section>)}</div>
  </div>;
}
