"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { businessToday } from "../../lib/business-date";
import type { WarehouseTask, WarehouseWorkbenchData } from "../../lib/warehouse-workbench-model";
import styles from "./WarehouseOperationsPage.module.css";
import GuardedModalLayer, { notifyWorkspaceFormSaved } from "./GuardedModalLayer";

type Mode = "balances" | "movements" | "shipping" | "receiving";
type Pending = { companyId: number; action: "ship" | "receive"; requestId: string; id: number; revision: number; businessDate: string; warehouseId?: number; lines: Record<string, unknown>[] };
const labels: Record<Mode, string> = { balances: "库存数量", movements: "出入库流水", shipping: "销售发货", receiving: "采购收货" };
const empty = (): WarehouseWorkbenchData => ({ rows: [], movements: [], tasks: [], warehouses: [], total: 0, page: 1, pageSize: 20 });
async function readResponse(response: Response) {
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "读取仓库数据失败");
  return data;
}

export default function WarehouseWorkbench({ companyId, userId, permissions, initialMode }: { companyId: number; userId: number; permissions: string[]; initialMode?: Mode }) {
  const [mode, setMode] = useState<Mode>(initialMode || "balances"), [query, setQuery] = useState(""), [applied, setApplied] = useState(""), [page, setPage] = useState(1);
  const [data, setData] = useState(empty), [loading, setLoading] = useState(true), [reload, setReload] = useState(0), [error, setError] = useState("");
  const [task, setTask] = useState<WarehouseTask | null>(null), [detailLoading, setDetailLoading] = useState(false), [notice, setNotice] = useState("");
  const [quantities, setQuantities] = useState<Record<number, string>>({}), [batches, setBatches] = useState<Record<number, string>>({});
  const [warehouseId, setWarehouseId] = useState(""), [date, setDate] = useState(businessToday), [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null), [storageProblem, setStorageProblem] = useState("");
  const flight = useRef(false), mounted = useRef(true), detailController = useRef<AbortController | null>(null), formRef = useRef<HTMLFormElement>(null);
  const storageKey = `zhixu-warehouse-request:${userId}:${companyId}`;
  const canWrite = permissions.includes("warehouse.write");

  useEffect(() => {
    mounted.current = true; let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const saved = JSON.parse(sessionStorage.getItem(storageKey) || "null");
        if (saved !== null) {
          if (saved.companyId !== companyId || !["ship", "receive"].includes(saved.action) || typeof saved.requestId !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(saved.requestId) || !Number.isSafeInteger(saved.id) || saved.id <= 0 || !Number.isSafeInteger(saved.revision) || saved.revision <= 0 || !Array.isArray(saved.lines) || !saved.lines.length) throw new Error("invalid request marker");
          setPending(saved);
        }
      } catch { setStorageProblem("无法读取上次仓库请求，请先核对业务记录再登记新作业"); }
    });
    return () => { active = false; mounted.current = false; detailController.current?.abort(); };
  }, [storageKey, companyId]);

  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => { if (!controller.signal.aborted) { setLoading(true); setError(""); setData(empty()); setTask(null); } });
    const params = new URLSearchParams({ companyId: String(companyId), mode, q: applied, page: String(page) });
    fetch(`/api/warehouse-workbench?${params}`, { cache: "no-store", signal: controller.signal }).then(readResponse).then(value => {
      if (!controller.signal.aborted) setData(value);
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [companyId, mode, applied, page, reload]);

  async function openTask(item: WarehouseTask) {
    if (!mounted.current || flight.current || pending || storageProblem) return;
    detailController.current?.abort(); const controller = new AbortController(); detailController.current = controller;
    setDetailLoading(true); setError("");
    try {
      const value = await fetch(`/api/warehouse-workbench?companyId=${companyId}&mode=${mode}&id=${item.id}`, { cache: "no-store", signal: controller.signal }).then(readResponse);
      if (!mounted.current || controller.signal.aborted) return;
      setTask(value.task); setQuantities({}); setBatches({}); setWarehouseId(value.task.warehouseId ? String(value.task.warehouseId) : ""); setDate(businessToday());
    } catch (reason) { if (!controller.signal.aborted && mounted.current) setError(reason instanceof Error ? reason.message : "读取任务失败"); }
    finally { if (!controller.signal.aborted && mounted.current) setDetailLoading(false); }
  }

  async function send(input: Pending) {
    if (!mounted.current || flight.current || !canWrite || storageProblem) return;
    const retrying = pending !== null;
    // Persist the exact request before sending; retries always reuse its id and payload.
    try { const marker = JSON.stringify(input); sessionStorage.setItem(storageKey, marker); if (sessionStorage.getItem(storageKey) !== marker) throw new Error("request marker verification failed"); } catch { setError("无法保存请求标识，未发送作业。请启用浏览器会话存储后重试。"); return; }
    flight.current = true; setPending(input); setBusy(true); setError("");
    try {
      const response = await fetch("/api/warehouse-workbench", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal: AbortSignal.timeout(45000) });
      const value = await response.json();
      if (!response.ok) {
        // Server validation failures are definite; transport and server failures remain uncertain.
        if (!retrying && response.status < 500 && ![408, 429].includes(response.status)) { sessionStorage.removeItem(storageKey); if (mounted.current) setPending(null); }
        throw new Error(value.error || "登记失败，请重试核对原请求");
      }
      if (value.ok !== true || value.task?.id !== input.id) throw new Error("回执不完整，请重试核对原请求");
      sessionStorage.removeItem(storageKey);
      if (!mounted.current) return;
      if (formRef.current) notifyWorkspaceFormSaved(formRef.current);
      setPending(null); setTask(null); setNotice(value.replayed ? "已核对原请求，作业已登记，没有重复处理。" : "仓库作业已登记，库存已更新。"); setReload(v => v + 1);
    } catch (reason) { if (mounted.current) setError(reason instanceof Error ? reason.message : "结果尚未确认，请重试核对原请求"); }
    finally { flight.current = false; if (mounted.current) setBusy(false); }
  }

  function submit(event: FormEvent) {
    event.preventDefault(); if (!task || !canWrite || pending || flight.current) return;
    const lines = (task.lines ?? []).filter(line => quantities[line.id]?.trim() && Number(quantities[line.id]) > 0).map(line => ({ [mode === "shipping" ? "orderItemId" : "purchaseOrderLineId"]: line.id, quantity: quantities[line.id], batchNumber: batches[line.id] || "" }));
    if (!lines.length) { setError("请填写至少一行作业数量"); return; }
    void send({ companyId, action: mode === "shipping" ? "ship" : "receive", requestId: crypto.randomUUID(), id: task.id, revision: task.revision, businessDate: date, ...(mode === "shipping" ? { warehouseId: Number(warehouseId) } : {}), lines });
  }

  const tabsDisabled = busy || Boolean(pending) || detailLoading || Boolean(storageProblem);
  return <section className={`panel ${styles.page}`}><div className="panel-title"><div><span className="eyebrow">仓库岗位</span><h2>{initialMode === "shipping" ? "销售发货" : initialMode === "receiving" ? "采购收货" : "库存管理"}</h2></div><button type="button" className="secondary-btn" disabled={loading || tabsDisabled} onClick={() => setReload(v => v + 1)}>刷新</button></div>
    <div className="button-row">{(initialMode === "shipping" || initialMode === "receiving" ? [] : initialMode ? ["balances", "movements"] as Mode[] : Object.keys(labels) as Mode[]).map(key => <button type="button" key={key} className={mode === key ? "primary-btn" : "secondary-btn"} disabled={tabsDisabled} onClick={() => { setMode(key); setPage(1); setNotice(""); }}>{labels[key]}</button>)}</div>
    <form className={styles.toolbar} onSubmit={event => { event.preventDefault(); if (tabsDisabled) return; setApplied(query); setPage(1); }}><label>搜索商品或单号 <input placeholder="输入商品名称或单据号" value={query} maxLength={120} onChange={event => setQuery(event.target.value)} /></label><button className="secondary-btn" disabled={tabsDisabled}>查询</button></form>
    {storageProblem && <p className="form-error" role="alert">{storageProblem}</p>}
    {notice && <p role="status">{notice}</p>}{error && <p className="form-error" role="alert">{error}</p>}
    {pending && <div className="permission-note"><span>有一笔作业等待核对，核对完成后才能登记新作业。<button type="button" className="secondary-btn" disabled={busy || !canWrite} onClick={() => void send(pending)}>{busy ? "正在核对…" : "重试核对原请求"}</button></span></div>}
    {loading ? <p role="status">正在读取仓库数据…</p> : <div className="data-table-wrap"><table className="data-table">
      <thead>{mode === "balances" ? <tr><th>商品编码 / 名称</th><th>仓库 / 批次</th><th>单位</th><th>现存数量</th><th>预占数量</th><th>可用数量</th></tr> : mode === "movements" ? <tr><th>单据号 / 日期</th><th>商品</th><th>仓库 / 批次</th><th>数量变化</th><th>类型</th></tr> : <tr><th>单据号 / 日期</th><th>{mode === "shipping" ? "收货客户" : "供货供应商"}</th><th>仓库</th><th>剩余数量</th><th>操作</th></tr>}</thead>
      <tbody>{mode === "balances" ? data.rows.map(row => <tr key={row.id}><td>{row.productCode}<small className="block-small">{row.productName}</small></td><td>{row.warehouseName} / {row.batchNumber || "无批次"}</td><td>{row.unit}</td><td>{row.quantityOnHand}</td><td>{row.quantityReserved}</td><td>{row.availableQuantity}</td></tr>) : mode === "movements" ? data.movements.map(row => <tr key={row.id}><td>{row.documentNumber}<small className="block-small">{row.businessDate}</small></td><td>{row.productCode} · {row.productName}</td><td>{row.warehouseName} / {row.batchNumber || "无批次"}</td><td>{row.quantityDelta}</td><td>{row.movementType}</td></tr>) : data.tasks.map(row => <tr key={row.id}><td>{row.orderNumber}<small className="block-small">{row.orderDate}</small></td><td>{row.partnerName}</td><td>{row.warehouseName || "发货时选择"}</td><td>{row.remainingQuantity}</td><td><button type="button" className="secondary-btn" disabled={tabsDisabled || Number(row.remainingQuantity) <= 0} onClick={() => void openTask(row)}>{canWrite ? "登记作业" : "查看明细"}</button></td></tr>)}</tbody>
    </table>{!(data.rows.length || data.movements.length || data.tasks.length) && <p className="empty-queue">没有符合条件的记录</p>}</div>}
    <div className="table-toolbar"><span>共 {data.total} 条 · 第 {page} 页</span><div className="button-row"><button type="button" className="secondary-btn" disabled={page <= 1 || loading || tabsDisabled} onClick={() => setPage(v => v - 1)}>上一页</button><button type="button" className="secondary-btn" disabled={page * data.pageSize >= data.total || loading || tabsDisabled} onClick={() => setPage(v => v + 1)}>下一页</button></div></div>
    {task && <GuardedModalLayer busy={busy || Boolean(pending)} onClose={() => setTask(null)} className="modal-layer"><button type="button" className="modal-backdrop" disabled={busy || Boolean(pending)} onClick={() => setTask(null)} aria-label="关闭仓库作业" /><form ref={formRef} className="modal-card modal-wide" onSubmit={submit}><div className="panel-title"><h2>{labels[mode]} · {task.orderNumber}</h2><button type="button" className="secondary-btn" disabled={busy || Boolean(pending)} onClick={() => setTask(null)}>关闭</button></div><fieldset className="settings-fieldset" disabled={busy || Boolean(pending) || !canWrite}><div className="form-grid"><label>业务日期<input type="date" required value={date} max={businessToday()} onChange={event => setDate(event.target.value)} /></label>{mode === "shipping" ? <label>发货仓库<select required value={warehouseId} onChange={event => setWarehouseId(event.target.value)}><option value="">请选择仓库</option>{data.warehouses.map(w => <option key={w.id} value={w.id}>{w.code} · {w.name}{w.batchManaged ? "（需批次）" : ""}</option>)}</select></label> : <p>收货仓库：{task.warehouseName}</p>}</div><div className="data-table-wrap"><table className="data-table"><thead><tr><th>商品</th><th>单位</th><th>剩余数量</th><th>本次数量</th><th>批次</th></tr></thead><tbody>{task.lines?.map(line => <tr key={line.id}><td>{line.productCode} · {line.productName}{line.productId === null && <small className="form-error">请业务人员先关联库存商品</small>}</td><td>{line.unit}</td><td>{line.remainingQuantity}</td><td><input aria-label={`${line.productName}本次数量`} inputMode="decimal" type="number" min="0" step="0.0001" max={line.remainingQuantity} disabled={Number(line.remainingQuantity) <= 0 || line.productId === null} value={quantities[line.id] || ""} onChange={event => setQuantities(v => ({ ...v, [line.id]: event.target.value }))} /></td><td><input aria-label={`${line.productName}批次`} maxLength={100} value={batches[line.id] || ""} onChange={event => setBatches(v => ({ ...v, [line.id]: event.target.value }))} /></td></tr>)}</tbody></table></div></fieldset>{error && <p className="form-error" role="alert">{error}</p>}<div className="review-actions">{pending ? <button type="button" className="primary-btn" disabled={busy || !canWrite} onClick={() => void send(pending)}>重试核对原请求</button> : canWrite && <button className="primary-btn" disabled={busy}>确认{mode === "shipping" ? "发货" : "收货"}</button>}</div></form></GuardedModalLayer>}
  </section>;
}
