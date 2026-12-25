"use client";

import { CheckCircle2, ChevronLeft, ChevronRight, FileText, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { businessToday } from "../../lib/business-date";
import { QUOTATION_STATUSES, quotationDate, quotationLine, quotationTotals } from "../../lib/quotation-input";
import styles from "./PurchasingPage.module.css";
import GuardedModalLayer, { notifyWorkspaceFormSaved } from "./GuardedModalLayer";
import ConfigurableDataTable, { type TableColumn } from "./ConfigurableDataTable";
import CustomFieldValuesEditor, { customFieldInput, customValuesFromForm, useCustomFieldDefinitions } from "./CustomFieldValuesEditor";
import { FieldSetupButton } from "./InlineFieldSettings";
import QuotationOutputActions from "./QuotationOutputActions";
import { CurrentReceiptNotice, QuotationReceipts, useCurrentReceipt } from "./ReceiptsPanel";
import { ConvertedStockStatus, OrderCheckPreview, QuoteStockReservation } from "./OrderCheckPanel";

export type QuotationDetailTarget = { id?: number; customerId?: number; requestKey?: string | number };
type Props = { companyId: number; currentUserId: number; permissions: string[]; onChanged?: () => void | Promise<void>; onDecision?: (id: number) => void; onOpenOrder?: (id: number) => void; onOpenOpportunity?: (id: number) => void; detailTarget?: QuotationDetailTarget | null };
type Option = { id: number; code: string; name: string };
type Product = Option & { specification: string; unit: string; taxRate: string };
type Options = { customers: Option[]; products: Product[]; units: Option[]; opportunities: Array<{ id: number; title: string }> };
type CustomValues = Record<string,unknown>;
type FieldLabels = Record<string,string>;
type Line = { id: number; customValues?: CustomValues; lineNumber: number; productId: number; productCode: string; productName: string; specification: string; unit: string; quantity: string; unitPrice: string; taxRate: string; amountIncludingTax: string; amountExcludingTax: string; taxAmount: string; notes: string };
type Quote = { id: number; customValues?: CustomValues; customLabels?: FieldLabels; lineCustomLabels?: FieldLabels; quoteNumber: string; customerId: number; customerName: string; customerGroupName: string; orgUnitId: number | null; orgUnitName: string;
  opportunityId: number | null; opportunityTitle: string; quoteDate: string; validUntil: string; taxRate: string; status: string; revision: number; notes: string;
  createdByUserId: number; createdBy: string; approvedBy: string; approvedAt: string | null; convertedOrderId: number | null; convertedOrderNumber: string;
  amountIncludingTax: string; amountExcludingTax: string; taxAmount: string; expired: boolean; lines?: Line[]; versions?: Version[];
  reservationOnConvert?: "partial" | "full" | "none" };
type Version = { revision: number; action: string; reason: string; actor: string; createdAt: string; snapshot: Quote };
type Listing = { quotations: Quote[]; total: number; page: number; pageSize: number; options: Options };
type Detail = { quotation: Quote; options?: Options; reservation?: { orderId:number; reservationIds:number[]; partial:boolean } };
type Action = "submit" | "approve" | "return" | "cancel" | "convert";
type DraftLine = { key: string; id?: number; customValues?: CustomValues; productId: string; label: string; unit: string; quantity: string; unitPrice: string; notes: string };
const STATUS: Record<string, string> = { draft: "草稿", submitted: "待审核", approved: "已批准", converted: "已转订单", cancelled: "已作废" };
const ACTIONS: Record<string, string> = { create: "新建", edit: "修改草稿", submit: "提交审核", approve: "批准报价", return: "退回草稿", cancel: "作废报价", convert: "转销售订单" };
const EMPTY: Options = { customers: [], products: [], units: [], opportunities: [] };
const money = (value: string) => { const [whole, decimal = ""] = (value || "0").split("."); return `¥${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${decimal.padEnd(2, "0")}`; };
const newLine = (): DraftLine => ({ key: crypto.randomUUID(), productId: "", label: "", unit: "", quantity: "1", unitPrice: "", notes: "" });
function rate(percent: string) { if (!/^\d{1,3}(?:\.\d{1,4})?$/.test(percent) || Number(percent) > 100) throw new Error("税率应在 0% 至 100% 之间，最多 4 位小数"); return (Number(percent) / 100).toFixed(6); }
class QuotationRequestError extends Error { constructor(message: string, readonly status: number) { super(message); } }
async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const data = await response.json().catch(() => { if (response.ok) throw new Error("服务器响应不完整，暂时无法确认结果"); return {}; });
  if (!response.ok) throw new QuotationRequestError(typeof data?.error === "string" ? data.error : `请求失败（${response.status}）`, response.status);
  return data as T;
}
function checkedDetail(result: Detail): Detail {
  const quote = result?.quotation;
  if (!quote || !Number.isSafeInteger(quote.id) || quote.id <= 0 || !Number.isSafeInteger(quote.revision) || quote.revision <= 0
    || typeof quote.quoteNumber !== "string" || !quote.quoteNumber || !QUOTATION_STATUSES.some(status => status === quote.status)
    || ![quote.amountIncludingTax, quote.amountExcludingTax, quote.taxAmount].every(value => typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value))
    || !Array.isArray(quote.lines) || !quote.lines.every(line => line && Number.isSafeInteger(line.productId) && typeof line.unit === "string"
      && [line.quantity, line.unitPrice, line.amountIncludingTax, line.amountExcludingTax, line.taxAmount].every(value => typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)))) {
    throw new Error("服务器返回的报价详情不完整");
  }
  return result;
}

