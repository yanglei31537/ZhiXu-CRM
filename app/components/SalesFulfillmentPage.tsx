"use client";
import { BusinessFields, BusinessValues, businessFieldPayload } from "./BusinessFields";
import { FieldSetupButton } from "./InlineFieldSettings";
import OperationsExportButton from "./OperationsExportButton";
import ConfigurableDataTable from "./ConfigurableDataTable";

import { AlertCircle, CheckCircle2, ChevronLeft, ChevronRight, Link2, RefreshCw, Search, Truck, X } from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { notifyWorkspaceNavigation } from "./ModalLayer";
import BusinessFormModal from "./BusinessFormModal";
import { notifyWorkspaceFormSaved } from "./GuardedModalLayer";
import PendingOperationRecoveryNotice from "./PendingOperationRecoveryNotice";
import { usePendingOperationRecovery } from "./usePendingOperationRecovery";
import { businessToday, isStrictCalendarDate } from "../../lib/business-date";
import styles from "./SalesFulfillmentPage.module.css";

type Props = { companyId: number; currentUserId: number; permissions: string[]; onChanged?: () => void | Promise<void>; onOpenInventoryDocument?: (id: number) => boolean | void; onOpenReservations?: (target: { orderId: number }) => boolean | void; onOpenReceivables?: (target: { orderId: number }) => boolean | void; detailTarget?: { id?: number; customerId?: number; requestKey?: string | number } };
type Warehouse = { id: number; code: string; name: string; batchManaged: boolean };
type Product = { id: number; code: string; name: string; unit: string };
type Options = { warehouses: Warehouse[]; products: Product[] };
type Stock = { warehouseId: number; warehouseName: string; productId: number; batchNumber: string; quantityOnHand: string; quantityReserved: string; availableQuantity: string; lineReservations?: Array<{ orderItemId: number; remainingQuantity: string }> };
type OrderLine = {
  id: number; productId: number | null; productCode: string; productName: string; unit: string;
  linkedProductCode: string; linkedProductName: string; linkedProductUnit: string;
  quantity: string; shippedQuantity: string; remainingQuantity: string; reservedQuantity?: string;
};
type Shipment = {
  id: number; documentNumber: string; inventoryDocumentId: number; warehouseId: number; warehouseName: string;
  businessDate: string; notes: string; createdBy: string; createdAt: string;
  lines: Array<{ orderItemId: number; productCode: string; productName: string; quantity: string; batchNumber: string }>;
};
type FulfillmentStatus = "unshipped" | "partial_shipped" | "shipped" | "historical";
type Order = {
  id: number; orderNumber: string; customerName: string; orderDate: string; status: string; revision: number; migrationMode?: string;
  quantity: string; shippedQuantity: string; remainingQuantity: string; fulfillmentStatus: FulfillmentStatus;
  unmatchedLineCount: number; itemCount: number; lines?: OrderLine[]; shipments?: Shipment[]; reservationReady?: boolean;
};
type ListPayload = { orders: Order[]; total: number; page: number; pageSize: number; options: Options };
type DetailPayload = { order: Order; options: Options; stock: Stock[]; reservationReady?: boolean };
type MutationPayload = { order: Order; replayed: boolean; shipment?: Pick<Shipment, "id" | "documentNumber" | "inventoryDocumentId" | "warehouseId" | "businessDate"> };
type Mode = "detail" | "bind" | "ship" | null;
type ShipDraft = { quantity: string; stockKey: string };
type Errors = Record<string, string>;
const EMPTY_OPTIONS: Options = { warehouses: [], products: [] };
const FULFILLMENT: Record<FulfillmentStatus, string> = { unshipped: "未发货", partial_shipped: "部分发货", shipped: "已发齐", historical: "历史归档（不重发）" };
const ORDER_STATUS: Record<string, string> = { stored: "已登记", completed: "已完成", pending_review: "待审核", exception: "异常", cancelled: "已取消" };

