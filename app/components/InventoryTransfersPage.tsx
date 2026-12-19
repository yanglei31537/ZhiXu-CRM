"use client";

import { BusinessFields, BusinessValues, businessFieldPayload } from "./BusinessFields";
import ConfigurableDataTable, { type TableColumn } from "./ConfigurableDataTable";

import { AlertCircle, ArrowRightLeft, ChevronLeft, ChevronRight, Info, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { businessToday } from "../../lib/business-date";
import { productionMoney, scaledProductionQuantity } from "../../lib/production-ui";
import { transferDateError, transferLineErrors, transferRequest } from "../../lib/inventory-transfer-ui";
import { inventorySourceRequestKey } from "../../lib/inventory-source-navigation";
import ModalLayer from "./ModalLayer";
import { useDialogDismissGuard } from "./useDialogDismissGuard";
import styles from "./InventoryTransfersPage.module.css";

type Props = { companyId: number; permissions: string[]; targetId?: number | null; targetRequestKey?: string | number; onChanged?: () => void; onOpenInventoryDocument?: (id: number) => void };
type Warehouse = { id: number; code: string; name: string; batchManaged: boolean };
type Options = { warehouses: Warehouse[]; products: Array<{ id: number; code: string; name: string; unit: string }> };
type Stock = { productId: number; productCode: string; productName: string; unit: string; batchNumber: string; quantityOnHand: string; quantityReserved: string; availableQuantity: string; averageCost: string };
type Status = "draft" | "posted" | "cancelled" | "reversed";
type Line = { id: number; productId: number; productCode: string; productName: string; unit: string; quantity: string; unitCost: string | null; sourceBatchNumber: string; targetBatchNumber: string; stockCostAmount: string | null; valuationRoundingDifference: string | null };
type Transfer = { id: number; documentId: number; transferNumber: string; businessDate: string; sourceWarehouseId: number; targetWarehouseId: number; sourceWarehouseName: string; targetWarehouseName: string;
  status: Status; revision: number; reason: string; cancelReason: string; createdBy: string; createdAt: string; approvedBy: string | null; approvedAt: string | null; lines?: Line[];
  reversal: { documentId: number; documentNumber: string; businessDate: string; reason: string; createdBy: string } | null };
type Listing = { transfers: Transfer[]; total: number; page: number; pageSize: number; options: Options; stock: Stock[]; stockTruncated: boolean };
type Detail = { transfer: Transfer; options: Options; stock: Stock[]; stockTruncated: boolean };
type Mutation = { transfer: Transfer; replayed: boolean };
type Action = "approve" | "cancel" | "reverse";
type DraftLine = { key: string; productId: number; productCode: string; productName: string; unit: string; sourceBatchNumber: string; targetBatchNumber: string; quantity: string; availableQuantity: string };
const STATUS: Record<Status, string> = { draft: "待审核", posted: "已调拨", cancelled: "已取消", reversed: "已冲销" };
const ACTION: Record<Action, string> = { approve: "审核并调拨", cancel: "取消草稿", reverse: "冲销调拨" };
const EMPTY: Listing = { transfers: [], total: 0, page: 1, pageSize: 20, options: { warehouses: [], products: [] }, stock: [], stockTruncated: false };
class ApiError extends Error { constructor(message: string, public code = "") { super(message); } }
async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", credentials: "same-origin", ...init });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(result.error || `请求失败（${response.status}）`, result.code || "");
  return result as T;
}
function useMutation(companyId: number, onSaved: (result: Mutation) => void) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [code, setCode] = useState("");
  const inFlight = useRef(false), request = useRef<{ fingerprint: string; id: string } | null>(null);
  async function submit(payload: Record<string, unknown>) {
    if (inFlight.current) return;
    const body = { ...payload, companyId }; request.current = transferRequest(request.current, body, () => crypto.randomUUID());
    inFlight.current = true; setBusy(true); setError(""); setCode("");
    try { onSaved(await api<Mutation>("/api/inventory-transfers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, requestId: request.current.id }) })); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "调拨操作失败"); setCode(failure instanceof ApiError ? failure.code : ""); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return { busy, error, code, submit };
}
function Modal({ title, busy = false, onClose, children }: { title: string; busy?: boolean; onClose: () => void; children: ReactNode }) {
  const card = useRef<HTMLDivElement>(null), dismissal = useDialogDismissGuard({ busy, onClose });
  return <ModalLayer {...dismissal.captureProps} className="modal-layer" role="dialog" aria-modal="true" aria-label={title} onKeyDown={event => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismissal.requestClose(); }
    if (event.key !== "Tab") return;
    const nodes = Array.from(card.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]') ?? []).filter(n => n.getClientRects().length > 0), first = nodes[0], last = nodes[nodes.length - 1];
    if (!first) { event.preventDefault(); return; }
    if (event.shiftKey && (document.activeElement === first || document.activeElement === card.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || document.activeElement === card.current)) { event.preventDefault(); first.focus(); }
  }}><button type="button" className="modal-backdrop" disabled={busy} aria-label="关闭弹窗" data-dialog-dismiss onClick={onClose} /><div className={`modal-card ${styles.modal}`} ref={card} tabIndex={-1}><div className={`panel-title ${styles.modalHeader}`}><h2>{title}</h2><button className="icon-only" type="button" disabled={busy} aria-label="关闭" data-dialog-dismiss onClick={onClose}><X size={18} /></button></div><div className={styles.modalBody}>{children}</div></div></ModalLayer>;
}
function ErrorBox({ error }: { error: string }) { return error ? <p className={styles.error} role="alert"><AlertCircle size={17} />{error}</p> : null; }
function Notice({ children }: { children: ReactNode }) { return <p className={styles.notice}><Info size={16} /><span>{children}</span></p>; }
function State({ value }: { value: Status }) { return <span className={`${styles.status} ${styles[value] || ""}`}>{STATUS[value]}</span>; }
function Field({ label, error, children, wide = false }: { label: string; error?: string; children: ReactNode; wide?: boolean }) { return <label className={wide ? styles.wide : undefined}><span>{label}</span>{children}{error && <small className={styles.fieldError} role="alert">{error}</small>}</label>; }
function LinesTable({ lines }: { lines: Line[] }) {
  return <div className="data-table-wrap"><table className={`data-table ${styles.table}`}><thead><tr><th>商品编码 / 名称</th><th>单位</th><th>调拨数量</th><th>来源批次</th><th>目标批次</th><th>原单位成本</th><th>调拨成本</th><th>估值舍入差额</th></tr></thead><tbody>{lines.map(l => <tr key={l.id}><td>{l.productCode}<small className="block-small">{l.productName}</small></td><td>{l.unit}</td><td>{l.quantity}</td><td>{l.sourceBatchNumber || "—"}</td><td>{l.targetBatchNumber || "—"}</td><td>{l.unitCost === null ? "审核时确定" : productionMoney(l.unitCost)}</td><td>{l.stockCostAmount === null ? "—" : productionMoney(l.stockCostAmount)}</td><td>{l.valuationRoundingDifference === null ? "—" : productionMoney(l.valuationRoundingDifference)}</td></tr>)}</tbody></table></div>;
}
function Summary({ transfer: t }: { transfer: Transfer }) { return <div className={styles.summary}>{[["单据编号", t.transferNumber], ["业务日期", t.businessDate], ["当前状态", STATUS[t.status]], ["源仓库", t.sourceWarehouseName], ["目标仓库", t.targetWarehouseName], ["制单人 / 审核人", `${t.createdBy} / ${t.approvedBy || "未审核"}`]].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>; }

function CreateForm({ companyId, options, onClose, onSaved }: { companyId: number; options: Options; onClose: () => void; onSaved: (result: Mutation) => void }) {
  const [sourceId, setSourceId] = useState(""), [targetId, setTargetId] = useState(""), [day, setDay] = useState(businessToday()), [reason, setReason] = useState("");
  const [query, setQuery] = useState(""), [choice, setChoice] = useState(""), [stock, setStock] = useState<Stock[]>([]), [stockLoading, setStockLoading] = useState(false), [stockError, setStockError] = useState(""), [truncated, setTruncated] = useState(false), [reload, setReload] = useState(0);
  const [lines, setLines] = useState<DraftLine[]>([]), [errors, setErrors] = useState<Record<string, string>>({});
  const mutation = useMutation(companyId, onSaved), target = options.warehouses.find(w => w.id === Number(targetId));
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => { if (!controller.signal.aborted) { setStock([]); setChoice(""); setStockError(""); setTruncated(false); setStockLoading(Boolean(sourceId)); } });
    if (!sourceId) return () => controller.abort();
    const timer = setTimeout(async () => {
      try {
        const result = await api<Listing>(`/api/inventory-transfers?companyId=${companyId}&sourceWarehouseId=${sourceId}&productQuery=${encodeURIComponent(query)}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setStock(result.stock); setTruncated(result.stockTruncated);
        setLines(current => current.map(line => { const found = result.stock.find(s => s.productId === line.productId && s.batchNumber === line.sourceBatchNumber); return found ? { ...line, availableQuantity: found.availableQuantity } : line; }));
      } catch (failure) { if (!controller.signal.aborted) setStockError(failure instanceof Error ? failure.message : "库存候选加载失败"); }
      finally { if (!controller.signal.aborted) setStockLoading(false); }
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [companyId, sourceId, query, reload]);
  const candidates = stock.filter(s => scaledProductionQuantity(s.availableQuantity) > BigInt(0)), selected = candidates.find((_, i) => String(i) === choice);
  function addLine() {
    if (!selected || lines.length >= 100) return;
    const existing = lines.find(l => l.productId === selected.productId && l.sourceBatchNumber === selected.batchNumber && l.targetBatchNumber === (target?.batchManaged ? selected.batchNumber : ""));
    if (existing) { setErrors(current => ({ ...current, lines: "该商品批次已在明细中，请修改现有行的数量" })); return; }
    setLines(current => [...current, { key: crypto.randomUUID(), productId: selected.productId, productCode: selected.productCode, productName: selected.productName, unit: selected.unit,
      sourceBatchNumber: selected.batchNumber, targetBatchNumber: target?.batchManaged ? selected.batchNumber : "", quantity: scaledProductionQuantity(selected.availableQuantity) < BigInt(1000000) ? selected.availableQuantity : "1", availableQuantity: selected.availableQuantity }]);
    setErrors(current => ({ ...current, lines: "" })); setChoice("");
  }
  function update(key: string, patch: Partial<DraftLine>) { setLines(current => current.map(l => l.key === key ? { ...l, ...patch } : l)); }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const next = transferLineErrors(lines, Boolean(target?.batchManaged));
    if (!sourceId) next.sourceId = "请选择源仓库";
    if (!targetId) next.targetId = "请选择目标仓库"; else if (targetId === sourceId) next.targetId = "目标仓库不能与源仓库相同";
    const dayError = transferDateError(day); if (dayError) next.day = dayError;
    if (reason.trim().length < 4 || reason.trim().length > 500) next.reason = "调拨原因需填写 4-500 个字符";
    setErrors(next); if (Object.keys(next).length) return;
    let extra: ReturnType<typeof businessFieldPayload>;
    try { extra = businessFieldPayload(event.currentTarget); }
    catch (error) { setErrors({ businessFields: error instanceof Error ? error.message : "自定义字段尚未就绪" }); return; }
    void mutation.submit({ action: "create", ...extra, sourceWarehouseId: Number(sourceId), targetWarehouseId: Number(targetId), businessDate: day, reason: reason.trim(),
      lines: lines.map(l => ({ productId: l.productId, quantity: l.quantity.trim(), sourceBatchNumber: l.sourceBatchNumber, targetBatchNumber: l.targetBatchNumber.trim() })) });
  }
  return <Modal title="新增仓库调拨" busy={mutation.busy} onClose={onClose}><Notice>保存只生成草稿；审核后才会按同一数量与原成本同时出库、入库。仅支持本公司仓库之间即时调拨。</Notice><ErrorBox error={mutation.error} /><form onSubmit={save} noValidate><fieldset className={styles.fieldset} disabled={mutation.busy}><div className={styles.formGrid}>
    <Field label="源仓库 *" error={errors.sourceId}><select value={sourceId} onChange={e => { if (lines.length && !window.confirm("切换源仓库会清空当前商品明细，确定继续吗？")) return; setSourceId(e.target.value); setLines([]); }}><option value="">请选择</option>{options.warehouses.map(w => <option key={w.id} value={w.id}>{w.code} · {w.name}{w.batchManaged ? "（批次）" : ""}</option>)}</select></Field>
    <Field label="目标仓库 *" error={errors.targetId}><select value={targetId} onChange={e => { const w = options.warehouses.find(w => w.id === Number(e.target.value)); setTargetId(e.target.value); setLines(current => current.map(l => ({ ...l, targetBatchNumber: w?.batchManaged ? l.targetBatchNumber || l.sourceBatchNumber : "" }))); }}><option value="">请选择</option>{options.warehouses.map(w => <option key={w.id} value={w.id} disabled={String(w.id) === sourceId}>{w.code} · {w.name}{w.batchManaged ? "（批次）" : ""}</option>)}</select></Field>
    <Field label="业务日期 *" error={errors.day}><input type="date" value={day} max={businessToday()} onChange={e => setDay(e.target.value)} /></Field>
    <Field label="调拨原因 *" error={errors.reason}><input value={reason} maxLength={500} placeholder="例如补货、仓库整理" onChange={e => setReason(e.target.value)} /></Field>
  </div><BusinessFields companyId={companyId} entityType="transfer" /><ErrorBox error={errors.businessFields || ""} />
  <div className={styles.picker}><Search size={16} /><input type="search" aria-label="搜索源仓商品" placeholder="商品编码或名称" value={query} disabled={!sourceId} onChange={e => setQuery(e.target.value)} /><select aria-label="选择来源库存批次" value={choice} disabled={!sourceId || stockLoading} onChange={e => setChoice(e.target.value)}><option value="">{stockLoading ? "正在查询库存..." : "选择有可用库存的商品 / 批次"}</option>{candidates.map((s, i) => <option key={JSON.stringify([s.productId, s.batchNumber])} value={i}>{s.productCode} · {s.productName} / {s.batchNumber || "无批次"} / 可用 {s.availableQuantity} {s.unit}</option>)}</select><button className="secondary-btn" type="button" data-dirty-action disabled={!selected || lines.length >= 100} onClick={addLine}><Plus size={15} />添加行</button><button className="icon-only" type="button" title="重新查询库存" aria-label="刷新源仓库存" disabled={!sourceId || stockLoading} onClick={() => setReload(v => v + 1)}><RefreshCw size={16} /></button></div>
  <ErrorBox error={stockError} />{truncated && <Notice>当前结果超过 500 个库存批次，请输入具体商品编码缩小范围。不会把未显示库存当作零库存。</Notice>}{sourceId && !stockLoading && !stockError && !candidates.length && <p className={styles.muted}>当前查询没有可用库存。请检查仓库、商品关键词或先完成实际入库。</p>}
  {errors.lines && <p className={styles.fieldError} role="alert">{errors.lines}</p>}<div className="data-table-wrap"><table className={`data-table ${styles.lines}`}><thead><tr><th>商品编码 / 名称</th><th>单位</th><th>来源批次</th><th>查询时可用</th><th>调拨数量 *</th><th>目标批次{target?.batchManaged ? " *" : ""}</th><th>操作</th></tr></thead><tbody>{lines.map(l => <tr key={l.key}><td>{l.productCode}<small className="block-small">{l.productName}</small></td><td>{l.unit}</td><td>{l.sourceBatchNumber || "—"}</td><td>{l.availableQuantity}</td><td><input inputMode="decimal" aria-label={`${l.productName} 调拨数量`} value={l.quantity} onChange={e => update(l.key, { quantity: e.target.value })} />{errors[`${l.key}.quantity`] && <small className={styles.fieldError} role="alert">{errors[`${l.key}.quantity`]}</small>}</td><td><input aria-label={`${l.productName} 目标批次`} readOnly={!target?.batchManaged} placeholder={target?.batchManaged ? "填写目标批次" : "普通仓库"} value={l.targetBatchNumber} maxLength={120} onChange={e => update(l.key, { targetBatchNumber: e.target.value })} />{errors[`${l.key}.batch`] && <small className={styles.fieldError} role="alert">{errors[`${l.key}.batch`]}</small>}</td><td><button type="button" className="icon-only" aria-label={`移除 ${l.productName}`} data-dirty-action onClick={() => setLines(current => current.filter(row => row.key !== l.key))}><Trash2 size={16} /></button></td></tr>)}{!lines.length && <tr><td colSpan={7} className={styles.empty}>先选择源仓库，再添加商品库存批次</td></tr>}</tbody></table></div></fieldset><div className={styles.footer}><button className="secondary-btn" type="button" disabled={mutation.busy} data-dialog-dismiss onClick={onClose}>返回</button><button className="primary-btn" type="submit" disabled={mutation.busy}>{mutation.busy ? "正在保存..." : "保存草稿"}</button></div></form></Modal>;
}

function ActionForm({ companyId, initial, action, onClose, onSaved }: { companyId: number; initial: Transfer; action: Action; onClose: () => void; onSaved: (result: Mutation) => void }) {
  const [transfer, setTransfer] = useState(initial), [day, setDay] = useState(businessToday()), [reason, setReason] = useState(""), [confirmed, setConfirmed] = useState(false), [errors, setErrors] = useState<Record<string, string>>({}), [refreshing, setRefreshing] = useState(false), [refreshError, setRefreshError] = useState("");
  const mutation = useMutation(companyId, onSaved), busy = mutation.busy || refreshing;
  const allowed = action === "reverse" ? transfer.status === "posted" : transfer.status === "draft";
  async function refresh() { setRefreshing(true); setRefreshError(""); try { const result = await api<Detail>(`/api/inventory-transfers?companyId=${companyId}&id=${transfer.id}`); setTransfer(result.transfer); } catch (e) { setRefreshError(e instanceof Error ? e.message : "刷新失败"); } finally { setRefreshing(false); } }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const next: Record<string, string> = {};
    if (!allowed) next.status = "单据状态已变化，请返回查看最新详情";
    if (!confirmed) next.confirm = "请先确认本次操作";
    if (action !== "approve" && (reason.trim().length < 4 || reason.trim().length > 500)) next.reason = "请填写 4-500 个字符的原因";
    if (action === "reverse") { const message = transferDateError(day, transfer.businessDate); if (message) next.day = message; }
    setErrors(next); if (Object.keys(next).length) return;
    void mutation.submit({ action, id: transfer.id, revision: transfer.revision, ...(action === "approve" ? {} : { reason: reason.trim() }), ...(action === "reverse" ? { businessDate: day } : {}) });
  }
  return <Modal title={ACTION[action]} busy={busy} onClose={onClose}><Summary transfer={transfer} /><Notice>{action === "approve" ? "审核会立即按原成本从源仓扣减库存，并同时增加目标仓库存。实际可用数量和成本会在保存时再次校验。" : action === "cancel" ? "只取消未过账草稿，不产生库存变化。原草稿和取消原因继续保留。" : "冲销会追加反向库存流水并恢复本次调拨前的均价。目标库存不足、已预占，或任一相关仓库批次已有后续流水时不能冲销；请建立新的反向调拨。"}</Notice>
    <ErrorBox error={mutation.error || errors.status} /><ErrorBox error={refreshError} />{mutation.error && <button type="button" className="secondary-btn" disabled={busy} onClick={() => void refresh()}><RefreshCw size={15} />{mutation.code === "revision_conflict" ? "刷新单据版本（保留输入）" : "重新核对最新单据"}</button>}
    <form onSubmit={save} noValidate><fieldset className={styles.fieldset} disabled={busy}><LinesTable lines={transfer.lines || []} />{action !== "approve" && <div className={styles.formGrid} style={{ marginTop: 16 }}>{action === "reverse" && <Field label="冲销业务日期 *" error={errors.day}><input type="date" min={transfer.businessDate} max={businessToday()} value={day} onChange={e => setDay(e.target.value)} /></Field>}<Field label={action === "reverse" ? "冲销原因 *" : "取消原因 *"} error={errors.reason} wide><textarea maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></Field></div>}
    <label className={styles.confirm}><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /><span>{action === "approve" ? "确认实际货物已完成双仓调拨，并以此单记录出入库。" : action === "reverse" ? "确认实物和库存允许撤销本次调拨；原单、原流水及冲销记录均保留。" : "确认不再使用这张草稿，并保留取消记录。"}</span></label>{errors.confirm && <small className={styles.fieldError} role="alert">{errors.confirm}</small>}</fieldset>
    <div className={styles.footer}><button type="button" className="secondary-btn" disabled={busy} data-dialog-dismiss onClick={onClose}>返回</button><button type="submit" className="primary-btn" disabled={busy || !allowed}>{busy ? "正在处理..." : ACTION[action]}</button></div></form></Modal>;
}

function InventoryTransfersWorkspace({ companyId, permissions, targetId, targetRequestKey, onChanged, onOpenInventoryDocument }: Props) {
  const canRead = permissions.includes("inventory.read"), canWrite = permissions.includes("inventory.write"), canApprove = canWrite && permissions.includes("inventory.approve"), canReverse = canApprove && permissions.includes("records.correct");
  const [data, setData] = useState<Listing>(EMPTY), [loading, setLoading] = useState(false), [error, setError] = useState(""), [query, setQuery] = useState(""), [q, setQ] = useState(""), [status, setStatus] = useState(""), [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [jump, setJump] = useState("1"), [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<{ type: "create" } | { type: "detail"; id: number } | { type: "action"; transfer: Transfer; action: Action } | null>(null), [loadedDetail, setDetail] = useState<Transfer | null>(null), [detailError, setDetailError] = useState(""), [detailLoading, setDetailLoading] = useState(false), [detailReload, setDetailReload] = useState(0), [success, setSuccess] = useState("");
  const handledTarget = useRef<string | null>(null), [navigationNotice, setNavigationNotice] = useState("");
  useEffect(() => {
    const request = inventorySourceRequestKey(targetId, targetRequestKey);
    if (!canRead || !request || handledTarget.current === request) return;
    let disposed = false;
    queueMicrotask(() => {
      if (disposed) return;
      if (dialog && dialog.type !== "detail") { setNavigationNotice("已收到其它窗口的调拨来源请求；当前表单保留，关闭或完成后自动打开目标单据。"); return; }
      handledTarget.current = request; setNavigationNotice(""); setDialog({ type: "detail", id: targetId! }); setDetailReload(value => value + 1);
    });
    return () => { disposed = true; };
  }, [canRead, targetId, targetRequestKey, dialog]);
  useEffect(() => { if (!canRead) return; const controller = new AbortController(); queueMicrotask(() => { if (!controller.signal.aborted) { setLoading(true); setError(""); } });
    void api<Listing>(`/api/inventory-transfers?companyId=${companyId}&page=${page}&pageSize=${pageSize}&q=${encodeURIComponent(q)}&status=${status}`, { signal: controller.signal }).then(result => { if (!controller.signal.aborted) { setData(result); setJump(String(page)); const max = Math.max(1, Math.ceil(result.total / pageSize)); if (page > max) setPage(max); } }).catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "读取调拨列表失败"); }).finally(() => { if (!controller.signal.aborted) setLoading(false); }); return () => controller.abort();
  }, [companyId, canRead, page, pageSize, q, status, reload]);
  const detailId = dialog?.type === "detail" ? dialog.id : null;
  const detail = loadedDetail?.id === detailId ? loadedDetail : null;
  useEffect(() => { if (!canRead || !detailId) return; const controller = new AbortController(); queueMicrotask(() => { if (!controller.signal.aborted) { setDetail(null); setDetailLoading(true); setDetailError(""); } });
    void api<Detail>(`/api/inventory-transfers?companyId=${companyId}&id=${detailId}`, { signal: controller.signal }).then(result => { if (!controller.signal.aborted) setDetail(result.transfer); }).catch(e => { if (!controller.signal.aborted) setDetailError(e instanceof Error ? e.message : "读取调拨明细失败"); }).finally(() => { if (!controller.signal.aborted) setDetailLoading(false); }); return () => controller.abort();
  }, [companyId, canRead, detailId, detailReload]);
  const totalPages = Math.max(1, Math.ceil(data.total / pageSize));
  function saved(result: Mutation) { setSuccess(`${result.transfer.transferNumber}：${STATUS[result.transfer.status]}${result.replayed ? "（已核对上次操作成功，未重复记账）" : ""}`); setDialog({ type: "detail", id: result.transfer.id }); setDetailReload(v => v + 1); setReload(v => v + 1); onChanged?.(); }
  function goToPage() { const n = Number(jump); if (Number.isSafeInteger(n)) setPage(Math.max(1, Math.min(totalPages, n))); else setJump(String(page)); }
  const columns: TableColumn<Transfer>[] = [
    { key: "transferNumber", label: "调拨单号", defaultWidth: 190, requiredVisible: true, render: transfer => <button className={styles.link} type="button" onClick={() => setDialog({ type: "detail", id: transfer.id })}>{transfer.transferNumber}</button> },
    { key: "businessDate", label: "业务日期", defaultWidth: 130, render: transfer => transfer.businessDate },
    { key: "sourceWarehouse", label: "源仓库", defaultWidth: 180, render: transfer => transfer.sourceWarehouseName },
    { key: "targetWarehouse", label: "目标仓库", defaultWidth: 180, render: transfer => transfer.targetWarehouseName },
    { key: "status", label: "状态", defaultWidth: 110, render: transfer => <State value={transfer.status} /> },
    { key: "createdBy", label: "制单人", defaultWidth: 120, render: transfer => transfer.createdBy },
    { key: "approvedBy", label: "审核人", defaultWidth: 120, render: transfer => transfer.approvedBy || "—" },
    { key: "actions", label: "操作", defaultWidth: 120, requiredVisible: true, allowFreeze: false, render: transfer => <button className={styles.link} type="button" onClick={() => setDialog({ type: "detail", id: transfer.id })}>查看详情</button> },
  ];
  if (!canRead) return <div className={styles.page}><ErrorBox error="当前账号没有查看仓库调拨的权限" /></div>;
  return <section className={styles.page}><header className={styles.header}><h2><ArrowRightLeft size={20} /> 仓库调拨</h2><div className={styles.toolbar} style={{ border: 0, padding: 0 }}><button type="button" className="secondary-btn" disabled={loading} onClick={() => setReload(v => v + 1)}><RefreshCw size={15} />刷新</button>{canWrite && <button className="primary-btn" type="button" disabled={loading || !data.options.warehouses.length} onClick={() => setDialog({ type: "create" })}><Plus size={16} />新增调拨</button>}</div></header>
    {navigationNotice && <p className={styles.notice} role="status">{navigationNotice}</p>}{success && <p className={styles.notice} role="status">{success}</p>}<ErrorBox error={error} /><div className="panel"><form className={styles.toolbar} data-workspace-filter onSubmit={e => { e.preventDefault(); setPage(1); setQ(query.trim()); }}><Search size={17} /><input type="search" aria-label="搜索调拨单" placeholder="调拨单号 / 源仓 / 目标仓" value={query} onChange={e => setQuery(e.target.value)} /><select aria-label="调拨状态" value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}><option value="">全部状态</option>{Object.entries(STATUS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><button className="secondary-btn" type="submit">查询</button></form>
    <ConfigurableDataTable tableId="inventory-transfers.list" customEntityType="transfer" tableLabel="仓库调拨单" columns={columns} rows={data.transfers} rowKey="id" className={styles.table} loading={loading} empty={<div className={styles.empty}>暂无符合条件的调拨单</div>} />
    <div className={styles.pager}><span>共 {data.total} 条</span><select aria-label="每页条数" value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setPage(1); }}>{[20, 50, 100].map(n => <option key={n} value={n}>{n} 条/页</option>)}</select><span className={styles.spacer} /><button type="button" className="icon-only" aria-label="上一页" disabled={page <= 1 || loading} onClick={() => setPage(p => p - 1)}><ChevronLeft size={17} /></button><span>第 {page} / {totalPages} 页</span><button type="button" className="icon-only" aria-label="下一页" disabled={page >= totalPages || loading} onClick={() => setPage(p => p + 1)}><ChevronRight size={17} /></button><label>前往 <input type="number" aria-label="跳转页码" min={1} max={totalPages} value={jump} onChange={e => setJump(e.target.value)} onKeyDown={e => { if (e.key === "Enter") goToPage(); }} /> 页</label><button type="button" className="secondary-btn" disabled={loading} onClick={goToPage}>跳转</button></div></div>
    {dialog?.type === "create" && <CreateForm companyId={companyId} options={data.options} onClose={() => setDialog(null)} onSaved={saved} />}
    {dialog?.type === "action" && <ActionForm key={`${dialog.transfer.id}:${dialog.action}`} companyId={companyId} initial={dialog.transfer} action={dialog.action} onClose={() => setDialog({ type: "detail", id: dialog.transfer.id })} onSaved={saved} />}
    {dialog?.type === "detail" && <Modal title="调拨单详情" onClose={() => setDialog(null)}><ErrorBox error={detailError} />{detailLoading && <p className={styles.empty}>正在读取最新明细...</p>}{detailError && <button type="button" className="secondary-btn" onClick={() => setDetailReload(v => v + 1)}><RefreshCw size={15} />重试</button>}{detail && <><Summary transfer={detail} /><BusinessValues companyId={companyId} entityType="transfer" recordId={detail.id} /><p className={styles.muted}>调拨原因：{detail.reason}</p><LinesTable lines={detail.lines || []} /><Notice>调拨两边流水采用同一原成本，不产生收入。估值舍入差额是目标仓平均单价保留 6 位小数后的尾差，不是财务损益。</Notice>{detail.cancelReason && <p>取消原因：{detail.cancelReason}</p>}{detail.reversal && <><h3 className={styles.subhead}>冲销记录</h3><div className={styles.summary}><div><span>冲销单号</span><strong>{detail.reversal.documentNumber}</strong></div><div><span>业务日期 / 操作人</span><strong>{detail.reversal.businessDate} / {detail.reversal.createdBy}</strong></div><div><span>原因</span><strong>{detail.reversal.reason}</strong></div></div></>}
      <div className={styles.footer}>{onOpenInventoryDocument && detail.status !== "draft" && detail.status !== "cancelled" && <button type="button" className="secondary-btn" onClick={() => { setDialog(null); onOpenInventoryDocument(detail.documentId); }}>查看原库存流水</button>}{onOpenInventoryDocument && detail.reversal && <button type="button" className="secondary-btn" onClick={() => { setDialog(null); onOpenInventoryDocument(detail.reversal!.documentId); }}>查看冲销流水</button>}{detail.status === "draft" && canWrite && <button type="button" className="secondary-btn" onClick={() => setDialog({ type: "action", transfer: detail, action: "cancel" })}>取消草稿</button>}{detail.status === "draft" && canApprove && <button type="button" className="primary-btn" onClick={() => setDialog({ type: "action", transfer: detail, action: "approve" })}>审核并调拨</button>}{detail.status === "posted" && canReverse && <button type="button" className="secondary-btn" onClick={() => setDialog({ type: "action", transfer: detail, action: "reverse" })}>冲销调拨</button>}<button type="button" className="secondary-btn" data-dialog-dismiss onClick={() => setDialog(null)}>关闭</button></div></>}</Modal>}
  </section>;
}
export default function InventoryTransfersPage(props: Props) { return <InventoryTransfersWorkspace key={props.companyId} {...props} />; }
