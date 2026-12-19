"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Search, X } from "lucide-react";
import { BusinessValues } from "./BusinessFields";
import ConfigurableDataTable from "./ConfigurableDataTable";
import SettlementPaymentsExportButton from "./SettlementPaymentsExportButton";
import { AccountLedgerPanel } from "./AccountLedgerDialog";
import ModalLayer, { notifyWorkspaceNavigation } from "./ModalLayer";
import { accountLedgerEventLabel, accountLedgerMoney } from "../../lib/settlement-account-ledger-model";
import { isStrictCalendarDate } from "../../lib/business-date";
import { settlementSourceTarget, type SourceTarget } from "../../lib/business-source-navigation";
import type { CashAccount, CashAccountsListing, CashAccountDetailResponse, CashAccountFilters } from "../../lib/cash-accounts-types";
import type { SettlementPaymentsList, SettlementPaymentDetail, SettlementPaymentRecord, SettlementPaymentFilters } from "../../lib/settlement-payments-types";
import styles from "./FinanceWorkspaceViews.module.css";

type Shared = { companyId: number; permissions: string[]; refreshKey?: number; onOpenBill?: (id: number, direction: "receivable" | "payable") => boolean | void; onOpenAccountLedger?: (id: number) => boolean | void; onOpenSource?: (target: SourceTarget) => boolean | void; targetId?: number; targetRequestKey?: string | number };
const id = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const decimal = (value: unknown) => typeof value === "string" && /^-?\d+\.\d{2}$/.test(value);
function invariant(ok: unknown, message = "财务响应与当前查询不一致，请重新加载"): asserts ok { if (!ok) throw new Error(message); }
function queryString(values: Record<string, unknown>) { const params = new URLSearchParams(); for (const [key, value] of Object.entries(values)) if (value !== "" && value !== null && value !== undefined) params.set(key, String(value)); return params.toString(); }
function checkedAccount(account: CashAccount) {
  invariant(account && id(account.id) && ["cash", "bank"].includes(account.accountType) && ["active", "archived"].includes(account.status) && account.currency === "CNY" && typeof account.code === "string" && typeof account.name === "string");
  invariant([account.recordedInflow, account.recordedOutflow, account.recordedNetMovement].every(decimal) && Number.isSafeInteger(account.eventCount) && account.eventCount >= 0 && (account.lastBusinessDate === null || isStrictCalendarDate(account.lastBusinessDate))); return account;
}
function checkedAccounts(value: CashAccountsListing, companyId: number, page: number, pageSize: number, filters: CashAccountFilters) {
  invariant(value?.companyId === companyId && value.basis === "recorded_events_only" && value.page === page && value.pageSize === pageSize && Number.isSafeInteger(value.total) && value.total >= 0 && Array.isArray(value.accounts) && value.accounts.length <= pageSize);
  invariant(Object.entries(filters).every(([key, expected]) => value.filters?.[key as keyof CashAccountFilters] === expected));
  value.accounts.forEach(checkedAccount); invariant(new Set(value.accounts.map(row => row.id)).size === value.accounts.length); return value;
}
function checkedPayment(row: SettlementPaymentRecord) {
  invariant(row && [row.id, row.billId, row.accountId, row.sourceId].every(id) && isStrictCalendarDate(row.businessDate) && ["payment", "refund", "reversal", "refund_reversal"].includes(row.eventType));
  invariant(["receivable", "payable"].includes(row.direction) && (row.sourceType === "module_record" || row.sourceType === (row.direction === "receivable" ? "sales_order" : "purchase_receipt")) && ["inflow", "outflow"].includes(row.cashDirection) && ["active", "reversed"].includes(row.status));
  invariant([row.amount, row.inflow, row.outflow, row.netMovement].every(decimal) && typeof row.billNumber === "string" && typeof row.accountName === "string" && typeof row.currency === "string"); return row;
}
function checkedPayments(value: SettlementPaymentsList, companyId: number, page: number, pageSize: number, filters: SettlementPaymentFilters) {
  invariant(value?.companyId === companyId && value.page === page && value.pageSize === pageSize && Number.isSafeInteger(value.total) && value.total >= 0 && Array.isArray(value.rows) && value.rows.length <= pageSize && Array.isArray(value.summary));
  invariant(value.dateBasis === "payment_business_date" && value.referenceDataBasis === "current_account_and_actor_names");
  invariant(Object.entries(filters).every(([key, expected]) => value.filters?.[key as keyof SettlementPaymentFilters] === expected));
  value.rows.forEach(checkedPayment); invariant(new Set(value.rows.map(row => row.id)).size === value.rows.length);
  value.summary.forEach(row => invariant(row.basis === "recorded_events_only" && typeof row.currency === "string" && Number.isSafeInteger(row.count) && row.count >= 0 && [row.inflow, row.outflow, row.netMovement].every(decimal))); return value;
}
/** A response is only visible under the exact company/permission/query generation that requested it. */
export function useFinanceRead<T>(url: string | null, scope: string, refresh: number, validate: (value: T) => T) {
  const key = JSON.stringify([url, scope, refresh]), [loaded, setLoaded] = useState<{ key: string; value?: T; error?: string } | null>(null);
  const validation = useRef(validate);
  useEffect(() => { validation.current = validate; }, [validate]);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController(), check = validation.current;
    void (async () => { try {
      const response = await fetch(url, { credentials: "same-origin", cache: "no-store", signal: controller.signal });
      const payload = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(typeof payload?.error === "string" ? payload.error : `读取失败（${response.status}）`);
      const value = check(payload); if (!controller.signal.aborted) setLoaded({ key, value });
    } catch (error) { if (!controller.signal.aborted) setLoaded({ key, error: error instanceof Error ? error.message : "读取失败，请重试" }); } })();
    return () => controller.abort();
  }, [key, url]);
  return { data: url && loaded?.key === key ? loaded.value ?? null : null, error: url && loaded?.key === key ? loaded.error ?? "" : "", loading: !!url && loaded?.key !== key };
}
export function FinancePager({ page, pageSize, total, loading, onPage, onSize }: { page: number; pageSize: number; total: number; loading: boolean; onPage: (value: number) => void; onSize: (value: number) => void }) {
  const [jump, setJump] = useState(String(page)), pages = Math.max(1, Math.ceil(total / pageSize));
  return <div className={styles.pager}><span>共 {total} 条</span><select aria-label="每页条数" value={pageSize} onChange={event => onSize(Number(event.target.value))}>{[20, 50, 100].map(size => <option key={size} value={size}>{size}条/页</option>)}</select><button type="button" className="icon-only" aria-label="上一页" disabled={loading || page <= 1} onClick={() => onPage(page - 1)}><ChevronLeft size={16} /></button><span>{page} / {pages}</span><button type="button" className="icon-only" aria-label="下一页" disabled={loading || page >= pages} onClick={() => onPage(page + 1)}><ChevronRight size={16} /></button><form data-workspace-filter onSubmit={event => { event.preventDefault(); const value = Number(jump); if (!loading && Number.isInteger(value) && value >= 1 && value <= pages) onPage(value); }}><label>前往 <input aria-label="跳转页码" type="number" min={1} max={pages} value={jump} onChange={event => setJump(event.target.value)} /> 页</label><button className="icon-text-btn" disabled={loading}>跳转</button></form>{page > pages && <button type="button" className="icon-text-btn" onClick={() => onPage(1)}>回到第一页</button>}</div>;
}
function DetailModal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label={title} onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}><button type="button" className="modal-backdrop" aria-label="关闭详情" onClick={onClose} /><section className={`modal-card ${styles.detail}`} tabIndex={-1}><header className="panel-title"><h2>{title}</h2><button type="button" className="icon-only" aria-label="关闭" onClick={onClose}><X size={18} /></button></header>{children}</section></ModalLayer>;
}
const noRead = <p role="alert">当前没有财务查看权限。</p>;
const initialAccountFilters: CashAccountFilters = { q: "", accountType: "", status: "" };
export function CashAccountsView(props: Shared & { ledgerMode?: boolean }) { return <Accounts key={JSON.stringify([props.companyId, [...props.permissions].sort(), props.ledgerMode])} {...props} />; }
function Accounts({ companyId, permissions, refreshKey = 0, targetId, targetRequestKey, ledgerMode = false, onOpenAccountLedger, onOpenBill, onOpenSource }: Shared & { ledgerMode?: boolean }) {
  const canRead = permissions.includes("finance.read"), scope = JSON.stringify([companyId, [...permissions].sort()]);
  const [filters, setFilters] = useState(initialAccountFilters), [q, setQ] = useState(""), [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [selected, setSelected] = useState<number | null>(targetId ?? null), [retry, setRetry] = useState(0);
  const [notice, setNotice] = useState("");
  const seenTarget = useRef("");
  useEffect(() => { const key = JSON.stringify([targetId, targetRequestKey]); if (targetId && seenTarget.current !== key) { seenTarget.current = key; const timer = window.setTimeout(() => setSelected(targetId), 0); return () => window.clearTimeout(timer); } }, [targetId, targetRequestKey]);
  const list = useFinanceRead<CashAccountsListing>(canRead ? `/api/cash-accounts?${queryString({ companyId, page, pageSize, ...filters })}` : null, scope, refreshKey + retry, value => checkedAccounts(value, companyId, page, pageSize, filters));
  const detail = useFinanceRead<CashAccountDetailResponse>(canRead && selected ? `/api/cash-accounts?${queryString({ companyId, id: selected })}` : null, scope, refreshKey + retry, value => { invariant(value?.companyId === companyId && value.basis === "recorded_events_only" && value.account?.id === selected); checkedAccount(value.account); return value; });
  const actions = useRef({ live: false, rows: list.data?.accounts ?? [], account: detail.data?.account, onOpenAccountLedger });
  useEffect(() => { actions.current = { live: true, rows: list.data?.accounts ?? [], account: detail.data?.account, onOpenAccountLedger }; return () => { actions.current.live = false; }; }, [list.data, detail.data, onOpenAccountLedger]);
  function visible(accountId: number) { return actions.current.live && canRead && (actions.current.rows.some(row => row.id === accountId) || actions.current.account?.id === accountId); }
  function selectAccount(accountId: number) { if (visible(accountId)) { setSelected(accountId); setNotice(""); } }
  function openLedger(accountId: number) { if (!visible(accountId)) return; const callback = actions.current.onOpenAccountLedger; if (callback?.(accountId) === false) { setNotice("目标窗口暂时无法打开，当前详情已保留。"); return; } if (callback) { notifyWorkspaceNavigation(); setSelected(null); } }
  if (!canRead) return noRead;
  return <div className={styles.stack}>
    <article className="panel"><form data-workspace-filter className={styles.filters} onSubmit={event => { event.preventDefault(); setFilters(value => ({ ...value, q: q.trim() })); setPage(1); }}><label className="search-box"><Search size={16} /><input aria-label="搜索资金账户" value={q} maxLength={120} placeholder="账户编码 / 名称" onChange={event => setQ(event.target.value)} /></label><select aria-label="账户类型" value={filters.accountType} onChange={event => { setFilters(value => ({ ...value, accountType: event.target.value as CashAccountFilters["accountType"] })); setPage(1); }}><option value="">全部类型</option><option value="bank">银行</option><option value="cash">现金</option></select><select aria-label="账户状态" value={filters.status} onChange={event => { setFilters(value => ({ ...value, status: event.target.value as CashAccountFilters["status"] })); setPage(1); }}><option value="">全部状态</option><option value="active">启用</option><option value="archived">归档</option></select><button className="icon-text-btn">查询</button></form>
      <p className={styles.note}>{ledgerMode ? "选择一个账户查看逐笔资金流水；可搜索全部账户，归档账户仍可回查。" : "累计金额仅含系统登记的收付、退款及冲销，不包含期初资金，不代表银行余额。"}</p>
      {list.error ? <p role="alert">{list.error}<button type="button" className="icon-text-btn" onClick={() => setRetry(value => value + 1)}>重试</button></p> : <ConfigurableDataTable<CashAccount> tableId={ledgerMode ? "cash-ledger.accounts" : "cash-accounts.list"} customEntityType="cash_account" tableLabel={ledgerMode ? "选择流水账户" : "资金账户"} rows={list.data?.accounts ?? []} rowKey="id" loading={list.loading} empty="没有符合条件的账户" columns={[
        { key: "code", label: "账户编码", defaultWidth: 150, requiredVisible: true, render: row => <button type="button" className={styles.link} onClick={() => selectAccount(row.id)}>{row.code}</button> },
        { key: "name", label: "名称", defaultWidth: 180, render: row => row.name },
        { key: "type", label: "类型", defaultWidth: 90, render: row => row.accountType === "bank" ? "银行" : "现金" },
        { key: "status", label: "状态", defaultWidth: 90, render: row => row.status === "active" ? "启用" : "归档" },
        { key: "inflow", label: "累计登记收入", defaultWidth: 160, render: row => accountLedgerMoney(row.recordedInflow) },
        { key: "outflow", label: "累计登记支出", defaultWidth: 160, render: row => accountLedgerMoney(row.recordedOutflow) },
        { key: "net", label: "登记净变动", defaultWidth: 160, render: row => accountLedgerMoney(row.recordedNetMovement) },
        { key: "eventCount", label: "记录数", defaultWidth: 100, render: row => row.eventCount },
        { key: "lastDate", label: "最近业务日期", defaultWidth: 140, render: row => row.lastBusinessDate ?? "—" },
        { key: "actions", label: "操作", defaultWidth: 150, requiredVisible: true, allowFreeze: false, render: row => <div className="button-row"><button type="button" className={styles.link} onClick={() => selectAccount(row.id)}>{ledgerMode ? "选择账户" : "详情"}</button>{!ledgerMode && onOpenAccountLedger && <button type="button" className={styles.link} onClick={() => openLedger(row.id)}>资金流水</button>}</div> },
      ]} />}
      <FinancePager key={`accounts:${page}:${pageSize}`} page={page} pageSize={pageSize} total={list.data?.total ?? 0} loading={list.loading} onPage={setPage} onSize={size => { setPageSize(size); setPage(1); }} />
    </article>
    {notice && <p role="status">{notice}</p>}
    {ledgerMode && selected && <><h2 className={styles.selected}>当前账户：{detail.data?.account.name ?? `#${selected}`}</h2><AccountLedgerPanel companyId={companyId} accountId={selected} permissions={permissions} refreshKey={refreshKey} onOpenBill={(billId, direction) => onOpenBill ? onOpenBill(billId, direction) : false} onOpenSource={onOpenSource} /></>}
    {!ledgerMode && selected && <DetailModal title="资金账户详情" onClose={() => setSelected(null)}>{detail.loading ? <p>正在读取…</p> : detail.error ? <p role="alert">{detail.error}</p> : detail.data && <><BusinessValues companyId={companyId} entityType="cash_account" recordId={detail.data.account.id}/><dl className={styles.summary}><dt>编码</dt><dd>{detail.data.account.code}</dd><dt>名称（当前资料）</dt><dd>{detail.data.account.name}</dd><dt>币种</dt><dd>{detail.data.account.currency}</dd><dt>状态</dt><dd>{detail.data.account.status === "active" ? "启用" : "归档"}</dd><dt>累计登记收入</dt><dd>{accountLedgerMoney(detail.data.account.recordedInflow)}</dd><dt>累计登记支出</dt><dd>{accountLedgerMoney(detail.data.account.recordedOutflow)}</dd><dt>登记净变动</dt><dd>{accountLedgerMoney(detail.data.account.recordedNetMovement)}</dd><dt>登记记录数</dt><dd>{detail.data.account.eventCount}</dd><dt>创建人</dt><dd>{detail.data.account.createdBy}</dd><dt>创建时间</dt><dd>{detail.data.account.createdAt}</dd></dl><p className={styles.note}>不包含期初资金，不能据此判断银行可用余额。</p>{onOpenAccountLedger && <button type="button" className="primary-btn" onClick={() => openLedger(selected)}>查看资金流水</button>}{notice && <p role="status">{notice}</p>}</>}</DetailModal>}
  </div>;
}

const initialPaymentFilters: SettlementPaymentFilters = { q: "", dateFrom: "", dateTo: "", direction: "", cashDirection: "", eventType: "", status: "", accountId: null, billId: null, sourceType: "", sourceId: null };
export function SettlementPaymentsView(props: Shared) { return <Payments key={JSON.stringify([props.companyId, [...props.permissions].sort()])} {...props} />; }
function Payments({ companyId, permissions, refreshKey = 0, targetId, targetRequestKey, onOpenBill, onOpenAccountLedger, onOpenSource }: Shared) {
  const canRead = permissions.includes("finance.read"), scope = JSON.stringify([companyId, [...permissions].sort()]);
  const [draft, setDraft] = useState(initialPaymentFilters), [filters, setFilters] = useState(initialPaymentFilters), [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [retry, setRetry] = useState(0), [selected, setSelected] = useState<number | null>(targetId ?? null), [error, setError] = useState("");
  const [accountQuery, setAccountQuery] = useState(""), [accountSearch, setAccountSearch] = useState(""), [accountPage, setAccountPage] = useState(1), [selectedAccount, setSelectedAccount] = useState<CashAccount | null>(null), seenTarget = useRef("");
  useEffect(() => { const key = JSON.stringify([targetId, targetRequestKey]); if (targetId && seenTarget.current !== key) { seenTarget.current = key; const timer = window.setTimeout(() => setSelected(targetId), 0); return () => window.clearTimeout(timer); } }, [targetId, targetRequestKey]);
  const accountFilters: CashAccountFilters = { q: accountSearch, status: "", accountType: "" };
  const accounts = useFinanceRead<CashAccountsListing>(canRead ? `/api/cash-accounts?${queryString({ companyId, page: accountPage, pageSize: 20, q: accountSearch })}` : null, scope, refreshKey, value => checkedAccounts(value, companyId, accountPage, 20, accountFilters));
  const list = useFinanceRead<SettlementPaymentsList>(canRead ? `/api/settlement-payments?${queryString({ companyId, page, pageSize, ...filters })}` : null, scope, refreshKey + retry, value => checkedPayments(value, companyId, page, pageSize, filters));
  const detail = useFinanceRead<SettlementPaymentDetail>(canRead && selected ? `/api/settlement-payments?${queryString({ companyId, id: selected })}` : null, scope, refreshKey + retry, value => { invariant(value?.companyId === companyId && value.payment?.id === selected && Array.isArray(value.relatedEvents) && value.dateBasis === "payment_business_date"); checkedPayment(value.payment); value.relatedEvents.forEach(row => { checkedPayment(row); invariant(row.billId === value.payment.billId && row.accountId === value.payment.accountId); }); return value; });
  const actions = useRef({ live: false, rows: list.data?.rows ?? [], detail: detail.data, onOpenBill, onOpenAccountLedger, onOpenSource });
  useEffect(() => { actions.current = { live: true, rows: list.data?.rows ?? [], detail: detail.data, onOpenBill, onOpenAccountLedger, onOpenSource }; return () => { actions.current.live = false; }; }, [list.data, detail.data, onOpenBill, onOpenAccountLedger, onOpenSource]);
  function visible(paymentId: number) { return actions.current.live && canRead && (actions.current.rows.some(row => row.id === paymentId) || actions.current.detail?.payment.id === paymentId || actions.current.detail?.relatedEvents.some(row => row.id === paymentId)); }
  function selectPayment(paymentId: number) { if (visible(paymentId)) { setSelected(paymentId); setError(""); } }
  function navigate(paymentId: number, callback: (() => boolean | void) | undefined) { if (!visible(paymentId) || !callback) return; if (callback() === false) { setError("目标窗口暂时无法打开，当前详情已保留。"); return; } notifyWorkspaceNavigation(); setSelected(null); setError(""); }
  function billLink(row: SettlementPaymentRecord) { return onOpenBill ? <button type="button" className={styles.link} onClick={() => navigate(row.id, () => actions.current.onOpenBill ? actions.current.onOpenBill(row.billId, row.direction) : false)}>{row.billNumber}</button> : row.billNumber; }
  function sourceLink(row: SettlementPaymentRecord) { if (row.sourceType === "module_record") return "自定义功能 · " + row.sourceNumber; const target = settlementSourceTarget(row, permissions); return target && onOpenSource ? <button type="button" className={styles.link} onClick={() => navigate(row.id, () => actions.current.onOpenSource ? actions.current.onOpenSource(target) : false)}>{row.sourceNumber}</button> : row.sourceNumber; }
  if (!canRead) return noRead;
  const accountRows = accounts.data?.accounts ?? [], accountOptions = selectedAccount && !accountRows.some(row => row.id === selectedAccount.id) ? [selectedAccount, ...accountRows] : accountRows;
  return <div className={styles.stack}>
    <article className="panel"><form data-workspace-filter className={styles.filters} onSubmit={event => { event.preventDefault(); if ((draft.dateFrom && !isStrictCalendarDate(draft.dateFrom)) || (draft.dateTo && !isStrictCalendarDate(draft.dateTo)) || (draft.dateFrom && draft.dateTo && draft.dateFrom > draft.dateTo)) { setError("业务日期范围不正确，请检查起止日期。"); return; } setError(""); setFilters({ ...draft, q: draft.q.trim() }); setPage(1); }}>
      <label className="search-box"><Search size={16} /><input aria-label="搜索收付款记录" maxLength={120} value={draft.q} placeholder="账单 / 来源单 / 往来方 / 凭证" onChange={event => setDraft(value => ({ ...value, q: event.target.value }))} /></label>
      <label>业务日期从<input aria-label="业务日期从" type="date" value={draft.dateFrom} onChange={event => setDraft(value => ({ ...value, dateFrom: event.target.value }))} /></label><label>至<input aria-label="业务日期至" type="date" value={draft.dateTo} onChange={event => setDraft(value => ({ ...value, dateTo: event.target.value }))} /></label>
      <select aria-label="原账单方向" value={draft.direction} onChange={event => setDraft(value => ({ ...value, direction: event.target.value as SettlementPaymentFilters["direction"] }))}><option value="">全部往来</option><option value="receivable">应收</option><option value="payable">应付</option></select>
      <select aria-label="来源类型" value={draft.sourceType} onChange={event => setDraft(value => ({ ...value, sourceType: event.target.value as SettlementPaymentFilters["sourceType"] }))}><option value="">全部来源</option><option value="sales_order">销售订单</option><option value="purchase_receipt">采购收货单</option><option value="module_record">自定义功能</option></select>
      <select aria-label="资金类别" value={draft.cashDirection} onChange={event => setDraft(value => ({ ...value, cashDirection: event.target.value as SettlementPaymentFilters["cashDirection"] }))}><option value="">全部收入支出</option><option value="inflow">收入及其冲销</option><option value="outflow">支出及其冲销</option></select>
      <select aria-label="事件类型" value={draft.eventType} onChange={event => setDraft(value => ({ ...value, eventType: event.target.value as SettlementPaymentFilters["eventType"] }))}><option value="">全部事件</option><option value="payment">收付登记</option><option value="reversal">收付冲销</option><option value="refund">实际退款</option><option value="refund_reversal">退款冲销</option></select>
      <select aria-label="当前冲销状态" value={draft.status} onChange={event => setDraft(value => ({ ...value, status: event.target.value as SettlementPaymentFilters["status"] }))}><option value="">全部状态</option><option value="active">当前未被冲销</option><option value="reversed">当前已被冲销</option></select>
      <select aria-label="筛选资金账户" value={draft.accountId ?? ""} onChange={event => { const value = event.target.value ? Number(event.target.value) : null; setDraft(current => ({ ...current, accountId: value })); setSelectedAccount(accountOptions.find(row => row.id === value) ?? null); }}><option value="">全部账户</option>{accountOptions.map(row => <option key={row.id} value={row.id}>{row.code} · {row.name}{row.status === "archived" ? "（归档）" : ""}</option>)}</select><button className="primary-btn">应用筛选</button><button type="button" className="icon-text-btn" onClick={() => { setDraft(initialPaymentFilters); setFilters(initialPaymentFilters); setSelectedAccount(null); setPage(1); setError(""); }}>清除筛选</button>
    </form>
    <form data-workspace-filter className={styles.filters} onSubmit={event => { event.preventDefault(); setAccountSearch(accountQuery.trim()); setAccountPage(1); }}><label>查找账户<input aria-label="查找筛选账户" value={accountQuery} maxLength={120} onChange={event => setAccountQuery(event.target.value)} placeholder="编码 / 名称" /></label><button className="icon-text-btn">搜索账户</button><button type="button" disabled={accounts.loading || accountPage <= 1} onClick={() => setAccountPage(value => value - 1)}>上一批账户</button><span>{accountPage} / {Math.max(1, Math.ceil((accounts.data?.total ?? 0) / 20))}</span><button type="button" disabled={accounts.loading || accountPage * 20 >= (accounts.data?.total ?? 0)} onClick={() => setAccountPage(value => value + 1)}>下一批账户</button></form>
    {accounts.error && <p role="alert">账户选项：{accounts.error}</p>}{error && <p role="alert">{error}</p>}
    <p className={styles.note}>按每条收付或冲销的业务日期筛选。当前冲销状态可能发生在所选日期之后；负数冲销仍计入原收入或支出类别。账户和操作人名称为当前资料。</p>
    <div className={styles.filters}><SettlementPaymentsExportButton companyId={companyId} filters={filters} canExport={canRead && permissions.includes("reports.export")} disabled={list.loading || !!list.error || !list.data} /></div>
    <div className={styles.totals}>{list.data?.summary.map(row => <div key={row.currency}><strong>{row.currency} · {row.count} 条</strong><span>登记收入 {accountLedgerMoney(row.inflow)}</span><span>登记支出 {accountLedgerMoney(row.outflow)}</span><span>登记净变动 {accountLedgerMoney(row.netMovement)}</span></div>)}</div>
    {list.error ? <p role="alert">{list.error}<button className="icon-text-btn" onClick={() => setRetry(value => value + 1)}>重试</button></p> : <ConfigurableDataTable<SettlementPaymentRecord> tableId="settlement-payments.list" customEntityType="settlement_payment" tableLabel="收付款记录" rows={list.data?.rows ?? []} rowKey="id" loading={list.loading} empty="没有符合条件的收付款记录" columns={[
      { key: "id", label: "登记编号", defaultWidth: 110, requiredVisible: true, render: row => <button className={styles.link} onClick={() => selectPayment(row.id)}>#{row.id}</button> },
      { key: "date", label: "业务日期", defaultWidth: 130, render: row => row.businessDate },
      { key: "type", label: "登记类型", defaultWidth: 150, render: row => accountLedgerEventLabel(row) },
      { key: "bill", label: "账单", defaultWidth: 190, render: billLink },
      { key: "source", label: "来源单据", defaultWidth: 190, render: sourceLink },
      { key: "party", label: "往来方", defaultWidth: 180, render: row => row.partyName },
      { key: "account", label: "账户", defaultWidth: 180, render: row => onOpenAccountLedger ? <button className={styles.link} onClick={() => navigate(row.id, () => actions.current.onOpenAccountLedger ? actions.current.onOpenAccountLedger(row.accountId) : false)}>{row.accountName}</button> : row.accountName },
      { key: "currency", label: "币种", defaultWidth: 80, render: row => row.currency },
      { key: "amount", label: "原登记金额", defaultWidth: 150, render: row => accountLedgerMoney(row.amount) },
      { key: "inflow", label: "登记收入", defaultWidth: 150, render: row => accountLedgerMoney(row.inflow) },
      { key: "outflow", label: "登记支出", defaultWidth: 150, render: row => accountLedgerMoney(row.outflow) },
      { key: "net", label: "净变动", defaultWidth: 150, render: row => accountLedgerMoney(row.netMovement) },
      { key: "status", label: "当前冲销状态", defaultWidth: 150, render: row => row.status === "reversed" ? "已被冲销" : "未被冲销" },
      { key: "reference", label: "凭证 / 参考号", defaultWidth: 180, render: row => row.reference || "—" },
      { key: "actor", label: "登记人", defaultWidth: 120, render: row => row.createdBy },
      { key: "actions", label: "操作", defaultWidth: 90, requiredVisible: true, allowFreeze: false, render: row => <button className={styles.link} onClick={() => selectPayment(row.id)}>详情</button> },
    ]} />}
    <FinancePager key={`payments:${page}:${pageSize}`} page={page} pageSize={pageSize} total={list.data?.total ?? 0} loading={list.loading} onPage={setPage} onSize={size => { setPageSize(size); setPage(1); }} />
    </article>
    {selected && <DetailModal title={`收付款登记 #${selected}`} onClose={() => { setSelected(null); setError(""); }}>{detail.loading ? <p>正在读取…</p> : detail.error ? <p role="alert">{detail.error}</p> : detail.data && <><BusinessValues companyId={companyId} entityType="settlement_payment" recordId={detail.data.payment.id}/><dl className={styles.summary}><dt>业务日期</dt><dd>{detail.data.payment.businessDate}</dd><dt>类型</dt><dd>{accountLedgerEventLabel(detail.data.payment)}</dd><dt>账单</dt><dd>{billLink(detail.data.payment)}</dd><dt>来源单据</dt><dd>{sourceLink(detail.data.payment)}</dd><dt>往来方</dt><dd>{detail.data.payment.partyName}</dd><dt>账户</dt><dd>{onOpenAccountLedger ? <button className={styles.link} onClick={() => navigate(detail.data!.payment.id, () => actions.current.onOpenAccountLedger ? actions.current.onOpenAccountLedger(detail.data!.payment.accountId) : false)}>{detail.data.payment.accountName}</button> : detail.data.payment.accountName}</dd><dt>原登记金额</dt><dd>{detail.data.payment.currency} {accountLedgerMoney(detail.data.payment.amount)}</dd><dt>登记净变动</dt><dd>{accountLedgerMoney(detail.data.payment.netMovement)}</dd><dt>凭证 / 参考号</dt><dd>{detail.data.payment.reference || "—"}</dd><dt>原因</dt><dd>{detail.data.payment.reason || "—"}</dd><dt>备注</dt><dd>{detail.data.payment.notes || "—"}</dd><dt>登记人 / 时间</dt><dd>{detail.data.payment.createdBy} · {detail.data.payment.createdAt}</dd></dl><h3>关联原登记与冲销</h3>{detail.data.relatedEvents.length ? <ul>{detail.data.relatedEvents.map(row => <li key={row.id}><button className={styles.link} onClick={() => selectPayment(row.id)}>#{row.id} · {accountLedgerEventLabel(row)} · {row.businessDate}</button> · {accountLedgerMoney(row.amount)}</li>)}</ul> : <p>没有关联冲销记录。</p>}<p className={styles.note}>登记实际收付、退款或冲销，请打开对应账单核对后操作；此处不发起银行转账。</p>{error && <p role="alert">{error}</p>}</>}</DetailModal>}
  </div>;
}
