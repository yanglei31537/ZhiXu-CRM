"use client";
import { BusinessFields, BusinessValues, businessFieldPayload } from "./BusinessFields";
import OperationsExportButton from "./OperationsExportButton";
import ConfigurableDataTable from "./ConfigurableDataTable";

import { AlertCircle, CheckCircle2, ChevronLeft, ChevronRight, PackageCheck, Plus, RefreshCw, Search, Undo2, X } from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import ModalLayer, { notifyWorkspaceFormSaved } from "./ModalLayer";
import { useDialogDismissGuard } from "./useDialogDismissGuard";
import { businessToday, isStrictCalendarDate } from "../../lib/business-date";
import styles from "./PurchasingPage.module.css";
import returnsStyle from "./ReturnsPage.module.css";

type Props = { companyId: number; permissions: string[]; onChanged?: () => void | Promise<unknown>; detailTarget?: { id?: number; customerId?: number; requestKey?: string | number }; onOpenInventoryDocument?: (id: number) => void; onOpenSettlementBill?: (id: number) => void };
type Kind = "sales_return" | "purchase_return";
type SourceType = "sales_shipment" | "purchase_receipt";
type SourceOption = { id: number; sourceType: SourceType; documentNumber: string; businessDate: string; warehouseName: string; partyName: string };
type SourceLine = { id: number; productId: number; productCode: string; productName: string; unit: string; batchNumber: string; quantity: string; returnedQuantity: string; remainingQuantity: string; amountExcludingTax: string; taxAmount: string; amountIncludingTax: string; unitCost: string };
type Source = SourceOption & { warehouseId: number; lines: SourceLine[] };
type ReturnLine = { id: number; sourceLineId: number; productId: number; productCode: string; productName: string; unit: string; batchNumber: string; quantity: string; unitCost: string; originalUnitCost: string; amountExcludingTax: string; taxAmount: string; amountIncludingTax: string; stockCostAmount: string; costDifferenceAmount: string };
type ReturnBill = { billId: number; billNumber: string; direction: string; status: string; allocatedAmount: string; amount: string; paidAmount: string; creditedAmount: string; outstandingAmount: string; refundDueAmount: string };
type ReturnFinancial = { creditId: number; creditNumber: string; amount: string; appliedAmount: string; unallocatedAmount: string; refundDueAmount: string; bills?: ReturnBill[] };
type InventoryLink = { id: number; documentNumber: string };
type ReturnDocument = { id: number; returnNumber: string; kind: Kind; sourceType: SourceType; sourceId: number; sourceNumber: string; sourceInventoryDocument?: InventoryLink | null; inventoryDocument?: InventoryLink | null; warehouseId: number; warehouseName: string; partyName: string; businessDate: string; reason: string; amountExcludingTax: string; taxAmount: string; amountIncludingTax: string; stockCostAmount: string; costDifferenceAmount: string; financialStatus: string; financial?: ReturnFinancial | null; createdBy: string; createdAt: string; lines?: ReturnLine[] };
type ListPayload = { returns: ReturnDocument[]; total: number; page: number; pageSize: number; sources: SourceOption[] };
type MutationPayload = { returnDocument: ReturnDocument; replayed: boolean };
type ReturnPostBody = { companyId: number; action: "post"; sourceType: SourceType; sourceId: number; businessDate: string; reason: string; lines: Array<{ sourceLineId: number; quantity: string }> };
type Mode = "create" | "detail" | null;
type Errors = Record<string, string>;

