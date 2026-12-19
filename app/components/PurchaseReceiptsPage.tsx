"use client";

import { AlertCircle, ChevronLeft, ChevronRight, Info, PackageCheck, RefreshCw, Search, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { isStrictCalendarDate } from "../../lib/business-date";
import { productionMoney } from "../../lib/production-ui";
import type { PurchaseReceiptRow, PurchaseReceiptLine, PurchaseReceiptsListing, PurchaseReceiptDetailResponse, PurchaseReceiptsOptionsResponse, PurchaseReceiptReturnsResponse, PurchaseReceiptBillsResponse, PurchaseReceiptReturn, PurchaseReceiptBill, PurchaseReceiptReturnState } from "../../lib/purchase-receipts-types";
import { BusinessValues } from "./BusinessFields";
import ConfigurableDataTable, { type TableColumn } from "./ConfigurableDataTable";
import GuardedModalLayer from "./GuardedModalLayer";
import PurchaseReceiptOutputActions from "./PurchaseReceiptOutputActions";
import { notifyWorkspaceNavigation } from "./ModalLayer";
import styles from "./PurchaseReceiptsPage.module.css";

type Navigate = (id: number) => boolean | void;
export type PurchaseReceiptsPageProps = {
  companyId: number; permissions: readonly string[]; targetId?: number | null; targetRequestKey?: number | string;
  onOpenPurchaseOrder?: Navigate; onOpenPurchasing?: () => boolean | void; onOpenInventoryDocument?: Navigate; onOpenReturn?: Navigate; onOpenSettlementBill?: Navigate;
};
type Filters = { q: string; dateFrom: string; dateTo: string; supplierId: string; warehouseId: string; returnState: "" | PurchaseReceiptReturnState };
const EMPTY_FILTERS: Filters = { q: "", dateFrom: "", dateTo: "", supplierId: "", warehouseId: "", returnState: "" };
const RETURN_LABELS = { none: "未退货", partial: "部分退货", full: "全部退货" };
const BILL_LABELS = { open: "待付", partial: "部分付款", settled: "已结清", refund_due: "待退款", cancelled: "已取消" };
const ORDER_LABELS: Record<string, string> = { draft: "草稿", approved: "已审核", partial_received: "部分收货", received: "已收齐", cancelled: "已取消", closed: "剩余采购已结束" };
type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const integer = (value: unknown, minimum = 1): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
const decimal = (value: unknown): value is string => typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value);
const amounts = (value: Json) => ["amountExcludingTax", "taxAmount", "amountIncludingTax"].every(key => decimal(value[key]));
const reference = (value: unknown) => object(value) && integer(value.id) && typeof value.code === "string" && typeof value.name === "string" && typeof value.status === "string";
const validRow = (value: unknown) => object(value) && integer(value.id) && typeof value.businessDate === "string" && typeof value.createdAt === "string" && typeof value.createdBy === "string" && typeof value.notes === "string" && integer(value.lineCount, 0) && Object.hasOwn(RETURN_LABELS, String(value.returnState)) && amounts(value) && reference(value.supplier) && reference(value.warehouse) && object(value.purchaseOrder) && integer(value.purchaseOrder.id) && typeof value.purchaseOrder.number === "string" && typeof value.purchaseOrder.currentStatus === "string" && object(value.inventoryDocument) && integer(value.inventoryDocument.id) && typeof value.inventoryDocument.number === "string" && typeof value.inventoryDocument.status === "string";
const pageShape = (value: Json) => integer(value.total, 0) && integer(value.page) && integer(value.pageSize) && (value.pageSize as number) <= 100;
const optionsShape = (value: Json) => object(value.options) && Array.isArray(value.options.suppliers) && value.options.suppliers.every(reference) && Array.isArray(value.options.warehouses) && value.options.warehouses.every(reference) && object(value.optionTotals) && integer(value.optionTotals.suppliers, 0) && integer(value.optionTotals.warehouses, 0);
const capabilities = (value: Json) => object(value.capabilities) && typeof value.capabilities.canReadFinancial === "boolean";
const uniqueIds = (rows: readonly { id: number }[]) => new Set(rows.map(row => row.id)).size === rows.length;
function checkedListing(value: unknown): PurchaseReceiptsListing {
  if (!object(value) || !pageShape(value) || !Array.isArray(value.receipts) || !value.receipts.every(validRow) || !optionsShape(value) || !capabilities(value) || !object(value.summary) || !amounts(value.summary) || !integer(value.summary.receiptCount, 0)) throw new Error("收货列表响应不完整，请重试；未显示旧查询结果");
  if (value.receipts.length > (value.pageSize as number) || !uniqueIds(value.receipts)) throw new Error("收货列表范围不完整，请重试");
  return value as PurchaseReceiptsListing;
}
function checkedOptions(value: unknown): PurchaseReceiptsOptionsResponse {
  if (!object(value) || !optionsShape(value) || !capabilities(value)) throw new Error("供应商或仓库选项读取失败，请重试");
  return value as PurchaseReceiptsOptionsResponse;
}
function checkedDetail(value: unknown): PurchaseReceiptDetailResponse {
  if (!object(value) || !validRow(value.receipt) || !capabilities(value)) throw new Error("收货详情响应不完整，请重试");
  const receipt = value.receipt as Json;
  if (!Array.isArray(receipt.lines) || receipt.lines.length > 100 || !integer(receipt.returnCount, 0) || !receipt.lines.every(line => object(line) && ["id", "receiptLineId", "lineNumber", "purchaseOrderLineId", "purchaseOrderLineNumber", "inventoryDocumentLineId", "productId"].every(key => integer(line[key])) && ["productCode", "productName", "unit", "batchNumber"].every(key => typeof line[key] === "string") && ["quantity", "returnedQuantity", "returnableQuantity", "netReceivedQuantity", "unitPrice", "taxRate"].every(key => decimal(line[key])) && amounts(line))) throw new Error("收货原始明细响应不完整，请重试");
  if ((value.capabilities as Json).canReadFinancial && !integer(receipt.billCount, 0)) throw new Error("收货账款关联响应不完整，请重试");
  if (receipt.lines.length !== receipt.lineCount || !uniqueIds(receipt.lines)) throw new Error("收货原始明细不完整或重复，请重试");
  return value as PurchaseReceiptDetailResponse;
}
function checkedRelated(value: unknown): PurchaseReceiptReturnsResponse | PurchaseReceiptBillsResponse {
  if (!object(value) || !integer(value.receiptId) || !pageShape(value)) throw new Error("关联单据响应不完整，请重试");
  if (value.section === "returns" && Array.isArray(value.returns) && value.returns.length <= (value.pageSize as number) && uniqueIds(value.returns) && value.returns.every(row => object(row) && integer(row.id) && integer(row.inventoryDocumentId) && ["number", "businessDate", "reason", "createdBy"].every(key => typeof row[key] === "string") && amounts(row))) return value as PurchaseReceiptReturnsResponse;
  if (value.section === "bills" && Array.isArray(value.bills) && value.bills.length <= (value.pageSize as number) && uniqueIds(value.bills) && value.bills.every(row => object(row) && integer(row.id) && integer(row.sourceId) && row.sourceType === "purchase_receipt" && row.direction === "payable" && typeof row.billNumber === "string" && typeof row.businessDate === "string" && (row.dueDate === null || typeof row.dueDate === "string") && Object.hasOwn(BILL_LABELS, String(row.status)) && ["amount", "creditAmount", "netAmount", "paidAmount", "remainingAmount", "refundDueAmount"].every(key => decimal(row[key])))) return value as PurchaseReceiptBillsResponse;
  throw new Error("关联单据响应不完整，请重试");
}
function query(companyId: number, values: Record<string, string | number>) {
  const params = new URLSearchParams({ companyId: String(companyId) });
  Object.entries(values).forEach(([key, value]) => { if (value !== "") params.set(key, String(value)); });
  return `/api/purchasing/receipts?${params}`;
}
/** Exact URL + reload identity prevents old/ABA requests from repopulating a new view. */
function useReceiptRead<T>(url: string | null, check: (value: unknown) => T, reload = 0) {
  const key = `${url ?? ""}:${reload}`;
  const [state, setState] = useState<{ key: string; data: T | null; error: string }>({ key: "", data: null, error: "" });
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(url, { credentials: "same-origin", cache: "no-store", signal: controller.signal });
        let value: unknown;
        try { value = await response.json(); } catch { throw new Error("服务器返回了无法读取的结果，请重试"); }
        if (!response.ok) throw new Error(object(value) && typeof value.error === "string" ? value.error : `读取失败（${response.status}）`);
        const params = new URLSearchParams(url.split("?")[1]);
        if (!object(value) || value.companyId !== Number(params.get("companyId"))) throw new Error("返回的公司信息不一致，已停止显示");
        const data = check(value);
        if (params.has("page") && (value.page !== Number(params.get("page")) || value.pageSize !== Number(params.get("pageSize")))) throw new Error("返回的页码信息不一致，请重试");
        const id = params.get("id"), section = params.get("section");
        if (id && (section ? value.receiptId !== Number(id) || value.section !== section : !object(value.receipt) || value.receipt.id !== Number(id))) throw new Error("返回的收货单信息不一致，已停止显示");
        if (section === "bills" && (value.bills as PurchaseReceiptBill[]).some(bill => bill.sourceId !== Number(id))) throw new Error("应付账单来源与当前收货单不一致，已停止显示");
        if (!controller.signal.aborted) setState({ key, data, error: "" });
      } catch (error) { if (!controller.signal.aborted) setState({ key, data: null, error: error instanceof Error ? error.message : "收货资料读取失败" }); }
    })();
    return () => controller.abort();
  }, [url, check, key]);
  return { data: url && state.key === key ? state.data : null, error: url && state.key === key ? state.error : "", loading: !!url && state.key !== key };
}
function ErrorBox({ error }: { error: string }) { return error ? <p className={styles.error} role="alert"><AlertCircle size={16} /><span>{error}</span></p> : null; }
function time(value: string) { const date = new Date(value); return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(date) : value; }
function ReturnState({ value }: { value: PurchaseReceiptRow["returnState"] }) { return <span className={styles.status} data-state={value}>{RETURN_LABELS[value]}</span>; }
function Pager({ label, total, page, pageSize, ready, onPage, onPageSize }: { label: string; total: number | null; page: number; pageSize: number; ready: boolean; onPage: (page: number) => void; onPageSize: (size: number) => void }) {
  const [jump, setJump] = useState(String(page)), [error, setError] = useState("");
  const last = Math.max(1, Math.ceil((total ?? 0) / pageSize));
  useEffect(() => { let live = true; queueMicrotask(() => { if (live) { setJump(String(page)); setError(""); if (ready && page > last) onPage(last); } }); return () => { live = false; }; }, [page, last, ready, onPage]);
  function go() { const n = Number(jump); if (!/^\d+$/.test(jump) || !Number.isSafeInteger(n) || n < 1 || n > last) { setError(`请输入 1 到 ${last} 之间的页码`); return; } setError(""); onPage(n); }
  return <><div className={styles.pager} aria-label={`${label}分页`}><span>{total === null ? "尚未加载" : `共 ${total} 条`}</span><select aria-label={`${label}每页条数`} value={pageSize} onChange={e => onPageSize(Number(e.target.value))}>{[20, 50, 100].map(n => <option key={n} value={n}>{n} 条/页</option>)}</select><button type="button" className="icon-only" aria-label={`${label}上一页`} disabled={!ready || page <= 1} onClick={() => onPage(page - 1)}><ChevronLeft size={15} /></button><span>{total === null ? "— / —" : `${page} / ${last}`}</span><button type="button" className="icon-only" aria-label={`${label}下一页`} disabled={!ready || page >= last} onClick={() => onPage(page + 1)}><ChevronRight size={15} /></button><label>前往<input aria-label={`${label}跳转页码`} inputMode="numeric" value={jump} onChange={e => setJump(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && ready) { e.preventDefault(); go(); } }} />页</label><button type="button" className="secondary-btn" disabled={!ready} onClick={go}>跳转</button></div><ErrorBox error={error} /></>;
}

