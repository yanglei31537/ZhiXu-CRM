"use client";

import { ArrowDown, ArrowUp, RotateCcw, Settings2, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent, type ReactNode } from "react";
import {
  columnWidthLimits, createTablePreferenceStore, deriveTableColumns, moveTableColumn, normalizeTableColumnLayout,
  readTableColumnLayout, TABLE_SETTINGS_WIDTH, tableFrozenBudget, tablePreferenceKey, usableColumnDefinitions,
  type ColumnLayoutDefinition, type TableColumnLayout, type TablePreferenceScope,
} from "../../lib/table-column-layout";
import ModalLayer from "./ModalLayer";
import { useCustomFieldDefinitions } from "./CustomFieldValuesEditor";
import { isExtended } from "../../lib/business-field-types";
import { useBusinessValues } from "./BusinessFields";
import { FieldSetupButton } from "./InlineFieldSettings";
import styles from "./ConfigurableDataTable.module.css";

export type TableColumn<T> = ColumnLayoutDefinition & {
  label: string;
  render: (row: T, index: number) => ReactNode;
  cellClassName?: string | ((row: T, index: number) => string | undefined);
  headerClassName?: string;
};
export type ConfigurableDataTableProps<T> = {
  tableId: string;
  fieldSetup?: ReactNode;
  customEntityType?: string;
  customDetailEntityType?: string;
  columns: readonly TableColumn<T>[];
  rows: readonly T[];
  rowKey: keyof T | ((row: T, index: number) => string | number);
  empty?: ReactNode;
  loading?: boolean;
  tableLabel?: string;
  className?: string;
  rowClassName?: string | ((row: T, index: number) => string | undefined);
};
const ScopeContext = createContext<TablePreferenceScope | null>(null);
export function TablePreferenceScopeProvider({ scope, children }: { scope: TablePreferenceScope; children: ReactNode }) {
  return <ScopeContext.Provider value={scope}>{children}</ScopeContext.Provider>;
}
let browserStore: ReturnType<typeof createTablePreferenceStore> | undefined;
function preferenceStore() {
  if (typeof window === "undefined") return null;
  return browserStore ??= createTablePreferenceStore(() => window.localStorage, window);
}
const serverSnapshot = () => null;

export default function ConfigurableDataTable<T>(props: ConfigurableDataTableProps<T>) {
  const scope = useContext(ScopeContext), storageKey = tablePreferenceKey(scope, props.tableId);
  const identity = storageKey ?? ["session", scope?.companyId ?? "", scope?.userId ?? "", props.tableId].join(":");
  const entity = props.customEntityType || (props.tableId==="quotations.list" ? "quotation" : "");
  const detail = props.customDetailEntityType || (props.tableId==="quotations.list" ? "quotation_item" : "");
  if (entity && scope) return <FieldTable key={identity} {...props} companyId={scope.companyId} storageKey={storageKey} customEntityType={entity} customDetailEntityType={detail}/>;
  return <TableContent key={identity} {...props} storageKey={storageKey} />;
}

export function displayFieldValue(value:unknown) {
  if (value == null || value === "") return "—";
  if (typeof value==="boolean") return value?"是":"否";
  if (Array.isArray(value)) return value.map(String).join("、") || "—";
  return String(value);
}

function FieldTable<T>({companyId,...props}:ConfigurableDataTableProps<T> & { companyId:number;storageKey:string|null;customEntityType:string }) {
  const definitions = useCustomFieldDefinitions(companyId,props.customEntityType);
  const separate = isExtended(props.customEntityType) || props.customEntityType==="order";
  const rowId = (row:T) => Number((row as {id:number}).id);
  const data = useBusinessValues(companyId,props.customEntityType,separate && definitions.fields.length ? props.rows.map(rowId).filter(id=>Number.isInteger(id)&&id>0) : []);
  const columns = [...props.columns];
  for (const field of definitions.fields) {
    const key = "custom:"+field.fieldKey;
    if (columns.some(c=>c.key===key)) continue;
    columns.push({key,label:field.label,defaultWidth:150,
      render:row=> separate && data.loading ? "…" : displayFieldValue(
        (separate ? data.values[rowId(row)] : (row as {customValues?:Record<string,unknown>}).customValues)?.[field.fieldKey])});
  }
  return <>
    {(data.error || definitions.error) && <div role="alert" className={styles.warning}>自定义列加载失败　<button type="button" onClick={data.error ? data.retry : definitions.retry}>重试</button></div>}
    <TableContent {...props} columns={columns}/>
  </>;
}