function scaled(value: string): bigint {
  if (value.startsWith("-")) return -scaled(value.slice(1));
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole || "0") * BigInt(1000000) + BigInt(fraction.padEnd(6, "0").slice(0, 6));
}
function decimalText(value: bigint): string {
  const whole = value / BigInt(1000000);
  const fraction = String(value % BigInt(1000000)).padStart(6, "0").replace(/0+$/, "");
  return `${whole}${fraction ? `.${fraction}` : ""}`;
}
function stockKey(row: Stock): string { return JSON.stringify([row.warehouseId, row.productId, row.batchNumber]); }
/** Only this order line owns its reserved quantity. Other rows share free stock, not reservations. */
function lineAvailability(line: OrderLine, balance: Stock) {
  const own = scaled(balance.lineReservations?.find(row => row.orderItemId === line.id)?.remainingQuantity ?? "0");
  const otherLocations = scaled(line.reservedQuantity ?? "0") - own;
  const free = scaled(balance.availableQuantity) > BigInt(0) ? scaled(balance.availableQuantity) : BigInt(0);
  const remaining = scaled(line.remainingQuantity) - (otherLocations > BigInt(0) ? otherLocations : BigInt(0));
  const stockCapacity = free + own, capacity = remaining < stockCapacity ? remaining : stockCapacity;
  return { own, otherLocations, free, capacity: capacity > BigInt(0) ? capacity : BigInt(0) };
}
function quantityError(value: string): string {
  if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(value.trim())) return "最多12位整数、6位小数";
  return scaled(value.trim()) > BigInt(0) ? "" : "出库数量必须大于0";
}
class FulfillmentRequestError extends Error { constructor(message: string, readonly status: number, readonly code: string) { super(message); } }
async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const payload = await response.json().catch(() => { if (response.ok) throw new Error("服务器响应不完整，暂时无法确认结果"); return {}; });
  if (!response.ok) throw new FulfillmentRequestError(typeof payload?.error === "string" ? payload.error : `请求失败（${response.status}），请刷新后重试`, response.status, typeof payload?.code === "string" ? payload.code : "");
  return payload as T;
}
const validId = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const validQuantity = (value: unknown) => typeof value === "string" && /^\d+(?:\.\d{1,6})?$/.test(value);
function checkedOrder(order: Order | undefined, id: number) {
  if (!order || order.id !== id || !validId(order.revision) || typeof order.orderNumber !== "string" || !order.orderNumber
    || !Object.hasOwn(FULFILLMENT, order.fulfillmentStatus) || !Object.hasOwn(ORDER_STATUS, order.status) || !validQuantity(order.quantity)
    || !Array.isArray(order.lines) || !Array.isArray(order.shipments) || order.itemCount !== order.lines.length
    || new Set(order.lines.map(line => line.id)).size !== order.lines.length
    || !order.lines.every(line => validId(line.id) && (line.productId === null || validId(line.productId)) && [line.quantity, line.shippedQuantity, line.remainingQuantity].every(validQuantity)
      && [line.unit, line.linkedProductUnit, line.productName, line.productCode, line.linkedProductName, line.linkedProductCode].every(value => typeof value === "string"))) throw new Error("销售履约详情不完整，暂时无法确认结果");
  if (order.fulfillmentStatus !== "historical" && (![order.shippedQuantity, order.remainingQuantity].every(validQuantity)
    || scaled(order.quantity) !== scaled(order.shippedQuantity) + scaled(order.remainingQuantity))) throw new Error("销售履约数量响应不一致，暂时无法确认结果");
  return order;
}
function checkedDetail(payload: DetailPayload, id: number) {
  checkedOrder(payload?.order, id);
  if (!Array.isArray(payload?.options?.warehouses) || !Array.isArray(payload.options.products) || !Array.isArray(payload.stock)) throw new Error("可用库存或商品信息不完整，请重新读取单据");
  const ready = payload.reservationReady ?? payload.order.reservationReady ?? false;
  if (typeof ready !== "boolean" || (payload.order.reservationReady !== undefined && payload.order.reservationReady !== ready)) throw new Error("库存预占状态响应不一致，请重新读取单据");
  const lines = payload.order.lines!, signedQuantity = (value: unknown) => typeof value === "string" && /^-?\d+(?:\.\d{1,6})?$/.test(value);
  if (ready && !lines.every(line => validQuantity(line.reservedQuantity) && scaled(line.reservedQuantity!) <= scaled(line.remainingQuantity))) throw new Error("订单行预占数量缺失或超过待发数量，请重新读取");
  if (new Set(payload.stock.map(stockKey)).size !== payload.stock.length) throw new Error("库存仓库批次重复，请重新读取");
  const visibleReserved = new Map<number, bigint>();
  const stock = payload.stock.map(balance => {
    if (!validId(balance.warehouseId) || !validId(balance.productId) || typeof balance.batchNumber !== "string" || !validQuantity(balance.quantityReserved)
      || !signedQuantity(balance.quantityOnHand) || !signedQuantity(balance.availableQuantity)
      || scaled(balance.quantityOnHand) - scaled(balance.quantityReserved) !== scaled(balance.availableQuantity)) throw new Error("库存数量响应不一致，请重新读取");
    if (!ready) return { ...balance, lineReservations: [] };
    if (!Array.isArray(balance.lineReservations) || new Set(balance.lineReservations.map(row => row.orderItemId)).size !== balance.lineReservations.length) throw new Error("本行仓库批次预占信息缺失或重复，请重新读取");
    let ownTotal = BigInt(0);
    for (const reservation of balance.lineReservations) {
      const line = lines.find(item => item.id === reservation.orderItemId);
      if (!line || line.productId !== balance.productId || !validQuantity(reservation.remainingQuantity)) throw new Error("库存预占与订单商品行不一致，请重新读取");
      const value = scaled(reservation.remainingQuantity);
      visibleReserved.set(line.id, (visibleReserved.get(line.id) ?? BigInt(0)) + value); ownTotal += value;
    }
    if (ownTotal > scaled(balance.quantityReserved)) throw new Error("本单预占超过仓库批次总预占，请重新读取");
    return balance;
  });
  if (ready && lines.some(line => (visibleReserved.get(line.id) ?? BigInt(0)) > scaled(line.reservedQuantity!))) throw new Error("仓库批次预占合计超过本行总预占，请重新读取");
  return { ...payload, reservationReady: ready, stock, order: { ...payload.order, reservationReady: ready, lines: lines.map(line => ({ ...line, reservedQuantity: ready ? line.reservedQuantity! : "0" })) } };
}
function checkedMutation(result: MutationPayload, payload: Record<string, unknown>) {
  if (!result || typeof result.replayed !== "boolean") throw new Error("提交回执不完整，暂时无法确认结果");
  const order = checkedOrder(result.order, Number(payload.id));
  if (order.revision !== Number(payload.revision) + 1) throw new Error("订单版本回执不一致，暂时无法确认结果");
  if (payload.action === "bind_product") {
    if (order.lines?.find(line => line.id === payload.orderItemId)?.productId !== payload.productId) throw new Error("商品关联回执不一致，暂时无法确认结果");
  } else {
    const shipment = result.shipment, lines = payload.lines as Array<{ orderItemId: number; quantity: string; batchNumber: string }>;
    const posted = shipment && order.shipments?.find(item => item.id === shipment.id);
    if (!shipment || !validId(shipment.id) || !validId(shipment.inventoryDocumentId) || !shipment.documentNumber
      || shipment.warehouseId !== payload.warehouseId || shipment.businessDate !== payload.businessDate || !posted
      || posted.inventoryDocumentId !== shipment.inventoryDocumentId || posted.documentNumber !== shipment.documentNumber
      || posted.warehouseId !== shipment.warehouseId || posted.businessDate !== shipment.businessDate
      || !Array.isArray(posted.lines) || posted.lines.length !== lines.length || new Set(posted.lines.map(line => line.orderItemId)).size !== lines.length
      || !posted.lines.every(line => { const expected = lines.find(item => item.orderItemId === line.orderItemId); return expected && validQuantity(line.quantity) && scaled(line.quantity) === scaled(expected.quantity) && line.batchNumber === expected.batchNumber; })
      || !["partial_shipped", "shipped"].includes(order.fulfillmentStatus)) throw new Error("出库回执与本次仓库、日期、批次或数量不一致，暂时无法确认结果");
  }
  return result;
}
function FieldError({ message }: { message?: string }) {
  return message ? <span className={styles.fieldError} role="alert">{message}</span> : null;
}
function Modal({ title, busy, onClose, children }: { title: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  return <BusinessFormModal title={title} busy={busy} onClose={onClose} cardClassName={styles.modal} titleClassName={styles.modalTitle}>{children}</BusinessFormModal>;
}

export function SalesFulfillmentPage(props: Props) {
  return <SalesFulfillmentWorkspace key={`${props.currentUserId}:${props.companyId}:${[...props.permissions].sort().join("|")}`} {...props} />;
}

function SalesFulfillmentWorkspace({ companyId, currentUserId, permissions, onChanged, detailTarget, onOpenInventoryDocument, onOpenReservations, onOpenReceivables }: Props) {
  const canRead = permissions.includes("orders.read") && permissions.includes("inventory.read");
  const canReadReceivables = canRead && permissions.includes("finance.read");
  const canShip = permissions.includes("orders.read") && permissions.includes("inventory.read") && permissions.includes("inventory.write") && permissions.includes("inventory.approve");
  const canBind = permissions.includes("orders.write") && permissions.includes("records.correct");
  const [data, setData] = useState<ListPayload>({ orders: [], total: 0, page: 1, pageSize: 20, options: EMPTY_OPTIONS });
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
  const [detail, setDetail] = useState<Order | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [options, setOptions] = useState<Options>(EMPTY_OPTIONS);
  const [stock, setStock] = useState<Stock[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [modalError, setModalError] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [activeRequestId, setActiveRequestId] = useState<string | undefined>();
  const busyRef = useRef(false);
  const active = useRef(true), committed = useRef(false), modeRef = useRef<Mode>(null), productSequence = useRef(0);
  const detailSequence = useRef(0);
  const modalBody = useRef<HTMLDivElement>(null);
  const requestIdentity = useRef<{ signature: string; key: string; payload: Record<string, unknown>; uncertain: boolean; form?: HTMLFormElement } | null>(null);
  const activeSubmission = useRef<{ requestId: string; controller: AbortController } | null>(null);
  const recoveryReadPending = useRef(false);
  const consumedTarget = useRef<string | null>(null);
  const [bindLine, setBindLine] = useState<OrderLine | null>(null);
  const [productQuery, setProductQuery] = useState("");
  const [productId, setProductId] = useState("");
  const [productPool, setProductPool] = useState<Product[]>([]);
  const [productLoading, setProductLoading] = useState(false);
  const [reason, setReason] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [businessDate, setBusinessDate] = useState(() => businessToday());
  const [notes, setNotes] = useState("");
  const [shipDrafts, setShipDrafts] = useState<Record<number, ShipDraft>>({});
  const [confirmed, setConfirmed] = useState(false);
  const navigation = useRef({ canRead, canReadReceivables, detail, onOpenInventoryDocument, onOpenReservations, onOpenReceivables });
  useEffect(() => { navigation.current = { canRead, canReadReceivables, detail, onOpenInventoryDocument, onOpenReservations, onOpenReceivables }; }, [canRead, canReadReceivables, detail, onOpenInventoryDocument, onOpenReservations, onOpenReceivables]);
  const recovery = usePendingOperationRecovery({ userId: currentUserId, companyId, module: "sales_fulfillment" }, {
    onRecovered: async result => {
      if (!active.current) return;
      const own = requestIdentity.current?.key === result.requestId ? requestIdentity.current : null;
      if (own) {
        // A verified global recovery supersedes this transport, even when its original POST is still awaiting a response.
        // Abort is only a client cleanup; the server terminal receipt is the execution evidence.
        const flight = activeSubmission.current;
        if (flight?.requestId === result.requestId) { activeSubmission.current = null; flight.controller.abort(); }
        busyRef.current = false; setBusy(false); detailSequence.current++;
        committed.current = true; requestIdentity.current = null; setActiveRequestId(undefined); setUncertain(false); productSequence.current++;
        if (own.form) notifyWorkspaceFormSaved(own.form);
        modeRef.current = "detail"; setMode("detail"); setErrors({}); setModalError(""); setStock([]);
      }
      setFeedback(result.state === "committed" ? "已核实原请求执行成功，未重复出库或匹配商品。" : "原请求已安全终止，未执行该请求；已完成的业务不会撤销。");
      setRefresh(value => value + 1);
      // Recovery only reads the confirmed result. It must never replay the original business POST.
      const id = own ? Number(own.payload.id) : null;
      if (id && canRead) {
        recoveryReadPending.current = true;
        setDetailLoading(true);
        const sequence = ++detailSequence.current;
        try {
          const payload = checkedDetail(await requestJson<DetailPayload>(`/api/sales-fulfillment?companyId=${companyId}&id=${id}`, { signal: AbortSignal.timeout(20000) }), id);
          if (active.current && sequence === detailSequence.current) { setDetail(payload.order); setOptions(payload.options); setStock(payload.stock); }
        } catch { if (active.current && sequence === detailSequence.current) setModalError("原请求结果已核实，但最新单据读取失败。请重新加载单据，不要重复提交原业务。"); }
        finally { recoveryReadPending.current = false; if (active.current && sequence === detailSequence.current) setDetailLoading(false); }
      }
      if (active.current) await onChanged?.();
    },
  });
  const recoveryNotice = { ...recovery,
    lookup: async (id: string) => { if (!busyRef.current) await recovery.lookup(id); },
    stop: async (id: string, confirmation: { confirmed: true }) => { if (!busyRef.current) await recovery.stop(id, confirmation); },
  };
  const writesBlocked = recovery.blocksNewOperation(activeRequestId);
  const today = businessToday();
  const totalPages = Math.max(1, Math.ceil(data.total / pageSize));
  const pendingLines = detail?.lines?.filter(line => scaled(line.remainingQuantity) > BigInt(0)) || [];
  const selectedProduct = productPool.find(product => String(product.id) === productId);
  const eligibleStatus = detail && ["stored", "completed"].includes(detail.status);
  const unitMismatches = detail?.lines?.filter(line => line.productId !== null && (!line.unit.trim() || line.unit.trim() !== line.linkedProductUnit.trim())) || [];
  const historicalOrder = !!detail?.migrationMode && detail.migrationMode !== "live";
  const canFulfillOrder = !historicalOrder && !!eligibleStatus && detail !== null && detail.itemCount > 0 && detail.unmatchedLineCount === 0 && unitMismatches.length === 0 && pendingLines.length > 0;
  const locked = busy || uncertain || !!recovery.busyRequestId;

  useEffect(() => { const details = detailSequence, products = productSequence, submissions = activeSubmission; active.current = true; return () => { active.current = false; details.current++; products.current++; submissions.current?.controller.abort(); submissions.current = null; }; }, []);

  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true); setLoadError(""); setJump(String(page));
      const params = new URLSearchParams({ companyId: String(companyId), page: String(page), pageSize: String(pageSize), q: query });
      if (customerFilter) params.set("customerId", String(customerFilter));
      void requestJson<ListPayload>(`/api/sales-fulfillment?${params}`, { signal: controller.signal }).then(payload => {
        if (controller.signal.aborted) return;
        setData(payload);
        const pages = Math.max(1, Math.ceil(payload.total / pageSize));
        if (page > pages) setPage(pages);
      }).catch(error => { if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : "销售发货加载失败"); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [companyId, page, pageSize, query, refresh, customerFilter, canRead]);

  useEffect(() => {
    if (!mode || (!modalError && !Object.values(errors).some(Boolean))) return;
    const frame = window.requestAnimationFrame(() => {
      const field = modalBody.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
      const target = field || modalBody.current?.querySelector<HTMLElement>('[role="alert"]');
      field?.focus(); target?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [errors, modalError, mode]);

  function fieldCheck(key: string, message: string) { setErrors(current => ({ ...current, [key]: message })); }
  function closeModal() {
    if (busyRef.current || requestIdentity.current?.uncertain || recovery.busyRequestId) return;
    detailSequence.current++; productSequence.current++; modeRef.current = null; setMode(null); setModalError(""); setErrors({}); requestIdentity.current = null; setActiveRequestId(undefined);
  }
  function openInventoryDocument(inventoryDocumentId: number) {
    const current = navigation.current;
    if (!active.current || !current.canRead || modeRef.current !== "detail" || busyRef.current || requestIdentity.current?.uncertain || recovery.busyRequestId
      || !current.detail?.shipments?.some(row => row.inventoryDocumentId === inventoryDocumentId) || !current.onOpenInventoryDocument) return;
    if (current.onOpenInventoryDocument(inventoryDocumentId) === false) { setModalError("目标窗口暂时无法打开，当前详情已保留。"); return; }
    notifyWorkspaceNavigation(); closeModal();
  }
  function openReservations(orderId: number) {
    const current = navigation.current;
    if (!active.current || !current.canRead || current.detail?.id !== orderId || current.detail.reservationReady !== true || modeRef.current !== "detail" || busyRef.current || requestIdentity.current?.uncertain || recovery.busyRequestId || !current.onOpenReservations) return;
    if (current.onOpenReservations({ orderId }) === false) { setModalError("预占工作台暂时无法打开，当前详情已保留。"); return; }
    notifyWorkspaceNavigation(); closeModal();
  }
  function openReceivables(orderId: number) {
    const current = navigation.current;
    if (!active.current || !current.canReadReceivables || current.detail?.id !== orderId || modeRef.current !== "detail" || busyRef.current || requestIdentity.current?.uncertain || recovery.busyRequestId || !current.onOpenReceivables) return;
    if (current.onOpenReceivables({ orderId }) === false) { setModalError("应收窗口暂时无法打开，当前详情已保留。"); return; }
    notifyWorkspaceNavigation(); closeModal();
  }
  const openDetail = useCallback(async (id: number, scopedCustomer?: number) => {
    if (!active.current || !canRead || busyRef.current || requestIdentity.current?.uncertain || modeRef.current === "ship" || modeRef.current === "bind") return;
    const sequence = ++detailSequence.current;
    productSequence.current++; modeRef.current = "detail"; setMode("detail"); setDetailId(id); setDetail(null); setStock([]); setDetailLoading(true); setModalError(""); setErrors({}); requestIdentity.current = null; setActiveRequestId(undefined);
    try {
      const params = new URLSearchParams({ companyId: String(companyId), id: String(id) });
      if (scopedCustomer) params.set("customerId", String(scopedCustomer));
      const payload = checkedDetail(await requestJson<DetailPayload>(`/api/sales-fulfillment?${params}`), id);
      if (!active.current || sequence !== detailSequence.current) return;
      setDetail(payload.order); setOptions(payload.options); setStock(payload.stock); setProductPool(current => mergeProducts(current, payload.options.products));
    } catch (error) { if (active.current && sequence === detailSequence.current) setModalError(error instanceof Error ? error.message : "发货详情读取失败"); }
    finally { if (active.current && sequence === detailSequence.current) setDetailLoading(false); }
  }, [companyId, canRead]);
  const targetId = detailTarget?.id, targetCustomer = detailTarget?.customerId, targetRequestKey = detailTarget?.requestKey;
  useEffect(() => {
    if (!targetId && !targetCustomer) return;
    const signature = JSON.stringify([targetId, targetCustomer, targetRequestKey]);
    if (consumedTarget.current === signature || !canRead) return;
    const timer = window.setTimeout(() => {
      if (busyRef.current || requestIdentity.current?.uncertain || modeRef.current === "bind" || modeRef.current === "ship") { setFeedback("当前表单保留，请先完成或取消后再打开来源单据。"); return; }
      consumedTarget.current = signature;
      setCustomerFilter(targetCustomer || null); setPage(1); setQuery(""); setQueryInput("");
      // Customer360 shipment targets carry the sales order ID, not the shipment ID.
      if (targetId) void openDetail(targetId, targetCustomer);
      else { detailSequence.current++; modeRef.current = null; setMode(null); }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [targetId, targetCustomer, targetRequestKey, openDetail, canRead, mode, busy, uncertain]);
  function openBind(line: OrderLine) {
    if (!canRead || !canBind || busyRef.current || recoveryReadPending.current || requestIdentity.current?.uncertain || recovery.blocksNewOperation() || modeRef.current !== "detail") return;
    committed.current = false; productSequence.current++; modeRef.current = "bind"; setProductLoading(false);
    setBindLine(line); setProductId(""); setProductQuery(line.productCode || line.productName); setReason("");
    setErrors({}); setModalError(""); requestIdentity.current = null; setActiveRequestId(undefined); setMode("bind");
  }
  function choicesFor(line: OrderLine, warehouse = warehouseId): Stock[] {
    const location = options.warehouses.find(item => String(item.id) === warehouse);
    return stock.filter(row => String(row.warehouseId) === warehouse && row.productId === line.productId
      && (location?.batchManaged ? !!row.batchNumber.trim() : row.batchNumber === "")
      && lineAvailability(line, row).capacity > BigInt(0));
  }
  function selectWarehouse(value: string) {
    setWarehouseId(value); setErrors({}); setConfirmed(false);
    setShipDrafts(Object.fromEntries(pendingLines.map(line => {
      const choices = choicesFor(line, value);
      return [line.id, { quantity: "", stockKey: choices.length === 1 ? stockKey(choices[0]) : "" }];
    })));
  }
  function openShip() {
    if (!canRead || !canShip || !canFulfillOrder || busyRef.current || recoveryReadPending.current || requestIdentity.current?.uncertain || recovery.blocksNewOperation() || modeRef.current !== "detail") return;
    committed.current = false; modeRef.current = "ship";
    setBusinessDate(businessToday()); setNotes(""); setWarehouseId(""); setShipDrafts({}); setConfirmed(false);
    setErrors({}); setModalError(""); requestIdentity.current = null; setActiveRequestId(undefined); setMode("ship");
  }
  async function searchProducts() {
    if (!active.current || busyRef.current || requestIdentity.current?.uncertain || modeRef.current !== "bind") return;
    const sequence = ++productSequence.current, detailRequest = detailSequence.current;
    setProductLoading(true); setModalError("");
    try {
      const params = new URLSearchParams({ companyId: String(companyId), productQuery: productQuery.trim(), pageSize: "1" });
      const payload = await requestJson<ListPayload>(`/api/sales-fulfillment?${params}`);
      if (!active.current || sequence !== productSequence.current || detailRequest !== detailSequence.current || modeRef.current !== "bind") return;
      setOptions(current => ({ ...current, products: payload.options.products }));
      setProductPool(current => mergeProducts(current, payload.options.products));
    } catch (error) { if (active.current && sequence === productSequence.current && detailRequest === detailSequence.current && modeRef.current === "bind") setModalError(error instanceof Error ? error.message : "商品搜索失败"); }
    finally { if (active.current && sequence === productSequence.current && detailRequest === detailSequence.current) setProductLoading(false); }
  }
  async function submitAction(action: "bind_product" | "ship", body: Record<string, unknown>, form: HTMLFormElement) {
    if (busyRef.current || !active.current || committed.current || recovery.blocksNewOperation(requestIdentity.current?.key) || !canRead || (action === "ship" ? !canShip || modeRef.current !== "ship" : !canBind || modeRef.current !== "bind")) return;
    busyRef.current = true; setBusy(true); setModalError("");
    const payload = { companyId, action, ...body };
    const signature = JSON.stringify(payload);
    if (!requestIdentity.current?.uncertain && requestIdentity.current?.signature !== signature) requestIdentity.current = { signature, key: crypto.randomUUID(), payload, uncertain: false };
    const pending = requestIdentity.current!, requestId = pending.key, sequence = detailSequence.current;
    setActiveRequestId(requestId);
    pending.form = form;
    const flight = { requestId, controller: new AbortController() }; activeSubmission.current = flight;
    const isCurrent = () => active.current && sequence === detailSequence.current && activeSubmission.current === flight;
    try {
      if (!recovery.begin({ requestId, action: String(pending.payload.action), sourceId: Number(pending.payload.id) })) {
        if (isCurrent()) setModalError("提交凭据尚未安全保存，本次未发送业务请求。请先处理下方恢复提示。");
        return;
      }
      let result: MutationPayload;
      try {
        result = checkedMutation(await requestJson<MutationPayload>("/api/sales-fulfillment", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...pending.payload, requestId }), signal: AbortSignal.any([flight.controller.signal, AbortSignal.timeout(45000)]) }), pending.payload);
      } catch (error) {
        if (!isCurrent()) return;
        pending.uncertain = pending.uncertain || !(error instanceof FulfillmentRequestError && error.status >= 400 && error.status < 500 && error.status !== 408);
        if (pending.uncertain) recovery.markUncertain(requestId);
        else recovery.finish(requestId, "first_definitive_rejection");
        if (isCurrent()) { setUncertain(pending.uncertain); setModalError(pending.uncertain ? "暂时无法确认是否已经保存。原内容和请求编号已锁定，请点击“重试确认上次结果”，不要另建相同发货。" : error instanceof Error ? error.message : "操作失败"); }
        return;
      }
      if (!isCurrent()) return;
      recovery.finish(requestId, "verified_success");
      committed.current = true; requestIdentity.current = null; setActiveRequestId(undefined); setUncertain(false); productSequence.current++;
      notifyWorkspaceFormSaved(form);
      const message = action === "bind_product" ? "库存商品匹配已保存，历史成交信息未改动" : `发货已出库${result.shipment?.documentNumber ? `：${result.shipment.documentNumber}` : ""}`;
      setFeedback(result.replayed ? `${message}（已确认此前提交成功，未重复执行）` : message);
      setDetail(result.order); setDetailId(result.order.id); modeRef.current = "detail"; setMode("detail"); setErrors({}); setStock([]);
      setRefresh(value => value + 1);
      // A confirmed receipt is final. Refresh errors must never invite another mutation.
      try {
        const refreshed = checkedDetail(await requestJson<DetailPayload>(`/api/sales-fulfillment?companyId=${companyId}&id=${result.order.id}`, { signal: AbortSignal.timeout(20000) }), result.order.id);
        if (refreshed.order.revision < result.order.revision) throw new Error("刷新返回旧版本");
        if (isCurrent()) { setDetail(refreshed.order); setOptions(refreshed.options); setStock(refreshed.stock); }
      } catch { if (isCurrent()) setModalError(`${message}，但最新库存读取失败。请重新加载单据后再操作，不要重复提交。`); }
      if (isCurrent()) try { await onChanged?.(); } catch { if (isCurrent()) setFeedback(`${message}。关联视图刷新失败，请手动刷新，不要重复提交。`); }
    } finally {
      if (activeSubmission.current === flight) { const visible = isCurrent(); activeSubmission.current = null; busyRef.current = false; if (visible) setBusy(false); }
    }
  }
  function submitBind(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!detail || !bindLine || busyRef.current || committed.current || !canBind || modeRef.current !== "bind") return;
    if (requestIdentity.current?.uncertain) { void submitAction("bind_product", {}, event.currentTarget); return; }
    const next: Errors = {};
    if (!selectedProduct) next.productId = "请选择库存商品";
    else if (!bindLine.unit.trim() || bindLine.unit.trim() !== selectedProduct.unit.trim()) next.productId = "历史订单单位与库存商品单位必须一致，不能直接换算";
    if (reason.trim().length < 4) next.reason = "请填写至少4个字符的匹配原因";
    setErrors(next);
    if (Object.values(next).some(Boolean)) { setModalError("匹配尚未保存，请修正标红内容。"); return; }
    void submitAction("bind_product", { id: detail.id, revision: detail.revision, orderItemId: bindLine.id, productId: Number(productId), reason: reason.trim() }, event.currentTarget);
  }
  function fillAvailable() {
    const used = new Map<string, bigint>();
    const next: Record<number, ShipDraft> = {};
    for (const line of pendingLines) {
      const draft = shipDrafts[line.id] || { quantity: "", stockKey: "" };
      const balance = choicesFor(line).find(row => stockKey(row) === draft.stockKey);
      if (!balance) { next[line.id] = { ...draft, quantity: "" }; continue; }
      const availability = lineAvailability(line, balance);
      const sharedFree = availability.free - (used.get(draft.stockKey) || BigInt(0));
      const available = availability.own + (sharedFree > BigInt(0) ? sharedFree : BigInt(0));
      const amount = available < availability.capacity ? available : availability.capacity;
      const allocated = amount > BigInt(0) ? amount : BigInt(0);
      next[line.id] = { ...draft, quantity: allocated > BigInt(0) ? decimalText(allocated) : "" };
      const freeClaim = allocated > availability.own ? allocated - availability.own : BigInt(0);
      used.set(draft.stockKey, (used.get(draft.stockKey) || BigInt(0)) + freeClaim);
    }
    setShipDrafts(next); setConfirmed(false); setErrors({});
  }
  function submitShip(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!detail || busyRef.current || committed.current || !canShip || modeRef.current !== "ship") return;
    if (requestIdentity.current?.uncertain) { void submitAction("ship", {}, event.currentTarget); return; }
    const next: Errors = {};
    if (!warehouseId) next.warehouseId = "请选择出库仓库";
    if (!isStrictCalendarDate(businessDate) || businessDate < detail.orderDate || businessDate > today) next.businessDate = "发货日期需在订单日期与今天之间";
    if (!confirmed) next.confirmed = "请确认本次实际发货信息";
    const selected: Array<{ orderItemId: number; quantity: string; batchNumber: string }> = [];
    const allocations = new Map<string, bigint>();
    for (const line of pendingLines) {
      const draft = shipDrafts[line.id] || { quantity: "", stockKey: "" };
      if (!draft.quantity.trim() || /^0(?:\.0+)?$/.test(draft.quantity.trim())) continue;
      const validation = quantityError(draft.quantity);
      if (validation) { next[`${line.id}.quantity`] = validation; continue; }
      if (scaled(draft.quantity.trim()) > scaled(line.remainingQuantity)) next[`${line.id}.quantity`] = `最多可发 ${line.remainingQuantity} ${line.unit}`;
      const balance = choicesFor(line).find(row => stockKey(row) === draft.stockKey);
      if (!balance) { next[`${line.id}.stockKey`] = "请选择具有可用库存的批次"; continue; }
      const availability = lineAvailability(line, balance), quantity = scaled(draft.quantity.trim());
      if (quantity > availability.capacity) next[`${line.id}.quantity`] = `本批最多可发 ${decimalText(availability.capacity)} ${line.unit}${availability.otherLocations > BigInt(0) ? `；本行另有 ${decimalText(availability.otherLocations)} 在其他仓库或批次预占，需先释放或按原仓批发货` : ""}`;
      const freeClaim = quantity > availability.own ? quantity - availability.own : BigInt(0);
      const allocated = (allocations.get(draft.stockKey) || BigInt(0)) + freeClaim;
      allocations.set(draft.stockKey, allocated);
      if (allocated > availability.free) next[`${line.id}.quantity`] = `同商品、同批次合计使用的自由库存超出 ${decimalText(availability.free)}；各行预占不能互相借用`;
      selected.push({ orderItemId: line.id, quantity: draft.quantity.trim(), batchNumber: balance.batchNumber });
    }
    if (!selected.length) next.lines = "至少填写一行本次实际出库数量";
    if (selected.length > 100) next.lines = "一次最多发货100行，请分次处理";
    setErrors(next);
    if (Object.values(next).some(Boolean)) { setModalError("尚未出库，请修正标红内容。"); return; }
    let fields;
    try { fields=businessFieldPayload(event.currentTarget); }
    catch(e) { setModalError(e instanceof Error?e.message:"请核对自定义字段");return; }
    void submitAction("ship", { ...fields, id: detail.id, revision: detail.revision, warehouseId: Number(warehouseId), businessDate, notes, lines: selected }, event.currentTarget);
  }

  function returnToDetail() {
    if (busyRef.current || requestIdentity.current?.uncertain || recovery.busyRequestId) return;
    productSequence.current++; modeRef.current = "detail"; setMode("detail"); setErrors({}); setModalError(""); requestIdentity.current = null; setActiveRequestId(undefined);
  }

  const modalTitle = mode === "ship" ? "审核销售发货并出库" : mode === "bind" ? "匹配库存商品" : `销售履约详情${detail ? ` · ${detail.orderNumber}` : ""}`;
  if (!canRead) return <><PendingOperationRecoveryNotice recovery={recoveryNotice} busy={busy} /><div className={styles.empty} role="alert">当前账号无销售订单和库存读取权限</div></>;
  return <div className={`page-stack ${styles.workspace}`}>
    {!mode && <PendingOperationRecoveryNotice recovery={recoveryNotice} busy={busy} onOpenTarget={target => { if (target.kind === "order") void openDetail(target.id); }} />}
    <div className="section-heading"><div><span className="eyebrow">销售管理</span><h1>发货管理</h1></div><button className="icon-text-btn" disabled={loading} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} />刷新</button></div>
    {feedback && <div className={styles.success} role="status"><CheckCircle2 size={18} /><span>{feedback}</span><button type="button" aria-label="关闭成功提示" onClick={() => setFeedback("")}><X size={16} /></button></div>}
    <div className="button-row"><OperationsExportButton companyId={companyId} module="sales-fulfillment" permissions={permissions} filters={{ q: query, customerId: customerFilter ?? undefined }} disabled={loading || !!loadError} />{customerFilter && <><span className="muted" role="status">仅查看客户 #{customerFilter} 的销售发货</span><button type="button" className="icon-text-btn" onClick={() => { setCustomerFilter(null); setPage(1); }}>清除客户筛选</button></>}</div>
    <article className="panel"><form className={`table-toolbar ${styles.toolbar}`} onSubmit={event => { event.preventDefault(); setPage(1); setQuery(queryInput.trim()); }}><label data-workspace-filter className="search-box"><Search size={16} /><input aria-label="搜索销售发货" placeholder="销售订单号 / 客户名称" value={queryInput} maxLength={120} onChange={event => setQueryInput(event.target.value)} /></label><button className="icon-text-btn" type="submit">查询</button><span className="muted">共 {data.total} 单</span></form>
      {loadError ? <div className={styles.empty} role="alert"><AlertCircle size={28} /><strong>{loadError}</strong><button className="icon-text-btn" onClick={() => setRefresh(value => value + 1)}>重新加载</button></div> : <ConfigurableDataTable<Order> fieldSetup={<FieldSetupButton entityType="shipment" label="发货自定义字段"/>} tableId="sales-fulfillment.list" tableLabel="销售发货" rows={data.orders} rowKey="id" loading={loading}
        empty={<><Truck size={28} /><strong>{query ? "没有符合条件的订单" : "暂无销售订单"}</strong></>}
        columns={[
          { key: "orderNumber", label: "销售订单号", defaultWidth: 210, requiredVisible: true, render: order => <button className={styles.link} onClick={() => void openDetail(order.id)}>{order.orderNumber}</button> },
          { key: "customerName", label: "客户", defaultWidth: 200, render: order => order.customerName },
          { key: "orderDate", label: "订单日期", defaultWidth: 120, render: order => order.orderDate },
          { key: "status", label: "订单状态", defaultWidth: 120, render: order => ORDER_STATUS[order.status] || order.status },
          { key: "items", label: "商品明细", defaultWidth: 160, render: order => <>{order.itemCount ? `${order.itemCount} 行` : "缺少明细"}{order.unmatchedLineCount > 0 && <div className={styles.fieldError}>{order.unmatchedLineCount} 行待匹配商品</div>}</> },
          { key: "quantity", label: "已发 / 订购数量", defaultWidth: 160, render: order => <>{order.shippedQuantity} / {order.quantity}</> },
          { key: "fulfillmentStatus", label: "发货进度", defaultWidth: 130, render: order => <span className={`${styles.status} ${order.fulfillmentStatus === "shipped" ? styles.done : order.fulfillmentStatus === "partial_shipped" ? styles.pending : ""}`}>{FULFILLMENT[order.fulfillmentStatus]}</span> },
          { key: "actions", label: "操作", defaultWidth: 120, requiredVisible: true, allowFreeze: false, render: order => <button className={styles.link} onClick={() => void openDetail(order.id)}>查看 / 发货</button> },
        ]} />}
      <div className={styles.pagination}><span>共 {data.total} 条</span><select aria-label="每页条数" value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }}>{[20, 50, 100].map(size => <option key={size} value={size}>{size}条/页</option>)}</select><button className="icon-only" aria-label="上一页" disabled={loading || page <= 1} onClick={() => setPage(value => value - 1)}><ChevronLeft size={16} /></button><span>{page} / {totalPages}</span><button className="icon-only" aria-label="下一页" disabled={loading || page >= totalPages} onClick={() => setPage(value => value + 1)}><ChevronRight size={16} /></button><form data-workspace-filter onSubmit={event => { event.preventDefault(); const target = Number(jump); if (Number.isInteger(target) && target >= 1 && target <= totalPages) setPage(target); }}><label>前往 <input type="number" aria-label="跳转页码" min={1} max={totalPages} value={jump} onChange={event => setJump(event.target.value)} /> 页</label><button className="icon-text-btn" disabled={loading || !Number.isInteger(Number(jump)) || Number(jump) < 1 || Number(jump) > totalPages}>跳转</button></form></div>
    </article>

    {mode && <Modal key={mode} title={modalTitle} busy={locked} onClose={closeModal}><div className={styles.modalBody} ref={modalBody}>
      <PendingOperationRecoveryNotice recovery={recoveryNotice} busy={busy} />
      {modalError && <div className={styles.error} role="alert"><AlertCircle size={18} /><span>{modalError}</span>{detailId !== null && mode === "detail" && <button className={styles.link} type="button" disabled={busy} data-dialog-dismiss onClick={() => void openDetail(detailId)}>重新加载单据</button>}</div>}
      {detailLoading && <div className={styles.empty}>正在读取订单和可用库存…</div>}
      {detail && !detailLoading && <>
        <div className={styles.summary}><div><span>销售订单</span><strong>{detail.orderNumber}</strong></div><div><span>客户</span><strong>{detail.customerName}</strong></div><div><span>订单日期</span><strong>{detail.orderDate}</strong></div><div><span>发货进度</span><strong>{FULFILLMENT[detail.fulfillmentStatus]}</strong></div><div><span>订购数量</span><strong>{detail.quantity}</strong></div><div><span>累计已发</span><strong>{detail.shippedQuantity}</strong></div><div><span>待发数量</span><strong>{detail.remainingQuantity}</strong></div><div><span>订单状态</span><strong>{ORDER_STATUS[detail.status] || detail.status}</strong></div></div>
        {mode === "detail" && <>
          {historicalOrder && <div className={styles.warning}><AlertCircle size={18} /><span>历史归档单不参与当前发货。下面的数量是来源订单与本系统记录的对照，不能据此认定历史尚未交付。</span></div>}
          {detail.itemCount === 0 && <div className={styles.warning}><AlertCircle size={18} /><span>此订单没有商品明细，不能直接按总金额扣库存。请先核实并补充商品明细。</span></div>}
          {detail.unmatchedLineCount > 0 && <div className={styles.warning}><AlertCircle size={18} /><span>{detail.unmatchedLineCount} 行历史商品尚未关联库存商品。请逐行核对编码、名称和单位后匹配，匹配完成前不能发货。</span></div>}
          {unitMismatches.length > 0 && <div className={styles.warning}><AlertCircle size={18} /><span>{unitMismatches.length} 行订单单位与库存商品单位不一致，不能直接出库，请先由管理员核实单位。</span></div>}
          {!eligibleStatus && <div className={styles.warning}><AlertCircle size={18} /><span>当前订单状态为“{ORDER_STATUS[detail.status] || detail.status}”，不允许出库。待审核、异常、已取消订单不能直接发货。</span></div>}
          <div className={styles.detailActions}>{canReadReceivables && onOpenReceivables && <button type="button" className="secondary-btn" data-dialog-dismiss disabled={locked} onClick={() => openReceivables(detail.id)}>查看本单应收</button>}{canRead && onOpenReservations && <button type="button" className="secondary-btn" data-dialog-dismiss disabled={locked || detail.reservationReady !== true} onClick={() => openReservations(detail.id)}>查看本单库存预占</button>}{canShip && <button className="primary-btn" disabled={busy || recovery.blocksNewOperation() || !canFulfillOrder || !!modalError} onClick={openShip}><Truck size={16} />审核并发货出库</button>}<button className="icon-text-btn" disabled={busy} onClick={() => void openDetail(detail.id)}><RefreshCw size={15} />刷新详情和库存</button>{!canShip && <span className={styles.hint}>当前账号无发货审批权限</span>}</div>
          {detail.reservationReady !== true && <p className={styles.hint}>当前环境尚未启用按销售订单行预占库存。预占入口不可操作；发货仍只使用未被占用的自由库存。</p>}
          <div className="data-table-wrap"><table className={`data-table ${styles.table}`}><thead><tr><th>原订单商品</th><th>匹配的库存商品</th><th>单位</th><th>订购数量</th><th>已发数量</th><th>待发数量</th><th>本行有效预占</th><th>操作</th></tr></thead><tbody>{detail.lines?.map(line => <tr key={line.id}><td><strong>{line.productCode || "无原编码"}</strong><div>{line.productName}</div></td><td>{line.productId ? <><strong>{line.linkedProductCode}</strong><div>{line.linkedProductName}</div></> : <span className={styles.fieldError}>尚未匹配</span>}</td><td>{line.unit || "未填写"}{line.productId !== null && line.unit.trim() !== line.linkedProductUnit.trim() && <div className={styles.fieldError}>库存单位：{line.linkedProductUnit || "未填写"}</div>}</td><td>{line.quantity}</td><td>{line.shippedQuantity}</td><td>{line.remainingQuantity}</td><td>{detail.reservationReady === true ? `${line.reservedQuantity ?? "0"} ${line.unit}` : "未启用"}</td><td>{line.productId === null && canBind && detail.status !== "cancelled" ? <button className={styles.link} disabled={busy || recovery.blocksNewOperation()} onClick={() => openBind(line)}><Link2 size={13} /> 匹配商品</button> : line.productId !== null ? "已关联" : detail.status === "cancelled" ? "已取消，不可匹配" : "需管理员匹配"}</td></tr>)}</tbody></table></div>
          <section className={styles.history}><h3>实际出库记录 <small>{detail.shipments?.length || 0} 笔</small></h3>{!detail.shipments?.length ? <p className={styles.hint}>尚未出库。每次实际发货均生成独立库存流水。</p> : <><p className={styles.hint}>已出库记录不能直接删除或普通取消；发生退货需走退货入库流程。</p>{detail.shipments.map(shipment => <details className={styles.shipment} key={shipment.id}><summary><strong>{shipment.documentNumber}</strong><span>{shipment.businessDate}</span><span>{shipment.warehouseName}</span></summary><BusinessValues companyId={companyId} entityType="shipment" recordId={shipment.id}/><div className={styles.shipmentMeta}>库存单据：{permissions.includes("inventory.read") && onOpenInventoryDocument && Number.isSafeInteger(shipment.inventoryDocumentId) && shipment.inventoryDocumentId > 0 ? <button type="button" className={styles.link} disabled={busy} data-dialog-dismiss title="打开销售出库单" onClick={() => openInventoryDocument(shipment.inventoryDocumentId)}>{shipment.documentNumber}</button> : shipment.documentNumber} · 操作人：{shipment.createdBy}{shipment.notes ? ` · ${shipment.notes}` : ""}</div><div className="data-table-wrap"><table className="data-table"><thead><tr><th>商品</th><th>实发数量</th><th>批次号</th></tr></thead><tbody>{shipment.lines.map(line => <tr key={line.orderItemId}><td>{line.productCode} · {line.productName}</td><td>{line.quantity}</td><td>{line.batchNumber || "无批次"}</td></tr>)}</tbody></table></div></details>)}</>}</section>
          <div className={styles.footer}><button className="secondary-btn" disabled={busy} data-dialog-dismiss onClick={closeModal}>关闭</button></div>
        </>}

        {mode === "bind" && bindLine && <form noValidate onSubmit={submitBind}>
          <fieldset disabled={locked} className={styles.fieldset}><div className={styles.mapping}><div><h3>原订单成交信息（保持不变）</h3><p>商品编码：{bindLine.productCode || "未填写"}</p><p>商品名称：{bindLine.productName}</p><p>计量单位：{bindLine.unit || "未填写"}</p><p>成交数量：{bindLine.quantity}</p></div><div><h3>关联的库存商品</h3><p>商品编码：{selectedProduct?.code || "待选择"}</p><p>商品名称：{selectedProduct?.name || "待选择"}</p><p>库存单位：{selectedProduct?.unit || "待选择"}</p><p>只建立库存关联，不覆盖原编码、名称、价格和数量。</p></div></div>
            <div className={styles.lineToolbar}><label data-workspace-filter className="search-box"><Search size={15} /><input aria-label="搜索匹配商品" value={productQuery} maxLength={120} placeholder="商品编码 / 名称" onChange={event => setProductQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void searchProducts(); } }} /></label><button type="button" className="icon-text-btn" disabled={productLoading} onClick={() => void searchProducts()}>{productLoading ? "搜索中…" : "搜索商品"}</button></div>
            <div className={`form-grid ${styles.spaced}`}><label className="wide"><span>库存商品 *</span><select value={productId} aria-invalid={!!errors.productId} onChange={event => { setProductId(event.target.value); const product = productPool.find(item => String(item.id) === event.target.value); fieldCheck("productId", !product ? "请选择库存商品" : !bindLine.unit.trim() || bindLine.unit.trim() !== product.unit.trim() ? "单位不一致，不能直接匹配" : ""); }}><option value="">请选择核对一致的库存商品</option>{mergeProducts(options.products, selectedProduct ? [selectedProduct] : []).map(item => <option key={item.id} value={item.id}>{item.code} · {item.name} · 单位：{item.unit || "未填写"}</option>)}</select><FieldError message={errors.productId} /><small className={styles.hint}>候选最多显示100项，可搜索更多商品；原订单与库存商品单位必须一致。</small></label><label className="wide"><span>匹配原因 *</span><textarea rows={3} maxLength={500} value={reason} aria-invalid={!!errors.reason} placeholder="例如：核对旧系统编码，确认与此库存商品为同一产品" onChange={event => setReason(event.target.value)} /><FieldError message={errors.reason} /></label></div>
          </fieldset><div className={styles.footer}><button className="secondary-btn" type="button" disabled={locked} data-dialog-dismiss onClick={returnToDetail}>返回详情</button><button className="primary-btn" disabled={busy || writesBlocked || productLoading || !canBind}>{busy ? "保存中…" : uncertain ? "重试确认上次结果" : "确认匹配并留痕"}</button></div>
        </form>}

        {mode === "ship" && <form noValidate onSubmit={submitShip}>
          <BusinessFields entityType="shipment" companyId={companyId}/>
          <fieldset className={styles.fieldset} disabled={locked}><div className="form-grid"><label><span>出库仓库 *</span><select value={warehouseId} aria-invalid={!!errors.warehouseId} onChange={event => selectWarehouse(event.target.value)}><option value="">请选择实际发货仓库</option>{options.warehouses.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}{item.batchManaged ? "（批次管理）" : ""}</option>)}</select><FieldError message={errors.warehouseId} /></label><label><span>实际发货日期 *</span><input type="date" min={detail.orderDate} max={today} value={businessDate} aria-invalid={!!errors.businessDate} onChange={event => { setBusinessDate(event.target.value); setConfirmed(false); }} /><FieldError message={errors.businessDate} /></label></div>
            <div className={styles.lineToolbar}><strong>本次实际发货</strong><button type="button" className="icon-text-btn" disabled={!warehouseId} data-dirty-action onClick={fillAvailable}>按所选批次可用库存填入数量</button><button type="button" className="icon-text-btn" data-dirty-action onClick={() => { setShipDrafts(current => Object.fromEntries(Object.entries(current).map(([id, draft]) => [id, { ...draft, quantity: "" }]))); setConfirmed(false); }}>清空本次数量</button></div>
            <p className={styles.hint}>本行可发使用本行所选仓库批次的预占和共享自由库存；其他行的预占不能借用，本行其他仓批预占需先释放或按原仓批发货。留空或0表示本次不发。每行一次选择一个批次，不同批次可分次发货。一次最多100行。</p><FieldError message={errors.lines} />
            <div className={`data-table-wrap ${styles.editTable}`}><table className="data-table"><thead><tr><th>库存商品</th><th>待发数量</th><th>发货批次 / 本行可发</th><th>本次实发 *</th><th>库存信息</th></tr></thead><tbody>{pendingLines.map(line => {
              const choices = choicesFor(line);
              const draft = shipDrafts[line.id] || { quantity: "", stockKey: "" };
              const balance = choices.find(item => stockKey(item) === draft.stockKey);
              const availability = balance ? lineAvailability(line, balance) : null;
              return <tr key={line.id}><td><strong>{line.linkedProductCode}</strong><div>{line.linkedProductName || line.productName}</div></td><td>{line.remainingQuantity} {line.unit}</td><td><select aria-label={`${line.id}行发货批次`} value={draft.stockKey} aria-invalid={!!errors[`${line.id}.stockKey`]} disabled={!warehouseId || choices.length === 0} onChange={event => { setShipDrafts(current => ({ ...current, [line.id]: { ...draft, stockKey: event.target.value, quantity: "" } })); setConfirmed(false); }}><option value="">{!warehouseId ? "请先选择仓库" : !choices.length ? "该仓库没有可用库存" : "请选择发货批次"}</option>{choices.map(item => <option key={stockKey(item)} value={stockKey(item)}>{item.batchNumber || "无批次"} · 本行可发 {decimalText(lineAvailability(line, item).capacity)} {line.unit}</option>)}</select><FieldError message={errors[`${line.id}.stockKey`]} /></td><td><input inputMode="decimal" aria-label={`${line.id}行本次实发数量`} aria-invalid={!!errors[`${line.id}.quantity`]} disabled={!balance} value={draft.quantity} maxLength={19} placeholder="本次不发" onChange={event => { setShipDrafts(current => ({ ...current, [line.id]: { ...draft, quantity: event.target.value } })); setConfirmed(false); }} /><FieldError message={errors[`${line.id}.quantity`]} /></td><td>{balance && availability ? <div className={styles.stockBreakdown}><span>在库：{balance.quantityOnHand}</span><span>本行本批预占：{decimalText(availability.own)}</span><span>自由库存：{decimalText(availability.free)}</span><span>本行其他仓批预占：{decimalText(availability.otherLocations)}</span><strong>本批可发上限：{decimalText(availability.capacity)}</strong></div> : "—"}</td></tr>;
            })}</tbody></table></div>
            <div className={`form-grid ${styles.spaced}`}><label className="wide"><span>发货备注</span><textarea rows={2} value={notes} maxLength={1000} onChange={event => setNotes(event.target.value)} /></label></div>
            <label className={styles.confirm}><input type="checkbox" checked={confirmed} aria-invalid={!!errors.confirmed} onChange={event => setConfirmed(event.target.checked)} /> 已核对实际发货仓库、批次、数量和日期，确认审批并扣减库存。</label><FieldError message={errors.confirmed} />
          </fieldset><div className={styles.footer}><button className="secondary-btn" type="button" disabled={locked} data-dialog-dismiss onClick={returnToDetail}>返回详情</button><button className="primary-btn" disabled={busy || writesBlocked || !canShip || !canFulfillOrder}>{busy ? "出库中…" : uncertain ? "重试确认上次结果" : "确认审核并出库"}</button></div>
        </form>}
      </>}
    </div></Modal>}
  </div>;
}

function mergeProducts(current: Product[], incoming: Product[]): Product[] {
  return [...new Map([...current, ...incoming].map(item => [item.id, item])).values()];
}

export default SalesFulfillmentPage;
