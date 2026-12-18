"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, RefreshCw, Search, X } from "lucide-react";
import GuardedModalLayer, { notifyWorkspaceFormSaved } from "./GuardedModalLayer";
import ConfigurableDataTable, { type TableColumn } from "./ConfigurableDataTable";
import type { HistoricalMigrationIssue as Issue, HistoricalOutput as ArchivedOrder, HistoricalMigrationGroup as Group, HistoricalMigrationListing as Preview, HistoricalCommitResult as CommitResult } from "../../lib/historical-order-migration-input";
import styles from "./HistoricalOrderMigrationPanel.module.css";

type CommitContext = { projectRevision: number; groups: Group[]; currency: "CNY"; priceBasis: "tax_inclusive" };
type Props = { companyId: number; projectId: string; permissions: string[]; sourceFiles?: Array<{ id: string; originalName: string }>; refreshToken?: number; onOpenOrder?: (id: number) => void; onOpenRecord?: (id: number) => void; onChanged?: () => void | Promise<void> };
const stateLabels = { ready: "可整单归档", blocked: "需核对修正", committed: "已归档" };
const amount = (value?: string) => value === "" || value == null ? "—" : `¥${value}`;
const issueText = (issue: Issue) => `${issue.recordId ? `记录 #${issue.recordId}：` : ""}${issue.message}`;
function ordersUrl(projectId: string, companyId: number, params: Record<string, string | number> = {}) {
  const query = new URLSearchParams({ companyId: String(companyId) });
  for (const [key, value] of Object.entries(params)) if (value !== "") query.set(key, String(value));
  return `/api/migrations/projects/${encodeURIComponent(projectId)}/orders?${query}`;
}
class RequestError extends Error { constructor(message: string, readonly status: number, readonly issues: Issue[] = []) { super(message); } }
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const body = await response.json().catch(() => { if (response.ok) throw new Error("服务器响应不完整，尚不能确认处理结果"); return {}; });
  if (!response.ok) throw new RequestError(typeof body?.error === "string" ? body.error : `请求失败（${response.status}）`, response.status, Array.isArray(body?.detail?.issues) ? body.detail.issues : []);
  return body as T;
}
function checkedPreview(data: Preview) {
  if (!data || !Number.isSafeInteger(data.projectRevision) || !Array.isArray(data.groups) || !Array.isArray(data.issues) || !data.counts || !data.pagination || !data.capabilities || data.capabilities.mode !== "archive_only"
    || !Number.isSafeInteger(data.capabilities.maxCommitGroups) || data.capabilities.maxCommitGroups < 1
    || data.groups.some(group => !group || typeof group.externalOrderKey !== "string" || !["ready", "blocked", "committed"].includes(group.state) || !Array.isArray(group.issues) || !Array.isArray(group.partitions) || !Array.isArray(group.sourceRecords) || !Array.isArray(group.lines))) throw new Error("历史订单预览响应不完整，请刷新核对");
  return data;
}
function usePreview(url: string, refreshToken = 0) {
  const [state, setState] = useState<{ url: string; data: Preview | null; error: string; loading: boolean }>({ url: "", data: null, error: "", loading: true });
  const pending = useRef<{ sequence: number; controller: AbortController | null }>({ sequence: 0, controller: null }), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const reload = useCallback(async () => {
    const sequence = ++pending.current.sequence; pending.current.controller?.abort();
    const abort = new AbortController(); pending.current.controller = abort;
    setState(previous => ({ url, data: previous.url === url ? previous.data : null, error: "", loading: true }));
    try {
      const data = checkedPreview(await request<Preview>(url, { signal: abort.signal }));
      if (active.current && !abort.signal.aborted && sequence === pending.current.sequence) setState({ url, data, error: "", loading: false });
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "预览读取失败";
      if (active.current && !abort.signal.aborted && sequence === pending.current.sequence) { setState(previous => ({ url, data: previous.url === url ? previous.data : null, error, loading: false })); return error; }
    }
  }, [url]);
  useEffect(() => { const requests = pending, timer = window.setTimeout(() => void reload(), 0); return () => { clearTimeout(timer); requests.current.sequence++; requests.current.controller?.abort(); }; }, [reload, refreshToken]);
  return { data: state.url === url ? state.data : null, error: state.url === url ? state.error : "", loading: state.url !== url || state.loading, reload };
}
function useRowsPage<T>(items: readonly T[]) {
  const [requestedPage, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [jump, setJump] = useState("1");
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize)), page = Math.min(requestedPage, totalPages);
  const jumpValue = requestedPage === page ? jump : String(page);
  const target = /^\d+$/.test(jumpValue) ? Number(jumpValue) : NaN;
  const canJump = Number.isSafeInteger(target) && target >= 1 && target <= totalPages;
  const go = (next: number) => { if (Number.isSafeInteger(next) && next >= 1 && next <= totalPages) { setPage(next); setJump(String(next)); } };
  return { rows: items.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: items.length, totalPages, jump: jumpValue, canJump, setJump, go,
    jumpToPage: () => { if (canJump) go(target); },
    resize: (value: string) => { const size = Number(value); if ([20, 50, 100].includes(size)) { setPageSize(size); setPage(1); setJump("1"); } },
  };
}
function RowsPager({ label, paging }: { label: string; paging: ReturnType<typeof useRowsPage> }) {
  return <div className={styles.pagination} data-workspace-filter aria-label={`${label}分页`}><span>共 {paging.total} 条 · 第 {paging.page} / {paging.totalPages} 页</span><div>
    <select aria-label={`${label}每页条数`} value={paging.pageSize} onChange={event => paging.resize(event.target.value)}>{[20, 50, 100].map(size => <option key={size} value={size}>{size} 条/页</option>)}</select>
    <button type="button" className="small-btn" disabled={!paging.total || paging.page === 1} onClick={() => paging.go(1)}>首页</button>
    <button type="button" className="small-btn" disabled={!paging.total || paging.page === 1} onClick={() => paging.go(paging.page - 1)}>上一页</button>
    <button type="button" className="small-btn" disabled={!paging.total || paging.page === paging.totalPages} onClick={() => paging.go(paging.page + 1)}>下一页</button>
    <button type="button" className="small-btn" disabled={!paging.total || paging.page === paging.totalPages} onClick={() => paging.go(paging.totalPages)}>末页</button>
    <input aria-label={`${label}跳转页码`} inputMode="numeric" value={paging.jump} onChange={event => paging.setJump(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); paging.jumpToPage(); } }} />
    <button type="button" className="small-btn" disabled={!paging.total || !paging.canJump} onClick={paging.jumpToPage}>跳转</button>
  </div></div>;
}
function Issues({ issues, onOpenRecord, label = "校验问题" }: { issues: Issue[]; onOpenRecord?: (id: number) => void; label?: string }) {
  const paging = useRowsPage(issues);
  return issues.length ? <section aria-label={label}><ul className={styles.issues}>{paging.rows.map((issue, index) => <li key={`${issue.code}:${issue.recordId ?? "group"}:${index}`}>{issueText(issue)}{issue.recordId && onOpenRecord && <button type="button" className={styles.link} onClick={() => onOpenRecord(issue.recordId!)}>查看来源行</button>}</li>)}</ul><RowsPager label={label} paging={paging} /></section> : null;
}
function Dialog({ title, busy = false, onClose, children }: { title: string; busy?: boolean; onClose: () => void; children: ReactNode }) {
  return <GuardedModalLayer role="dialog" aria-modal="true" aria-label={title} className="modal-layer" busy={busy} onClose={onClose}><button type="button" data-dialog-dismiss className="modal-backdrop" aria-label="关闭" disabled={busy} onClick={onClose} /><div className={`modal-card ${styles.modal}`} tabIndex={-1}><div className="panel-title"><h2>{title}</h2><button type="button" data-dialog-dismiss className="icon-only" aria-label="关闭" disabled={busy} onClick={onClose}><X size={18} /></button></div>{children}</div></GuardedModalLayer>;
}
function ResultOrders({ orders, onOpenOrder, label = "已归档订单" }: { orders: ArchivedOrder[]; onOpenOrder?: (id: number) => void; label?: string }) {
  const paging = useRowsPage(orders);
  return <section aria-label={label}><div className={styles.orderResults}>{paging.rows.map(order => <div key={order.id}>{onOpenOrder ? <button type="button" className={styles.link} onClick={() => onOpenOrder(order.id)}>{order.orderNumber}</button> : <strong>{order.orderNumber}</strong>}<span>{amount(order.amountIncludingTax)}</span><small>客户 #{order.customerId} · 部门 {order.orgUnitId ?? "未指定"} · 税率 {order.taxRate}</small></div>)}</div><RowsPager label={label} paging={paging} /></section>;
}
function GroupDetails({ companyId, projectId, externalOrderKey, currency, priceBasis, sourceFiles, onClose, onOpenOrder, onOpenRecord }: Pick<Props, "companyId" | "projectId" | "sourceFiles" | "onOpenOrder" | "onOpenRecord"> & { externalOrderKey: string; currency: string; priceBasis: string; onClose: () => void }) {
  const preview = usePreview(ordersUrl(projectId, companyId, { externalOrderKey, currency, priceBasis }));
  const group = preview.data?.groups.find(item => item.externalOrderKey === externalOrderKey);
  const partitions = useRowsPage(group?.partitions ?? []), lines = useRowsPage(group?.lines ?? []), sources = useRowsPage(group?.sourceRecords ?? []);
  const openRecord = onOpenRecord ? (id: number) => { onClose(); onOpenRecord(id); } : undefined;
  const openOrder = onOpenOrder ? (id: number) => { onClose(); onOpenOrder(id); } : undefined;
  return <Dialog title={`原单核对 · ${externalOrderKey}`} onClose={onClose}><div className={styles.body}>
    {preview.loading && <p role="status">正在读取整单与来源明细…</p>}{preview.error && <div className={styles.error} role="alert">{preview.error}<button type="button" className="small-btn" disabled={preview.loading} onClick={() => void preview.reload()}>重新读取</button></div>}
    {preview.data && <Issues issues={preview.data.issues} onOpenRecord={openRecord} label="项目校验问题" />}
    {group && <><div className={styles.summary}><div><span>原订单号</span><strong>{group.sourceOrderNumber || "未填写"}</strong></div><div><span>原业务日期</span><strong>{group.businessDate || "待修正"}</strong></div><div><span>来源原单键</span><strong>{group.externalOrderKey}</strong></div><div><span>商品明细 / 表头记录</span><strong>{group.lineCount} / {group.headerCount}</strong></div><div><span>原含税金额</span><strong>{amount(group.amountIncludingTax)}</strong></div><div><span>处理状态</span><strong>{stateLabels[group.state]}</strong></div></div>
      {group.committed && <section className={styles.result}><strong>已归档订单</strong><ResultOrders orders={group.committed.orders} onOpenOrder={openOrder} /></section>}
      <Issues issues={group.issues} onOpenRecord={openRecord} label="原单校验问题" /><p className={styles.notice}>以下为已上传来源行。仅分页显示，完整性校验仍按全部记录进行。即使校验通过，也不代表系统能证明原系统没有漏导；归档前须核对原单明细总数及金额。</p>
      <h3>客户 / 部门 / 税率拆分预览（{group.partitions.length} 张归档单）</h3><div className="data-table-wrap"><table aria-label="归档拆分预览" className={`data-table ${styles.table}`}><thead><tr><th>客户</th><th>采购部门</th><th>税率（小数）</th><th>明细行数</th><th>未税金额</th><th>税额</th><th>含税金额</th></tr></thead><tbody>{partitions.rows.map(part => <tr key={part.partitionKey}><td>{part.customerName}<small>客户 #{part.customerId}</small></td><td>{part.orgUnitName || "未指定"}</td><td>{part.taxRate}</td><td>{part.lineCount}</td><td>{amount(part.amountExcludingTax)}</td><td>{amount(part.taxAmount)}</td><td>{amount(part.amountIncludingTax)}</td></tr>)}</tbody></table></div><RowsPager label="归档拆分预览" paging={partitions} />
      <h3>原单商品明细</h3>{!group.includesLines ? <p className={styles.error}>本次响应未包含完整明细，不能据此确认完整性；请重新读取整单。</p> : <><div className="data-table-wrap"><table aria-label="原单商品明细" className={`data-table ${styles.table} ${styles.lineTable}`}><thead><tr><th>原明细键 / 来源行</th><th>商品 / 规格</th><th>客户 / 部门编码</th><th>数量</th><th>单位</th><th>含税单价</th><th>税率</th><th>未税金额</th><th>税额</th><th>含税金额</th></tr></thead><tbody>{lines.rows.map(line => <tr key={line.recordId}><td>{line.externalLineKey || "缺失"}<small>{line.sourceSheet || "默认工作表"} · 第 {line.sourceRowNumber} 行 · #{line.recordId}</small></td><td>{line.productCode} · {line.productName}<small>{line.specification}</small></td><td>{line.customerCode || "—"}<small>{line.departmentCode || "未指定部门"}</small></td><td>{line.quantity}</td><td>{line.unit}</td><td>{line.unitPrice}</td><td>{line.taxRate}</td><td>{amount(line.amountExcludingTax)}</td><td>{amount(line.taxAmount)}</td><td>{amount(line.amountIncludingTax)}</td></tr>)}</tbody></table></div><RowsPager label="原单商品明细" paging={lines} /></>}
      <h3>来源凭据（{group.sourceRecords.length} 条）</h3><div className="data-table-wrap"><table aria-label="来源凭据" className={`data-table ${styles.table}`}><thead><tr><th>来源记录</th><th>文件 / 来源文档</th><th>工作表 / 行号</th><th>记录类型</th><th>版本</th></tr></thead><tbody>{sources.rows.map(source => <tr key={source.recordId}><td>{openRecord ? <button type="button" className={styles.link} onClick={() => openRecord(source.recordId)}>#{source.recordId}</button> : `#${source.recordId}`}</td><td>{source.fileName || sourceFiles?.find(file => file.id === source.fileId)?.originalName || source.fileId}<small>{source.sourceDocumentId}</small></td><td>{source.sourceSheet || "默认工作表"} · 第 {source.sourceRowNumber} 行</td><td>{source.entityType === "order" ? "订单头" : "商品明细"}</td><td>v{source.revision}</td></tr>)}</tbody></table></div><RowsPager label="来源凭据" paging={sources} />
    </>}{!preview.loading && !preview.error && !group && <p className={styles.empty}>没有找到此来源原单，请关闭后刷新。</p>}
  </div><div className={styles.footer}><button type="button" className="secondary-btn" data-dialog-dismiss onClick={onClose}>关闭</button></div></Dialog>;
}

function CommitDialog({ companyId, projectId, context, onClose, onSaved }: Pick<Props, "companyId" | "projectId"> & { context: CommitContext; onClose: () => void; onSaved: (result: CommitResult) => void | Promise<void> }) {
  const [reason, setReason] = useState(""), [confirmed, setConfirmed] = useState(false), [error, setError] = useState(""), [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false), [uncertain, setUncertain] = useState(false), [committed, setCommitted] = useState(false);
  const lock = useRef(false), done = useRef(false), active = useRef(true), receipt = useRef<{ signature: string; id: string; payload: Record<string, unknown>; uncertain: boolean } | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (lock.current || done.current || !active.current) return;
    const form = event.currentTarget;
    if (!receipt.current?.uncertain) {
      if (!confirmed) { setError("请先确认已核对原单完整性、币种和含税单价口径"); return; }
      if (reason.trim().length < 4) { setError("请填写至少 4 个字的归档核对说明"); return; }
      if (context.currency !== "CNY" || context.priceBasis !== "tax_inclusive" || !context.groups.length || context.groups.length > 20 || context.groups.some(group => group.state !== "ready" || !group.groupFingerprint)) { setError("所选整单或金额口径已无效，请关闭后重新预览"); return; }
      const payload = { companyId, projectRevision: context.projectRevision, mode: "archive_only", reason: reason.trim(), currency: context.currency, priceBasis: context.priceBasis,
        groups: context.groups.map(group => ({ externalOrderKey: group.externalOrderKey, groupFingerprint: group.groupFingerprint, confirmComplete: true, splitPolicy: "customer_department_tax" })) };
      const signature = JSON.stringify(payload); if (receipt.current?.signature !== signature) receipt.current = { signature, id: crypto.randomUUID(), payload, uncertain: false };
    }
    const current = receipt.current!; lock.current = true; setBusy(true); setError(""); setIssues([]);
    try {
      let result: CommitResult;
      try {
        result = await request<CommitResult>(`/api/migrations/projects/${encodeURIComponent(projectId)}/orders/commit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...current.payload, requestId: current.id }), signal: AbortSignal.timeout(60000) });
        const expected = context.groups.map(group => group.externalOrderKey);
        if (!result || !Number.isSafeInteger(result.projectRevision) || typeof result.replayed !== "boolean" || !Array.isArray(result.results) || result.results.length !== expected.length
          || new Set(result.results.map(item => item.externalOrderKey)).size !== expected.length || result.results.some(item => !expected.includes(item.externalOrderKey) || !Array.isArray(item.orders) || !item.orders.length || item.orders.some(order => !Number.isSafeInteger(order.id) || order.id <= 0 || !order.orderNumber))) throw new Error("服务器归档结果不完整，暂时不能确认");
      } catch (failure) {
        current.uncertain = !(failure instanceof RequestError && failure.status >= 400 && failure.status < 500 && failure.status !== 408);
        if (active.current) { setUncertain(current.uncertain); setIssues(failure instanceof RequestError ? failure.issues : []); setError(current.uncertain ? "暂时无法确认上次是否归档成功。输入已保留，请点击“重试确认上次结果”，将核对原请求，不会另建一批订单。" : failure instanceof Error ? failure.message : "归档失败，请核对后重试"); }
        return;
      }
      if (!active.current) return;
      done.current = true; setCommitted(true); setUncertain(false); notifyWorkspaceFormSaved(form);
      try { await onSaved(result); } catch (failure) { if (active.current) setError(`归档已成功，但刷新显示失败，请刷新后核对，不要再次归档。${failure instanceof Error ? failure.message : ""}`); }
    } finally { lock.current = false; if (active.current) setBusy(false); }
  }
  return <Dialog title="确认历史订单整单归档" busy={busy} onClose={onClose}><form noValidate onSubmit={submit}><fieldset className={styles.fieldset} disabled={busy || uncertain || committed}>
    <p className={styles.notice}>本次仅归档 {context.groups.length} 个来源原单，按采购主体、部门和税率拆分为 {context.groups.reduce((sum, group) => sum + group.partitions.length, 0)} 张历史订单。不会发货、扣库存、收款或开票；未结余额须在归档订单中另外核对承接。</p>
    <div className="data-table-wrap"><table className={`data-table ${styles.table}`}><thead><tr><th>来源原单</th><th>业务日期</th><th>商品行数</th><th>拆分张数</th><th>含税金额</th></tr></thead><tbody>{context.groups.map(group => <tr key={group.externalOrderKey}><td>{group.sourceOrderNumber || group.externalOrderKey}<small>{group.externalOrderKey}</small></td><td>{group.businessDate}</td><td>{group.lineCount}</td><td>{group.partitions.length}</td><td>{amount(group.amountIncludingTax)}</td></tr>)}</tbody></table></div>
    <label className={styles.confirm}><input type="checkbox" checked={confirmed} onChange={event => { setConfirmed(event.target.checked); setError(""); }} /><span>我已对照原系统核对所选整单的全部明细、金额与来源键，确认币种为人民币 CNY、单价为含税单价，并接受按客户 / 部门 / 税率拆分。系统校验通过不代表能够证明原文件没有遗漏。</span></label>
    <label className={styles.reason}><span>归档核对说明 *</span><textarea value={reason} maxLength={500} rows={3} placeholder="填写核对依据、原系统范围或备注" onChange={event => setReason(event.target.value)} /></label>
  </fieldset>{error && <p className={styles.error} role="alert">{error}</p>}<Issues issues={issues} /><div className={styles.footer}><button type="button" data-dialog-dismiss className="secondary-btn" disabled={busy} onClick={onClose}>{committed ? "关闭" : "取消"}</button><button className="primary-btn" disabled={busy || committed}>{busy ? "正在整单归档…" : committed ? "已归档" : uncertain ? "重试确认上次结果" : "确认整单归档"}</button></div></form></Dialog>;
}

export default function HistoricalOrderMigrationPanel(props: Props) {
  if (!props.permissions.includes("migrations.read") || !props.permissions.includes("orders.read")) return <p className="permission-note">查看历史订单归档需要数据迁移和订单读取权限。</p>;
  return <Workspace key={`${props.companyId}:${props.projectId}`} {...props} />;
}
function Workspace({ companyId, projectId, permissions, sourceFiles, refreshToken, onOpenOrder, onOpenRecord, onChanged }: Props) {
  const [currency, setCurrency] = useState(""), [priceBasis, setPriceBasis] = useState(""), [state, setState] = useState("all"), [query, setQuery] = useState(""), [sourceKey, setSourceKey] = useState("");
  const [page, setPage] = useState(1), [jump, setJump] = useState("1"), [selected, setSelected] = useState<string[]>([]), [detailKey, setDetailKey] = useState<string | null>(null), [commit, setCommit] = useState<CommitContext | null>(null);
  const [result, setResult] = useState<CommitResult | null>(null), [refreshWarning, setRefreshWarning] = useState("");
  const resultGroups = useRowsPage(result?.results ?? []);
  const active = useRef(true), savedSequence = useRef(0);
  useEffect(() => { const requests = savedSequence; active.current = true; return () => { active.current = false; requests.current++; }; }, []);
  const preview = usePreview(ordersUrl(projectId, companyId, { page, pageSize: 20, state, externalOrderKey: sourceKey, currency, priceBasis }), refreshToken);
  const data = preview.data, groups = data?.groups ?? [], basisConfirmed = currency === "CNY" && priceBasis === "tax_inclusive";
  const canCommit = ["migrations.commit", "orders.write", "records.correct"].every(permission => permissions.includes(permission));
  const maximum = Math.min(20, data?.capabilities.maxCommitGroups ?? 20), selectedGroups = groups.filter(group => selected.includes(group.externalOrderKey) && group.state === "ready" && !group.committed);
  const totalPages = Math.max(1, data?.pagination.totalPages ?? 1);
  function filter(setter: (value: string) => void, value: string) { setter(value); setPage(1); setJump("1"); setSelected([]); }
  async function saved(value: CommitResult) {
    if (!active.current) return;
    const sequence = ++savedSequence.current; setCommit(null); setSelected([]); setResult(value); setRefreshWarning("");
    const outcomes = await Promise.allSettled([preview.reload(), Promise.resolve().then(() => active.current && sequence === savedSequence.current ? onChanged?.() : undefined)]);
    if (!active.current || sequence !== savedSequence.current) return;
    const errors = outcomes.flatMap(outcome => outcome.status === "rejected" ? [outcome.reason instanceof Error ? outcome.reason.message : "刷新失败"] : typeof outcome.value === "string" ? [outcome.value] : []);
    if (errors.length) setRefreshWarning(`历史订单已归档成功，但部分列表未刷新：${errors.join("；")}。请刷新核对，不要重复归档。`);
  }
  const columns: TableColumn<Group>[] = [
    ...(canCommit ? [{ key: "selection", label: "选择整单", defaultWidth: 90, requiredVisible: true, allowFreeze: false,
      render: (group: Group) => <input type="checkbox" aria-label={`选择原单 ${group.externalOrderKey}`} checked={selected.includes(group.externalOrderKey)} disabled={!basisConfirmed || preview.loading || Boolean(preview.error) || Boolean(data?.issues.length) || group.state !== "ready" || Boolean(group.committed) || (!selected.includes(group.externalOrderKey) && selected.length >= maximum)} onChange={event => setSelected(previous => event.target.checked ? [...new Set([...previous, group.externalOrderKey])] : previous.filter(key => key !== group.externalOrderKey))} /> }] : []),
    { key: "sourceOrder", label: "来源原单", defaultWidth: 240, requiredVisible: true, render: group => group.externalOrderKey ? <><button type="button" className={styles.link} onClick={() => setDetailKey(group.externalOrderKey)}>{group.sourceOrderNumber || group.externalOrderKey}</button><small className="block-small">{group.externalOrderKey}</small></> : <><strong>来源原单键缺失</strong>{onOpenRecord && group.recordIds[0] ? <button type="button" className={styles.link} onClick={() => onOpenRecord(group.recordIds[0])}>核对来源行</button> : <small className="block-small">请到“记录与修正”补全来源原单键</small>}</> },
    { key: "businessDate", label: "原业务日期", defaultWidth: 140, render: group => group.businessDate || "待修正" },
    { key: "lineCount", label: "商品明细行数", defaultWidth: 130, render: group => group.lineCount },
    { key: "partitions", label: "客户 / 部门 / 税率拆分", defaultWidth: 190, render: group => `${group.committed?.orders.length ?? group.partitions.length} 张归档单` },
    { key: "amountIncludingTax", label: "原含税金额", defaultWidth: 160, render: group => amount(group.amountIncludingTax) },
    { key: "state", label: "状态", defaultWidth: 140, render: group => <span className={styles.status} data-state={group.state}>{stateLabels[group.state]}</span> },
    { key: "issues", label: "校验问题", defaultWidth: 260, render: group => group.issues.length ? `${group.issues[0].message}${group.issues.length > 1 ? `（共 ${group.issues.length} 项）` : ""}` : "—" },
  ];
  return <div className={styles.workspace}><p className={styles.notice}><strong>独立历史订单归档</strong>：保留原单日期、客户部门、价格与来源记录，不重复生成历史库存、收付款或开票流水。这里只归档整单，不承接未结余额；归档后可进入订单核对期初往来。</p>
    <div className={styles.toolbar}><label>币种<select aria-label="历史订单币种口径" value={currency} onChange={event => filter(setCurrency, event.target.value)}><option value="">请明确选择</option><option value="CNY">人民币 CNY</option></select></label><label>原单价口径<select aria-label="历史订单单价口径" value={priceBasis} onChange={event => filter(setPriceBasis, event.target.value)}><option value="">请明确选择</option><option value="tax_inclusive">含税单价</option></select></label><button type="button" className="secondary-btn" disabled={preview.loading} onClick={() => { setSelected([]); void preview.reload(); }}><RefreshCw size={15} />刷新预览</button></div>
    {!basisConfirmed && <p className={styles.notice}>请先核对原系统的币种与单价口径，再选择上方两项。不会默认把外币或未税价格转换成人民币含税价格。</p>}
    {data && <div className={styles.stats}><div><span>可整单归档</span><strong>{data.counts.ready}</strong></div><div><span>需核对修正</span><strong>{data.counts.blocked}</strong></div><div><span>已归档原单</span><strong>{data.counts.committed}</strong></div></div>}
    <div className={styles.toolbar}><select aria-label="历史订单归档状态" value={state} onChange={event => filter(setState, event.target.value)}><option value="all">全部原单</option><option value="ready">可整单归档</option><option value="blocked">需核对修正</option><option value="committed">已归档</option></select><form data-workspace-filter onSubmit={event => { event.preventDefault(); filter(setSourceKey, query.trim()); }}><input type="search" aria-label="精确查找来源原单键" placeholder="精确查找来源原单键（不是单号模糊搜索）" maxLength={200} value={query} onChange={event => setQuery(event.target.value)} /><button className="secondary-btn"><Search size={15} />查找</button></form></div>
    {preview.error && <p className={styles.error} role="alert">{preview.error}</p>}{data && <Issues issues={data.issues} onOpenRecord={onOpenRecord} />}
    {canCommit ? <div className={styles.toolbar}><span className="muted">已选本页 {selectedGroups.length} 个完整原单（每次最多 {maximum} 个）</span><button type="button" className="primary-btn" disabled={!data || !basisConfirmed || preview.loading || Boolean(preview.error) || Boolean(data.issues.length) || !selectedGroups.length || selectedGroups.length > maximum} onClick={() => { if (data && basisConfirmed) setCommit({ projectRevision: data.projectRevision, groups: selectedGroups, currency: "CNY", priceBasis: "tax_inclusive" }); }}>核对并整单归档</button></div> : <p className="muted">当前账号仅可预览。正式归档需要迁移入库、订单写入和历史校正权限。</p>}
    <ConfigurableDataTable tableId="migrations.historical-orders.list" tableLabel="历史订单整单归档" columns={columns} rows={preview.loading ? [] : groups} rowKey="externalOrderKey" loading={preview.loading} empty={<div className={styles.empty}>暂无符合条件的来源原单。请先在“文件与分析”登记历史订单文件并分析。</div>} />
    <div className={styles.pagination}><span>共 {data?.pagination.total ?? 0} 个来源原单 · 第 {data?.pagination.page ?? page} / {totalPages} 页</span><div><button type="button" className="secondary-btn" aria-label="历史原单上一页" disabled={page <= 1 || preview.loading} onClick={() => { setPage(page - 1); setJump(String(page - 1)); setSelected([]); }}><ChevronLeft size={16} /></button><button type="button" className="secondary-btn" aria-label="历史原单下一页" disabled={page >= totalPages || preview.loading} onClick={() => { setPage(page + 1); setJump(String(page + 1)); setSelected([]); }}><ChevronRight size={16} /></button><form data-workspace-filter onSubmit={event => { event.preventDefault(); const next = Math.max(1, Math.min(totalPages, Math.trunc(Number(jump) || 1))); setPage(next); setJump(String(next)); setSelected([]); }}><input aria-label="历史原单跳转页码" type="number" min={1} max={totalPages} value={jump} onChange={event => setJump(event.target.value)} /><button className="button-link" disabled={preview.loading}>跳转</button></form></div></div>
    {result && <section className={styles.success}><strong>{result.replayed ? "已确认此前整单归档结果，未重复写入" : "历史订单整单归档成功"}</strong><p>已处理 {result.results.length} 个来源原单；以下均为历史归档订单，不会自动发货或收款。</p>{resultGroups.rows.map(item => <article key={item.externalOrderKey} className={styles.result}><strong>{item.externalOrderKey}</strong><ResultOrders orders={item.orders} label={`原单 ${item.externalOrderKey} 的归档订单`} onOpenOrder={onOpenOrder} /></article>)}<RowsPager label="归档结果原单" paging={resultGroups} /></section>}{refreshWarning && <p className={styles.error} role="alert">{refreshWarning}</p>}
    {detailKey && <GroupDetails key={detailKey} companyId={companyId} projectId={projectId} externalOrderKey={detailKey} currency={currency} priceBasis={priceBasis} sourceFiles={sourceFiles} onClose={() => setDetailKey(null)} onOpenOrder={onOpenOrder} onOpenRecord={onOpenRecord} />}
    {commit && <CommitDialog companyId={companyId} projectId={projectId} context={commit} onClose={() => setCommit(null)} onSaved={saved} />}
  </div>;
}