/** Keep an uncertain write frozen until its original identity has been reconciled. */
function useQuotationMutation(onSaved: (quote: Quote) => void | Promise<void>, setError: (message: string) => void) {
  const [busy, setBusy] = useState(false), [committed, setCommitted] = useState(false), [uncertain, setUncertain] = useState(false);
  const inFlight = useRef(false), completed = useRef(false), active = useRef(true);
  const request = useRef<{ fingerprint: string; id: string; payload: Record<string, unknown>; uncertain: boolean } | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  async function submit(payload: Record<string, unknown>, form: HTMLFormElement) {
    if (inFlight.current || completed.current || !active.current) return;
    inFlight.current = true; setBusy(true); setError("");
    try {
      const fingerprint = JSON.stringify(payload);
      if (!request.current?.uncertain && request.current?.fingerprint !== fingerprint) request.current = { fingerprint, id: crypto.randomUUID(), payload, uncertain: false };
      const current = request.current!;
      let result: Detail;
      try {
        const response = await api<Detail & { ok?: boolean }>("/api/quotations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...current.payload, requestId: current.id }) });
        if (response?.ok !== true) throw new Error("服务器没有确认操作结果");
        result = checkedDetail(response);
        if (current.payload.action === "convert") {
          const reserved = result.reservation;
          if (current.payload.reservation && (!reserved || reserved.orderId!==result.quotation.convertedOrderId || !reserved.reservationIds?.length))
            throw new Error("预占结果未确认，请刷新核对锁货状态");
          result.quotation = {...result.quotation,reservationOnConvert:reserved ? reserved.partial ? "partial" : "full" : "none"};
        }
        if (current.payload.id != null && Number(current.payload.id) !== result.quotation.id) throw new Error("服务器返回的报价与本次请求不一致");
      } catch (failure) {
        current.uncertain = !(failure instanceof QuotationRequestError && failure.status >= 400 && failure.status < 500 && failure.status !== 408);
        if (active.current) {
          setUncertain(current.uncertain);
          setError(current.uncertain ? "暂时无法确认上次是否已保存。输入已保留，请点击“重试确认上次结果”；会使用原请求核对，不会重复创建报价或订单。" : failure instanceof Error ? failure.message : "操作失败，请重试");
        }
        return;
      }
      if (!active.current) return;
      completed.current = true; setCommitted(true); setUncertain(false); notifyWorkspaceFormSaved(form);
      try { await onSaved(result.quotation); }
      catch (failure) { if (active.current) setError(`已保存成功，但更新显示失败，请关闭后刷新；无需重复提交。${failure instanceof Error ? failure.message : ""}`); }
    } finally { inFlight.current = false; if (active.current) setBusy(false); }
  }
  return { busy, committed, uncertain, submit };
}
function Field({ label, error, wide = false, children }: { label: string; error?: string; wide?: boolean; children: ReactNode }) { return <label className={wide ? "wide" : undefined}><span>{label}</span>{children}{error && <span className={styles.fieldError} role="alert">{error}</span>}</label>; }
function Modal({ title, busy = false, onClose, children }: { title: string; busy?: boolean; onClose: () => void; children: ReactNode }) {
  return <GuardedModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label={title} data-quotation-dialog="true" busy={busy} onClose={onClose}>
    <button className="modal-backdrop" type="button" data-dialog-dismiss aria-label="关闭" disabled={busy} onClick={onClose} /><div className={`modal-card ${styles.modal}`} tabIndex={-1}><div className={`panel-title ${styles.modalTitle}`}><h2>{title}</h2><button className="icon-only" type="button" data-dialog-dismiss aria-label="关闭" disabled={busy} onClick={onClose}><X size={18} /></button></div><div className={styles.modalBody}>{children}</div></div>
  </GuardedModalLayer>;
}
function QuotationFields({ values,labels }: { values?: CustomValues; labels?: FieldLabels }) {
  const entries = Object.entries(values ?? {}).filter(([,value]) => value != null && value !== "" && !(Array.isArray(value) && !value.length));
  if (!entries.length) return null;
  return <div className={styles.hint} style={{whiteSpace:"normal",overflowWrap:"anywhere"}}>
    {entries.map(([key,value]) => <div key={key}>
      <strong>{labels?.[key] || key}</strong>　{typeof value === "boolean" ? (value ? "是" : "否") : Array.isArray(value) ? value.join("、") : String(value)}
    </div>)}
  </div>;
}
function QuoteLines({ lines, labels }: { lines: Line[]; labels?:FieldLabels }) { return <div className="data-table-wrap"><table className={`data-table ${styles.table}`}><thead><tr><th>#</th><th>商品 / 规格</th><th>单位</th><th>数量</th><th>含税单价</th><th>税率</th><th>未税金额</th><th>税额</th><th>含税金额</th></tr></thead><tbody>{lines.map(line => <tr key={line.lineNumber}><td>{line.lineNumber}</td><td>{line.productCode} · {line.productName}<small className="block-small">{line.specification}</small><QuotationFields values={line.customValues} labels={labels} /></td><td>{line.unit}</td><td>{line.quantity}</td><td>{line.unitPrice}</td><td>{Number(line.taxRate) * 100}%</td><td>{money(line.amountExcludingTax)}</td><td>{money(line.taxAmount)}</td><td>{money(line.amountIncludingTax)}</td></tr>)}</tbody></table></div>; }

function Draft({ companyId, quote, initialOptions, onClose, onSaved }: { companyId: number; quote?: Quote; initialOptions: Options; onClose: () => void; onSaved: (quote: Quote) => void | Promise<void> }) {
  const [customerId, setCustomerId] = useState(String(quote?.customerId ?? "")), [orgUnitId, setOrgUnitId] = useState(String(quote?.orgUnitId ?? "")), [opportunityId, setOpportunityId] = useState(String(quote?.opportunityId ?? ""));
  const [date, setDate] = useState(quote?.quoteDate ?? businessToday()), [until, setUntil] = useState(quote?.validUntil ?? businessToday()), [taxPercent, setTaxPercent] = useState(String(Number(quote?.taxRate ?? "0.13") * 100));
  const [notes, setNotes] = useState(quote?.notes ?? ""), [reason, setReason] = useState("");
  const [lines, setLines] = useState<DraftLine[]>(quote?.lines?.map(line => ({ key: crypto.randomUUID(), id:line.id, customValues:line.customValues, productId: String(line.productId), label: `${line.productCode} · ${line.productName}`, unit: line.unit, quantity: line.quantity, unitPrice: line.unitPrice, notes: line.notes })) ?? [newLine()]);
  const headerFields = useCustomFieldDefinitions(companyId,"quotation");
  const lineFields = useCustomFieldDefinitions(companyId,"quotation_item");
  const fieldsReady = headerFields.ready && lineFields.ready;
  const [options, setOptions] = useState(initialOptions), [customerSearch, setCustomerSearch] = useState(""), [productSearch, setProductSearch] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({}), [error, setError] = useState(""), [loadingOptions, setLoadingOptions] = useState(false);
  const mutation = useQuotationMutation(onSaved, setError), { busy, committed, uncertain } = mutation;
  const sequence = useRef(0);
  useEffect(() => {
    const id = ++sequence.current, controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoadingOptions(true);
      try {
        const params = new URLSearchParams({ companyId: String(companyId), optionsOnly: "1", customerQuery: customerSearch, productQuery: productSearch }); if (customerId) params.set("customerId", customerId);
        const response = await api<{ options: Options }>(`/api/quotations?${params}`, { signal: controller.signal });
        if (!controller.signal.aborted && id === sequence.current) setOptions(current => ({ ...response.options, customers: [...response.options.customers, ...current.customers.filter(item => String(item.id) === customerId && !response.options.customers.some(candidate => candidate.id === item.id))] }));
      } catch (failure) { if (!controller.signal.aborted && id === sequence.current) setError(failure instanceof Error ? failure.message : "候选资料加载失败"); }
      finally { if (!controller.signal.aborted && id === sequence.current) setLoadingOptions(false); }
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [companyId, customerId, customerSearch, productSearch]);
  const changeLine = (key: string, patch: Partial<DraftLine>) => setLines(current => current.map(line => line.key === key ? { ...line, ...patch } : line));
  let totals: ReturnType<typeof quotationTotals> | null = null;
  try { totals = quotationTotals(lines.map(line => quotationLine(line.quantity, line.unitPrice, rate(taxPercent)))); } catch { /* field validation below */ }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); const invalid: Record<string, string> = {};
    if (!customerId) invalid.customer = "请选择报价客户";
    try { quotationDate(date, "报价日期"); if (date > businessToday()) throw new Error("报价日期不得晚于今天"); } catch (failure) { invalid.date = (failure as Error).message; }
    try { quotationDate(until, "有效期"); if (until < date) throw new Error("有效期不得早于报价日期"); } catch (failure) { invalid.until = (failure as Error).message; }
    let taxRate = ""; try { taxRate = rate(taxPercent); } catch (failure) { invalid.tax = (failure as Error).message; }
    for (const [index, line] of lines.entries()) { if (!line.productId || !line.unit) invalid[`line-${index}`] = "请选择有计量单位的商品"; else try { quotationLine(line.quantity, line.unitPrice, taxRate); } catch (failure) { invalid[`line-${index}`] = (failure as Error).message; } }
    if (quote && !reason.trim()) invalid.reason = "请填写修改原因";
    if (!totals && !Object.keys(invalid).length) invalid.lines = "报价合计超出范围或没有商品明细";
    setErrors(invalid); if (Object.keys(invalid).length) return;
    if (!uncertain && !fieldsReady) { setError("请等待报价字段加载完成后再保存。"); return; }
    const hasCustomFields = headerFields.fields.length || lineFields.fields.length;
    if (hasCustomFields && !uncertain && !event.currentTarget.reportValidity()) return;
    const form = hasCustomFields ? new FormData(event.currentTarget) : null;
    const body = { companyId, action: quote ? "edit" : "create", ...(quote ? { id: quote.id, revision: quote.revision } : {}), customerId, orgUnitId, opportunityId,
      quoteDate: date, validUntil: until, taxRate, notes, reason,
      customValues: form ? customValuesFromForm(form,headerFields.fields,"quote_") : {},
      lines: lines.map(line => ({
        id:line.id, productId: line.productId, unit: line.unit, quantity: line.quantity, unitPrice: line.unitPrice, notes: line.notes,
        customValues: form ? customValuesFromForm(form,lineFields.fields,"line_" + line.key + "_") : {},
      })) };
    await mutation.submit(body, event.currentTarget);
  }
  return <Modal title={quote ? `修改草稿 · ${quote.quoteNumber}` : "新增销售报价"} busy={busy} onClose={onClose}><form onSubmit={save} noValidate><fieldset className={styles.fieldset} disabled={busy || committed || uncertain}><div className="form-grid">
    <Field label="搜索客户"><input value={customerSearch} maxLength={120} onChange={event => setCustomerSearch(event.target.value)} placeholder="客户名称或编码" /></Field>
    <Field label="报价客户 *" error={errors.customer}><select value={customerId} aria-invalid={Boolean(errors.customer)} onChange={event => { setCustomerId(event.target.value); setOrgUnitId(""); setOpportunityId(""); }}><option value="">请选择客户</option>{customerId && !options.customers.some(item => String(item.id) === customerId) && <option value={customerId}>{quote?.customerName || `客户 #${customerId}`}</option>}{options.customers.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}</select></Field>
    <Field label="客户采购部门"><select value={orgUnitId} disabled={!customerId} onChange={event => setOrgUnitId(event.target.value)}><option value="">未指定部门</option>{orgUnitId && !options.units.some(item => String(item.id) === orgUnitId) && <option value={orgUnitId}>{quote?.orgUnitName || `部门 #${orgUnitId}`}</option>}{options.units.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
    <Field label="关联商机"><select value={opportunityId} disabled={!customerId} onChange={event => setOpportunityId(event.target.value)}><option value="">不关联商机</option>{opportunityId && !options.opportunities.some(item => String(item.id) === opportunityId) && <option value={opportunityId}>{quote?.opportunityTitle || `商机 #${opportunityId}`}</option>}{options.opportunities.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></Field>
    <Field label="报价日期 *" error={errors.date}><input type="date" value={date} onChange={event => setDate(event.target.value)} /></Field><Field label="有效期至 *" error={errors.until}><input type="date" value={until} onChange={event => setUntil(event.target.value)} /></Field>
    <Field label="整单税率（%）*" error={errors.tax}><input value={taxPercent} inputMode="decimal" onChange={event => setTaxPercent(event.target.value)} /></Field><Field label="备注"><input value={notes} maxLength={3000} onChange={event => setNotes(event.target.value)} /></Field>
  </div>
  <CustomFieldValuesEditor {...headerFields} companyId={companyId} entityType="quotation" onRetry={headerFields.retry} values={quote?.customValues} prefix="quote_" title="报价单自定义字段" />
  <p className={styles.hint}>单价为含税单价，金额逐行精确到分。同一报价使用一个税率，不同税率请分别开单。</p><div className={styles.lineToolbar}><strong>商品明细（{lines.length} 行）</strong><FieldSetupButton companyId={companyId} entityType="quotation_item" /><label className="search-box"><Search size={15} /><input value={productSearch} maxLength={120} placeholder="搜索商品编码、名称或规格" onChange={event => setProductSearch(event.target.value)} /></label></div>
  {lineFields.loading && <p role="status" className={styles.hint}>正在加载报价明细字段…</p>}
  {lineFields.error && <p role="alert" className={styles.error}>{lineFields.error} <button type="button" className="button-link" onClick={lineFields.retry}>重试</button></p>}
  <div className={`data-table-wrap ${styles.editTable}`}><table className="data-table" style={{minWidth:990 + 164 * lineFields.fields.length}}><thead><tr><th>#</th><th>商品</th><th>数量</th><th>含税单价</th><th>单位</th><th>含税金额</th>
    {lineFields.fields.map(field => <th key={field.fieldKey} style={{width:164}}>{field.label}{field.required ? " *" : ""}</th>)}
    <th style={{width:40}} /></tr></thead><tbody>{lines.map((line, index) => { let amount = "—"; try { amount = money(quotationLine(line.quantity, line.unitPrice, rate(taxPercent)).amountIncludingTax); } catch { /* incomplete */ } return <tr key={line.key}><td>{index + 1}</td><td><select aria-label={`第 ${index + 1} 行商品`} value={line.productId} onChange={event => { const product = options.products.find(item => item.id === Number(event.target.value)); changeLine(line.key, { productId: event.target.value, label: product ? `${product.code} · ${product.name}` : "", unit: product?.unit ?? "" }); }}><option value="">请选择商品</option>{line.productId && !options.products.some(item => String(item.id) === line.productId) && <option value={line.productId}>{line.label}</option>}{options.products.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name} {item.specification}</option>)}</select>{errors[`line-${index}`] && <span className={styles.fieldError} role="alert">{errors[`line-${index}`]}</span>}<input aria-label={`第 ${index + 1} 行备注`} value={line.notes} maxLength={500} placeholder="行备注（选填）" onChange={event => changeLine(line.key, { notes: event.target.value })} /></td><td><input aria-label={`第 ${index + 1} 行数量`} inputMode="decimal" value={line.quantity} onChange={event => changeLine(line.key, { quantity: event.target.value })} /></td><td><input aria-label={`第 ${index + 1} 行含税单价`} inputMode="decimal" value={line.unitPrice} onChange={event => changeLine(line.key, { unitPrice: event.target.value })} /></td><td>{line.unit || "—"}</td><td>{amount}</td>
    {lineFields.fields.map(field => <td key={field.fieldKey}>{customFieldInput(field,line.customValues?.[field.fieldKey],"line_" + line.key + "_")}</td>)}
    <td><button className="icon-only" type="button" data-dirty-action aria-label={`删除第 ${index + 1} 行`} disabled={lines.length <= 1} onClick={() => setLines(current => current.filter(item => item.key !== line.key))}><Trash2 size={16} /></button></td></tr>; })}</tbody></table></div>
  <button type="button" data-dirty-action className={`secondary-btn ${styles.addLine}`} disabled={lines.length >= 200} onClick={() => setLines(current => [...current, newLine()])}><Plus size={15} />添加商品行</button>{errors.lines && <p className={styles.fieldError}>{errors.lines}</p>}
  {totals && <div className={styles.summary}><div><span>未税金额</span><strong>{money(totals.amountExcludingTax)}</strong></div><div><span>税额</span><strong>{money(totals.taxAmount)}</strong></div><div><span>含税合计</span><strong>{money(totals.amountIncludingTax)}</strong></div><div><span>商品行数</span><strong>{lines.length}</strong></div></div>}
  {quote && <div className="form-grid"><Field label="修改原因 *" error={errors.reason} wide><textarea value={reason} maxLength={500} rows={2} onChange={event => setReason(event.target.value)} /></Field></div>}</fieldset>
  {loadingOptions && <p className={styles.hint}>正在更新候选资料...</p>}{error && <p className={styles.error} role="alert">{error}</p>}<div className={styles.footer}><button type="button" data-close-dialog data-dialog-dismiss className="secondary-btn" disabled={busy} onClick={onClose}>{committed ? "关闭" : "取消"}</button><button className="primary-btn" disabled={busy || committed || ((!fieldsReady || loadingOptions) && !uncertain)}>{busy ? "保存中..." : committed ? "已保存" : uncertain ? "重试确认上次结果" : "保存草稿"}</button></div></form></Modal>;
}
function ActionDialog({ companyId, quote, action, permissions=[], onClose, onSaved }: { companyId: number; quote: Quote; action: Action; permissions?: string[]; onClose: () => void; onSaved: (quote: Quote) => void | Promise<void> }) {
  const [reason, setReason] = useState(""), [date, setDate] = useState(businessToday()), [error, setError] = useState("");
  const [reserve,setReserve] = useState(false);
  const readPlan = useRef<((form:HTMLFormElement)=>Record<string,unknown>) | null>(null);
  const canReserve = ["customers.read","products.read","inventory.read","inventory.write","inventory.approve"].every(p=>permissions.includes(p));
  const receipt = useCurrentReceipt(companyId, action === "convert" ? quote : undefined);
  const mutation = useQuotationMutation(onSaved, setError), { busy, committed, uncertain } = mutation;
  const preventConversion = action === "convert" && receipt.blocked && !uncertain;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (preventConversion) return;
    setError(""); if (!reason.trim()) { setError("请填写操作原因"); return; }
    let reservation;
    if (reserve && !uncertain) {
      if (!readPlan.current || !canReserve) {setError("请刷新后重新选择预占仓批");return;}
      try { reservation = readPlan.current(event.currentTarget); }
      catch (e) { setError(e instanceof Error ? e.message : "请核对分配"); return; }
    }
    await mutation.submit({ companyId, id: quote.id, revision: quote.revision, action, reason,
      ...(action === "convert" ? { orderDate: date } : {}), ...(reservation ? {reservation} : {}) }, event.currentTarget);
  }
  return <Modal title={`${ACTIONS[action]} · ${quote.quoteNumber}`} busy={busy} onClose={onClose}><form onSubmit={submit}>
    {action === "convert" && !uncertain && <CurrentReceiptNotice receipt={receipt} />}
    <fieldset disabled={busy || committed || uncertain || preventConversion} className={styles.fieldset}>
      {!preventConversion && <p className={styles.confirm}>{action === "convert" ? "确认客户已接受此报价。继续将按已批准的商品和价格生成一笔真实销售订单。不会自动出库、收款或开票。" : action === "approve" ? "批准后金额和明细锁定，业务人员才能明确转为销售订单。" : action === "cancel" ? "报价将保留全部历史并标记作废，不能再转单。" : action === "return" ? "退回草稿后允许修改，修改完成需要再次提交审核。" : "提交后锁定报价明细，等待管理员审核。"}</p>}
      <div className="form-grid">{action === "convert" && <Field label="订单日期 *"><input type="date" required value={date} onChange={event => setDate(event.target.value)} /></Field>}<Field label="操作原因 *" wide><textarea required rows={3} value={reason} maxLength={500} onChange={event => setReason(event.target.value)} /></Field></div>
      {action === "convert" && <>
        {canReserve && <label style={{display:"flex",alignItems:"center",gap:8,margin:"10px 0"}}>
          <input type="checkbox" style={{width:16,height:16}} checked={reserve}
            onChange={e=>{setReserve(e.target.checked);setError("");}}/>一起预占现货
        </label>}
        {reserve && canReserve ? <QuoteStockReservation ref={readPlan} companyId={companyId} quote={quote}/>
          : <p className={styles.hint}>尚未锁货。本次只生成订单，不预占现货。{!canReserve && "如需预占，请联系有库存操作和审核权限的成员。"}</p>}
      </>}
    </fieldset>{error && <p className={styles.error} role="alert">{error}</p>}<div className={styles.footer}><button className="secondary-btn" type="button" data-close-dialog data-dialog-dismiss disabled={busy} onClick={onClose}>{committed ? "关闭" : "取消"}</button><button className="primary-btn" disabled={busy || committed || preventConversion}>{busy ? "处理中..." : committed ? "已保存" : uncertain ? "重试确认上次结果" : `确认${ACTIONS[action]}`}</button></div></form></Modal>;
}

