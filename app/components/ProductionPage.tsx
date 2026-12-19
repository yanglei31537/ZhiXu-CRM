"use client";

import { AlertCircle, CheckCircle2, ChevronLeft, ChevronRight, Factory, FileText, Info, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import ModalLayer, { notifyWorkspaceNavigation } from "./ModalLayer";
import { BusinessFields, BusinessValues, businessFieldPayload } from "./BusinessFields";
import ConfigurableDataTable, { type TableColumn } from "./ConfigurableDataTable";
import { useDialogDismissGuard } from "./useDialogDismissGuard";
import { notifyWorkspaceFormSaved } from "./GuardedModalLayer";
import { BUSINESS_TIME_ZONE, businessToday } from "../../lib/business-date";
import { productionDateError, productionMoney, productionQuantityError, productionRequirement, scaledProductionQuantity } from "../../lib/production-ui";
import { inventorySourceRequestKey } from "../../lib/inventory-source-navigation";
import styles from "./ProductionPage.module.css";

type Props = { companyId: number; permissions: string[]; targetId?: number | null; targetRequestKey?: string | number; onChanged?: () => void | Promise<void>; onOpenInventoryDocument?: (id: number) => void };
function productionTime(value: string) { const date = new Date(value); return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat("zh-CN", { timeZone: BUSINESS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(date) : "—"; }
type Product = { id: number; code: string; name: string; unit: string; specification: string; status?: string };
type Warehouse = { id: number; code: string; name: string; batchManaged: boolean };
type Options = { products: Product[]; warehouses: Warehouse[] };
type HistoryEntry = { revision: number; action: string; reason: string; actor: string; createdAt: string };
type ReferenceState = { productStatus?: string; currentProductUnit?: string };
type Material = ReferenceState & { id: number; lineNumber: number; productId: number; productCode: string; productName: string; unit: string; quantity: string };
type Bom = ReferenceState & { id: number; productId: number; productCode: string; productName: string; unit: string; version: number; revision: number; outputQuantity: string; notes: string; status: string; createdBy: string; createdAt: string; archiveReason: string; lines: Material[]; sourceBom?: { id: number; revision: number; version: number; productCode: string; productName: string; action: string } | null; history?: HistoryEntry[] };
type WorkLine = Omit<Material, "quantity"> & { bomLineId: number; bomQuantity: string; requiredQuantity: string };
type Posting = { id: number; documentNumber: string; inventoryDocumentId: number; businessDate: string; materialCost: string; createdBy: string };
type Issue = Posting & { lines: Array<{ id?: number; inventoryDocumentLineId?: number; movementId?: number; workOrderLineId: number; productId: number; batchNumber: string; quantity: string; unitCost: string; materialCost: string }> };
type Completion = Posting & { batchNumber: string; quantity: string; unitCost: string; capitalizedCost: string; roundingDifference: string };
type MaterialReturnLine = { id: number; issueLineId: number; workOrderLineId: number; productId: number; productCode: string; productName: string; unit: string; batchNumber: string; quantity: string; unitCost: string; materialCost: string; sourceInventoryDocumentId: number; sourceInventoryDocumentLineId: number; sourceMovementId: number; inventoryDocumentLineId: number; movementId: number; balanceQuantityBefore: string; balanceQuantityAfter: string; averageCostBefore: string; averageCostAfter: string; valuationRoundingDifference: string };
type MaterialReturn = Posting & { sourceIssueId: number; reason: string; confirmAllUnused: true; valuationRoundingDifference: string; createdAt: string; lines: MaterialReturnLine[] };
type WorkStatus = "draft" | "approved" | "issued" | "completed" | "cancelled" | "returned";
type WorkOrder = ReferenceState & { id: number; workOrderNumber: string; bomId: number; bomVersion: number; productId: number; productCode: string; productName: string; unit: string;
  quantity: string; bomOutputQuantity: string; sourceWarehouseId: number; sourceWarehouseName: string; sourceBatchManaged: boolean; targetWarehouseId: number; targetWarehouseName: string; targetBatchManaged: boolean;
  plannedDate: string; notes: string; status: WorkStatus; revision: number; cancelReason: string; createdBy: string; approvedBy: string | null; createdAt: string; materialCost: string; workInProgressCost: string;
  lines?: WorkLine[]; issue?: Issue | null; completion?: Completion | null; returnedMaterialCost?: string; materialReturn?: MaterialReturn | null; sourceWarehouseStatus?: string; targetWarehouseStatus?: string;
  sourceWorkOrder?: { id: number; revision: number; workOrderNumber: string } | null; history?: HistoryEntry[] };
type Stock = { warehouseId: number; productId: number; batchNumber: string; quantityOnHand: string; quantityReserved: string; availableQuantity: string; averageCost: string };
type Listing = { workOrders: WorkOrder[]; total: number; page: number; pageSize: number; boms: Bom[]; options: Options };
type Detail = { workOrder: WorkOrder; stock: Stock[] };
type Mutation = { workOrder?: WorkOrder; bom?: Bom; replayed?: boolean };
type OnSaved = (result: Mutation) => void | Promise<void>;
type Action = "approve" | "issue" | "complete" | "cancel" | "return_all_and_close";
type BomMode = "create" | "revise" | "copy";
type WorkMode = "create" | "edit" | "copy";
type Dialog = { kind: "bom" | "archiveBom"; bom: Bom } | { kind: "createBom"; bom?: Bom; mode?: BomMode } | { kind: "createOrder"; bomId?: number; work?: WorkOrder; mode?: WorkMode } | { kind: "order"; detail: Detail } | { kind: "action"; detail: Detail; action: Action } | { kind: "bomHistory"; bom: Bom; entry?: HistoryEntry } | { kind: "orderHistory"; work: WorkOrder; entry?: HistoryEntry } | null;
type Errors = Record<string, string>;
const EMPTY: Listing = { workOrders: [], total: 0, page: 1, pageSize: 20, boms: [], options: { products: [], warehouses: [] } };
const STATUS: Record<WorkStatus, string> = { draft: "待审核", approved: "待领料", issued: "生产中", completed: "已完工", cancelled: "已取消", returned: "已全部退料并终止" };
const ACTION: Record<Action, string> = { approve: "审核工单", issue: "整单领料", complete: "全部完工入库", cancel: "取消工单", return_all_and_close: "全部退料并终止" };
const stockKey = (row: Stock) => JSON.stringify([row.warehouseId, row.productId, row.batchNumber]);
const productLabel = (product: Pick<Product, "code" | "name">) => `${product.code} · ${product.name}`;
class ProductionRequestError extends Error { constructor(message: string, readonly status: number, readonly code: string) { super(message); } }
async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const result = await response.json().catch(() => { if (response.ok) throw new Error("服务器响应不完整，暂时无法确认结果"); return {}; });
  if (!response.ok) throw new ProductionRequestError(typeof result?.error === "string" ? result.error : `请求失败（${response.status}）`, response.status, typeof result?.code === "string" ? result.code : "");
  return result as T;
}
const validId = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const decimal = (value: unknown) => typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value);
function preciseDecimal(value: unknown, places = 12): bigint {
  if (typeof value !== "string" || !new RegExp(`^-?\\d+(?:\\.\\d{1,${places}})?$`).test(value)) throw new Error("服务器返回的退料数量或成本精度不完整，暂时无法确认");
  const negative = value.startsWith("-"), [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  const scaled = BigInt(whole) * BigInt(10) ** BigInt(places) + BigInt(fraction.padEnd(places, "0"));
  return negative ? -scaled : scaled;
}
function checkedMaterialReturn(work: WorkOrder) {
  const returned = work.materialReturn, issue = work.issue;
  if (!returned || !issue || !validId(returned.id) || !validId(issue.id) || returned.sourceIssueId !== issue.id || !validId(returned.inventoryDocumentId)
    || returned.inventoryDocumentId === issue.inventoryDocumentId || typeof returned.documentNumber !== "string" || !returned.documentNumber.trim() || typeof returned.reason !== "string" || returned.reason.trim().length < 4 || returned.reason.trim().length > 500
    || returned.confirmAllUnused !== true || typeof returned.createdBy !== "string" || !returned.createdBy || !Number.isFinite(new Date(returned.createdAt).getTime())
    || productionDateError(returned.businessDate, issue.businessDate) || work.completion || !Array.isArray(returned.lines) || returned.lines.length !== issue.lines.length
    || preciseDecimal(work.workInProgressCost) !== BigInt(0) || preciseDecimal(work.returnedMaterialCost) !== preciseDecimal(issue.materialCost)
    || preciseDecimal(returned.materialCost) !== preciseDecimal(issue.materialCost) || preciseDecimal(work.materialCost) !== preciseDecimal(issue.materialCost)) throw new Error("服务器未返回完整终止及退料结果，暂时无法确认");
  const seen = new Set<number>(); let total = BigInt(0), rounding = BigInt(0);
  for (const line of returned.lines) {
    const original = issue.lines.find(item => item.id === line.issueLineId), material = work.lines?.find(item => item.id === line.workOrderLineId);
    if (!original || !material || seen.has(line.issueLineId) || ![line.id, line.issueLineId, line.sourceMovementId, line.movementId, line.sourceInventoryDocumentLineId, line.inventoryDocumentLineId].every(validId)
      || line.workOrderLineId !== original.workOrderLineId || line.productId !== original.productId || line.productId !== material.productId || line.batchNumber !== original.batchNumber
      || line.unit !== material.unit || line.productCode !== material.productCode || line.productName !== material.productName
      || line.sourceInventoryDocumentId !== issue.inventoryDocumentId || line.sourceInventoryDocumentLineId !== original.inventoryDocumentLineId || line.sourceMovementId !== original.movementId
      || line.movementId === line.sourceMovementId || line.inventoryDocumentLineId === line.sourceInventoryDocumentLineId
      || preciseDecimal(line.quantity, 6) <= BigInt(0) || preciseDecimal(line.quantity, 6) !== preciseDecimal(original.quantity, 6)
      || preciseDecimal(line.unitCost, 6) < BigInt(0) || preciseDecimal(line.unitCost, 6) !== preciseDecimal(original.unitCost, 6)
      || preciseDecimal(line.materialCost) !== preciseDecimal(original.materialCost) || preciseDecimal(line.materialCost) !== preciseDecimal(line.quantity, 6) * preciseDecimal(line.unitCost, 6)
      || preciseDecimal(line.balanceQuantityBefore, 6) < BigInt(0) || preciseDecimal(line.balanceQuantityAfter, 6) !== preciseDecimal(line.balanceQuantityBefore, 6) + preciseDecimal(line.quantity, 6)
      || preciseDecimal(line.averageCostBefore, 6) < BigInt(0) || preciseDecimal(line.averageCostAfter, 6) < BigInt(0)) throw new Error("退料结果与原领料批次、数量或成本不一致，暂时无法确认");
    seen.add(line.issueLineId); total += preciseDecimal(line.materialCost); rounding += preciseDecimal(line.valuationRoundingDifference);
  }
  if (total !== preciseDecimal(returned.materialCost) || rounding !== preciseDecimal(returned.valuationRoundingDifference)) throw new Error("退料成本汇总不一致，暂时无法确认");
}
function checkedBom(bom: Bom | undefined): Bom {
  if (!bom || !validId(bom.id) || !validId(bom.productId) || !validId(bom.revision) || !validId(bom.version) || !["active", "archived"].includes(bom.status)
    || typeof bom.productCode !== "string" || typeof bom.productName !== "string" || typeof bom.unit !== "string" || !decimal(bom.outputQuantity)
    || !Array.isArray(bom.lines) || !bom.lines.length || bom.lines.length > 100 || !bom.lines.every(line => validId(line.id) && validId(line.productId) && typeof line.unit === "string" && decimal(line.quantity))) throw new Error("服务器返回的 BOM 详情不完整");
  return bom;
}
function checkedWorkOrder(work: WorkOrder | undefined): WorkOrder {
  if (!work || !validId(work.id) || !validId(work.revision) || !validId(work.bomId) || !validId(work.sourceWarehouseId) || !validId(work.targetWarehouseId)
    || !STATUS[work.status] || typeof work.workOrderNumber !== "string" || !work.workOrderNumber || !decimal(work.quantity) || !decimal(work.materialCost) || !decimal(work.workInProgressCost)
    || !Array.isArray(work.lines) || !work.lines.length || work.lines.length > 100 || !work.lines.every(line => validId(line.id) && validId(line.productId) && typeof line.unit === "string" && decimal(line.requiredQuantity) && decimal(line.bomQuantity))) throw new Error("服务器返回的生产工单详情不完整");
  if (["issued", "completed", "returned"].includes(work.status) && (!work.issue || !validId(work.issue.inventoryDocumentId) || !decimal(work.issue.materialCost) || !Array.isArray(work.issue.lines) || work.issue.lines.length !== work.lines.length
    || !work.issue.lines.every(line => validId(line.workOrderLineId) && decimal(line.quantity) && decimal(line.unitCost) && decimal(line.materialCost)))) throw new Error("服务器未返回完整领料结果，暂时无法确认");
  if (work.status === "completed" && (!work.completion || !validId(work.completion.inventoryDocumentId) || ![work.completion.quantity, work.completion.unitCost, work.completion.capitalizedCost, work.completion.roundingDifference].every(decimal))) throw new Error("服务器未返回完整完工结果，暂时无法确认");
  if (work.status === "returned") checkedMaterialReturn(work);
  else if (work.materialReturn) throw new Error("工单状态与退料结果不一致，暂时无法确认");
  return work;
}
function checkedMutation(result: Mutation, body: Record<string, unknown>) {
  if (!result || typeof result.replayed !== "boolean") throw new Error("提交结果不完整，暂时无法确认");
  if (["create_bom", "revise_bom", "copy_bom", "archive_bom"].includes(String(body.action))) {
    const bom = checkedBom(result.bom);
    if (body.action === "archive_bom" ? bom.status !== "archived" || bom.id !== body.id || bom.revision <= Number(body.revision) : bom.status !== "active" || bom.productId !== body.productId) throw new Error("BOM 提交结果与当前操作不一致");
    if (body.outputQuantity != null && scaledProductionQuantity(bom.outputQuantity) !== scaledProductionQuantity(String(body.outputQuantity))) throw new Error("BOM 基准产量响应不一致，暂时无法确认");
    if (body.sourceBomId != null && (bom.id === body.sourceBomId || bom.sourceBom?.id !== body.sourceBomId || bom.sourceBom.revision !== body.sourceRevision)) throw new Error("新 BOM 缺少明确的来源版本，暂时无法确认");
  } else {
    const work = checkedWorkOrder(result.workOrder), expected: Record<string, WorkStatus> = { create_work_order: "draft", update_work_order_draft: "draft", copy_work_order: "draft", approve: "approved", issue: "issued", complete: "completed", cancel: "cancelled", return_all_and_close: "returned" };
    if (work.status !== expected[String(body.action)] || (body.id != null && work.id !== body.id) || (body.revision != null && work.revision <= Number(body.revision))
      || (["create_work_order", "update_work_order_draft", "copy_work_order"].includes(String(body.action)) && (work.bomId !== body.bomId || work.sourceWarehouseId !== body.sourceWarehouseId || work.targetWarehouseId !== body.targetWarehouseId))) throw new Error("工单提交结果与当前操作不一致");
    if (body.sourceOrderId != null && (work.id === body.sourceOrderId || work.sourceWorkOrder?.id !== body.sourceOrderId || work.sourceWorkOrder.revision !== body.sourceRevision)) throw new Error("复制工单缺少明确的来源版本，暂时无法确认");
    if (body.quantity != null && (scaledProductionQuantity(work.quantity) !== scaledProductionQuantity(String(body.quantity)) || work.plannedDate !== body.plannedDate)) throw new Error("工单数量或计划日期响应不一致，暂时无法确认");
    if (body.action === "return_all_and_close" && (work.materialReturn?.businessDate !== body.businessDate || work.materialReturn?.reason !== body.reason || body.confirmAllUnused !== true)) throw new Error("退料日期、原因或确认结果不一致，暂时无法确认");
  }
  return result;
}
function useMutation(companyId: number, onSaved: OnSaved) {
  const [busy, setBusy] = useState(false), [uncertain, setUncertain] = useState(false), [error, setError] = useState("");
  const inFlight = useRef(false), active = useRef(true), committed = useRef(false);
  const request = useRef<{ fingerprint: string; id: string; payload: Record<string, unknown>; uncertain: boolean } | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  async function submit(body: Record<string, unknown>, form?: HTMLFormElement) {
    if (inFlight.current || !active.current || committed.current) return;
    if (form && !request.current?.uncertain && ["create_bom","revise_bom","copy_bom","create_work_order","update_work_order_draft","copy_work_order"].includes(String(body.action))) {
      try { body = { ...body, ...businessFieldPayload(form) }; }
      catch (error) { setError(error instanceof Error ? error.message : "请核对自定义字段"); return; }
    }
    const fingerprint = JSON.stringify({ ...body, companyId });
    if (!request.current?.uncertain && request.current?.fingerprint !== fingerprint) request.current = { fingerprint, id: crypto.randomUUID(), payload: { ...body, companyId }, uncertain: false };
    const pending = request.current!;
    inFlight.current = true; setBusy(true); setError("");
    try {
      let result: Mutation;
      try {
        result = checkedMutation(await api<Mutation>("/api/production", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...pending.payload, requestId: pending.id }), signal: AbortSignal.timeout(45000) }), pending.payload);
      } catch (failure) {
        pending.uncertain = pending.uncertain || !(failure instanceof ProductionRequestError && failure.status >= 400 && failure.status < 500 && failure.status !== 408);
        if (active.current) { setUncertain(pending.uncertain); setError(pending.uncertain ? "暂时无法确认是否已经保存。原内容和请求编号已锁定，请点击“重试确认上次结果”，不要另建相同 BOM 或工单。" : failure instanceof Error ? failure.message : "操作失败"); }
        return;
      }
      if (!active.current) return;
      committed.current = true; request.current = null; setUncertain(false);
      if (form) notifyWorkspaceFormSaved(form);
      try { await onSaved(result); } catch { if (active.current) setError("业务已保存，但关联视图刷新失败。请刷新核对，不要重复提交。"); }
    } finally { inFlight.current = false; if (active.current) setBusy(false); }
  }
  function retry(form: HTMLFormElement) { if (!request.current?.uncertain) return false; void submit({}, form); return true; }
  return { busy, uncertain, locked: busy || uncertain, error, submit, retry };
}
function Modal({ title, busy = false, onClose, children }: { title: string; busy?: boolean; onClose: () => void; children: ReactNode }) {
  const dismissal = useDialogDismissGuard({ busy, onClose });
  return <ModalLayer {...dismissal.captureProps} className="modal-layer" role="dialog" aria-modal="true" aria-label={title} onKeyDown={event => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); dismissal.requestClose(); }

  }}><button type="button" className="modal-backdrop" disabled={busy} aria-label="关闭弹窗" data-dialog-dismiss onClick={onClose} /><div className={`modal-card ${styles.modal}`} tabIndex={-1}><div className={`panel-title ${styles.modalHeader}`}><h2>{title}</h2><button type="button" className="icon-only" disabled={busy} aria-label="关闭" data-dialog-dismiss onClick={onClose}><X size={18} /></button></div><div className={styles.modalBody}>{children}</div></div></ModalLayer>;
}
function Field({ label, error, children, wide = false }: { label: string; error?: string; children: ReactNode; wide?: boolean }) { return <label className={wide ? "wide" : undefined}><span>{label}</span>{children}{error && <small className={styles.fieldError} role="alert">{error}</small>}</label>; }
function ErrorBox({ error }: { error: string }) { return error ? <p className={styles.error} role="alert"><AlertCircle size={17} />{error}</p> : null; }
function Footer({ busy, uncertain = false, onClose, text }: { busy: boolean; uncertain?: boolean; onClose: () => void; text: string }) { return <div className={styles.footer}><button type="button" className="secondary-btn" disabled={busy || uncertain} data-dialog-dismiss onClick={onClose}>返回</button><button type="submit" className="primary-btn" disabled={busy}>{busy ? "正在保存..." : uncertain ? "重试确认上次结果" : text}</button></div>; }
function InfoBox({ children }: { children: ReactNode }) { return <p className={styles.notice}><Info size={16} /><span>{children}</span></p>; }
function Summary({ entries }: { entries: Array<[string, ReactNode]> }) { return <div className={styles.summary}>{entries.map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>; }
function State({ value }: { value: string }) { return <span className={`${styles.status} ${value === "active" ? styles.activeStatus : styles[value] || ""}`}>{STATUS[value as WorkStatus] || (value === "active" ? "启用" : "已归档")}</span>; }
function MaterialTable({ bom, quantity }: { bom: Bom; quantity?: string }) {
  return <div className="data-table-wrap"><table className={`data-table ${styles.lineTable}`}><thead><tr><th>#</th><th>原料编码 / 名称</th><th>BOM 基准用量</th><th>单位</th>{quantity != null && <th>本次需领用量</th>}</tr></thead><tbody>{bom.lines.map(line => { let need = "—", error = ""; if (quantity) try { need = productionRequirement(quantity, line.quantity, bom.outputQuantity); } catch (failure) { error = (failure as Error).message; } return <tr key={line.id}><td>{line.lineNumber}</td><td>{line.productCode}<small className="block-small">{line.productName}</small></td><td>{line.quantity}</td><td>{line.unit}</td>{quantity != null && <td>{need}{error && <small className={styles.fieldError}>{error}</small>}</td>}</tr>; })}</tbody></table></div>;
}

function ReadOnlyTable<T>({ label, rows, headers, renderRow }: { label: string; rows: readonly T[]; headers: string[]; renderRow: (row: T, index: number) => ReactNode }) {
  const [page, setPage] = useState(1), [size, setSize] = useState(20), [jump, setJump] = useState("1");
  const pages = Math.max(1, Math.ceil(rows.length / size)), current = Math.min(page, pages);
  function go(value: string | number) { const next = Math.max(1, Math.min(pages, Math.trunc(Number(value) || 1))); setPage(next); setJump(String(next)); }
  return <section aria-label={label}><div className="data-table-wrap"><table className={`data-table ${styles.lineTable}`}><thead><tr>{headers.map(header => <th key={header}>{header}</th>)}</tr></thead><tbody>{rows.length ? rows.slice((current - 1) * size, current * size).map((row, index) => renderRow(row, (current - 1) * size + index)) : <tr><td colSpan={headers.length} className={styles.empty}>暂无记录</td></tr>}</tbody></table></div><div className={styles.pagination} data-workspace-filter><span>{label} · 共 {rows.length} 条 · 第 {current} / {pages} 页</span><select aria-label={`${label}每页条数`} value={size} onChange={event => { setSize(Number(event.target.value)); setPage(1); setJump("1"); }}>{[20, 50, 100].map(count => <option key={count} value={count}>{count} 条/页</option>)}</select><button type="button" className="icon-only" aria-label={`${label}上一页`} disabled={current <= 1} onClick={() => go(current - 1)}><ChevronLeft size={16} /></button><button type="button" className="icon-only" aria-label={`${label}下一页`} disabled={current >= pages} onClick={() => go(current + 1)}><ChevronRight size={16} /></button><input type="number" aria-label={`${label}页码`} min={1} max={pages} value={jump} onChange={event => setJump(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); go(jump); } }} /><button type="button" className="button-link" onClick={() => go(jump)}>跳转</button></div></section>;
}
const HISTORY_ACTION: Record<string, string> = { baseline: "旧单首次留存", replaced: "被新版替代", create_bom: "创建 BOM", revise_bom: "修订 BOM", copy_bom: "复制 BOM", archive_bom: "归档 BOM", create_work_order: "创建工单", update_work_order_draft: "编辑草稿", copy_work_order: "复制工单", approve: "审核", issue: "领料", complete: "完工", cancel: "取消", return_all_and_close: "全部退料并终止" };
function ProductionHistory({ entries = [], busy, onOpen }: { entries?: HistoryEntry[]; busy: boolean; onOpen: (revision: number) => void }) {
  return <section className={styles.history}><h3>完整版本记录</h3><ReadOnlyTable label="版本记录" rows={entries} headers={["记录修订", "操作", "原因", "操作人", "时间（北京时间）", "查看"]} renderRow={entry => <tr key={entry.revision}><td>r{entry.revision}</td><td>{HISTORY_ACTION[entry.action] ?? entry.action}{entry.action === "baseline" && <small className="block-small">旧单从此版开始留存，不代表此前已有快照</small>}</td><td className={styles.wrapCell}>{entry.reason || "—"}</td><td>{entry.actor}</td><td>{productionTime(entry.createdAt)}</td><td><button type="button" className={styles.link} disabled={busy} onClick={() => onOpen(entry.revision)}>查看此版本</button></td></tr>} /></section>;
}
function MaterialReturnRecord({ work, onInventory }: { work: WorkOrder; onInventory?: (id: number) => void }) {
  const returned = work.materialReturn;
  if (!returned) return null;
  return <section className={styles.historyCard} aria-label="全部退料记录"><h4>全部原料退回 {onInventory ? <button type="button" className={styles.link} data-dialog-navigation onClick={() => onInventory(returned.inventoryDocumentId)}>{returned.documentNumber}</button> : returned.documentNumber}</h4>
    <InfoBox>本工单已全部退料并终止，不能继续领料或完工，也不能重开。原领料记录仍保留；本次没有生产成品，不涉及应付款、现金或总账凭证。</InfoBox>
    <Summary entries={[["退回仓库", work.sourceWarehouseName], ["业务日期", returned.businessDate], ["退回材料成本", productionMoney(returned.materialCost)], ["库存均价舍入差额", productionMoney(returned.valuationRoundingDifference)], ["操作人", returned.createdBy], ["记录时间（北京时间）", productionTime(returned.createdAt)]]} />
    <p className={styles.notes}>退料并终止原因：{returned.reason}</p><p className={styles.caption}>操作人已确认全部原料未消耗且已全部收回。均价舍入差额仅用于库存估值追溯，不代表总账损益。</p>
    <ReadOnlyTable key={`return-${returned.id}`} label="实际退料明细" rows={returned.lines} headers={["原料", "原批次", "退回数量", "原单位成本", "退回材料成本", "库存数量（前 → 后）", "库存均价（前 → 后）", "估值舍入差额"]} renderRow={line => <tr key={line.id}><td>{line.productCode} · {line.productName}<small className="block-small">单位：{line.unit}</small></td><td>{line.batchNumber || "无批次"}</td><td>{line.quantity}</td><td>{productionMoney(line.unitCost)}</td><td>{productionMoney(line.materialCost)}</td><td>{line.balanceQuantityBefore} → {line.balanceQuantityAfter}</td><td>{productionMoney(line.averageCostBefore)} → {productionMoney(line.averageCostAfter)}</td><td>{productionMoney(line.valuationRoundingDifference)}</td></tr>} />
  </section>;
}
function SnapshotView({ snapshot, entry, onCurrent, onSource, onInventory }: { snapshot: Bom | WorkOrder; entry?: HistoryEntry; onCurrent: () => void; onSource: (kind: "bom" | "order", id: number, revision: number) => void; onInventory?: (id: number) => void }) {
  const work = "workOrderNumber" in snapshot ? snapshot : null, bom = work ? null : snapshot as Bom;
  function documentLink(posting: Posting) { return onInventory ? <button type="button" className={styles.link} onClick={() => onInventory(posting.inventoryDocumentId)}>{posting.documentNumber}</button> : posting.documentNumber; }
  return <><InfoBox>只读历史快照 · 记录修订 r{snapshot.revision}。{entry ? `${HISTORY_ACTION[entry.action] ?? entry.action} · ${entry.actor} · ${productionTime(entry.createdAt)}（北京时间）。原因：${entry.reason || "—"}` : "此处展示当时已保存的完整内容，不是当前资料。"}</InfoBox><div className={styles.actions}><button type="button" className="secondary-btn" onClick={onCurrent}>返回当前单据</button>{bom?.sourceBom && <button type="button" className="secondary-btn" onClick={() => onSource("bom", bom.sourceBom!.id, bom.sourceBom!.revision)}>查看来源 BOM v{bom.sourceBom.version} / r{bom.sourceBom.revision}</button>}{work?.sourceWorkOrder && <button type="button" className="secondary-btn" onClick={() => onSource("order", work.sourceWorkOrder!.id, work.sourceWorkOrder!.revision)}>查看复制来源 {work.sourceWorkOrder.workOrderNumber} / r{work.sourceWorkOrder.revision}</button>}</div>
    <Summary entries={[["成品", `${snapshot.productCode} · ${snapshot.productName}`], ["状态", <State key="state" value={snapshot.status} />], [work ? "生产数量" : "基准产量", `${work?.quantity ?? bom?.outputQuantity} ${snapshot.unit}`], ["BOM 版本", `v${work?.bomVersion ?? bom?.version}`], ["创建人", snapshot.createdBy], ["创建时间（北京时间）", productionTime(snapshot.createdAt)], ...(work ? [["原料仓", work.sourceWarehouseName], ["成品仓", work.targetWarehouseName], ["计划日期", work.plannedDate], ["审核人", work.approvedBy || "未审核"], ["原领料材料成本", productionMoney(work.materialCost)], ["已退回材料成本", productionMoney(work.returnedMaterialCost ?? "0")], ["在制成本", productionMoney(work.workInProgressCost)]] as Array<[string, ReactNode]> : [])]} />
    {bom && <ReadOnlyTable key={`bom-${bom.id}-${bom.revision}`} label="历史 BOM 原料" rows={bom.lines} headers={["#", "编码 / 名称", "基准用量", "单位"]} renderRow={line => <tr key={line.id}><td>{line.lineNumber}</td><td>{line.productCode} · {line.productName}</td><td>{line.quantity}</td><td>{line.unit}</td></tr>} />}
    {work && <><ReadOnlyTable key={`work-${work.id}-${work.revision}`} label="历史工单原料" rows={work.lines ?? []} headers={["#", "编码 / 名称", "BOM 基准用量", "锁定用量", "单位"]} renderRow={line => <tr key={line.id}><td>{line.lineNumber}</td><td>{line.productCode} · {line.productName}</td><td>{line.bomQuantity}</td><td>{line.requiredQuantity}</td><td>{line.unit}</td></tr>} /><h3>当时领料与完工</h3>{work.issue ? <><InfoBox>领料：{documentLink(work.issue)} · {work.issue.businessDate} · {work.issue.createdBy}</InfoBox><ReadOnlyTable key={`issue-${work.id}-${work.revision}`} label="历史领料明细" rows={work.issue.lines} headers={["原料", "批次", "数量", "单位成本", "材料成本"]} renderRow={line => { const material = work.lines?.find(item => item.id === line.workOrderLineId); return <tr key={line.workOrderLineId}><td>{material?.productCode} · {material?.productName}</td><td>{line.batchNumber || "无批次"}</td><td>{line.quantity} {material?.unit}</td><td>{productionMoney(line.unitCost)}</td><td>{productionMoney(line.materialCost)}</td></tr>; }} /></> : <p className={styles.caption}>此版本尚未领料。</p>}{work.completion ? <><InfoBox>完工：{documentLink(work.completion)} · {work.completion.businessDate} · {work.completion.createdBy}</InfoBox><Summary entries={[["入库数量", `${work.completion.quantity} ${work.unit}`], ["批次", work.completion.batchNumber || "无批次"], ["单位材料成本", productionMoney(work.completion.unitCost)], ["成品入库成本", productionMoney(work.completion.capitalizedCost)], ["精度差额", productionMoney(work.completion.roundingDifference)]]} /></> : <p className={styles.caption}>此版本尚未完工。</p>}</>}
    {work && <MaterialReturnRecord work={work} onInventory={onInventory} />}<p className={styles.notes}>{snapshot.notes || "无备注"}</p>{(bom?.archiveReason || work?.cancelReason) && <InfoBox>归档 / 取消原因：{bom?.archiveReason || work?.cancelReason}</InfoBox>}</>;
}