function TableContent<T>({ tableId, fieldSetup, customEntityType, customDetailEntityType, columns: suppliedColumns, rows, rowKey, empty = "暂无数据", loading = false, tableLabel = "业务表格", className = "", rowClassName, storageKey }: ConfigurableDataTableProps<T> & { storageKey: string | null }) {
  const columns = usableColumnDefinitions(suppliedColumns);
  const subscribe = useCallback((notify: () => void) => preferenceStore()?.subscribe(storageKey, notify) ?? (() => {}), [storageKey]);
  const getSnapshot = useCallback(() => preferenceStore()?.snapshot(storageKey) ?? null, [storageKey]);
  const raw = useSyncExternalStore(subscribe, getSnapshot, serverSnapshot);
  const [sessionLayout, setSessionLayout] = useState<TableColumnLayout | null>(null);
  const layout = storageKey ? readTableColumnLayout(raw, columns) : normalizeTableColumnLayout(sessionLayout, columns);
  const viewport = useRef<HTMLDivElement>(null), [viewportWidth, setViewportWidth] = useState(0);
  const [open, setOpen] = useState(false), [notice, setNotice] = useState("");
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const measure = () => { const width = Math.floor(node.getBoundingClientRect().width); setViewportWidth(width > 0 ? width : 0); };
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure); observer.observe(node);
      return () => observer.disconnect();
    }
    const timer = window.setTimeout(measure, 0); window.addEventListener("resize", measure);
    return () => { window.clearTimeout(timer); window.removeEventListener("resize", measure); };
  }, []);
  const derived = deriveTableColumns(columns, layout, viewportWidth);
  function save(next: TableColumnLayout) {
    const normalized = normalizeTableColumnLayout(next, columns);
    if (!storageKey) { setSessionLayout(normalized); setNotice("列设置已应用，仅保留在当前页面。"); }
    else {
      const result = preferenceStore()?.write(storageKey, normalized);
      setNotice(result?.persisted ? "列设置已保存到当前浏览器。" : "列设置已应用；浏览器未允许保存，关闭页面后可能恢复默认。");
    }
    setOpen(false);
  }
  function cellStyle(column: TableColumn<T>): CSSProperties {
    const width = layout.widths[column.key], frozen = derived.frozen.includes(column.key);
    return { width, minWidth: width, maxWidth: width, ...(frozen ? { position: "sticky", left: derived.offsets[column.key] } : {}) };
  }
  const tableStyle: CSSProperties = { width: derived.tableWidth, minWidth: derived.tableWidth, maxWidth: derived.tableWidth, tableLayout: "fixed" };
  return <div className={styles.root} data-configurable-table={tableId}>
    {notice && <div className={styles.notice} role="status">{notice}<button type="button" aria-label="关闭列设置提示" onClick={() => setNotice("")}><X size={13} /></button></div>}
    <div ref={viewport} className={"data-table-wrap " + styles.viewport}>
      <table className={"data-table " + className + " " + styles.table} style={tableStyle} aria-label={tableLabel} aria-busy={loading}>
        <colgroup>{derived.columns.map(column => <col key={column.key} style={{ width: layout.widths[column.key] }} />)}<col style={{ width: TABLE_SETTINGS_WIDTH }} /></colgroup>
        <thead><tr>{derived.columns.map(column => <th key={column.key} data-column-key={column.key} scope="col" className={[styles.cell, derived.frozen.includes(column.key) ? styles.frozen : "", column.headerClassName ?? ""].join(" ")} style={cellStyle(column)} title={column.label}><div className={styles.cellContent}>{column.label}</div></th>)}
          <th scope="col" className={styles.settingsCell} style={{ width: TABLE_SETTINGS_WIDTH, minWidth: TABLE_SETTINGS_WIDTH, maxWidth: TABLE_SETTINGS_WIDTH }}><button type="button" className={styles.settingsButton} aria-label={tableLabel + "列设置"} title="列设置" onClick={() => setOpen(true)}><Settings2 size={17} /></button></th>
        </tr></thead>
        <tbody>{rows.length ? rows.map((row, index) => <tr key={typeof rowKey === "function" ? rowKey(row, index) : String(row[rowKey])} className={typeof rowClassName === "function" ? rowClassName(row, index) : rowClassName}>
          {derived.columns.map(column => <td key={column.key} data-column-key={column.key} className={[styles.cell, derived.frozen.includes(column.key) ? styles.frozen : "", typeof column.cellClassName === "function" ? column.cellClassName(row, index) : column.cellClassName ?? ""].join(" ")} style={cellStyle(column)}><div className={styles.cellContent}>{column.render(row, index)}</div></td>)}
          <td className={styles.settingsCell} aria-hidden="true" style={{ width: TABLE_SETTINGS_WIDTH, minWidth: TABLE_SETTINGS_WIDTH, maxWidth: TABLE_SETTINGS_WIDTH }} />
        </tr>) : <tr><td colSpan={derived.columns.length + 1} className={styles.empty}><div className={styles.emptyContent} style={{ width: Math.min(derived.tableWidth, viewportWidth || derived.tableWidth) }} role="status">{loading ? "正在加载…" : empty}</div></td></tr>}</tbody>
      </table>
    </div>
    {open && <ColumnSettings fieldSetup={fieldSetup} entity={customEntityType} detail={customDetailEntityType} columns={columns} initial={layout} viewportWidth={viewportWidth} tableLabel={tableLabel} onSave={save} onClose={() => setOpen(false)} />}
  </div>;
}

