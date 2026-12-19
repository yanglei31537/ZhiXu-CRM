"use client";

import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { isStrictCalendarDate } from "../../lib/business-date";
import { INVENTORY_MOVEMENT_TYPES } from "../../lib/inventory-document-types";
import type { InventoryLedgerListing, InventoryLedgerMode, InventoryLedgerRow } from "../../lib/inventory-ledger-types";
import ConfigurableDataTable, { type TableColumn } from "./ConfigurableDataTable";
import styles from "./InventoryDocumentsPage.module.css";

type Props = { companyId: number; mode: InventoryLedgerMode; refreshToken: number; targetWarehouseId?: number; targetRequestKey?: number; onOpenInventoryDocument?: (id: number) => void };
type Filters = { q: string; batch: string; warehouseId: string; dateFrom: string; dateTo: string; type: string; stockState: string };
const EMPTY: Filters = { q: "", batch: "", warehouseId: "", dateFrom: "", dateTo: "", type: "", stockState: "all" };
function time(value?: string) { if (!value) return "—"; const date = new Date(value); return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(date) : value; }
export function inventoryLedgerColumns(mode: InventoryLedgerMode, onOpen?: (id: number) => void): TableColumn<InventoryLedgerRow>[] {
  const identity: TableColumn<InventoryLedgerRow>[] = [
    { key: "warehouse", label: "仓库", defaultWidth: 150, render: r => <>{r.warehouseName}<small className="block-small">{r.warehouseCode}</small></> },
    { key: "productCode", label: "商品编码", defaultWidth: 140, requiredVisible: true, render: r => r.productCode },
    { key: "productName", label: "商品名称（当前档案）", defaultWidth: 190, render: r => r.productName },
    { key: "batch", label: "批次", defaultWidth: 130, render: r => r.batchNumber || "—" },
    { key: "unit", label: "单位", defaultWidth: 80, render: r => r.unit || "—" },
  ];
  return mode === "balances" ? [...identity,
    { key: "quantity", label: "账面数量", defaultWidth: 140, render: r => r.quantityOnHand },
    { key: "reserved", label: "已预留数量", defaultWidth: 130, render: r => r.quantityReserved },
    { key: "available", label: "可用数量", defaultWidth: 140, render: r => r.availableQuantity },
    { key: "averageCost", label: "移动平均成本", defaultWidth: 150, render: r => r.averageCost },
    { key: "stockCost", label: "数量 × 平均成本", defaultWidth: 190, render: r => r.stockCost },
    { key: "updatedAt", label: "更新时间（北京时间）", defaultWidth: 190, render: r => time(r.updatedAt) },
  ] : [
    { key: "document", label: "原始库存单据", defaultWidth: 230, requiredVisible: true, render: r => onOpen && r.documentId ? <button type="button" className={styles.link} onClick={() => onOpen(r.documentId!)}>{r.documentNumber}</button> : r.documentNumber },
    { key: "date", label: "业务日期", defaultWidth: 125, render: r => r.businessDate },
    { key: "type", label: "流水类型", defaultWidth: 140, render: r => INVENTORY_MOVEMENT_TYPES[r.movementType ?? ""] || r.movementType },
    ...identity,
    { key: "delta", label: "数量变动", defaultWidth: 140, render: r => r.quantityDelta },
    { key: "cost", label: "单位成本", defaultWidth: 150, render: r => r.unitCost },
    { key: "costDelta", label: "库存成本变动", defaultWidth: 190, render: r => r.costDelta },
    { key: "actor", label: "操作人", defaultWidth: 120, render: r => r.actor },
    { key: "created", label: "记录时间（北京时间）", defaultWidth: 190, render: r => time(r.createdAt) },
  ];
}
function Ledger({ companyId, mode, refreshToken, targetWarehouseId, targetRequestKey, onOpenInventoryDocument }: Props) {
  const targetKey = Number.isSafeInteger(targetWarehouseId) && Number(targetWarehouseId) > 0 ? `${targetWarehouseId}:${targetRequestKey ?? ""}` : "";
  const initialFilters = () => targetKey ? { ...EMPTY, warehouseId: String(targetWarehouseId) } : EMPTY;
  const handledTarget = useRef(targetKey);
  const [filters, setFilters] = useState<Filters>(initialFilters), [applied, setApplied] = useState<Filters>(initialFilters), [filterError, setFilterError] = useState("");
  const [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [jump, setJump] = useState("1"), [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; data: InventoryLedgerListing } | null>(null), [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const query = new URLSearchParams({ companyId: String(companyId), mode, page: String(page), pageSize: String(pageSize), ...applied }).toString();
  const requestKey = `${query}|${refreshToken}|${reload}`, ready = loaded?.key === requestKey, error = failure?.key === requestKey ? failure.message : "", loading = !ready && !error;
  const data = ready ? loaded.data : null, warehouses = loaded?.data.warehouses ?? [], totalPages = data?.totalPages ?? 1;
  useEffect(() => {
    if (!targetKey || targetKey === handledTarget.current) return;
    handledTarget.current = targetKey;
    const next = { ...EMPTY, warehouseId: String(targetWarehouseId) };
    setFilters(next); setApplied(next); setFilterError(""); setPage(1); setJump("1"); setReload(value => value + 1);
  }, [targetKey, targetWarehouseId]);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/api/inventory-ledger?${query}`, { credentials: "same-origin", cache: "no-store", signal: controller.signal });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `库存查询失败（${response.status}）`);
        if (result.mode !== mode || !Array.isArray(result.rows) || !Array.isArray(result.warehouses) || !Number.isSafeInteger(result.total) || result.total < 0 || !Number.isSafeInteger(result.page) || result.page < 1 || result.pageSize !== pageSize || !Number.isSafeInteger(result.totalPages) || result.totalPages < 1) throw new Error("库存查询返回不完整，请刷新重试");
        if (controller.signal.aborted) return;
        setLoaded({ key: requestKey, data: result }); setFailure(null); setJump(String(result.page));
        if (result.page !== page) setPage(result.page);
      } catch (e) { if (!controller.signal.aborted) setFailure({ key: requestKey, message: e instanceof Error ? e.message : "库存查询失败" }); }
    })();
    return () => controller.abort();
  }, [query, requestKey, mode, page, pageSize]);
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if ((filters.dateFrom && !isStrictCalendarDate(filters.dateFrom)) || (filters.dateTo && !isStrictCalendarDate(filters.dateTo))) { setFilterError("请选择有效业务日期"); return; }
    if (filters.dateFrom && filters.dateTo && filters.dateFrom > filters.dateTo) { setFilterError("开始日期不能晚于结束日期"); return; }
    setFilterError(""); setApplied({ ...filters, q: filters.q.trim(), batch: filters.batch.trim() }); setPage(1); setReload(v => v + 1);
  }
  function change(key: keyof Filters, value: string) { setFilters(f => ({ ...f, [key]: value })); }
  function go() { const value = Number(jump); if (!/^\d+$/.test(jump) || !Number.isSafeInteger(value) || value < 1 || value > totalPages) { setFilterError(`请输入 1 到 ${totalPages} 之间的页码`); return; } setFilterError(""); setPage(value); }
  return <article className={`panel ${styles.page}`} aria-label={mode === "balances" ? "实时库存查询" : "完整库存流水查询"}>
    <form data-workspace-filter className={styles.toolbar} onSubmit={apply}>
      <input type="search" aria-label="库存关键词" maxLength={120} placeholder={mode === "balances" ? "商品当前编码 / 名称" : "库存单号 / 商品当前编码 / 名称"} value={filters.q} onChange={e => change("q", e.target.value)} />
      <input aria-label="库存批次" maxLength={100} placeholder="批次关键词" value={filters.batch} onChange={e => change("batch", e.target.value)} />
      <select aria-label="库存仓库" value={filters.warehouseId} onChange={e => change("warehouseId", e.target.value)}><option value="">全部仓库</option>{warehouses.map(w => <option key={w.id} value={w.id}>{w.code} · {w.name}{w.status === "active" ? "" : "（已停用）"}</option>)}</select>
      {mode === "movements" ? <><select aria-label="库存流水类型" value={filters.type} onChange={e => change("type", e.target.value)}><option value="">全部流水类型</option>{Object.entries(INVENTORY_MOVEMENT_TYPES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select><label>业务日期<input type="date" aria-label="库存开始日期" value={filters.dateFrom} onChange={e => change("dateFrom", e.target.value)} />至<input type="date" aria-label="库存结束日期" value={filters.dateTo} onChange={e => change("dateTo", e.target.value)} /></label></>
        : <select aria-label="库存数量状态" value={filters.stockState} onChange={e => change("stockState", e.target.value)}><option value="all">全部余额</option><option value="positive">有库存</option><option value="zero">零库存</option><option value="negative">负库存</option></select>}
      <button type="submit" className="primary-btn">查询</button><button type="button" className="secondary-btn" onClick={() => { setFilters(EMPTY); setApplied(EMPTY); setFilterError(""); setPage(1); setReload(v => v + 1); }}>重置</button><button type="button" className="secondary-btn" onClick={() => setReload(v => v + 1)}><RefreshCw size={16} />刷新</button>
    </form>
    {(filterError || error) && <p className={styles.error} role="alert">{filterError || error}</p>}
    <ConfigurableDataTable tableId={`inventory.${mode}`} customEntityType={mode === "movements" ? "inventory_document" : undefined} customDetailEntityType={mode === "movements" ? "inventory_document_line" : undefined} tableLabel={mode === "balances" ? "实时库存" : "完整库存流水"} columns={inventoryLedgerColumns(mode, onOpenInventoryDocument)} rows={data?.rows ?? []} rowKey="id" loading={loading} empty={error ? "查询未成功，请重试" : "没有符合条件的记录"} />
    <div className={styles.pager}><span>{data ? `共 ${data.total} 条` : loading ? "正在查询…" : "查询失败"}{mode === "movements" ? " · 按业务日期、流水ID倒序" : " · 当前余额，非历史余额"}</span><span className={styles.spacer} /><select aria-label="库存每页条数" value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setPage(1); }}>{[20, 50, 100].map(n => <option key={n} value={n}>{n} 条/页</option>)}</select><button type="button" className="icon-only" aria-label="库存上一页" disabled={!ready || page <= 1} onClick={() => setPage(v => v - 1)}><ChevronLeft size={16} /></button><span>{data ? `${data.page} / ${totalPages}` : "— / —"}</span><button type="button" className="icon-only" aria-label="库存下一页" disabled={!ready || page >= totalPages} onClick={() => setPage(v => v + 1)}><ChevronRight size={16} /></button><label>前往<input type="number" aria-label="库存跳转页码" min={1} max={totalPages} value={jump} onChange={e => setJump(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && ready) go(); }} />页</label><button type="button" className="secondary-btn" disabled={!ready} onClick={go}>跳转</button></div>
  </article>;
}
export default function InventoryLedgerTable(props: Props) { return <Ledger key={`${props.companyId}:${props.mode}`} {...props} />; }
