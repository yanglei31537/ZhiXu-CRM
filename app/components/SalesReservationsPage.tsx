"use client";
import { BusinessFields, businessFieldPayload } from "./BusinessFields";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Plus, RefreshCw, Search } from "lucide-react";
import ConfigurableDataTable from "./ConfigurableDataTable";
import BusinessFormModal from "./BusinessFormModal";
import { notifyWorkspaceFormSaved, notifyWorkspaceNavigation } from "./ModalLayer";
import PendingOperationRecoveryNotice from "./PendingOperationRecoveryNotice";
import { usePendingOperationRecovery } from "./usePendingOperationRecovery";
import { reservationQuantities, reservationQuantityString, reservationQuantityUnits, SALES_RESERVATION_STATUS_LABELS } from "../../lib/sales-reservations-model";
import type { SalesReservation, SalesReservationDetail, SalesReservationEvents, SalesReservationFilters, SalesReservationsList } from "../../lib/sales-reservations-types";
import styles from "./SalesReservationsPage.module.css";

export type SalesReservationSourceTarget = { module: "sales-fulfillment" | "inventory-documents"; id: number };
export type SalesReservationsPageProps = {
  companyId: number; currentUserId: number; permissions: string[];
  selectedReservationId?: number; selectedOrderId?: number; targetRequestKey?: string | number;
  onChanged?: () => void | Promise<void>;
  onOpenSource?: (target: SalesReservationSourceTarget) => boolean | void;
};
type Row = Record<string, unknown>;
type OrderSummary = { id: number; orderNumber: string; customerName: string; status: string; migrationMode: string; revision: number; remainingQuantity: string };
type OrderLine = { id: number; productId: number | null; productName: string; productCode: string; unit: string; linkedProductName: string; linkedProductUnit: string; linkedProductStatus: string; remainingQuantity: string; reservedQuantity: string };
type Stock = { balanceId: number; warehouseId: number; productId: number; batchNumber: string; availableQuantity: string };
type OrderDetail = { order: OrderSummary & { reservationReady: boolean; lines: OrderLine[] }; stock: Stock[]; options: { warehouses: { id: number; code: string; name: string; batchManaged: boolean }[] } };
type OrderList = { orders: OrderSummary[]; total: number; page: number; pageSize: number };
type MutationContext = { detail: OrderDetail; reservation?: SalesReservation };
type MutationPayload = { companyId: number; action: "reserve_stock" | "release_stock"; requestId: string; id: number; revision: number; reason: string; warehouseId?: number; lines: ({ orderItemId: number; quantity: string; batchNumber: string } | { reservationId: number; quantity: string })[] };
const statuses = Object.keys(SALES_RESERVATION_STATUS_LABELS) as (keyof typeof SALES_RESERVATION_STATUS_LABELS)[];
const id = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 2147483647;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const object = (value: unknown): Row => { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("服务器返回的记录不完整，请刷新核对"); return value as Row; };
const text = (value: unknown): value is string => typeof value === "string";
const message = (error: unknown) => error instanceof Error ? error.message : "操作失败，请稍后核对";
const units = reservationQuantityUnits;
const zero = BigInt(0);
const displayTime = (value: string) => { const date = new Date(value); return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" }) : value; };
class RequestError extends Error { constructor(message: string, readonly status: number, readonly code = "") { super(message); } }
async function readJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  let body: unknown; try { body = await response.json(); } catch { throw new Error("服务器回执无法读取，不能据此确认操作结果"); }
  if (!response.ok) { const error = object(body); throw new RequestError(text(error.error) ? error.error : "请求失败，请核对权限与记录", response.status, text(error.code) ? error.code : ""); }
  return body;
}
function checkedReservation(value: unknown): SalesReservation {
  const row = object(value);
  if (![row.id, row.orderId, row.orderItemId, row.warehouseId, row.productId, row.balanceId].every(id)
    || !count(row.eventCount) || !(row.lastEventId === null || id(row.lastEventId))
    || ![row.orderNumber, row.customerName, row.productCode, row.productName, row.unit, row.warehouseName, row.batchNumber, row.reason, row.createdBy, row.createdAt, row.currentProductName, row.currentProductStatus].every(text)) throw new Error("预占记录缺少身份或来源信息");
  const totals = reservationQuantities(row.quantity as string, row.releasedQuantity as string, row.consumedQuantity as string);
  if (units(row.remainingQuantity as string) !== units(totals.remainingQuantity) || row.status !== totals.status) throw new Error("预占累计余量不一致，请刷新核对");
  return row as unknown as SalesReservation;
}
function checkedBasis(row: Row, companyId: number) {
  if (row.companyId !== companyId || row.snapshotBasis !== "current_reservation_events" || row.referenceDataBasis !== "reservation_product_snapshot_and_current_references") throw new Error("预占结果范围不一致，未显示旧公司数据");
}
function checkedList(value: unknown, companyId: number, filters: SalesReservationFilters, page: number, pageSize: number): SalesReservationsList {
  const row = object(value); checkedBasis(row, companyId);
  const returned = object(row.filters);
  if (row.page !== page || row.pageSize !== pageSize || !count(row.total) || !Array.isArray(row.rows) || row.rows.length > pageSize
    || Object.entries(filters).some(([key, val]) => returned[key] !== val) || row.rows.length !== Math.min(pageSize, Math.max(0, row.total - (page - 1) * pageSize))) throw new Error("预占列表分页或筛选结果不一致");
  const records = row.rows.map(checkedReservation);
  if (new Set(records.map(record => record.id)).size !== records.length || records.some(record => (filters.orderId && record.orderId !== filters.orderId) || (filters.status && record.status !== filters.status))) throw new Error("预占列表包含重复或范围外记录");
  return { ...row, rows: records } as SalesReservationsList;
}
function checkedHeader(value: unknown, companyId: number, reservationId: number): SalesReservationDetail {
  const row = object(value); checkedBasis(row, companyId); const reservation = checkedReservation(row.reservation);
  if (reservation.id !== reservationId) throw new Error("预占详情与所选记录不一致");
  return { ...row, reservation } as SalesReservationDetail;
}
function checkedEvents(value: unknown, companyId: number, reservationId: number, page: number, pageSize: number): SalesReservationEvents {
  const row = object(value); checkedBasis(row, companyId);
  if (row.reservationId !== reservationId || row.page !== page || row.pageSize !== pageSize || !count(row.total) || !(row.lastEventId === null || id(row.lastEventId)) || !Array.isArray(row.events) || row.events.length !== Math.min(pageSize, Math.max(0, row.total - (page - 1) * pageSize))) throw new Error("操作记录分页范围不一致");
  for (const item of row.events) {
    const event = object(item);
    if (!id(event.id) || event.reservationId !== reservationId || !["release", "consume"].includes(String(event.eventType)) || ![event.createdAt, event.createdBy, event.reason].every(text) || units(event.quantity as string) <= zero) throw new Error("操作记录不完整");
    for (const key of ["releasedQuantityAfter", "consumedQuantityAfter", "remainingQuantityAfter"]) units(event[key] as string);
    if (event.eventType === "consume" && (![event.shipmentId, event.shipmentLineId, event.inventoryDocumentId, event.inventoryDocumentLineId, event.movementId].every(id) || !text(event.documentNumber))) throw new Error("发货消耗缺少真实库存来源");
    if (event.eventType === "release" && [event.shipmentId, event.shipmentLineId, event.inventoryDocumentId, event.inventoryDocumentLineId, event.movementId].some(value => value !== null)) throw new Error("释放记录包含错误出库来源");
  }
  if (new Set(row.events.map(item => object(item).id)).size !== row.events.length) throw new Error("操作记录存在重复行");
  return row as unknown as SalesReservationEvents;
}
function checkedOrder(value: unknown, orderId?: number): OrderSummary {
  const row = object(value);
  if (!id(row.id) || (orderId !== undefined && row.id !== orderId) || !id(row.revision) || ![row.orderNumber, row.customerName, row.status, row.migrationMode, row.remainingQuantity].every(text)) throw new Error("销售订单身份或版本不完整");
  if (row.migrationMode === "live") units(row.remainingQuantity as string);
  return row as unknown as OrderSummary;
}
function checkedOrderDetail(value: unknown, orderId: number): OrderDetail {
  const row = object(value), order = object(row.order); checkedOrder(order, orderId);
  const options = object(row.options);
  if (typeof order.reservationReady !== "boolean" || !Array.isArray(order.lines) || !Array.isArray(row.stock) || !Array.isArray(options.warehouses)) throw new Error("销售库存数据不完整，不能办理预占");
  for (const entry of order.lines) {
    const line = object(entry);
    if (!id(line.id) || !(line.productId === null || id(line.productId)) || ![line.productName, line.productCode, line.unit, line.linkedProductName, line.linkedProductUnit, line.linkedProductStatus].every(text)) throw new Error("订单商品资料不完整");
    units(line.remainingQuantity as string); units(line.reservedQuantity as string);
  }
  for (const entry of row.stock) {
    const stock = object(entry);
    if (![stock.balanceId, stock.warehouseId, stock.productId].every(id) || !text(stock.batchNumber)) throw new Error("库存候选身份不完整");
    // Negative stock is not reservable, but should not hide an otherwise readable order.
    if (!text(stock.availableQuantity) || !/^-?\d{1,32}(?:\.\d{1,6})?$/.test(stock.availableQuantity)) throw new Error("库存数量格式无效");
  }
  for (const entry of options.warehouses) { const warehouse = object(entry); if (!id(warehouse.id) || !text(warehouse.name) || !text(warehouse.code) || typeof warehouse.batchManaged !== "boolean") throw new Error("仓库候选不完整"); }
  return row as unknown as OrderDetail;
}
function checkedOrderList(value: unknown, page: number): OrderList {
  const row = object(value);
  if (row.page !== page || row.pageSize !== 20 || !count(row.total) || !Array.isArray(row.orders) || row.orders.length > 20) throw new Error("销售订单候选分页不完整");
  row.orders.forEach(entry => checkedOrder(entry)); return row as unknown as OrderList;
}
function eligible(order: OrderSummary) { return order.migrationMode === "live" && ["stored", "completed"].includes(order.status); }
function lineCapacity(line: OrderLine) { const capacity = units(line.remainingQuantity) - units(line.reservedQuantity); return capacity > zero ? capacity : zero; }
function reserveLineAllowed(line: OrderLine) { return !!line.productId && line.linkedProductStatus === "active" && !!line.unit.trim() && line.unit === line.linkedProductUnit && lineCapacity(line) > zero; }
function available(stock: Stock) { return stock.availableQuantity.startsWith("-") ? zero : units(stock.availableQuantity); }
function checkedQuantity(value: string, maximum: bigint) {
  if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(value.trim())) throw new Error("数量须为正数，最多 12 位整数和 6 位小数");
  const quantity = units(value.trim()); if (quantity <= zero) throw new Error("数量须大于零"); if (quantity > maximum) throw new Error("本次数量超过当前可操作余量，请刷新核对");
  return reservationQuantityString(quantity);
}
function checkedMutation(value: unknown, payload: MutationPayload, context: MutationContext, actorId: number) {
  const row = object(value), order = checkedOrder(row.order, payload.id);
  if (typeof row.replayed !== "boolean" || order.revision !== payload.revision + 1) throw new Error("提交回执缺少正确版本，原操作仍待核对");
  const line = payload.lines[0], key = payload.action === "reserve_stock" ? "reservations" : "reservationEvents", proof = row[key];
  if (!Array.isArray(proof) || proof.length !== 1) throw new Error("提交回执缺少完整预占操作记录");
  const item = object(proof[0]);
  if (!id(item.id) || item.actorUserId !== actorId || item.requestId !== payload.requestId || item.reason !== payload.reason || !text(item.createdAt) || !Number.isFinite(new Date(item.createdAt).getTime()) || units(item.quantity as string) !== units(line.quantity)) throw new Error("提交回执与原请求不一致");
  if ("orderItemId" in line) {
    const original = context.detail.order.lines.find(entry => entry.id === line.orderItemId);
    const stock = context.detail.stock.find(entry => entry.productId === original?.productId && entry.warehouseId === payload.warehouseId && entry.batchNumber === line.batchNumber);
    if (!original || !stock || item.orderItemId !== line.orderItemId || item.productId !== original.productId || item.warehouseId !== payload.warehouseId || item.balanceId !== stock.balanceId || item.batchNumber !== line.batchNumber || item.unit !== original.linkedProductUnit) throw new Error("预占回执的商品、仓库或批次不一致");
  } else if (item.reservationId !== line.reservationId || item.eventType !== "release" || item.shipmentLineId !== null) throw new Error("释放回执指向错误预占或出库记录");
  return row;
}

