"use client";
import { useEffect, useRef, useState } from "react";
import { Download, RefreshCw, X } from "lucide-react";
import ModalLayer from "./ModalLayer";
import { BusinessValues } from "./BusinessFields";
import ConfigurableDataTable from "./ConfigurableDataTable";
import { useDialogDismissGuard } from "./useDialogDismissGuard";
import { isStrictCalendarDate } from "../../lib/business-date";
import { accountLedgerEventLabel, accountLedgerMoney, checkedAccountLedger, type AccountLedgerPayload, type AccountLedgerRow } from "../../lib/settlement-account-ledger-model";
import { settlementSourceTarget, type SourceTarget } from "../../lib/business-source-navigation";
import styles from "./AccountLedgerDialog.module.css";

type Props = { companyId: number; accountId: number; permissions: string[]; onClose: () => void; onOpenBill: (id: number, direction: "receivable" | "payable") => boolean | void; onOpenSource?: (target: SourceTarget) => boolean | void; inline?: boolean; refreshKey?: number };
export default function AccountLedgerDialog(props: Props) { return <Ledger key={JSON.stringify([props.companyId, props.accountId, [...props.permissions].sort()])} {...props} />; }
/** The standalone workspace and legacy modal share the exact same query and money rendering. */
export function AccountLedgerPanel(props: Omit<Props, "onClose" | "inline">) { return <Ledger key={JSON.stringify([props.companyId, props.accountId, [...props.permissions].sort()])} {...props} inline onClose={() => {}} />; }