function scaled(value: string): bigint {
  if (value.startsWith("-")) return -scaled(value.slice(1));
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole || "0") * BigInt(1000000) + BigInt(fraction.padEnd(6, "0").slice(0, 6));
}
function quantityError(value: string): string {
  if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(value.trim())) return "最多12位整数、6位小数";
  return scaled(value.trim()) > BigInt(0) ? "" : "退货数量必须大于0";
}
function money(value: string): string {
  const [whole, fraction = ""] = String(value || "0").split(".");
  return `¥${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction.padEnd(2, "0").slice(0, 2)}`;
}
function sourceKey(source: SourceOption): string { return `${source.sourceType}:${source.id}`; }
function financialLabel(value: string): string {
  if (value === "pending_financial_processing") return "财务待处理";
  if (value === "credited") return "已生成退货信用";
  return "财务状态待核对";
}
class ReturnRequestError extends Error { constructor(message: string, readonly status: number) { super(message); } }
async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const payload = await response.json().catch(() => { if (response.ok) throw new Error("服务器响应不完整，暂时无法确认结果"); return {}; });
  if (!response.ok) throw new ReturnRequestError(typeof payload?.error === "string" ? payload.error : `请求失败（${response.status}），请刷新后重试`, response.status);
  return payload as T;
}
const validId = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const decimal = (value: unknown) => typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value);
function checkedList(payload: ListPayload): ListPayload {
  if (!payload || !Array.isArray(payload.returns) || !Array.isArray(payload.sources) || !Number.isSafeInteger(payload.total) || payload.total < 0
    || !payload.returns.every(row => validId(row.id) && typeof row.returnNumber === "string")
    || !payload.sources.every(row => validId(row.id) && ["sales_shipment", "purchase_receipt"].includes(row.sourceType))) throw new Error("退货列表响应不完整，请重新加载");
  return payload;
}
function checkedDetail(detail: ReturnDocument | undefined): ReturnDocument {
  if (!detail || !validId(detail.id) || !validId(detail.sourceId) || !validId(detail.warehouseId) || !detail.returnNumber || !["sales_return", "purchase_return"].includes(detail.kind)
    || !["sales_shipment", "purchase_receipt"].includes(detail.sourceType) || !isStrictCalendarDate(detail.businessDate)
    || ![detail.amountExcludingTax, detail.taxAmount, detail.amountIncludingTax, detail.stockCostAmount, detail.costDifferenceAmount].every(decimal)
    || !Array.isArray(detail.lines) || detail.lines.length > 100 || !detail.lines.every(line => validId(line.id) && validId(line.sourceLineId) && validId(line.productId)
      && [line.quantity, line.unitCost, line.originalUnitCost, line.amountExcludingTax, line.taxAmount, line.amountIncludingTax, line.stockCostAmount, line.costDifferenceAmount].every(decimal))) throw new Error("退货单详情响应不完整，请重新加载");
  return detail;
}
function checkedMutation(result: MutationPayload, body: ReturnPostBody): MutationPayload {
  const detail = checkedDetail(result?.returnDocument);
  if (typeof result?.replayed !== "boolean" || detail.sourceType !== body.sourceType || detail.sourceId !== body.sourceId || detail.businessDate !== body.businessDate || detail.reason !== body.reason
    || detail.kind !== (body.sourceType === "sales_shipment" ? "sales_return" : "purchase_return") || !["credited", "pending_financial_processing"].includes(detail.financialStatus)
    || detail.lines!.length !== body.lines.length || new Set(detail.lines!.map(line => line.sourceLineId)).size !== body.lines.length
    || !body.lines.every(line => { const saved = detail.lines!.find(item => item.sourceLineId === line.sourceLineId); return saved && scaled(saved.quantity) === scaled(line.quantity); })) throw new Error("退货结果与本次原单、数量或业务日期不一致，暂时无法确认");
  return result;
}
function FieldError({ message }: { message?: string }) {
  return message ? <span className={styles.fieldError} role="alert">{message}</span> : null;
}
function Modal({ title, busy, onClose, children }: { title: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  const dismissal = useDialogDismissGuard({ busy, onClose });
  return <ModalLayer {...dismissal.captureProps} onFormSaved={dismissal.markClean} className="modal-layer" role="dialog" aria-modal="true" aria-label={title} onKeyDown={event => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismissal.requestClose(); }

  }}><button className="modal-backdrop" type="button" aria-label="关闭弹窗" disabled={busy} data-dialog-dismiss onClick={onClose} /><div className={`modal-card ${styles.modal}`} tabIndex={-1}><div className={`panel-title ${styles.modalTitle}`}><h2>{title}</h2><button className="icon-only" type="button" aria-label="关闭" disabled={busy} data-dialog-dismiss onClick={onClose}><X size={19} /></button></div>{children}</div></ModalLayer>;
}

const BILL_STATUS: Record<string, string> = { open: "未结清", partial: "部分结清", settled: "已结清", cancelled: "已撤销", refund_due: "待实际退款" };
function ReturnTraceLinks({ detail, permissions, busy, onInventory, onBill }: { detail: ReturnDocument; permissions: string[]; busy: boolean; onInventory?: (id: number) => void; onBill?: (id: number) => void }) {
  const [page, setPage] = useState(1), [jump, setJump] = useState("1");
  const canInventory = permissions.includes("inventory.read"), canFinance = permissions.includes("finance.read"), bills = canFinance ? detail.financial?.bills : undefined;
  const pages = Math.max(1, Math.ceil((bills?.length ?? 0) / 20)), current = Math.min(page, pages);
  function inventory(label: string, link: InventoryLink | null | undefined) {
    const valid = link && Number.isSafeInteger(link.id) && link.id > 0;
    return <div><span>{label}</span>{valid ? canInventory && onInventory ? <button type="button" className={styles.link} disabled={busy} data-dialog-dismiss onClick={() => onInventory(link.id)}>{link.documentNumber}</button> : <strong>{link.documentNumber}</strong> : <span className={styles.hint}>未找到关联库存单据，请核对原记录；不会用发货 / 收货编号代替。</span>}</div>;
  }
  return <section className={returnsStyle.trace} aria-label="退货单据溯源"><h3>关联库存单据</h3><div className={returnsStyle.documentLinks}>{inventory(detail.kind === "sales_return" ? "原销售发货库存单" : "原采购收货库存单", detail.sourceInventoryDocument)}{inventory(detail.kind === "sales_return" ? "本次退货入库单" : "本次退货出库单", detail.inventoryDocument)}</div>{!canInventory && <p className={styles.hint}>当前账号没有查看库存单据的权限。</p>}{canInventory && !onInventory && <p className={styles.hint}>库存单据窗口未连接，请联系管理员核对访问入口。</p>}
    {canFinance && <><h3>实际抵减账单</h3>{!detail.financial ? <p className={styles.hint}>尚无退货信用摘要，请刷新处理状态后核对。不能据此认定已抵减或已退款。</p> : !bills ? <p className={styles.hint}>关联账单尚未加载，请点击“刷新处理状态”读取最新抵减记录。</p> : !bills.length ? <p className={styles.hint}>本单信用尚未分配到应收 / 应付账单。请由财务核对原单往来后处理；没有可定位的抵减账单，不代表已退款。</p> : <><p className={styles.hint}>{bills.length === 1 ? "已找到本单实际抵减的账单。" : `已分配到 ${bills.length} 张账单，请选择需要查看的账单。`}以下待退款和未结金额是每张账单的当前余额，可能含其他退货或收付款影响。</p><div className="data-table-wrap"><table className={`data-table ${returnsStyle.billTable}`}><thead><tr><th>账单</th><th>方向</th><th>本退货抵减金额</th><th>账单当前未结</th><th>账单当前待退款</th><th>状态</th></tr></thead><tbody>{bills.slice((current - 1) * 20, current * 20).map(bill => <tr key={bill.billId}><td>{onBill && Number.isSafeInteger(bill.billId) && bill.billId > 0 ? <button type="button" className={styles.link} disabled={busy} data-dialog-dismiss onClick={() => onBill(bill.billId)}>查看抵减账单 {bill.billNumber}</button> : <strong>{bill.billNumber}</strong>}</td><td>{bill.direction === "receivable" ? "应收" : "应付"}</td><td>{money(bill.allocatedAmount)}</td><td>{money(bill.outstandingAmount)}</td><td>{money(bill.refundDueAmount)}</td><td>{BILL_STATUS[bill.status] ?? bill.status}</td></tr>)}</tbody></table></div>{bills.length > 20 && <div className={styles.pagination} data-workspace-filter><span>共 {bills.length} 张 · 第 {current} / {pages} 页</span><button type="button" className="icon-only" aria-label="账单上一页" disabled={current === 1} onClick={() => { setPage(current - 1); setJump(String(current - 1)); }}><ChevronLeft size={16} /></button><button type="button" className="icon-only" aria-label="账单下一页" disabled={current === pages} onClick={() => { setPage(current + 1); setJump(String(current + 1)); }}><ChevronRight size={16} /></button><input aria-label="抵减账单页码" type="number" min={1} max={pages} value={jump} onChange={event => setJump(event.target.value)} /><button type="button" className="button-link" onClick={() => { const next = Math.max(1, Math.min(pages, Math.trunc(Number(jump) || 1))); setPage(next); setJump(String(next)); }}>跳转</button></div>}{!onBill && <p className={styles.hint}>账单窗口未连接，请联系管理员核对访问入口。</p>}</>}</>}
  </section>;
}