function BomForm({ companyId, options, seed, boms = [], mode = "create", onClose, onSaved }: { companyId: number; options: Options; seed?: Bom; boms?: Bom[]; mode?: BomMode; onClose: () => void; onSaved: OnSaved }) {
  const [productId, setProductId] = useState(String(seed?.productId ?? "")), [finished, setFinished] = useState(seed ? `${seed.productCode} · ${seed.productName}` : ""), [unit, setUnit] = useState(seed?.unit ?? "");
  const [outputQuantity, setOutputQuantity] = useState(seed?.outputQuantity ?? "1"), [notes, setNotes] = useState(seed?.notes ?? ""), [query, setQuery] = useState("");
  const [products, setProducts] = useState(options.products), [loading, setLoading] = useState(false), [optionError, setOptionError] = useState("");
  const [lines, setLines] = useState(() => seed?.lines.map(line => ({ key: crypto.randomUUID(), productId: String(line.productId), label: `${line.productCode} · ${line.productName}`, unit: line.unit, quantity: line.quantity, referenceError: line.productStatus && line.productStatus !== "active" ? "原料已停用，请更换" : line.currentProductUnit && line.currentProductUnit !== line.unit ? "原料单位已改变，请重新选择商品并核对用量" : "" })) ?? [{ key: crypto.randomUUID(), productId: "", label: "", unit: "", quantity: "1", referenceError: "" }]);
  const [reason, setReason] = useState(""), [activeVersions] = useState(() => boms.filter(bom => bom.status === "active").map(bom => ({ id: bom.id, revision: bom.revision, productId: bom.productId, version: bom.version })));
  const expected = activeVersions.find(bom => bom.productId === Number(productId)), expectedActive = expected ? { id: expected.id, revision: expected.revision } : null;
  const [productReferenceError, setProductReferenceError] = useState(seed?.productStatus && seed.productStatus !== "active" ? "成品已停用，请先恢复商品或复制为另一成品" : seed?.currentProductUnit && seed.currentProductUnit !== seed.unit ? "成品单位已改变，请先核对原版本的数量口径" : "");
  const [errors, setErrors] = useState<Errors>({}); const mutation = useMutation(companyId, onSaved);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => { setLoading(true); setOptionError(""); try { const result = await api<Pick<Listing, "options">>(`/api/production?companyId=${companyId}&optionsOnly=1&productQuery=${encodeURIComponent(query)}`, { signal: controller.signal }); if (!controller.signal.aborted) { if (!Array.isArray(result?.options?.products)) throw new Error("商品候选响应不完整"); setProducts(result.options.products); } } catch (failure) { if (!controller.signal.aborted) setOptionError(failure instanceof Error ? failure.message : "商品候选加载失败"); } finally { if (!controller.signal.aborted) setLoading(false); } }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [companyId, query]);
  function updateLine(key: string, patch: Partial<(typeof lines)[number]>) { setLines(current => current.map(line => line.key === key ? { ...line, ...patch } : line)); }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (mutation.retry(event.currentTarget)) return; const next: Errors = {}; if (!productId) next.productId = "请选择成品"; else if (productReferenceError) next.productId = productReferenceError;
    if (mode === "create" && expected) next.productId = "此成品已有启用版本，请关闭后选择该 BOM 的修订或复制操作";
    if (mode !== "create" && (!seed || reason.trim().length < 4)) next.reason = "请填写至少 4 个字符的修订或复制原因";
    const quantityError = productionQuantityError(outputQuantity); if (quantityError) next.outputQuantity = quantityError;
    const selected = new Set<string>();
    for (const line of lines) {
      if (!line.productId) next[`${line.key}.productId`] = "请选择原料";
      else if (line.referenceError) next[`${line.key}.productId`] = line.referenceError;
      else if (line.productId === productId) next[`${line.key}.productId`] = "成品不能作为自身原料";
      else if (selected.has(line.productId)) next[`${line.key}.productId`] = "同一原料不能重复，请合并用量";
      selected.add(line.productId); const error = productionQuantityError(line.quantity); if (error) next[`${line.key}.quantity`] = error;
    }
    setErrors(next); if (Object.keys(next).length) return;
    const action = mode === "revise" ? "revise_bom" : mode === "copy" ? "copy_bom" : "create_bom";
    void mutation.submit({ action, ...(mode !== "create" && seed ? { sourceBomId: seed.id, sourceRevision: seed.revision, reason: reason.trim() } : {}), expectedActive, productId: Number(productId), outputQuantity: outputQuantity.trim(), notes, lines: lines.map(line => ({ productId: Number(line.productId), quantity: line.quantity.trim() })) }, event.currentTarget);
  }
  return <Modal title={mode === "revise" ? "修订 BOM 为新版本" : mode === "copy" ? "复制 BOM 为新版本" : "新建 BOM 物料清单"} busy={mutation.locked} onClose={onClose}><form onSubmit={save} noValidate>{seed && mode !== "create" && <InfoBox>来源：{seed.productCode} · {seed.productName} · BOM v{seed.version}（记录修订 {seed.revision}）。只新建版本，不修改原配方或已有工单。</InfoBox>}<fieldset disabled={mutation.locked} className={styles.fieldset}><div className="form-grid">
    <Field label="搜索商品候选" wide><input maxLength={120} placeholder="输入商品编码、名称或规格；每次最多展示 100 项" value={query} onChange={event => setQuery(event.target.value)} /></Field>
    <Field label="成品 *" error={errors.productId || productReferenceError}><select value={productId} disabled={mode === "revise"} aria-invalid={Boolean(errors.productId || productReferenceError)} onChange={event => { const selected = products.find(product => product.id === Number(event.target.value)); setProductId(event.target.value); setFinished(selected ? productLabel(selected) : ""); setUnit(selected?.unit ?? ""); setProductReferenceError(selected?.status && selected.status !== "active" ? "成品已停用，请更换" : ""); }}><option value="">请选择成品商品</option>{productId && !products.some(product => String(product.id) === productId) && <option value={productId}>{finished}</option>}{products.map(product => <option key={product.id} value={product.id}>{productLabel(product)} · {product.unit}</option>)}</select></Field>
    <Field label={`基准产量 *${unit ? `（${unit}）` : ""}`} error={errors.outputQuantity}><input value={outputQuantity} inputMode="decimal" maxLength={19} aria-invalid={Boolean(errors.outputQuantity)} onChange={event => setOutputQuantity(event.target.value)} /></Field>
    <Field label="备注" wide><textarea maxLength={2000} rows={2} value={notes} onChange={event => setNotes(event.target.value)} /></Field>
    {mode !== "create" && <Field label="修订 / 复制原因 *" error={errors.reason} wide><textarea value={reason} maxLength={500} rows={2} aria-invalid={Boolean(errors.reason)} onChange={event => setReason(event.target.value)} /></Field>}
  </div><BusinessFields companyId={companyId} entityType="production_bom" recordId={seed?.id} />
  <div className={styles.lineHeading}><strong>生产以上基准产量所需原料（{lines.length} 项）</strong><span>{loading ? "正在搜索商品..." : "按商品库存单位填写用量"}</span></div><div className="data-table-wrap"><table className={`data-table ${styles.lineTable}`}><thead><tr><th>#</th><th>原料 *</th><th>数量 *</th><th>单位</th><th>移除</th></tr></thead><tbody>{lines.map((line, index) => <tr key={line.key}><td>{index + 1}</td><td><select aria-label={`第${index + 1}行原料`} value={line.productId} aria-invalid={Boolean(errors[`${line.key}.productId`] || line.referenceError)} onChange={event => { const selected = products.find(product => product.id === Number(event.target.value)); updateLine(line.key, { productId: event.target.value, label: selected ? productLabel(selected) : "", unit: selected?.unit ?? "", referenceError: selected?.status && selected.status !== "active" ? "原料已停用，请更换" : "" }); }}><option value="">请选择原料</option>{line.productId && !products.some(product => String(product.id) === line.productId) && <option value={line.productId}>{line.label}</option>}{products.filter(product => String(product.id) !== productId).map(product => <option key={product.id} value={product.id}>{productLabel(product)}</option>)}</select>{(errors[`${line.key}.productId`] || line.referenceError) && <small className={styles.fieldError} role="alert">{errors[`${line.key}.productId`] || line.referenceError}</small>}</td><td><input aria-label={`第${index + 1}行原料用量`} inputMode="decimal" value={line.quantity} maxLength={19} aria-invalid={Boolean(errors[`${line.key}.quantity`])} onChange={event => updateLine(line.key, { quantity: event.target.value })} />{errors[`${line.key}.quantity`] && <small className={styles.fieldError} role="alert">{errors[`${line.key}.quantity`]}</small>}</td><td>{line.unit || "—"}</td><td><button type="button" className="icon-only" aria-label={`移除第${index + 1}行`} disabled={lines.length <= 1} data-dirty-action onClick={() => setLines(current => current.filter(item => item.key !== line.key))}><Trash2 size={15} /></button></td></tr>)}</tbody></table></div><button type="button" className={`secondary-btn ${styles.addLine}`} disabled={lines.length >= 100} data-dirty-action onClick={() => setLines(current => [...current, { key: crypto.randomUUID(), productId: "", label: "", unit: "", quantity: "1", referenceError: "" }])}><Plus size={15} />增加原料</button></fieldset>
    <InfoBox>{expected ? `本次明确替代启用版 v${expected.version}（记录 ${expected.id} / 修订 ${expected.revision}）。` : "本次目标成品暂无启用版。"}同一成品的新版本保存后启用，原启用版本自动归档；已有工单继续使用创建时的 BOM 快照。若其他人先变更版本，保存会被拒绝，请重新打开核对，不会自动覆盖。此处不改变库存。</InfoBox><ErrorBox error={mutation.error || optionError} /><Footer busy={mutation.busy} uncertain={mutation.uncertain} onClose={onClose} text="保存并启用版本" /></form></Modal>;
}

