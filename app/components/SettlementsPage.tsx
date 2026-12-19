"use client";
import OperationsExportButton from "./OperationsExportButton";
import { BusinessFields, BusinessValues, businessFieldPayload } from "./BusinessFields";
import ConfigurableDataTable from "./ConfigurableDataTable";
import AccountLedgerDialog from "./AccountLedgerDialog";
import { CashAccountsView, SettlementPaymentsView } from "./FinanceWorkspaceViews";
import SettlementBillEntries from "./SettlementBillEntries";
import type { SettlementBillsListing, SettlementBillDetailResponse } from "../../lib/settlement-bills-types";
import type { SettlementSourcesResult } from "../../lib/settlement-sources";
import type { CashAccountsListing } from "../../lib/cash-accounts-types";
import PendingOperationRecoveryNotice from "./PendingOperationRecoveryNotice";
import { usePendingOperationRecovery, type RecoveredOperation } from "./usePendingOperationRecovery";

import { AlertCircle, ArrowDownLeft, ArrowUpRight, CheckCircle2, ChevronLeft, ChevronRight, Plus, RefreshCw, Search, Wallet, X } from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import ModalLayer, { notifyWorkspaceNavigation, notifyWorkspaceFormSaved } from "./ModalLayer";
import { businessToday, isStrictCalendarDate } from "../../lib/business-date";
import styles from "./PurchasingPage.module.css";
import ledger from "./SettlementsPage.module.css";
import { settlementSourceTarget, type SourceTarget } from "../../lib/business-source-navigation";

export type SettlementsView = "receivable" | "payable" | "payments" | "accounts" | "ledger";
type Props = { currentUserId: number; companyId: number; permissions: string[]; view?: SettlementsView; onChanged?: () => void | Promise<void>; onOpenSource?: (target: SourceTarget) => boolean | void; onOpenBill?: (id: number, direction: Direction) => boolean | void; onOpenAccountLedger?: (accountId: number) => boolean | void; detailTarget?: { id?: number; customerId?: number; accountId?: number; paymentId?: number; sourceType?: SourceType; sourceId?: number; requestKey?: string | number } };
type Direction = "receivable" | "payable";
type Tab = Direction | "accounts";
type SourceType = "sales_order" | "purchase_receipt";
type SourceScope = { sourceType: SourceType; sourceId: number };
type Source = { id: number; sourceType: SourceType; sourceNumber: string; partyName: string; businessDate: string; amount: string; creditAmount: string; confirmedAmount: string; availableAmount: string; legacyPaymentStatus: string; openingMigrationRequired: boolean; sourceRevision: number | null };
type Account = { id: number; code: string; name: string; accountType: "cash" | "bank"; currency: "CNY"; status: string; recordedInflow: string; recordedOutflow: string; recordedNetMovement: string };
type Payment = { id: number; billId: number; accountId: number; accountName: string; eventType: "payment" | "reversal" | "refund" | "refund_reversal"; amount: string; businessDate: string; reference: string; notes: string; reason: string; reversalOfId: number | null; reversed: boolean; createdBy: string; createdAt: string };
type Credit = { id: number; creditNumber: string; returnId: number; kind: "sales_return" | "purchase_return"; businessDate: string; amount: string; reason: string };
type Bill = { id: number; billNumber: string; direction: Direction; sourceType: SourceType | "module_record"; sourceId: number; sourceInventoryDocumentId?: number | null; sourceNumber: string; partyName: string; businessDate: string; dueDate: string | null; overdueDays?: number | null; latestLedgerDate?: string; amount: string; creditAmount: string; netAmount: string; paidAmount: string; remainingAmount: string; refundDueAmount: string; status: "open" | "partial" | "settled" | "cancelled" | "refund_due"; revision: number; notes: string; cancelReason: string; createdBy: string; createdAt: string; payments?: Payment[]; credits?: Credit[] };
type ListPayload = { bills: Bill[]; total: number; page: number; pageSize: number; accounts: Account[]; sources: Source[] };
type MutationPayload = { bill?: Bill; account?: Account; payment?: Payment; replayed: boolean };
type Mode = "detail" | "create_bill" | "create_account" | "pay" | "refund" | "reverse_payment" | "reverse_refund" | "cancel_bill" | null;
type Errors = Record<string, string>;
type MutationAction = Exclude<Mode, "detail" | null>;
type MutationBody = Record<string, unknown> & { companyId: number; action: MutationAction };
const BILL_STATUS = { open: "未结清", partial: "部分结清", settled: "已结清", cancelled: "已撤销", refund_due: "待实际退款" };
const SOURCE_LABEL = { sales_order: "销售订单", purchase_receipt: "采购收货单", module_record: "自定义功能记录" };

function cents(value: string): bigint {
  if (value.startsWith("-")) return -cents(value.slice(1));
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole || "0") * BigInt(100) + BigInt(fraction.padEnd(2, "0").slice(0, 2));
}
function amountError(value: string): string {
  if (!/^\d{1,14}(?:\.\d{1,2})?$/.test(value.trim())) return "请输入金额，最多14位整数和2位小数";
  return cents(value.trim()) > BigInt(0) ? "" : "金额必须大于0";
}
function money(value: string): string {
  const [whole, fraction = ""] = String(value || "0").split(".");
  return `¥${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction.padEnd(2, "0").slice(0, 2)}`;
}
function sourceKey(source: Source): string { return `${source.sourceType}:${source.id}`; }
function targetSourceScope(target: Props["detailTarget"], view?: SettlementsView): SourceScope | null {
  if (!target || !positiveId(target.sourceId) || !["sales_order", "purchase_receipt"].includes(target.sourceType ?? "")) return null;
  const direction = target.sourceType === "sales_order" ? "receivable" : "payable";
  return view && view !== direction ? null : { sourceType: target.sourceType!, sourceId: target.sourceId };
}
function checkedSource(value: Source, scope: SourceScope): Source {
  if (!value || value.id !== scope.sourceId || value.sourceType !== scope.sourceType || !value.sourceNumber || !isStrictCalendarDate(value.businessDate)
    || ![value.amount, value.creditAmount, value.confirmedAmount].every(validMoney) || !/^-?\d+(?:\.\d{1,2})?$/.test(value.availableAmount) || typeof value.openingMigrationRequired !== "boolean"
    || (value.sourceType === "sales_order" ? !positiveId(value.sourceRevision) : value.sourceRevision !== null)) throw new Error("来源单据与当前选择不一致，请重新核对");
  return value;
}
async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new SettlementRequestError(typeof payload?.error === "string" ? payload.error : `请求失败（${response.status}），请重试`, response.status, payload?.code);
  return payload as T;
}
class SettlementRequestError extends Error { constructor(message: string, public status: number, public code?: string) { super(message); } }
function positiveId(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0; }
function validMoney(value: unknown): value is string { return typeof value === "string" && /^\d+(?:\.\d{1,2})?$/.test(value); }
function equalMoney(left: unknown, right: unknown) { return validMoney(left) && validMoney(right) && cents(left) === cents(right); }
function checkedPayment(value: Payment): Payment {
  if (!value || !positiveId(value.id) || !positiveId(value.billId) || !positiveId(value.accountId) || !["payment", "refund", "reversal", "refund_reversal"].includes(value.eventType)
    || !validMoney(value.amount) || cents(value.amount) <= BigInt(0) || !isStrictCalendarDate(value.businessDate) || typeof value.reversed !== "boolean"
    || !(value.reversalOfId === null || positiveId(value.reversalOfId))) throw new Error("收付款回执不完整，尚不能确认本次结果");
  return value;
}
function checkedBill(value: Bill, withPayments = false): Bill {
  if (!value || !positiveId(value.id) || !positiveId(value.revision) || !positiveId(value.sourceId) || !value.billNumber || !["sales_order", "purchase_receipt", "module_record"].includes(value.sourceType)
    || !["receivable", "payable"].includes(value.direction)
    || (value.sourceType !== "module_record" && value.direction !== (value.sourceType === "sales_order" ? "receivable" : "payable")) || !Object.hasOwn(BILL_STATUS, value.status) || !isStrictCalendarDate(value.businessDate)
    || ![value.amount, value.creditAmount, value.netAmount, value.paidAmount, value.remainingAmount, value.refundDueAmount].every(validMoney)
    || (value.dueDate !== null && !isStrictCalendarDate(value.dueDate))) throw new Error("账单响应不完整，请重新读取核对");
  if (withPayments && (!Array.isArray(value.payments) || new Set(value.payments.map(payment => payment.id)).size !== value.payments.length)) throw new Error("账单收付款明细缺失或重复");
  value.payments?.forEach(payment => { checkedPayment(payment); if (payment.billId !== value.id) throw new Error("收付款记录与账单不一致"); });
  return value;
}
function checkedList(value: ListPayload): ListPayload {
  if (!value || !Array.isArray(value.bills) || !Array.isArray(value.accounts) || !Array.isArray(value.sources) || !Number.isSafeInteger(value.total) || value.total < 0) throw new Error("往来台账响应不完整，请重新加载");
  value.bills.forEach(bill => checkedBill(bill)); return value;
}
function checkedMutation(value: MutationPayload, payload: MutationBody, before: Bill | null, original: Payment | null): MutationPayload {
  if (!value || typeof value.replayed !== "boolean") throw new Error("提交回执不完整，尚不能确认本次结果");
  if (payload.action === "create_account") {
    const account = value.account;
    if (!account || !positiveId(account.id) || account.code !== payload.code || account.name !== payload.name || account.accountType !== payload.accountType || account.currency !== "CNY" || account.status !== "active") throw new Error("资金账户回执与本次提交不一致");
    return value;
  }
  const bill = checkedBill(value.bill!, true);
  if (payload.action === "create_bill") {
    if (bill.sourceId !== payload.sourceId || bill.sourceType !== payload.sourceType || !equalMoney(bill.amount, payload.amount) || bill.businessDate !== payload.businessDate || bill.dueDate !== (payload.dueDate ?? null) || bill.revision !== 1 || bill.status !== "open" || bill.payments!.length !== 0) throw new Error("账单回执与本次确认内容不一致");
    return value;
  }
  if (!before || bill.id !== payload.billId || bill.id !== before.id || bill.revision !== Number(payload.revision) + 1 || bill.sourceType !== before.sourceType || bill.sourceId !== before.sourceId || !equalMoney(bill.amount, before.amount)) throw new Error("账单回执不是本次操作的确切修订");
  if (payload.action === "cancel_bill") {
    if (bill.status !== "cancelled" || bill.cancelReason !== payload.reason) throw new Error("撤销账单回执不完整"); return value;
  }
  const payment = checkedPayment(value.payment!), reversing = payload.action === "reverse_payment" || payload.action === "reverse_refund";
  const expectedType = payload.action === "pay" ? "payment" : payload.action === "refund" ? "refund" : payload.action === "reverse_payment" ? "reversal" : "refund_reversal";
  if (payment.billId !== bill.id || payment.eventType !== expectedType || payment.businessDate !== payload.businessDate || payment.reversed
    || payment.accountId !== (reversing ? original?.accountId : payload.accountId) || !equalMoney(payment.amount, reversing ? original?.amount : payload.amount)
    || payment.reversalOfId !== (reversing ? payload.paymentId : null) || before.payments?.some(item => item.id === payment.id)
    || (reversing && (!original || original.id !== payload.paymentId || original.eventType !== (payload.action === "reverse_payment" ? "payment" : "refund")))) throw new Error("收付或冲销回执与本次操作不一致");
  const included = bill.payments!.filter(item => item.id === payment.id);
  if (included.length !== 1 || ["billId", "accountId", "eventType", "amount", "businessDate", "reversalOfId"].some(key => included[0][key as keyof Payment] !== payment[key as keyof Payment])) throw new Error("账单明细未包含确切的本次收付记录");
  if (reversing && !bill.payments!.some(item => item.id === original!.id && item.reversed && item.accountId === original!.accountId && equalMoney(item.amount, original!.amount))) throw new Error("原收付记录尚未确认冲销");
  return value;
}
function FieldError({ message }: { message?: string }) {
  return message ? <span className={styles.fieldError} role="alert">{message}</span> : null;
}
function Modal({ title, busy, onClose, children }: { title: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  type DismissAction = { button: HTMLButtonElement; layer: HTMLDivElement } | { close: true };
  const dirty = useRef(false), pending = useRef<DismissAction | null>(null), accepted = useRef<DismissAction | null>(null);
  const restoreFocus = useRef<HTMLElement | null>(null), current = useRef({ live: false, busy, onClose });
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  useLayoutEffect(() => { current.current = { live: true, busy, onClose }; }, [busy, onClose]);
  useLayoutEffect(() => () => { current.current.live = false; pending.current = null; accepted.current = null; restoreFocus.current = null; }, []);
  // Resume the original cancel/back action only after React has removed `inert`.
  // Replaying the button preserves its original handler rather than guessing its intent.
  useLayoutEffect(() => {
    if (confirmDiscard || !current.current.live) return;
    const action = accepted.current; accepted.current = null;
    if (action && !current.current.busy) {
      if ("close" in action) current.current.onClose();
      else if (action.button.isConnected && action.layer.contains(action.button) && !action.button.matches(":disabled")) action.button.click();
    } else if (restoreFocus.current?.isConnected && !current.current.busy) restoreFocus.current.focus({ preventScroll: true });
    restoreFocus.current = null;
  }, [confirmDiscard]);
  function askDiscard(action: DismissAction) {
    if (!current.current.live || current.current.busy || pending.current) return;
    pending.current = action; setConfirmDiscard(true);
  }
  function continueEditing() {
    if (!current.current.live) return;
    const action = pending.current; pending.current = null; accepted.current = null;
    if (action && "button" in action) restoreFocus.current = action.button;
    setConfirmDiscard(false);
  }
  function discard() {
    if (!current.current.live || current.current.busy || !pending.current) return;
    accepted.current = pending.current; pending.current = null; dirty.current = false; setConfirmDiscard(false);
  }
  return <ModalLayer data-business-dialog="true" data-busy={String(busy)} onFormSaved={() => { dirty.current = false; pending.current = null; accepted.current = null; setConfirmDiscard(false); }} className="modal-layer" role="dialog" aria-modal="true" aria-label={title}
    onChangeCapture={event => {
      if (!event.currentTarget.contains(event.target as Node)) return;
      const target = event.target as Element;
      if (target.closest("form") && !target.closest('[data-workspace-filter],input[type="search"],[readonly],:disabled')) dirty.current = true;
    }}
    onClickCapture={event => {
      if (!event.currentTarget.contains(event.target as Node)) return;
      const target = event.target as Element;
      if (target.closest("[data-finance-discard-confirmation]")) return;
      if (target.closest(":disabled") || pending.current) { event.preventDefault(); event.stopPropagation(); return; }
      const button = target.closest<HTMLButtonElement>("button[data-dialog-dismiss],button[data-dialog-navigation]");
      if (button && (current.current.busy || dirty.current)) {
        event.preventDefault(); event.stopPropagation();
        if (!current.current.busy) askDiscard({ button, layer: event.currentTarget });
        return;
      }
      if (target.closest("[data-dirty-action]")) dirty.current = true;
    }}
    onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation();
      if (pending.current) { continueEditing(); return; }
      if (!current.current.live || current.current.busy) return;
      if (dirty.current) askDiscard({ close: true }); else current.current.onClose();
    }}>
    <button className="modal-backdrop" aria-label="关闭弹窗" disabled={busy || confirmDiscard} data-dialog-dismiss onClick={onClose} />
    <div className={`modal-card ${styles.modal}`} tabIndex={-1} inert={confirmDiscard} aria-hidden={confirmDiscard || undefined}><div className={`panel-title ${styles.modalTitle}`}><h2>{title}</h2><button className="icon-only" type="button" aria-label="关闭" disabled={busy} data-dialog-dismiss onClick={onClose}><X size={19} /></button></div>{children}</div>
    {confirmDiscard && <div className={ledger.discardOverlay} data-finance-discard-confirmation>
      <button className={ledger.discardBackdrop} type="button" tabIndex={-1} aria-label="继续编辑，不放弃草稿" onClick={continueEditing} />
      <section className={ledger.discardCard} role="alertdialog" aria-modal="true" aria-label="放弃未保存内容？">
        <h3>放弃未保存内容？</h3><p>当前填写的内容还没有保存。继续编辑可保留输入；放弃后不会新增账单或收付款记录。</p>
        <div className={ledger.discardActions}><button className="secondary-btn" type="button" autoFocus onClick={continueEditing}>继续编辑</button><button className="danger-btn" type="button" disabled={busy} onClick={discard}>放弃并返回</button></div>
      </section>
    </div>}
  </ModalLayer>;
}

