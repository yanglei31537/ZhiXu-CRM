"use client";
import OperationsExportButton from "./OperationsExportButton";
import { BusinessFields, BusinessValues, businessFieldPayload } from "./BusinessFields";
import ConfigurableDataTable from "./ConfigurableDataTable";

import { AlertCircle, CheckCircle2, ChevronLeft, ChevronRight, Copy, Pencil, PackageCheck, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import ModalLayer, { notifyWorkspaceNavigation } from "./ModalLayer";
import { useDialogDismissGuard } from "./useDialogDismissGuard";
import { notifyWorkspaceFormSaved } from "./GuardedModalLayer";
import { businessToday, isStrictCalendarDate } from "../../lib/business-date";
import { inventorySourceRequestKey } from "../../lib/inventory-source-navigation";
import { purchaseCreditPreview } from "../../lib/purchase-credit";
import styles from "./PurchasingPage.module.css";

type Props = { companyId: number; permissions: string[]; targetId?: number | null; targetRequestKey?: string | number; onChanged?: () => void | Promise<void>; onOpenInventoryDocument?: (id: number) => boolean | void; onOpenReceipt?: (id: number) => boolean | void };
type Option = { id: number; code: string; name: string; status?: string };
type Product = Option & { specification: string; unit: string; taxRate: string };
type Warehouse = Option & { batchManaged: boolean };
type Options = { suppliers: Option[]; warehouses: Warehouse[]; products: Product[] };
type Status = "draft" | "approved" | "partial_received" | "received" | "cancelled" | "closed";
type OrderLine = {
  id: number; lineNumber: number; productId: number; productCode: string; productName: string; unit: string;
  quantity: string; receivedQuantity: string; remainingQuantity: string; closedQuantity?: string; unitPrice: string; taxRate: string;
  amountExcludingTax: string; taxAmount: string; amountIncludingTax: string; notes: string; productStatus?: string; specification?: string; currentProductUnit?: string;
};
type Receipt = {
  id: number; documentNumber: string; inventoryDocumentId: number; businessDate: string; notes: string;
  createdBy: string; createdAt: string; amountExcludingTax: string; taxAmount: string; amountIncludingTax: string;
  lines: Array<{ id: number; productCode: string; productName: string; quantity: string; batchNumber: string; amountIncludingTax: string }>;
};
type Order = {
  id: number; orderNumber: string; supplierId: number; supplierName: string; warehouseId: number; warehouseName: string;
  orderDate: string; expectedDate: string | null; status: Status; revision: number; notes: string; batchManaged: boolean;
  createdBy: string; approvedBy: string | null; cancelReason: string;
  amountExcludingTax: string; taxAmount: string; amountIncludingTax: string; quantity: string; receivedQuantity: string;
  closedQuantity?: string; remainingQuantity?: string; closeReason?: string | null; closedAt?: string | null; closedBy?: string | null;
  lines?: OrderLine[]; receipts?: Receipt[]; supplierStatus?: string; warehouseStatus?: string; copiedFrom?: { id: number; orderNumber: string; revision: number } | null;
  history?: Array<{ revision: number; action: string; reason: string; actor: string; createdAt: string }>;
};
type ListPayload = { orders: Order[]; total: number; page: number; pageSize: number; options: Options };
type DetailPayload = { order: Order; options: Options };
type MutationPayload = { order: Order; replayed: boolean; receipt?: { documentNumber: string; payable?: { id: number; billNumber: string; dueDate: string; amount: string } } };
type DraftLine = { key: string; id?: number; productId: string; quantity: string; unitPrice: string; taxPercent: string; notes: string; unitConflict?: string };
type ReceiveLine = { quantity: string; batchNumber: string };
type MutationAction = "create" | "update_draft" | "copy" | "approve" | "receive" | "cancel" | "close_remaining";
type Mode = "detail" | "version" | MutationAction | null;
type Errors = Record<string, string>;
const STATUS: Record<Status, string> = { draft: "草稿", approved: "待收货", partial_received: "部分收货", received: "已收齐", cancelled: "已取消", closed: "剩余采购已结束" };
const EMPTY_OPTIONS: Options = { suppliers: [], warehouses: [], products: [] };
const SIX_DECIMAL = /^\d{1,12}(?:\.\d{1,6})?$/;
const HISTORY_ACTIONS: Record<string, string> = { create: "创建草稿", update_draft: "修改草稿", copy: "复制新单", approve: "审核", receive: "登记收货", cancel: "取消", close_remaining: "结束剩余采购", baseline: "旧单首次完整记录" };

function scaled(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole || "0") * BigInt(1000000) + BigInt(fraction.padEnd(6, "0").slice(0, 6));
}
function quantityText(value: bigint): string {
  return `${value / BigInt(1000000)}.${(value % BigInt(1000000)).toString().padStart(6, "0")}`;
}
function remainingQuantity(order: Order): string {
  if (order.remainingQuantity !== undefined) return order.remainingQuantity;
  if (order.status === "cancelled" || order.status === "closed") return "0.000000";
  return quantityText(scaled(order.quantity) - scaled(order.receivedQuantity) - scaled(order.closedQuantity ?? "0"));
}
function canEndRemaining(order: Order): boolean {
  return ["approved", "partial_received"].includes(order.status) && scaled(remainingQuantity(order)) > BigInt(0);
}
function overdueArrival(order: Order, today: string): boolean {
  return Boolean(order.expectedDate && order.expectedDate < today && canEndRemaining(order));
}
function CloseSummary({ order }: { order: Order }) {
  if (order.status !== "closed") return null;
  return <div className={styles.closeNotice} role="note"><strong>剩余采购已结束，不代表全部收齐。</strong><span>结束原因：{order.closeReason || "未返回原因，请重新读取详情"}</span><span>操作人：{order.closedBy || "—"} · 时间：{order.closedAt ? new Date(order.closedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "—"}（北京时间）</span><span>原订购、累计收货、库存、应付及退货记录保留。本单不再继续收货；后续新增需求请新建或复制采购单。</span></div>;
}
function decimalError(value: string, positive: boolean): string {
  if (!SIX_DECIMAL.test(value.trim())) return "请输入数字，最多12位整数、6位小数";
  if (positive && scaled(value.trim()) <= BigInt(0)) return "数量必须大于0";
  return "";
}
function percentError(value: string): string {
  return /^\d{1,3}(?:\.\d{1,4})?$/.test(value) && Number(value) <= 100 ? "" : "税率应在0%至100%之间，最多4位小数";
}
function toRate(percent: string): string {
  return (Number(percent) / 100).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}
function fromRate(rate: string): string {
  return (Number(rate || "0") * 100).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}
function money(value: string): string {
  const [whole, fraction = ""] = String(value || "0").split(".");
  return `¥${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction.padEnd(2, "0").slice(0, 2)}`;
}
function newLine(): DraftLine {
  return { key: crypto.randomUUID(), productId: "", quantity: "1", unitPrice: "", taxPercent: "13", notes: "" };
}
class PurchaseRequestError extends Error { constructor(message: string, readonly status: number, readonly fieldErrors: Errors = {}) { super(message); } }
async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const payload = await response.json().catch(() => { if (response.ok) throw new Error("服务器响应不完整，暂时无法确认结果"); return {}; });
  if (!response.ok) throw new PurchaseRequestError(typeof payload?.error === "string" ? payload.error : `请求失败（${response.status}），请刷新后重试`, response.status, payload?.fieldErrors ?? {});
  return payload as T;
}
function checkedOrder(order: Order | undefined): Order {
  if (!order || !Number.isSafeInteger(order.id) || order.id <= 0 || !Number.isSafeInteger(order.revision) || order.revision <= 0 || !STATUS[order.status]
    || typeof order.orderNumber !== "string" || !order.orderNumber || !Array.isArray(order.lines) || !Array.isArray(order.receipts)
    || ![order.quantity, order.receivedQuantity, order.amountExcludingTax, order.taxAmount, order.amountIncludingTax].every(value => typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value))
    || !order.lines.every(line => line && Number.isSafeInteger(line.productId) && typeof line.unit === "string" && [line.quantity, line.unitPrice, line.taxRate, line.receivedQuantity, line.remainingQuantity].every(value => typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)))) throw new Error("服务器返回的采购单详情不完整");
  if (order.status === "closed" && (typeof order.closedQuantity !== "string" || !/^\d+(?:\.\d+)?$/.test(order.closedQuantity) || scaled(order.closedQuantity) <= BigInt(0)
    || typeof order.remainingQuantity !== "string" || !/^0(?:\.0+)?$/.test(order.remainingQuantity) || !order.closeReason?.trim() || !order.closedAt || !order.closedBy
    || !order.lines.every(line => typeof line.closedQuantity === "string" && /^\d+(?:\.\d+)?$/.test(line.closedQuantity) && /^0(?:\.0+)?$/.test(line.remainingQuantity)
      && scaled(line.quantity) === scaled(line.receivedQuantity) + scaled(line.closedQuantity))
    || scaled(order.quantity) !== scaled(order.receivedQuantity) + scaled(order.closedQuantity))) throw new Error("服务器未返回完整的剩余采购结束结果，暂时无法确认");
  return order;
}
function FieldError({ message }: { message?: string }) {
  return message ? <span className={styles.fieldError} role="alert">{message}</span> : null;
}
// Read-only nested tables deliberately avoid forms and do not dirty the surrounding workspace.
function PurchaseReadOnlyTable<T>({ label, rows, headers, renderRow }: { label: string; rows: readonly T[]; headers: readonly string[]; renderRow: (row: T, index: number) => ReactNode }) {
  const [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [jump, setJump] = useState("1");
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize)), currentPage = Math.min(page, totalPages);
  const go = (target: number) => { if (Number.isInteger(target) && target >= 1 && target <= totalPages) { setPage(target); setJump(String(target)); } };
  return <section className={styles.versionTable} data-workspace-filter aria-label={label}>
    <div className="data-table-wrap"><table className={`data-table ${styles.table}`}><thead><tr>{headers.map(header => <th key={header}>{header}</th>)}</tr></thead><tbody>{rows.length ? rows.slice((currentPage - 1) * pageSize, currentPage * pageSize).map((row, index) => renderRow(row, (currentPage - 1) * pageSize + index)) : <tr><td colSpan={headers.length}>暂无记录</td></tr>}</tbody></table></div>
    <div className={styles.pagination}><span>共 {rows.length} 条</span><select aria-label={`${label}每页条数`} value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); setJump("1"); }}>{[20, 50, 100].map(size => <option key={size} value={size}>{size}条/页</option>)}</select><button type="button" className="icon-only" aria-label={`${label}上一页`} disabled={currentPage <= 1} onClick={() => go(currentPage - 1)}><ChevronLeft size={16} /></button><span>{currentPage} / {totalPages}</span><button type="button" className="icon-only" aria-label={`${label}下一页`} disabled={currentPage >= totalPages} onClick={() => go(currentPage + 1)}><ChevronRight size={16} /></button><label>前往 <input aria-label={`${label}跳转页码`} type="number" min={1} max={totalPages} value={jump} onChange={event => setJump(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); go(Number(jump)); } }} /> 页</label><button type="button" className="icon-text-btn" disabled={!Number.isInteger(Number(jump)) || Number(jump) < 1 || Number(jump) > totalPages} onClick={() => go(Number(jump))}>跳转</button></div>
  </section>;
}
function Modal({ title, busy, onClose, children }: { title: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  const dismissal = useDialogDismissGuard({ busy, onClose });
  return <ModalLayer {...dismissal.captureProps} className="modal-layer" role="dialog" aria-modal="true" aria-label={title} onKeyDown={event => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismissal.requestClose(); }

  }}>
    <button className="modal-backdrop" type="button" aria-label="关闭弹窗" disabled={busy} data-dialog-dismiss onClick={onClose} />
    <div className={`modal-card ${styles.modal}`} tabIndex={-1}>
      <div className={`panel-title ${styles.modalTitle}`}><h2>{title}</h2><button className="icon-only" type="button" disabled={busy} aria-label="关闭" data-dialog-dismiss onClick={onClose}><X size={19} /></button></div>
      {children}
    </div>
  </ModalLayer>;
}