function WorkOrderForm({ companyId, boms, options, initialBomId, seed, mode = "create", onClose, onSaved }: { companyId: number; boms: Bom[]; options: Options; initialBomId?: number; seed?: WorkOrder; mode?: WorkMode; onClose: () => void; onSaved: OnSaved }) {
  const originalBom: Bom | undefined = seed ? { id: seed.bomId, productId: seed.productId, productCode: seed.productCode, productName: seed.productName, unit: seed.unit, version: seed.bomVersion, revision: 1, outputQuantity: seed.bomOutputQuantity, status: boms.find(item => item.id === seed.bomId)?.status ?? "snapshot", notes: "工单原始 BOM 快照", createdBy: "", createdAt: "", archiveReason: "", lines: (seed.lines ?? []).map(line => ({ ...line, id: line.bomLineId, quantity: line.bomQuantity })) } : undefined;
  const choices = boms.filter(bom => bom.status === "active" && !(mode === "edit" && seed?.bomId === bom.id));
  if (mode === "edit" && originalBom) choices.unshift(originalBom);
  const [bomId, setBomId] = useState(String(seed?.bomId ?? initialBomId ?? ""));
  const [quantity, setQuantity] = useState(seed?.quantity ?? "1"), [source, setSource] = useState(String(seed?.sourceWarehouseId ?? "")), [target, setTarget] = useState(String(seed?.targetWarehouseId ?? "")), [plannedDate, setPlannedDate] = useState(mode === "edit" && seed ? seed.plannedDate : businessToday()), [notes, setNotes] = useState(seed?.notes ?? ""), [reason, setReason] = useState("");
  const [errors, setErrors] = useState<Errors>({}); const mutation = useMutation(companyId, onSaved), bom = choices.find(item => item.id === Number(bomId));
  const sourceError = seed && String(seed.sourceWarehouseId) === source && seed.sourceWarehouseStatus && seed.sourceWarehouseStatus !== "active" ? "原料仓已停用，请选择启用的仓库" : "";
  const targetError = seed && String(seed.targetWarehouseId) === target && seed.targetWarehouseStatus && seed.targetWarehouseStatus !== "active" ? "成品仓已停用，请选择启用的仓库" : "";
  const reference = seed && String(seed.bomId) === bomId ? seed : bom;
  const bomReferenceError = reference && ((reference.productStatus && reference.productStatus !== "active") || (reference.currentProductUnit && reference.currentProductUnit !== reference.unit) || reference.lines?.some(line => (line.productStatus && line.productStatus !== "active") || (line.currentProductUnit && line.currentProductUnit !== line.unit))) ? "原配方存在停用商品或库存单位变化。请先核对商品资料并修订 BOM，再选择有效版本；不能悄悄换算旧用量。" : "";
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (mutation.retry(event.currentTarget)) return; const next: Errors = {}; if (!bom) next.bomId = "请选择启用的 BOM 版本，复制不能沿用归档版本"; if (!source) next.source = "请选择原料仓"; else if (sourceError) next.source = sourceError; if (!target) next.target = "请选择成品仓"; else if (targetError) next.target = targetError;
    if (mode !== "create" && (!seed || reason.trim().length < 4)) next.reason = "请填写至少 4 个字符的编辑或复制原因";
    if (mode === "edit" && seed?.status !== "draft") next.reason = "只有待审核且未领料工单能编辑";
    if (bomReferenceError) next.bomId = bomReferenceError;
    const quantityError = productionQuantityError(quantity); if (quantityError) next.quantity = quantityError;
    const dateError = productionDateError(plannedDate); if (dateError) next.plannedDate = dateError;
    if (bom && !quantityError) for (const line of bom.lines) try { productionRequirement(quantity, line.quantity, bom.outputQuantity); } catch (failure) { next.quantity = `${line.productCode}：${(failure as Error).message}`; }
    setErrors(next); if (Object.keys(next).length) return;
    const action = mode === "edit" ? "update_work_order_draft" : mode === "copy" ? "copy_work_order" : "create_work_order";
    void mutation.submit({ action, ...(mode === "edit" && seed ? { id: seed.id, revision: seed.revision, reason: reason.trim() } : mode === "copy" && seed ? { sourceOrderId: seed.id, sourceRevision: seed.revision, reason: reason.trim() } : {}), bomId: Number(bomId), quantity: quantity.trim(), sourceWarehouseId: Number(source), targetWarehouseId: Number(target), plannedDate, notes }, event.currentTarget);
  }
  return <Modal title={mode === "edit" ? `编辑待审核工单 · ${seed?.workOrderNumber}` : mode === "copy" ? "复制为新生产工单" : "新建生产工单"} busy={mutation.locked} onClose={onClose}><form onSubmit={save} noValidate>{seed && <InfoBox>{mode === "edit" ? "编辑原工单" : "复制来源"}：{seed.workOrderNumber} · 修订 {seed.revision}。{mode === "copy" ? "新单计划日期默认今天；不继承原单号、审批、领料、完工或成本。确认保存前不会创建新单。" : "保留完整旧版；未更换 BOM 时沿用原工单配方快照，换 BOM 后重新计算全部原料。"}</InfoBox>}<fieldset disabled={mutation.locked} className={styles.fieldset}><div className="form-grid">
    <Field label="成品 BOM 版本 *" error={errors.bomId || bomReferenceError || (!bom && bomId ? "原 BOM 已归档或不可用，请选择启用版本" : undefined)} wide><select value={bomId} aria-invalid={Boolean(errors.bomId)} onChange={event => setBomId(event.target.value)}><option value="">请选择启用的 BOM</option>{bomId && !bom && <option value={bomId}>原版本 v{seed?.bomVersion}（不可用于复制，请更换）</option>}{choices.map(item => <option key={item.id} value={item.id}>{item.productCode} · {item.productName} · v{item.version}（基准 {item.outputQuantity} {item.unit}）{mode === "edit" && seed?.bomId === item.id ? " · 原工单快照" : ""}{item.status === "archived" ? " · 已归档" : ""}</option>)}</select></Field>
    <Field label={`生产数量 *${bom ? `（${bom.unit}）` : ""}`} error={errors.quantity}><input inputMode="decimal" value={quantity} maxLength={19} aria-invalid={Boolean(errors.quantity)} onChange={event => setQuantity(event.target.value)} /></Field>
    <Field label="计划日期 *" error={errors.plannedDate}><input type="date" value={plannedDate} aria-invalid={Boolean(errors.plannedDate)} onChange={event => setPlannedDate(event.target.value)} /></Field>
    <Field label="原料出库仓 *" error={errors.source || sourceError}><select value={source} aria-invalid={Boolean(errors.source || sourceError)} onChange={event => setSource(event.target.value)}><option value="">请选择原料仓</option>{source && !options.warehouses.some(item => String(item.id) === source) && <option value={source}>{seed?.sourceWarehouseName}（原仓库）</option>}{options.warehouses.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}{item.batchManaged ? "（批次仓）" : ""}</option>)}</select></Field>
    <Field label="成品入库仓 *" error={errors.target || targetError}><select value={target} aria-invalid={Boolean(errors.target || targetError)} onChange={event => setTarget(event.target.value)}><option value="">请选择成品仓</option>{target && !options.warehouses.some(item => String(item.id) === target) && <option value={target}>{seed?.targetWarehouseName}（原仓库）</option>}{options.warehouses.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}{item.batchManaged ? "（批次仓）" : ""}</option>)}</select></Field>
    <Field label="备注" wide><textarea maxLength={2000} rows={2} value={notes} onChange={event => setNotes(event.target.value)} /></Field>
    {mode !== "create" && <Field label="编辑 / 复制原因 *" error={errors.reason} wide><textarea value={reason} maxLength={500} rows={2} aria-invalid={Boolean(errors.reason)} onChange={event => setReason(event.target.value)} /></Field>}
  </div><BusinessFields companyId={companyId} entityType="production_work" recordId={seed?.id} />
  {bom && <><div className={styles.lineHeading}><strong>原料需求预览</strong><span>保存后锁定当前版本快照</span></div><MaterialTable bom={bom} quantity={quantity} /></>}</fieldset>
    <InfoBox>保存为待审核工单，不扣库存。审核后一次领齐原料，再全部完工入库。全部原料未消耗且已收回时可退料并终止；不支持分批生产、部分退料或自动展开多级 BOM。</InfoBox><ErrorBox error={mutation.error} /><Footer busy={mutation.busy} uncertain={mutation.uncertain} onClose={onClose} text="保存工单" /></form></Modal>;
}