function Ledger({ companyId, accountId, permissions, onClose, onOpenBill, onOpenSource, inline = false, refreshKey = 0 }: Props) {
  const [dates, setDates] = useState({ dateFrom: "", dateTo: "" }), [filters, setFilters] = useState({ dateFrom: "", dateTo: "" });
  const [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [jump, setJump] = useState("1"), [refresh, setRefresh] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; value: AccountLedgerPayload } | null>(null), [finishedKey, setFinishedKey] = useState(""), [error, setError] = useState("");
  const [exporting, setExporting] = useState(false), [exportError, setExportError] = useState(""), [message, setMessage] = useState("");
  const exportRef = useRef<AbortController | null>(null), active = useRef(true);
  const dismissal = useDialogDismissGuard({ busy: exporting, onClose });
  const canRead = permissions.includes("finance.read"), canExport = canRead && permissions.includes("reports.export");
  const queryKey = JSON.stringify([companyId, accountId, canRead, filters.dateFrom, filters.dateTo, page, pageSize, refresh, refreshKey]);
  // Hide stale or no-longer-authorized data synchronously, before effects start the next request.
  const data = canRead && loaded?.key === queryKey ? loaded.value : null;
  const loading = canRead && finishedKey !== queryKey;
  const requestClose = () => { if (!exportRef.current) dismissal.requestClose(); };
  useEffect(() => { active.current = true; return () => { active.current = false; exportRef.current?.abort(); }; }, []);
  useEffect(() => () => { exportRef.current?.abort(); }, [canExport]);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setError(""); setJump(String(page));
      if (!canRead) { setError("当前账号没有查看资金流水的权限。"); setFinishedKey(queryKey); return; }
      const params = new URLSearchParams({ companyId: String(companyId), accountId: String(accountId), ...filters, page: String(page), pageSize: String(pageSize) });
      void fetch(`/api/settlement-account-ledger?${params}`, { cache: "no-store", credentials: "same-origin", signal: controller.signal }).then(async response => {
        const value = await response.json().catch(() => null);
        if (!response.ok) throw new Error(value?.error || `资金流水加载失败（${response.status}）`);
        const checked = checkedAccountLedger(value, { accountId, ...filters, page, pageSize });
        if (!controller.signal.aborted) setLoaded({ key: queryKey, value: checked });
      }).catch(caught => { if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "资金流水加载失败"); })
        .finally(() => { if (!controller.signal.aborted) setFinishedKey(queryKey); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [companyId, accountId, canRead, filters, page, pageSize, refresh, queryKey]);

  function query() {
    if ((dates.dateFrom && !isStrictCalendarDate(dates.dateFrom)) || (dates.dateTo && !isStrictCalendarDate(dates.dateTo)) || (dates.dateFrom && dates.dateTo && dates.dateFrom > dates.dateTo)) { setError("日期范围无效，开始日期不能晚于结束日期。"); return; }
    setPage(1); setFilters({ ...dates }); setMessage(""); setExportError("");
  }
  async function exportCsv() {
    if (!canExport || !data || loading || exportRef.current) return;
    const controller = new AbortController(); exportRef.current = controller; setExporting(true); setExportError(""); setMessage("");
    const timeout = window.setTimeout(() => controller.abort(), 60000);
    try {
      const params = new URLSearchParams({ companyId: String(companyId), accountId: String(accountId), ...filters });
      const response = await fetch(`/api/settlement-account-ledger?${params}`, { method: "POST", cache: "no-store", credentials: "same-origin", signal: controller.signal });
      if (!response.ok) { const value = await response.json().catch(() => null); throw new Error(value?.error || `导出失败（${response.status}）`); }
      const rowCount = response.headers.get("X-Export-Row-Count");
      if (!response.headers.get("content-type")?.startsWith("text/csv") || !rowCount || !/^\d+$/.test(rowCount) || !Number.isSafeInteger(Number(rowCount)) || Number(rowCount) > 20000) throw new Error("服务器未返回有效CSV或完整行数，已停止下载。");
      const blob = await response.blob(); if (!active.current || controller.signal.aborted) return;
      if (!blob.size || blob.size > 8 * 1024 * 1024) throw new Error("导出文件为空或超过8MiB，未下载，请缩小日期范围重试。");
      const encoded = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/)?.[1];
      const name = Array.from((encoded ? decodeURIComponent(encoded) : `账户${accountId}流水.csv`).replace(/[\\/:*?"<>|]/g, "_"), char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? "_" : char).join("").slice(0, 160);
      const url = URL.createObjectURL(blob), anchor = document.createElement("a");
      try { anchor.href = url; anchor.download = name; document.body.appendChild(anchor); anchor.click(); }
      finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 60000); }
      setMessage(`已生成当前已查询日期范围的 ${rowCount} 条流水，请查看浏览器下载。`);
    } catch (caught) { if (active.current) setExportError(controller.signal.aborted ? "导出已超时或取消，请缩小日期范围重试。" : caught instanceof Error ? caught.message : "导出失败，未下载文件。"); }
    finally { window.clearTimeout(timeout); exportRef.current = null; if (active.current) setExporting(false); }
  }
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / pageSize));
  const money = (value: string) => accountLedgerMoney(value);
  const content = <div className={inline ? `panel ${styles.inline}` : `modal-card ${styles.card}`} tabIndex={-1} data-busy={String(exporting)}>
      <div className={`panel-title ${styles.heading}`}><div><h2>资金账户流水{data ? ` · ${data.account.name}` : ""}</h2>{data && <small>{data.account.code} · {data.account.currency} · {data.account.accountType === "cash" ? "现金登记账户" : "银行登记账户"}</small>}</div>{!inline && <button type="button" className="icon-only" aria-label="关闭账户流水" disabled={exporting} onClick={requestClose}><X size={18} /></button>}</div>
      <div className={styles.body}>
        <p className={styles.note}>系统登记余额仅由已登记收付事件累计，未包含期初资金，不是实时银行余额。退款单独登记；冲销用原类别负数冲减，不代表发生新的银行收付。退货信用本身不产生现金流。</p>
        {data && <BusinessValues companyId={companyId} entityType="cash_account" recordId={accountId}/>}
        <form data-workspace-filter className={styles.filters} onSubmit={event => { event.preventDefault(); query(); }}>
          <label>业务日期从<input type="date" value={dates.dateFrom} disabled={exporting} onChange={event => setDates(current => ({ ...current, dateFrom: event.target.value }))} /></label>
          <label>至<input type="date" value={dates.dateTo} disabled={exporting} onChange={event => setDates(current => ({ ...current, dateTo: event.target.value }))} /></label>
          <button type="submit" className="secondary-btn" disabled={exporting}>查询</button>
          <button type="button" className="icon-text-btn" disabled={loading || exporting} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} />刷新</button>
          {canExport && <button type="button" className="icon-text-btn" disabled={!data || loading || exporting} onClick={() => void exportCsv()}><Download size={15} />{exporting ? "生成中…" : "导出范围内全部流水"}</button>}
        </form>
        {error && <p role="alert" className={styles.error}>{error}<button type="button" className="icon-text-btn" disabled={exporting} onClick={() => { setPage(1); setRefresh(value => value + 1); }}>重新查询第一页</button></p>}
        {exportError && <p role="alert" className={styles.error}>{exportError}</p>}{message && <p role="status" className={styles.message}>{message}</p>}
        {data && <><div className={styles.summary}>{([
          ["期前系统登记余额", data.summary.openingBalance], ["期间登记收入（含冲减）", data.summary.inflow], ["期间登记支出（含冲减）", data.summary.outflow], ["期间登记净变动", data.summary.netMovement], ["期末系统登记余额", data.summary.closingBalance],
        ] as const).map(([label, value]) => <div key={label}><span>{label}</span><strong>{money(value)}</strong><small>{data.account.currency}</small></div>)}</div>
          <p className={styles.note}>已查询：{filters.dateFrom || "最早记录"} 至 {filters.dateTo || "最新记录"}（含首尾日期），按业务日期、流水编号升序。期前余额是范围之前的全部登记净额，不是本页起始余额。单次导出上限20,000条或8MiB，超限请按日期分段。</p></>}
        <ConfigurableDataTable<AccountLedgerRow> tableId="settlements.account-ledger" customEntityType="settlement_payment" tableLabel="账户收付流水" rows={data?.rows ?? []} rowKey="id" loading={loading} empty={loading ? "正在加载资金流水…" : error ? "查询未完成" : "当前日期范围没有登记流水"} columns={[
          { key: "id", label: "流水编号", defaultWidth: 100, requiredVisible: true, render: row => `#${row.id}` },
          { key: "businessDate", label: "业务日期", defaultWidth: 120, render: row => row.businessDate },
          { key: "eventType", label: "登记类型", defaultWidth: 230, render: row => accountLedgerEventLabel(row) },
          { key: "billNumber", label: "往来账单", defaultWidth: 220, render: row => <button type="button" className={styles.link} disabled={exporting} onClick={() => { if (!exportRef.current) onOpenBill(row.billId, row.direction); }}>{row.billNumber}</button> },
          { key: "sourceNumber", label: "来源单据", defaultWidth: 220, render: row => { if (row.sourceType === "module_record") return "自定义功能 · " + row.sourceNumber; const target = settlementSourceTarget(row, permissions); return target && onOpenSource ? <button type="button" className={styles.link} disabled={exporting} onClick={() => { if (!exportRef.current) onOpenSource(target); }}>{row.sourceNumber}</button> : row.sourceNumber; } },
          { key: "partyName", label: "往来方", defaultWidth: 180, render: row => row.partyName },
          { key: "inflow", label: "登记收入（冲销为负）", defaultWidth: 180, render: row => money(row.inflow) },
          { key: "outflow", label: "登记支出（冲销为负）", defaultWidth: 180, render: row => money(row.outflow) },
          { key: "netMovement", label: "登记净变动", defaultWidth: 150, render: row => money(row.netMovement) },
          { key: "recordedBalance", label: "系统登记余额", defaultWidth: 180, render: row => money(row.recordedBalance) },
          { key: "reversalOfId", label: "冲销来源 / 当前状态", defaultWidth: 190, render: row => <>{row.reversalOfId ? `冲销流水 #${row.reversalOfId}` : "—"}{row.reversed && <small title="冲销日期可能在当前查询范围之外">当前已被冲销（可能区间外）</small>}</> },
          { key: "reference", label: "参考号", defaultWidth: 160, render: row => row.reference || "—" },
          { key: "reason", label: "原因 / 备注", defaultWidth: 240, render: row => [row.reason, row.notes].filter(Boolean).join(" / ") || "—" },
          { key: "createdBy", label: "登记人", defaultWidth: 120, render: row => row.createdBy },
          { key: "createdAt", label: "登记时间", defaultWidth: 220, render: row => row.createdAt },
        ]} />
        <div className={styles.pagination}><span>共 {data?.total ?? 0} 条</span><select data-workspace-filter aria-label="流水每页条数" value={pageSize} disabled={exporting} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }}>{[20, 50, 100].map(size => <option key={size} value={size}>{size}条/页</option>)}</select><button type="button" disabled={loading || exporting || page <= 1} onClick={() => setPage(value => value - 1)}>上一页</button><span>{page} / {totalPages}</span><button type="button" disabled={loading || exporting || !data || page >= totalPages} onClick={() => setPage(value => value + 1)}>下一页</button><form data-workspace-filter onSubmit={event => { event.preventDefault(); const value = Number(jump); if (Number.isInteger(value) && value >= 1 && value <= totalPages) setPage(value); else setError(`页码应在1至${totalPages}之间`); }}><label>前往<input aria-label="流水跳转页码" inputMode="numeric" value={jump} onChange={event => setJump(event.target.value)} disabled={loading || exporting || !data} /></label><button type="submit" disabled={loading || exporting || !data}>跳转</button></form></div>
      </div>
    </div>;
  if (inline) return content;
  return <ModalLayer {...dismissal.captureProps} className="modal-layer" role="dialog" aria-modal="true" aria-label="资金账户流水" onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); requestClose(); } }}>
    <button type="button" className="modal-backdrop" aria-label="关闭账户流水" disabled={exporting} onClick={requestClose} />{content}
  </ModalLayer>;
}