// Remounting isolates in-flight requests and draft state when the company changes.
export function PurchasingPage(props: Props) {
  return <PurchasingWorkspace key={props.companyId} {...props} />;
}

function PurchasingWorkspace({ companyId, permissions, targetId, targetRequestKey, onChanged, onOpenInventoryDocument, onOpenReceipt }: Props) {
  const canWrite = permissions.includes("suppliers.read") && permissions.includes("suppliers.write");
  const canApprove = permissions.includes("suppliers.read") && permissions.includes("inventory.approve");
  const canReceive = permissions.includes("suppliers.read") && permissions.includes("inventory.write");
  const canCredit = canReceive && permissions.includes("payments.write");
  const canCloseRemaining = canWrite && permissions.includes("inventory.approve");
  const [data, setData] = useState<ListPayload>({ orders: [], total: 0, page: 1, pageSize: 20, options: EMPTY_OPTIONS });
  const [options, setOptions] = useState<Options>(EMPTY_OPTIONS);
  const [productPool, setProductPool] = useState<Product[]>([]);
  const [query, setQuery] = useState("");
  const [queryInput, setQueryInput] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [jump, setJump] = useState("1");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [feedback, setFeedback] = useState("");
  const savedMessage = useRef("");
  const [mode, setMode] = useState<Mode>(null);
  const [detail, setDetail] = useState<Order | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [versionNumber, setVersionNumber] = useState<number | null>(null);
  const [versionDetail, setVersionDetail] = useState<Order | null>(null);
  const [modalError, setModalError] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const busyRef = useRef(false);
  const active = useRef(true), productSequence = useRef(0);
  const modalBodyRef = useRef<HTMLDivElement>(null);
  const requestIdentity = useRef<{ signature: string; key: string; payload: Record<string, unknown>; action: MutationAction; uncertain: boolean } | null>(null);
  const detailSequence = useRef(0);
  const renderSequence = detailSequence.current;
  const [supplierId, setSupplierId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [orderDate, setOrderDate] = useState(() => businessToday());
  const [expectedDate, setExpectedDate] = useState("");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [productQuery, setProductQuery] = useState("");
  const [productLoading, setProductLoading] = useState(false);
  const [businessDate, setBusinessDate] = useState(() => businessToday());
  const [receiveLines, setReceiveLines] = useState<Record<number, ReceiveLine>>({});
  const [receiptNotes, setReceiptNotes] = useState("");
  const [onCredit, setOnCredit] = useState(false);
  const [creditDueDate, setCreditDueDate] = useState("");
  const [reason, setReason] = useState("");
  const [confirmCloseRemaining, setConfirmCloseRemaining] = useState(false);
  const today = businessToday();
  const totalPages = Math.max(1, Math.ceil(data.total / pageSize));
  const pendingLines = detail?.lines?.filter(line => scaled(line.remainingQuantity) > BigInt(0)) || [];
  const receiptBatchManaged = detail?.batchManaged ?? false;
  const creditAmount = mode === "receive" && onCredit ? purchaseCreditPreview(pendingLines, receiveLines) : null;
  const draftMode = mode === "create" || mode === "update_draft" || mode === "copy";
  const locked = busy || uncertain;

  useEffect(() => { const details = detailSequence, products = productSequence; active.current = true; return () => { active.current = false; details.current++; products.current++; }; }, []);

  useEffect(() => {
    if (!mode || (!modalError && !Object.values(errors).some(Boolean))) return;
    const frame = window.requestAnimationFrame(() => {
      const field = modalBodyRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
      const target = field || modalBodyRef.current?.querySelector<HTMLElement>('[role="alert"]');
      field?.focus();
      target?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [errors, modalError, mode]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true); setLoadError(""); setJump(String(page));
      const params = new URLSearchParams({ companyId: String(companyId), page: String(page), pageSize: String(pageSize), q: query, status });
      void requestJson<ListPayload>(`/api/purchasing?${params}`, { signal: controller.signal }).then(payload => {
        if (controller.signal.aborted || !active.current) return;
        setData(payload); setOptions(payload.options); setProductPool(current => mergeProducts(current, payload.options.products));
        if (page > Math.max(1, Math.ceil(payload.total / pageSize))) setPage(Math.max(1, Math.ceil(payload.total / pageSize)));
      }).catch(error => { if (!controller.signal.aborted && active.current) { setLoadError(error instanceof Error ? error.message : "采购单加载失败"); if (savedMessage.current) setFeedback(`${savedMessage.current}。采购列表暂未刷新，请刷新核对，无需重复提交。`); } })
        .finally(() => { if (!controller.signal.aborted && active.current) setLoading(false); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [companyId, page, pageSize, query, status, refresh]);

  function fieldCheck(key: string, message: string) { setErrors(current => ({ ...current, [key]: message })); }
  function changeLine(key: string, patch: Partial<DraftLine>) {
    if (busyRef.current || requestIdentity.current?.uncertain || !active.current) return;
    setLines(current => current.map(line => line.key === key ? { ...line, ...patch } : line));
  }
  function closeModal() {
    if (busyRef.current || requestIdentity.current?.uncertain || !active.current) return;
    detailSequence.current++; productSequence.current++; setMode(null); setModalError(""); setErrors({}); requestIdentity.current = null; setUncertain(false);
  }
  function openReceiptSource(id: number, callback?: (id: number) => boolean | void) {
    if (mode !== "detail" || busyRef.current || requestIdentity.current?.uncertain || !active.current || !permissions.includes("inventory.read") || !permissions.includes("suppliers.read") || !Number.isSafeInteger(id) || id < 1 || !callback) return;
    if (callback(id) === false) return;
    notifyWorkspaceNavigation(); closeModal();
  }
  function openCreate() {
    if (!canWrite || busyRef.current || requestIdentity.current?.uncertain || !active.current) return;
    detailSequence.current++; productSequence.current++; savedMessage.current = "";
    setSupplierId(""); setWarehouseId(""); setOrderDate(businessToday()); setExpectedDate(""); setNotes("");
    setLines([newLine()]); setReason(""); setProductQuery(""); setProductLoading(false); setErrors({}); setModalError(""); setFeedback(""); requestIdentity.current = null; setUncertain(false); setMode("create");
  }
  const openDetail = useCallback(async (id: number) => {
    if (busyRef.current || requestIdentity.current?.uncertain || !active.current) return;
    const sequence = ++detailSequence.current;
    productSequence.current++; setProductLoading(false);
    setMode("detail"); setDetail(null); setVersionDetail(null); setVersionNumber(null); setDetailId(id); setDetailLoading(true); setModalError(""); setErrors({}); requestIdentity.current = null;
    try {
      const payload = await requestJson<DetailPayload>(`/api/purchasing?companyId=${companyId}&id=${id}`);
      if (!active.current || sequence !== detailSequence.current) return;
      const order = checkedOrder(payload.order); if (order.id !== id) throw new Error("返回的采购单与当前单据不一致，请重新读取");
      setDetail(order); setOptions(payload.options); setProductPool(current => mergeProducts(current, payload.options.products));
    } catch (error) { if (active.current && sequence === detailSequence.current) setModalError(error instanceof Error ? error.message : "采购单详情加载失败"); }
    finally { if (active.current && sequence === detailSequence.current) setDetailLoading(false); }
  }, [companyId]);
  const handledTarget = useRef<string | null>(null);
  useEffect(() => {
    const request = inventorySourceRequestKey(targetId, targetRequestKey);
    if (!permissions.includes("suppliers.read") || !request || handledTarget.current === request) return;
    let disposed = false;
    queueMicrotask(() => {
      if (disposed || !active.current) return;
      if (busyRef.current || requestIdentity.current?.uncertain || (mode && mode !== "detail" && mode !== "version")) {
        setFeedback("已收到其它窗口的采购来源请求；当前表单保留，关闭或完成后自动打开目标单据。"); return;
      }
      handledTarget.current = request; setFeedback(value => value.startsWith("已收到其它窗口的采购来源请求") ? "" : value); void openDetail(targetId!);
    });
    return () => { disposed = true; };
  }, [targetId, targetRequestKey, permissions, mode, busy, uncertain, openDetail]);
  async function openVersion(id: number, revision: number) {
    if (!active.current || busyRef.current || requestIdentity.current?.uncertain) return;
    const sequence = ++detailSequence.current;
    productSequence.current++; setVersionNumber(revision); setVersionDetail(null); setDetailId(id); setMode("version"); setDetailLoading(true); setModalError(""); setErrors({});
    try {
      const payload = await requestJson<DetailPayload & { versionSnapshot: Order }>(`/api/purchasing?companyId=${companyId}&id=${id}&version=${revision}`);
      if (!active.current || sequence !== detailSequence.current) return;
      const snapshot = checkedOrder(payload.versionSnapshot), current = checkedOrder(payload.order);
      if (snapshot.id !== id || snapshot.revision !== revision || current.id !== id) throw new Error("返回的历史版本不一致，请重新读取；不会用当前版替代旧版");
      setVersionDetail(snapshot); setDetail(current);
    } catch (error) { if (active.current && sequence === detailSequence.current) setModalError(error instanceof Error ? error.message : "采购历史版本读取失败"); }
    finally { if (active.current && sequence === detailSequence.current) setDetailLoading(false); }
  }
  function openDraft(next: "update_draft" | "copy") {
    if (!canWrite || !detail || !active.current || busyRef.current || requestIdentity.current?.uncertain) return;
    if (next === "update_draft" && (detail.status !== "draft" || scaled(detail.receivedQuantity) !== BigInt(0) || detail.receipts?.length)) return;
    detailSequence.current++; productSequence.current++; savedMessage.current = "";
    setSupplierId(String(detail.supplierId)); setWarehouseId(String(detail.warehouseId)); setOrderDate(next === "copy" ? businessToday() : detail.orderDate); setExpectedDate(next === "copy" ? "" : detail.expectedDate ?? ""); setNotes(detail.notes);
    setLines((detail.lines ?? []).map(line => ({ key: crypto.randomUUID(), ...(next === "update_draft" ? { id: line.id } : {}), productId: String(line.productId), quantity: line.quantity, unitPrice: line.unitPrice, taxPercent: fromRate(line.taxRate), notes: line.notes,
      ...(line.currentProductUnit != null && line.currentProductUnit !== line.unit ? { unitConflict: `原单单位为“${line.unit}”，当前商品单位为“${line.currentProductUnit}”。请重新选择商品并核对数量。` } : {}) })));
    setProductPool(current => mergeProducts(current, (detail.lines ?? []).map(line => ({ id: line.productId, code: line.productCode, name: line.productName, specification: line.specification ?? "", unit: line.currentProductUnit ?? line.unit, taxRate: line.taxRate, status: line.productStatus }))));
    setReason(""); setProductQuery(""); setProductLoading(false); setErrors({}); setModalError(""); setFeedback(""); requestIdentity.current = null; setUncertain(false); setMode(next);
  }
  function openAction(next: "approve" | "receive" | "cancel" | "close_remaining") {
    if (!active.current || busyRef.current || requestIdentity.current?.uncertain) return;
    if (next === "close_remaining" && (!canCloseRemaining || !detail || !canEndRemaining(detail))) return;
    detailSequence.current++; productSequence.current++;
    setErrors({}); setModalError(""); setReason(""); setConfirmCloseRemaining(false); setBusinessDate(businessToday()); setReceiptNotes("");
    setOnCredit(false); setCreditDueDate("");
    setReceiveLines(Object.fromEntries(pendingLines.map(line => [line.id, { quantity: "", batchNumber: "" }])));
    requestIdentity.current = null; setMode(next);
  }
  async function searchProducts() {
    if (!active.current || busyRef.current || requestIdentity.current?.uncertain) return;
    const sequence = ++productSequence.current, scope = detailSequence.current;
    setProductLoading(true); setModalError("");
    try {
      const params = new URLSearchParams({ companyId: String(companyId), productQuery: productQuery.trim(), pageSize: "1" });
      const payload = await requestJson<ListPayload>(`/api/purchasing?${params}`);
      if (!active.current || sequence !== productSequence.current || scope !== detailSequence.current) return;
      setOptions(current => ({ ...current, products: payload.options.products }));
      setProductPool(current => mergeProducts(current, payload.options.products));
    } catch (error) { if (active.current && sequence === productSequence.current && scope === detailSequence.current) setModalError(error instanceof Error ? error.message : "商品搜索失败"); }
    finally { if (active.current && sequence === productSequence.current && scope === detailSequence.current) setProductLoading(false); }
  }
  async function submitAction(action: MutationAction, body: Record<string, unknown>, form?: HTMLFormElement) {
    if (busyRef.current || !active.current || renderSequence !== detailSequence.current) return;
    if (action === "approve" ? !canApprove : action === "receive" ? !canReceive : action === "close_remaining" ? !canCloseRemaining : !canWrite) return;
    if (form && !requestIdentity.current?.uncertain && ["create","copy","update_draft","receive"].includes(action)) {
      try { body = { ...body, ...businessFieldPayload(form) }; }
      catch (error) { setModalError(error instanceof Error ? error.message : "请核对自定义字段"); return; }
    }
    busyRef.current = true; setBusy(true); setModalError("");
    const payload = { companyId, action, ...body };
    const signature = JSON.stringify(payload);
    if (!requestIdentity.current?.uncertain && requestIdentity.current?.signature !== signature) requestIdentity.current = { signature, key: crypto.randomUUID(), payload, action, uncertain: false };
    const request = requestIdentity.current!, sequence = detailSequence.current;
    try {
      let result: MutationPayload;
      try {
        result = await requestJson<MutationPayload>("/api/purchasing", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...request.payload, requestId: request.key }), signal: AbortSignal.timeout(45000),
        });
        checkedOrder(result?.order);
        if (request.action === "receive" && request.payload.creditDueDate) {
          const bill = result.receipt?.payable;
          if (!bill?.id || !bill.billNumber || bill.dueDate !== request.payload.creditDueDate || bill.amount !== creditAmount)
            throw new Error("暂时无法确认本次应付，请核对收货结果");
        }
        if (typeof result.replayed !== "boolean" || (request.payload.id != null && result.order.id !== request.payload.id)
          || (request.action === "copy" && result.order.id === request.payload.sourceOrderId)
          || (request.payload.revision != null && result.order.revision <= Number(request.payload.revision))
          || !({ create: ["draft"], update_draft: ["draft"], copy: ["draft"], approve: ["approved"], cancel: ["cancelled"], close_remaining: ["closed"], receive: ["partial_received", "received"] }[request.action]).includes(result.order.status)) throw new Error("提交结果与当前操作不一致，无法确认是否保存");
      } catch (error) {
        // A later 4xx cannot prove that an earlier disconnected request did not commit.
        request.uncertain = request.uncertain || !(error instanceof PurchaseRequestError && error.status >= 400 && error.status < 500 && error.status !== 408);
        if (active.current && sequence === detailSequence.current) {
          setUncertain(request.uncertain);
          setModalError(request.uncertain ? "暂时无法确认是否已经保存。原内容与请求编号已锁定，请点击“重试确认上次结果”，不要另建相同单据。" : error instanceof Error ? error.message : "操作失败，请重试");
          if (error instanceof PurchaseRequestError) setErrors(Object.fromEntries(Object.entries(error.fieldErrors).map(([field, message]) => {
            const match = /^lines\.(\d+)\.(.+)$/.exec(field); const line = match ? lines[Number(match[1])] : undefined;
            return [line && match ? `${line.key}.${match[2] === "taxRate" ? "taxPercent" : match[2]}` : field, String(message)];
          })));
        }
        return;
      }
      if (!active.current || sequence !== detailSequence.current) return;
      requestIdentity.current = null; setUncertain(false); detailSequence.current++; productSequence.current++;
      const savedSequence = detailSequence.current;
      if (form) notifyWorkspaceFormSaved(form);
      setDetail(result.order); setDetailId(result.order.id); setMode("detail"); setErrors({});
      const bill = result.receipt?.payable;
      const message = request.action === "create" ? "采购草稿已保存" : request.action === "update_draft" ? "采购草稿修改已保存，原版本保留" : request.action === "copy" ? "已复制并保存为独立采购草稿，原单未改变" : request.action === "approve" ? "采购单已审核，可以登记收货" : request.action === "cancel" ? "采购单已取消，历史记录保留" : request.action === "close_remaining" ? "剩余采购已结束，已收货、库存与往来记录未改变" : `收货已入库${result.receipt ? `：${result.receipt.documentNumber}` : ""}`;
      const confirmation = bill ? message + "，已确认应付 " + money(bill.amount) + "，到期日 " + bill.dueDate + "，账单 " + bill.billNumber + "。尚未付款" : message;
      savedMessage.current = result.replayed ? confirmation + "（已确认此前提交成功，未重复执行）" : confirmation;
      setFeedback(savedMessage.current);
      setRefresh(value => value + 1);
      // A secondary view refresh must not turn a committed purchase into a failed transaction.
      try { await onChanged?.(); } catch { if (active.current && savedSequence === detailSequence.current) setFeedback(`${savedMessage.current}。关联视图刷新失败，请刷新核对，无需重复提交。`); }
    } finally { busyRef.current = false; if (active.current) setBusy(false); }
  }
  function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current || !canWrite || !active.current || !draftMode) return;
    if (requestIdentity.current?.uncertain) { void submitAction(requestIdentity.current.action, {}, event.currentTarget); return; }
    const next: Errors = {};
    if (!supplierId) next.supplierId = "请选择供应商";
    else if (!options.suppliers.some(item => String(item.id) === supplierId)) next.supplierId = "原供应商已停用或不可用，请选择启用的供应商";
    if (!warehouseId) next.warehouseId = "请选择收货仓库";
    else if (!options.warehouses.some(item => String(item.id) === warehouseId)) next.warehouseId = "原仓库已停用或不可用，请选择启用的仓库";
    if (!isStrictCalendarDate(orderDate) || orderDate > today) next.orderDate = "订单日期不能为空，且不能晚于今天";
    if (expectedDate && (!isStrictCalendarDate(expectedDate) || expectedDate < orderDate)) next.expectedDate = "预计到货日期不能早于订单日期";
    if (lines.length === 0 || lines.length > 100) next.lines = "采购单需要1至100条商品明细";
    if (mode !== "create" && reason.trim().length < 4) next.reason = "请填写至少4个字符的修改或复制原因";
    for (const line of lines) {
      if (!line.productId) next[`${line.key}.productId`] = "请选择商品";
      else if (productPool.find(product => String(product.id) === line.productId)?.status && productPool.find(product => String(product.id) === line.productId)?.status !== "active") next[`${line.key}.productId`] = "原商品已停用，请选择启用的商品";
      next[`${line.key}.quantity`] = decimalError(line.quantity, true);
      next[`${line.key}.unitPrice`] = decimalError(line.unitPrice, false);
      next[`${line.key}.taxPercent`] = percentError(line.taxPercent);
      if (line.unitConflict) next[`${line.key}.productId`] = line.unitConflict;
    }
    setErrors(next);
    if (Object.values(next).some(Boolean)) { setModalError("请修正下方标红的内容后再保存。"); return; }
    const action = mode === "update_draft" ? "update_draft" : mode === "copy" ? "copy" : "create";
    if (action !== "create" && !detail) return;
    void submitAction(action, { supplierId: Number(supplierId), warehouseId: Number(warehouseId), orderDate, expectedDate: expectedDate || null, notes,
      ...(action === "update_draft" ? { id: detail!.id, revision: detail!.revision, reason: reason.trim() } : action === "copy" ? { sourceOrderId: detail!.id, sourceRevision: detail!.revision, reason: reason.trim() } : {}),
      lines: lines.map(line => ({ ...(action === "update_draft" && line.id ? { id: line.id } : {}), productId: Number(line.productId), quantity: line.quantity.trim(), unitPrice: line.unitPrice.trim(), taxRate: toRate(line.taxPercent), notes: line.notes })) }, event.currentTarget);
  }
  function submitReceive(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!detail) return;
    if (requestIdentity.current?.uncertain) { void submitAction(requestIdentity.current.action, {}, event.currentTarget); return; }
    const next: Errors = {};
    if (!isStrictCalendarDate(businessDate) || businessDate < detail.orderDate || businessDate > today) next.businessDate = "收货日期需在订单日期与今天之间";
    const selected: Array<{ purchaseOrderLineId: number; quantity: string; batchNumber: string }> = [];
    for (const line of pendingLines) {
      const value = receiveLines[line.id] || { quantity: "", batchNumber: "" };
      if (!value.quantity.trim() || /^0(?:\.0+)?$/.test(value.quantity.trim())) continue;
      const error = decimalError(value.quantity, true);
      if (error) next[`${line.id}.quantity`] = error;
      else if (scaled(value.quantity.trim()) > scaled(line.remainingQuantity)) next[`${line.id}.quantity`] = `最多可收 ${line.remainingQuantity} ${line.unit}`;
      if (receiptBatchManaged && !value.batchNumber.trim()) next[`${line.id}.batchNumber`] = "该仓库启用批次管理，请填写批次";
      selected.push({ purchaseOrderLineId: line.id, quantity: value.quantity.trim(), batchNumber: receiptBatchManaged ? value.batchNumber.trim() : "" });
    }
    if (!selected.length) next.lines = "至少填写一行大于0的本次收货数量";
    if (onCredit) {
      if (!canCredit) { setModalError("确认赊购应付需要收付款登记权限。"); return; }
      if (!isStrictCalendarDate(creditDueDate) || creditDueDate < businessDate) next.creditDueDate = "请填写有效到期日，不能早于收货日期";
      if (creditAmount === "0.00" && selected.length) next.lines = "本次含税金额为零，不能确认应付。可取消赊购后单独入库。";
      if (creditAmount === null && !Object.values(next).some(Boolean)) next.lines = "本次应付无法计算，请核对数量、单价和税率。";
    }
    setErrors(next);
    if (Object.values(next).some(Boolean)) { setModalError("收货尚未提交，请修正下方标红的内容。"); return; }
    void submitAction("receive", { id: detail.id, revision: detail.revision, businessDate, notes: receiptNotes, lines: selected, ...(onCredit ? { creditDueDate } : {}) }, event.currentTarget);
  }
  function submitCloseRemaining(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current || !active.current || !canCloseRemaining || !detail) return;
    if (requestIdentity.current?.uncertain) { void submitAction(requestIdentity.current.action, {}, event.currentTarget); return; }
    const next: Errors = {};
    if (!canEndRemaining(detail)) next.status = "当前单据已无可结束的待收数量，请重新读取单据核对。";
    if (reason.trim().length < 4 || reason.trim().length > 500) next.reason = "请填写4至500个字符的结束原因";
    if (!confirmCloseRemaining) next.confirmCloseRemaining = "请确认只结束待收余量，保留已发生的业务记录";
    setErrors(next);
    if (Object.values(next).some(Boolean)) { setModalError("尚未提交，请核对结束数量并补全下方标红内容。"); return; }
    void submitAction("close_remaining", { id: detail.id, revision: detail.revision, reason: reason.trim() }, event.currentTarget);
  }

  const modalTitle = mode === "version" ? `采购历史版本 · V${versionNumber ?? ""}` : mode === "create" ? "新建采购单" : mode === "update_draft" ? `编辑采购草稿 · ${detail?.orderNumber ?? ""}` : mode === "copy" ? `复制为新采购草稿 · 来源 ${detail?.orderNumber ?? ""}` : mode === "receive" ? "采购收货入库" : mode === "approve" ? "审核采购单" : mode === "cancel" ? "取消采购单" : mode === "close_remaining" ? `结束剩余采购 · ${detail?.orderNumber ?? ""}` : `采购单详情${detail ? ` · ${detail.orderNumber}` : ""}`;
  const actionEligible = detail && (detail.status === "approved" || detail.status === "partial_received");
  return <div className={`page-stack ${styles.workspace}`}>
    <div className="section-heading"><div><span className="eyebrow">采购管理</span><h1>采购订单</h1></div><div className="button-row"><button className="icon-text-btn" disabled={loading} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} />刷新</button>{canWrite && <button className="primary-btn" disabled={loading || !!loadError} onClick={openCreate}><Plus size={16} />新建采购单</button>}</div></div>
    {feedback && <div className={styles.success} role="status"><CheckCircle2 size={18} /><span>{feedback}</span><button type="button" aria-label="关闭成功提示" onClick={() => setFeedback("")}><X size={16} /></button></div>}
    <article className="panel">
      <form className={`table-toolbar ${styles.toolbar}`} onSubmit={event => { event.preventDefault(); setPage(1); setQuery(queryInput.trim()); }}>
        <label data-workspace-filter className="search-box"><Search size={16} /><input aria-label="搜索采购单" placeholder="采购单号 / 供应商" value={queryInput} onChange={event => setQueryInput(event.target.value)} maxLength={120} /></label>
        <select aria-label="采购状态" value={status} onChange={event => { setStatus(event.target.value); setPage(1); }}><option value="">全部状态</option>{Object.entries(STATUS).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select>
        <OperationsExportButton companyId={companyId} module="purchasing" permissions={permissions} filters={{ q: query, status }} disabled={loading || !!loadError} />
        <button className="icon-text-btn" type="submit">查询</button><span className="muted">共 {data.total} 单</span>
      </form>
      {loadError ? <div className={styles.empty} role="alert"><AlertCircle size={28} /><strong>{loadError}</strong><button className="icon-text-btn" onClick={() => setRefresh(value => value + 1)}>重新加载</button></div> : <ConfigurableDataTable<Order> tableId="purchasing.list" customEntityType="purchase_order" tableLabel="采购订单" rows={data.orders} rowKey="id" loading={loading}
        empty={<><PackageCheck size={28} /><strong>{query || status ? "没有符合条件的采购单" : "暂无采购单"}</strong>{canWrite && !query && !status && <button className="icon-text-btn" onClick={openCreate}>录入第一笔采购</button>}</>}
        columns={[
          { key: "orderNumber", label: "采购单号", defaultWidth: 210, requiredVisible: true, render: order => <button className={styles.link} onClick={() => void openDetail(order.id)}>{order.orderNumber}</button> },
          { key: "supplierName", label: "供应商", defaultWidth: 200, render: order => order.supplierName },
          { key: "warehouseName", label: "收货仓库", defaultWidth: 160, render: order => order.warehouseName },
          { key: "orderDate", label: "订单日期", defaultWidth: 120, render: order => order.orderDate },
          { key: "expectedDate", label: "预计到货", defaultWidth: 160, render: order => <>{order.expectedDate || "—"}{overdueArrival(order, today) && <small className={styles.overdue}>到货逾期（仍有待收）</small>}{order.status === "closed" && <small className={styles.hint}>剩余交付已结束</small>}</> },
          { key: "amountIncludingTax", label: "含税金额", defaultWidth: 150, cellClassName: styles.amount, render: order => money(order.amountIncludingTax) },
          { key: "quantity", label: "已收 / 订购数量", defaultWidth: 160, render: order => <>{order.receivedQuantity} / {order.quantity}</> },
          { key: "closedQuantity", label: "已终止数量", defaultWidth: 150, render: order => order.closedQuantity ?? "0.000000" },
          { key: "remainingQuantity", label: "待收数量", defaultWidth: 150, render: order => remainingQuantity(order) },
          { key: "status", label: "状态", defaultWidth: 170, render: order => <span className={`${styles.status} ${styles[order.status]}`}>{STATUS[order.status] || order.status}</span> },
          { key: "actions", label: "操作", defaultWidth: 90, requiredVisible: true, allowFreeze: false, render: order => <button className={styles.link} onClick={() => void openDetail(order.id)}>详情</button> },
        ]} />}
      <div className={styles.pagination}><span>共 {data.total} 条</span><select aria-label="每页条数" value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }}>{[20, 50, 100].map(size => <option key={size} value={size}>{size}条/页</option>)}</select><button className="icon-only" aria-label="上一页" disabled={loading || page <= 1} onClick={() => setPage(value => value - 1)}><ChevronLeft size={16} /></button><span>{page} / {totalPages}</span><button className="icon-only" aria-label="下一页" disabled={loading || page >= totalPages} onClick={() => setPage(value => value + 1)}><ChevronRight size={16} /></button><form data-workspace-filter onSubmit={event => { event.preventDefault(); const target = Number(jump); if (Number.isInteger(target) && target >= 1 && target <= totalPages) setPage(target); }}><label>前往 <input aria-label="跳转页码" type="number" min={1} max={totalPages} value={jump} onChange={event => setJump(event.target.value)} /> 页</label><button className="icon-text-btn" disabled={loading || !Number.isInteger(Number(jump)) || Number(jump) < 1 || Number(jump) > totalPages}>跳转</button></form></div>
    </article>

    {mode && <Modal key={mode} title={modalTitle} busy={locked} onClose={closeModal}>
      <div className={styles.modalBody} ref={modalBodyRef}>
        {modalError && <div className={styles.error} role="alert"><AlertCircle size={18} /><span>{modalError}</span>{!draftMode && !uncertain && detailId !== null && <button type="button" className={styles.link} disabled={busy} data-dialog-dismiss onClick={() => void (mode === "version" && versionNumber !== null ? openVersion(detailId, versionNumber) : openDetail(detailId))}>{mode === "version" ? "重新加载指定版本" : "重新加载单据"}</button>}</div>}
        {detailLoading && !draftMode && <div className={styles.empty}>正在读取采购单…</div>}
        {draftMode && <form noValidate onSubmit={submitCreate}>
          <fieldset disabled={locked} className={styles.fieldset}>
            {mode === "copy" && <p className={styles.confirm}>来源：{detail?.orderNumber} · V{detail?.revision}。这是待确认的新草稿，尚未保存；沿用原订购数量和未税单价，不继承原单号、审批、收货、库存或付款。请核对日期、数量和价格后保存。</p>}
            {mode === "update_draft" && <p className={styles.hint}>仅修改尚未审核、未收货的草稿。保存会生成新版本，并保留修改前的完整单据。</p>}
            <div className="form-grid">
              <label><span>供应商 *</span><select aria-label="供应商" aria-invalid={!!errors.supplierId} value={supplierId} onChange={event => { setSupplierId(event.target.value); fieldCheck("supplierId", event.target.value ? "" : "请选择供应商"); }}><option value="">请选择供应商</option>{supplierId && !options.suppliers.some(item => String(item.id) === supplierId) && <option value={supplierId} disabled>{detail?.supplierName || `供应商 #${supplierId}`}（已停用或不可用，请更换）</option>}{options.suppliers.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}</select><FieldError message={errors.supplierId} /></label>
              <label><span>收货仓库 *</span><select aria-label="收货仓库" aria-invalid={!!errors.warehouseId} value={warehouseId} onChange={event => { setWarehouseId(event.target.value); fieldCheck("warehouseId", event.target.value ? "" : "请选择仓库"); }}><option value="">请选择收货仓库</option>{warehouseId && !options.warehouses.some(item => String(item.id) === warehouseId) && <option value={warehouseId} disabled>{detail?.warehouseName || `仓库 #${warehouseId}`}（已停用或不可用，请更换）</option>}{options.warehouses.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}{item.batchManaged ? "（批次管理）" : ""}</option>)}</select><FieldError message={errors.warehouseId} /></label>
              <label><span>订单日期 *</span><input aria-label="订单日期" type="date" max={today} value={orderDate} aria-invalid={!!errors.orderDate} onChange={event => setOrderDate(event.target.value)} /><FieldError message={errors.orderDate} /></label>
              <label><span>预计到货日期</span><input aria-label="预计到货日期" type="date" min={orderDate} value={expectedDate} aria-invalid={!!errors.expectedDate} onChange={event => setExpectedDate(event.target.value)} /><FieldError message={errors.expectedDate} /></label>
              <label className="wide"><span>备注</span><textarea aria-label="采购备注" value={notes} onChange={event => setNotes(event.target.value)} maxLength={1000} rows={2} /></label>
              {mode !== "create" && <label className="wide"><span>{mode === "copy" ? "复制原因" : "修改原因"} *</span><textarea aria-label="采购操作原因" value={reason} onChange={event => setReason(event.target.value)} aria-invalid={!!errors.reason} maxLength={500} rows={2} /><FieldError message={errors.reason} /></label>}
            </div>
            <BusinessFields companyId={companyId} entityType="purchase_order" recordId={mode === "create" ? undefined : detail?.id} />
            {(!options.suppliers.length || !options.warehouses.length) && <p className={styles.hint}>请先在商品与供应商、仓库管理中建立启用的供应商和仓库。</p>}
            <div className={styles.lineToolbar}><strong>商品明细</strong><label data-workspace-filter className="search-box"><Search size={15} /><input aria-label="搜索候选商品" placeholder="商品编码 / 名称 / 规格" value={productQuery} maxLength={120} onChange={event => setProductQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void searchProducts(); } }} /></label><button className="icon-text-btn" type="button" disabled={productLoading} onClick={() => void searchProducts()}>{productLoading ? "搜索中…" : "搜索商品"}</button></div>
            <p className={styles.hint}>单价为未税价格，税率填写百分比。候选商品最多显示100项，可搜索更多商品。</p>
            <FieldError message={errors.lines} />
            <div className={`data-table-wrap ${styles.editTable}`}><table className="data-table"><thead><tr><th>#</th><th>商品 *</th><th>数量 *</th><th>未税单价 *</th><th>税率 % *</th><th>备注</th><th /></tr></thead><tbody>{lines.map((line, index) => {
              const selectedProduct = productPool.find(item => String(item.id) === line.productId);
              const candidates = mergeProducts(options.products, selectedProduct ? [selectedProduct] : []);
              return <tr key={line.key}><td>{index + 1}</td><td><select aria-label={`第${index + 1}行商品`} aria-invalid={!!errors[`${line.key}.productId`]} value={line.productId} onChange={event => { const product = productPool.find(item => String(item.id) === event.target.value); changeLine(line.key, { productId: event.target.value, unitConflict: event.target.value === line.productId ? line.unitConflict : undefined, ...(product ? { taxPercent: fromRate(product.taxRate) } : {}) }); fieldCheck(`${line.key}.productId`, event.target.value ? "" : "请选择商品"); }}><option value="">请选择商品</option>{candidates.map(item => <option key={item.id} value={item.id} disabled={!!item.status && item.status !== "active"}>{item.code} · {item.name}{item.specification ? ` / ${item.specification}` : ""}{item.status && item.status !== "active" ? "（已停用，请更换）" : ""}</option>)}</select>{selectedProduct && <small className={styles.hint}>单位：{selectedProduct.unit || "—"}</small>}{selectedProduct?.status && selectedProduct.status !== "active" && <FieldError message="原商品已停用，请更换为启用商品" />}{line.unitConflict && <><FieldError message={line.unitConflict} /><button type="button" className={styles.link} data-dirty-action onClick={() => changeLine(line.key, { productId: "", id: undefined, unitConflict: undefined })}>重新选择商品并核对数量</button></>}<FieldError message={errors[`${line.key}.productId`]} /></td>
                <td><input inputMode="decimal" aria-label={`第${index + 1}行数量`} aria-invalid={!!errors[`${line.key}.quantity`]} value={line.quantity} maxLength={19} onChange={event => changeLine(line.key, { quantity: event.target.value })} onBlur={() => fieldCheck(`${line.key}.quantity`, decimalError(line.quantity, true))} /><FieldError message={errors[`${line.key}.quantity`]} /></td>
                <td><input inputMode="decimal" aria-label={`第${index + 1}行未税单价`} aria-invalid={!!errors[`${line.key}.unitPrice`]} value={line.unitPrice} maxLength={19} onChange={event => changeLine(line.key, { unitPrice: event.target.value })} onBlur={() => fieldCheck(`${line.key}.unitPrice`, decimalError(line.unitPrice, false))} /><FieldError message={errors[`${line.key}.unitPrice`]} /></td>
                <td><input inputMode="decimal" aria-label={`第${index + 1}行税率百分比`} aria-invalid={!!errors[`${line.key}.taxPercent`]} value={line.taxPercent} maxLength={8} onChange={event => changeLine(line.key, { taxPercent: event.target.value })} onBlur={() => fieldCheck(`${line.key}.taxPercent`, percentError(line.taxPercent))} /><FieldError message={errors[`${line.key}.taxPercent`]} /></td>
                <td><input aria-label={`第${index + 1}行备注`} value={line.notes} maxLength={500} onChange={event => changeLine(line.key, { notes: event.target.value })} /></td><td><button className="icon-only" type="button" aria-label={`删除第${index + 1}行`} disabled={lines.length === 1} data-dirty-action onClick={() => setLines(current => current.filter(item => item.key !== line.key))}><Trash2 size={16} /></button></td></tr>;
            })}</tbody></table></div>
            <button className={`icon-text-btn ${styles.addLine}`} type="button" disabled={lines.length >= 100} data-dirty-action onClick={() => setLines(current => [...current, newLine()])}><Plus size={15} />添加商品行（{lines.length}/100）</button>
          </fieldset>
          <div className={styles.footer}><button className="secondary-btn" type="button" disabled={locked} data-dialog-dismiss onClick={closeModal}>取消</button><button className="primary-btn" disabled={busy || (productLoading && !uncertain) || !canWrite}>{busy ? "保存中…" : uncertain ? "重试确认上次结果" : mode === "update_draft" ? "保存修改" : mode === "copy" ? "确认保存新草稿" : "保存草稿"}</button></div>
        </form>}

        {mode === "version" && <>
          {!detailLoading && versionDetail && <>
            <p className={styles.confirm}>只读历史快照：{versionDetail.orderNumber} · V{versionDetail.revision}。以下为保存该版本时的内容，不代表当前状态，也不会回滚或重新执行收货。</p>
            <CloseSummary order={versionDetail} />
            <div className={styles.summary}>{[["供应商", versionDetail.supplierName], ["收货仓库", versionDetail.warehouseName], ["订单日期", versionDetail.orderDate], ["当时状态", STATUS[versionDetail.status]], ["未税金额", money(versionDetail.amountExcludingTax)], ["税额", money(versionDetail.taxAmount)], ["含税金额", money(versionDetail.amountIncludingTax)], ["已收 / 订购数量", `${versionDetail.receivedQuantity} / ${versionDetail.quantity}`]].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>
            <div className={styles.note}><span>预计到货：{versionDetail.expectedDate || "未设置"}</span><span>录单人：{versionDetail.createdBy || "—"} · 审核人：{versionDetail.approvedBy || "未审核"}</span><span>备注：{versionDetail.notes || "无"}</span>{versionDetail.cancelReason && <span>取消原因：{versionDetail.cancelReason}</span>}{detail?.history?.filter(entry => entry.revision === versionDetail.revision).map(entry => <span key={entry.revision}>{HISTORY_ACTIONS[entry.action] || entry.action} · {entry.actor} · {entry.createdAt} · {entry.reason || "未填写原因"}</span>)}</div>
            {versionDetail.copiedFrom && <p className={styles.hint}>复制来源：<button type="button" className={styles.link} onClick={() => void openVersion(versionDetail.copiedFrom!.id, versionDetail.copiedFrom!.revision)}>{versionDetail.copiedFrom.orderNumber} · V{versionDetail.copiedFrom.revision}</button>（查看当时复制的版本）</p>}
            <PurchaseReadOnlyTable key={`version-lines-${versionDetail.id}-${versionDetail.revision}`} label="历史商品明细" rows={versionDetail.lines ?? []} headers={["行号", "商品编码 / 名称 / 规格", "单位", "订购数量", "累计已收数量", "已终止数量", "待收数量", "未税单价", "税率", "未税金额", "税额", "含税金额", "备注"]} renderRow={line => <tr key={line.id}><td>{line.lineNumber}</td><td>{line.productCode} · {line.productName}<div>{line.specification || "—"}</div></td><td>{line.unit}</td><td>{line.quantity}</td><td>{line.receivedQuantity}</td><td>{line.closedQuantity ?? "0.000000"}</td><td>{line.remainingQuantity}</td><td>{line.unitPrice}</td><td>{fromRate(line.taxRate)}%</td><td>{money(line.amountExcludingTax)}</td><td>{money(line.taxAmount)}</td><td>{money(line.amountIncludingTax)}</td><td>{line.notes || "—"}</td></tr>} />
            <h3 className={styles.versionHeading}>当时收货记录（{versionDetail.receipts?.length ?? 0} 笔）</h3>
            <PurchaseReadOnlyTable key={`version-receipts-${versionDetail.id}-${versionDetail.revision}`} label="历史收货记录" rows={versionDetail.receipts ?? []} headers={["入库单号", "业务日期", "未税金额", "税额", "含税金额", "登记人 / 时间", "备注"]} renderRow={receipt => <tr key={receipt.id}><td>{receipt.documentNumber}</td><td>{receipt.businessDate}</td><td>{money(receipt.amountExcludingTax)}</td><td>{money(receipt.taxAmount)}</td><td>{money(receipt.amountIncludingTax)}</td><td>{receipt.createdBy}<div>{receipt.createdAt}</div></td><td>{receipt.notes || "—"}</td></tr>} />
            <PurchaseReadOnlyTable key={`version-receipt-lines-${versionDetail.id}-${versionDetail.revision}`} label="历史收货商品明细" rows={(versionDetail.receipts ?? []).flatMap(receipt => receipt.lines.map(line => ({ ...line, documentNumber: receipt.documentNumber, receiptId: receipt.id })))} headers={["入库单号", "商品", "本次收货数量", "批次号", "含税金额"]} renderRow={line => <tr key={`${line.receiptId}-${line.id}`}><td>{line.documentNumber}</td><td>{line.productCode} · {line.productName}</td><td>{line.quantity}</td><td>{line.batchNumber || "—"}</td><td>{money(line.amountIncludingTax)}</td></tr>} />
          </>}
          <div className={styles.footer}>{detailId !== null && <button type="button" className="secondary-btn" onClick={() => void openDetail(detailId)}>查看当前采购单</button>}<button type="button" className="secondary-btn" data-dialog-dismiss onClick={closeModal}>关闭</button></div>
        </>}
        {detail && !draftMode && mode !== "version" && !detailLoading && <>
          <div className={styles.summary}><div><span>供应商</span><strong>{detail.supplierName}</strong></div><div><span>收货仓库</span><strong>{detail.warehouseName}</strong></div><div><span>订单日期</span><strong>{detail.orderDate}</strong></div><div><span>状态</span><strong>{STATUS[detail.status]}</strong></div><div><span>未税金额</span><strong>{money(detail.amountExcludingTax)}</strong></div><div><span>税额</span><strong>{money(detail.taxAmount)}</strong></div><div><span>含税金额</span><strong>{money(detail.amountIncludingTax)}</strong></div><div><span>已收 / 订购数量</span><strong>{detail.receivedQuantity} / {detail.quantity}</strong></div></div>
          {mode === "detail" && <>
            {onCredit && canCredit && feedback && <p className={styles.success} role="status">{feedback}</p>}
            <BusinessValues companyId={companyId} entityType="purchase_order" recordId={detail.id} />
            <CloseSummary order={detail} />
            {detail.copiedFrom && <p className={styles.hint}>复制来源：<button type="button" className={styles.link} disabled={locked} onClick={() => void openDetail(detail.copiedFrom!.id)}>{detail.copiedFrom.orderNumber}</button> · 原版本 V{detail.copiedFrom.revision}（当前采购单独立处理，不改变来源单）</p>}
            <div className={styles.detailActions}>{canWrite && detail.status === "draft" && scaled(detail.receivedQuantity) === BigInt(0) && !detail.receipts?.length && <button type="button" className="primary-btn" disabled={locked} onClick={() => openDraft("update_draft")}><Pencil size={16} />编辑草稿</button>}{canWrite && <button type="button" className="icon-text-btn" disabled={locked} onClick={() => openDraft("copy")}><Copy size={16} />复制为新草稿</button>}{canApprove && detail.status === "draft" && <button className="primary-btn" onClick={() => openAction("approve")}><CheckCircle2 size={16} />审核采购单</button>}{canReceive && actionEligible && <button className="primary-btn" onClick={() => openAction("receive")}><PackageCheck size={16} />登记收货入库</button>}{canCloseRemaining && canEndRemaining(detail) && <button type="button" className="danger-btn" disabled={locked} onClick={() => openAction("close_remaining")}>结束剩余采购</button>}{canWrite && ["draft", "approved"].includes(detail.status) && scaled(detail.receivedQuantity) === BigInt(0) && <button className="danger-btn" onClick={() => openAction("cancel")}>取消采购单</button>}<button className="icon-text-btn" onClick={() => void openDetail(detail.id)}><RefreshCw size={15} />刷新详情</button></div>
            <div className="data-table-wrap"><table className={`data-table ${styles.table}`}><thead><tr><th>商品编码 / 名称</th><th>原订购数量</th><th>累计已收数量</th><th>已终止数量</th><th>待收数量</th><th>未税单价</th><th>税率</th><th>含税金额</th><th>备注</th></tr></thead><tbody>{detail.lines?.map(line => <tr key={line.id}><td><strong>{line.productCode}</strong><div>{line.productName}</div></td><td>{line.quantity} {line.unit}</td><td>{line.receivedQuantity}</td><td>{line.closedQuantity ?? "0.000000"}</td><td>{line.remainingQuantity}</td><td>{line.unitPrice}</td><td>{fromRate(line.taxRate)}%</td><td>{money(line.amountIncludingTax)}</td><td>{line.notes || "—"}</td></tr>)}</tbody></table></div>
            <div className={styles.note}><span>预计到货：{detail.expectedDate || "未设置"}</span><span>录单人：{detail.createdBy || "—"} · 审核人：{detail.approvedBy || "未审核"}</span><span>备注：{detail.notes || "无"}</span>{detail.cancelReason && <span>取消原因：{detail.cancelReason}</span>}</div>
            <section className={styles.history}><h3>完整版本记录 <small>{detail.history?.length ?? 0} 版</small></h3><p className={styles.hint}>点击指定版本按需读取完整快照。旧单首次记录只保留首次捕获时的内容，不补造更早的历史。</p><PurchaseReadOnlyTable key={`history-${detail.id}-${detail.revision}`} label="采购版本记录" rows={detail.history ?? []} headers={["版本", "操作", "原因", "操作人", "记录时间", "查看"]} renderRow={entry => <tr key={entry.revision}><td>V{entry.revision}</td><td>{HISTORY_ACTIONS[entry.action] || entry.action}</td><td>{entry.reason || "—"}</td><td>{entry.actor}</td><td>{entry.createdAt}</td><td><button type="button" className={styles.link} disabled={locked} onClick={() => void openVersion(detail.id, entry.revision)}>查看 V{entry.revision}</button></td></tr>} /></section>
            <section className={styles.history}><h3>收货记录 <small>{detail.receipts?.length || 0} 笔</small></h3>{!detail.receipts?.length ? <p className={styles.hint}>尚未登记收货。审核后可分批登记，每次入库单独留存。</p> : detail.receipts.map(receipt => <details key={receipt.id} className={styles.receipt}><summary><strong>{receipt.documentNumber}</strong><span>{receipt.businessDate}</span><span>{money(receipt.amountIncludingTax)}</span></summary><div className={styles.receiptMeta}>{permissions.includes("inventory.read") && onOpenReceipt && Number.isSafeInteger(receipt.id) && receipt.id > 0 && <><button type="button" className={styles.link} disabled={locked} data-dialog-dismiss onClick={() => openReceiptSource(receipt.id, onOpenReceipt)}>查看收货详情</button> · </>}库存单据：{permissions.includes("inventory.read") && onOpenInventoryDocument && Number.isSafeInteger(receipt.inventoryDocumentId) && receipt.inventoryDocumentId > 0 ? <button type="button" className={styles.link} disabled={locked} data-dialog-dismiss title="打开采购入库单" onClick={() => openReceiptSource(receipt.inventoryDocumentId, onOpenInventoryDocument)}>{receipt.documentNumber}</button> : receipt.documentNumber} · 操作人：{receipt.createdBy}{receipt.notes ? ` · ${receipt.notes}` : ""}</div><div className="data-table-wrap"><table className="data-table"><thead><tr><th>商品</th><th>本次收货数量</th><th>批次号</th><th>含税金额</th></tr></thead><tbody>{receipt.lines.map(line => <tr key={line.id}><td>{line.productCode} · {line.productName}</td><td>{line.quantity}</td><td>{line.batchNumber || "—"}</td><td>{money(line.amountIncludingTax)}</td></tr>)}</tbody></table></div></details>)}</section>
            <div className={styles.footer}><button className="secondary-btn" data-dialog-dismiss onClick={closeModal}>关闭</button></div>
          </>}
          {mode === "approve" && <form onSubmit={event => { event.preventDefault(); void submitAction("approve", { id: detail.id, revision: detail.revision }, event.currentTarget); }}><p className={styles.confirm}>确认审核采购单 {detail.orderNumber}？审核后可按实际到货数量登记收货，本操作不会直接增加库存或付款。</p><div className={styles.footer}><button type="button" className="secondary-btn" disabled={locked} data-dialog-dismiss onClick={() => { if (busyRef.current || requestIdentity.current?.uncertain) return; detailSequence.current++; setMode("detail"); }}>返回详情</button><button className="primary-btn" disabled={busy || !canApprove}>{busy ? "审核中…" : uncertain ? "重试确认上次结果" : "确认审核"}</button></div></form>}
          {mode === "cancel" && <form noValidate onSubmit={event => { event.preventDefault(); if (reason.trim().length < 4) { fieldCheck("reason", "请填写至少4个字符的取消原因"); return; } void submitAction("cancel", { id: detail.id, revision: detail.revision, reason: reason.trim() }, event.currentTarget); }}><div className="form-grid"><label className="wide"><span>取消原因 *</span><textarea rows={3} maxLength={500} value={reason} disabled={locked} aria-invalid={!!errors.reason} onChange={event => setReason(event.target.value)} placeholder="说明本次取消的原因，保留操作记录" /><FieldError message={errors.reason} /></label></div><p className={styles.hint}>仅未发生收货的采购单可以取消，原始记录不会删除。</p><div className={styles.footer}><button type="button" className="secondary-btn" disabled={locked} data-dialog-dismiss onClick={() => { if (busyRef.current || requestIdentity.current?.uncertain) return; detailSequence.current++; setMode("detail"); }}>返回详情</button><button className="danger-btn" disabled={busy || !canWrite}>{busy ? "取消中…" : uncertain ? "重试确认上次结果" : "确认取消采购单"}</button></div></form>}
          {mode === "close_remaining" && <form noValidate onSubmit={submitCloseRemaining}>
            <fieldset disabled={locked || !canCloseRemaining} className={styles.fieldset}>
              <p className={styles.confirm}>只结束以下未交付余量，不代表全部收齐，不改变原订购数量及金额，也不撤销已经登记的收货、库存、应付、付款或退货。结束后不能继续收货或重开本单；新增需求请另建采购单。</p>
              <FieldError message={errors.status} />
              {!canCloseRemaining && <p className={styles.error}>当前账号没有结束剩余采购的权限，未执行操作。</p>}
              <PurchaseReadOnlyTable key={`close-${detail.id}-${detail.revision}`} label="结束剩余采购数量核对" rows={detail.lines ?? []} headers={["商品编码 / 名称", "单位", "原订购数量", "累计已收数量", "当前待收数量", "本次终止数量", "结束后待收数量"]} renderRow={line => <tr key={line.id}><td>{line.productCode} · {line.productName}</td><td>{line.unit}</td><td>{line.quantity}</td><td>{line.receivedQuantity}</td><td>{line.remainingQuantity}</td><td>{line.remainingQuantity}</td><td>0.000000</td></tr>} />
              <div className="form-grid"><label className="wide"><span>结束原因 *</span><textarea aria-label="结束剩余采购原因" rows={3} minLength={4} maxLength={500} value={reason} aria-invalid={!!errors.reason} onChange={event => setReason(event.target.value)} placeholder="例如供应商确认剩余数量不再交付" /><FieldError message={errors.reason} /></label></div>
              <label className={styles.closeConfirmation}><input type="checkbox" aria-label="确认结束全部待收余量" checked={confirmCloseRemaining} aria-invalid={!!errors.confirmCloseRemaining} onChange={event => setConfirmCloseRemaining(event.target.checked)} /><span>我已核对每行数量，确认结束全部待收余量，保留已发生的业务和原始记录。</span></label><FieldError message={errors.confirmCloseRemaining} />
            </fieldset>
            <div className={styles.footer}><button type="button" className="secondary-btn" disabled={locked} data-dialog-dismiss onClick={() => { if (busyRef.current || requestIdentity.current?.uncertain) return; detailSequence.current++; setMode("detail"); }}>返回详情</button><button className="danger-btn" disabled={busy || !canCloseRemaining}>{busy ? "正在结束剩余采购…" : uncertain ? "重试确认上次结果" : "确认结束剩余采购"}</button></div>
          </form>}
          {mode === "receive" && <form noValidate onSubmit={submitReceive}>
            <fieldset disabled={locked} className={styles.fieldset}><div className="form-grid"><label><span>入库仓库</span><input readOnly value={`${detail.warehouseName}${receiptBatchManaged ? "（批次管理）" : ""}`} /><small className={styles.hint}>与采购单收货仓库一致</small></label><label><span>实际收货日期 *</span><input type="date" min={detail.orderDate} max={today} value={businessDate} aria-invalid={!!errors.businessDate} onChange={event => setBusinessDate(event.target.value)} /><FieldError message={errors.businessDate} /></label></div>
              <div className={styles.lineToolbar}><strong>本次收货明细</strong><button className="icon-text-btn" type="button" data-dirty-action onClick={() => setReceiveLines(current => Object.fromEntries(pendingLines.map(line => [line.id, { quantity: line.remainingQuantity, batchNumber: current[line.id]?.batchNumber || "" }])))}>填入全部待收数量</button><button className="icon-text-btn" type="button" data-dirty-action onClick={() => setReceiveLines(current => Object.fromEntries(pendingLines.map(line => [line.id, { quantity: "", batchNumber: current[line.id]?.batchNumber || "" }])))}>清空本次数量</button></div>
              <p className={styles.hint}>只填写本次实际收到的数量；留空或0表示本次不收该商品。历史日期不得早于该商品批次最近一次库存变动。</p><FieldError message={errors.lines} />
              <div className={`data-table-wrap ${styles.receiveTable}`}><table className="data-table"><thead><tr><th>商品</th><th>订购 / 已收</th><th>待收数量</th><th>本次收货数量</th><th>批次号{receiptBatchManaged ? " *" : ""}</th></tr></thead><tbody>{pendingLines.map(line => <tr key={line.id}><td><strong>{line.productCode}</strong><div>{line.productName}</div></td><td>{line.quantity} / {line.receivedQuantity}</td><td>{line.remainingQuantity} {line.unit}</td><td><input inputMode="decimal" maxLength={19} aria-label={`${line.productCode}本次收货数量`} aria-invalid={!!errors[`${line.id}.quantity`]} value={receiveLines[line.id]?.quantity || ""} placeholder="本次不收" onChange={event => setReceiveLines(current => ({ ...current, [line.id]: { ...current[line.id], quantity: event.target.value } }))} /><FieldError message={errors[`${line.id}.quantity`]} /></td><td><input maxLength={100} disabled={!receiptBatchManaged} placeholder={receiptBatchManaged ? "填写到货批次" : "该仓库不管理批次"} aria-label={`${line.productCode}批次号`} aria-invalid={!!errors[`${line.id}.batchNumber`]} value={receiveLines[line.id]?.batchNumber || ""} onChange={event => setReceiveLines(current => ({ ...current, [line.id]: { ...current[line.id], batchNumber: event.target.value } }))} /><FieldError message={errors[`${line.id}.batchNumber`]} /></td></tr>)}</tbody></table></div>
              {canCredit && <>
                <label className={styles.closeConfirmation}><input type="checkbox" checked={onCredit} onChange={event => setOnCredit(event.target.checked)} />赊购 · 确认应付</label>
                {onCredit && <>
                  <div className="form-grid">
                    <label><span>本批应付（含税）</span><input readOnly value={creditAmount === null ? "请核对数量" : money(creditAmount)} /></label>
                    <label><span>赊购到期日 *</span><input type="date" min={businessDate} required value={creditDueDate} aria-invalid={!!errors.creditDueDate} onChange={event => setCreditDueDate(event.target.value)} /><FieldError message={errors.creditDueDate} /></label>
                  </div>
                  <p className={styles.hint}>按本次实际收货金额生成一笔供应商应付。付款后再到往来台账登记，本次不产生资金流水。</p>
                </>}
              </>}
              {permissions.includes("inventory.read") && <BusinessFields companyId={companyId} entityType="purchase_receipt" />}
              <div className={`form-grid ${styles.receiptNotes}`}><label className="wide"><span>收货备注</span><textarea rows={2} maxLength={1000} value={receiptNotes} onChange={event => setReceiptNotes(event.target.value)} /></label></div>
            </fieldset><div className={styles.footer}><button type="button" className="secondary-btn" disabled={locked} data-dialog-dismiss onClick={() => { if (busyRef.current || requestIdentity.current?.uncertain) return; detailSequence.current++; setMode("detail"); }}>返回详情</button><button className="primary-btn" disabled={busy || !canReceive || (onCredit && !canCredit)}>{busy ? "入库中…" : uncertain ? "重试确认上次结果" : onCredit ? "确认入库并挂应付" : "确认收货并入库"}</button></div>
          </form>}
        </>}
      </div>
    </Modal>}
  </div>;
}

function mergeProducts(current: Product[], incoming: Product[]): Product[] {
  return [...new Map([...current, ...incoming].map(item => [item.id, item])).values()];
}

export default PurchasingPage;