export default function QuotationsPage(props: Props) { return <QuotationWorkspace key={props.companyId} {...props} />; }

function QuotationWorkspace({ companyId, currentUserId, permissions, onChanged, onOpenOrder, onOpenOpportunity, onDecision, detailTarget }: Props) {
  const [data, setData] = useState<Listing | null>(null), [detail, setDetail] = useState<Detail | null>(null), [mode, setMode] = useState<"create" | "edit" | "detail" | null>(null), [action, setAction] = useState<Action | null>(null);
  const [page, setPage] = useState(1), [jump, setJump] = useState("1"), [status, setStatus] = useState(""), [query, setQuery] = useState(""), [search, setSearch] = useState("");
  const [customerFilter, setCustomerFilter] = useState<number | null>(null);
  const [error, setError] = useState(""), [loading, setLoading] = useState(false), [notice, setNotice] = useState(""), [refreshWarning, setRefreshWarning] = useState("");
  const sequence = useRef(0), detailSequence = useRef(0), refreshSequence = useRef(0), activePage = useRef(true);
  const canWrite = permissions.includes("orders.write"), canApprove = canWrite && permissions.includes("records.correct");
  const canExport = permissions.includes("orders.read") && permissions.includes("reports.export");
  const editing = useRef(false);
  useEffect(() => {
    const listRequests = sequence, detailRequests = detailSequence, refreshes = refreshSequence;
    activePage.current = true;
    return () => { activePage.current = false; listRequests.current++; detailRequests.current++; refreshes.current++; };
  }, []);
  useEffect(() => { editing.current = mode === "create" || mode === "edit" || Boolean(action); }, [mode, action]);
  const load = useCallback(async (reportError = true) => {
    const id = ++sequence.current; setLoading(true); setError("");
    try { const params = new URLSearchParams({ companyId: String(companyId), page: String(page), pageSize: "20", q: search, status }); if (customerFilter) params.set("customerId", String(customerFilter)); const result = await api<Listing>(`/api/quotations?${params}`); if (!result || !Array.isArray(result.quotations) || !Number.isFinite(result.total)) throw new Error("报价列表响应不完整"); if (activePage.current && id === sequence.current) { setData(result); setJump(String(page)); } }
    catch (failure) { const message = failure instanceof Error ? failure.message : "报价加载失败"; if (activePage.current && id === sequence.current && reportError) setError(message); return message; } finally { if (activePage.current && id === sequence.current) setLoading(false); }
  }, [companyId, page, search, status, customerFilter]);
  useEffect(() => { const requests = sequence, timer = window.setTimeout(() => void load(), 0); return () => { clearTimeout(timer); requests.current++; }; }, [load]);
  const open = useCallback(async (id: number) => { const request = ++detailSequence.current; setError(""); try { const result = checkedDetail(await api<Detail>(`/api/quotations?companyId=${companyId}&id=${id}`)); if (result.quotation.id !== id) throw new Error("报价详情与所选记录不一致"); if (activePage.current && request === detailSequence.current) { setDetail(result); setMode("detail"); } } catch (failure) { if (activePage.current && request === detailSequence.current) setError(failure instanceof Error ? failure.message : "详情加载失败"); } }, [companyId]);
  function closeDetail() { detailSequence.current++; setMode(null); }
  const targetId = detailTarget?.id, targetCustomer = detailTarget?.customerId, targetRequestKey = detailTarget?.requestKey;
  useEffect(() => {
    if (!targetId && !targetCustomer) return;
    const timer = window.setTimeout(() => {
      if (document.querySelector('[data-quotation-dialog][data-busy="true"]')) return;
      if (editing.current && !window.confirm("当前报价编辑尚未提交。确定放弃输入并打开另一条记录吗？")) return;
      detailSequence.current++; setCustomerFilter(targetCustomer ?? null); setPage(1); setQuery(""); setSearch(""); setStatus(""); setAction(null); setMode(null); setDetail(null);
      if (targetId) void open(targetId);
    }, 0);
    return () => clearTimeout(timer);
  }, [targetId, targetCustomer, targetRequestKey, open]);
  async function saved(quote: Quote) {
    if (!activePage.current) return;
    const current = ++refreshSequence.current, detailRequest = ++detailSequence.current;
    setDetail({ quotation: quote, options: detail?.options ?? data?.options }); setMode("detail"); setAction(null); setRefreshWarning("");
    const stockNotice = quote.reservationOnConvert==="partial" ? "部分现货已预占，其余尚未锁货" : quote.reservationOnConvert==="full" ? "已预占全部现货" : "本次未预占，尚未锁货";
    setNotice(quote.status === "converted" ? `已生成销售订单 ${quote.convertedOrderNumber} · ${stockNotice}` : "报价已保存，历史版本已保留");
    const refreshDetail = async () => {
      const result = checkedDetail(await api<Detail>(`/api/quotations?companyId=${companyId}&id=${quote.id}`));
      if (result.quotation.id !== quote.id) throw new Error("报价详情与已保存记录不一致");
      if (activePage.current && detailRequest === detailSequence.current) setDetail(previous => previous?.quotation.id === quote.id && previous.quotation.revision <= result.quotation.revision ? result : previous);
    };
    const results = await Promise.allSettled([load(false), refreshDetail(), Promise.resolve().then(() => activePage.current && current === refreshSequence.current ? onChanged?.() : undefined)]);
    if (!activePage.current || current !== refreshSequence.current) return;
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason instanceof Error ? result.reason.message : "刷新失败"] : typeof result.value === "string" ? [result.value] : []);
    if (failures.length) setRefreshWarning(`报价已保存成功，但部分列表、详情或首页未刷新：${failures.join("；")}。请刷新页面，无需重复提交。`);
  }
  const quote = detail?.quotation, owned = quote && (quote.createdByUserId === currentUserId || canApprove), pages = Math.max(1, Math.ceil((data?.total ?? 0) / 20));
  const currentReceipt = useCurrentReceipt(companyId, mode === "detail" && !action ? quote : undefined);
  const columns: TableColumn<Quote>[] = [
    { key: "quoteNumber", label: "报价单号", defaultWidth: 200, minWidth: 120, requiredVisible: true, render: item => <button type="button" className={styles.link} onClick={() => void open(item.id)}>{item.quoteNumber}</button> },
    { key: "customer", label: "客户 / 采购部门", defaultWidth: 240, render: item => <>{item.customerName}<small className="block-small">{item.orgUnitName || "未指定部门"}</small></> },
    { key: "quoteDate", label: "报价日期", defaultWidth: 130, render: item => item.quoteDate },
    { key: "validUntil", label: "有效期", defaultWidth: 140, render: item => <>{item.validUntil}{item.expired && !["converted", "cancelled"].includes(item.status) && <small className={styles.fieldError}>已过期</small>}</> },
    { key: "amountIncludingTax", label: "含税合计", defaultWidth: 150, render: item => money(item.amountIncludingTax) },
    { key: "status", label: "状态", defaultWidth: 110, render: item => STATUS[item.status] },
    { key: "createdBy", label: "制单人", defaultWidth: 120, render: item => item.createdBy },
    { key: "convertedOrder", label: "关联订单", defaultWidth: 190, render: item => item.convertedOrderNumber || "—" },
  ];
  return <div className={`page-stack ${styles.workspace}`}><div className="section-heading"><div><span className="eyebrow">销售管理</span><h1>销售报价</h1></div><div className="button-row"><button type="button" className="secondary-btn" disabled={loading} onClick={() => void load()}><RefreshCw size={16} />刷新</button>{canWrite && <button className="primary-btn" onClick={() => { detailSequence.current++; setDetail(null); setMode("create"); }}><Plus size={16} />新增报价</button>}</div></div>
    {customerFilter && <div className="validation-box"><FileText size={18} /><span>正在查看指定客户的报价单（含已作废记录）</span><button type="button" className="button-link" onClick={() => { setCustomerFilter(null); setPage(1); }}>查看全部客户</button></div>}
    {notice && <div className={styles.success}><CheckCircle2 size={18} />{notice}<button aria-label="关闭提示" onClick={() => setNotice("")}><X size={16} /></button></div>}{refreshWarning && <p className={styles.error} role="alert">{refreshWarning}</p>}{error && <p className={styles.error} role="alert">{error}</p>}
    <article className="panel"><div className={`table-toolbar ${styles.toolbar}`}><form data-workspace-filter className="search-box" onSubmit={event => { event.preventDefault(); setSearch(query.trim()); setPage(1); }}><Search size={16} /><input value={query} maxLength={120} placeholder="搜索报价单号或客户" onChange={event => setQuery(event.target.value)} /><button className="button-link">搜索</button></form><select aria-label="报价状态" value={status} onChange={event => { setStatus(event.target.value); setPage(1); }}><option value="">全部状态</option>{QUOTATION_STATUSES.map(item => <option key={item} value={item}>{STATUS[item]}</option>)}</select></div>
    <ConfigurableDataTable tableId="quotations.list" tableLabel="销售报价" columns={columns} rows={loading ? [] : data?.quotations ?? []} rowKey="id" className={styles.table} loading={loading} empty={<div className={styles.empty}><FileText size={25} /><strong>暂无报价</strong></div>} />
    <div className={styles.pagination}><span>共 {data?.total ?? 0} 条 · 第 {page} / {pages} 页</span><button className="icon-only" aria-label="上一页" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}><ChevronLeft size={16} /></button><button className="icon-only" aria-label="下一页" disabled={page >= pages || loading} onClick={() => setPage(page + 1)}><ChevronRight size={16} /></button><form data-workspace-filter onSubmit={event => { event.preventDefault(); setPage(Math.max(1, Math.min(pages, Math.trunc(Number(jump) || 1)))); }}><input type="number" min="1" max={pages} value={jump} aria-label="跳转页码" onChange={event => setJump(event.target.value)} /><button className="button-link">跳转</button></form></div></article>
    {quote && mode === "detail" && !action && <Modal title={`${quote.quoteNumber} · ${STATUS[quote.status]}`} onClose={closeDetail}><div className={styles.summary}><div><span>报价客户</span><strong>{quote.customerName}</strong></div><div><span>采购部门</span><strong>{quote.orgUnitName || "未指定"}</strong></div><div><span>含税合计</span><strong>{money(quote.amountIncludingTax)}</strong></div><div><span>有效期至</span><strong>{quote.validUntil}{quote.expired ? " · 已过期" : ""}</strong></div><div><span>关联商机</span><strong>{quote.opportunityTitle || "无"}</strong></div><div><span>制单人</span><strong>{quote.createdBy}</strong></div><div><span>批准人</span><strong>{quote.approvedBy || "待审核"}</strong></div><div><span>版本</span><strong>v{quote.revision}</strong></div></div>
    <CurrentReceiptNotice receipt={currentReceipt} />
    <div className={styles.detailActions}>
      {onDecision && !["cancelled","converted"].includes(quote.status) &&
        <button type="button" className="secondary-btn" data-dialog-dismiss onClick={()=>{detailSequence.current++; setMode(null); onDecision(quote.id);}}>接单推演</button>}
      {canWrite && owned && quote.status === "draft" && <><button className="secondary-btn" onClick={() => { detailSequence.current++; setMode("edit"); }}>修改草稿</button><button className="primary-btn" disabled={quote.expired} onClick={() => { detailSequence.current++; setAction("submit"); }}>提交审核</button></>}{canApprove && quote.status === "submitted" && <><button className="primary-btn" disabled={quote.expired} onClick={() => { detailSequence.current++; setAction("approve"); }}>批准报价</button><button className="secondary-btn" onClick={() => { detailSequence.current++; setAction("return"); }}>退回草稿</button></>}{canWrite && quote.status === "approved" && <button className="primary-btn" disabled={quote.expired || currentReceipt.blocked} onClick={() => { detailSequence.current++; setAction("convert"); }}>确认成交并转订单</button>}{canWrite && ((owned && ["draft", "submitted"].includes(quote.status)) || (canApprove && quote.status === "approved")) && <button className="danger-btn" onClick={() => { detailSequence.current++; setAction("cancel"); }}>作废报价</button>}{quote.convertedOrderId && onOpenOrder && <button className="primary-btn" data-dialog-dismiss onClick={() => { detailSequence.current++; setMode(null); onOpenOrder(quote.convertedOrderId!); }}>查看销售订单</button>}</div>
    {canExport && <section aria-label={`当前报价版本 v${quote.revision} 输出`}><p className="muted">当前版本 v{quote.revision}</p><QuotationOutputActions companyId={companyId} quotationId={quote.id} revision={quote.revision} canExport={canExport} /></section>}
    <QuotationReceipts key={quote.id} companyId={companyId} currentUserId={currentUserId} permissions={permissions}
      id={quote.id} expectedRevision={quote.revision} onChanged={onChanged} onReceiptChanged={currentReceipt.refresh} />
    {quote.convertedOrderId && (permissions.includes("inventory.read")
      ? <ConvertedStockStatus key={quote.convertedOrderId} companyId={companyId} orderId={quote.convertedOrderId}/>
      : <p className={styles.note}>转单不会自动锁货，实际预占请联系仓库核对。</p>)}
    {!["cancelled", "converted"].includes(quote.status) && <OrderCheckPreview
      key={quote.id + "-" + quote.revision} companyId={companyId} permissions={permissions} customerId={quote.customerId}
      amountIncludingTax={quote.amountIncludingTax} quotationId={quote.id} quotationRevision={quote.revision} items={quote.lines ?? []} />}
    {quote.opportunityId && onOpenOpportunity && <p><button type="button" className={styles.link} data-dialog-dismiss onClick={() => { detailSequence.current++; setMode(null); onOpenOpportunity(quote.opportunityId!); }}>查看关联商机：{quote.opportunityTitle}</button></p>}
    {quote.convertedOrderNumber && <p className={styles.success}>已转换为销售订单 {quote.convertedOrderNumber}，不会重复生成。</p>}<QuotationFields values={quote.customValues} labels={quote.customLabels} /><QuoteLines lines={quote.lines ?? []} labels={quote.lineCustomLabels} /><p className={styles.note}>{quote.notes || "无备注"}</p><section className={styles.history}><h3>变更历史<small>最近 100 个版本</small></h3>{quote.versions?.map(version => <details key={version.revision} className={styles.receipt}><summary>v{version.revision} · {ACTIONS[version.action]} · {version.actor}<span>{new Date(version.createdAt).toLocaleString("zh-CN")}</span></summary><div className={styles.receiptMeta}>{version.reason}<br />客户：{version.snapshot.customerName}　部门：{version.snapshot.orgUnitName || "无"}　有效期：{version.snapshot.validUntil}　状态：{STATUS[version.snapshot.status]}<br />{version.snapshot.notes}</div><QuotationFields values={version.snapshot.customValues} labels={version.snapshot.customLabels} /><QuoteLines lines={version.snapshot.lines ?? []} labels={version.snapshot.lineCustomLabels} />{canExport && <section aria-label={`历史报价版本 v${version.revision} 输出`}><p className="muted">历史版本 v{version.revision}</p><QuotationOutputActions companyId={companyId} quotationId={quote.id} revision={version.revision} canExport={canExport} /></section>}</details>)}</section><div className={styles.footer}><button className="secondary-btn" data-dialog-dismiss onClick={closeDetail}>关闭</button></div></Modal>}
    {(mode === "create" || (mode === "edit" && quote)) && <Draft key={quote?.id ?? "new"} companyId={companyId} quote={mode === "edit" ? quote : undefined} initialOptions={detail?.options ?? data?.options ?? EMPTY} onClose={() => setMode(quote ? "detail" : null)} onSaved={saved} />}
    {quote && action && <ActionDialog key={quote.id+"-"+quote.revision+"-"+action} companyId={companyId} quote={quote} action={action} permissions={permissions} onClose={() => setAction(null)} onSaved={saved} />}
  </div>;
}
