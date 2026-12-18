"use client";

import { useState, type ReactNode } from "react";
import type { OrderMigrationProvenance } from "../../lib/order-migration-provenance";
import styles from "./OrderMigrationTrace.module.css";

export default function OrderMigrationTrace({ trace }: { trace: OrderMigrationProvenance | null | undefined }) {
  if (!trace) return null;
  // Sibling orders share the group/header but own distinct item source records.
  const itemSource = trace.sourceRows.find(row => row.entityType === "order_item")?.recordId ?? trace.sourceRows[0]?.recordId ?? "empty";
  return <TraceContent key={`${trace.projectId}:${trace.sourceGroupId}:${itemSource}`} trace={trace} />;
}

function TraceRowsTable<T>({ label, summary, rows, headers, renderRow }: { label: string; summary: string; rows: readonly T[]; headers: readonly string[]; renderRow: (row: T) => ReactNode }) {
  const [open, setOpen] = useState(false), [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [jump, setJump] = useState("1");
  const pages = Math.max(1, Math.ceil(rows.length / pageSize)), currentPage = Math.min(page, pages);
  function go(value: number) { if (!Number.isInteger(value) || value < 1 || value > pages) return; setPage(value); setJump(String(value)); }
  const jumpPage = Number(jump), validJump = /^\d+$/.test(jump) && Number.isSafeInteger(jumpPage) && jumpPage >= 1 && jumpPage <= pages;
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} aria-label={label}>
    <summary>{summary}</summary>
    {open && <><div className={styles.scroll}><table aria-label={label}><thead><tr>{headers.map(header => <th key={header}>{header}</th>)}</tr></thead><tbody>
      {rows.slice((currentPage - 1) * pageSize, currentPage * pageSize).map(renderRow)}
      {!rows.length && <tr><td colSpan={headers.length}>暂无记录</td></tr>}
    </tbody></table></div>
      <div className={styles.pager} data-workspace-filter aria-label={`${label}分页`}>
        <span>共 {rows.length} 条 · 第 {currentPage} / {pages} 页</span>
        <div className={styles.pagerActions}>
          <select aria-label={`${label}每页条数`} value={pageSize} onChange={event => { const size = Number(event.target.value); if (![20, 50, 100].includes(size)) return; setPageSize(size); setPage(1); setJump("1"); }}>{[20, 50, 100].map(size => <option key={size} value={size}>{size} 条/页</option>)}</select>
          <button type="button" className="small-btn" disabled={currentPage <= 1} onClick={() => go(1)}>首页</button>
          <button type="button" className="small-btn" disabled={currentPage <= 1} onClick={() => go(currentPage - 1)}>上一页</button>
          <button type="button" className="small-btn" disabled={currentPage >= pages} onClick={() => go(currentPage + 1)}>下一页</button>
          <button type="button" className="small-btn" disabled={currentPage >= pages} onClick={() => go(pages)}>末页</button>
          <label>前往 <input aria-label={`${label}跳转页码`} inputMode="numeric" value={jump} onChange={event => setJump(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); if (validJump) go(jumpPage); } }} /></label>
          <button type="button" className="small-btn" disabled={!validJump} onClick={() => { if (validJump) go(jumpPage); }}>跳转</button>
        </div>
      </div>
    </>}
  </details>;
}

function TraceContent({ trace }: { trace: OrderMigrationProvenance }) {
  return <section className={styles.trace} aria-label="历史原单归档来源">
    <div className={styles.heading}><strong>历史原单归档来源</strong><span>只归档，不重放原发货、开票及收款</span></div>
    <dl className={styles.summary}>
      <div><dt>来源账套 / 系统</dt><dd>{trace.sourceProvider}</dd></div>
      <div><dt>原订单号 / 来源键</dt><dd>{trace.sourceOrderNumber} / {trace.externalOrderKey}</dd></div>
      <div><dt>原业务日期</dt><dd>{trace.businessDate}</dd></div>
      <div><dt>原单归档结构</dt><dd>{trace.originalLineCount} 条明细 → {trace.originalOutputCount} 张归档子单</dd></div>
      <div><dt>原单未税金额 / 税额</dt><dd>¥{trace.originalAmountExcludingTax} / ¥{trace.originalTaxAmount}</dd></div>
      <div><dt>原单含税总额（归档时）</dt><dd>¥{trace.originalAmountIncludingTax}</dd></div>
    </dl>
    <p className={styles.note}>以上为不可变的原单归档记录；下方子单显示当前金额。后续管理员校正会保留修改历史，不会覆盖这里的来源记录。</p>
    <TraceRowsTable label="同一原单子单" summary={`查看同一原单的 ${trace.relatedOrders.length} 张子单`} rows={trace.relatedOrders} headers={["系统单号", "当前采购主体", "当前部门", "当前含税金额"]}
      renderRow={order => <tr key={order.id}><td>{order.orderNumber}</td><td>{order.customerName}</td><td>{order.orgUnitName || "未分配"}</td><td>¥{order.amountIncludingTax}</td></tr>} />
    <TraceRowsTable label="本子单来源记录" summary={`查看本子单的 ${trace.sourceRows.length} 条来源记录`} rows={trace.sourceRows} headers={["原文件", "工作表 / 原行号", "来源明细键", "归档记录版本"]}
      renderRow={row => <tr key={row.recordId}><td>{row.fileName}</td><td>{row.sourceSheet || "未命名工作表"} · 第 {row.sourceRowNumber} 行</td><td>{row.entityType === "order" ? "原单头" : row.externalLineKey}</td><td>#{row.recordId} · v{row.recordRevision}</td></tr>} />
    <small className={styles.hash}>归档组 #{trace.sourceGroupId} · 校验值：{trace.groupFingerprint}</small>
  </section>;
}