export function ReturnsPage(props: Props) { return <ReturnsWorkspace key={props.companyId} {...props} />; }

function ReturnsWorkspace({ companyId, permissions, onChanged, detailTarget, onOpenInventoryDocument, onOpenSettlementBill }: Props) {
  const canPost = permissions.includes("records.correct") && permissions.includes("inventory.approve") && permissions.includes("inventory.write");
  const [kind, setKind] = useState<Kind>(() => permissions.includes("orders.read") ? "sales_return" : "purchase_return");
  const [data, setData] = useState<ListPayload>({ returns: [], total: 0, page: 1, pageSize: 20, sources: [] });
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [customerFilter, setCustomerFilter] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [jump, setJump] = useState("1");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [mode, setMode] = useState<Mode>(null);
  const [detail, setDetail] = useState<ReturnDocument | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [sources, setSources] = useState<SourceOption[]>([]);
  const [sourcePool, setSourcePool] = useState<SourceOption[]>([]);
  const [selectedKey, setSelectedKey] = useState("");
  const [source, setSource] = useState<Source | null>(null);
  const [sourceQuery, setSourceQuery] = useState("");
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceSearching, setSourceSearching] = useState(false);
  const [businessDate, setBusinessDate] = useState(() => businessToday());
  const [reason, setReason] = useState("");
  const [quantities, setQuantities] = useState<Record<number, string>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [modalError, setModalError] = useState("");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const busyRef = useRef(false);
  const committed = useRef(false);
  const modeRef = useRef<Mode>(null);
  const active = useRef({ mounted: true, companyId, epoch: 0 });
  const listSequence = useRef(0), searchSequence = useRef(0);
  const sourceSequence = useRef(0);
  const detailSequence = useRef(0);
  const modalBody = useRef<HTMLDivElement>(null);
  const requestIdentity = useRef<{ signature: string; key: string; payload: ReturnPostBody; uncertain: boolean } | null>(null);
  const locked = busy || uncertain;
  const today = businessToday();
  const totalPages = Math.max(1, Math.ceil(data.total / pageSize));
  const expectedSourceType: SourceType = kind === "sales_return" ? "sales_shipment" : "purchase_receipt";
  const selectedOption = sourcePool.find(item => sourceKey(item) === selectedKey);
  const sourceCandidates = mergeSources(sources, selectedOption ? [selectedOption] : []).filter(item => item.sourceType === expectedSourceType);
  const pendingLines = source?.lines.filter(line => scaled(line.remainingQuantity) > BigInt(0)) || [];

  useEffect(() => {
    const scope = active.current;
    scope.mounted = true; scope.companyId = companyId; scope.epoch++;
    return () => { scope.mounted = false; scope.epoch++; };
  }, [companyId]);

  const reloadList = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++listSequence.current, epoch = active.current.epoch;
    const current = () => active.current.mounted && active.current.companyId === companyId && active.current.epoch === epoch && sequence === listSequence.current && !signal?.aborted;
    setLoading(true); setLoadError(""); setJump(String(page));
    try {
      const params = new URLSearchParams({ companyId: String(companyId), page: String(page), pageSize: String(pageSize), q: query, kind });
      if (customerFilter) params.set("customerId", String(customerFilter));
      const payload = checkedList(await requestJson<ListPayload>(`/api/returns?${params}`, { signal }));
      if (!current()) return;
      setData(payload); const pages = Math.max(1, Math.ceil(payload.total / pageSize)); if (page > pages) setPage(pages);
    } catch (error) { if (current()) setLoadError(error instanceof Error ? error.message : "退货单加载失败"); throw error; }
    finally { if (current()) setLoading(false); }
  }, [companyId, page, pageSize, query, kind, customerFilter]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => { void reloadList(controller.signal).catch(() => {}); }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [reloadList, refresh]);

  useEffect(() => {
    if (!mode || (!modalError && !Object.values(errors).some(Boolean))) return;
    const frame = window.requestAnimationFrame(() => {
      const field = modalBody.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
      const target = field || modalBody.current?.querySelector<HTMLElement>('[role="alert"]');
      field?.focus(); target?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [mode, errors, modalError]);

  function closeModal() {
    if (busyRef.current || requestIdentity.current?.uncertain || !active.current.mounted) return;
    sourceSequence.current++; searchSequence.current++; detailSequence.current++; modeRef.current = null; setMode(null); setErrors({}); setModalError(""); requestIdentity.current = null;
  }
  function openInventoryDocument(id: number) { if (busyRef.current || requestIdentity.current?.uncertain || !active.current.mounted || !permissions.includes("inventory.read") || !onOpenInventoryDocument || !Number.isSafeInteger(id) || id < 1) return; closeModal(); onOpenInventoryDocument(id); }
  function openSettlementBill(id: number) { if (busyRef.current || requestIdentity.current?.uncertain || !active.current.mounted || !permissions.includes("finance.read") || !onOpenSettlementBill || !Number.isSafeInteger(id) || id < 1) return; closeModal(); onOpenSettlementBill(id); }
  function changeKind(value: Kind) { if (busyRef.current || requestIdentity.current?.uncertain || modeRef.current === "create") return; setKind(value); setPage(1); setQuery(""); setQueryInput(""); if (value !== "sales_return") setCustomerFilter(null); }
  function openCreate() {
    if (!active.current.mounted || !canPost || busyRef.current || requestIdentity.current?.uncertain || modeRef.current === "create") return;
    sourceSequence.current++; searchSequence.current++; detailSequence.current++; committed.current = false;
    modeRef.current = "create"; setMode("create"); setDetailId(null); setDetailLoading(false); setSource(null); setSourceLoading(false); setSourceSearching(false); setSelectedKey(""); setSources(data.sources); setSourcePool(data.sources); setSourceQuery("");
    setBusinessDate(businessToday()); setReason(""); setQuantities({}); setConfirmed(false); setErrors({}); setModalError(""); requestIdentity.current = null; setUncertain(false);
  }
  const openDetail = useCallback(async (id: number, scopedCustomer?: number) => {
    if (!active.current.mounted || busyRef.current || requestIdentity.current?.uncertain || modeRef.current === "create") return;
    const sequence = ++detailSequence.current, epoch = active.current.epoch;
    const current = () => active.current.mounted && active.current.companyId === companyId && active.current.epoch === epoch && sequence === detailSequence.current;
    sourceSequence.current++; searchSequence.current++; modeRef.current = "detail";
    setMode("detail"); setDetailId(id); setDetail(null); setDetailLoading(true); setErrors({}); setModalError(""); requestIdentity.current = null;
    try {
      const params = new URLSearchParams({ companyId: String(companyId), id: String(id) });
      if (scopedCustomer) params.set("customerId", String(scopedCustomer));
      const payload = await requestJson<{ returnDocument: ReturnDocument }>(`/api/returns?${params}`);
      if (!current()) return;
      const value = checkedDetail(payload.returnDocument); if (value.id !== id) throw new Error("返回的退货详情与当前单据不一致"); setDetail(value); setKind(value.kind);
    } catch (error) { if (current()) setModalError(error instanceof Error ? error.message : "退货详情读取失败"); }
    finally { if (current()) setDetailLoading(false); }
  }, [companyId]);
  const targetId = detailTarget?.id, targetCustomer = detailTarget?.customerId, targetRequestKey = detailTarget?.requestKey;
  useEffect(() => {
    if (!targetId && !targetCustomer) return;
    const timer = window.setTimeout(() => {
      if (busyRef.current || requestIdentity.current?.uncertain || modeRef.current === "create") { setFeedback("当前有未完成的退货操作，请先保存或取消，再重新打开目标单据。"); return; }
      setCustomerFilter(targetCustomer || null); setPage(1); setQuery(""); setQueryInput("");
      if (targetCustomer) setKind("sales_return");
      if (targetId) void openDetail(targetId, targetCustomer);
      else { detailSequence.current++; modeRef.current = null; setMode(null); }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [targetId, targetCustomer, targetRequestKey, openDetail]);
  async function searchSources() {
    if (!active.current.mounted || busyRef.current || requestIdentity.current?.uncertain || modeRef.current !== "create") return;
    const sequence = ++searchSequence.current, epoch = active.current.epoch;
    const current = () => active.current.mounted && active.current.companyId === companyId && active.current.epoch === epoch && sequence === searchSequence.current && modeRef.current === "create";
    setSourceSearching(true); setModalError("");
    try {
      const params = new URLSearchParams({ companyId: String(companyId), pageSize: "1", kind, q: sourceQuery.trim() });
      if (customerFilter) params.set("customerId", String(customerFilter));
      const payload = checkedList(await requestJson<ListPayload>(`/api/returns?${params}`));
      if (!current()) return;
      setSources(payload.sources); setSourcePool(current => mergeSources(current, payload.sources));
    } catch (error) { if (current()) setModalError(error instanceof Error ? error.message : "来源搜索失败"); }
    finally { if (current()) setSourceSearching(false); }
  }
  async function selectSource(value: string) {
    if (!active.current.mounted || busyRef.current || requestIdentity.current?.uncertain || modeRef.current !== "create") return;
    const sequence = ++sourceSequence.current, epoch = active.current.epoch;
    const current = () => active.current.mounted && active.current.companyId === companyId && active.current.epoch === epoch && sequence === sourceSequence.current && modeRef.current === "create";
    setSelectedKey(value); setSource(null); setQuantities({}); setConfirmed(false); setErrors({}); setModalError("");
    const option = sourcePool.find(item => sourceKey(item) === value);
    if (!option) { setSourceLoading(false); return; }
    setSourceLoading(true);
    try {
      const params = new URLSearchParams({ companyId: String(companyId), sourceType: option.sourceType, sourceId: String(option.id) });
      if (customerFilter) params.set("customerId", String(customerFilter));
      const payload = await requestJson<{ source: Source }>(`/api/returns?${params}`);
      if (!current()) return;
      if (!payload?.source || payload.source.id !== option.id || payload.source.sourceType !== option.sourceType || !Array.isArray(payload.source.lines)
        || !payload.source.lines.every(line => validId(line.id) && decimal(line.remainingQuantity) && decimal(line.quantity))) throw new Error("来源单据与明细响应不完整，请重新读取");
      setSource(payload.source);
    } catch (error) { if (current()) setModalError(error instanceof Error ? error.message : "来源明细读取失败"); }
    finally { if (current()) setSourceLoading(false); }
  }
  async function submitReturn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busyRef.current || committed.current || !active.current.mounted || modeRef.current !== "create") return;
    if (requestIdentity.current?.uncertain) { await performReturn(undefined, event.currentTarget); return; }
    if (!canPost || !permissions.includes(source?.sourceType === "purchase_receipt" ? "suppliers.read" : "orders.read")) { setModalError("当前账号没有审核此类退货的权限。"); return; }
    if (sourceLoading || sourceSearching) return;
    const next: Errors = {};
    if (!source) next.source = "请选择已过账来源单据并等待明细加载";
    if (!isStrictCalendarDate(businessDate) || businessDate > today || (source && businessDate < source.businessDate)) next.businessDate = "退货日期不能早于原发收货日期或晚于今天";
    if (reason.trim().length < 4) next.reason = "请填写至少4个字符的退货原因";
    if (!confirmed) next.confirmed = "请确认实际退货及库存影响";
    const lines: Array<{ sourceLineId: number; quantity: string }> = [];
    for (const line of pendingLines) {
      const quantity = (quantities[line.id] || "").trim();
      if (!quantity || /^0(?:\.0+)?$/.test(quantity)) continue;
      const error = quantityError(quantity);
      if (error) next[`${line.id}.quantity`] = error;
      else if (scaled(quantity) > scaled(line.remainingQuantity)) next[`${line.id}.quantity`] = `最多可退 ${line.remainingQuantity} ${line.unit}`;
      lines.push({ sourceLineId: line.id, quantity });
    }
    if (!lines.length || lines.length > 100) next.lines = "本次应选择1至100条实际退货明细";
    setErrors(next);
    if (Object.values(next).some(Boolean) || !source) { setModalError("尚未过账，请修正标红内容。"); return; }
    const payload: ReturnPostBody = { companyId, action: "post", sourceType: source.sourceType, sourceId: source.id, businessDate, reason: reason.trim(), lines };
    try { Object.assign(payload,businessFieldPayload(event.currentTarget)); }
    catch (e) { setModalError(e instanceof Error?e.message:"请核对自定义字段");return; }
    await performReturn(payload, event.currentTarget);
  }
  async function performReturn(payload: ReturnPostBody | undefined, form: HTMLFormElement) {
    if (busyRef.current || committed.current || !active.current.mounted || modeRef.current !== "create") return;
    if (!requestIdentity.current?.uncertain) {
      if (!payload) return;
      const signature = JSON.stringify(payload);
      if (requestIdentity.current?.signature !== signature) requestIdentity.current = { signature, key: crypto.randomUUID(), payload: JSON.parse(signature) as ReturnPostBody, uncertain: false };
    }
    const pending = requestIdentity.current!, epoch = active.current.epoch;
    const current = () => active.current.mounted && active.current.companyId === companyId && active.current.epoch === epoch;
    busyRef.current = true; setBusy(true); setModalError("");
    try {
      let result: MutationPayload;
      try {
        result = checkedMutation(await requestJson<MutationPayload>("/api/returns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...pending.payload, requestId: pending.key }), signal: AbortSignal.timeout(45000) }), pending.payload);
      } catch (failure) {
        // A later authorization/conflict response cannot disprove an earlier lost success.
        pending.uncertain = pending.uncertain || !(failure instanceof ReturnRequestError && failure.status >= 400 && failure.status < 500 && failure.status !== 408);
        if (current()) { setUncertain(pending.uncertain); setModalError(pending.uncertain ? `暂时无法确认是否已经过账。原内容和请求编号已锁定，请点击“重试确认上次结果”，不要另建相同退货。${failure instanceof ReturnRequestError ? ` 本次提示：${failure.message}` : ""}` : failure instanceof Error ? failure.message : "退货操作失败"); }
        return;
      }
      if (!current()) return;
      committed.current = true; requestIdentity.current = null; setUncertain(false); notifyWorkspaceFormSaved(form);
      sourceSequence.current++; searchSequence.current++; detailSequence.current++; modeRef.current = "detail";
      setDetail(result.returnDocument); setDetailId(result.returnDocument.id); setDetailLoading(false); setMode("detail"); setErrors({});
      const message = `退货库存已过账：${result.returnDocument.returnNumber}；${financialLabel(result.returnDocument.financialStatus)}`;
      const confirmedMessage = result.replayed ? `${message}（此前已成功，未重复执行）` : message;
      setFeedback(`${confirmedMessage}。正在刷新关联视图…`);
      const refreshed = await Promise.allSettled([reloadList(), Promise.resolve().then(() => { if (current()) return onChanged?.(); })]);
      if (current()) setFeedback(refreshed.some(item => item.status === "rejected") ? `${confirmedMessage}。退货已保存，但列表或关联视图刷新失败，请手动刷新核对，不要重复提交。` : confirmedMessage);
    } finally { busyRef.current = false; if (current()) setBusy(false); }
  }

  const operation = kind === "sales_return" ? "销售退货入库" : "采购退货出库";
  return <div className={`page-stack ${styles.workspace}`}>
    <div className="section-heading"><div><span className="eyebrow">退货管理</span><h1>销售与采购退货</h1></div><div className="button-row"><button className="icon-text-btn" disabled={loading || locked} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} />刷新</button>{canPost && <button className="primary-btn" disabled={loading || !!loadError || locked || mode === "create"} onClick={openCreate}><Plus size={16} />{operation}</button>}</div></div>
    {feedback && <div className={styles.success} role="status"><CheckCircle2 size={18} /><span>{feedback}</span><button type="button" aria-label="关闭成功提示" onClick={() => setFeedback("")}><X size={16} /></button></div>}
    <nav className="customer-workspace-tabs" aria-label="退货类别">{permissions.includes("orders.read") && <button className={kind === "sales_return" ? "active" : ""} onClick={() => changeKind("sales_return")}>销售退货</button>}{permissions.includes("suppliers.read") && <button className={kind === "purchase_return" ? "active" : ""} onClick={() => changeKind("purchase_return")}>采购退货</button>}<OperationsExportButton companyId={companyId} module="returns" permissions={permissions} filters={{ q: query, kind, customerId: customerFilter ?? undefined }} disabled={loading || !!loadError} /></nav>
    {customerFilter && <div className="button-row"><span className="muted" role="status">仅查看客户 #{customerFilter} 的销售退货</span><button type="button" className="icon-text-btn" onClick={() => { setCustomerFilter(null); setPage(1); }}>清除客户筛选</button></div>}
    <article className="panel"><form className={`table-toolbar ${styles.toolbar}`} onSubmit={event => { event.preventDefault(); setPage(1); setQuery(queryInput.trim()); }}><label data-workspace-filter className="search-box"><Search size={16} /><input aria-label="搜索退货单" value={queryInput} maxLength={120} placeholder="退货单号 / 来源单号 / 往来方" onChange={event => setQueryInput(event.target.value)} /></label><button className="icon-text-btn" type="submit">查询</button><span className="muted">共 {data.total} 笔</span></form>
      {loadError ? <div className={styles.empty} role="alert"><AlertCircle size={28} /><strong>{loadError}</strong><button className="icon-text-btn" onClick={() => setRefresh(value => value + 1)}>重新加载</button></div> : <ConfigurableDataTable<ReturnDocument> customEntityType={kind} tableId={kind === "sales_return" ? "returns.sales" : "returns.purchase"} tableLabel={kind === "sales_return" ? "销售退货" : "采购退货"} rows={data.returns} rowKey="id" loading={loading}
        empty={<><Undo2 size={28} /><strong>{query ? "没有符合条件的退货单" : "暂无退货记录"}</strong></>}
        columns={[
          { key: "returnNumber", label: "退货单号", defaultWidth: 210, requiredVisible: true, render: item => <button className={styles.link} onClick={() => void openDetail(item.id)}>{item.returnNumber}</button> },
          { key: "partyName", label: "往来方", defaultWidth: 200, render: item => item.partyName },
          { key: "sourceNumber", label: "来源单据", defaultWidth: 210, render: item => item.sourceNumber },
          { key: "warehouseName", label: "仓库", defaultWidth: 160, render: item => item.warehouseName },
          { key: "businessDate", label: "退货日期", defaultWidth: 120, render: item => item.businessDate },
          { key: "amountIncludingTax", label: "退货含税金额", defaultWidth: 160, render: item => money(item.amountIncludingTax) },
          { key: "financialStatus", label: "财务处理", defaultWidth: 160, render: item => <span className={`${styles.status} ${item.financialStatus === "credited" ? styles.approved : styles.partial_received}`}>{financialLabel(item.financialStatus)}</span> },
          { key: "actions", label: "操作", defaultWidth: 90, requiredVisible: true, allowFreeze: false, render: item => <button className={styles.link} onClick={() => void openDetail(item.id)}>详情</button> },
        ]} />}
      <div className={styles.pagination}><span>共 {data.total} 笔</span><select aria-label="每页条数" value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }}>{[20, 50, 100].map(size => <option key={size} value={size}>{size}条/页</option>)}</select><button className="icon-only" aria-label="上一页" disabled={loading || page <= 1} onClick={() => setPage(value => value - 1)}><ChevronLeft size={16} /></button><span>{page} / {totalPages}</span><button className="icon-only" aria-label="下一页" disabled={loading || page >= totalPages} onClick={() => setPage(value => value + 1)}><ChevronRight size={16} /></button><form data-workspace-filter onSubmit={event => { event.preventDefault(); const target = Number(jump); if (Number.isInteger(target) && target >= 1 && target <= totalPages) setPage(target); }}><label>前往 <input type="number" min={1} max={totalPages} value={jump} aria-label="跳转页码" onChange={event => setJump(event.target.value)} /> 页</label><button className="icon-text-btn" disabled={loading || !Number.isInteger(Number(jump)) || Number(jump) < 1 || Number(jump) > totalPages}>跳转</button></form></div>
    </article>

    {mode && <Modal key={mode} title={mode === "create" ? `审核${operation}` : `退货详情${detail ? ` · ${detail.returnNumber}` : ""}`} busy={locked} onClose={closeModal}><div className={styles.modalBody} ref={modalBody}>
      {modalError && <div className={styles.error} role="alert"><AlertCircle size={18} /><span>{modalError}</span>{mode === "detail" && detailId !== null && <button className={styles.link} disabled={locked} data-dialog-dismiss onClick={() => void openDetail(detailId)}>重新加载</button>}{mode === "create" && selectedKey && !uncertain && <button className={styles.link} type="button" disabled={locked || sourceLoading} onClick={() => void selectSource(selectedKey)}>刷新来源数量</button>}</div>}
      {mode === "create" && <form noValidate onSubmit={submitReturn}><fieldset className={styles.fieldset} disabled={locked}>
        <div className={styles.lineToolbar}><strong>{kind === "sales_return" ? "选择实际已发货的单据" : "选择实际已收货的单据"}</strong><label data-workspace-filter className="search-box"><Search size={15} /><input aria-label="搜索已过账来源" maxLength={120} value={sourceQuery} placeholder="原发货/收货单号或往来方" onChange={event => setSourceQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void searchSources(); } }} /></label><button className="icon-text-btn" type="button" disabled={sourceSearching} onClick={() => void searchSources()}>{sourceSearching ? "搜索中…" : "搜索来源"}</button></div>
        <div className={`form-grid ${returnsStyle.spaced}`}><label className="wide"><span>已过账来源单据 *</span><select value={selectedKey} aria-invalid={!!errors.source} onChange={event => void selectSource(event.target.value)}><option value="">请选择来源单据</option>{sourceCandidates.map(item => <option key={sourceKey(item)} value={sourceKey(item)}>{item.documentNumber} · {item.partyName} · {item.warehouseName} · {item.businessDate}</option>)}</select><FieldError message={errors.source} /><small className={styles.hint}>最多显示100条候选，可按单号搜索更多。原仓库、原批次不可更改。</small></label></div>
        {sourceLoading && <div className={styles.empty}>正在核对来源及剩余可退数量…</div>}
        {source && !sourceLoading && <>
          <div className={`form-grid ${returnsStyle.spaced}`}><label><span>{kind === "sales_return" ? "退回仓库" : "退货出库仓库"}</span><input readOnly value={source.warehouseName} /></label><label><span>实际退货日期 *</span><input type="date" min={source.businessDate} max={today} value={businessDate} aria-invalid={!!errors.businessDate} onChange={event => { setBusinessDate(event.target.value); setConfirmed(false); }} /><FieldError message={errors.businessDate} /></label></div>
          <div className={styles.lineToolbar}><strong>实际退货明细</strong><button className="icon-text-btn" type="button" data-dirty-action onClick={() => { setQuantities(Object.fromEntries(pendingLines.slice(0, 100).map(line => [line.id, line.remainingQuantity]))); setConfirmed(false); }}>{pendingLines.length > 100 ? "填入前100行可退数量" : "填入全部可退数量"}</button><button className="icon-text-btn" type="button" data-dirty-action onClick={() => { setQuantities({}); setConfirmed(false); }}>清空本次数量</button></div>
          <FieldError message={errors.lines} />
          <div className={`data-table-wrap ${returnsStyle.quantityTable}`}><table className="data-table"><thead><tr><th>原商品</th><th>原批次</th><th>原发 / 收数量</th><th>累计已退</th><th>剩余可退</th><th>本次实际退货</th><th>原行含税金额</th></tr></thead><tbody>{!pendingLines.length ? <tr><td colSpan={7} className={styles.empty}>此来源已无可退数量</td></tr> : pendingLines.map(line => <tr key={line.id}><td><strong>{line.productCode}</strong><div>{line.productName}</div></td><td>{line.batchNumber || "无批次"}</td><td>{line.quantity} {line.unit}</td><td>{line.returnedQuantity}</td><td>{line.remainingQuantity}</td><td><input inputMode="decimal" maxLength={19} aria-label={`${line.id}行实际退货数量`} aria-invalid={!!errors[`${line.id}.quantity`]} value={quantities[line.id] || ""} placeholder="本次不退" onChange={event => { setQuantities(current => ({ ...current, [line.id]: event.target.value })); setConfirmed(false); }} /><FieldError message={errors[`${line.id}.quantity`]} /></td><td>{money(line.amountIncludingTax)}</td></tr>)}</tbody></table></div>
          <p className={styles.hint}>本次退货金额由系统按原单实际成交金额分摊，不使用当前商品售价。采购退货还须满足原仓原批可用库存充足，不能占用预留库存。</p>
          <div className={`form-grid ${returnsStyle.spaced}`}><label className="wide"><span>退货原因 *</span><textarea rows={3} maxLength={500} value={reason} aria-invalid={!!errors.reason} onChange={event => setReason(event.target.value)} placeholder="说明实际退货的原因，至少4个字符" /><FieldError message={errors.reason} /></label></div>
          <div className={returnsStyle.warning}>退货不自动恢复原订单可发货或可收货数量，补发、补采需另行开单。库存与退货信用一并登记；实际退款需另行登记，不代表已退款或结清。已开票退货请另行核对税票红冲。</div>
          <BusinessFields entityType={kind} companyId={companyId}/>
          <label className={returnsStyle.confirm}><input type="checkbox" checked={confirmed} aria-invalid={!!errors.confirmed} onChange={event => setConfirmed(event.target.checked)} />已核对实际退货数量、原仓原批和业务日期，确认审批并执行{kind === "sales_return" ? "入库" : "出库"}。</label><FieldError message={errors.confirmed} />
        </>}
      </fieldset><div className={styles.footer}><button type="button" className="secondary-btn" disabled={locked} data-dialog-dismiss onClick={closeModal}>取消</button><button type="submit" className="primary-btn" disabled={busy || (!uncertain && (!canPost || sourceLoading || sourceSearching || !source || !pendingLines.length))}>{busy ? "过账中…" : uncertain ? "重试确认上次结果" : `确认审核并${kind === "sales_return" ? "退货入库" : "退货出库"}`}</button></div></form>}
      {mode === "detail" && detailLoading && <div className={styles.empty}>正在读取退货单…</div>}
      {mode === "detail" && detail && !detailLoading && <>
        <BusinessValues entityType={detail.kind} companyId={companyId} recordId={detail.id}/>
        <div className={styles.summary}><div><span>退货类型</span><strong>{detail.kind === "sales_return" ? "销售退货入库" : "采购退货出库"}</strong></div><div><span>往来方</span><strong>{detail.partyName}</strong></div><div><span>来源单据</span><strong>{detail.sourceNumber}</strong></div><div><span>原仓库</span><strong>{detail.warehouseName}</strong></div><div><span>退货未税金额</span><strong>{money(detail.amountExcludingTax)}</strong></div><div><span>税额</span><strong>{money(detail.taxAmount)}</strong></div><div><span>退货含税金额</span><strong>{money(detail.amountIncludingTax)}</strong></div><div><span>财务处理</span><strong>{financialLabel(detail.financialStatus)}</strong></div></div>
        <div className={detail.financialStatus === "credited" ? returnsStyle.financeNote : returnsStyle.warning}><PackageCheck size={18} /><span>{detail.financialStatus === "credited" ? "库存已过账，退货信用已生成。信用额度不等于实际退款，抵减、退款与税票处理须分别核对。" : "退货库存已过账，财务处理尚未确认完成。不得据此认定已退款、已抵减应收应付或已结清。"}</span></div>
        {detail.financial && permissions.includes("finance.read") && <section className={returnsStyle.financialSummary} aria-label="真实退货信用摘要">
          <h3>退货信用 · {detail.financial.creditNumber}</h3>
          <div className={styles.summary}><div><span>本单信用金额</span><strong>{money(detail.financial.amount)}</strong></div><div><span>已分配抵减账单</span><strong>{money(detail.financial.appliedAmount)}</strong></div><div><span>尚未分配金额</span><strong>{money(detail.financial.unallocatedAmount)}</strong></div><div><span>关联账单合计待退款</span><strong>{money(detail.financial.refundDueAmount)}</strong></div></div>
          <p className={styles.hint}>尚未分配信用用于抵减该来源尚未确认的往来金额，不是可提现余额。“关联账单合计待退款”包含这些账单关联的其他退货影响，不是此退货单独可退的额度。请到往来台账按账单登记实际退款。</p>
          <p className={styles.hint}>已开票退货需另行核对税票红冲；此信用记录不是红字发票。</p>
        </section>}
        {!detail.financial && !permissions.includes("finance.read") && <p className={styles.hint}>当前账号没有财务查看权限，退货信用金额与退款情况请由财务人员核对。</p>}
        <div className={styles.detailActions}><button className="icon-text-btn" disabled={busy} onClick={() => void openDetail(detail.id)}><RefreshCw size={15} />刷新处理状态</button></div>
        <ReturnTraceLinks key={detail.id} detail={detail} permissions={permissions} busy={busy} onInventory={onOpenInventoryDocument ? openInventoryDocument : undefined} onBill={onOpenSettlementBill ? openSettlementBill : undefined} />
        <div className="data-table-wrap"><table className={`data-table ${returnsStyle.detailTable}`}><thead><tr><th>商品</th><th>原批次</th><th>实际退货</th><th>未税金额</th><th>税额</th><th>含税金额</th><th>库存成本金额</th><th>成本差额</th></tr></thead><tbody>{detail.lines?.map(line => <tr key={line.id}><td><strong>{line.productCode}</strong><div>{line.productName}</div></td><td>{line.batchNumber || "无批次"}</td><td>{line.quantity} {line.unit}</td><td>{money(line.amountExcludingTax)}</td><td>{money(line.taxAmount)}</td><td>{money(line.amountIncludingTax)}</td><td>{money(line.stockCostAmount)}</td><td>{money(line.costDifferenceAmount)}</td></tr>)}</tbody></table></div>
        <div className={styles.note}><span>退货日期：{detail.businessDate} · 操作人：{detail.createdBy}</span><span>原因：{detail.reason}</span><span>库存成本合计：{money(detail.stockCostAmount)} · 成本差额合计：{money(detail.costDifferenceAmount)}</span><span>成本差额为原成交未税金额与库存成本的差额统计，不等于已确认的会计损益。</span><span>原发收货及退货记录均保留；原订单不因退货自动恢复可发或可收数量。</span></div>
        <div className={styles.footer}><button type="button" className="secondary-btn" disabled={locked} data-dialog-dismiss onClick={closeModal}>关闭</button></div>
      </>}
    </div></Modal>}
  </div>;
}

function mergeSources(current: SourceOption[], incoming: SourceOption[]): SourceOption[] {
  return [...new Map([...current, ...incoming].map(item => [sourceKey(item), item])).values()];
}

export default ReturnsPage;
