"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./OrderItemChangeHistory.module.css";

type Snapshot = Record<string, string | number | null>;
type ItemChange = { key: string; lineNumber: number | null; sourceRowNumber: number | null; sourceDocumentId: string; kind: "changed" | "added" | "removed"; before: Snapshot | null; after: Snapshot | null; changedFields: string[] };
type HistoryPage = { auditId: number; orderId: number; previousRevision: number | null; nextRevision: number | null; total: number; page: number; pageSize: number; changes: ItemChange[] };
type Props = { orderId: number; auditId: number; beforeItemCount?: number; afterItemCount?: number };

const labels: Record<string, string> = {
  productId: "关联商品", productCode: "商品编码", productName: "商品名称", specification: "规格", quantity: "数量", unit: "单位", unitPrice: "含税单价",
  amountExcludingTax: "未税金额", taxAmount: "税额", amountIncludingTax: "含税金额", taxRate: "税率（小数）", lineNumber: "明细行号", sourceDocumentId: "来源文档", sourceRowNumber: "来源行号",
};
const valueText = (value: unknown) => value === null || value === undefined || value === "" ? "—" : String(value);

export default function OrderItemChangeHistory(props: Props) {
  return <HistoryContent key={`${props.orderId}:${props.auditId}`} {...props} />;
}

function HistoryContent({ orderId, auditId, beforeItemCount, afterItemCount }: Props) {
  const [open, setOpen] = useState(false), [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [jump, setJump] = useState("1");
  const [result, setResult] = useState<HistoryPage | null>(null), [error, setError] = useState(""), [loading, setLoading] = useState(false), [retry, setRetry] = useState(0);
  const sequence = useRef(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController(), current = ++sequence.current;
    setLoading(true); setError(""); setResult(null);
    void (async () => {
      try {
        const response = await fetch(`/api/orders/${orderId}/history/${auditId}?page=${page}&pageSize=${pageSize}`, { credentials: "same-origin", cache: "no-store", signal: controller.signal });
        const data = await response.json() as HistoryPage & { error?: string };
        if (!response.ok) throw new Error(data.error || "无法读取商品修改记录");
        if (data.orderId !== orderId || data.auditId !== auditId || data.page !== page || data.pageSize !== pageSize || !Array.isArray(data.changes) || data.changes.length > pageSize || !Number.isSafeInteger(data.total) || data.total < 0) throw new Error("修改记录返回范围不一致，请重试");
        if (controller.signal.aborted || sequence.current !== current) return;
        setResult(data);
      } catch (failure) {
        if (!controller.signal.aborted && sequence.current === current) setError(failure instanceof Error ? failure.message : "无法读取商品修改记录");
      } finally { if (!controller.signal.aborted && sequence.current === current) setLoading(false); }
    })();
    return () => { controller.abort(); ++sequence.current; };
  }, [open, orderId, auditId, page, pageSize, retry]);

  const visible = result?.page === page && result.pageSize === pageSize ? result : null;
  const pages = Math.max(1, Math.ceil((visible?.total ?? 0) / pageSize));
  const validJump = /^\d+$/.test(jump) && Number.isSafeInteger(Number(jump)) && Number(jump) >= 1 && Number(jump) <= pages;
  const go = (next: number) => { if (!visible || loading || !Number.isInteger(next) || next < 1 || next > pages) return; setPage(next); setJump(String(next)); };
  return <section className={styles.history} aria-label="商品明细修改对比" data-workspace-filter>
    <button className="small-btn" type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "收起商品明细修改" : "查看商品明细修改"}</button>
    {beforeItemCount !== undefined && afterItemCount !== undefined && <span className={styles.count}>原 {beforeItemCount} 行 → 修改后 {afterItemCount} 行</span>}
    {open && <>
      {loading && <p role="status">正在读取这次修改的明细…</p>}
      {error && <div className={styles.error} role="alert">{error} <button type="button" className="small-btn" onClick={() => setRetry(value => value + 1)}>重试读取</button></div>}
      {visible && !loading && !error && <>
        <p className={styles.note}>版本 V{visible.previousRevision ?? "—"} → V{visible.nextRevision ?? "—"} · 仅列出变化行，原始完整版本保留。</p>
        <div className={styles.scroll}><table aria-label="商品明细修改前后对比"><thead><tr><th>原明细行 / 商品</th><th>修改字段</th><th>修改前</th><th>修改后</th></tr></thead><tbody>
          {visible.changes.flatMap(change => change.changedFields.map((field, index) => <tr key={`${change.key}:${field}`}>
            {index === 0 && <td rowSpan={change.changedFields.length}><strong>第 {change.lineNumber ?? "—"} 行</strong><small>{valueText(change.after?.productName ?? change.before?.productName)}</small><small>{change.kind === "added" ? "新增明细" : change.kind === "removed" ? "删除明细" : "修改明细"}{change.sourceRowNumber != null ? ` · 来源第 ${change.sourceRowNumber} 行` : ""}</small></td>}
            <td>{labels[field] ?? field}</td><td><del>{valueText(change.before?.[field])}</del></td><td><ins>{valueText(change.after?.[field])}</ins></td>
          </tr>))}
          {visible.total === 0 && <tr><td colSpan={4}>完整快照中未发现商品字段变化。</td></tr>}
        </tbody></table></div>
        <div className={styles.pager} aria-label="商品修改对比分页"><span>共 {visible.total} 个变化行 · 第 {page} / {pages} 页</span><div>
          <select aria-label="商品修改对比每页条数" value={pageSize} onChange={event => { const size = Number(event.target.value); if (![20, 50, 100].includes(size)) return; setPageSize(size); setPage(1); setJump("1"); }}>{[20, 50, 100].map(size => <option key={size} value={size}>{size} 行/页</option>)}</select>
          <button type="button" className="small-btn" disabled={page === 1} onClick={() => go(1)}>首页</button><button type="button" className="small-btn" disabled={page === 1} onClick={() => go(page - 1)}>上一页</button><button type="button" className="small-btn" disabled={page >= pages} onClick={() => go(page + 1)}>下一页</button><button type="button" className="small-btn" disabled={page >= pages} onClick={() => go(pages)}>末页</button>
          <label>前往 <input aria-label="商品修改对比跳转页码" inputMode="numeric" value={jump} onChange={event => setJump(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); if (validJump) go(Number(jump)); } }} /></label><button type="button" className="small-btn" disabled={!validJump} onClick={() => { if (validJump) go(Number(jump)); }}>跳转</button>
        </div></div>
      </>}
    </>}
  </section>;
}