export function SettlementsPage(props: Props) { return <SettlementsWorkspace key={`${props.currentUserId}:${props.companyId}`} {...props} />; }

function SettlementsWorkspace({ currentUserId, companyId, permissions, view, onChanged, detailTarget, onOpenSource, onOpenBill, onOpenAccountLedger }: Props) {
  const canRead = permissions.includes("finance.read");
  const canWrite = canRead && permissions.includes("payments.write");
  const canCorrect = canWrite && permissions.includes("finance.correct");
  const permissionScope = [...permissions].sort().join("|");
  const [readRefresh, setReadRefresh] = useState(0);
  const navigation = useRef({ onOpenBill, onOpenAccountLedger });
  useEffect(() => { navigation.current = { onOpenBill, onOpenAccountLedger }; }, [onOpenBill, onOpenAccountLedger]);
  const seenTarget = useRef("");
  const [tab, setTab] = useState<Tab>(view === "payable" ? "payable" : view === "accounts" ? "accounts" : "receivable");
  const standaloneRead = view === "accounts" || view === "payments" || view === "ledger" || (!view && tab === "accounts");
  const [loadedData, setData] = useState<ListPayload>({ bills: [], total: 0, page: 1, pageSize: 20, accounts: [], sources: [] });
  const [dataKey, setDataKey] = useState("");
  const [billSummary, setBillSummary] = useState<SettlementBillsListing | null>(null);
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [customerFilter, setCustomerFilter] = useState<number | null>(null);
  const [sourceScope, setSourceScope] = useState<SourceScope | null>(() => targetSourceScope(detailTarget, view));
  const [scopeSource, setScopeSource] = useState<{ key: string; source: Source | null; error: string }>({ key: "", source: null, error: "" });
  const sourceScopeKey = JSON.stringify([companyId, permissionScope, sourceScope?.sourceType, sourceScope?.sourceId]);
  const currentScopeSource = scopeSource.key === sourceScopeKey ? scopeSource : null;
  const sourceScopeRef = useRef(sourceScope);
  useLayoutEffect(() => { sourceScopeRef.current = sourceScope; }, [sourceScope]);
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [jump, setJump] = useState("1");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [mode, setMode] = useState<Mode>(null);
  const [ledgerAccountId, setLedgerAccountId] = useState<number | null>(null);
  const [detail, setDetail] = useState<Bill | null>(null);
  const currentDetail = useRef<Bill | null>(null);
  useEffect(() => { currentDetail.current = detail; }, [detail]);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [modalError, setModalError] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);
  const recoveryRefreshing = useRef(false);
  const busyRef = useRef(false);
  const committed = useRef(false), modeRef = useRef<Mode>(null);
  const active = useRef({ mounted: true, currentUserId, companyId, permissionScope, epoch: 0 });
  const listSequence = useRef(0), searchSequence = useRef(0);
  const modalBody = useRef<HTMLDivElement>(null);
  const detailSequence = useRef(0);
  const requestIdentity = useRef<{ signature: string; key: string; payload: MutationBody; before: Bill | null; original: Payment | null; uncertain: boolean } | null>(null);
  const locked = busy || uncertain;
  const [sources, setSources] = useState<Source[]>([]);
  const [sourcePool, setSourcePool] = useState<Source[]>([]);
  const [sourceId, setSourceId] = useState("");
  const [sourceQuery, setSourceQuery] = useState("");
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourcePage, setSourcePage] = useState(1), [sourceTotal, setSourceTotal] = useState(0), [sourceAppliedQuery, setSourceAppliedQuery] = useState("");
  const [accountQuery, setAccountQuery] = useState(""), [accountPage, setAccountPage] = useState(1), [accountTotal, setAccountTotal] = useState(0), [accountLoading, setAccountLoading] = useState(false), [accountError, setAccountError] = useState("");
  const [accountAppliedQuery, setAccountAppliedQuery] = useState("");
  const accountSequence = useRef(0);
  const [businessDate, setBusinessDate] = useState(() => businessToday());
  const [dueDate, setDueDate] = useState("");
  const [amount, setAmount] = useState("");
  const [notes, setNotes] = useState("");
  const [reference, setReference] = useState("");
  const [accountId, setAccountId] = useState("");
  const [accountCode, setAccountCode] = useState("");
  const [accountName, setAccountName] = useState("");
  const [accountType, setAccountType] = useState<"cash" | "bank">("bank");
  const [reason, setReason] = useState("");
  const [reverseTarget, setReverseTarget] = useState<Payment | null>(null);
  const today = businessToday();
  const queryKey = JSON.stringify([companyId, permissionScope, page, pageSize, query, status, tab, customerFilter, sourceScope?.sourceType, sourceScope?.sourceId]);
  const data = dataKey === queryKey ? loadedData : { ...loadedData, bills: [], total: 0 };
  const totalPages = Math.max(1, Math.ceil(data.total / pageSize));
  const selectedSource = sourcePool.find(source => sourceKey(source) === sourceId);
  const expectedSourceType: SourceType = tab === "payable" ? "purchase_receipt" : "sales_order";
  const candidates = mergeSources(sources, selectedSource ? [selectedSource] : []).filter(source => source.sourceType === expectedSourceType);
  const accounts = data.accounts.filter(account => !query || `${account.code} ${account.name}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const activeAccounts = data.accounts.filter(account => account.status === "active");
  const flowName = detail?.direction === "payable" ? "付款" : "收款";
  const refundName = detail?.direction === "payable" ? "收到供应商退款" : "向客户退款";
  const isReversal = mode === "reverse_payment" || mode === "reverse_refund";
  const billName = tab === "payable" ? "应付" : "应收";
  const latestLedgerDate = detail?.latestLedgerDate || (detail ? [detail.businessDate, ...(detail.payments || []).map(payment => payment.businessDate), ...(detail.credits || []).map(credit => credit.businessDate)].sort().at(-1) || detail.businessDate : "");
  const recovery = usePendingOperationRecovery({ userId: currentUserId, companyId, module: "settlements" }, { onRecovered: handleRecovered });
  const recoveryNotice = { ...recovery,
    lookup: (id: string) => usable() && !busyRef.current ? recovery.lookup(id) : Promise.resolve(),
    stop: (id: string, confirmation: { confirmed: true }) => usable() && !busyRef.current ? recovery.stop(id, confirmation) : Promise.resolve(),
  };
  const blocksNew = recovering || recovery.blocksNewOperation(activeRequestId ?? undefined);

  useEffect(() => {
    const scope = active.current, reads = [detailSequence, searchSequence, listSequence, accountSequence]; scope.mounted = true; scope.currentUserId = currentUserId; scope.companyId = companyId; scope.permissionScope = permissionScope;
    const epoch = ++scope.epoch;
    if (busyRef.current && requestIdentity.current) { requestIdentity.current.uncertain = true; recovery.markUncertain(requestIdentity.current.key); }
    busyRef.current = false; recoveryRefreshing.current = false;
    queueMicrotask(() => { if (!scope.mounted || scope.epoch !== epoch) return; setUncertain(!!requestIdentity.current?.uncertain); setBusy(false); setRecovering(false); setDetailLoading(false); setSourceLoading(false); });
    return () => { scope.mounted = false; scope.epoch++; reads.forEach(sequence => { sequence.current++; }); };
    // Recovery keeps the same user/company scope through permission changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUserId, companyId, permissionScope]);
  const reloadList = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++listSequence.current, epoch = active.current.epoch;
    const current = () => active.current.mounted && active.current.companyId === companyId && active.current.permissionScope === permissionScope && active.current.epoch === epoch && sequence === listSequence.current && !signal?.aborted;
    if (!canRead || !current()) return;
    if (standaloneRead) { setReadRefresh(value => value + 1); setLoading(false); setLoadError(""); return; }
    setLoading(true); setLoadError(""); setJump(String(page));
    try {
      const params = new URLSearchParams({ companyId: String(companyId), page: String(page), pageSize: String(pageSize) });
      if (customerFilter) params.set("customerId", String(customerFilter));
      if (sourceScope) { params.set("sourceType", sourceScope.sourceType); params.set("sourceId", String(sourceScope.sourceId)); }
      if (tab !== "accounts") { params.set("direction", tab); params.set("q", query); if (status) params.set("status", status); }
      const payload = await requestJson<SettlementBillsListing>(`/api/settlement-bills?${params}`, { signal });
      if (payload?.companyId !== companyId || payload.page !== page || payload.pageSize !== pageSize || payload.filters?.direction !== tab || payload.filters?.q !== query || payload.filters?.status !== status || payload.filters?.customerId !== customerFilter || !Array.isArray(payload.summary) || payload.balanceBasis !== "current_confirmed_bills") throw new Error("账款列表与当前查询不一致，请刷新");
      if ((payload.filters.sourceType ?? "") !== (sourceScope?.sourceType ?? "") || (payload.filters.sourceId ?? null) !== (sourceScope?.sourceId ?? null)
        || (sourceScope && payload.bills.some(bill => bill.sourceType !== sourceScope.sourceType || bill.sourceId !== sourceScope.sourceId))) throw new Error("账款响应超出本单来源范围，请刷新核对");
      checkedList({ ...payload, accounts: [], sources: [] });
      if (!current()) return;
      if (payload.summary.some(summary => summary.direction !== tab || summary.currency !== "CNY" || ![summary.billCount, summary.cancelledBillCount, summary.outstandingBillCount].every(value => Number.isSafeInteger(value) && value >= 0) || ![summary.amount, summary.creditAmount, summary.netAmount, summary.paidAmount, summary.remainingAmount, summary.refundDueAmount].every(validMoney) || !summary.aging || !["not_due", "overdue_1_30", "overdue_31_60", "overdue_61_90", "overdue_91_plus", "no_due_date"].every(key => validMoney(summary.aging[key as keyof typeof summary.aging])))) throw new Error("账龄汇总响应不完整，请刷新核对");
      setData(current => ({ ...payload, accounts: current.accounts, sources: current.sources })); setBillSummary(payload); setDataKey(queryKey);
    } catch (error) { if (current()) setLoadError(error instanceof Error ? error.message : "往来台账加载失败"); throw error; }
    finally { if (current()) setLoading(false); }
  }, [companyId, permissionScope, canRead, page, pageSize, query, status, tab, customerFilter, sourceScope, standaloneRead, queryKey]);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => { void reloadList(controller.signal).catch(() => {}); }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [reloadList, refresh]);

  useEffect(() => {
    if (!canRead || !sourceScope) return;
    const controller = new AbortController(), epoch = active.current.epoch;
    const current = () => !controller.signal.aborted && active.current.mounted && active.current.companyId === companyId && active.current.permissionScope === permissionScope && active.current.epoch === epoch;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ companyId: String(companyId), sourceType: sourceScope.sourceType, id: String(sourceScope.sourceId) });
      void requestJson<SettlementSourcesResult>(`/api/settlement-sources?${params}`, { signal: controller.signal }).then(payload => {
        if (!current()) return;
        if (payload?.companyId !== companyId || !("source" in payload)) throw new Error("来源读取响应不完整");
        setScopeSource({ key: sourceScopeKey, source: checkedSource(payload.source, sourceScope), error: "" });
      }).catch(error => { if (current()) setScopeSource({ key: sourceScopeKey, source: null, error: error instanceof SettlementRequestError && error.status === 404 ? "此来源当前不可新增账单（可能属于历史迁移、已取消或无可确认金额）；下方已有账单仍可查看。" : error instanceof Error ? error.message : "来源读取失败，请刷新重试" }); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [companyId, permissionScope, canRead, sourceScope, sourceScopeKey, refresh]);

  useEffect(() => {
    if (!mode || (!modalError && !Object.values(errors).some(Boolean))) return;
    const frame = window.requestAnimationFrame(() => {
      const field = modalBody.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
      const target = field || modalBody.current?.querySelector<HTMLElement>('[role="alert"]');
      field?.focus(); target?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [mode, errors, modalError]);

  function fieldCheck(key: string, message: string) { setErrors(current => ({ ...current, [key]: message })); }
  function hasPendingForm() { return modeRef.current !== null && modeRef.current !== "detail"; }
  function usable() { return active.current.mounted && active.current.currentUserId === currentUserId && active.current.companyId === companyId && active.current.permissionScope === permissionScope; }
  function changeTab(next: Tab) { if (view || !usable() || busyRef.current || requestIdentity.current?.uncertain || hasPendingForm()) return; setTab(next); setPage(1); setQuery(""); setQueryInput(""); setStatus(""); setSourceScope(null); if (next !== "receivable") setCustomerFilter(null); }
  function closeModal() {
    if (!usable() || busyRef.current || requestIdentity.current?.uncertain) return;
    detailSequence.current++; searchSequence.current++; accountSequence.current++; modeRef.current = null; setMode(null); setModalError(""); setErrors({}); requestIdentity.current = null; setActiveRequestId(null); setSourceLoading(false); setAccountLoading(false); setDetailLoading(false);
  }
  function sourceLink(label: string, target: SourceTarget | null) {
    return target && onOpenSource ? <button type="button" data-dialog-dismiss className={styles.link} disabled={busy || (mode !== null && mode !== "detail")} title="在独立窗口中打开来源单据" onClick={() => {
      if (!usable() || busyRef.current || requestIdentity.current?.uncertain || hasPendingForm()) return;
      if (onOpenSource(target) === false) return;
      notifyWorkspaceNavigation(); closeModal();
    }}>{label}</button> : label;
  }
  const resetForm = useCallback(() => {
    detailSequence.current++; searchSequence.current++; accountSequence.current++; committed.current = false; setDetailLoading(false); setSourceLoading(false); setAccountLoading(false); setAccountError(""); setUncertain(false);
    setErrors({}); setModalError(""); setBusinessDate(businessToday()); setAmount(""); setNotes(""); setReason(""); setReference(""); requestIdentity.current = null; setActiveRequestId(null);
  }, [setDetailLoading, setSourceLoading, setAccountLoading, setAccountError, setUncertain, setErrors, setModalError, setBusinessDate, setAmount, setNotes, setReason, setReference, setActiveRequestId]);
  function openCreateBill() {
    if (!usable() || !canWrite || busyRef.current || recoveryRefreshing.current || requestIdentity.current?.uncertain || hasPendingForm() || recovery.blocksNewOperation()) return;
    if (sourceScopeRef.current !== sourceScope || (sourceScope && (!currentScopeSource?.source || currentScopeSource.source.openingMigrationRequired || cents(currentScopeSource.source.availableAmount) <= BigInt(0)))) return;
    resetForm(); modeRef.current = "create_bill"; setDetailId(null); setSourceId(""); setSourceQuery(""); setSourceAppliedQuery(""); setSourcePage(1); setSourceTotal(0); setDueDate(""); setSources([]); setSourcePool([]); setMode("create_bill"); void searchSources(1, "");
  }
  function openCreateAccount() {
    if (!usable() || !canWrite || busyRef.current || recoveryRefreshing.current || requestIdentity.current?.uncertain || hasPendingForm() || recovery.blocksNewOperation()) return;
    resetForm(); modeRef.current = "create_account"; setDetailId(null); setAccountCode(""); setAccountName(""); setAccountType("bank"); setMode("create_account");
  }
  const openDetail = useCallback(async (id: number, scopedCustomer?: number) => {
    if (!canRead || !active.current.mounted || active.current.companyId !== companyId || active.current.permissionScope !== permissionScope || busyRef.current || requestIdentity.current?.uncertain || (modeRef.current !== null && modeRef.current !== "detail")) return;
    const previousDetail = currentDetail.current;
    setLedgerAccountId(null);
    resetForm(); const sequence = ++detailSequence.current, epoch = active.current.epoch;
    const current = () => active.current.mounted && active.current.companyId === companyId && active.current.permissionScope === permissionScope && active.current.epoch === epoch && sequence === detailSequence.current;
    modeRef.current = "detail"; setMode("detail"); setDetailId(id); setDetail(null); setDetailLoading(true);
    try {
      const params = new URLSearchParams({ companyId: String(companyId), id: String(id) });
      // Customer filters scope lists, while exact company-scoped IDs resolve their real direction.
      void scopedCustomer;
      const payload = await requestJson<SettlementBillDetailResponse>(`/api/settlement-bills?${params}`);
      if (!current()) return;
      const bill = checkedBill(payload?.bill); if (payload.companyId !== companyId || bill.id !== id || !isStrictCalendarDate(bill.latestLedgerDate ?? "")) throw new Error("账单详情与当前选择不一致");
      if (view && view !== bill.direction) {
        if (navigation.current.onOpenBill && navigation.current.onOpenBill(bill.id, bill.direction) !== false) {
          notifyWorkspaceNavigation(); modeRef.current = null; setMode(null); setDetail(null); setDetailId(null); return;
        }
        setDetail(previousDetail); setDetailId(previousDetail?.id ?? null); modeRef.current = previousDetail ? "detail" : null; setMode(modeRef.current);
        setFeedback("目标账单属于另一往来方向，目标窗口暂时无法打开，当前详情已保留。请稍后重新打开。"); return;
      }
      setDetail(bill); if (!view) setTab(bill.direction);
    } catch (error) { if (current()) setModalError(error instanceof Error ? error.message : "账单详情加载失败"); }
    finally { if (current()) setDetailLoading(false); }
  }, [companyId, permissionScope, canRead, resetForm, view]);
  const targetId = detailTarget?.id, targetCustomer = detailTarget?.customerId, targetRequestKey = detailTarget?.requestKey, targetSourceType = detailTarget?.sourceType, targetSourceId = detailTarget?.sourceId;
  useEffect(() => {
    if (!targetId && !targetCustomer && !targetSourceType && !targetSourceId) return;
    const targetKey = JSON.stringify([companyId, targetId, targetCustomer, targetSourceType, targetSourceId, targetRequestKey]);
    if (seenTarget.current === targetKey) return;
    const timer = window.setTimeout(() => {
      if (!active.current.mounted || !canRead) return;
      if (busyRef.current || requestIdentity.current?.uncertain || (modeRef.current !== null && modeRef.current !== "detail")) { setFeedback("当前有未完成的收付款操作，请先确认结果或取消，再重新打开目标账单。"); return; }
      const nextScope = targetSourceScope({ sourceType: targetSourceType, sourceId: targetSourceId }, view);
      if ((targetSourceType || targetSourceId) && !nextScope) { setFeedback("来源类型或编号与当前往来方向不一致，已保留当前范围。"); return; }
      seenTarget.current = targetKey;
      setSourceScope(nextScope);
      setCustomerFilter(targetCustomer || null); setPage(1); setQuery(""); setQueryInput(""); setStatus("");
      if (nextScope && !view) setTab(nextScope.sourceType === "sales_order" ? "receivable" : "payable");
      if (targetCustomer && !view) setTab("receivable");
      if (targetId) void openDetail(targetId, targetCustomer);
      else { detailSequence.current++; modeRef.current = null; setMode(null); }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [companyId, targetId, targetCustomer, targetSourceType, targetSourceId, targetRequestKey, openDetail, view, canRead]);
  async function handleRecovered(result: RecoveredOperation) {
    if (!usable()) return;
    const matching = requestIdentity.current?.key === result.requestId;
    // All five workspaces subscribe to the same financial request scope. A sibling
    // must never open a modal or retire this instance's unrelated draft/request.
    if (!matching) {
      if (canRead) await reloadList();
      return;
    }
    if (matching) {
      // A global recovery may finish while the original response is still travelling.
      // Invalidate that response before unlocking this form; it must not overwrite a later operation.
      active.current.epoch++; busyRef.current = false; setBusy(false);
      const form = modalBody.current?.querySelector<HTMLFormElement>("form");
      if (form) notifyWorkspaceFormSaved(form);
      requestIdentity.current = null; setActiveRequestId(null); committed.current = true; setUncertain(false);
      detailSequence.current++; searchSequence.current++; modeRef.current = null; setMode(null); setErrors({}); setModalError("");
    }
    const epoch = active.current.epoch, current = () => usable() && active.current.epoch === epoch;
    setFeedback(result.state === "committed" ? "已核实原操作已执行，未重复提交。" : "已安全终止尚未执行的原请求；没有冲销任何已登记业务。");
    if (!canRead) return;
    recoveryRefreshing.current = true; setRecovering(true);
    try {
      const refreshed = await Promise.allSettled([reloadList(), Promise.resolve().then(() => current() ? onChanged?.() : undefined)]);
      if (!current()) return;
      if (result.state === "committed" && result.canReadTarget && result.target?.kind === "settlement_bill" && !hasPendingForm()) await openDetail(result.target.id);
      if (refreshed.some(item => item.status === "rejected")) { setFeedback("原结果已核实，但关联视图刷新失败，请手动刷新，不要重新提交原业务。"); throw new Error("recovery refresh failed"); }
    } finally { if (current()) { recoveryRefreshing.current = false; setRecovering(false); } }
  }
  function canStart(correct = false) { return usable() && (correct ? canCorrect : canWrite) && !busyRef.current && !recoveryRefreshing.current && !requestIdentity.current?.uncertain && !recovery.blocksNewOperation() && modeRef.current === "detail" && !!detail && !modalError; }
  function openPay() { if (!canStart()) return; resetForm(); setAmount(detail?.remainingAmount || ""); setAccountId(""); setAccountQuery(""); modeRef.current = "pay"; setMode("pay"); void searchAccounts(1, ""); }
  function openRefund() { if (!canStart(true)) return; resetForm(); setAmount(detail?.refundDueAmount || ""); setAccountId(""); setAccountQuery(""); modeRef.current = "refund"; setMode("refund"); void searchAccounts(1, ""); }
  function openReverse(payment: Payment) { if (!canStart(true) || payment.billId !== detail?.id || payment.reversed || !["payment", "refund"].includes(payment.eventType)) return; resetForm(); setReverseTarget(payment); modeRef.current = payment.eventType === "refund" ? "reverse_refund" : "reverse_payment"; setMode(modeRef.current); }
  function openCancel() { if (!canStart(true)) return; resetForm(); modeRef.current = "cancel_bill"; setMode("cancel_bill"); }
  async function searchSources(nextPage = 1, nextQuery = sourceQuery.trim()) {
    if (!usable() || busyRef.current || requestIdentity.current?.uncertain || modeRef.current !== "create_bill") return;
    const sequence = ++searchSequence.current, epoch = active.current.epoch;
    const current = () => usable() && epoch === active.current.epoch && sequence === searchSequence.current && modeRef.current === "create_bill" && !busyRef.current && !requestIdentity.current?.uncertain;
    setSourceLoading(true); setModalError("");
    try {
      if (sourceScope) {
        const params = new URLSearchParams({ companyId: String(companyId), sourceType: sourceScope.sourceType, id: String(sourceScope.sourceId) });
        const payload = await requestJson<SettlementSourcesResult>(`/api/settlement-sources?${params}`);
        if (!current() || sourceScopeRef.current !== sourceScope) return;
        if (payload?.companyId !== companyId || !("source" in payload)) throw new Error("来源读取响应不完整");
        const source = checkedSource(payload.source, sourceScope);
        setSources([source]); setSourcePool([source]); setSourceId(sourceKey(source)); if (sourceId !== sourceKey(source)) setAmount(source.availableAmount);
        setScopeSource({ key: sourceScopeKey, source, error: "" }); setSourcePage(1); setSourceTotal(1); setSourceAppliedQuery("");
        if (source.openingMigrationRequired || cents(source.availableAmount) <= BigInt(0)) setErrors(current => ({ ...current, sourceId: source.openingMigrationRequired ? "此来源需先核对期初往来迁移，不能重复确认" : "此来源没有剩余可确认金额，已有账单可继续收付款" }));
        return;
      }
      const params = new URLSearchParams({ companyId: String(companyId), q: nextQuery, sourceType: expectedSourceType, page: String(nextPage), pageSize: "20" });
      if (customerFilter) params.set("customerId", String(customerFilter));
      const payload = await requestJson<SettlementSourcesResult>(`/api/settlement-sources?${params}`); if (!current()) return;
      if (!("sources" in payload) || payload.companyId !== companyId || payload.page !== nextPage || payload.pageSize !== 20 || payload.filters?.sourceType !== expectedSourceType || payload.filters.q !== nextQuery || payload.filters.customerId !== customerFilter || !Number.isSafeInteger(payload.total) || payload.total < 0 || !Array.isArray(payload.sources) || payload.sources.length > 20 || payload.sources.some(source => source.sourceType !== expectedSourceType || !positiveId(source.id) || ![source.amount, source.creditAmount, source.confirmedAmount].every(validMoney) || !/^-?\d+(?:\.\d{1,2})?$/.test(source.availableAmount))) throw new Error("来源候选与本次查询不一致，请重试");
      payload.sources.forEach(source => checkedSource(source, { sourceType: expectedSourceType, sourceId: source.id }));
      setSources(payload.sources); setSourcePool(current => mergeSources(current, payload.sources));
      setSourcePage(nextPage); setSourceTotal(payload.total); setSourceAppliedQuery(nextQuery);
    } catch (error) { if (current()) setModalError(error instanceof Error ? error.message : "源单据搜索失败"); }
    finally { if (current()) setSourceLoading(false); }
  }
  async function searchAccounts(nextPage = 1, nextQuery = accountQuery.trim()) {
    if (!usable() || busyRef.current || requestIdentity.current?.uncertain || !["pay", "refund"].includes(modeRef.current ?? "")) return;
    const sequence = ++accountSequence.current, epoch = active.current.epoch;
    const current = () => usable() && sequence === accountSequence.current && epoch === active.current.epoch && !busyRef.current && !requestIdentity.current?.uncertain && ["pay", "refund"].includes(modeRef.current ?? "");
    setAccountLoading(true); setAccountError("");
    try {
      const params = new URLSearchParams({ companyId: String(companyId), page: String(nextPage), pageSize: "20", q: nextQuery, status: "active" });
      const payload = await requestJson<CashAccountsListing>(`/api/cash-accounts?${params}`); if (!current()) return;
      if (payload?.companyId !== companyId || payload.page !== nextPage || payload.pageSize !== 20 || payload.filters?.q !== nextQuery || payload.filters.status !== "active" || payload.basis !== "recorded_events_only" || !Number.isSafeInteger(payload.total) || payload.total < 0 || !Array.isArray(payload.accounts) || payload.accounts.length > 20 || payload.accounts.some(account => !positiveId(account.id) || account.status !== "active" || account.currency !== "CNY")) throw new Error("资金账户候选与查询不一致，请重试");
      setData(current => ({ ...current, accounts: [...new Map([...current.accounts.filter(account => String(account.id) === accountId), ...payload.accounts].map(account => [account.id, account])).values()] })); setAccountPage(nextPage); setAccountTotal(payload.total); setAccountAppliedQuery(nextQuery);
    } catch (error) { if (current()) setAccountError(error instanceof Error ? error.message : "账户读取失败"); }
    finally { if (current()) setAccountLoading(false); }
  }
  function chooseSource(value: string) {
    if (!usable() || busyRef.current || requestIdentity.current?.uncertain || modeRef.current !== "create_bill") return;
    if (sourceScope && value !== `${sourceScope.sourceType}:${sourceScope.sourceId}`) return;
    setSourceId(value); setErrors({});
    const source = sourcePool.find(item => sourceKey(item) === value);
    setAmount(source?.availableAmount || "");
  }
  async function submitAction(action: MutationAction, body: Record<string, unknown>, form: HTMLFormElement) {
    if (!usable() || busyRef.current || recoveryRefreshing.current || committed.current || modeRef.current !== action) return;
    if (!canWrite || (["refund", "reverse_payment", "reverse_refund", "cancel_bill"].includes(action) && !canCorrect)) { setModalError("当前权限不足，请恢复权限后核对原操作，不要重复建单。"); return; }
    if (!requestIdentity.current?.uncertain) {
      let fields: ReturnType<typeof businessFieldPayload> = {};
      if (["create_account","create_bill","pay","refund"].includes(action)) {
        try { fields = businessFieldPayload(form); }
        catch (error) { setModalError(error instanceof Error ? error.message : "请核对自定义字段。"); return; }
      }
      const payload: MutationBody = { ...body, ...fields, companyId, action }, signature = JSON.stringify(payload);
      if (requestIdentity.current?.signature !== signature) requestIdentity.current = { signature, key: crypto.randomUUID(), payload: structuredClone(payload), before: detail ? structuredClone(detail) : null, original: reverseTarget ? structuredClone(reverseTarget) : null, uncertain: false };
    }
    const pending = requestIdentity.current!;
    if (pending.payload.action !== action || pending.payload.companyId !== companyId) return;
    if (recovery.blocksNewOperation(pending.key)) { setModalError("请先核对浏览器中尚未确认的请求，当前不能开始新的登记。"); return; }
    if (!recovery.begin({ requestId: pending.key, action, ...(positiveId(pending.payload.billId) ? { sourceId: pending.payload.billId } : positiveId(pending.payload.sourceId) ? { sourceId: pending.payload.sourceId } : {}) })) {
      setModalError("提交凭据未能安全保存，本次未发送业务请求。请先处理下方恢复提示。"); return;
    }
    setActiveRequestId(pending.key);
    const epoch = active.current.epoch, current = () => usable() && active.current.epoch === epoch;
    busyRef.current = true; setBusy(true); setModalError(""); searchSequence.current++; accountSequence.current++; setSourceLoading(false); setAccountLoading(false);
    let confirmed = false;
    try {
      const result = checkedMutation(await requestJson<MutationPayload>("/api/settlements", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...pending.payload, requestId: pending.key }), signal: AbortSignal.timeout(45000) }), pending.payload, pending.before, pending.original);
      if (!current()) return;
      confirmed = true; committed.current = true;
      const cleared = recovery.finish(pending.key, "verified_success");
      requestIdentity.current = null; setActiveRequestId(null); setUncertain(false); notifyWorkspaceFormSaved(form);
      const message = action === "create_account" ? "资金登记账户已创建" : action === "create_bill" ? "往来账单已确认" : action === "pay" ? `实际${flowName}已登记，未发起银行转账` : action === "refund" ? `已登记实际${refundName}，未发起银行转账` : action === "reverse_payment" || action === "reverse_refund" ? "冲销记录已保存，原收付及退款记录保留" : "账单已撤销，历史记录保留";
      setFeedback(`${result.replayed ? `${message}（已确认此前提交成功，未重复登记）` : message}${cleared ? "" : "。结果已确认，但本地凭据未能清理，请使用恢复入口核对，不要重复登记。"}`);
      setErrors({}); detailSequence.current++;
      if (sourceScope) { setScopeSource({ key: "", source: null, error: "" }); setRefresh(value => value + 1); }
      if (result.bill) {
        setDetail(result.bill); setDetailId(result.bill.id); modeRef.current = "detail"; setMode("detail");
      } else { modeRef.current = null; setMode(null); }
      const refreshed = await Promise.allSettled([reloadList(), Promise.resolve().then(() => current() ? onChanged?.() : undefined)]);
      if (current() && refreshed.some(item => item.status === "rejected")) {
        setFeedback(`${message}。已保存，但关联视图刷新失败，请手动刷新，不要重复提交。`);
        if (result.bill) setModalError("已保存，但关联视图刷新失败。请重新加载后再进行下一笔操作，不要重复提交。");
      }
    } catch (error) {
      if (!current()) return;
      if (confirmed) { setFeedback("已保存，但界面刷新失败，请重新加载，不要重复提交。"); return; }
      const definiteFailure = error instanceof SettlementRequestError && error.status >= 400 && error.status < 500 && error.status !== 408;
      pending.uncertain = pending.uncertain || !definiteFailure;
      if (!pending.uncertain && !recovery.finish(pending.key, "first_definitive_rejection")) pending.uncertain = true;
      if (pending.uncertain) recovery.markUncertain(pending.key); else setActiveRequestId(null);
      setUncertain(pending.uncertain);
      setModalError(!pending.uncertain && error instanceof SettlementRequestError && error.code === "settlement_source_revision_conflict"
        ? "销售订单已更新，本次未确认账单。请重新读取或选择来源，核对新版本和金额后再次确认；当前输入已保留。"
        : error instanceof Error ? error.message : "连接中断，尚不能确认本次结果");
    } finally { if (current()) { busyRef.current = false; setBusy(false); } }
  }
  async function retryPending(form: HTMLFormElement) { const pending = requestIdentity.current; if (pending?.uncertain) await submitAction(pending.payload.action, {}, form); }
  async function submitCreateBill(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!usable() || busyRef.current || committed.current) return; if (requestIdentity.current?.uncertain) return retryPending(event.currentTarget); const next: Errors = {};
    if (!selectedSource) next.sourceId = "请选择来源单据";
    else if (selectedSource.openingMigrationRequired) next.sourceId = "此历史单据需先完成期初往来迁移，不能重复确认";
    else if (selectedSource.sourceType === "sales_order" && !positiveId(selectedSource.sourceRevision)) next.sourceId = "销售订单版本缺失，请重新读取来源后确认";
    else if (cents(selectedSource.availableAmount) <= BigInt(0)) next.sourceId = "此来源没有剩余可确认金额，请查看已有账单";
    if (sourceScope && (!selectedSource || selectedSource.sourceType !== sourceScope.sourceType || selectedSource.id !== sourceScope.sourceId)) next.sourceId = "本次只允许确认当前来源单据，请重新读取核对";
    if (!isStrictCalendarDate(businessDate) || businessDate > today || (selectedSource && businessDate < selectedSource.businessDate)) next.businessDate = "确认日期不能早于来源日期或晚于今天";
    if (dueDate && (!isStrictCalendarDate(dueDate) || dueDate < businessDate)) next.dueDate = "到期日期不能早于账单确认日期";
    next.amount = amountError(amount);
    if (!next.amount && selectedSource && cents(amount.trim()) > cents(selectedSource.availableAmount)) next.amount = `最多可确认 ${money(selectedSource.availableAmount)}`;
    setErrors(next);
    if (Object.values(next).some(Boolean) || !selectedSource) { setModalError("账单尚未确认，请修正标红内容。"); return; }
    await submitAction("create_bill", { sourceType: selectedSource.sourceType, sourceId: selectedSource.id, ...(selectedSource.sourceType === "sales_order" ? { expectedSourceRevision: selectedSource.sourceRevision } : {}), businessDate, ...(dueDate ? { dueDate } : {}), amount: amount.trim(), notes }, event.currentTarget);
  }
  async function submitCreateAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!usable() || busyRef.current || committed.current) return; if (requestIdentity.current?.uncertain) return retryPending(event.currentTarget); const next: Errors = {};
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/.test(accountCode.trim())) next.accountCode = "编码须以字母或数字开头，仅含字母、数字、下划线或连字符，最多50位";
    if (!accountName.trim()) next.accountName = "请输入账户名称";
    setErrors(next); if (Object.values(next).some(Boolean)) { setModalError("请补全账户资料。"); return; }
    await submitAction("create_account", { code: accountCode.trim().toUpperCase(), name: accountName.trim(), accountType }, event.currentTarget);
  }
  async function submitPay(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!usable() || busyRef.current || committed.current) return; if (requestIdentity.current?.uncertain) return retryPending(event.currentTarget); if (!detail) return;
    const next: Errors = {};
    if (!accountId) next.accountId = "请选择实际收付款所用的账户";
    if (!isStrictCalendarDate(businessDate) || businessDate < latestLedgerDate || businessDate > today) next.businessDate = `日期不能早于本账单最新记录 ${latestLedgerDate} 或晚于今天`;
    next.amount = amountError(amount);
    const isRefund = mode === "refund";
    const maximum = isRefund ? detail.refundDueAmount : detail.remainingAmount;
    if (!next.amount && cents(amount.trim()) > cents(maximum)) next.amount = `不能超过${isRefund ? "待退款" : "未结"}金额 ${money(maximum)}`;
    if (isRefund && reason.trim().length < 4) next.reason = "请填写至少4个字符的退款原因";
    setErrors(next); if (Object.values(next).some(Boolean)) { setModalError("尚未登记，请修正标红内容。"); return; }
    await submitAction(isRefund ? "refund" : "pay", { billId: detail.id, revision: detail.revision, accountId: Number(accountId), businessDate, amount: amount.trim(), reference, notes, ...(isRefund ? { reason: reason.trim() } : {}) }, event.currentTarget);
  }
  async function submitCorrection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!usable() || busyRef.current || committed.current) return; if (requestIdentity.current?.uncertain) return retryPending(event.currentTarget); if (!detail) return;
    const next: Errors = {};
    if (reason.trim().length < 4) next.reason = "请填写至少4个字符的原因";
    if (isReversal && (!isStrictCalendarDate(businessDate) || businessDate < latestLedgerDate || businessDate > today)) next.businessDate = `冲销日期不能早于本账单最新记录 ${latestLedgerDate} 或晚于今天`;
    setErrors(next); if (Object.values(next).some(Boolean)) { setModalError("尚未提交，请修正标红内容。"); return; }
    if ((mode === "reverse_payment" || mode === "reverse_refund") && reverseTarget) await submitAction(mode, { billId: detail.id, revision: detail.revision, paymentId: reverseTarget.id, businessDate, reason: reason.trim() }, event.currentTarget);
    else if (mode === "cancel_bill") await submitAction("cancel_bill", { billId: detail.id, revision: detail.revision, reason: reason.trim() }, event.currentTarget);
  }
  function backToDetail() { if (!usable() || busyRef.current || requestIdentity.current?.uncertain) return; modeRef.current = "detail"; requestIdentity.current = null; setActiveRequestId(null); setMode("detail"); setErrors({}); setModalError(""); }
  function navigateBill(id: number, direction: Direction) {
    if (!usable() || !canRead || busyRef.current || requestIdentity.current?.uncertain || hasPendingForm()) return false;
    if (navigation.current.onOpenBill) { if (navigation.current.onOpenBill(id, direction) === false) return false; notifyWorkspaceNavigation(); closeModal(); setLedgerAccountId(null); return true; }
    void openDetail(id); return true;
  }
  function navigateAccount(id: number) {
    if (!usable() || !canRead || busyRef.current || requestIdentity.current?.uncertain || hasPendingForm()) return false;
    if (navigation.current.onOpenAccountLedger) { if (navigation.current.onOpenAccountLedger(id) === false) return false; notifyWorkspaceNavigation(); closeModal(); return true; }
    setLedgerAccountId(id); return true;
  }
  function navigateSource(target: SourceTarget) {
    if (!usable() || !canRead || busyRef.current || requestIdentity.current?.uncertain || hasPendingForm() || !onOpenSource) return false;
    if (onOpenSource(target) === false) return false; notifyWorkspaceNavigation(); closeModal(); setLedgerAccountId(null); return true;
  }
  function openRecoveredTarget(target: NonNullable<RecoveredOperation["target"]>) {
    if (!usable() || !canRead || busyRef.current || requestIdentity.current?.uncertain || hasPendingForm()) return;
    if (target.kind === "settlement_bill") void openDetail(target.id);
    else if (target.kind === "cash_account") navigateAccount(target.id);
  }
  const title = mode === "create_bill" ? `确认${billName}账单` : mode === "create_account" ? "新建资金登记账户" : mode === "pay" ? `登记实际${flowName}` : mode === "refund" ? `登记实际${refundName}` : mode === "reverse_refund" ? "冲销退款登记" : mode === "reverse_payment" ? `冲销${flowName}登记` : mode === "cancel_bill" ? "撤销零净收付账单" : `账单详情${detail ? ` · ${detail.billNumber}` : ""}`;

  if (!canRead) return <div><p role="alert">当前没有往来台账查看权限，仍可核对本人之前提交的结果。</p>{!uncertain && <PendingOperationRecoveryNotice recovery={recoveryNotice} busy={busy} />}{uncertain && <Modal title="原操作结果仍待确认" busy onClose={closeModal}><p className={ledger.pendingWarning}>不要重新登记。可在此查询原结果，或安全终止尚未执行的请求；原样业务重试需恢复权限。</p><PendingOperationRecoveryNotice recovery={recoveryNotice} busy={busy} /></Modal>}</div>;
  return <div className={`page-stack ${styles.workspace}`}>
    <div className="section-heading"><div><span className="eyebrow">资金往来</span><h1>{view ? ({ receivable: "应收账款", payable: "应付账款", payments: "收付款记录", accounts: "资金账户", ledger: "资金流水" })[view] : "应收应付与收付款"}</h1></div><div className="button-row"><button className="icon-text-btn" disabled={loading || locked} onClick={() => { if (usable() && !busyRef.current && !requestIdentity.current?.uncertain) setRefresh(value => value + 1); }}><RefreshCw size={15} />刷新</button>{canWrite && view !== "payments" && view !== "ledger" && <button className="primary-btn" disabled={loading || locked || !!loadError || blocksNew || !!sourceScope && (!currentScopeSource?.source || currentScopeSource.source.openingMigrationRequired || cents(currentScopeSource.source.availableAmount) <= BigInt(0))} onClick={tab === "accounts" ? openCreateAccount : openCreateBill}><Plus size={16} />{tab === "accounts" ? "新建资金账户" : `确认${sourceScope ? "本单" : ""}${billName}`}</button>}</div></div>
    <PendingOperationRecoveryNotice recovery={recoveryNotice} excludePendingId={activeRequestId ?? undefined} busy={busy} onOpenTarget={openRecoveredTarget} />
    <div className={ledger.scopeNote}><Wallet size={16} /><span>运营往来台账：仅登记已发生收付款，不触发银行转账，不开具税票。</span></div>
    {sourceScope && <div className={ledger.scopeNote} data-settlement-source-scope>
      <div><strong>仅查看{SOURCE_LABEL[sourceScope.sourceType]} {currentScopeSource?.source?.sourceNumber || `#${sourceScope.sourceId}`} 的{billName}</strong>
        <p className={styles.hint}>按整张来源订单及已确认账单核对应收，不按发货数量自动结算。确认账单、登记收款均需单独操作。</p>
        {!currentScopeSource && <span role="status">正在核对本单来源…</span>}
        {currentScopeSource?.error && <span role="alert">{currentScopeSource.error}</span>}
        {currentScopeSource?.source && <span>{currentScopeSource.source.openingMigrationRequired ? "此历史来源需先核对期初往来迁移，不能重复确认。" : cents(currentScopeSource.source.availableAmount) <= BigInt(0) ? "暂无剩余可确认金额；可在下方已有账单登记或核对收款。" : `来源当前可确认 ${money(currentScopeSource.source.availableAmount)}（提交时重新核对）`}</span>}
      </div>
      <button type="button" className="icon-text-btn" disabled={locked || recovering || !!mode && mode !== "detail"} onClick={() => {
        if (!usable() || busyRef.current || recoveryRefreshing.current || requestIdentity.current?.uncertain || hasPendingForm()) return;
        closeModal(); setSourceScope(null); setPage(1); setQuery(""); setQueryInput(""); setStatus("");
      }}>查看全部{billName}</button>
    </div>}
    {!standaloneRead && tab !== "accounts" && <div className="button-row"><OperationsExportButton companyId={companyId} module="settlements" permissions={permissions} filters={{ q: query, status, direction: tab, customerId: customerFilter ?? undefined, sourceType: sourceScope?.sourceType, sourceId: sourceScope?.sourceId }} disabled={loading || !!loadError || dataKey !== queryKey} /></div>}
    {customerFilter && <div className="button-row"><span className="muted" role="status">仅查看客户 #{customerFilter} 的应收账款</span><button type="button" className="icon-text-btn" onClick={() => { setCustomerFilter(null); setPage(1); }}>清除客户筛选</button></div>}
    {feedback && <div className={styles.success} role="status"><CheckCircle2 size={18} /><span>{feedback}</span><button type="button" aria-label="关闭成功提示" onClick={() => setFeedback("")}><X size={16} /></button></div>}
    {!view && <nav className="customer-workspace-tabs" aria-label="往来台账类别">{([{ key: "receivable", label: "应收账款" }, { key: "payable", label: "应付账款" }, { key: "accounts", label: "资金账户" }] as const).map(item => <button key={item.key} className={tab === item.key ? "active" : ""} onClick={() => changeTab(item.key)}>{item.label}</button>)}</nav>}
    {view === "payments" && <SettlementPaymentsView companyId={companyId} permissions={permissions} refreshKey={readRefresh} targetId={detailTarget?.paymentId} targetRequestKey={detailTarget?.requestKey} onOpenBill={navigateBill} onOpenAccountLedger={navigateAccount} onOpenSource={onOpenSource ? navigateSource : undefined} />}
    {(view === "accounts" || view === "ledger" || (!view && tab === "accounts")) && <CashAccountsView companyId={companyId} permissions={permissions} refreshKey={readRefresh} ledgerMode={view === "ledger"} targetId={detailTarget?.accountId} targetRequestKey={detailTarget?.requestKey} onOpenBill={navigateBill} onOpenAccountLedger={navigateAccount} onOpenSource={onOpenSource ? navigateSource : undefined} />}
    {!standaloneRead && dataKey === queryKey && billSummary && <div className={ledger.billSummary}>{billSummary.summary.map(summary => <section key={summary.direction} className={ledger.billSummaryCard} aria-label={summary.direction === "receivable" ? "应收账龄汇总" : "应付账龄汇总"}>
      <div className={ledger.billSummaryLine}><span>当前确认{summary.direction === "receivable" ? "应收" : "应付"}</span><strong>未结 {money(summary.remainingAmount)}</strong><span>待退款 {money(summary.refundDueAmount)}</span><span>{summary.billCount} 笔（撤销 {summary.cancelledBillCount} 笔）</span></div>
      <div className={ledger.billAgingGrid}>{Object.entries({ not_due: "未到期", overdue_1_30: "逾期1–30天", overdue_31_60: "逾期31–60天", overdue_61_90: "逾期61–90天", overdue_91_plus: "逾期90天以上", no_due_date: "未填到期日" }).map(([key, label]) => <div key={key} className={ledger.billAgingCell}><span>{label}</span><strong>{money(summary.aging[key as keyof typeof summary.aging])}</strong></div>)}</div>
      <p className={ledger.billSummaryBasis}>筛选范围，不含已撤销金额 · 账龄基准 {billSummary.asOfDate}，不是历史时点余额</p>
    </section>)}</div>}
    {!standaloneRead && <article className="panel"><form className={`table-toolbar ${styles.toolbar}`} onSubmit={event => { event.preventDefault(); setPage(1); setQuery(queryInput.trim()); }}><label data-workspace-filter className="search-box"><Search size={16} /><input aria-label="搜索往来台账" value={queryInput} maxLength={120} placeholder={tab === "accounts" ? "账户编码 / 名称" : "账单号 / 来源单号 / 往来方"} onChange={event => setQueryInput(event.target.value)} /></label>{tab !== "accounts" && <select aria-label="账单状态" value={status} onChange={event => { setStatus(event.target.value); setPage(1); }}><option value="">全部状态</option>{Object.entries(BILL_STATUS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>}<button className="icon-text-btn" type="submit">查询</button><span className="muted">共 {tab === "accounts" ? accounts.length : data.total} {tab === "accounts" ? "个账户" : "笔"}</span></form>
      {loadError ? <div className={styles.empty} role="alert"><AlertCircle size={28} /><strong>{loadError}</strong><button className="icon-text-btn" onClick={() => setRefresh(value => value + 1)}>重新加载</button></div> : tab === "accounts" ? <>
        <div className={ledger.accountNote}>以下为收付、实际退款及其冲销后的系统登记发生额，不代表银行账户余额，未包含期初资金。退货信用本身不产生现金流。</div>
        <ConfigurableDataTable<Account> tableId="settlements.accounts" customEntityType="cash_account" tableLabel="资金账户" rows={accounts} rowKey="id" loading={loading} empty="暂无资金账户" columns={[
          { key: "code", label: "账户编码", defaultWidth: 150, requiredVisible: true, render: account => account.code },
          { key: "name", label: "账户名称", defaultWidth: 200, render: account => account.name },
          { key: "accountType", label: "类型", defaultWidth: 90, render: account => account.accountType === "cash" ? "现金" : "银行" },
          { key: "currency", label: "币种", defaultWidth: 80, render: account => account.currency },
          { key: "recordedInflow", label: "累计登记收入", defaultWidth: 160, cellClassName: ledger.inflow, render: account => money(account.recordedInflow) },
          { key: "recordedOutflow", label: "累计登记支出", defaultWidth: 160, cellClassName: ledger.outflow, render: account => money(account.recordedOutflow) },
          { key: "recordedNetMovement", label: "登记净变动", defaultWidth: 160, render: account => money(account.recordedNetMovement) },
          { key: "actions", label: "操作", defaultWidth: 120, requiredVisible: true, allowFreeze: false, render: account => permissions.includes("finance.read") ? <button type="button" className={styles.link} onClick={() => { if (usable() && !busyRef.current && !requestIdentity.current?.uncertain && !hasPendingForm()) setLedgerAccountId(account.id); }}>查看流水</button> : "—" },
        ]} />
      </> : <ConfigurableDataTable<Bill> tableId={tab === "payable" ? "settlements.payable" : "settlements.receivable"} customEntityType="settlement_bill" tableLabel={billName + "账款"} rows={data.bills} rowKey="id" loading={loading}
        empty={<><Wallet size={28} /><strong>{query || status ? "没有符合条件的账单" : `暂无${billName}账单`}</strong></>}
        columns={[
          { key: "billNumber", label: "账单号", defaultWidth: 210, requiredVisible: true, render: bill => <button className={styles.link} onClick={() => void openDetail(bill.id)}>{bill.billNumber}</button> },
          { key: "partyName", label: "往来方", defaultWidth: 200, render: bill => bill.partyName },
          { key: "sourceNumber", label: "来源单据", defaultWidth: 220, render: bill => <>{sourceLink(bill.sourceNumber, settlementSourceTarget(bill, permissions))}<small className={ledger.subText}>{SOURCE_LABEL[bill.sourceType]}</small></> },
          { key: "businessDate", label: "确认日期 / 到期日", defaultWidth: 160, render: bill => <>{bill.businessDate}<small className={`${ledger.subText} ${bill.dueDate && bill.dueDate < today && ["open", "partial"].includes(bill.status) ? ledger.overdue : ""}`}>{bill.dueDate ? `到期 ${bill.dueDate}` : "未设置到期日"}</small></> },
          { key: "overdueDays", label: "当前逾期天数", defaultWidth: 130, defaultHidden: true, render: bill => bill.overdueDays ?? "—" },
          { key: "amount", label: "原账单金额", defaultWidth: 160, render: bill => money(bill.amount) },
          { key: "creditAmount", label: "退货抵减", defaultWidth: 150, render: bill => money(bill.creditAmount) },
          { key: "netAmount", label: `净${billName}`, defaultWidth: 160, render: bill => money(bill.netAmount) },
          { key: "paidAmount", label: tab === "payable" ? "净已付" : "净已收", defaultWidth: 160, render: bill => money(bill.paidAmount) },
          { key: "remainingAmount", label: "未结金额", defaultWidth: 160, render: bill => <strong>{bill.status === "cancelled" ? "—" : money(bill.remainingAmount)}</strong> },
          { key: "refundDueAmount", label: "待实际退款", defaultWidth: 160, render: bill => <span className={cents(bill.refundDueAmount || "0") > BigInt(0) ? ledger.overdue : ""}>{bill.status === "cancelled" ? "—" : money(bill.refundDueAmount)}</span> },
          { key: "status", label: "状态", defaultWidth: 130, render: bill => <span className={`${styles.status} ${bill.status === "settled" ? styles.received : bill.status === "cancelled" ? styles.cancelled : ["partial", "refund_due"].includes(bill.status) ? styles.partial_received : styles.approved}`}>{BILL_STATUS[bill.status]}</span> },
          { key: "actions", label: "操作", defaultWidth: 90, requiredVisible: true, allowFreeze: false, render: bill => <button className={styles.link} onClick={() => void openDetail(bill.id)}>详情</button> },
        ]} />}
      {tab !== "accounts" && <div className={styles.pagination}><span>共 {data.total} 笔</span><select aria-label="每页条数" value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }}>{[20, 50, 100].map(size => <option value={size} key={size}>{size}条/页</option>)}</select><button className="icon-only" aria-label="上一页" disabled={loading || page <= 1} onClick={() => setPage(value => value - 1)}><ChevronLeft size={16} /></button><span>{page} / {totalPages}</span><button className="icon-only" aria-label="下一页" disabled={loading || page >= totalPages} onClick={() => setPage(value => value + 1)}><ChevronRight size={16} /></button><form data-workspace-filter onSubmit={event => { event.preventDefault(); const target = Number(jump); if (Number.isInteger(target) && target >= 1 && target <= totalPages) setPage(target); }}><label>前往 <input type="number" min={1} max={totalPages} aria-label="跳转页码" value={jump} onChange={event => setJump(event.target.value)} /> 页</label><button className="icon-text-btn" disabled={loading || !Number.isInteger(Number(jump)) || Number(jump) < 1 || Number(jump) > totalPages}>跳转</button></form></div>}
    </article>}

    {ledgerAccountId && <AccountLedgerDialog companyId={companyId} accountId={ledgerAccountId} permissions={permissions} onClose={() => { if (usable()) setLedgerAccountId(null); }} onOpenBill={navigateBill} onOpenSource={onOpenSource ? navigateSource : undefined} />}
    {mode && <Modal key={mode} title={title} busy={locked} onClose={closeModal}><div className={styles.modalBody} ref={modalBody}>
      {uncertain && <div className={ledger.pendingWarning} role="alert"><strong>原内容和请求编号已锁定，结果仍待确认。</strong><span>可原样重试，或在下方查询结果、安全终止尚未执行的请求。不要重新建单；刷新后的恢复入口只核对原请求，不会重发业务内容。</span></div>}
      {mode !== "detail" && <PendingOperationRecoveryNotice recovery={recoveryNotice} excludePendingId={uncertain ? undefined : activeRequestId ?? undefined} busy={busy} />}
      {modalError && <div className={styles.error} role="alert"><AlertCircle size={18} /><span>{modalError}</span>{detailId !== null && mode === "detail" && !uncertain && <button className={styles.link} type="button" disabled={locked} data-dialog-dismiss onClick={() => void openDetail(detailId)}>重新加载账单</button>}</div>}
      {detailLoading && mode === "detail" && <div className={styles.empty}>正在读取账单…</div>}
      {mode === "create_account" && <form noValidate onSubmit={submitCreateAccount}><fieldset className={styles.fieldset} disabled={locked}><div className="form-grid"><label><span>账户编码 *</span><input value={accountCode} maxLength={50} aria-invalid={!!errors.accountCode} placeholder="如 BANK-01" onChange={event => setAccountCode(event.target.value)} /><FieldError message={errors.accountCode} /></label><label><span>账户名称 *</span><input value={accountName} maxLength={100} aria-invalid={!!errors.accountName} placeholder="如 公司基本户 / 备用金" onChange={event => setAccountName(event.target.value)} /><FieldError message={errors.accountName} /></label><label><span>账户类型</span><select value={accountType} onChange={event => setAccountType(event.target.value as "cash" | "bank")}><option value="bank">银行账户（仅登记）</option><option value="cash">现金账户</option></select></label><label><span>币种</span><input readOnly value="CNY 人民币" /></label></div><BusinessFields companyId={companyId} entityType="cash_account" /><p className={styles.hint}>创建账户不会开通或连接银行服务，也不会导入银行余额。</p></fieldset><div className={styles.footer}><button className="secondary-btn" type="button" disabled={locked} data-dialog-dismiss onClick={closeModal}>取消</button><button className="primary-btn" disabled={busy || blocksNew || !canWrite}>{busy ? "保存中…" : uncertain ? "重试确认上次结果" : "创建登记账户"}</button></div></form>}

      {mode === "create_bill" && <form noValidate onSubmit={submitCreateBill}><fieldset className={styles.fieldset} disabled={locked}>
        <div className={styles.lineToolbar}><strong>{tab === "payable" ? "从实际采购收货确认应付" : "从销售订单确认应收"}</strong>{!sourceScope && <label data-workspace-filter className="search-box"><Search size={15} /><input aria-label="搜索来源单据" maxLength={120} value={sourceQuery} placeholder="来源单号 / 往来方" onChange={event => setSourceQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void searchSources(); } }} /></label>}<button className="icon-text-btn" type="button" disabled={sourceLoading} onClick={() => void searchSources()}>{sourceLoading ? "搜索中…" : sourceScope ? "重新读取本单来源" : "搜索来源"}</button></div>
        <div className={`form-grid ${ledger.spaced}`}><label className="wide"><span>来源单据 *</span><select disabled={!!sourceScope || sourceLoading} value={sourceId} aria-invalid={!!errors.sourceId} onChange={event => chooseSource(event.target.value)}><option value="">请选择可确认的来源单据</option>{candidates.map(source => <option key={sourceKey(source)} value={sourceKey(source)} disabled={source.openingMigrationRequired || cents(source.availableAmount) <= BigInt(0)}>{source.sourceNumber} · {source.partyName} · {source.openingMigrationRequired ? "需期初往来迁移" : `可确认 ${money(source.availableAmount)}`}</option>)}</select><FieldError message={errors.sourceId} /><small className={styles.hint}>{sourceScope ? "已锁定当前来源，不会自动确认应收；提交时会重新核对可确认额度。" : `共 ${sourceTotal} 个来源，当前第 ${sourcePage} 页，每页20项；已选来源跨页保留。`}</small></label></div>
        {!sourceScope && <div className="button-row"><button type="button" disabled={sourceLoading || sourcePage <= 1} onClick={() => void searchSources(sourcePage - 1, sourceAppliedQuery)}>上一页来源</button><button type="button" disabled={sourceLoading || sourcePage * 20 >= sourceTotal} onClick={() => void searchSources(sourcePage + 1, sourceAppliedQuery)}>下一页来源</button></div>}
        {candidates.some(source => source.openingMigrationRequired) && <div className={ledger.warning}>标记“需期初往来迁移”的历史订单已有旧版收付状态，需先核对迁移，已禁止重复确认。</div>}
        {selectedSource && <div className={ledger.sourceSummary}><div><span>来源日期</span><strong>{selectedSource.businessDate}</strong></div><div><span>原来源金额</span><strong>{money(selectedSource.amount)}</strong></div><div><span>来源退货信用</span><strong>{money(selectedSource.creditAmount)}</strong></div><div><span>已确认账单净额</span><strong>{money(selectedSource.confirmedAmount)}</strong></div><div><span>本次最多可确认</span><strong>{money(selectedSource.availableAmount)}</strong></div></div>}
        <div className={`form-grid ${ledger.spaced}`}><label><span>账单确认日期 *</span><input type="date" min={selectedSource?.businessDate} max={today} value={businessDate} aria-invalid={!!errors.businessDate} onChange={event => setBusinessDate(event.target.value)} /><FieldError message={errors.businessDate} /></label><label><span>到期日期</span><input type="date" min={businessDate} value={dueDate} aria-invalid={!!errors.dueDate} onChange={event => setDueDate(event.target.value)} /><FieldError message={errors.dueDate} /></label><label><span>本次确认金额（元） *</span><input inputMode="decimal" maxLength={17} value={amount} aria-invalid={!!errors.amount} onChange={event => setAmount(event.target.value)} onBlur={() => fieldCheck("amount", amountError(amount))} /><FieldError message={errors.amount} /></label><label className="wide"><span>账单备注</span><textarea rows={2} maxLength={1000} value={notes} onChange={event => setNotes(event.target.value)} /></label></div>
        <BusinessFields companyId={companyId} entityType="settlement_bill" />
      </fieldset><div className={styles.footer}><button className="secondary-btn" type="button" disabled={locked} data-dialog-dismiss onClick={closeModal}>取消</button><button className="primary-btn" disabled={busy || blocksNew || sourceLoading || !canWrite || !uncertain && !!sourceScope && (!selectedSource || selectedSource.openingMigrationRequired || cents(selectedSource.availableAmount) <= BigInt(0))}>{busy ? "确认中…" : uncertain ? "重试确认上次结果" : `确认${billName}账单`}</button></div></form>}

      {detail && ["detail", "pay", "refund", "reverse_payment", "reverse_refund", "cancel_bill"].includes(mode) && !detailLoading && <>
        <div className={styles.summary}>
          <div><span>往来方</span><strong>{detail.partyName}</strong></div><div><span>来源单据</span><strong>{detail.sourceType === "module_record" && "自定义功能记录 · "}{sourceLink(detail.sourceNumber, settlementSourceTarget(detail, permissions))}</strong></div><div><span>账单方向</span><strong>{detail.direction === "receivable" ? "应收账款" : "应付账款"}</strong></div><div><span>状态</span><strong>{BILL_STATUS[detail.status]}</strong></div>
          <div><span>原账单金额</span><strong>{money(detail.amount)}</strong></div><div><span>退货信用抵减</span><strong>{money(detail.creditAmount)}</strong></div><div><span>净{detail.direction === "receivable" ? "应收" : "应付"}金额</span><strong>{money(detail.netAmount)}</strong></div><div><span>净{detail.direction === "receivable" ? "已收" : "已付"}金额</span><strong>{money(detail.paidAmount)}</strong></div>
          <div><span>未结金额</span><strong>{detail.status === "cancelled" ? "已撤销" : money(detail.remainingAmount)}</strong></div><div><span>{detail.direction === "receivable" ? "待退给客户" : "待供应商退款"}</span><strong className={cents(detail.refundDueAmount || "0") > BigInt(0) ? ledger.overdue : ""}>{detail.status === "cancelled" ? "已撤销" : money(detail.refundDueAmount)}</strong></div><div><span>到期日</span><strong>{detail.dueDate || "未设置"}</strong></div>
        </div>
        <BusinessValues companyId={companyId} entityType="settlement_bill" recordId={detail.id}/>
        {cents(detail.creditAmount || "0") > BigInt(0) && <div className={ledger.warning}>退货信用已抵减往来金额，不表示已实际退款，也不自动完成税票红冲。已开票退货请另行核对红冲手续；净已收/付金额已扣除实际退款及冲销。</div>}
        {mode === "detail" && <>
          <div className={styles.detailActions}>
            {canWrite && ["open", "partial"].includes(detail.status) && cents(detail.remainingAmount) > BigInt(0) && <button className="primary-btn" disabled={busy || blocksNew || !!modalError} onClick={openPay}>{detail.direction === "receivable" ? <ArrowDownLeft size={16} /> : <ArrowUpRight size={16} />}登记实际{flowName}</button>}
            {canCorrect && detail.status !== "cancelled" && cents(detail.refundDueAmount || "0") > BigInt(0) && <button className="primary-btn" disabled={busy || blocksNew || !!modalError} onClick={openRefund}>登记实际{refundName}</button>}
            {canCorrect && detail.status === "open" && cents(detail.paidAmount) === BigInt(0) && cents(detail.creditAmount || "0") === BigInt(0) && <button className="danger-btn" disabled={busy || blocksNew || !!modalError} onClick={openCancel}>撤销账单</button>}
            <button className="icon-text-btn" disabled={busy} onClick={() => void openDetail(detail.id)}><RefreshCw size={15} />刷新详情</button>
          </div>
          <div className={styles.note}><span>确认日期：{detail.businessDate} · 登记人：{detail.createdBy}</span><span>备注：{detail.notes || "无"}</span>{detail.cancelReason && <span>撤销原因：{detail.cancelReason}</span>}</div>
          <SettlementBillEntries companyId={companyId} billId={detail.id} revision={detail.revision} direction={detail.direction} permissions={permissions} canReverse={canCorrect && detail.status !== "cancelled" && !busy && !blocksNew && !modalError} onReverse={openReverse} onOpenSource={onOpenSource ? navigateSource : undefined} />
          <div className={styles.footer}><button className="secondary-btn" disabled={locked} data-dialog-dismiss onClick={closeModal}>关闭</button></div>
        </>}
        {(mode === "pay" || mode === "refund") && <form noValidate onSubmit={submitPay}><fieldset className={styles.fieldset} disabled={locked}>
          <div className={ledger.scopeNote}>仅登记已实际发生的{mode === "refund" ? refundName : flowName}，本按钮不会发起转账或从银行扣款。</div>
          {mode === "refund" && <p className={ledger.warning}>请先核对实际银行/现金退款凭证，再登记。可以分次登记，累计不能超过本账单待退款金额；退货信用与税票红冲分开处理。</p>}
          <div className="button-row"><label data-workspace-filter>查找资金账户<input aria-label="查找登记账户" value={accountQuery} maxLength={120} onChange={event => setAccountQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void searchAccounts(); } }} /></label><button type="button" disabled={accountLoading} onClick={() => void searchAccounts()}>搜索账户</button><button type="button" disabled={accountLoading || accountPage <= 1} onClick={() => void searchAccounts(accountPage - 1, accountAppliedQuery)}>上一页账户</button><span>{accountPage} / {Math.max(1, Math.ceil(accountTotal / 20))} · 共 {accountTotal} 个</span><button type="button" disabled={accountLoading || accountPage * 20 >= accountTotal} onClick={() => void searchAccounts(accountPage + 1, accountAppliedQuery)}>下一页账户</button></div>{accountError && <p role="alert" className={styles.fieldError}>{accountError}</p>}
          <div className={`form-grid ${ledger.spaced}`}>
            <label><span>实际使用账户 *</span><select value={accountId} disabled={accountLoading} aria-invalid={!!errors.accountId} onChange={event => setAccountId(event.target.value)}><option value="">请选择资金账户</option>{activeAccounts.map(account => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}</select><FieldError message={errors.accountId} />{!activeAccounts.length && <small className={styles.hint}>没有匹配的启用账户，可搜索其他账户，或在“资金账户”窗口新建。</small>}</label>
            <label><span>实际{mode === "refund" ? "退款" : flowName}日期 *</span><input type="date" min={latestLedgerDate} max={today} value={businessDate} aria-invalid={!!errors.businessDate} onChange={event => setBusinessDate(event.target.value)} /><FieldError message={errors.businessDate} /></label>
            <label><span>本次{mode === "refund" ? "退款" : flowName}金额（元） *</span><input inputMode="decimal" maxLength={17} value={amount} aria-invalid={!!errors.amount} onChange={event => setAmount(event.target.value)} onBlur={() => fieldCheck("amount", amountError(amount))} /><FieldError message={errors.amount} /><small className={styles.hint}>最多 {money(mode === "refund" ? detail.refundDueAmount : detail.remainingAmount)}</small></label>
            <label><span>银行流水 / 凭证参考号</span><input value={reference} maxLength={120} onChange={event => setReference(event.target.value)} /></label>
            {mode === "refund" && <label className="wide"><span>退款原因 *</span><textarea rows={2} maxLength={500} value={reason} aria-invalid={!!errors.reason} onChange={event => setReason(event.target.value)} placeholder="请说明原因，至少4个字符" /><FieldError message={errors.reason} /></label>}
            <label className="wide"><span>备注</span><textarea rows={2} maxLength={1000} value={notes} onChange={event => setNotes(event.target.value)} /></label>
          </div>
          <BusinessFields companyId={companyId} entityType="settlement_payment" />
        </fieldset><div className={styles.footer}><button type="button" className="secondary-btn" disabled={locked} data-dialog-dismiss onClick={backToDetail}>返回详情</button><button className="primary-btn" disabled={busy || blocksNew || (mode === "refund" ? !canCorrect : !canWrite)}>{busy ? "登记中…" : uncertain ? "重试确认上次结果" : `确认登记${mode === "refund" ? refundName : flowName}`}</button></div></form>}
        {(isReversal || mode === "cancel_bill") && <form noValidate onSubmit={submitCorrection}><fieldset className={styles.fieldset} disabled={locked}>
          {isReversal && reverseTarget ? <><div className={ledger.warning}>将冲销 #{reverseTarget.id} 的{mode === "reverse_refund" ? "退款" : flowName}登记：{money(reverseTarget.amount)}，账户为“{reverseTarget.accountName}”。保留原记录并新增冲销记录，不执行银行退款。{mode === "reverse_payment" && "如果本账单已登记退款，可能需要先冲销对应退款，系统不会允许净收付变为负数。"}</div><div className={`form-grid ${ledger.spaced}`}><label><span>冲销业务日期 *</span><input type="date" min={latestLedgerDate} max={today} value={businessDate} aria-invalid={!!errors.businessDate} onChange={event => setBusinessDate(event.target.value)} /><FieldError message={errors.businessDate} /></label></div></> : <p className={ledger.warning}>仅净收付款为零且未关联退货信用的账单可以撤销。如曾登记收付，须先全部冲销。{detail.sourceType === "module_record" ? "撤销后对应的自定义功能记录将同步作废，保留历史。如需更正，请重新录入并审核。" : "撤销后所有历史记录保留，不会删除来源订单或收货记录。"}</p>}
          <div className={`form-grid ${ledger.spaced}`}><label className="wide"><span>{isReversal ? "冲销" : "撤销"}原因 *</span><textarea rows={3} maxLength={500} value={reason} aria-invalid={!!errors.reason} placeholder="请说明原因，至少4个字符" onChange={event => setReason(event.target.value)} /><FieldError message={errors.reason} /></label></div>
        </fieldset><div className={styles.footer}><button type="button" className="secondary-btn" disabled={locked} data-dialog-dismiss onClick={backToDetail}>返回详情</button><button className="danger-btn" disabled={busy || blocksNew || !canCorrect}>{busy ? "处理中…" : uncertain ? "重试确认上次结果" : isReversal ? "确认冲销登记" : "确认撤销账单"}</button></div></form>}
      </>}
    </div></Modal>}
  </div>;
}

function mergeSources(current: Source[], incoming: Source[]): Source[] {
  return [...new Map([...current, ...incoming].map(source => [sourceKey(source), source])).values()];
}

export default SettlementsPage;