type LinkKind = "purchase" | "inventory" | "return" | "bill";
function RelatedReceipts({ companyId, receiptId, section, permissions, links, onNavigate }: { companyId: number; receiptId: number; section: "returns" | "bills"; permissions: readonly string[]; links: { inventory: boolean; return: boolean; bill: boolean }; onNavigate: (kind: LinkKind, id: number) => void }) {
  const [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [reload, setReload] = useState(0);
  const allowed = section !== "bills" || permissions.includes("finance.read");
  const { data, error, loading } = useReceiptRead(allowed ? query(companyId, { id: receiptId, section, page, pageSize }) : null, checkedRelated, reload);
  const live = useRef(false), current = useRef(data);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { current.current = data; }, [data]);
  const title = section === "returns" ? "关联采购退货" : "关联应付账单";
  function jump(kind: LinkKind, id: number) {
    const result = current.current; if (!live.current || !result) return;
    const valid = result.section === "returns" ? result.returns.some(row => kind === "return" ? row.id === id : kind === "inventory" && row.inventoryDocumentId === id) : kind === "bill" && result.bills.some(row => row.id === id);
    if (valid) onNavigate(kind, id);
  }
  const returns: TableColumn<PurchaseReceiptReturn>[] = [
    { key: "number", label: "退货单号", defaultWidth: 200, requiredVisible: true, render: row => permissions.includes("inventory.read") && links.return ? <button type="button" className={styles.link} data-dialog-navigation onClick={() => jump("return", row.id)}>{row.number}</button> : row.number },
    { key: "date", label: "退货日期", defaultWidth: 120, render: row => row.businessDate },
    { key: "amount", label: "本次退货含税金额", defaultWidth: 170, render: row => productionMoney(row.amountIncludingTax) },
    { key: "reason", label: "退货原因", defaultWidth: 240, render: row => row.reason },
    { key: "actor", label: "操作人", defaultWidth: 140, render: row => row.createdBy },
    { key: "inventory", label: "库存来源", defaultWidth: 140, requiredVisible: true, allowFreeze: false, render: row => permissions.includes("inventory.read") && links.inventory ? <button type="button" className={styles.link} data-dialog-navigation onClick={() => jump("inventory", row.inventoryDocumentId)}>退货库存单 #{row.inventoryDocumentId}</button> : permissions.includes("inventory.read") ? `库存单 #${row.inventoryDocumentId}` : "无库存读取权限" },
  ];
  const bills: TableColumn<PurchaseReceiptBill>[] = [
    { key: "number", label: "应付账单号", defaultWidth: 200, requiredVisible: true, render: row => links.bill ? <button type="button" className={styles.link} data-dialog-navigation onClick={() => jump("bill", row.id)}>{row.billNumber}</button> : row.billNumber },
    { key: "date", label: "业务日期 / 到期日", defaultWidth: 170, render: row => <>{row.businessDate}<small className={styles.subtext}>{row.dueDate || "未设到期日"}</small></> },
    { key: "amount", label: "原账单金额", defaultWidth: 155, render: row => productionMoney(row.amount) },
    { key: "credit", label: "退货抵减", defaultWidth: 150, render: row => productionMoney(row.creditAmount) },
    { key: "net", label: "应付净额", defaultWidth: 155, render: row => productionMoney(row.netAmount) },
    { key: "paid", label: "已付净额", defaultWidth: 155, render: row => productionMoney(row.paidAmount) },
    { key: "remaining", label: "待付金额", defaultWidth: 155, render: row => productionMoney(row.remainingAmount) },
    { key: "refund", label: "待退回金额", defaultWidth: 155, render: row => productionMoney(row.refundDueAmount) },
    { key: "status", label: "当前账款状态", defaultWidth: 140, render: row => BILL_LABELS[row.status] },
  ];
  if (!allowed) return null;
  return <section className={styles.section} aria-label={title}><h3>{title}</h3><p className={styles.muted}>{section === "bills" ? "显示当前真实账款，不等于原收货金额。收货入库不会自动确认应付。" : "显示此笔收货的全部已登记退货；原收货记录保持不变。"}</p><ErrorBox error={error} />{error && <button type="button" className="secondary-btn" onClick={() => setReload(v => v + 1)}>重试{title}</button>}{section === "returns" ? <ConfigurableDataTable tableId="purchase-receipts.returns" tableLabel={title} rows={data?.section === "returns" ? data.returns : []} rowKey="id" columns={returns} loading={loading} empty={error ? "读取未成功" : "此笔收货尚无退货记录"} /> : <ConfigurableDataTable tableId="purchase-receipts.bills" tableLabel={title} rows={data?.section === "bills" ? data.bills : []} rowKey="id" columns={bills} loading={loading} empty={error ? "读取未成功" : "尚未确认应付；请在应收应付与收付款中确认真实账单"} />}<Pager label={title} total={data?.total ?? null} page={page} pageSize={pageSize} ready={!!data && !loading} onPage={setPage} onPageSize={n => { setPageSize(n); setPage(1); }} /></section>;
}

function ReceiptDetail({ companyId, receiptId, permissions, onClose, ...callbacks }: Omit<PurchaseReceiptsPageProps, "targetId" | "targetRequestKey"> & { receiptId: number; onClose: () => void }) {
  const [reload, setReload] = useState(0), [linePage, setLinePage] = useState(1), [lineSize, setLineSize] = useState(20);
  const { data, error, loading } = useReceiptRead(query(companyId, { id: receiptId }), checkedDetail, reload);
  const live = useRef(false), latest = useRef({ data, permissions, callbacks });
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { latest.current = { data, permissions, callbacks }; }, [data, permissions, callbacks]);
  function navigate(kind: LinkKind, id: number) {
    const current = latest.current, receipt = current.data?.receipt;
    if (!live.current || !receipt || !integer(id)) return;
    if ((kind === "inventory" || kind === "return") && !current.permissions.includes("inventory.read") || kind === "bill" && (!current.permissions.includes("finance.read") || !current.data?.capabilities.canReadFinancial)) return;
    if (kind === "purchase" && id !== receipt.purchaseOrder.id) return;
    const callback = kind === "purchase" ? current.callbacks.onOpenPurchaseOrder : kind === "inventory" ? current.callbacks.onOpenInventoryDocument : kind === "return" ? current.callbacks.onOpenReturn : current.callbacks.onOpenSettlementBill;
    if (!callback || callback(id) === false) return;
    notifyWorkspaceNavigation(); onClose();
  }
  const receipt = data?.receipt;
  const lines: TableColumn<PurchaseReceiptLine>[] = [
    { key: "line", label: "行号 / 原订货行", defaultWidth: 120, render: row => `${row.lineNumber} / ${row.purchaseOrderLineNumber}` },
    { key: "product", label: "原商品编码 / 名称", defaultWidth: 240, requiredVisible: true, render: row => <>{row.productCode}<small className={styles.subtext}>{row.productName}</small></> },
    { key: "unit", label: "单位", defaultWidth: 85, render: row => row.unit },
    { key: "batch", label: "收货批次", defaultWidth: 170, render: row => row.batchNumber || "无批次" },
    { key: "quantity", label: "原收货数量", defaultWidth: 160, render: row => row.quantity },
    { key: "returned", label: "累计退货数量", defaultWidth: 160, render: row => row.returnedQuantity },
    { key: "returnable", label: "仍可退数量", defaultWidth: 160, render: row => row.returnableQuantity },
    { key: "netQuantity", label: "收货减退货数量", defaultWidth: 170, render: row => row.netReceivedQuantity },
    { key: "price", label: "原未税单价", defaultWidth: 170, render: row => productionMoney(row.unitPrice) },
    { key: "rate", label: "原税率（小数）", defaultWidth: 145, render: row => row.taxRate },
    { key: "net", label: "原未税金额", defaultWidth: 170, render: row => productionMoney(row.amountExcludingTax) },
    { key: "tax", label: "原税额", defaultWidth: 150, render: row => productionMoney(row.taxAmount) },
    { key: "gross", label: "原含税金额", defaultWidth: 170, render: row => productionMoney(row.amountIncludingTax) },
    { key: "sourceIds", label: "收货行 / 库存行 ID", defaultWidth: 190, defaultHidden: true, render: row => `${row.receiptLineId} / ${row.inventoryDocumentLineId}` },
  ];
  function action(label: string, enabled: boolean, callback: Navigate | undefined, kind: LinkKind, id: number): ReactNode { return enabled && callback ? <button className="secondary-btn" type="button" data-dialog-navigation onClick={() => navigate(kind, id)}>{label}</button> : null; }
  return <GuardedModalLayer className={`modal-layer ${styles.layer}`} onClose={onClose}><button type="button" className="modal-backdrop" data-dialog-dismiss aria-label="关闭采购收货详情" onClick={onClose} /><section className={`modal-card ${styles.modal}`} role="dialog" aria-modal="true" aria-label="采购收货详情"><header className={styles.modalHeader}><div><h2>{receipt?.inventoryDocument.number || "采购收货详情"}</h2><p>已过账收货 · 原单保留，退货另记</p></div><button type="button" className="icon-only" data-dialog-dismiss aria-label="关闭采购收货详情" onClick={onClose}><X size={18} /></button></header><div className={styles.modalBody}><ErrorBox error={error} />{loading && <p className={styles.empty} role="status">正在读取收货详情…</p>}{error && <button type="button" className="secondary-btn" onClick={() => setReload(v => v + 1)}>重试收货详情</button>}{receipt && <><BusinessValues companyId={companyId} entityType="purchase_receipt" recordId={receiptId} /><dl className={styles.details}>{[["收货日期", receipt.businessDate], ["供应商（当前档案）", `${receipt.supplier.code} · ${receipt.supplier.name}${receipt.supplier.status === "active" ? "" : "（已停用）"}`], ["仓库（当前档案）", `${receipt.warehouse.code} · ${receipt.warehouse.name}${receipt.warehouse.status === "active" ? "" : "（已停用）"}`], ["原采购单 / 当前状态", `${receipt.purchaseOrder.number} · ${ORDER_LABELS[receipt.purchaseOrder.currentStatus] || receipt.purchaseOrder.currentStatus}`], ["登记人（当前资料） / 记录时间", `${receipt.createdBy} · ${time(receipt.createdAt)}`], ["原商品明细行数", String(receipt.lineCount)], ["原未税金额", productionMoney(receipt.amountExcludingTax)], ["原税额", productionMoney(receipt.taxAmount)], ["原含税金额", productionMoney(receipt.amountIncludingTax)]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl><div className={styles.actions}><ReturnState value={receipt.returnState} />{action("打开原采购订单", true, callbacks.onOpenPurchaseOrder, "purchase", receipt.purchaseOrder.id)}{action("打开原入库单", permissions.includes("inventory.read"), callbacks.onOpenInventoryDocument, "inventory", receipt.inventoryDocument.id)}{permissions.includes("inventory.write") && ["approved", "partial_received"].includes(receipt.purchaseOrder.currentStatus) && callbacks.onOpenPurchaseOrder && <button type="button" className="secondary-btn" data-dialog-navigation onClick={() => navigate("purchase", receipt.purchaseOrder.id)}>到原采购单登记收货</button>}<button type="button" className="secondary-btn" onClick={() => setReload(v => v + 1)}><RefreshCw size={15} />刷新收货详情</button></div><PurchaseReceiptOutputActions companyId={companyId} receiptId={receipt.id} canExport={permissions.includes("suppliers.read") && permissions.includes("inventory.read") && permissions.includes("reports.export")} disabled={loading || !data} /><p className={styles.muted}>备注：{receipt.notes || "未填写"}</p><p className={styles.notice}><Info size={16} />原金额直接取已过账收货明细，不按当前商品价格重算。收货减退货数量不代表仓库当前库存；本页不包含质检、验收或上架流程。</p><section className={styles.section} aria-label="收货原始明细"><h3>收货原始明细</h3><ConfigurableDataTable tableId="purchase-receipts.lines" tableLabel="收货原始明细" columns={lines} rows={receipt.lines.slice((linePage - 1) * lineSize, linePage * lineSize)} rowKey="id" empty="此收货单没有原始明细，请核对数据" /><Pager label="收货原始明细" total={receipt.lines.length} page={linePage} pageSize={lineSize} ready onPage={setLinePage} onPageSize={n => { setLineSize(n); setLinePage(1); }} /></section><RelatedReceipts key={`returns:${receipt.id}:${reload}`} companyId={companyId} receiptId={receipt.id} section="returns" permissions={permissions} links={{ return: !!callbacks.onOpenReturn, inventory: !!callbacks.onOpenInventoryDocument, bill: !!callbacks.onOpenSettlementBill }} onNavigate={navigate} />{permissions.includes("finance.read") && data.capabilities.canReadFinancial && <RelatedReceipts key={`bills:${receipt.id}:${reload}`} companyId={companyId} receiptId={receipt.id} section="bills" permissions={permissions} links={{ return: !!callbacks.onOpenReturn, inventory: !!callbacks.onOpenInventoryDocument, bill: !!callbacks.onOpenSettlementBill }} onNavigate={navigate} />}</>}</div><footer className={styles.modalFooter}><button className="secondary-btn" type="button" data-dialog-dismiss onClick={onClose}>关闭</button></footer></section></GuardedModalLayer>;
}

function Workspace(props: PurchaseReceiptsPageProps) {
  const { companyId, permissions, targetId, targetRequestKey } = props, canRead = permissions.includes("suppliers.read") && permissions.includes("inventory.read");
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS), [applied, setApplied] = useState<Filters>(EMPTY_FILTERS), [filterError, setFilterError] = useState("");
  const [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [reload, setReload] = useState(0), [selected, setSelected] = useState<number | null>(null);
  const [supplierQuery, setSupplierQuery] = useState(""), [warehouseQuery, setWarehouseQuery] = useState(""), [optionsReload, setOptionsReload] = useState(0);
  const { data, error, loading } = useReceiptRead(canRead ? query(companyId, { ...applied, page, pageSize }) : null, checkedListing, reload);
  const choices = useReceiptRead(canRead && (supplierQuery || warehouseQuery) ? query(companyId, { optionsOnly: 1, supplierQuery, warehouseQuery, supplierId: filters.supplierId, warehouseId: filters.warehouseId }) : null, checkedOptions, optionsReload);
  const options = supplierQuery || warehouseQuery ? choices.data : data, live = useRef(false), current = useRef(data);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { current.current = data; }, [data]);
  useEffect(() => { if (!canRead || !integer(targetId)) return; let active = true; queueMicrotask(() => { if (active) setSelected(targetId); }); return () => { active = false; }; }, [canRead, targetId, targetRequestKey]);
  function open(row: PurchaseReceiptRow) { if (live.current && current.current?.receipts.some(r => r.id === row.id)) setSelected(row.id); }
  function change(key: keyof Filters, value: string) { setFilters(previous => ({ ...previous, [key]: value })); }
  function apply(event: FormEvent) { event.preventDefault(); if ((filters.dateFrom && !isStrictCalendarDate(filters.dateFrom)) || (filters.dateTo && !isStrictCalendarDate(filters.dateTo))) { setFilterError("请选择有效收货日期"); return; } if (filters.dateFrom && filters.dateTo && filters.dateFrom > filters.dateTo) { setFilterError("收货开始日期不能晚于结束日期"); return; } setFilterError(""); setApplied({ ...filters, q: filters.q.trim() }); setPage(1); setReload(v => v + 1); }
  const columns: TableColumn<PurchaseReceiptRow>[] = [
    { key: "number", label: "收货入库单号", defaultWidth: 200, requiredVisible: true, render: row => <button type="button" className={styles.link} onClick={() => open(row)}>{row.inventoryDocument.number}</button> },
    { key: "date", label: "收货日期", defaultWidth: 120, render: row => row.businessDate },
    { key: "purchase", label: "来源采购单", defaultWidth: 200, render: row => row.purchaseOrder.number },
    { key: "supplier", label: "供应商（当前档案）", defaultWidth: 230, render: row => <>{row.supplier.name}<small className={styles.subtext}>{row.supplier.code}{row.supplier.status === "active" ? "" : " · 已停用"}</small></> },
    { key: "warehouse", label: "仓库（当前档案）", defaultWidth: 180, render: row => <>{row.warehouse.name}<small className={styles.subtext}>{row.warehouse.status === "active" ? "" : "已停用"}</small></> },
    { key: "count", label: "明细行数", defaultWidth: 100, render: row => row.lineCount },
    { key: "net", label: "原未税金额", defaultWidth: 165, render: row => productionMoney(row.amountExcludingTax) },
    { key: "tax", label: "原税额", defaultWidth: 145, render: row => productionMoney(row.taxAmount) },
    { key: "amount", label: "原含税金额", defaultWidth: 170, render: row => productionMoney(row.amountIncludingTax) },
    { key: "returnState", label: "当前退货情况", defaultWidth: 130, render: row => <ReturnState value={row.returnState} /> },
    { key: "actor", label: "登记人 / 时间", defaultWidth: 185, render: row => <>{row.createdBy}<small className={styles.subtext}>{time(row.createdAt)}</small></> },
    { key: "actions", label: "操作", defaultWidth: 100, requiredVisible: true, allowFreeze: false, render: row => <button type="button" className={styles.link} onClick={() => open(row)}>查看详情</button> },
  ];
  if (!canRead) return <ErrorBox error="当前账号没有查看采购收货的权限" />;
  return <section className={styles.page}><header className={styles.heading}><div><h2><PackageCheck size={21} />采购收货</h2><p>已过账收货记录 · 按收货日期查询；新增收货请到来源采购单登记。</p></div><div className={styles.actions}>{permissions.includes("inventory.write") && props.onOpenPurchasing && <button className="secondary-btn" type="button" onClick={() => { if (live.current && props.onOpenPurchasing?.() !== false) notifyWorkspaceNavigation(); }}>到采购订单登记收货</button>}<button className="secondary-btn" type="button" onClick={() => setReload(v => v + 1)}><RefreshCw size={16} />刷新</button></div></header><PurchaseReceiptOutputActions companyId={companyId} filters={applied} canExport={canRead && permissions.includes("reports.export")} disabled={loading || !data} /><ErrorBox error={filterError || error} /><div className={styles.summary}>{[["符合筛选的收货单", data ? String(data.summary.receiptCount) : "—"], ["原未税金额合计", data ? productionMoney(data.summary.amountExcludingTax) : "—"], ["原税额合计", data ? productionMoney(data.summary.taxAmount) : "—"], ["原含税金额合计", data ? productionMoney(data.summary.amountIncludingTax) : "—"]].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div><article className="panel"><form className={styles.toolbar} data-workspace-filter onSubmit={apply}><label className={styles.search}>关键词<input type="search" aria-label="收货关键词" placeholder="收货单 / 原采购单 / 商品" maxLength={120} value={filters.q} onChange={e => change("q", e.target.value)} /></label><label>收货开始日期<input type="date" aria-label="收货开始日期" value={filters.dateFrom} onChange={e => change("dateFrom", e.target.value)} /></label><label>收货结束日期<input type="date" aria-label="收货结束日期" value={filters.dateTo} onChange={e => change("dateTo", e.target.value)} /></label><label className={styles.choice}>供应商<input type="search" aria-label="查找供应商选项" placeholder="输入编码或名称查找" maxLength={120} value={supplierQuery} onChange={e => setSupplierQuery(e.target.value)} /><select aria-label="收货供应商" value={filters.supplierId} onChange={e => change("supplierId", e.target.value)}><option value="">全部供应商</option>{filters.supplierId && !options?.options.suppliers.some(item => String(item.id) === filters.supplierId) && <option value={filters.supplierId}>已选供应商 #{filters.supplierId}（可查找名称）</option>}{options?.options.suppliers.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}{item.status === "active" ? "" : "（已停用）"}</option>)}</select></label><label className={styles.choice}>仓库<input type="search" aria-label="查找仓库选项" placeholder="输入编码或名称查找" maxLength={120} value={warehouseQuery} onChange={e => setWarehouseQuery(e.target.value)} /><select aria-label="收货仓库" value={filters.warehouseId} onChange={e => change("warehouseId", e.target.value)}><option value="">全部仓库</option>{filters.warehouseId && !options?.options.warehouses.some(item => String(item.id) === filters.warehouseId) && <option value={filters.warehouseId}>已选仓库 #{filters.warehouseId}（可查找名称）</option>}{options?.options.warehouses.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}{item.status === "active" ? "" : "（已停用）"}</option>)}</select></label><label>退货情况<select aria-label="收货退货情况" value={filters.returnState} onChange={e => change("returnState", e.target.value)}><option value="">全部</option>{Object.entries(RETURN_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label><button className="primary-btn" type="submit"><Search size={15} />查询</button><button className="secondary-btn" type="button" onClick={() => { setFilters(EMPTY_FILTERS); setApplied(EMPTY_FILTERS); setSupplierQuery(""); setWarehouseQuery(""); setFilterError(""); setPage(1); setReload(v => v + 1); }}>重置</button>{choices.loading && <small role="status">正在查找选项…</small>}{options && (options.optionTotals.suppliers > options.options.suppliers.length || options.optionTotals.warehouses > options.options.warehouses.length) && <small>候选项仅显示前 100 项，可输入编码或名称继续查找。</small>}</form><ErrorBox error={choices.error} />{choices.error && <button type="button" className="secondary-btn" onClick={() => setOptionsReload(v => v + 1)}>重试供应商和仓库选项</button>}<ConfigurableDataTable tableId="purchase-receipts.list" customEntityType="purchase_receipt" tableLabel="采购收货" rows={data?.receipts ?? []} rowKey="id" columns={columns} loading={loading} empty={error ? "查询失败，请重试" : "没有符合条件的收货记录"} /><Pager label="采购收货" total={data?.total ?? null} page={page} pageSize={pageSize} ready={!!data && !loading} onPage={setPage} onPageSize={n => { setPageSize(n); setPage(1); }} /></article>{selected !== null && <ReceiptDetail key={`${selected}:${targetRequestKey ?? ""}`} {...props} receiptId={selected} onClose={() => setSelected(null)} />}</section>;
}

export default function PurchaseReceiptsPage(props: PurchaseReceiptsPageProps) {
  return <Workspace {...props} key={`${props.companyId}:${[...props.permissions].sort().join(",")}`} />;
}