/** Query identity hides stale data synchronously, including the render before the effect runs. */
function useRead<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>) {
  const loader = useRef(load); useLayoutEffect(() => { loader.current = load; }, [load]);
  const active = useRef({ key, live: false });
  useLayoutEffect(() => { const token = { key, live: true }; active.current = token; return () => { token.live = false; }; }, [key]);
  const [state, setState] = useState<{ key: string; data: T | null; error: string }>({ key: "", data: null, error: "" });
  useEffect(() => {
    if (key === null) return; const controller = new AbortController(); let live = true; const run = loader.current;
    void run(controller.signal).then(data => { if (live && !controller.signal.aborted) setState({ key, data, error: "" }); }).catch(error => { if (live && !controller.signal.aborted) setState({ key, data: null, error: message(error) }); });
    return () => { live = false; controller.abort(); };
  }, [key]);
  return { data: key !== null && state.key === key ? state.data : null, error: key !== null && state.key === key ? state.error : "", loading: key !== null && (state.key !== key || (!state.data && !state.error)), isCurrent: () => active.current.live && active.current.key === key && state.key === key && state.data !== null };
}
function ErrorBox({ children }: { children?: ReactNode }) { return children ? <div role="alert" className={styles.error}>{children}</div> : null; }
function Pager({ page, pageSize, total, busy = false, onPage, onSize }: { page: number; pageSize: number; total: number; busy?: boolean; onPage: (page: number) => void; onSize?: (size: number) => void }) {
  const [jump, setJump] = useState(""); const pages = Math.max(1, Math.ceil(total / pageSize));
  return <div className={styles.pager}><span>共 {total} 条</span>{onSize && <select aria-label="每页条数" disabled={busy} value={pageSize} onChange={event => onSize(Number(event.target.value))}>{[20, 50, 100].map(size => <option key={size} value={size}>{size} 条/页</option>)}</select>}<button type="button" disabled={busy || page <= 1} onClick={() => onPage(page - 1)}>上一页</button><span>{page} / {pages}</span><button type="button" disabled={busy || page >= pages} onClick={() => onPage(page + 1)}>下一页</button><label>跳至<input aria-label="跳转页码" inputMode="numeric" value={jump} disabled={busy} onChange={event => setJump(event.target.value)} /></label><button type="button" disabled={busy || !/^\d+$/.test(jump) || Number(jump) < 1 || Number(jump) > pages} onClick={() => { onPage(Number(jump)); setJump(""); }}>跳转</button></div>;
}
export default function SalesReservationsPage(props: SalesReservationsPageProps) {
  return <ReservationsWorkspace key={`${props.companyId}:${props.currentUserId}:${[...props.permissions].sort().join(",")}`} {...props} />;
}
type Dialog = { kind: "detail" | "release"; id: number } | { kind: "reserve"; id: number } | { kind: "pick" };
function ReservationsWorkspace({ companyId, currentUserId, permissions, selectedReservationId, selectedOrderId, targetRequestKey, onChanged, onOpenSource }: SalesReservationsPageProps) {
  const canRead = permissions.includes("orders.read") && permissions.includes("inventory.read"), canWrite = canRead && permissions.includes("inventory.write") && permissions.includes("inventory.approve");
  const [query, setQuery] = useState(""), [q, setQ] = useState(""), [status, setStatus] = useState<SalesReservationFilters["status"]>(""), [orderId, setOrderId] = useState<number | null>(selectedOrderId ?? null);
  const [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [refresh, setRefresh] = useState(0), [dialog, setDialog] = useState<Dialog | null>(null), [dialogBusy, setDialogBusy] = useState(false), [notice, setNotice] = useState("");
  const current = useRef<{ live: boolean; dialogBusy: boolean; dialog: Dialog | null }>({ live: false, dialogBusy: false, dialog: null }); useLayoutEffect(() => { current.current.dialogBusy = dialogBusy; current.current.dialog = dialog; }, [dialogBusy, dialog]);
  useLayoutEffect(() => { const state = current.current; state.live = true; return () => { state.live = false; }; }, []);
  const mutationBusy = useCallback((value: boolean) => { current.current.dialogBusy = value; if (current.current.live) setDialogBusy(value); }, []);
  const recovery = usePendingOperationRecovery({ companyId, userId: currentUserId, module: "sales_fulfillment" }, { onRecovered: async () => { if (!current.current.live) return; setRefresh(value => value + 1); await onChanged?.(); } });
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (current.current.dialogBusy || ["reserve", "release"].includes(current.current.dialog?.kind ?? "")) { setNotice("当前操作窗口尚未关闭，已保留原输入。完成或返回后，可重新打开目标记录。"); return; }
      if (selectedReservationId && id(selectedReservationId)) { setNotice(""); setDialog({ kind: "detail", id: selectedReservationId }); return; }
      if (selectedOrderId && id(selectedOrderId)) {
        setOrderId(selectedOrderId); setQuery(""); setQ(""); setStatus(""); setPage(1); setNotice("");
        if (current.current.dialog) notifyWorkspaceNavigation();
        setDialog(null);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [selectedOrderId, selectedReservationId, targetRequestKey]);
  const filters: SalesReservationFilters = { q, status, orderId, orderItemId: null, warehouseId: null, productId: null };
  const params = new URLSearchParams({ companyId: String(companyId), page: String(page), pageSize: String(pageSize), q, status }); if (orderId) params.set("orderId", String(orderId));
  const data = useRead(canRead ? `${params}:${refresh}` : null, async signal => checkedList(await readJson(`/api/sales-reservations?${params}`, { signal }), companyId, filters, page, pageSize));
  function open(next: Dialog) { if (!current.current.live || current.current.dialogBusy) return; if (["reserve", "release", "pick"].includes(next.kind) && (!canWrite || recovery.blocksNewOperation())) { setNotice("存在待确认操作或当前权限不足，请先核对提交结果"); return; } setNotice(""); setDialog(next); }
  function navigate(target: SalesReservationSourceTarget) { if (!current.current.live || current.current.dialogBusy || !onOpenSource) return; if (onOpenSource(target) === false) { setNotice("目标窗口当前无法打开，请保留此记录稍后再试"); return; } notifyWorkspaceNavigation(); setDialog(null); }
  if (!canRead) return <section className={styles.page}><ErrorBox>需要销售订单和库存查看权限，当前账号不能查看预占业务。</ErrorBox></section>;
  return <section className={styles.page}>
    <div className={styles.toolbar}><h2>销售库存预占</h2><div>{canWrite && <button type="button" className="primary-btn" disabled={dialogBusy || recovery.blocksNewOperation()} onClick={() => open(orderId ? { kind: "reserve", id: orderId } : { kind: "pick" })}><Plus size={15} />{orderId ? "为此订单预占" : "新增预占"}</button>}<button type="button" className="secondary-btn" disabled={dialogBusy} onClick={() => { if (!current.current.dialogBusy) setRefresh(value => value + 1); }}><RefreshCw size={14} />刷新</button></div></div>
    <p className={styles.note}>预占只锁定可用数量，不产生出入库或收付款。发货后消耗预占；退货不会重新开放原预占。</p>
    <PendingOperationRecoveryNotice recovery={recovery} busy={dialogBusy} onOpenTarget={target => { if (target.kind === "order") navigate({ module: "sales-fulfillment", id: target.id }); }} />
    <ErrorBox>{notice || data.error}</ErrorBox>
    <article className={styles.panel}><form className={styles.filters} onSubmit={event => { event.preventDefault(); setQ(query.trim()); setPage(1); }}><input aria-label="搜索预占" value={query} maxLength={120} placeholder="订单号、客户、商品、仓库或批次" onChange={event => setQuery(event.target.value)} /><select aria-label="预占状态" value={status} onChange={event => { setStatus(event.target.value as SalesReservationFilters["status"]); setPage(1); }}><option value="">全部状态</option>{statuses.map(value => <option key={value} value={value}>{SALES_RESERVATION_STATUS_LABELS[value]}</option>)}</select><button type="submit" className="secondary-btn"><Search size={14} />搜索</button>{orderId && <button type="button" className="secondary-btn" onClick={() => { setOrderId(null); setPage(1); }}>清除订单范围 #{orderId}</button>}</form>
      <ConfigurableDataTable<SalesReservation> customEntityType="reservation" tableId="sales-reservations.list" tableLabel="销售库存预占" rows={data.data?.rows ?? []} rowKey="id" loading={data.loading} empty={data.loading ? "正在读取预占记录…" : "暂无符合条件的预占记录"} columns={[
        { key: "id", label: "预占编号", defaultWidth: 110, requiredVisible: true, render: row => <button type="button" className={styles.link} onClick={() => open({ kind: "detail", id: row.id })}>#{row.id}</button> },
        { key: "order", label: "销售订单", defaultWidth: 175, render: row => row.orderNumber }, { key: "customer", label: "客户", defaultWidth: 180, render: row => row.customerName },
        { key: "product", label: "原商品 / 单位", defaultWidth: 220, render: row => <>{row.productCode} · {row.productName}<small>{row.unit}</small></> }, { key: "warehouse", label: "仓库 / 批次", defaultWidth: 180, render: row => <>{row.warehouseName}<small>{row.batchNumber || "无批次"}</small></> },
        { key: "quantity", label: "原始预占", defaultWidth: 125, render: row => row.quantity }, { key: "released", label: "已释放", defaultWidth: 125, render: row => row.releasedQuantity }, { key: "consumed", label: "已发货消耗", defaultWidth: 130, render: row => row.consumedQuantity }, { key: "remaining", label: "剩余预占", defaultWidth: 125, render: row => row.remainingQuantity },
        { key: "status", label: "状态", defaultWidth: 215, render: row => SALES_RESERVATION_STATUS_LABELS[row.status] }, { key: "created", label: "预占时间（北京时间）/ 操作人", defaultWidth: 220, render: row => <>{displayTime(row.createdAt)}<small>{row.createdBy}</small></> },
        { key: "actions", label: "操作", defaultWidth: 130, requiredVisible: true, allowFreeze: false, render: row => <div className={styles.actions}><button type="button" onClick={() => open({ kind: "detail", id: row.id })}>详情</button>{canWrite && units(row.remainingQuantity) > zero && <button type="button" disabled={recovery.blocksNewOperation()} onClick={() => open({ kind: "release", id: row.id })}>释放</button>}</div> },
      ]} /><Pager page={page} pageSize={pageSize} total={data.data?.total ?? 0} busy={data.loading} onPage={setPage} onSize={size => { setPageSize(size); setPage(1); }} /></article>
    {dialog?.kind === "pick" && <OrderPicker companyId={companyId} onClose={() => setDialog(null)} onChoose={value => open({ kind: "reserve", id: value })} />}
    {dialog?.kind === "detail" && <ReservationDetails key={dialog.id} companyId={companyId} reservationId={dialog.id} refresh={refresh} canWrite={canWrite && !recovery.blocksNewOperation()} onRelease={() => open({ kind: "release", id: dialog.id })} onClose={() => setDialog(null)} onOpenSource={onOpenSource ? navigate : undefined} />}
    {dialog && (dialog.kind === "reserve" || dialog.kind === "release") && <ReservationMutationDialog key={`${dialog.kind}:${dialog.id}`} companyId={companyId} actorId={currentUserId} mode={dialog.kind} sourceId={dialog.id} canWrite={canWrite} onBusy={mutationBusy} onClose={() => { if (!current.current.dialogBusy) setDialog(null); }} onSaved={async () => { if (!current.current.live) return; setRefresh(value => value + 1); await onChanged?.(); }} />}
  </section>;
}

function OrderPicker({ companyId, onChoose, onClose }: { companyId: number; onChoose: (id: number) => void; onClose: () => void }) {
  const [q, setQ] = useState(""), [query, setQuery] = useState(""), [page, setPage] = useState(1);
  const data = useRead(`${companyId}:${q}:${page}`, async signal => checkedOrderList(await readJson(`/api/sales-fulfillment?${new URLSearchParams({ companyId: String(companyId), q, page: String(page), pageSize: "20" })}`, { signal }), page));
  return <BusinessFormModal title="选择销售订单" busy={false} onClose={onClose} cardClassName={styles.modal}><form data-workspace-filter className={styles.filters} onSubmit={event => { event.preventDefault(); setQ(query.trim()); setPage(1); }}><input type="search" aria-label="搜索销售订单" value={query} maxLength={120} placeholder="订单号或客户" onChange={event => setQuery(event.target.value)} /><button type="submit">搜索</button></form><ErrorBox>{data.error}</ErrorBox><p className={styles.note}>只允许已审核的正常业务订单预占，历史归档订单不重放库存。</p><div className={styles.scroll}><table><thead><tr><th>订单号</th><th>客户</th><th>未发数量</th><th>操作</th></tr></thead><tbody>{data.data?.orders.map(order => <tr key={order.id}><td>{order.orderNumber}</td><td>{order.customerName}</td><td>{order.remainingQuantity}</td><td><button type="button" disabled={!eligible(order) || units(eligible(order) ? order.remainingQuantity : "0") === zero} onClick={() => { if (data.isCurrent()) onChoose(order.id); }}>{eligible(order) ? "选择并读取最新库存" : "不可预占"}</button></td></tr>)}</tbody></table></div>{data.loading && <p role="status">正在读取订单…</p>}<Pager page={page} pageSize={20} total={data.data?.total ?? 0} busy={data.loading} onPage={setPage} /></BusinessFormModal>;
}

function ReservationDetails({ companyId, reservationId, refresh, canWrite, onClose, onRelease, onOpenSource }: { companyId: number; reservationId: number; refresh: number; canWrite: boolean; onClose: () => void; onRelease: () => void; onOpenSource?: (target: SalesReservationSourceTarget) => void }) {
  const [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [reload, setReload] = useState(0);
  const header = useRead(`${companyId}:${reservationId}:${refresh}:${reload}`, async signal => checkedHeader(await readJson(`/api/sales-reservations?companyId=${companyId}&id=${reservationId}`, { signal }), companyId, reservationId));
  const events = useRead(header.data ? `${companyId}:${reservationId}:${refresh}:${reload}:${page}:${pageSize}` : null, async signal => checkedEvents(await readJson(`/api/sales-reservations?companyId=${companyId}&id=${reservationId}&section=events&page=${page}&pageSize=${pageSize}`, { signal }), companyId, reservationId, page, pageSize));
  const row = header.data?.reservation, matched = !!row && !!events.data && row.lastEventId === events.data.lastEventId && row.eventCount === events.data.total;
  return <BusinessFormModal title={`预占详情 #${reservationId}`} busy={false} onClose={onClose} cardClassName={styles.modal}>
    <ErrorBox>{header.error || events.error || (row && events.data && !matched ? "记录在读取期间发生了变化，请刷新后核对；未混用不同版本的累计数和明细。" : "")}</ErrorBox>
    <div className={styles.actions}><button type="button" className="secondary-btn" onClick={() => { setReload(value => value + 1); setPage(1); }}>刷新核对</button>{row && onOpenSource && <button type="button" className="secondary-btn" data-dialog-navigation onClick={() => { if (header.isCurrent()) onOpenSource({ module: "sales-fulfillment", id: row.orderId }); }}>查看来源销售订单</button>}{row && canWrite && units(row.remainingQuantity) > zero && <button type="button" className="primary-btn" onClick={() => { if (header.isCurrent()) onRelease(); }}>释放此笔预占</button>}</div>
    {header.loading && <p role="status">正在读取预占详情…</p>}{row && <><dl className={styles.summary}><div><dt>销售订单 / 行</dt><dd>{row.orderNumber} / {row.orderLineNumber}</dd></div><div><dt>原商品快照</dt><dd>{row.productCode} · {row.productName} / {row.unit}</dd></div><div><dt>当前商品资料</dt><dd>{row.currentProductName}（{row.currentProductStatus === "active" ? "启用" : "停用或不可用"}）</dd></div><div><dt>当前仓库 / 原批次</dt><dd>{row.warehouseName} / {row.batchNumber || "无批次"}</dd></div><div><dt>原始预占</dt><dd>{row.quantity}</dd></div><div><dt>已释放 / 已发货消耗</dt><dd>{row.releasedQuantity} / {row.consumedQuantity}</dd></div><div><dt>剩余预占</dt><dd>{row.remainingQuantity}</dd></div><div><dt>当前状态</dt><dd>{SALES_RESERVATION_STATUS_LABELS[row.status]}</dd></div><div><dt>预占人 / 时间（北京时间）</dt><dd>{row.createdBy} / {displayTime(row.createdAt)}</dd></div><div><dt>原因</dt><dd>{row.reason}</dd></div></dl><h3>释放与发货消耗记录</h3><p className={styles.note}>按操作时间排列，统一显示北京时间。累计数量为该条操作之后的值，不是本页小计；释放不会生成出库单。</p></>}
    <div className={styles.scroll}><table><thead><tr><th>操作时间（北京时间）/ 人</th><th>类型</th><th>本次数量</th><th>累计已释放</th><th>累计已消耗</th><th>操作后剩余</th><th>来源 / 原因</th></tr></thead><tbody>{matched && events.data!.events.map(event => <tr key={event.id}><td>{displayTime(event.createdAt)}<small>{event.createdBy}</small></td><td>{event.eventType === "consume" ? "发货消耗" : "主动释放"}</td><td>{event.quantity}</td><td>{event.releasedQuantityAfter}</td><td>{event.consumedQuantityAfter}</td><td>{event.remainingQuantityAfter}</td><td>{event.inventoryDocumentId && onOpenSource ? <button type="button" className={styles.link} data-dialog-navigation onClick={() => { if (header.isCurrent() && events.isCurrent()) onOpenSource({ module: "inventory-documents", id: event.inventoryDocumentId! }); }}>{event.documentNumber}</button> : event.documentNumber ?? "无出入库"}<small>{event.reason}</small></td></tr>)}</tbody></table></div>{events.loading && <p role="status">正在读取操作记录…</p>}{matched && events.data!.total === 0 && <p>尚无释放或发货消耗记录。</p>}<Pager page={page} pageSize={pageSize} total={matched ? events.data!.total : 0} busy={events.loading || !matched} onPage={setPage} onSize={size => { setPageSize(size); setPage(1); }} />
  </BusinessFormModal>;
}

function ReservationMutationDialog({ companyId, actorId, mode, sourceId, canWrite, onClose, onSaved, onBusy }: { companyId: number; actorId: number; mode: "reserve" | "release"; sourceId: number; canWrite: boolean; onClose: () => void; onSaved: () => void | Promise<void>; onBusy: (busy: boolean) => void }) {
  const [reload, setReload] = useState(0), [lineId, setLineId] = useState(""), [warehouseId, setWarehouseId] = useState(""), [balanceId, setBalanceId] = useState(""), [quantity, setQuantity] = useState(""), [reason, setReason] = useState(""), [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false), [uncertain, setUncertain] = useState(false), [error, setError] = useState(""), [result, setResult] = useState(""), [done, setDone] = useState(false), [pendingId, setPendingId] = useState<string | undefined>();
  type Pending = { payload: MutationPayload; context: MutationContext; signature: string; uncertain: boolean; form: HTMLFormElement };
  const pending = useRef<Pending | null>(null), flight = useRef<{ controller: AbortController } | null>(null), live = useRef(false), committed = useRef(false), refreshing = useRef(false);
  const context = useRead(`${companyId}:${sourceId}:${mode}:${reload}`, async signal => {
    const reservation = mode === "release" ? checkedHeader(await readJson(`/api/sales-reservations?companyId=${companyId}&id=${sourceId}`, { signal }), companyId, sourceId).reservation : undefined;
    const orderId = reservation?.orderId ?? sourceId;
    return { reservation, detail: checkedOrderDetail(await readJson(`/api/sales-fulfillment?companyId=${companyId}&id=${orderId}`, { signal }), orderId) };
  });
  const recovery = usePendingOperationRecovery({ userId: actorId, companyId, module: "sales_fulfillment" }, { onRecovered: async outcome => {
    if (!live.current || outcome.state === "unresolved" || pending.current?.payload.requestId !== outcome.requestId) return;
    const prior = pending.current; pending.current = null; committed.current = true; setDone(true); setPendingId(undefined); const oldFlight = flight.current; flight.current = null; oldFlight?.controller.abort(); refreshing.current = false;
    setBusy(false); setUncertain(false); onBusy(false); notifyWorkspaceFormSaved(prior.form); setError("");
    setResult(outcome.state === "committed" ? "服务器已确认原操作成功，未重复提交。" : "服务器已安全终止原请求，尚未执行的内容不会再登记。请关闭后重新读取最新库存。");
  } });
  const locked = busy || uncertain || !!recovery.busyRequestId;
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; flight.current?.controller.abort(); flight.current = null; }; }, []);
  useLayoutEffect(() => { onBusy(locked); return () => onBusy(false); }, [locked, onBusy]);
  const data = context.data, order = data?.detail.order, line = order?.lines.find(entry => String(entry.id) === lineId), stock = data?.detail.stock.find(entry => String(entry.balanceId) === balanceId && String(entry.warehouseId) === warehouseId && entry.productId === line?.productId);
  const max = mode === "release" ? data?.reservation ? units(data.reservation.remainingQuantity) : zero : line && stock ? (lineCapacity(line) < available(stock) ? lineCapacity(line) : available(stock)) : zero;
  const safeEdit = (edit: () => void) => { if (live.current && !flight.current && !refreshing.current && !pending.current?.uncertain && !committed.current && !recovery.busyRequestId) { edit(); setError(""); } };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!live.current || flight.current || refreshing.current || committed.current || !canWrite || recovery.blocksNewOperation(pending.current?.payload.requestId)) return;
    let attempt = pending.current;
    if (!attempt?.uncertain) {
      try {
        if (!data || context.loading) throw new Error("请先读取完整最新来源");
        if (!data.detail.order.reservationReady) throw new Error("服务器尚未完成预占功能升级，暂不能提交");
        if (mode === "reserve" && (!eligible(data.detail.order) || !line || !reserveLineAllowed(line) || !stock)) throw new Error("请选择有效的订单商品、仓库和实际库存批次");
        if (mode === "release" && (!data.reservation || data.reservation.orderId !== data.detail.order.id || units(data.reservation.remainingQuantity) <= zero)) throw new Error("当前预占已无可释放余量");
        const normalized = checkedQuantity(quantity, max), note = reason.trim();
        if (note.length < 4 || note.length > 500) throw new Error("操作原因须为 4–500 个字符");
        if (!confirmed) throw new Error(mode === "reserve" ? "请确认这次预占的订单、仓库和批次数量" : "请确认只释放预占，不撤销原订单或出库");
        const payload: MutationPayload = { ...(mode==="reserve"?businessFieldPayload(event.currentTarget):{}), companyId, action: mode === "reserve" ? "reserve_stock" : "release_stock", requestId: "", id: data.detail.order.id, revision: data.detail.order.revision, reason: note,
          ...(mode === "reserve" ? { warehouseId: stock!.warehouseId } : {}), lines: mode === "reserve" ? [{ orderItemId: line!.id, quantity: normalized, batchNumber: stock!.batchNumber }] : [{ reservationId: data.reservation!.id, quantity: normalized }] };
        const signature = JSON.stringify(payload);
        payload.requestId = attempt?.signature === signature ? attempt.payload.requestId : crypto.randomUUID();
        attempt = { payload, context: data, signature, uncertain: false, form: event.currentTarget };
      } catch (failure) { setError(message(failure)); return; }
    }
    if (!attempt || !recovery.begin({ requestId: attempt.payload.requestId, action: attempt.payload.action, sourceId: attempt.payload.id })) { setError("未能保存提交凭据或存在待确认操作，本次未发送业务请求。"); return; }
    pending.current = attempt; setPendingId(attempt.payload.requestId); const active = { controller: new AbortController() }; flight.current = active; onBusy(true); setBusy(true); setError("");
    try {
      const response = await readJson("/api/sales-fulfillment", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(attempt.payload), signal: AbortSignal.any([active.controller.signal, AbortSignal.timeout(30000)]) });
      if (!live.current || flight.current !== active || pending.current !== attempt) return;
      const receipt = checkedMutation(response, attempt.payload, attempt.context, actorId);
      committed.current = true; pending.current = null; setDone(true); setPendingId(undefined); setUncertain(false); notifyWorkspaceFormSaved(attempt.form);
      const cleaned = recovery.finish(attempt.payload.requestId, "verified_success");
      setResult(receipt.replayed ? "已核对此前提交成功，未重复登记。" : mode === "reserve" ? "预占已登记；库存实物数量未改变。" : "预占已释放；没有撤销原订单或出库。");
      if (!cleaned) setError("操作已成功，但本地凭据清理失败。请重新核对并清理凭据，不要重复提交。");
      refreshing.current = true;
      try { await onSaved(); } catch { if (live.current && flight.current === active) setError("操作已成功，但关联视图刷新失败，请关闭后刷新核对，不要重复提交。"); }
    } catch (failure) {
      if (!live.current || flight.current !== active || pending.current !== attempt) return;
      const definitive = failure instanceof RequestError && failure.status >= 400 && failure.status < 500 && ![408, 425, 429].includes(failure.status);
      attempt.uncertain = attempt.uncertain || !definitive;
      if (attempt.uncertain) { recovery.markUncertain(attempt.payload.requestId); setUncertain(true); setError(`${message(failure)}。结果尚未确认，原内容和请求编号已锁定；可重试原请求或查询、明确终止。`); }
      else { const cleared = recovery.finish(attempt.payload.requestId, "first_definitive_rejection"); setError(`${message(failure)}。本次已明确拒绝，请核对字段、权限或重新加载最新来源。${cleared ? "" : "本地凭据清理失败，请先完成核对。"}`); }
    } finally { if (live.current && flight.current === active) { flight.current = null; refreshing.current = false; setBusy(false); onBusy(!!pending.current?.uncertain); } }
  }
  function close() { if (!live.current || flight.current || refreshing.current || pending.current?.uncertain || recovery.busyRequestId) return; onClose(); }
  return <BusinessFormModal title={mode === "reserve" ? "新增销售库存预占" : "释放销售库存预占"} busy={locked} onClose={close} cardClassName={styles.modal}>
    <PendingOperationRecoveryNotice recovery={recovery} busy={busy} />
    <ErrorBox>{context.error || error}</ErrorBox>{result && <p className={styles.success} role="status">{result}</p>}{context.loading && <p role="status">正在读取最新订单版本和库存…</p>}
    {!done && <form noValidate onSubmit={submit}>
      <fieldset disabled={locked || context.loading || !canWrite || !data} className={styles.form}>
        <div className={styles.note}>订单：{order?.orderNumber ?? "读取中"} · 版本 {order?.revision ?? "—"}。数量以实际提交时服务器校验为准。</div>
        {mode==="reserve" && <BusinessFields companyId={companyId} entityType="reservation"/>}
        {mode === "reserve" ? <><label>订单商品行<select aria-label="订单商品行" value={lineId} onChange={event => safeEdit(() => { setLineId(event.target.value); setBalanceId(""); setQuantity(""); setConfirmed(false); })}><option value="">请选择订单商品</option>{order?.lines.map((entry, index) => <option key={entry.id} value={entry.id} disabled={!reserveLineAllowed(entry)}>{index + 1}. {entry.productCode} {entry.productName} / {entry.unit}{reserveLineAllowed(entry) ? ` · 可预占 ${reservationQuantityString(lineCapacity(entry))}` : " · 未关联、停用、单位不符或无余量"}</option>)}</select></label>
          <label>预占仓库<select aria-label="预占仓库" value={warehouseId} onChange={event => safeEdit(() => { setWarehouseId(event.target.value); setBalanceId(""); setQuantity(""); setConfirmed(false); })}><option value="">请选择仓库</option>{data?.detail.options.warehouses.map(warehouse => <option key={warehouse.id} value={warehouse.id}>{warehouse.code} · {warehouse.name}</option>)}</select></label>
          <label>实际库存批次<select aria-label="实际库存批次" value={balanceId} onChange={event => safeEdit(() => { setBalanceId(event.target.value); setQuantity(""); setConfirmed(false); })}><option value="">请选择实际库存</option>{data?.detail.stock.filter(entry => entry.productId === line?.productId && String(entry.warehouseId) === warehouseId).map(entry => <option key={entry.balanceId} value={entry.balanceId} disabled={available(entry) <= zero}>{entry.batchNumber || "无批次"} · 可用 {entry.availableQuantity}</option>)}</select></label>{line && <p className={styles.note}>当前商品：{line.linkedProductName} / {line.linkedProductUnit}；本订单行尚未发货 {line.remainingQuantity}，已预占 {line.reservedQuantity}。</p>}</> : <div className={styles.note}>原预占 #{data?.reservation?.id}：{data?.reservation?.productName} / {data?.reservation?.unit}；{data?.reservation?.warehouseName} / {data?.reservation?.batchNumber || "无批次"}。释放不撤单、不退货、不生成财务事件。</div>}
        <label>{mode === "reserve" ? "本次预占数量" : "本次释放数量"}<input aria-label="本次数量" inputMode="decimal" autoComplete="off" value={quantity} onChange={event => safeEdit(() => { setQuantity(event.target.value); setConfirmed(false); })} /><small>当前最多 {reservationQuantityString(max)}；最多 6 位小数。</small></label>
        <label>操作原因<textarea aria-label="操作原因" rows={3} minLength={4} maxLength={500} value={reason} onChange={event => safeEdit(() => { setReason(event.target.value); setConfirmed(false); })} /></label>
        <label className={styles.check}><input type="checkbox" aria-label="确认操作范围" checked={confirmed} onChange={event => safeEdit(() => setConfirmed(event.target.checked))} />{mode === "reserve" ? "确认锁定这笔销售订单的指定仓库、批次和数量，不做实物出库。" : "确认只释放上述预占余量，不取消销售订单，也不逆转已经完成的发货。"}</label>
      </fieldset>
      <div className={styles.footer}><button type="button" className="secondary-btn" disabled={locked} data-dialog-dismiss onClick={close}>返回</button>{!uncertain && <button type="button" className="secondary-btn" disabled={locked || context.loading} onClick={() => safeEdit(() => { pending.current = null; setPendingId(undefined); setReload(value => value + 1); setConfirmed(false); })}>重新加载最新来源</button>}<button type="submit" className="primary-btn" disabled={busy || !!recovery.busyRequestId || context.loading || !canWrite || recovery.blocksNewOperation(pendingId)}>{busy ? "正在提交并核对…" : uncertain ? "重试确认原请求" : mode === "reserve" ? "确认预占" : "确认释放"}</button></div>
    </form>}{done && <div className={styles.footer}><button type="button" className="primary-btn" disabled={busy} data-dialog-dismiss onClick={close}>完成并关闭</button></div>}
  </BusinessFormModal>;
}
