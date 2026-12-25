"use client";

import { CheckCircle2, ChevronLeft, ChevronRight, ClipboardList, History, Plus, RefreshCw, Search, Users, X } from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { businessToday } from "../../lib/business-date";
import { CRM_KINDS, CRM_STAGES, LOSS_CATEGORIES, STAGE_NAMES as STAGES, crmAmount, crmDate, type CrmEntity, type CrmStage, type LossCategory } from "../../lib/crm-input";
import styles from "./CrmPage.module.css";
import GuardedModalLayer, { notifyWorkspaceFormSaved } from "./GuardedModalLayer";
import ConfigurableDataTable, { type TableColumn } from "./ConfigurableDataTable";
import CustomFieldValuesEditor, { customValuesFromForm, useCustomFieldDefinitions } from "./CustomFieldValuesEditor";
import CustomerInbox from "./CustomerInbox";
import CrmAgenda, { type AgendaAction } from "./CrmAgenda";
import type { Agenda, AgendaBucket } from "../../lib/crm-agenda";

export type CrmDetailTarget = { id?: number; entity?: CrmEntity; customerId?: number; requestKey?: string | number };
type Props = { onCase?: (messageId: number) => void; companyId: number; currentUserId: number; permissions: string[]; onChanged?: () => void | Promise<void>; onOpenQuotation?: (id: number) => void; onOpenOrder?: (id: number) => void; detailTarget?: CrmDetailTarget | null };
type CustomData = {customValues?: Record<string,unknown>; customLabels?: Record<string,string>};
type Row = CustomData & {
  id: number; revision: number; customerId: number | null; customerName: string; ownerUserId: number; ownerName: string;
  status: string; createdAt: string; updatedAt: string; name?: string; jobTitle?: string; phone?: string; email?: string; notes?: string;
  title?: string; prospectName?: string; source?: string; contactId?: number | null; contactName?: string; unclaimed?: boolean;
  expectedAmount?: string; expectedCloseDate?: string | null; nextFollowUpDate?: string | null; stage?: CrmStage; stageReason?: string; lossCategory?: LossCategory | null;
  opportunityId?: number | null; opportunityTitle?: string; kind?: string; subject?: string; content?: string; occurredDate?: string;
  dueDate?: string | null; taskStatus?: string; completionNote?: string;
};
type Option = { id: number; name: string; code?: string };
type OpportunityOption = { id: number; title: string; customerId: number | null; contactId: number | null };
type Options = { customers: Option[]; owners: Option[]; contacts: Option[]; opportunities: OpportunityOption[] };
type Version = { revision: number; action: string; reason: string; actor: string; createdAt: string; snapshot: Record<string, unknown> & CustomData };
type Detail = { entity: CrmEntity; record: Row; versions: Version[]; activities: Row[]; options?: Options;
  relatedQuotations?: Array<{ id: number; quoteNumber: string; status: string; amountIncludingTax: string; convertedOrderId: number | null; convertedOrderNumber: string }>; relatedQuotationsHasMore?: boolean };
type List = { entity: CrmEntity; rows: Row[]; total: number; page: number; pageSize: number; options: Options;
  summary: { pipeline: Array<{ stage: CrmStage; count: number; expectedAmount: string }>; openTaskCount: number; overdueTaskCount: number } };
type Tab = "opportunity" | "contact" | "activity" | "task" | "agenda";
type Action = "progress" | "complete" | "archive" | "restore" | "cancel";
type FormState = { entity: CrmEntity; record?: Row; seed?: Partial<Row> } | null;
const KINDS: Record<string, string> = { call: "电话跟进", email: "邮件沟通", meeting: "客户拜访", note: "跟进记录", task: "待办任务" };
const ACTIONS: Record<string, string> = { create: "新增", update: "更正", progress: "推进阶段", complete: "完成任务", archive: "归档", restore: "恢复", cancel: "取消任务", link_customer: "关联正式客户" };
const EMPTY_OPTIONS: Options = { customers: [], owners: [], contacts: [], opportunities: [] };
const money = (value?: string) => { const [whole, fraction = ""] = (value || "0").split("."); return `¥${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction.padEnd(2, "0")}`; };
const nameOf = (row: Pick<Row, "title" | "name" | "subject">) => row.title || row.name || row.subject || "CRM资料";
const taskState = (row: Row) => row.status === "archived" ? "已归档" : row.taskStatus === "cancelled" ? "已取消" : row.taskStatus === "done" ? "已完成" : row.dueDate && row.dueDate < businessToday() ? "已逾期" : "待完成";
function crmTableId(tab: Tab) { return `crm.${tab}.list`; }
function crmColumns(entity: CrmEntity): TableColumn<Row>[] {
  const details: TableColumn<Row>[] = [
    { key: "customer", label: "客户", defaultWidth: 220, render: row => row.customerName || row.prospectName || "潜在线索" },
    { key: "owner", label: "负责人", defaultWidth: 120, render: row => row.ownerName },
  ];
  if (entity === "contact") details.push(
    { key: "phone", label: "电话", defaultWidth: 150, render: row => row.phone || "—" },
    { key: "email", label: "邮箱", defaultWidth: 220, render: row => row.email || "—" },
    { key: "status", label: "状态", defaultWidth: 100, render: row => row.status === "active" ? "启用" : "已归档" },
  );
  else if (entity === "opportunity") details.push(
    { key: "stage", label: "阶段", defaultWidth: 120, render: row => STAGES[row.stage ?? "new"] },
    { key: "expectedAmount", label: "预计金额", defaultWidth: 150, render: row => money(row.expectedAmount) },
    { key: "nextFollowUpDate", label: "下次跟进", defaultWidth: 140, cellClassName: row => row.nextFollowUpDate && row.nextFollowUpDate < businessToday() ? styles.overdue : "", render: row => row.nextFollowUpDate || "—" },
    { key: "expectedCloseDate", label: "预计成交", defaultWidth: 140, render: row => row.expectedCloseDate || "—" },
  );
  else details.push(
    { key: "occurredDate", label: "业务日期", defaultWidth: 140, render: row => row.occurredDate },
    { key: "dueDate", label: "截止日期", defaultWidth: 140, render: row => row.kind === "task" ? row.dueDate : "—" },
    { key: "status", label: "状态", defaultWidth: 110, cellClassName: row => taskState(row) === "已逾期" ? styles.overdue : "", render: row => taskState(row) },
  );
  return details;
}
class CrmRequestError extends Error { constructor(message: string, readonly status: number) { super(message); } }
async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const body = await response.json().catch(() => { if (response.ok) throw new Error("服务器响应不完整，暂时无法确认结果"); return {}; });
  if (!response.ok) throw new CrmRequestError(body.error || `请求失败（${response.status}）`, response.status);
  return body as T;
}
function Modal({ title, busy = false, onClose, children }: { title: string; busy?: boolean; onClose: () => void; children: ReactNode }) {
  return <GuardedModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label={title} data-crm-dialog="true" busy={busy} onClose={onClose}>
    <button type="button" data-dialog-dismiss className="modal-backdrop" aria-label="关闭" disabled={busy} onClick={onClose} /><div tabIndex={-1} className={`modal-card modal-wide ${styles.modal}`}>
      <div className="panel-title"><h2>{title}</h2><button type="button" data-dialog-dismiss className="icon-only" aria-label="关闭" disabled={busy} onClick={onClose}><X size={18} /></button></div>{children}
    </div>
  </GuardedModalLayer>;
}