function WorkAction({ companyId, detail, action, onClose, onSaved }: { companyId: number; detail: Detail; action: Action; onClose: () => void; onSaved: OnSaved }) {
  const work = detail.workOrder, lines = work.lines ?? [], [date, setDate] = useState(businessToday()), [batchNumber, setBatchNumber] = useState(""), [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false), [selected, setSelected] = useState<Record<number, string>>({}), [errors, setErrors] = useState<Errors>({});
  const mutation = useMutation(companyId, onSaved), isReturn = action === "return_all_and_close", dated = action === "issue" || action === "complete" || isReturn;
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (mutation.retry(event.currentTarget)) return; const next: Errors = {}, body: Record<string, unknown> = { action, id: work.id, revision: work.revision };
    if (dated) {
      const error = productionDateError(date, action === "issue" ? work.plannedDate : work.issue?.businessDate ?? work.plannedDate); if (error) next.date = error; body.businessDate = date;
    }
    if (action === "issue") body.lines = lines.map(line => { const stock = detail.stock.find(item => stockKey(item) === selected[line.id] && item.productId === line.productId && item.warehouseId === work.sourceWarehouseId);
      if (!stock) next[String(line.id)] = "请选择此原料的库存批次";
      else if (scaledProductionQuantity(stock.availableQuantity) < scaledProductionQuantity(line.requiredQuantity)) next[String(line.id)] = "该批次可用库存不足，不能整单领料";
      return { workOrderLineId: line.id, batchNumber: stock?.batchNumber ?? "" };
    });
    if (action === "complete") { if (work.targetBatchManaged && !batchNumber.trim()) next.batchNumber = "成品批次仓必须填写批次"; body.batchNumber = work.targetBatchManaged ? batchNumber.trim() : ""; }
    if (action === "cancel" || isReturn) {
      if (reason.trim().length < 4 || reason.trim().length > 500) next.reason = "请填写 4–500 个字符的原因";
      body.reason = reason.trim();
    }
    if (isReturn) {
      if (work.status !== "issued" || !work.issue || work.issue.lines.length !== lines.length || work.completion || work.materialReturn) next.source = "当前工单不满足全量退料条件，请重新读取工单。";
      if (!confirmed) next.confirmation = "请先核实全部原料未消耗且已全部收回，再勾选确认";
      body.confirmAllUnused = confirmed;
    }
    setErrors(next); if (Object.keys(next).length) return; void mutation.submit(body, event.currentTarget);
  }
  return <Modal title={`${ACTION[action]} · ${work.workOrderNumber}`} busy={mutation.locked} onClose={onClose}><form onSubmit={save} noValidate><Summary entries={[["成品", `${work.productCode} · ${work.productName}`], ["生产数量", `${work.quantity} ${work.unit}`], ["原料仓", work.sourceWarehouseName], ["成品仓", work.targetWarehouseName]]} /><fieldset disabled={mutation.locked} className={styles.fieldset}>
    {dated && <div className="form-grid"><Field label={`${action === "issue" ? "领料" : isReturn ? "退料" : "完工"}日期 *`} error={errors.date}><input type="date" value={date} max={businessToday()} min={action === "issue" ? work.plannedDate : work.issue?.businessDate} aria-invalid={Boolean(errors.date)} onChange={event => setDate(event.target.value)} /></Field>{action === "complete" && work.targetBatchManaged && <Field label="成品批次 *" error={errors.batchNumber}><input value={batchNumber} maxLength={120} aria-invalid={Boolean(errors.batchNumber)} onChange={event => setBatchNumber(event.target.value)} /></Field>}</div>}
    {action === "issue" && <><InfoBox>每种原料选择一个可用批次，一次扣除快照要求的全部用量。若任意原料不足，整张领料单不会过账。显示的库存是打开弹窗时的快照，保存时会再次校验。</InfoBox><div className="data-table-wrap"><table className={`data-table ${styles.lineTable}`}><thead><tr><th>#</th><th>原料 / 单位</th><th>本次必须领用</th><th>库存批次 *</th></tr></thead><tbody>{lines.map(line => <tr key={line.id}><td>{line.lineNumber}</td><td>{line.productCode}<small className="block-small">{line.productName} · {line.unit}</small></td><td className={styles.quantity}>{line.requiredQuantity}</td><td><select aria-label={`${line.productCode}库存批次`} value={selected[line.id] ?? ""} aria-invalid={Boolean(errors[String(line.id)])} onChange={event => setSelected(current => ({ ...current, [line.id]: event.target.value }))}><option value="">请选择库存批次</option>{detail.stock.filter(item => item.productId === line.productId && item.warehouseId === work.sourceWarehouseId).map(item => <option key={stockKey(item)} value={stockKey(item)}>{item.batchNumber || "普通库存（无批次）"} · 可用 {item.availableQuantity}{scaledProductionQuantity(item.availableQuantity) < scaledProductionQuantity(line.requiredQuantity) ? "（不足）" : ""}</option>)}</select>{errors[String(line.id)] && <small className={styles.fieldError} role="alert">{errors[String(line.id)]}</small>}</td></tr>)}</tbody></table></div></>}
    {action === "complete" && <InfoBox>将全部 {work.quantity} {work.unit} 成品入库至 {work.targetWarehouseName}。实际领料材料成本 {productionMoney(work.issue?.materialCost ?? "0")} 转入成品成本；系统保留单位成本精度造成的差额，不计人工和制造费用。</InfoBox>}
    {action === "approve" && <InfoBox>审核确认当前 BOM 快照、生产数量和出入库仓库。此步不改变库存；审核通过后才能整单领料。</InfoBox>}
    {action === "cancel" && <><InfoBox>只能取消尚未领料的工单，原工单与原因会保留。已领料或已完工工单不能使用此操作。</InfoBox><div className="form-grid"><Field label="取消原因 *" error={errors.reason} wide><textarea rows={3} maxLength={500} value={reason} aria-invalid={Boolean(errors.reason)} onChange={event => setReason(event.target.value)} /></Field></div></>}
    {isReturn && <>
      <InfoBox>仅适用于全部原料尚未消耗、实物已全部收回的工单。将原领料全部按原仓、原批次、原单位成本退回；不能用来处理部分消耗、报废或已完工拆解。原领料和版本记录保留，不产生完工、应付款、现金或总账凭证。终止后不能重开，需要生产时请复制新工单重新审核。</InfoBox>
      <Summary entries={[["原领料单", work.issue?.documentNumber || "缺少原领料"], ["退回仓库", work.sourceWarehouseName], ["本次退回材料成本", productionMoney(work.issue?.materialCost ?? "0")], ["退料后在制材料成本", productionMoney("0")]]} />
      <ReadOnlyTable label="全量退料预览" rows={work.issue?.lines ?? []} headers={["原料", "原批次", "原领数量 / 本次全退", "单位", "原单位成本", "退回材料成本"]} renderRow={line => { const material = lines.find(item => item.id === line.workOrderLineId); return <tr key={line.workOrderLineId}><td>{material?.productCode} · {material?.productName}</td><td>{line.batchNumber || "无批次"}</td><td>{line.quantity}</td><td>{material?.unit}</td><td>{productionMoney(line.unitCost)}</td><td>{productionMoney(line.materialCost)}</td></tr>; }} />
      <div className="form-grid"><Field label="退料并终止原因 *" error={errors.reason} wide><textarea rows={3} maxLength={500} value={reason} aria-invalid={Boolean(errors.reason)} onChange={event => setReason(event.target.value)} /></Field></div>
      <label className={styles.confirmation}><input type="checkbox" checked={confirmed} aria-label="确认全部原料未消耗且已全部收回" aria-invalid={Boolean(errors.confirmation)} onChange={event => setConfirmed(event.target.checked)} /><span>我已核实全部原料未消耗且已全部收回，确认按上述原仓、原批次全量退料并终止工单。</span></label>
      {errors.confirmation && <small className={styles.fieldError} role="alert">{errors.confirmation}</small>}<ErrorBox error={errors.source || ""} />
      <p className={styles.caption}>系统没有独立在制仓或逐步耗料记录，不会自动证明实物未消耗。保存时仍会重新校验版本、权限、商品单位和库存业务日期。</p>
    </>}
  </fieldset><ErrorBox error={mutation.error} /><Footer busy={mutation.busy} uncertain={mutation.uncertain} onClose={onClose} text={ACTION[action]} /></form></Modal>;
}
function ArchiveBom({ companyId, bom, onClose, onSaved }: { companyId: number; bom: Bom; onClose: () => void; onSaved: OnSaved }) {
  const [reason, setReason] = useState(""), [error, setError] = useState(""); const mutation = useMutation(companyId, onSaved);
  function save(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (mutation.retry(event.currentTarget)) return; if (reason.trim().length < 4) { setError("请填写至少 4 个字符的归档原因"); return; } setError(""); void mutation.submit({ action: "archive_bom", id: bom.id, revision: bom.revision, reason: reason.trim() }, event.currentTarget); }
  return <Modal title={`归档 BOM · ${bom.productName} v${bom.version}`} busy={mutation.locked} onClose={onClose}><form onSubmit={save} noValidate><InfoBox>归档后不能用此版本新建工单。已有工单快照、领料和完工历史不会删除。</InfoBox><fieldset className={styles.fieldset} disabled={mutation.locked}><div className="form-grid"><Field label="归档原因 *" error={error} wide><textarea rows={3} maxLength={500} value={reason} aria-invalid={Boolean(error)} onChange={event => setReason(event.target.value)} /></Field></div></fieldset><ErrorBox error={mutation.error} /><Footer busy={mutation.busy} uncertain={mutation.uncertain} onClose={onClose} text="确认归档" /></form></Modal>;
}