function ColumnSettings<T>({ fieldSetup,entity,detail,columns, initial, viewportWidth, tableLabel, onSave, onClose }: { fieldSetup?:ReactNode;entity?:string;detail?:string;columns: readonly TableColumn<T>[]; initial: TableColumnLayout; viewportWidth: number; tableLabel: string; onSave: (layout: TableColumnLayout) => void; onClose: () => void }) {
  const [draft, setDraft] = useState(() => normalizeTableColumnLayout(initial, columns));
  const [widths, setWidths] = useState<Record<string, string>>(() => Object.fromEntries(columns.map(c => [c.key, String(initial.widths[c.key])])));
  const [error, setError] = useState(""), [changedElsewhere, setChangedElsewhere] = useState(false);
  const baseline = useRef(JSON.stringify(initial));
  const current = normalizeTableColumnLayout(draft, columns), byKey = new Map(columns.map(c => [c.key, c]));
  const ordered = current.order.map(key => byKey.get(key)!).filter(Boolean);
  const required = new Set(columns.filter(c => c.requiredVisible).map(c => c.key));
  if (!required.size && columns[0]) required.add(columns[0].key);
  const budget = tableFrozenBudget(viewportWidth);
  useEffect(() => {
    if (JSON.stringify(initial) !== baseline.current) {
      const timer = window.setTimeout(() => setChangedElsewhere(true), 0);
      return () => window.clearTimeout(timer);
    }
  }, [initial]);
  function reset() {
    const defaults = normalizeTableColumnLayout(null, columns);
    setDraft(defaults); setWidths(Object.fromEntries(columns.map(c => [c.key, String(defaults.widths[c.key])]))); setError("");
  }
  function visibility(key: string) {
    if (required.has(key)) return;
    setDraft(value => value.hidden.includes(key)
      ? { ...value, hidden: value.hidden.filter(k => k !== key) }
      : { ...value, hidden: [...value.hidden, key], frozen: value.frozen.filter(k => k !== key) });
  }
  function toggleFrozen(key: string) {
    setDraft(value => ({ ...value, frozen: value.frozen.includes(key) ? value.frozen.filter(k => k !== key) : [...value.frozen, key] }));
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextWidths: Record<string, number> = {};
    for (const column of columns) {
      const rawWidth = widths[column.key] ?? String(current.widths[column.key]), { min, max } = columnWidthLimits(column);
      if (!/^\d+$/.test(rawWidth) || Number(rawWidth) < min || Number(rawWidth) > max) { setError(column.label + "列宽必须为 " + min + "–" + max + " 的整数像素"); return; }
      nextWidths[column.key] = Number(rawWidth);
    }
    // A resized MDI window may suspend frozen columns, but must never overwrite that preference.
    const next = normalizeTableColumnLayout({ ...current, widths: nextWidths }, columns);
    onSave(next);
  }
  const requestedFrozenWidth = current.frozen.reduce((sum, key) => sum + (Number(widths[key]) || current.widths[key]), 0);
  // Display-only drafts are explicitly discarded by Cancel/close/Escape. Unlike
  // business-entry forms, they need no native confirmation or dirty-form capture.
  return <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label={tableLabel + "列设置"} data-business-dialog="true" data-busy="false" onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); onClose(); } }}>
    <button type="button" className="modal-backdrop" aria-label="关闭列设置" onClick={onClose} />
    <section className={"modal-card " + styles.modal}>
      <header className={styles.modalHeader}><h2>{tableLabel} · 列设置</h2><button type="button" className="icon-only" aria-label="关闭列设置" onClick={onClose}><X size={20} /></button></header>
      <form className={styles.form} data-workspace-filter onSubmit={submit} noValidate>
        <div className={styles.tools}><span>调整顺序、显示、宽度和冻结。新增字段将对公司生效。</span><button type="button" className="secondary-btn" onClick={reset}><RotateCcw size={14} />恢复默认</button></div>
        {changedElsewhere && <p className={styles.warning} role="status">此表格的显示设置已在其他窗口更新。当前草稿保留；确定将应用本次设置。</p>}
        {requestedFrozenWidth > budget && <p className={styles.warning}>当前窗口最多冻结 {budget}px，超出的列暂不冻结；放大窗口后自动恢复。</p>}
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.settingsScroll}>
          <div className={styles.settingsHead}><span>顺序</span><span>列标题</span><span>宽度</span><span>显示</span><span>冻结</span></div>
          {ordered.map((column, index) => {
            const hidden = current.hidden.includes(column.key), { min, max } = columnWidthLimits(column);
            return <div key={column.key} className={styles.settingsRow}>
              <div className={styles.move}><button type="button" aria-label={"上移" + column.label} disabled={index === 0} onClick={() => setDraft(value => moveTableColumn(value, column.key, -1))}><ArrowUp size={15} /></button><button type="button" aria-label={"下移" + column.label} disabled={index === ordered.length - 1} onClick={() => setDraft(value => moveTableColumn(value, column.key, 1))}><ArrowDown size={15} /></button></div>
              <div className={styles.columnTitle}><strong>{column.label}</strong>{required.has(column.key) && <small>固定显示</small>}</div>
              <label className={styles.widthInput}><input aria-label={column.label + "列宽"} inputMode="numeric" maxLength={4} value={widths[column.key] ?? String(current.widths[column.key])} onChange={event => { setWidths(value => ({ ...value, [column.key]: event.target.value })); setError(""); }} title={min + "–" + max + "px"} /><span>px</span></label>
              <label className={styles.toggle}><input type="checkbox" aria-label={"显示" + column.label} checked={!hidden} disabled={required.has(column.key)} onChange={() => visibility(column.key)} /><span>{hidden ? "隐藏" : "显示"}</span></label>
              <label className={styles.toggle}><input type="checkbox" aria-label={"冻结" + column.label} checked={current.frozen.includes(column.key)} disabled={hidden || column.allowFreeze === false} onChange={() => toggleFrozen(column.key)} /><span>冻结</span></label>
            </div>;
          })}
          {fieldSetup && <div className={styles.addFields}>{fieldSetup}</div>}
          {entity && <div className={styles.addFields}>
            <FieldSetupButton entityType={entity}/>
            {detail && <FieldSetupButton entityType={detail} label="明细自定义字段"/>}
          </div>}
        </div>
        <footer className={styles.footer}><button type="button" className="secondary-btn" onClick={onClose}>取消</button><button type="submit" className="primary-btn">确定</button></footer>
      </form>
    </section>
  </ModalLayer>;
}
