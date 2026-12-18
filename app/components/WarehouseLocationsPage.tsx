"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Plus, RefreshCw, Search } from "lucide-react";
import ConfigurableDataTable from "./ConfigurableDataTable";
import BusinessFormModal from "./BusinessFormModal";
import { notifyWorkspaceFormSaved, notifyWorkspaceNavigation } from "./ModalLayer";
import PendingOperationRecoveryNotice from "./PendingOperationRecoveryNotice";
import { usePendingOperationRecovery } from "./usePendingOperationRecovery";
import CustomFieldValuesEditor, { customValuesFromForm, useCustomFieldDefinitions } from "./CustomFieldValuesEditor";
import type { WarehouseLocation, WarehouseLocationVersion, WarehouseLocationWarehouse, WarehouseLocationFilters, WarehouseLocationsList, WarehouseLocationDetail, WarehouseLocationsHistory, WarehouseLocationWarehouses, WarehouseLocationParents } from "../../lib/warehouse-locations-types";
import styles from "./WarehouseLocationsPage.module.css";

export type WarehouseLocationsPageProps = {
  companyId: number; currentUserId: number; permissions: string[];
  targetId?: number | null; targetRequestKey?: number | string;
  onChanged?: () => void | Promise<void>;
  onOpenWarehouseInventory?: (target: { warehouseId: number }) => boolean | void;
};
type Row = Record<string, unknown>;
const id = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const text = (value: unknown): value is string => typeof value === "string";
const message = (value: unknown) => value instanceof Error ? value.message : "操作失败，请稍后核对";
const object = (value: unknown): Row => { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("服务器回执不完整，请刷新核对"); return value as Row; };
const KIND_LABELS = { zone: "库区", rack: "货架", bin: "货位" } as const;
type Kind = keyof typeof KIND_LABELS;
const STATUS_LABELS = { active: "启用", archived: "停用" } as const;
const formatTime = (value: string) => { const date = new Date(value); return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" }) : value; };
const displayCustomValue = (value: unknown) => value == null || value === "" || (Array.isArray(value) && value.length === 0) ? "—" : typeof value === "boolean" ? value ? "是" : "否" : Array.isArray(value) ? value.join("、") : String(value);
class RequestError extends Error {
  readonly status: number; readonly fieldErrors: Record<string, string>;
  constructor(message: string, status: number, fieldErrors: Record<string, string> = {}) { super(message); this.status = status; this.fieldErrors = fieldErrors; }
}
async function readJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  let body: unknown; try { body = await response.json(); } catch { throw new Error("服务器回执无法读取，尚不能确认是否已保存"); }
  if (!response.ok) { const error = object(body), fields = error.fieldErrors && typeof error.fieldErrors === "object" ? Object.fromEntries(Object.entries(error.fieldErrors).filter(([, value]) => text(value))) as Record<string, string> : {}; throw new RequestError(text(error.error) ? error.error : "请求失败，请核对权限和版本", response.status, fields); }
  return body;
}
function url(companyId: number, params: Record<string, string | number | boolean | null | undefined>) {
  const query = new URLSearchParams({ companyId: String(companyId) });
  for (const [key, value] of Object.entries(params)) if (value !== null && value !== undefined && value !== "") query.set(key, String(value));
  return `/api/warehouse-locations?${query}`;
}
function useRead<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>) {
  const loader = useRef(load), active = useRef({ key, live: false });
  useLayoutEffect(() => { loader.current = load; active.current = { key, live: true }; return () => { active.current.live = false; }; }, [key, load]);
  const [state, setState] = useState<{ key: string; data: T | null; error: string }>({ key: "", data: null, error: "" });
  useEffect(() => { if (key === null) return; const controller = new AbortController(); let live = true;
    void loader.current(controller.signal).then(data => { if (live && !controller.signal.aborted) setState({ key, data, error: "" }); }).catch(failure => { if (live && !controller.signal.aborted) setState({ key, data: null, error: message(failure) }); });
    return () => { live = false; controller.abort(); };
  }, [key]);
  return { data: key !== null && state.key === key ? state.data : null, error: key !== null && state.key === key ? state.error : "", loading: key !== null && (state.key !== key || (!state.data && !state.error)), isCurrent: () => active.current.live && active.current.key === key && state.key === key && state.data !== null };
}
function ErrorBox({ children }: { children?: ReactNode }) { return children ? <div role="alert" className={styles.error}>{children}</div> : null; }
function Pager({ page, pageSize, total, loading = false, onPage, onSize }: { page: number; pageSize: number; total: number; loading?: boolean; onPage: (page: number) => void; onSize?: (size: number) => void }) {
  const [jump, setJump] = useState(""); const pages = Math.max(1, Math.ceil(total / pageSize));
  return <div className={styles.pager}><span>共 {total} 条</span>{onSize && <select aria-label="每页条数" disabled={loading} value={pageSize} onChange={event => onSize(Number(event.target.value))}>{[20, 50, 100].map(size => <option key={size} value={size}>{size} 条/页</option>)}</select>}<button type="button" disabled={loading || page <= 1} onClick={() => onPage(page - 1)}>上一页</button><span>{page} / {pages}</span><button type="button" disabled={loading || page >= pages} onClick={() => onPage(page + 1)}>下一页</button><label>跳至<input aria-label="跳转页码" value={jump} inputMode="numeric" disabled={loading} onChange={event => setJump(event.target.value)} /></label><button type="button" disabled={loading || !/^\d+$/.test(jump) || Number(jump) < 1 || Number(jump) > pages} onClick={() => { onPage(Number(jump)); setJump(""); }}>跳转</button></div>;
}
const emptyFilters = (): WarehouseLocationFilters => ({ q: "", status: "", kind: "", warehouseId: null, parentId: null, includeDescendants: false });
function checkedLocation(value: unknown, companyId: number): WarehouseLocation {
  const row = object(value);
  if (row.companyId !== companyId || ![row.id, row.warehouseId, row.revision, row.createdByUserId, row.updatedByUserId].every(id)
    || !(row.parentId === null || id(row.parentId)) || !Object.hasOwn(KIND_LABELS, String(row.kind)) || !Object.hasOwn(STATUS_LABELS, String(row.status)) || !Object.hasOwn(STATUS_LABELS, String(row.warehouseStatus))
    || ![row.code, row.name, row.warehouseCode, row.warehouseName, row.notes, row.createdBy, row.updatedBy, row.createdAt, row.updatedAt].every(text)
    || !count(row.sortOrder) || !count(row.directChildCount) || row.hasChildren !== (Number(row.directChildCount) > 0) || typeof row.effectiveActive !== "boolean"
    || !Array.isArray(row.path) || row.path.length < 1 || row.path.length > 3) throw new Error("位置身份、版本或层级回执不完整");
  object(row.customValues);
  const path = row.path.map(object);
  if (path.some(node => !id(node.id) || !text(node.code) || !text(node.name) || !Object.hasOwn(KIND_LABELS, String(node.kind))) || new Set(path.map(node => node.id)).size !== path.length
    || path.at(-1)?.id !== row.id || path.at(-1)?.kind !== row.kind || path.at(-1)?.code !== row.code || path.at(-1)?.name !== row.name
    || row.parentId !== (path.length > 1 ? path[path.length - 2].id : null)) throw new Error("位置路径与当前记录不一致");
  if (path.some((node, index) => (node.kind === "zone" && index !== 0) || (node.kind === "rack" && (index !== 1 || path[0].kind !== "zone")) || (node.kind === "bin" && index !== path.length - 1))) throw new Error("位置路径不符合库区、货架、货位层级");
  return row as unknown as WarehouseLocation;
}
function checkedBasis(row: Row, companyId: number, mode: string) { if (row.companyId !== companyId || row.mode !== mode || row.basis !== "location_master_data_only") throw new Error("位置查询范围不一致，未显示其它公司的资料"); }
function checkedPage(row: Row, companyId: number, mode: string, filters: WarehouseLocationFilters, page: number, pageSize: number) {
  checkedBasis(row, companyId, mode); const returned = object(row.filters);
  if (row.page !== page || row.pageSize !== pageSize || !count(row.total) || !Array.isArray(row.rows) || row.rows.length !== Math.min(pageSize, Math.max(0, row.total - (page - 1) * pageSize))
    || Object.entries(filters).some(([key, value]) => returned[key] !== value) || new Set(row.rows.map(value => object(value).id)).size !== row.rows.length) throw new Error("位置列表筛选或分页回执不一致");
}
function checkedList(value: unknown, companyId: number, mode: "list" | "children", filters: WarehouseLocationFilters, page: number, pageSize: number): WarehouseLocationsList {
  const row = object(value); checkedPage(row, companyId, mode, filters, page, pageSize); const rows = (row.rows as unknown[]).map(value => checkedLocation(value, companyId));
  if (rows.some(item => (filters.warehouseId !== null && item.warehouseId !== filters.warehouseId) || (filters.status && item.status !== filters.status) || (filters.kind && item.kind !== filters.kind)
    || (filters.parentId !== null && !filters.includeDescendants && item.parentId !== (filters.parentId || null))
    || (filters.parentId && filters.includeDescendants && !item.path.slice(0, -1).some(parent => parent.id === filters.parentId)))) throw new Error("位置列表包含范围之外的记录");
  return { ...row, rows } as WarehouseLocationsList;
}
function checkedDetail(value: unknown, companyId: number, locationId: number): WarehouseLocationDetail {
  const row = object(value); checkedBasis(row, companyId, "detail"); const location = checkedLocation(row.location, companyId); if (location.id !== locationId) throw new Error("位置详情与目标记录不一致"); return { ...row, location } as WarehouseLocationDetail;
}
function checkedWarehouses(value: unknown, companyId: number, filters: WarehouseLocationFilters, page: number, pageSize = 20): WarehouseLocationWarehouses {
  const row = object(value); checkedPage(row, companyId, "warehouses", filters, page, pageSize);
  for (const value of row.rows as unknown[]) { const item = object(value); if (!id(item.id) || !text(item.code) || !text(item.name) || !Object.hasOwn(STATUS_LABELS, String(item.status)) || item.selectable !== (item.status === "active") || (filters.status && item.status !== filters.status)) throw new Error("仓库候选回执不完整"); }
  return row as unknown as WarehouseLocationWarehouses;
}
function checkedParents(value: unknown, companyId: number, filters: WarehouseLocationFilters, page: number): WarehouseLocationParents {
  const row = object(value); checkedPage(row, companyId, "parents", filters, page, 20);
  if (typeof row.rootAllowed !== "boolean" || (row.rootAllowed && filters.kind === "rack")) throw new Error("位置根层级规则不一致");
  for (const value of row.rows as unknown[]) { const item = checkedLocation(value, companyId), candidate = object(value); if (item.warehouseId !== filters.warehouseId || typeof candidate.selectable !== "boolean" || (candidate.selectable && !item.effectiveActive) || filters.kind === "zone" || (filters.kind === "rack" ? item.kind !== "zone" : !["zone", "rack"].includes(item.kind))) throw new Error("上级位置候选范围不一致"); }
  return row as unknown as WarehouseLocationParents;
}
function checkedHistory(value: unknown, companyId: number, locationId: number, page: number, pageSize: number): WarehouseLocationsHistory {
  const row = object(value); checkedPage(row, companyId, "history", emptyFilters(), page, pageSize);
  if (row.locationId !== locationId || !id(row.currentRevision)) throw new Error("位置版本记录身份不一致");
  const revisions = new Set<number>();
  for (const value of row.rows as unknown[]) { const version = object(value), snapshot = checkedLocation(version.snapshot, companyId); if (!id(version.id) || version.locationId !== locationId || !id(version.revision) || version.revision > Number(row.currentRevision) || snapshot.id !== locationId || snapshot.revision !== version.revision || !id(version.actorUserId) || ![version.reason, version.actorDisplayName, version.createdAt, version.requestId].every(text) || !["create", "update", "archive", "restore"].includes(String(version.action)) || revisions.has(version.revision)) throw new Error("位置历史快照或版本不一致"); revisions.add(version.revision); }
  return row as unknown as WarehouseLocationsHistory;
}
type Selection = { warehouseId: number; label: string; node: WarehouseLocation | null; warehouse?: WarehouseLocationWarehouse } | null;
type Action = "create" | "update" | "archive" | "restore";
type Dialog = { kind: "detail"; id: number } | { kind: Action; location?: WarehouseLocation; initial: Selection };
export default function WarehouseLocationsPage(props: WarehouseLocationsPageProps) { return <LocationsWorkspace key={`${props.companyId}:${props.currentUserId}:${[...props.permissions].sort().join(",")}`} {...props} />; }
function LocationsWorkspace({ companyId, currentUserId, permissions, targetId, targetRequestKey, onChanged, onOpenWarehouseInventory }: WarehouseLocationsPageProps) {
  const canRead = permissions.includes("inventory.read"), canWrite = canRead && permissions.includes("inventory.write"), canApprove = canWrite && permissions.includes("inventory.approve");
  const customFields = useCustomFieldDefinitions(companyId, "warehouse_location", canRead);
  const [selection, setSelection] = useState<Selection>(null), [query, setQuery] = useState(""), [q, setQ] = useState(""), [status, setStatus] = useState<WarehouseLocationFilters["status"]>(""), [kind, setKind] = useState<WarehouseLocationFilters["kind"]>("");
  const [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [refresh, setRefresh] = useState(0), [dialog, setDialog] = useState<Dialog | null>(null), [notice, setNotice] = useState(""), [dialogBusy, setDialogBusy] = useState(false);
  const current = useRef({ live: false, dialog, busy: dialogBusy });
  useLayoutEffect(() => { current.current.dialog = dialog; current.current.busy = dialogBusy; }, [dialog, dialogBusy]);
  useLayoutEffect(() => { const state = current.current; state.live = true; return () => { state.live = false; }; }, []);
  const mutationBusy = useCallback((busy: boolean) => { current.current.busy = busy; if (current.current.live) setDialogBusy(busy); }, []);
  const recovery = usePendingOperationRecovery({ companyId, userId: currentUserId, module: "warehouse_locations" }, { onRecovered: async () => { if (current.current.live) { setRefresh(value => value + 1); await onChanged?.(); } } });
  useEffect(() => { if (!id(targetId) || !canRead) return; const timer = window.setTimeout(() => { if (current.current.busy || (current.current.dialog && current.current.dialog.kind !== "detail")) { setNotice("当前操作尚未关闭，已保留输入。完成后可重新打开目标位置。"); return; } setDialog({ kind: "detail", id: targetId }); }, 0); return () => window.clearTimeout(timer); }, [targetId, targetRequestKey, canRead]);
  const filters: WarehouseLocationFilters = { q, status, kind, warehouseId: selection?.warehouseId ?? null, parentId: selection ? selection.node?.id ?? 0 : null, includeDescendants: !!selection };
  const endpoint = url(companyId, { mode: "list", page, pageSize, q, status, kind, warehouseId: filters.warehouseId, parentId: filters.parentId, includeDescendants: selection ? 1 : undefined });
  const list = useRead(canRead ? `${endpoint}:${refresh}` : null, async signal => checkedList(await readJson(endpoint, { signal }), companyId, "list", filters, page, pageSize));
  const safeAction = (action: () => void) => { if (current.current.live && !current.current.busy) action(); };
  const openDetail = (row: WarehouseLocation) => safeAction(() => { if (list.isCurrent() && list.data?.rows.some(item => item.id === row.id && item.revision === row.revision)) setDialog({ kind: "detail", id: row.id }); });
  async function saved() { if (!current.current.live) return; setRefresh(value => value + 1); await onChanged?.(); }
  if (!canRead) return <div className={styles.page}><ErrorBox>没有查看仓储位置档案的权限。</ErrorBox><PendingOperationRecoveryNotice recovery={recovery} /></div>;
  return <div className={styles.page}>
    <header className={styles.heading}><div><h2>仓储位置档案</h2><p>仅管理库区、货架与货位资料；库存仍按仓库、商品和批次核算。</p></div><div className={styles.actions}>{canWrite && <button className="primary-btn" disabled={dialogBusy || recovery.blocksNewOperation()} onClick={() => safeAction(() => setDialog({ kind: "create", initial: selection }))}><Plus size={15} />新增位置</button>}<button className="secondary-btn" disabled={dialogBusy} onClick={() => safeAction(() => { customFields.retry(); setRefresh(value => value + 1); })}><RefreshCw size={15} />刷新</button></div></header>
    <PendingOperationRecoveryNotice recovery={recovery} busy={dialogBusy} onOpenTarget={target => { if (target.kind === "warehouse_location") safeAction(() => setDialog({ kind: "detail", id: target.id })); }} />
    {notice && <p role="status" className={styles.notice}>{notice}</p>}
    <div className={styles.layout}><WarehouseTree key={`${companyId}:${refresh}`} companyId={companyId} selected={selection} onSelect={value => safeAction(() => { setSelection(value); setPage(1); })} /><section className={styles.content}>
      <form className={styles.toolbar} data-workspace-filter onSubmit={event => { event.preventDefault(); safeAction(() => { setQ(query.trim()); setPage(1); }); }}><label className={styles.search}>搜索位置<input aria-label="搜索位置" maxLength={120} value={query} onChange={event => setQuery(event.target.value)} placeholder="编码、名称、备注" /></label><label>状态<select aria-label="位置状态" value={status} onChange={event => safeAction(() => { setStatus(event.target.value as typeof status); setPage(1); })}><option value="">全部状态</option><option value="active">启用</option><option value="archived">停用</option></select></label><label>类型<select aria-label="位置类型筛选" value={kind} onChange={event => safeAction(() => { setKind(event.target.value as typeof kind); setPage(1); })}><option value="">全部类型</option>{Object.entries(KIND_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><button className="secondary-btn" type="submit"><Search size={14} />搜索</button><span className={styles.hint}>{selection ? `${selection.label}（下级所有位置）` : "所有仓库"}</span></form>
      {selection?.node && <div className={styles.toolbar}><span className={styles.hint}>所选：{selection.node.code} · {selection.node.name}。下表仅列出下级位置。</span><button className={styles.link} onClick={() => safeAction(() => setDialog({ kind: "detail", id: selection.node!.id }))}>查看所选位置</button></div>}
      <ErrorBox>{list.error}</ErrorBox>{list.error && <button className="button-link" type="button" onClick={() => { setPage(1); setRefresh(value => value + 1); }}>返回第一页重新读取</button>}
      {customFields.loading && <p className={styles.hint} role="status">正在加载自定义列…</p>}{customFields.error && <div role="alert" className={styles.error}>自定义列加载失败：{customFields.error} <button type="button" className="button-link" onClick={() => safeAction(customFields.retry)}>重新加载自定义列</button></div>}
      <ConfigurableDataTable tableId="warehouse-locations.list" tableLabel="仓储位置档案" rows={list.data?.rows ?? []} rowKey="id" loading={list.loading} columns={[
        { key: "code", label: "位置编码", defaultWidth: 145, requiredVisible: true, render: row => <button className={styles.link} onClick={() => openDetail(row)}>{row.code}</button> },
        { key: "name", label: "名称", defaultWidth: 170, render: row => row.name }, { key: "kind", label: "类型", defaultWidth: 90, render: row => KIND_LABELS[row.kind] },
        { key: "warehouse", label: "所属仓库", defaultWidth: 170, render: row => `${row.warehouseCode} · ${row.warehouseName}` }, { key: "path", label: "完整位置路径", defaultWidth: 260, render: row => row.path.map(node => `${node.code} ${node.name}`).join(" / ") },
        { key: "status", label: "状态", defaultWidth: 100, render: row => <span className={styles.status} data-status={row.status}>{STATUS_LABELS[row.status]}</span> }, { key: "effectiveActive", label: "层级可用", defaultWidth: 145, render: row => row.effectiveActive ? "可用" : "自身或上级已停用" },
        { key: "children", label: "直接下级数", defaultWidth: 105, render: row => row.directChildCount }, { key: "revision", label: "版本", defaultWidth: 75, render: row => `V${row.revision}` }, { key: "updatedAt", label: "修改时间（北京时间）", defaultWidth: 190, render: row => formatTime(row.updatedAt) },
        ...customFields.fields.map(field => ({ key: `custom:${field.fieldKey}`, label: field.label, defaultWidth: 180, render: (row: WarehouseLocation) => displayCustomValue(row.customValues[field.fieldKey]) })),
        { key: "action", label: "操作", defaultWidth: 90, requiredVisible: true, allowFreeze: false, render: row => <button className={styles.link} onClick={() => openDetail(row)}>查看</button> },
      ]} />
      <Pager page={page} pageSize={pageSize} total={list.data?.total ?? 0} loading={list.loading} onPage={setPage} onSize={size => { setPageSize(size); setPage(1); }} />
    </section></div>
    {dialog?.kind === "detail" && <LocationDetails key={dialog.id} companyId={companyId} locationId={dialog.id} canWrite={canWrite} canApprove={canApprove} onClose={() => setDialog(null)} onEdit={(action, location) => setDialog({ kind: action, location, initial: selection })} onOpenWarehouseInventory={onOpenWarehouseInventory} />}
    {dialog && dialog.kind !== "detail" && <LocationMutationForm key={`${dialog.kind}:${dialog.location?.id ?? "new"}:${dialog.location?.revision ?? 0}`} companyId={companyId} actorId={currentUserId} action={dialog.kind} location={dialog.location} initial={dialog.initial} canWrite={dialog.kind === "archive" || dialog.kind === "restore" ? canApprove : canWrite} onClose={() => { if (!current.current.busy) setDialog(null); }} onBusy={mutationBusy} onSaved={saved} />}
  </div>;
}
function TreePager({ page, total, loading, onPage }: { page: number; total: number; loading: boolean; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / 20));
  return <div className={styles.treePager}><span>共 {total} 项 · {page}/{pages}</span><button type="button" disabled={loading || page <= 1} onClick={() => onPage(page - 1)}>上页</button><button type="button" disabled={loading || page >= pages} onClick={() => onPage(page + 1)}>下页</button></div>;
}
function WarehouseTree({ companyId, selected, onSelect }: { companyId: number; selected: Selection; onSelect: (value: Selection) => void }) {
  const [query, setQuery] = useState(""), [q, setQ] = useState(""), [page, setPage] = useState(1), [expanded, setExpanded] = useState<number[]>([]), [reload, setReload] = useState(0);
  const filters = { ...emptyFilters(), q }, endpoint = url(companyId, { mode: "warehouses", page, pageSize: 20, q });
  const read = useRead(`${endpoint}:${reload}`, async signal => checkedWarehouses(await readJson(endpoint, { signal }), companyId, filters, page));
  const current = useRef({ onSelect }); useLayoutEffect(() => { current.current = { onSelect }; }, [onSelect]);
  const select = (warehouse: WarehouseLocationWarehouse) => { if (read.isCurrent() && read.data?.rows.some(item => item.id === warehouse.id)) current.current.onSelect({ warehouseId: warehouse.id, label: warehouse.name, node: null, warehouse }); };
  return <aside className={styles.tree} aria-label="仓库位置树"><form className={styles.treeHeader} data-workspace-filter onSubmit={event => { event.preventDefault(); setQ(query.trim()); setPage(1); }}><strong>仓库与位置</strong><input aria-label="搜索树中的仓库" value={query} maxLength={120} onChange={event => setQuery(event.target.value)} placeholder="搜索所有仓库" /><button className="secondary-btn" type="submit">查找仓库</button></form><button className={styles.link} onClick={() => current.current.onSelect(null)}>全部仓库</button>
    <ErrorBox>{read.error}</ErrorBox>{read.error && <button className={styles.link} onClick={() => { setPage(1); setReload(value => value + 1); }}>重新读取仓库</button>}{read.loading && <p className={styles.hint} role="status">加载仓库…</p>}
    <ul className={styles.treeList}>{read.data?.rows.map(warehouse => <li key={warehouse.id}><div className={styles.treeRow} data-selected={selected?.warehouseId === warehouse.id && !selected.node}><button type="button" aria-label={`${expanded.includes(warehouse.id) ? "收起" : "展开"}仓库${warehouse.name}`} aria-expanded={expanded.includes(warehouse.id)} onClick={() => { if (read.isCurrent()) setExpanded(rows => rows.includes(warehouse.id) ? rows.filter(id => id !== warehouse.id) : [...rows, warehouse.id]); }}>{expanded.includes(warehouse.id) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button><button onClick={() => select(warehouse)}>{warehouse.code} · {warehouse.name}{warehouse.status === "archived" ? "（停用）" : ""}</button></div>{expanded.includes(warehouse.id) && <LocationTreeBranch companyId={companyId} warehouse={warehouse} parentId={0} selected={selected} onSelect={onSelect} />}</li>)}</ul>
    {read.data && <TreePager page={page} total={read.data.total} loading={read.loading} onPage={setPage} />}
  </aside>;
}
function LocationTreeBranch({ companyId, warehouse, parentId, selected, onSelect }: { companyId: number; warehouse: WarehouseLocationWarehouse; parentId: number; selected: Selection; onSelect: (value: Selection) => void }) {
  const [page, setPage] = useState(1), [expanded, setExpanded] = useState<number[]>([]), [reload, setReload] = useState(0);
  const filters = { ...emptyFilters(), warehouseId: warehouse.id, parentId }, endpoint = url(companyId, { mode: "children", warehouseId: warehouse.id, parentId, page, pageSize: 20 });
  const read = useRead(`${endpoint}:${reload}`, async signal => checkedList(await readJson(endpoint, { signal }), companyId, "children", filters, page, 20));
  const current = useRef({ onSelect }); useLayoutEffect(() => { current.current = { onSelect }; }, [onSelect]);
  const select = (node: WarehouseLocation) => { if (read.isCurrent() && read.data?.rows.some(row => row.id === node.id && row.revision === node.revision)) current.current.onSelect({ warehouseId: warehouse.id, label: node.path.map(row => row.name).join(" / "), node, warehouse }); };
  return <ul className={styles.treeList}>{read.loading && <li className={styles.hint} role="status">加载下级…</li>}{read.error && <li><ErrorBox>{read.error}</ErrorBox><button type="button" className={styles.link} onClick={() => { setPage(1); setReload(value => value + 1); }}>重读下级</button></li>}{read.data?.rows.map(node => <li key={node.id}><div className={styles.treeRow} data-selected={selected?.node?.id === node.id}><button type="button" disabled={!node.hasChildren} aria-label={`${expanded.includes(node.id) ? "收起" : "展开"}${node.name}`} aria-expanded={expanded.includes(node.id)} onClick={() => { if (read.isCurrent()) setExpanded(rows => rows.includes(node.id) ? rows.filter(id => id !== node.id) : [...rows, node.id]); }}>{node.hasChildren ? expanded.includes(node.id) ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : "·"}</button><button onClick={() => select(node)}>{KIND_LABELS[node.kind]} · {node.name}{node.status === "archived" ? "（停用）" : ""}</button></div>{expanded.includes(node.id) && node.hasChildren && <LocationTreeBranch companyId={companyId} warehouse={warehouse} parentId={node.id} selected={selected} onSelect={onSelect} />}</li>)}{read.data && <li>{read.data.total === 0 ? <p className={styles.hint}>暂无下级位置</p> : <TreePager page={page} total={read.data.total} loading={read.loading} onPage={setPage} />}</li>}</ul>;
}
function LocationSummary({ location }: { location: WarehouseLocation }) {
  const fields = useCustomFieldDefinitions(location.companyId, "warehouse_location");
  return <><dl className={styles.details}>{[
    ["位置编码", location.code], ["名称", location.name], ["类型", KIND_LABELS[location.kind]], ["仓库", `${location.warehouseCode} · ${location.warehouseName}`], ["位置路径", location.path.map(node => `${node.code} ${node.name}`).join(" / ")], ["状态", STATUS_LABELS[location.status]], ["层级可用", location.effectiveActive ? "可用" : "自身、仓库或上级已停用"], ["排序值", location.sortOrder], ["直接下级数（非库存数）", location.directChildCount], ["版本", `V${location.revision}`], ["最后修改人", location.updatedBy], ["修改时间（北京时间）", formatTime(location.updatedAt)], ["备注", location.notes || "—"],
  ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>{Object.keys(location.customValues).length > 0 && <section className={styles.section}><h3>自定义字段</h3><dl className={styles.customValues}>{Object.entries(location.customValues).map(([key, value]) => <div key={key}><dt>{fields.fields.find(field => field.fieldKey === key)?.label ?? key}</dt><dd>{displayCustomValue(value)}</dd></div>)}</dl></section>}</>;
}
const actionLabels: Record<Action, string> = { create: "新增", update: "修改", archive: "停用", restore: "启用" };
function LocationDetails({ companyId, locationId, canWrite, canApprove, onClose, onEdit, onOpenWarehouseInventory }: { companyId: number; locationId: number; canWrite: boolean; canApprove: boolean; onClose: () => void; onEdit: (action: Exclude<Action, "create">, location: WarehouseLocation) => void; onOpenWarehouseInventory?: WarehouseLocationsPageProps["onOpenWarehouseInventory"] }) {
  const [reload, setReload] = useState(0), [historyPage, setHistoryPage] = useState(1), [historySize, setHistorySize] = useState(20), [snapshot, setSnapshot] = useState<WarehouseLocationVersion | null>(null);
  const detailUrl = url(companyId, { mode: "detail", id: locationId }), historyUrl = url(companyId, { mode: "history", id: locationId, page: historyPage, pageSize: historySize });
  const read = useRead(`${detailUrl}:${reload}`, async signal => checkedDetail(await readJson(detailUrl, { signal }), companyId, locationId));
  const history = useRead(read.data ? `${historyUrl}:${reload}` : null, async signal => checkedHistory(await readJson(historyUrl, { signal }), companyId, locationId, historyPage, historySize));
  const current = useRef({ onClose, onEdit, onOpenWarehouseInventory }); useLayoutEffect(() => { current.current = { onClose, onEdit, onOpenWarehouseInventory }; }, [onClose, onEdit, onOpenWarehouseInventory]);
  const location = read.data?.location;
  function act(action: Exclude<Action, "create">) { if (read.isCurrent() && location && canWrite && (!(action === "archive" || action === "restore") || canApprove)) current.current.onEdit(action, location); }
  function openInventory() { if (!read.isCurrent() || !location || !current.current.onOpenWarehouseInventory) return; if (current.current.onOpenWarehouseInventory({ warehouseId: location.warehouseId }) === false) return; notifyWorkspaceNavigation(); current.current.onClose(); }
  return <BusinessFormModal title={snapshot ? `位置历史 · V${snapshot.revision}` : "位置档案详情"} busy={false} onClose={onClose} cardClassName={styles.modal}>
    <ErrorBox>{read.error}</ErrorBox>{read.loading && <p role="status">正在读取位置档案…</p>}
    <div className={styles.actions}><button className="secondary-btn" type="button" onClick={() => { setSnapshot(null); setHistoryPage(1); setReload(value => value + 1); }}>刷新当前档案</button>{snapshot && <button className="secondary-btn" type="button" onClick={() => setSnapshot(null)}>返回当前版本</button>}{location && !snapshot && <>{canWrite && <button className="secondary-btn" type="button" onClick={() => act("update")}>编辑档案</button>}{canApprove && <button className="secondary-btn" type="button" onClick={() => act(location.status === "active" ? "archive" : "restore")}>{location.status === "active" ? "停用位置" : "启用位置"}</button>}{onOpenWarehouseInventory && <button className="secondary-btn" type="button" data-dialog-navigation onClick={openInventory}>查看所属仓库库存</button>}</>}</div>
    {snapshot && <p className={styles.notice}>不可变历史快照 · {actionLabels[snapshot.action]} · {snapshot.actorDisplayName} · {formatTime(snapshot.createdAt)}（北京时间） · 原因：{snapshot.reason}。路径与自定义值按当时版本显示。</p>}
    {(snapshot?.snapshot ?? location) && <LocationSummary key={`${locationId}:${snapshot?.revision ?? location?.revision}`} location={(snapshot?.snapshot ?? location)!} />}
    <p className={styles.hint}>位置档案不代表货位实存数量。停用不会删除历史，且不会自动停用下级。</p>
    <section className={styles.section}><h3>版本与操作历史</h3><ErrorBox>{history.error}</ErrorBox>{history.data && location && history.data.currentRevision !== location.revision && <p className={styles.notice}>读取期间档案已更新。历史快照仍可查看；请刷新当前档案后再编辑。</p>}
      <ConfigurableDataTable tableId="warehouse-locations.history" tableLabel="位置版本记录" rows={history.data?.rows ?? []} rowKey="id" loading={history.loading} columns={[
        { key: "revision", label: "版本", defaultWidth: 85, requiredVisible: true, render: row => `V${row.revision}` }, { key: "action", label: "操作", defaultWidth: 90, render: row => actionLabels[row.action] }, { key: "reason", label: "原因", defaultWidth: 250, render: row => row.reason }, { key: "actor", label: "操作人", defaultWidth: 120, render: row => row.actorDisplayName }, { key: "time", label: "时间（北京时间）", defaultWidth: 190, render: row => formatTime(row.createdAt) }, { key: "view", label: "查看", defaultWidth: 100, requiredVisible: true, allowFreeze: false, render: row => <button className={styles.link} onClick={() => { if (history.isCurrent() && history.data?.rows.some(item => item.id === row.id)) setSnapshot(row); }}>查看此版本</button> },
      ]} /><Pager page={historyPage} pageSize={historySize} total={history.data?.total ?? 0} loading={history.loading} onPage={setHistoryPage} onSize={size => { setHistorySize(size); setHistoryPage(1); }} />{history.error && <button className={styles.link} onClick={() => { setHistoryPage(1); setReload(value => value + 1); }}>返回历史第一页重试</button>}
    </section><div className={styles.footer}><button className="secondary-btn" type="button" data-dialog-dismiss onClick={onClose}>关闭</button></div>
  </BusinessFormModal>;
}
function LocationChoice({ companyId, mode, warehouseId, kind, onWarehouse, onParent, onCancel }: { companyId: number; mode: "warehouses" | "parents"; warehouseId?: number; kind?: Kind; onWarehouse: (value: WarehouseLocationWarehouse) => void; onParent: (value: WarehouseLocation | null) => void; onCancel: () => void }) {
  const [query, setQuery] = useState(""), [q, setQ] = useState(""), [page, setPage] = useState(1), [reload, setReload] = useState(0);
  const filters = { ...emptyFilters(), q, ...(mode === "parents" ? { warehouseId: warehouseId!, kind: kind! } : {}) };
  const endpoint = url(companyId, { mode, q, page, pageSize: 20, ...(mode === "parents" ? { warehouseId, kind } : {}) });
  const read = useRead(`${endpoint}:${reload}`, async signal => mode === "warehouses" ? checkedWarehouses(await readJson(endpoint, { signal }), companyId, filters, page) : checkedParents(await readJson(endpoint, { signal }), companyId, filters, page));
  const current = useRef({ onWarehouse, onParent }); useLayoutEffect(() => { current.current = { onWarehouse, onParent }; }, [onWarehouse, onParent]);
  return <section className={`${styles.section} ${styles.wide}`} data-workspace-filter><h3>{mode === "warehouses" ? "选择仓库" : "选择上级位置"}</h3><div className={styles.toolbar}><input aria-label="搜索候选" value={query} maxLength={120} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); setQ(query.trim()); setPage(1); } }} placeholder="搜索全部候选编码或名称" /><button type="button" className="secondary-btn" onClick={() => { setQ(query.trim()); setPage(1); }}>搜索候选</button><button type="button" className="secondary-btn" onClick={onCancel}>收起选择</button>{read.data?.mode === "parents" && read.data.rootAllowed && <button type="button" className="secondary-btn" data-dirty-action onClick={() => { if (read.isCurrent()) current.current.onParent(null); }}>使用仓库根层级</button>}</div>
    <ErrorBox>{read.error}</ErrorBox>{read.error && <button className={styles.link} type="button" onClick={() => { setPage(1); setReload(value => value + 1); }}>重读候选</button>}
    <ConfigurableDataTable<WarehouseLocationWarehouse | (WarehouseLocation & { selectable: boolean })> tableId={`warehouse-locations.${mode}-picker`} tableLabel={mode === "warehouses" ? "仓库候选" : "上级位置候选"} rows={read.data?.rows ?? []} rowKey="id" loading={read.loading} columns={[
      { key: "code", label: "编码", defaultWidth: 130, requiredVisible: true, render: row => row.code }, { key: "name", label: "名称", defaultWidth: 180, render: row => row.name }, { key: "path", label: "路径 / 状态", defaultWidth: 260, render: row => "path" in row ? row.path.map(node => node.name).join(" / ") : STATUS_LABELS[row.status] },
      { key: "choose", label: "选择", defaultWidth: 140, requiredVisible: true, allowFreeze: false, render: row => <button type="button" className={styles.link} data-dirty-action disabled={!row.selectable} onClick={() => { if (!read.isCurrent() || !row.selectable || !read.data?.rows.some(item => item.id === row.id && item.selectable)) return; if ("path" in row) current.current.onParent(row); else current.current.onWarehouse(row); }}>{row.selectable ? "选用" : "自身或上级已停用"}</button> },
    ]} /><Pager page={page} pageSize={20} total={read.data?.total ?? 0} loading={read.loading} onPage={setPage} />
  </section>;
}
type MutationPayload = {
  companyId: number; action: Action; requestId: string; reason: string; id?: number; revision?: number;
  warehouseId?: number; parentId?: number | null; kind?: Kind; code?: string; name?: string; notes?: string; sortOrder?: number; customValues?: Record<string, unknown>;
};
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
function checkedMutation(value: unknown, payload: MutationPayload, original: WarehouseLocation | undefined, actorId: number) {
  const row = object(value), location = checkedLocation(row.location, payload.companyId);
  if (row.companyId !== payload.companyId || row.action !== payload.action || row.requestId !== payload.requestId || row.actorUserId !== actorId || typeof row.replayed !== "boolean" || location.updatedByUserId !== actorId
    || location.revision !== (payload.action === "create" ? 1 : Number(payload.revision) + 1) || (payload.id !== undefined && location.id !== payload.id)) throw new Error("保存回执与原请求身份或版本不一致，不能确认已保存");
  if (payload.action === "create" || payload.action === "update") {
    if (location.warehouseId !== (original?.warehouseId ?? payload.warehouseId) || location.kind !== (original?.kind ?? payload.kind) || location.parentId !== payload.parentId || location.code !== payload.code || location.name !== payload.name || location.notes !== payload.notes || location.sortOrder !== payload.sortOrder || canonical(location.customValues) !== canonical({ ...original?.customValues, ...payload.customValues }) || location.status !== (original?.status ?? "active")) throw new Error("保存回执字段与提交内容不一致，原请求仍待核对");
  } else if (!original || location.status !== (payload.action === "archive" ? "archived" : "active") || ["warehouseId", "parentId", "kind", "code", "name", "notes", "sortOrder"].some(key => location[key as keyof WarehouseLocation] !== original[key as keyof WarehouseLocation]) || canonical(location.customValues) !== canonical(original.customValues)) throw new Error("启停回执的目标或资料不一致");
  return { location, replayed: row.replayed };
}
function LocationMutationForm({ companyId, actorId, action, location, initial, canWrite, onBusy, onClose, onSaved }: { companyId: number; actorId: number; action: Action; location?: WarehouseLocation; initial: Selection; canWrite: boolean; onBusy: (value: boolean) => void; onClose: () => void; onSaved: () => void | Promise<void> }) {
  const editing = action === "create" || action === "update";
  const initialKind = location?.kind ?? (initial?.node?.kind === "zone" ? "rack" : initial?.node ? "bin" : "zone");
  const originalWarehouse: WarehouseLocationWarehouse | null = location ? { id: location.warehouseId, code: location.warehouseCode, name: location.warehouseName, status: location.warehouseStatus, selectable: location.warehouseStatus === "active" } : initial?.warehouse ?? (initial?.node ? { id: initial.node.warehouseId, code: initial.node.warehouseCode, name: initial.node.warehouseName, status: initial.node.warehouseStatus, selectable: initial.node.warehouseStatus === "active" } : null);
  const initialParentId = location ? location.parentId : initial?.node ? initial.node.kind === "bin" ? initial.node.parentId : initial.node.id : null;
  const [warehouse, setWarehouse] = useState(originalWarehouse), [kind, setKind] = useState<Kind>(initialKind), [parentId, setParentId] = useState<number | null>(initialParentId), [parentLabel, setParentLabel] = useState(location ? location.path.slice(0, -1).map(node => node.name).join(" / ") : initial?.node ? initial.node.path.slice(0, initial.node.kind === "bin" ? -1 : undefined).map(node => node.name).join(" / ") : "");
  const [code, setCode] = useState(location?.code ?? ""), [name, setName] = useState(location?.name ?? ""), [notes, setNotes] = useState(location?.notes ?? ""), [sortOrder, setSortOrder] = useState(String(location?.sortOrder ?? 0)), [reason, setReason] = useState(""), [picker, setPicker] = useState<"warehouses" | "parents" | null>(null);
  const [busy, setBusy] = useState(false), [uncertain, setUncertain] = useState(false), [done, setDone] = useState(false), [error, setError] = useState(""), [result, setResult] = useState(""), [fieldErrors, setFieldErrors] = useState<Record<string, string>>({}), [pendingId, setPendingId] = useState<string | undefined>();
  const definitions = useCustomFieldDefinitions(companyId, "warehouse_location", editing);
  type Pending = { payload: MutationPayload; signature: string; uncertain: boolean; form: HTMLFormElement };
  const pending = useRef<Pending | null>(null), flight = useRef<{ controller: AbortController } | null>(null), live = useRef(false), committed = useRef(false), callbacks = useRef({ onBusy, onClose, onSaved });
  useLayoutEffect(() => { callbacks.current = { onBusy, onClose, onSaved }; }, [onBusy, onClose, onSaved]);
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; flight.current?.controller.abort(); flight.current = null; }; }, []);
  const recovery = usePendingOperationRecovery({ userId: actorId, companyId, module: "warehouse_locations" }, { onRecovered: async outcome => {
    if (!live.current || outcome.state === "unresolved" || pending.current?.payload.requestId !== outcome.requestId) return;
    const prior = pending.current; pending.current = null; committed.current = true; const old = flight.current; flight.current = null; old?.controller.abort(); setBusy(false); setUncertain(false); setDone(true); setPendingId(undefined); callbacks.current.onBusy(false); notifyWorkspaceFormSaved(prior.form); setError(""); setResult(outcome.state === "committed" ? "服务器已确认原操作成功，未重复保存。" : "原请求已安全终止。请关闭后重新读取资料再操作。");
  } });
  const locked = busy || uncertain || !!recovery.busyRequestId;
  useLayoutEffect(() => { onBusy(locked); return () => onBusy(false); }, [locked, onBusy]);
  function safeEdit(change: () => void) { if (live.current && !flight.current && !pending.current?.uncertain && !committed.current && !recovery.busyRequestId) { change(); setError(""); setFieldErrors({}); } }
  function close() { if (live.current && !flight.current && !pending.current?.uncertain && !recovery.busyRequestId) callbacks.current.onClose(); }
  function feedback(key: string) { return fieldErrors[key] ? <small className={styles.fieldError} role="alert">{fieldErrors[key]}</small> : null; }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!live.current || flight.current || committed.current || !canWrite || recovery.blocksNewOperation(pending.current?.payload.requestId)) return;
    let attempt = pending.current;
    if (!attempt?.uncertain) {
      const errors: Record<string, string> = {}, note = reason.trim(), normalizedCode = code.trim().toUpperCase(), normalizedName = name.trim();
      if (note.length < 4 || note.length > 500) errors.reason = "操作原因须为 4–500 个字符";
      if (editing) {
        if (!warehouse) errors.warehouseId = "请选择所属仓库";
        else if (action === "create" && !warehouse.selectable) errors.warehouseId = "不能在停用仓库中新建位置";
        if (!/^[A-Z0-9][A-Z0-9._-]{0,59}$/.test(normalizedCode)) errors.code = "编码为 1–60 位，字母或数字开头，仅可含字母、数字、点、下划线、短横线";
        if (!normalizedName || normalizedName.length > 120) errors.name = "名称须为 1–120 个字符";
        if (notes.trim().length > 1000) errors.notes = "备注不能超过 1000 个字符";
        if (!/^\d+$/.test(sortOrder) || Number(sortOrder) > 1000000) errors.sortOrder = "排序值须为 0–1000000 的整数";
        if (kind === "rack" && parentId === null) errors.parentId = "货架必须选择所属库区";
        if (kind === "zone" && parentId !== null) errors.parentId = "库区必须位于仓库根层级";
        if (!definitions.ready) errors.customValues = "请先加载完整自定义字段定义";
      }
      if (action !== "create" && (!location || location.companyId !== companyId)) errors.location = "请重新读取原位置资料";
      let customValues: Record<string, unknown> = {};
      if (editing && definitions.ready) {
        // Only active definitions may be submitted. The server retains archived values
        // from its original row; re-posting them would be rejected as unknown keys.
        customValues = customValuesFromForm(new FormData(event.currentTarget), definitions.fields, "location_custom_");
        for (const field of definitions.fields) { const value = customValues[field.fieldKey]; if (field.required && (value == null || value === "" || (Array.isArray(value) && !value.length))) errors[`customValues.${field.fieldKey}`] = `${field.label}为必填项`; }
      }
      setFieldErrors(errors); if (Object.keys(errors).length) { setError("请修正下方红字提示后再保存。"); return; }
      const payload: MutationPayload = { companyId, action, requestId: "", reason: note,
        ...(action === "create" ? { warehouseId: warehouse!.id, kind } : { id: location!.id, revision: location!.revision }),
        ...(editing ? { parentId, code: normalizedCode, name: normalizedName, notes: notes.trim(), sortOrder: Number(sortOrder), customValues } : {}),
      };
      const signature = canonical(payload); payload.requestId = attempt?.signature === signature ? attempt.payload.requestId : crypto.randomUUID();
      attempt = { payload, signature, uncertain: false, form: event.currentTarget };
    }
    if (!attempt || !recovery.begin({ requestId: attempt.payload.requestId, action, ...(attempt.payload.id ? { sourceId: attempt.payload.id } : {}) })) { setError("未能保存提交凭据或存在待核对请求，本次未发送操作。"); return; }
    pending.current = attempt; setPendingId(attempt.payload.requestId); const active = { controller: new AbortController() }; flight.current = active; callbacks.current.onBusy(true); setBusy(true); setError(""); setFieldErrors({});
    try {
      const raw = await readJson("/api/warehouse-locations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(attempt.payload), signal: AbortSignal.any([active.controller.signal, AbortSignal.timeout(30000)]) });
      if (!live.current || flight.current !== active || pending.current !== attempt) return;
      const receipt = checkedMutation(raw, attempt.payload, location, actorId); committed.current = true; pending.current = null; setDone(true); setUncertain(false); setPendingId(undefined); notifyWorkspaceFormSaved(attempt.form);
      const cleaned = recovery.finish(attempt.payload.requestId, "verified_success");
      setResult(receipt.replayed ? `此前操作已成功：${receipt.location.code}，未重复保存。` : `${actionLabels[action]}已保存：${receipt.location.code} · V${receipt.location.revision}。`);
      if (!cleaned) setError("操作已成功，但本地凭据清理失败。请核对并清理原请求，勿重新提交。");
      try { await callbacks.current.onSaved(); } catch { if (live.current && flight.current === active) setError("操作已保存，但关联视图刷新失败。请关闭后刷新核对，不要重复保存。"); }
    } catch (failure) {
      if (!live.current || flight.current !== active || pending.current !== attempt) return;
      const definitive = failure instanceof RequestError && failure.status >= 400 && failure.status < 500 && ![408, 425, 429].includes(failure.status);
      attempt.uncertain = attempt.uncertain || !definitive;
      if (attempt.uncertain) { recovery.markUncertain(attempt.payload.requestId); setUncertain(true); setError(`${message(failure)}。结果尚未确认，原内容和请求编号已锁定；请重试原请求或核对结果。`); }
      else { const cleaned = recovery.finish(attempt.payload.requestId, "first_definitive_rejection"); if (failure instanceof RequestError) setFieldErrors(failure.fieldErrors); setError(`${message(failure)}。本次明确拒绝，原输入保留。${cleaned ? "" : "本地凭据清理失败，请先核对。"}`); }
    } finally { if (live.current && flight.current === active) { flight.current = null; setBusy(false); callbacks.current.onBusy(!!pending.current?.uncertain); } }
  }
  return <BusinessFormModal title={`${actionLabels[action]}仓储位置`} busy={locked} onClose={close} cardClassName={styles.modal}>
    <PendingOperationRecoveryNotice recovery={recovery} busy={busy} /><ErrorBox>{error}</ErrorBox>{result && <p className={styles.success} role="status">{result}</p>}
    {!done && <form noValidate onSubmit={submit}><fieldset className={styles.form} disabled={locked || !canWrite}>
      {editing ? <><label>所属仓库 *<input aria-label="所属仓库" readOnly value={warehouse ? `${warehouse.code} · ${warehouse.name}${warehouse.status === "archived" ? "（停用）" : ""}` : "尚未选择"} />{action === "create" && <button type="button" className="secondary-btn" onClick={() => safeEdit(() => setPicker("warehouses"))}>选择仓库</button>}{feedback("warehouseId")}</label>
        <label>位置类型 *<select aria-label="位置类型" disabled={action === "update"} value={kind} onChange={event => safeEdit(() => { setKind(event.target.value as Kind); setParentId(null); setParentLabel(""); setPicker(null); })}>{Object.entries(KIND_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><small>保存后类型与所属仓库不可变更。</small>{feedback("kind")}</label>
        <label className={styles.wide}>上级位置{kind === "rack" ? " *" : ""}<input aria-label="上级位置" readOnly value={parentId === null ? "仓库根层级" : parentLabel || `位置 #${parentId}`} />{kind !== "zone" && <button type="button" className="secondary-btn" disabled={!warehouse} onClick={() => safeEdit(() => setPicker("parents"))}>选择上级位置</button>}{feedback("parentId")}</label>
        {picker && (picker === "warehouses" || warehouse) && <LocationChoice key={`${picker}:${warehouse?.id}:${kind}`} companyId={companyId} mode={picker} warehouseId={warehouse?.id} kind={kind} onCancel={() => safeEdit(() => setPicker(null))} onWarehouse={value => safeEdit(() => { setWarehouse(value); setParentId(null); setParentLabel(""); setPicker(null); })} onParent={value => safeEdit(() => { setParentId(value?.id ?? null); setParentLabel(value?.path.map(node => node.name).join(" / ") ?? ""); setPicker(null); })} />}
        <label>位置编码 *<input aria-label="位置编码" maxLength={60} value={code} onChange={event => safeEdit(() => setCode(event.target.value))} />{feedback("code")}</label><label>位置名称 *<input aria-label="位置名称" maxLength={120} value={name} onChange={event => safeEdit(() => setName(event.target.value))} />{feedback("name")}</label><label>显示排序<input aria-label="显示排序" inputMode="numeric" value={sortOrder} onChange={event => safeEdit(() => setSortOrder(event.target.value))} />{feedback("sortOrder")}</label><label>备注<textarea aria-label="位置备注" maxLength={1000} rows={2} value={notes} onChange={event => safeEdit(() => setNotes(event.target.value))} />{feedback("notes")}</label>
        <div className={styles.wide}><CustomFieldValuesEditor fields={definitions.fields} values={location?.customValues ?? {}} prefix="location_custom_" loading={definitions.loading} error={definitions.error} onRetry={definitions.retry} />{feedback("customValues")}{Object.entries(fieldErrors).filter(([key]) => key.startsWith("customValues.")).map(([key, value]) => <small key={key} className={styles.fieldError} role="alert">{value}</small>)}</div>
      </> : <div className={styles.wide}><p className={styles.notice}>{location?.code} · {location?.name} · 当前 V{location?.revision}。{action === "archive" ? "仅停用本位置，保留历史；存在启用下级时须先逐个处理，不自动级联。" : "仅启用本位置；仓库与上级位置须均为启用状态。"}不会改变实物库存。</p></div>}
      <label className={styles.wide}>操作原因 *<textarea aria-label="操作原因" value={reason} minLength={4} maxLength={500} rows={3} onChange={event => safeEdit(() => setReason(event.target.value))} />{feedback("reason")}</label>{feedback("location")}
    </fieldset><div className={styles.footer}><button type="button" className="secondary-btn" data-dialog-dismiss disabled={locked} onClick={close}>返回</button><button type="submit" className="primary-btn" disabled={busy || !!recovery.busyRequestId || !canWrite || (editing && !definitions.ready) || recovery.blocksNewOperation(pendingId)}>{busy ? "正在保存并核对…" : uncertain ? "重试确认原请求" : `确认${actionLabels[action]}`}</button></div></form>}
    {done && <div className={styles.footer}><button type="button" className="primary-btn" data-dialog-dismiss disabled={busy} onClick={close}>完成并关闭</button></div>}
  </BusinessFormModal>;
}