function ProductionWorkspace({ companyId, permissions, targetId, targetRequestKey, onChanged, onOpenInventoryDocument }: Props) {
  const [tab, setTab] = useState<"orders" | "boms">("orders"), [data, setData] = useState<Listing>(EMPTY), [dialog, setDialogState] = useState<Dialog>(null);
  const [query, setQuery] = useState(""), [search, setSearch] = useState(""), [status, setStatus] = useState(""), [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [jump, setJump] = useState("1");
  const [loading, setLoading] = useState(false), [detailLoading, setDetailLoading] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState(""); const sequence = useRef(0), detailSequence = useRef(0);
  const active = useRef(true), dialogRef = useRef<Dialog>(null), handledTarget = useRef<string | null>(null);
  const [navigationNotice, setNavigationNotice] = useState("");
  useEffect(() => { const lists = sequence, details = detailSequence; active.current = true; return () => { active.current = false; lists.current++; details.current++; }; }, []);
  const setDialog = useCallback((next: Dialog) => { if (!active.current) return; detailSequence.current++; dialogRef.current = next; setDetailLoading(false); setDialogState(next); }, []);
  const canRead = permissions.includes("inventory.read") && permissions.includes("products.read"), canBom = canRead && permissions.includes("products.write"), canWrite = canRead && permissions.includes("inventory.write"), canPost = canWrite && permissions.includes("inventory.approve"), canCancel = canWrite && permissions.includes("records.correct"), canReturn = canPost && permissions.includes("records.correct");
  const load = useCallback(async () => {
    if (!canRead || !active.current) return false;
    const request = ++sequence.current; setLoading(true); setError("");
    try { const params = new URLSearchParams({ companyId: String(companyId), page: String(tab === "orders" ? page : 1), pageSize: String(pageSize), q: tab === "orders" ? search : "", status: tab === "orders" ? status : "" }); const result = await api<Listing>(`/api/production?${params}`); if (!active.current || request !== sequence.current) return false;
      if (!Array.isArray(result?.workOrders) || !Array.isArray(result.boms) || !Array.isArray(result.options?.products) || !Array.isArray(result.options?.warehouses) || !Number.isSafeInteger(result.total) || result.total < 0) throw new Error("生产列表响应不完整，请重新加载");
      result.boms.forEach(checkedBom); setData(result); const last = Math.max(1, Math.ceil(result.total / pageSize)); if (tab === "orders" && page > last) { setPage(last); setJump(String(last)); } return true;
    } catch (failure) { if (active.current && request === sequence.current) setError(failure instanceof Error ? failure.message : "生产数据加载失败"); return false; } finally { if (active.current && request === sequence.current) setLoading(false); }
  }, [companyId, page, pageSize, search, status, tab, canRead]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => clearTimeout(timer); }, [load]);
  const openOrder = useCallback(async (id: number, action?: Action) => { if (!active.current) return; const request = ++detailSequence.current; setDetailLoading(true); setError(""); try { const detail = await api<Detail>(`/api/production?companyId=${companyId}&id=${id}`); if (!active.current || request !== detailSequence.current) return;
    const workOrder = checkedWorkOrder(detail?.workOrder); if (workOrder.id !== id || !Array.isArray(detail.stock) || !detail.stock.every(row => validId(row.productId) && validId(row.warehouseId) && typeof row.batchNumber === "string" && [row.availableQuantity, row.quantityOnHand, row.quantityReserved, row.averageCost].every(decimal))) throw new Error("工单详情或库存批次响应不一致，请重新读取");
    setDialog(action ? { kind: "action", detail, action } : { kind: "order", detail });
  } catch (failure) { if (active.current && request === detailSequence.current) setError(failure instanceof Error ? failure.message : "工单详情加载失败"); } finally { if (active.current && request === detailSequence.current) setDetailLoading(false); } }, [companyId, setDialog]);
  useEffect(() => {
    const request = inventorySourceRequestKey(targetId, targetRequestKey);
    if (!canRead || !request || handledTarget.current === request) return;
    let disposed = false;
    queueMicrotask(() => {
      if (disposed || !active.current) return;
      if (dialogRef.current && ["createBom", "createOrder", "archiveBom", "action"].includes(dialogRef.current.kind)) {
        setNavigationNotice("已收到其它窗口的生产工单请求；当前表单保留，关闭或完成后自动打开目标工单。"); return;
      }
      handledTarget.current = request; setNavigationNotice(""); setTab("orders"); void openOrder(targetId!);
    });
    return () => { disposed = true; };
  }, [canRead, targetId, targetRequestKey, dialog, openOrder]);
  async function openBom(id: number) { if (!active.current) return; const request = ++detailSequence.current; setDetailLoading(true); setError(""); try { const result = await api<{ bom: Bom }>(`/api/production?companyId=${companyId}&bomId=${id}`); if (!active.current || request !== detailSequence.current) return; const bom = checkedBom(result?.bom); if (bom.id !== id) throw new Error("返回的 BOM 与当前选择不一致，请重新读取"); setDialog({ kind: "bom", bom }); } catch (failure) { if (active.current && request === detailSequence.current) setError(failure instanceof Error ? failure.message : "BOM详情加载失败"); } finally { if (active.current && request === detailSequence.current) setDetailLoading(false); } }
  async function openVersion(kind: "bom" | "order", id: number, revision: number) {
    if (!active.current) return; const request = ++detailSequence.current; setDetailLoading(true); setError("");
    try {
      const result = await api<{ bom?: Bom; workOrder?: WorkOrder; versionSnapshot: Bom | WorkOrder }>(`/api/production?companyId=${companyId}&${kind === "bom" ? "bomId" : "id"}=${id}&historyRevision=${revision}`);
      if (!active.current || request !== detailSequence.current) return;
      const snapshot = kind === "bom" ? checkedBom(result.versionSnapshot as Bom) : checkedWorkOrder(result.versionSnapshot as WorkOrder), current = kind === "bom" ? checkedBom(result.bom) : checkedWorkOrder(result.workOrder);
      if (snapshot.id !== id || current.id !== id || snapshot.revision !== revision) throw new Error("历史快照与指定单据 / 修订不一致，未展示其他版本");
      const entry = current.history?.find(item => item.revision === revision);
      setDialog(kind === "bom" ? { kind: "bomHistory", bom: snapshot as Bom, entry } : { kind: "orderHistory", work: snapshot as WorkOrder, entry });
    } catch (failure) { if (active.current && request === detailSequence.current) setError(failure instanceof Error ? failure.message : "历史版本加载失败"); }
    finally { if (active.current && request === detailSequence.current) setDetailLoading(false); }
  }
  async function saved(result: Mutation) {
    if (!active.current || dialogRef.current !== dialog) return;
    const message = result.replayed ? "已读取上次成功结果，没有重复过账。" : "已保存，业务记录与操作日志已保留。领料与完工结果可在工单详情核对。";
    setNotice(message); if (result.bom) setDialog({ kind: "bom", bom: result.bom }); else if (result.workOrder) setDialog({ kind: "order", detail: { workOrder: result.workOrder, stock: [] } }); else return;
    const scope = detailSequence.current;
    const refreshes = await Promise.allSettled([load(), Promise.resolve().then(() => onChanged?.())]);
    if (active.current && scope === detailSequence.current && (refreshes[0].status === "rejected" || refreshes[0].value === false || refreshes[1].status === "rejected")) setNotice(`${message} 列表或关联视图刷新失败，请刷新核对，不要重复提交。`);
  }
  function switchTab(next: "orders" | "boms") { setTab(next); setPage(1); setJump("1"); setQuery(""); setSearch(""); setStatus(""); }
  const filteredBoms = data.boms.filter(bom => (!status || bom.status === status) && (!search || `${bom.productCode} ${bom.productName} ${bom.notes}`.toLowerCase().includes(search.toLowerCase()))), total = tab === "orders" ? data.total : filteredBoms.length, pages = Math.max(1, Math.ceil(total / pageSize)), displayPage = Math.min(page, pages), visibleBoms = filteredBoms.slice((displayPage - 1) * pageSize, displayPage * pageSize);
  const work = dialog?.kind === "order" ? dialog.detail.workOrder : null;
  function inventoryDocument(posting: Posting) { return onOpenInventoryDocument ? <button type="button" className={styles.link} data-dialog-navigation onClick={() => { notifyWorkspaceNavigation(); setDialog(null); onOpenInventoryDocument(posting.inventoryDocumentId); }}>{posting.documentNumber}</button> : <strong>{posting.documentNumber}</strong>; }
  const workOrderColumns: TableColumn<WorkOrder>[] = [
    { key: "workOrderNumber", label: "生产工单号", defaultWidth: 190, requiredVisible: true, render: order => <button type="button" className={styles.link} disabled={detailLoading} onClick={() => void openOrder(order.id)}>{order.workOrderNumber}</button> },
    { key: "product", label: "成品 / BOM", defaultWidth: 250, render: order => <>{order.productCode} · {order.productName}<small className="block-small">BOM v{order.bomVersion}</small></> },
    { key: "plannedDate", label: "计划日期", defaultWidth: 130, render: order => order.plannedDate },
    { key: "quantity", label: "生产数量", defaultWidth: 140, render: order => <>{order.quantity} {order.unit}</> },
    { key: "warehouses", label: "原料仓 → 成品仓", defaultWidth: 230, render: order => <>{order.sourceWarehouseName} → {order.targetWarehouseName}</> },
    { key: "status", label: "状态", defaultWidth: 110, render: order => <State value={order.status} /> },
    { key: "materialCost", label: "实际材料成本", defaultWidth: 170, render: order => ["issued", "completed", "returned"].includes(order.status) ? productionMoney(order.materialCost) : "尚未领料" },
    { key: "returnedMaterialCost", label: "已退回材料成本", defaultWidth: 170, render: order => productionMoney(order.returnedMaterialCost ?? "0") },
    { key: "workInProgressCost", label: "在制材料成本", defaultWidth: 170, render: order => productionMoney(order.workInProgressCost) },
    { key: "createdBy", label: "制单人", defaultWidth: 120, render: order => order.createdBy },
  ];
  const bomColumns: TableColumn<Bom>[] = [
    { key: "product", label: "成品编码 / 名称", defaultWidth: 260, requiredVisible: true, render: bom => <button type="button" className={styles.link} disabled={detailLoading} onClick={() => void openBom(bom.id)}>{bom.productCode} · {bom.productName}</button> },
    { key: "version", label: "版本", defaultWidth: 90, render: bom => <>v{bom.version}</> },
    { key: "outputQuantity", label: "基准产量", defaultWidth: 140, render: bom => <>{bom.outputQuantity} {bom.unit}</> },
    { key: "lineCount", label: "原料项数", defaultWidth: 110, render: bom => bom.lines.length },
    { key: "status", label: "状态", defaultWidth: 120, render: bom => <State value={bom.status} /> },
    { key: "createdBy", label: "创建人", defaultWidth: 120, render: bom => bom.createdBy },
    { key: "createdAt", label: "创建时间（北京时间）", defaultWidth: 200, render: bom => productionTime(bom.createdAt) },
  ];
  if (!canRead) return <div className={styles.notice}>当前账号没有查看生产资料的权限，需要商品查看和库存查看权限。</div>;
  return <div className={`page-stack ${styles.workspace}`}><div className="section-heading"><div><span className="eyebrow">生产管理</span><h1>BOM 与生产工单</h1></div><div className="button-row"><button type="button" className="secondary-btn" disabled={loading} onClick={() => void load()}><RefreshCw size={16} />刷新</button>{tab === "boms" && canBom && <button type="button" className="primary-btn" onClick={() => setDialog({ kind: "createBom" })}><Plus size={16} />新建 BOM</button>}{tab === "orders" && canWrite && <button type="button" className="primary-btn" onClick={() => setDialog({ kind: "createOrder" })}><Plus size={16} />新建工单</button>}</div></div>
    <nav className={styles.tabs} aria-label="生产业务页签"><button type="button" className={tab === "boms" ? styles.active : ""} onClick={() => switchTab("boms")}>BOM 版本</button><button type="button" className={tab === "orders" ? styles.active : ""} onClick={() => switchTab("orders")}>生产工单</button></nav>
    {navigationNotice && <p className={styles.notice} role="status">{navigationNotice}</p>}{notice && <div className={styles.success}><CheckCircle2 size={17} /><span>{notice}</span><button type="button" aria-label="关闭提示" onClick={() => setNotice("")}><X size={16} /></button></div>}<ErrorBox error={error} />
    <article className="panel"><div className={styles.toolbar}><form data-workspace-filter className="search-box" onSubmit={event => { event.preventDefault(); setSearch(query.trim()); setPage(1); setJump("1"); }}><Search size={16} /><input value={query} maxLength={120} placeholder={tab === "orders" ? "搜索工单号、商品编码或名称" : "搜索成品编码、名称或备注"} onChange={event => setQuery(event.target.value)} /><button type="submit" className="button-link">搜索</button></form><select aria-label="业务状态" value={status} onChange={event => { setStatus(event.target.value); setPage(1); setJump("1"); }}><option value="">全部状态</option>{tab === "orders" ? Object.entries(STATUS).map(([value, label]) => <option key={value} value={value}>{label}</option>) : <><option value="active">启用版本</option><option value="archived">归档版本</option></>}</select>{detailLoading && <span className={styles.caption}>正在读取详情...</span>}</div>
    {tab === "orders" ? <ConfigurableDataTable tableId="production.workOrders" customEntityType="production_work" tableLabel="生产工单" columns={workOrderColumns} rows={loading ? [] : data.workOrders} rowKey="id" className={styles.table} loading={loading} empty={<div className={styles.empty}><Factory size={25} />暂无匹配的生产工单</div>} /> : <ConfigurableDataTable tableId="production.boms" customEntityType="production_bom" tableLabel="BOM 版本" columns={bomColumns} rows={loading ? [] : visibleBoms} rowKey="id" className={styles.table} loading={loading} empty={<div className={styles.empty}><FileText size={25} />暂无匹配的 BOM 版本</div>} />}
    <div className={styles.pagination}><span>共 {total} 条 · 第 {displayPage} / {pages} 页</span><select aria-label="每页条数" value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); setJump("1"); }}>{[10, 20, 50, 100].map(size => <option key={size} value={size}>{size} 条/页</option>)}</select><button type="button" className="icon-only" aria-label="上一页" disabled={displayPage <= 1 || loading} onClick={() => { setPage(displayPage - 1); setJump(String(displayPage - 1)); }}><ChevronLeft size={16} /></button><button type="button" className="icon-only" aria-label="下一页" disabled={displayPage >= pages || loading} onClick={() => { setPage(displayPage + 1); setJump(String(displayPage + 1)); }}><ChevronRight size={16} /></button><form data-workspace-filter onSubmit={event => { event.preventDefault(); const next = Math.max(1, Math.min(pages, Math.trunc(Number(jump) || 1))); setPage(next); setJump(String(next)); }}><input type="number" min="1" max={pages} aria-label="跳转页码" value={jump} onChange={event => setJump(event.target.value)} /><button type="submit" className="button-link">跳转</button></form></div></article>
    {dialog?.kind === "createBom" && <BomForm key={`${dialog.mode ?? "create"}-${dialog.bom?.id ?? "new"}-${dialog.bom?.revision ?? 0}`} companyId={companyId} options={data.options} boms={data.boms} mode={dialog.mode} seed={dialog.bom} onClose={() => setDialog(null)} onSaved={saved} />}
    {dialog?.kind === "createOrder" && <WorkOrderForm key={`${dialog.mode ?? "create"}-${dialog.work?.id ?? "new"}-${dialog.work?.revision ?? 0}`} companyId={companyId} boms={data.boms} options={data.options} initialBomId={dialog.bomId} seed={dialog.work} mode={dialog.mode} onClose={() => setDialog(null)} onSaved={saved} />}
    {dialog?.kind === "archiveBom" && <ArchiveBom companyId={companyId} bom={dialog.bom} onClose={() => setDialog({ kind: "bom", bom: dialog.bom })} onSaved={saved} />}
    {dialog?.kind === "action" && <WorkAction companyId={companyId} detail={dialog.detail} action={dialog.action} onClose={() => setDialog({ kind: "order", detail: dialog.detail })} onSaved={saved} />}
    {dialog?.kind === "bom" && <Modal title={`${dialog.bom.productName} · BOM v${dialog.bom.version}`} onClose={() => setDialog(null)}><ErrorBox error={error} /><BusinessValues companyId={companyId} entityType="production_bom" recordId={dialog.bom.id} /><Summary entries={[["成品编码", dialog.bom.productCode], ["基准产量", `${dialog.bom.outputQuantity} ${dialog.bom.unit}`], ["版本状态", <State key="status" value={dialog.bom.status} />], ["创建人", dialog.bom.createdBy]]} /><div className={styles.actions}>{canBom && <><button type="button" className="secondary-btn" disabled={detailLoading} onClick={() => setDialog({ kind: "createBom", bom: dialog.bom, mode: "revise" })}>修订为新版本</button><button type="button" className="secondary-btn" disabled={detailLoading} onClick={() => setDialog({ kind: "createBom", bom: dialog.bom, mode: "copy" })}>复制 BOM</button></>}{canWrite && dialog.bom.status === "active" && <button type="button" className="primary-btn" onClick={() => setDialog({ kind: "createOrder", bomId: dialog.bom.id })}>按此 BOM 新建工单</button>}{canBom && dialog.bom.status === "active" && <button type="button" className="danger-btn" onClick={() => setDialog({ kind: "archiveBom", bom: dialog.bom })}>归档版本</button>}</div>{dialog.bom.sourceBom && <InfoBox>来源 BOM：<button type="button" className={styles.link} disabled={detailLoading} onClick={() => void openVersion("bom", dialog.bom.sourceBom!.id, dialog.bom.sourceBom!.revision)}>{dialog.bom.sourceBom.productCode} · v{dialog.bom.sourceBom.version} / r{dialog.bom.sourceBom.revision}</button></InfoBox>}<MaterialTable bom={dialog.bom} /><ProductionHistory key={`bom-${dialog.bom.id}`} entries={dialog.bom.history} busy={detailLoading} onOpen={revision => void openVersion("bom", dialog.bom.id, revision)} /><p className={styles.notes}>{dialog.bom.notes || "无备注"}</p>{dialog.bom.archiveReason && <InfoBox>归档原因：{dialog.bom.archiveReason}</InfoBox>}<div className={styles.footer}><button type="button" className="secondary-btn" onClick={() => setDialog(null)}>关闭</button></div></Modal>}
    {work && <Modal title={`${work.workOrderNumber} · ${STATUS[work.status]}`} onClose={() => setDialog(null)}><ErrorBox error={error} /><BusinessValues companyId={companyId} entityType="production_work" recordId={work.id} /><Summary entries={[["成品", `${work.productCode} · ${work.productName}`], ["生产数量", `${work.quantity} ${work.unit}`], ["计划日期", work.plannedDate], ["BOM / 工单版本", `BOM v${work.bomVersion} / 工单 v${work.revision}`], ["原料仓", work.sourceWarehouseName], ["成品仓", work.targetWarehouseName], ["制单人", work.createdBy], ["审核人", work.approvedBy || "未审核"], ["原领料材料成本", work.issue ? productionMoney(work.materialCost) : "尚未领料"], ["已退回材料成本", productionMoney(work.returnedMaterialCost ?? "0")], ["在制材料成本", productionMoney(work.workInProgressCost)], ["成品入库成本", work.completion ? productionMoney(work.completion.capitalizedCost) : "尚未完工"], ["成本精度差额", work.completion ? productionMoney(work.completion.roundingDifference) : "—"]]} />
    <div className={styles.actions}><button type="button" className="secondary-btn" disabled={detailLoading} onClick={() => void openBom(work.bomId)}>查看 BOM 版本</button>{canWrite && work.status === "draft" && <button type="button" className="secondary-btn" disabled={detailLoading} onClick={() => setDialog({ kind: "createOrder", mode: "edit", work })}>编辑待审核工单</button>}{canWrite && <button type="button" className="secondary-btn" disabled={detailLoading} onClick={() => setDialog({ kind: "createOrder", mode: "copy", work })}>复制为新工单</button>}{canPost && work.status === "draft" && <button type="button" className="primary-btn" disabled={detailLoading} onClick={() => void openOrder(work.id, "approve")}>审核工单</button>}{canPost && work.status === "approved" && <button type="button" className="primary-btn" disabled={detailLoading} onClick={() => void openOrder(work.id, "issue")}>整单领料</button>}{canPost && work.status === "issued" && <button type="button" className="primary-btn" disabled={detailLoading} onClick={() => void openOrder(work.id, "complete")}>全部完工入库</button>}{canReturn && work.status === "issued" && work.issue && !work.completion && !work.materialReturn && <button type="button" className="danger-btn" disabled={detailLoading} onClick={() => void openOrder(work.id, "return_all_and_close")}>全部退料并终止</button>}{canCancel && ["draft", "approved"].includes(work.status) && <button type="button" className="danger-btn" disabled={detailLoading} onClick={() => void openOrder(work.id, "cancel")}>取消工单</button>}</div>
    <InfoBox>成本仅包含实际领用原料，未包含人工、制造费用或损耗分摊。已领料工单不能直接取消；全部原料未消耗且已收回时，可由具备权限的人员全量退料并终止。当前不支持部分耗料、报废或完工拆解。</InfoBox><div className="data-table-wrap"><table className={`data-table ${styles.lineTable}`}><thead><tr><th>#</th><th>原料编码 / 名称</th><th>BOM 基准用量</th><th>工单锁定用量</th><th>单位</th></tr></thead><tbody>{work.lines?.map(line => <tr key={line.id}><td>{line.lineNumber}</td><td>{line.productCode}<small className="block-small">{line.productName}</small></td><td>{line.bomQuantity}</td><td>{line.requiredQuantity}</td><td>{line.unit}</td></tr>)}</tbody></table></div><p className={styles.notes}>{work.notes || "无备注"}</p>{work.cancelReason && <p className={styles.notice}>取消原因：{work.cancelReason}</p>}
    {work.sourceWorkOrder && <InfoBox>复制来源：<button type="button" className={styles.link} disabled={detailLoading} onClick={() => void openVersion("order", work.sourceWorkOrder!.id, work.sourceWorkOrder!.revision)}>{work.sourceWorkOrder.workOrderNumber} / r{work.sourceWorkOrder.revision}</button></InfoBox>}<ProductionHistory key={`work-${work.id}`} entries={work.history} busy={detailLoading} onOpen={revision => void openVersion("order", work.id, revision)} /><section className={styles.history}><h3>实际领料、完工与退料单据</h3>{work.issue ? <div className={styles.historyCard}><h4>原料出库 {inventoryDocument(work.issue)}<small>{work.issue.businessDate} · {work.issue.createdBy}</small></h4><div className="data-table-wrap"><table className={`data-table ${styles.lineTable}`}><thead><tr><th>原料</th><th>批次</th><th>领用数量</th><th>实际单位成本</th><th>材料成本</th></tr></thead><tbody>{work.issue.lines.map(line => { const material = work.lines?.find(item => item.id === line.workOrderLineId); return <tr key={line.workOrderLineId}><td>{material?.productCode} · {material?.productName}</td><td>{line.batchNumber || "无批次"}</td><td>{line.quantity} {material?.unit}</td><td>{productionMoney(line.unitCost)}</td><td>{productionMoney(line.materialCost)}</td></tr>; })}</tbody></table></div></div> : <p className={styles.caption}>尚无领料出库单，库存未扣减。</p>}
    {work.completion ? <div className={styles.historyCard}><h4>成品入库 {inventoryDocument(work.completion)}<small>{work.completion.businessDate} · {work.completion.createdBy}</small></h4><Summary entries={[["入库数量", `${work.completion.quantity} ${work.unit}`], ["成品批次", work.completion.batchNumber || "无批次"], ["单位材料成本", productionMoney(work.completion.unitCost)], ["成品入库成本", productionMoney(work.completion.capitalizedCost)]]} /></div> : <p className={styles.caption}>尚无完工入库单，成品库存未增加。</p>}<MaterialReturnRecord work={work} onInventory={onOpenInventoryDocument ? id => { notifyWorkspaceNavigation(); setDialog(null); onOpenInventoryDocument(id); } : undefined} /></section><div className={styles.footer}><button type="button" className="secondary-btn" onClick={() => setDialog(null)}>关闭</button></div></Modal>}

    {(dialog?.kind === "bomHistory" || dialog?.kind === "orderHistory") && <Modal key={`${dialog.kind}-${dialog.kind === "bomHistory" ? dialog.bom.id : dialog.work.id}-${dialog.kind === "bomHistory" ? dialog.bom.revision : dialog.work.revision}`} title={`只读历史 · ${dialog.kind === "bomHistory" ? `${dialog.bom.productName} BOM v${dialog.bom.version}` : dialog.work.workOrderNumber}`} onClose={() => setDialog(null)}><ErrorBox error={error} /><SnapshotView snapshot={dialog.kind === "bomHistory" ? dialog.bom : dialog.work} entry={dialog.entry} onCurrent={() => void (dialog.kind === "bomHistory" ? openBom(dialog.bom.id) : openOrder(dialog.work.id))} onSource={(kind, id, revision) => void openVersion(kind, id, revision)} onInventory={onOpenInventoryDocument ? id => { notifyWorkspaceNavigation(); setDialog(null); onOpenInventoryDocument(id); } : undefined} /><div className={styles.footer}><button type="button" className="secondary-btn" data-dialog-dismiss onClick={() => setDialog(null)}>关闭历史</button></div></Modal>}
  </div>;
}
export default function ProductionPage(props: Props) { const scope = JSON.stringify([props.companyId, [...props.permissions].sort()]); return <ProductionWorkspace key={scope} {...props} />; }