/** Retrying an unchanged mutation reuses its identity, including after a lost response. */
function useCrmMutation(onSaved: (detail: Detail) => void, setError: (message: string) => void) {
  const [saving, setSaving] = useState(false), [committed, setCommitted] = useState(false), [uncertain, setUncertain] = useState(false);
  const inFlight = useRef(false), completed = useRef(false), active = useRef(true);
  const request = useRef<{ fingerprint: string; id: string; payload: Record<string, unknown>; uncertain: boolean } | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  async function submit(payload: Record<string, unknown>, form: HTMLFormElement) {
    if (inFlight.current || completed.current) return;
    inFlight.current = true; setSaving(true); setError("");
    try {
      const fingerprint = JSON.stringify(payload);
      if (!request.current?.uncertain && request.current?.fingerprint !== fingerprint) request.current = { fingerprint, id: crypto.randomUUID(), payload, uncertain: false };
      const current = request.current!;
      let result: Detail;
      try {
        result = await requestJson<Detail>("/api/crm", { method: current.payload.action === "create" ? "POST" : "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...current.payload, requestId: current.id }) });
        if (!result?.record?.id || !result.entity) throw new Error("服务器响应不完整");
      } catch (failure) {
        current.uncertain = !(failure instanceof CrmRequestError && failure.status >= 400 && failure.status < 500 && failure.status !== 408);
        if (active.current) {
          setUncertain(current.uncertain);
          setError(current.uncertain ? "暂时无法确认上次是否已保存。输入已保留，请点击“重试确认上次结果”；会使用原请求核对，不会重复创建。" : failure instanceof Error ? failure.message : "保存失败，请重试");
        }
        return;
      }
      if (!active.current) return;
      completed.current = true; setCommitted(true); setUncertain(false); notifyWorkspaceFormSaved(form);
      try { onSaved(result); }
      catch (failure) { setError(`已保存成功，但更新显示失败，请关闭后刷新；无需重复提交。${failure instanceof Error ? failure.message : ""}`); }
    } finally { inFlight.current = false; if (active.current) setSaving(false); }
  }
  return { saving, committed, uncertain, submit };
}
function Field({ label, error, children, wide = false }: { label: string; error?: string; children: ReactNode; wide?: boolean }) {
  return <label className={wide ? "wide" : undefined}><span>{label}</span>{children}{error && <small className="form-error" role="alert">{error}</small>}</label>;
}

function RecordForm({ companyId, currentUserId, canCorrect, state, initialOptions, onClose, onSaved }: {
  companyId: number; currentUserId: number; canCorrect: boolean; state: NonNullable<FormState>; initialOptions: Options; onClose: () => void; onSaved: (detail: Detail) => void;
}) {
  const row = state.record ?? state.seed; const entity = state.entity;
  const custom = useCustomFieldDefinitions(companyId,entity);
  const [draft, setDraft] = useState<Record<string, string>>({ customerId: String(row?.customerId ?? ""), ownerUserId: String(row?.ownerUserId ?? currentUserId), contactId: String(row?.contactId ?? ""),
    opportunityId: String(row?.opportunityId ?? ""), name: row?.name ?? "", jobTitle: row?.jobTitle ?? "", phone: row?.phone ?? "", email: row?.email ?? "", notes: row?.notes ?? "",
    title: row?.title ?? "", prospectName: row?.prospectName ?? "", source: row?.source ?? "", expectedAmount: row?.expectedAmount ?? "0", expectedCloseDate: row?.expectedCloseDate ?? "", nextFollowUpDate: row?.nextFollowUpDate ?? "",
    kind: row?.kind ?? "note", subject: row?.subject ?? "", content: row?.content ?? "", occurredDate: row?.occurredDate ?? businessToday(), dueDate: row?.dueDate ?? businessToday(), reason: "" });
  const [options, setOptions] = useState(initialOptions); const [customerSearch, setCustomerSearch] = useState("");
  const [loadingOptions, setLoadingOptions] = useState(false); const [error, setError] = useState(""); const [errors, setErrors] = useState<Record<string, string>>({});
  const mutation = useCrmMutation(onSaved, setError), { saving, committed, uncertain } = mutation;
  const update = (key: string, value: string) => { setDraft(current => ({ ...current, [key]: value })); setErrors(current => ({ ...current, [key]: "" })); };
  const optionSequence = useRef(0);
  useEffect(() => {
    const requestId = ++optionSequence.current; const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoadingOptions(true);
      try {
        const params = new URLSearchParams({ companyId: String(companyId), entity, optionsOnly: "1", customerQuery: customerSearch });
        if (draft.customerId) params.set("contactCustomerId", draft.customerId);
        const response = await requestJson<{ options: Options }>(`/api/crm?${params}`, { signal: controller.signal });
        if (requestId === optionSequence.current) setOptions(current => ({ ...response.options, customers: [...response.options.customers, ...current.customers.filter(item => String(item.id) === draft.customerId && !response.options.customers.some(candidate => candidate.id === item.id))] }));
      } catch (reason) { if (!controller.signal.aborted && requestId === optionSequence.current) setError(reason instanceof Error ? reason.message : "候选资料加载失败"); }
      finally { if (requestId === optionSequence.current) setLoadingOptions(false); }
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [companyId, entity, customerSearch, draft.customerId]);
  const input = (key: string, type = "text", maxLength = 200) => <input name={key} type={type} value={draft[key]} maxLength={maxLength} onChange={event => update(key, event.target.value)} aria-invalid={Boolean(errors[key])} />;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); const nextErrors: Record<string, string> = {};
    const titleKey = entity === "contact" ? "name" : entity === "opportunity" ? "title" : "subject";
    if (!draft[titleKey].trim()) nextErrors[titleKey] = "请填写此项";
    if (entity === "contact" && !draft.customerId) nextErrors.customerId = "请选择所属客户";
    if (entity === "opportunity" && !draft.customerId && !draft.prospectName.trim()) nextErrors.prospectName = "未选择客户时请填写潜在客户名称";
    if (entity === "activity" && !draft.customerId && !draft.opportunityId) nextErrors.customerId = "请选择所属客户或关联商机";
    if (state.record && !draft.reason.trim()) nextErrors.reason = "请填写更正原因";
    if (entity === "contact" && draft.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.email)) nextErrors.email = "邮箱格式不正确";
    if (entity === "opportunity") { try { crmAmount(draft.expectedAmount); } catch (reason) { nextErrors.expectedAmount = (reason as Error).message; } }
    for (const key of entity === "opportunity" ? ["expectedCloseDate", "nextFollowUpDate"] : entity === "activity" ? ["occurredDate", ...(draft.kind === "task" ? ["dueDate"] : [])] : []) {
      try { crmDate(draft[key], "日期", entity === "activity"); } catch (reason) { nextErrors[key] = (reason as Error).message; }
    }
    setErrors(nextErrors); if (Object.keys(nextErrors).length) return;
    const keys = entity === "contact" ? ["customerId", "ownerUserId", "name", "jobTitle", "phone", "email", "notes"] : entity === "opportunity"
      ? ["customerId", "contactId", "ownerUserId", "title", "prospectName", "source", "expectedAmount", "expectedCloseDate", "nextFollowUpDate", "notes"]
      : ["customerId", "contactId", "opportunityId", "ownerUserId", "kind", "subject", "content", "occurredDate", "dueDate"];
    const body = Object.fromEntries(keys.map(key => [key, draft[key]]));
    if (!uncertain && !custom.ready) { setError("请先完成自定义字段加载。"); return; }
    if (custom.fields.length && !uncertain && !event.currentTarget.reportValidity()) return;
    const customValues = custom.fields.length ? customValuesFromForm(new FormData(event.currentTarget),custom.fields,"crm_") : {};
    await mutation.submit({ ...body, customValues, companyId, entity, action: state.record ? "update" : "create", reason: draft.reason, ...(state.record ? { id: state.record.id, revision: state.record.revision } : {}) }, event.currentTarget);
  }
  return <Modal title={`${state.record ? "更正" : "新增"}${entity === "contact" ? "客户联系人" : entity === "opportunity" ? "线索商机" : KINDS[draft.kind]}`} busy={saving} onClose={onClose}>
    <form onSubmit={save} noValidate><fieldset disabled={saving || committed || uncertain} className="settings-fieldset"><div className="form-grid">
      {entity === "activity" && <Field label="关联商机"><select value={draft.opportunityId} onChange={event => { const opportunity = options.opportunities.find(item => item.id === Number(event.target.value)); setDraft(current => ({ ...current, opportunityId: event.target.value, customerId: String(opportunity?.customerId ?? ""), contactId: String(opportunity?.contactId ?? "") })); }}><option value="">不关联商机</option>{draft.opportunityId && !options.opportunities.some(item => String(item.id) === draft.opportunityId) && <option value={draft.opportunityId}>{row?.opportunityTitle || `商机 #${draft.opportunityId}`}</option>}{options.opportunities.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></Field>}
      <Field label="搜索客户"><input value={customerSearch} onChange={event => setCustomerSearch(event.target.value)} placeholder="按客户名称或编码搜索" maxLength={120} /></Field>
      <Field label={`所属客户${entity === "contact" ? " *" : ""}`} error={errors.customerId}><select disabled={Boolean(entity === "activity" && draft.opportunityId)} value={draft.customerId} onChange={event => { setDraft(current => ({ ...current, customerId: event.target.value, contactId: "" })); setErrors(current => ({ ...current, customerId: "" })); }}><option value="">{entity === "opportunity" ? "暂未建档，填写潜在客户" : "请选择客户"}</option>{draft.customerId && !options.customers.some(item => String(item.id) === draft.customerId) && <option value={draft.customerId}>{row?.customerName || `客户 #${draft.customerId}`}</option>}{options.customers.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}</select></Field>
      <Field label="负责人 *"><select disabled={!canCorrect} value={draft.ownerUserId} onChange={event => update("ownerUserId", event.target.value)}>{!options.owners.some(item => String(item.id) === draft.ownerUserId) && <option value={draft.ownerUserId}>{row?.ownerName || "当前账号"}</option>}{options.owners.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
      {entity !== "contact" && <Field label="联系人"><select disabled={!draft.customerId} value={draft.contactId} onChange={event => update("contactId", event.target.value)}><option value="">未指定</option>{draft.contactId && !options.contacts.some(item => String(item.id) === draft.contactId) && <option value={draft.contactId}>{row?.contactName || `联系人 #${draft.contactId}`}</option>}{options.contacts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>}
      {entity === "contact" && <><Field label="联系人姓名 *" error={errors.name}>{input("name", "text", 100)}</Field><Field label="职位">{input("jobTitle", "text", 100)}</Field><Field label="联系电话">{input("phone", "text", 50)}</Field><Field label="邮箱" error={errors.email}>{input("email", "email", 254)}</Field></>}
      {entity === "opportunity" && <><Field label="商机标题 *" error={errors.title} wide>{input("title")}</Field><Field label="潜在客户名称" error={errors.prospectName}>{input("prospectName")}</Field><Field label="线索来源">{input("source", "text", 100)}</Field><Field label="预计金额（不是收入）" error={errors.expectedAmount}>{input("expectedAmount")}</Field><Field label="预计成交日期" error={errors.expectedCloseDate}>{input("expectedCloseDate", "date")}</Field><Field label="下次跟进日期" error={errors.nextFollowUpDate}>{input("nextFollowUpDate", "date")}</Field></>}
      {entity === "activity" && <><Field label="活动类型"><select disabled={Boolean(state.record)} value={draft.kind} onChange={event => update("kind", event.target.value)}>{CRM_KINDS.map(kind => <option key={kind} value={kind}>{KINDS[kind]}</option>)}</select></Field><Field label="主题 *" error={errors.subject}>{input("subject")}</Field><Field label="业务日期 *" error={errors.occurredDate}>{input("occurredDate", "date")}</Field>{draft.kind === "task" && <Field label="截止日期 *" error={errors.dueDate}>{input("dueDate", "date")}</Field>}<Field label="跟进内容" wide><textarea rows={4} maxLength={5000} value={draft.content} onChange={event => update("content", event.target.value)} /></Field></>}
      {entity !== "activity" && <Field label={entity === "opportunity" ? "需求说明" : "备注"} wide><textarea rows={3} maxLength={entity === "contact" ? 3000 : 5000} value={draft.notes} onChange={event => update("notes", event.target.value)} /></Field>}
      {state.record && <Field label="更正原因 *" error={errors.reason} wide><textarea rows={2} maxLength={500} value={draft.reason} onChange={event => update("reason", event.target.value)} /></Field>}
    </div>
      <CustomFieldValuesEditor {...custom} onRetry={custom.retry} prefix="crm_" values={state.record?.customValues}
        title={entity === "contact" ? "联系人自定义字段" : entity === "opportunity" ? "商机自定义字段" : "跟进和任务自定义字段"}/>
    </fieldset>{loadingOptions && <p className="muted">正在更新候选资料...</p>}{error && <p className="form-error" role="alert">{error}</p>}<div className="review-actions"><button type="button" data-close-dialog data-dialog-dismiss className="secondary-btn" disabled={saving} onClick={onClose}>{committed ? "关闭" : "取消"}</button><button className="primary-btn" disabled={saving || committed || ((!custom.ready || loadingOptions) && !uncertain)}>{saving ? "保存中..." : committed ? "已保存" : uncertain ? "重试确认上次结果" : "保存"}</button></div></form>
  </Modal>;
}

type ActionRecord = Pick<Row, "id" | "revision" | "title" | "name" | "subject" | "stage" | "nextFollowUpDate" | "lossCategory">;
export function OpportunityProgressForm({ record, ...props }: {
  companyId: number; record: ActionRecord; canCorrect: boolean; onClose: () => void; onSaved: (stage: CrmStage) => void;
}) {
  return <ActionForm {...props} detail={{ entity: "opportunity", record }} action="progress" onSaved={result => props.onSaved(result.record.stage!)} />;
}
function ActionForm({ companyId, detail, action, canCorrect, onClose, onSaved }: { companyId: number; detail: { entity: CrmEntity; record: ActionRecord }; action: Action; canCorrect: boolean; onClose: () => void; onSaved: (detail: Detail) => void }) {
  const [stage, setStage] = useState<CrmStage>(detail.record.stage ?? "new"); const [nextDate, setNextDate] = useState(detail.record.nextFollowUpDate ?? "");
  const [lossCategory, setLossCategory] = useState<string>(detail.record.lossCategory ?? "");
  const [error, setError] = useState(""); const [reason, setReason] = useState(""); const [completion, setCompletion] = useState("");
  const mutation = useCrmMutation(onSaved, setError), { saving, committed, uncertain } = mutation;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await mutation.submit({ companyId, entity: detail.entity, id: detail.record.id, revision: detail.record.revision, action, reason,
      ...(action === "progress" ? { stage, nextFollowUpDate: nextDate, ...(stage === "lost" ? { lossCategory } : {}) } : {}), ...(action === "complete" ? { completionNote: completion } : {}) }, event.currentTarget);
  }
  return <Modal title={`${ACTIONS[action]} · ${nameOf(detail.record)}`} busy={saving} onClose={onClose}><form onSubmit={save}><fieldset disabled={saving || committed || uncertain} className="settings-fieldset"><div className="form-grid">
    {action === "progress" && <><Field label="当前阶段"><input value={STAGES[detail.record.stage ?? "new"]} disabled /></Field><Field label="更新到阶段"><select value={stage} onChange={event => setStage(event.target.value as CrmStage)}>{CRM_STAGES.map(item => <option key={item} value={item} disabled={!canCorrect && item !== "lost" && CRM_STAGES.indexOf(item) < CRM_STAGES.indexOf(detail.record.stage ?? "new")}>{STAGES[item]}</option>)}</select></Field>{!["won", "lost"].includes(stage) && <Field label="下次跟进日期"><input type="date" value={nextDate} onChange={event => setNextDate(event.target.value)} /></Field>}<p className="muted wide">赢单只标记商机结果，不生成销售订单、应收或营业收入。</p></>}
    {action === "progress" && stage === "lost" && <Field label="失单分类 *"><select required value={lossCategory} onChange={event => setLossCategory(event.target.value)}>
      <option value="">请选择分类</option>{LOSS_CATEGORIES.map(category => <option key={category}>{category}</option>)}
    </select></Field>}
    {action === "complete" && <Field label="完成记录 *" wide><textarea required rows={3} maxLength={3000} value={completion} onChange={event => setCompletion(event.target.value)} /></Field>}
    <Field label={`${action !== "progress" ? "操作原因" : stage !== "lost" ? "阶段变化 / 跟进说明" : detail.record.stage === "lost" ? "补充说明（保留原失单原因）" : "失单原因"} *`} wide><textarea required rows={3} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} /></Field>
  </div></fieldset>{error && <p className="form-error" role="alert">{error}</p>}<div className="review-actions"><button type="button" data-close-dialog data-dialog-dismiss className="secondary-btn" disabled={saving} onClick={onClose}>{committed ? "关闭" : "取消"}</button><button className="primary-btn" disabled={saving || committed}>{saving ? "保存中..." : committed ? "已保存" : uncertain ? "重试确认上次结果" : "确认并保留记录"}</button></div></form></Modal>;
}

function activitySeed(detail: Detail, kind: string): Partial<Row> {
  const { record: row, entity } = detail;
  return { customerId: row.customerId, customerName: row.customerName,
    contactId: entity === "contact" ? row.id : row.contactId, contactName: entity === "contact" ? row.name : row.contactName,
    opportunityId: entity === "opportunity" ? row.id : null, opportunityTitle: entity === "opportunity" ? row.title : "", kind };
}

export function CrmPage({ onCase, companyId, currentUserId, permissions, onChanged, onOpenQuotation, onOpenOrder, detailTarget }: Props) {
  const [tab, setTab] = useState<Tab>("opportunity"); const [stage, setStage] = useState(""); const [query, setQuery] = useState(""); const [committedQuery, setCommittedQuery] = useState("");
  const [mine, setMine] = useState(false); const [includeArchived, setIncludeArchived] = useState(false); const [taskStatus, setTaskStatus] = useState("");
  const [customerFilter, setCustomerFilter] = useState<number | null>(null);
  const [agenda, setAgenda] = useState<Agenda | null>(null);
  const [bucket, setBucket] = useState<AgendaBucket>("all");
  const myAgenda = agenda?.companyId === companyId && agenda.ownerUserId === currentUserId ? agenda : null;
  const [page, setPage] = useState(1); const [jump, setJump] = useState("1"); const [data, setData] = useState<List | null>(null); const [error, setError] = useState(""); const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<Detail | null>(null); const [form, setForm] = useState<FormState>(null); const [action, setAction] = useState<Action | null>(null); const [notice, setNotice] = useState("");
  const [refreshWarning, setRefreshWarning] = useState(""); const activePage = useRef(true); const refreshSequence = useRef(0);
  const canWrite = permissions.includes("customers.write"); const canCorrect = canWrite && permissions.includes("records.correct"); const sequence = useRef(0); const detailSequence = useRef(0);
  const editing = useRef(false);
  useEffect(() => {
    const listRequests = sequence, detailRequests = detailSequence, refreshes = refreshSequence;
    activePage.current = true;
    return () => { activePage.current = false; listRequests.current++; detailRequests.current++; refreshes.current++; };
  }, []);
  useEffect(() => { editing.current = Boolean(form || action); }, [form, action]);
  const entity: CrmEntity = tab === "task" || tab === "agenda" ? "activity" : tab;
  const load = useCallback(async () => {
    const requestId = ++sequence.current; setLoading(true); setError("");
    try {
      if (tab === "agenda") {
        const params = new URLSearchParams({ companyId: String(companyId), page: String(page), bucket, q: committedQuery });
        const result = await requestJson<Agenda>(`/api/crm/agenda?${params}`);
        if (requestId !== sequence.current) return;
        if (result.ownerUserId !== currentUserId || result.companyId !== companyId) throw new Error("当前账号或公司已切换，请刷新页面");
        const lastPage = Math.max(1, Math.ceil(result.counts[bucket] / result.pageSize));
        if (page > lastPage) { setPage(lastPage); return; }
        setAgenda(result); setJump(String(result.page)); return;
      }
      const params = new URLSearchParams({ companyId: String(companyId), entity, page: String(page), pageSize: "20", q: committedQuery });
      if (stage && entity === "opportunity") params.set("stage", stage); if (mine) params.set("mine", "1"); if (includeArchived) params.set("includeArchived", "1");
      if (customerFilter) params.set("customerId", String(customerFilter));
      if (tab === "task") params.set("tasksOnly", "1"); if (taskStatus && entity === "activity") params.set("taskStatus", taskStatus);
      const result = await requestJson<List>(`/api/crm?${params}`); if (requestId === sequence.current) { setData(result); setJump(String(result.page)); }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "CRM加载失败";
      if (requestId === sequence.current) { setError(message); if (tab === "agenda") setAgenda(null); }
      return message;
    }
    finally { if (requestId === sequence.current) setLoading(false); }
  }, [companyId, currentUserId, bucket, entity, tab, page, committedQuery, stage, mine, includeArchived, taskStatus, customerFilter]);
  useEffect(() => { const requests = sequence; const timer = window.setTimeout(() => void load(), 0); return () => { clearTimeout(timer); requests.current++; }; }, [load]);
  useEffect(() => {
    if (tab !== "agenda") return;
    let lastDay = businessToday();
    const checkDate = () => {
      const day = businessToday();
      if (day !== lastDay) { lastDay = day; void load(); }
    };
    const timer = window.setInterval(checkDate, 60_000);
    window.addEventListener("focus", checkDate);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", checkDate); };
  }, [tab, load]);
  const openDetail = useCallback(async (targetEntity: CrmEntity, id: number, quick?: AgendaAction) => {
    const requestId = ++detailSequence.current; setError("");
    try {
      const result = await requestJson<Detail>(`/api/crm?companyId=${companyId}&entity=${targetEntity}&id=${id}`);
      if (requestId !== detailSequence.current) return;
      if (quick) {
        // Refresh ownership and task state before editing. The server also checks revisions on write.
        const row = result.record;
        if (!canWrite || row.unclaimed || row.status !== "active" || row.ownerUserId !== currentUserId ||
          (quick === "complete" ? row.kind !== "task" || row.taskStatus !== "open" : !row.stage || ["won", "lost"].includes(row.stage))) {
          setError("跟进状态或负责人已变化，请刷新日程后重试"); return;
        }
        if (quick === "note") setForm({ entity: "activity", seed: activitySeed(result, "note") });
        else setAction(quick);
      }
      setDetail(result);
    }
    catch (reason) { if (requestId === detailSequence.current) setError(reason instanceof Error ? reason.message : "详情加载失败"); }
  }, [companyId, currentUserId, canWrite]);
  const targetId = detailTarget?.id, targetEntity = detailTarget?.entity, targetCustomer = detailTarget?.customerId, targetRequestKey = detailTarget?.requestKey;
  useEffect(() => {
    if (!targetId && !targetCustomer) return;
    const timer = window.setTimeout(() => {
      if (document.querySelector('[data-crm-dialog][data-busy="true"]')) return;
      if (editing.current && !window.confirm("当前 CRM 编辑尚未提交。确定放弃输入并打开另一条记录吗？")) return;
      detailSequence.current++;
      setCustomerFilter(targetCustomer ?? null); setPage(1); setTab(targetEntity ?? "opportunity"); setStage(""); setQuery(""); setCommittedQuery(""); setMine(false); setTaskStatus(""); setIncludeArchived(true); setForm(null); setAction(null); setDetail(null);
      if (targetId) void openDetail(targetEntity ?? "opportunity", targetId);
    }, 0);
    return () => clearTimeout(timer);
  }, [targetId, targetEntity, targetCustomer, targetRequestKey, openDetail]);
  function saved(result: Detail) {
    if (!activePage.current) return;
    const current = ++refreshSequence.current;
    setForm(null); setAction(null); setDetail(result); setNotice("已保存，变更历史已保留"); setRefreshWarning("");
    void Promise.allSettled([load(), Promise.resolve().then(() => onChanged?.())]).then(results => {
      if (!activePage.current || current !== refreshSequence.current) return;
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason instanceof Error ? result.reason.message : "刷新请求失败"] : typeof result.value === "string" ? [result.value] : []);
      if (failures.length) setRefreshWarning(`记录已保存成功，但部分列表或首页未刷新：${failures.join("；")}。请刷新页面，无需重复提交。`);
    });
  }
  function addActivity(kind: string) { if (detail) setForm({ entity: "activity", seed: activitySeed(detail, kind) }); }
  function changeTab(next: Tab) {
    if (tab === next) return;
    detailSequence.current++;
    if (next === "agenda" || tab === "agenda") {
      setQuery(""); setCommittedQuery(""); setBucket("all"); setAgenda(null); setCustomerFilter(null);
    }
    setTab(next); setPage(1); setStage(""); setTaskStatus(""); setDetail(null); setError("");
  }
  const total = tab === "agenda" ? myAgenda?.counts[bucket] ?? 0 : data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / (tab === "agenda" ? myAgenda?.pageSize ?? 20 : 20)));
  const owns = detail && (detail.record.ownerUserId === currentUserId || canCorrect); const active = detail?.record.status === "active";
  const columns: TableColumn<Row>[] = [
    { key: "identity", label: entity === "contact" ? "姓名 / 职位" : entity === "opportunity" ? "线索商机" : "主题 / 类型", defaultWidth: 240, minWidth: 120, requiredVisible: true,
      render: row => <><button type="button" className="button-link" onClick={() => void openDetail(entity, row.id)}>{nameOf(row)}</button><small className="block-small">{entity === "contact" ? row.jobTitle : entity === "activity" ? KINDS[row.kind ?? "note"] : row.source}{row.status === "archived" ? " · 已归档" : ""}</small></> },
    ...crmColumns(entity),
  ];
  return <div className={`page-stack ${styles.workspace}`}>
    <div className="section-heading"><div><span className="eyebrow">客户关系管理</span><h1>客户跟进与商机</h1></div><div className="button-row">
      {permissions.includes("email.read") && <CustomerInbox key={companyId} onCase={onCase} companyId={companyId} permissions={permissions} onReply={async ({id})=>{
        try {
          const response=await fetch("/api/customer-inbox",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({companyId,id,action:"reply"})});
          const data=await response.json();
          if(!response.ok || !data.conversationId)throw new Error(data.error || "无法创建回复草稿");
          if(activePage.current)window.dispatchEvent(new CustomEvent("zhixu-inbox-reply",{detail:{companyId,conversationId:data.conversationId}}));
        } catch(reason){if(activePage.current)setError(reason instanceof Error?reason.message:"创建回复草稿失败");}
      }} />}
      <button type="button" className="secondary-btn" onClick={() => void load()} disabled={loading}><RefreshCw size={16} />刷新</button>{canWrite && <button className="primary-btn" onClick={() => { detailSequence.current++; setDetail(null); setForm({ entity, seed: tab === "task" || tab === "agenda" ? { kind: "task" } : undefined }); }}><Plus size={16} />{tab === "contact" ? "新增联系人" : tab === "opportunity" ? "新增线索商机" : tab === "task" || tab === "agenda" ? "新增待办" : "新增跟进"}</button>}</div></div>
    <nav className="customer-workspace-tabs" aria-label="CRM模块">
      {([ ["opportunity", "线索商机"], ["agenda", "我的跟进"], ["contact", "客户联系人"], ["activity", "跟进记录"], ["task", "待办任务"] ] as const)
        .map(([key, label]) => <button type="button" key={key} className={tab === key ? "active" : ""} aria-pressed={tab === key} onClick={() => changeTab(key)}>{label}</button>)}
    </nav>
    {tab === "opportunity" && <><div className={styles.pipeline}>{CRM_STAGES.map(item => { const summary = data?.summary.pipeline.find(value => value.stage === item); return <button type="button" key={item} className={stage === item ? styles.selectedStage : ""} onClick={() => { setStage(stage === item ? "" : item); setPage(1); }}><span>{STAGES[item]}</span><strong>{summary?.count ?? 0}</strong><small>预计 {money(summary?.expectedAmount)}</small></button>; })}</div><p className="muted">阶段卡片为全公司有效商机统计；预计金额及赢单金额不计入经营收入，收入以真实业务单据为准。</p></>}
    {tab === "task" && <div className="validation-box"><ClipboardList size={18} /><div><strong>全公司未完成 {data?.summary.openTaskCount ?? 0} 项 · 逾期 {data?.summary.overdueTaskCount ?? 0} 项</strong><span>可勾选“我负责的”查看个人待办。</span></div></div>}
    {customerFilter && <div className="validation-box"><Users size={18} /><span>正在查看指定客户的关联记录</span><button type="button" className="button-link" onClick={() => { setCustomerFilter(null); setPage(1); }}>查看全部客户</button></div>}
    {notice && <div className="success-banner"><CheckCircle2 size={18} />{notice}</div>}{refreshWarning && <p className="form-error" role="alert">{refreshWarning}</p>}{error && <p className="form-error" role="alert">{error}</p>}
    <article className="panel">
      <div className={`table-toolbar ${styles.toolbar}`}>
        <form data-workspace-filter className="search-box" onSubmit={event => { event.preventDefault(); setCommittedQuery(query.trim()); setPage(1); }}>
          <Search size={16} /><input value={query} onChange={event => setQuery(event.target.value)} aria-label="搜索名称、主题或客户" placeholder="搜索名称、主题或客户" maxLength={120} />
          {committedQuery && <button type="button" aria-label="清除搜索" className="button-link" onClick={() => { setCommittedQuery(""); setQuery(""); setPage(1); }}><X size={14} /></button>}
          <button type="submit" className="button-link">搜索</button>
        </form>
        {tab !== "agenda" && <div className="button-row"><label><input type="checkbox" checked={mine} onChange={event => { setMine(event.target.checked); setPage(1); }} />我负责的</label><label><input type="checkbox" checked={includeArchived} onChange={event => { setIncludeArchived(event.target.checked); setPage(1); }} />含已归档</label>{entity === "activity" && <select aria-label="任务状态筛选" value={taskStatus} onChange={event => { setTaskStatus(event.target.value); setPage(1); }}><option value="">全部状态</option><option value="open">待完成</option><option value="done">已完成</option><option value="cancelled">已取消</option></select>}</div>}
      </div>
      {tab === "agenda"
        ? <CrmAgenda agenda={myAgenda} bucket={bucket} loading={loading} canWrite={canWrite} hasSearch={Boolean(committedQuery)}
            onBucket={period => { setBucket(period); setPage(1); }} onOpen={openDetail} />
        : <ConfigurableDataTable tableId={crmTableId(tab)} customEntityType={entity} tableLabel={tab === "contact" ? "客户联系人" : tab === "opportunity" ? "线索商机" : tab === "task" ? "待办任务" : "跟进记录"} columns={columns} rows={loading ? [] : data?.rows ?? []} rowKey="id" loading={loading} empty={<div className="empty-queue"><Users size={24} /><strong>暂无匹配记录</strong></div>} />}
      <div className={`table-toolbar ${styles.toolbar}`}><span>共 {total} 条 · 第 {page} / {totalPages} 页</span><div className="button-row"><button className="secondary-btn" aria-label="上一页" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}><ChevronLeft size={16} /></button><button className="secondary-btn" aria-label="下一页" disabled={page >= totalPages || loading} onClick={() => setPage(page + 1)}><ChevronRight size={16} /></button><form data-workspace-filter className={styles.jump} onSubmit={event => { event.preventDefault(); setPage(Math.max(1, Math.min(totalPages, Math.trunc(Number(jump) || 1)))); }}><input aria-label="跳转页码" type="number" min="1" max={totalPages} value={jump} onChange={event => setJump(event.target.value)} /><button className="button-link" type="submit">跳转</button></form></div></div>
    </article>
    {detail && !form && !action && <Modal title={nameOf(detail.record)} onClose={() => setDetail(null)}><div className={styles.detail}>
      <div className="detail-summary four"><span><small>所属客户</small><strong>{detail.record.customerName || detail.record.prospectName || "潜在线索"}</strong></span><span><small>负责人</small><strong>{detail.record.ownerName}</strong></span><span><small>状态</small><strong>{!active ? "已归档" : detail.entity === "opportunity" ? STAGES[detail.record.stage ?? "new"] : detail.entity === "activity" ? taskState(detail.record) : "启用"}</strong></span><span><small>资料版本</small><strong>v{detail.record.revision}</strong></span></div>
      <CrmValues data={detail.record}/>
      {detail.record.stage === "lost" && <p>失单分类 · {detail.record.lossCategory || "未分类"}</p>}
      {detail.entity === "contact" && <p>职位：{detail.record.jobTitle || "—"}　电话：{detail.record.phone || "—"}　邮箱：{detail.record.email || "—"}</p>}
      {detail.entity === "opportunity" && <><p>预计金额：{money(detail.record.expectedAmount)}　预计成交：{detail.record.expectedCloseDate || "未定"}　下次跟进：{detail.record.nextFollowUpDate || "未定"}</p><p className="muted">主联系人：{detail.record.contactName || "未指定"}　最近阶段说明：{detail.record.stageReason || "新建线索"}</p></>}
      {detail.entity === "activity" && <p>{KINDS[detail.record.kind ?? "note"]} · {detail.record.occurredDate} {detail.record.kind === "task" ? `· 截止 ${detail.record.dueDate}` : ""} {detail.record.opportunityTitle ? `· 商机：${detail.record.opportunityTitle}` : ""}</p>}
      <p className={styles.content}>{detail.record.content || detail.record.notes || "未填写说明"}</p>{detail.record.completionNote && <div className="validation-box"><CheckCircle2 size={18} /><div><strong>完成 / 取消记录</strong><span>{detail.record.completionNote}</span></div></div>}
      {active && detail.record.unclaimed && <p className="muted">请先在线索公海领取或指派这条商机，再安排跟进。</p>}
      <div className="button-row">{canWrite && active && !detail.record.unclaimed && detail.entity !== "activity" && <><button className="secondary-btn" onClick={() => addActivity("note")}><Plus size={15} />新增跟进</button><button className="secondary-btn" onClick={() => addActivity("task")}><ClipboardList size={15} />新增待办</button></>}
        {canWrite && active && !detail.record.unclaimed && owns && detail.entity === "opportunity" && (canCorrect || !["won", "lost"].includes(detail.record.stage ?? "new")) && <button className="primary-btn" onClick={() => setAction("progress")}>推进阶段 / 安排跟进</button>}
        {canWrite && active && owns && detail.entity === "activity" && detail.record.kind === "task" && detail.record.taskStatus === "open" && <button className="primary-btn" onClick={() => setAction("complete")}>完成任务</button>}
        {canCorrect && active && <button className="secondary-btn" onClick={() => setForm({ entity: detail.entity, record: detail.record })}>更正资料</button>}{canCorrect && active && detail.entity === "activity" && detail.record.kind === "task" && detail.record.taskStatus === "open" && <button className="secondary-btn" onClick={() => setAction("cancel")}>取消任务</button>}
        {canCorrect && <button className={active ? "danger-btn" : "secondary-btn"} onClick={() => setAction(active ? "archive" : "restore")}>{active ? "归档" : "恢复"}</button>}</div>
      {detail.entity !== "activity" && <section><h3>关联跟进与任务（最近 100 条）</h3>{detail.activities.length ? detail.activities.map(item => <button type="button" className={styles.activity} key={item.id} onClick={() => void openDetail("activity", item.id)}><span><strong>{item.subject}</strong><small>{KINDS[item.kind ?? "note"]} · {item.occurredDate} · {item.ownerName}</small></span><span>{taskState(item)}</span></button>) : <p className="muted">暂无关联记录</p>}</section>}
      {detail.relatedQuotations && <section><h3>关联报价与销售订单（最近 20 条）</h3>{detail.relatedQuotations.length ? detail.relatedQuotations.map(quote => <div key={quote.id} className={styles.activity}><span>{onOpenQuotation ? <button type="button" className="button-link" onClick={() => { setDetail(null); onOpenQuotation(quote.id); }}>{quote.quoteNumber}</button> : <strong>{quote.quoteNumber}</strong>}<small>{({ draft: "草稿", submitted: "待审核", approved: "已批准", converted: "已转订单", cancelled: "已作废" } as Record<string, string>)[quote.status]} · {money(quote.amountIncludingTax)}</small>{quote.convertedOrderId && <small>{onOpenOrder ? <button type="button" className="button-link" onClick={() => { setDetail(null); onOpenOrder(quote.convertedOrderId!); }}>{quote.convertedOrderNumber}</button> : `销售订单：${quote.convertedOrderNumber}`}</small>}</span></div>) : <p className="muted">暂无关联报价</p>}<p className="muted">报价作废和转单会保留在此；商机阶段不会被自动改成赢单。{detail.relatedQuotationsHasMore ? "更多记录请进入销售报价模块查看。" : ""}</p></section>}
      <section><h3><History size={16} /> 变更历史（最近 100 个版本）</h3>{detail.versions.map(version => <details className={styles.version} key={version.revision}><summary>v{version.revision} · {ACTIONS[version.action] || version.action} · {version.actor} · {new Date(version.createdAt).toLocaleString("zh-CN")}<small>{version.reason}</small></summary><div className={styles.snapshot}>{Object.entries(version.snapshot).filter(([key]) => SNAPSHOT_LABELS[key]).map(([key, value]) => <div key={key}><span>{SNAPSHOT_LABELS[key]}</span><strong>{value == null || value === "" ? "—" : String(value)}</strong></div>)}</div><CrmValues data={version.snapshot}/></details>)}</section>
    </div></Modal>}
    {form && <RecordForm key={`${form.entity}:${form.record?.id ?? "new"}`} companyId={companyId} currentUserId={currentUserId} canCorrect={canCorrect} state={form} initialOptions={detail?.options ?? data?.options ?? EMPTY_OPTIONS} onClose={() => setForm(null)} onSaved={saved} />}
    {detail && action && <ActionForm companyId={companyId} detail={detail} action={action} canCorrect={canCorrect} onClose={() => setAction(null)} onSaved={saved} />}
  </div>;
}
function CrmValues({ data }: {data:CustomData}) {
  const values = Object.entries(data.customValues ?? {}).filter(([,v]) => v != null && v !== "" && !(Array.isArray(v) && v.length===0));
  if (!values.length) return null;
  return <div className={styles.snapshot}>
    {values.map(([key,value]) => <div key={key}>
      <span>{data.customLabels?.[key] ?? key}</span>
      <strong>{typeof value === "boolean" ? (value ? "是" : "否") : Array.isArray(value) ? value.join("、") : String(value)}</strong>
    </div>)}
  </div>;
}

const SNAPSHOT_LABELS: Record<string, string> = { name: "姓名", title: "商机标题", prospect_name: "潜在客户", job_title: "职位", phone: "电话", email: "邮箱", notes: "说明", source: "来源", expected_amount: "预计金额", expected_close_date: "预计成交日期", next_follow_up_date: "下次跟进", stage: "阶段", stage_reason: "阶段说明", loss_category: "失单分类", subject: "活动主题", content: "活动内容", kind: "类型", occurred_date: "业务日期", due_date: "截止日期", task_status: "任务状态", completion_note: "完成记录", status: "归档状态", owner_user_id: "负责人编号", customer_id: "客户编号", contact_id: "联系人编号", opportunity_id: "商机编号" };
