"use client";

import { useEffect, useRef, useState } from "react";
import type { AiBusinessDraft, AiDraftFields } from "../../lib/ai-assistant-types";
import type { WarehouseTask, WarehouseOption } from "../../lib/warehouse-workbench-model";
import { businessToday, isStrictCalendarDate } from "../../lib/business-date";
import { matchWarehouseLines, mergeQuoteCandidates, quotePreview } from "../../lib/ai-quote-match";
import styles from "./AiBusinessDraft.module.css";

type Option = { id: number; code: string; name: string; unit?: string; specification?: string };
type Options = { customers?: Option[]; products?: Option[]; productPage?: { page: number; query: string; count: number; hasMore: boolean };
  tasks?: WarehouseTask[]; task?: WarehouseTask; warehouses?: WarehouseOption[]; total?: number };
type Line = NonNullable<AiBusinessDraft["lines"]>[number];
type Reply = { draft: AiBusinessDraft; options?: Options; warnings?: string[] };
type Props = { companyId: number; taskId: string; initial: AiBusinessDraft; onChanged?: (draft: AiBusinessDraft) => void };

const labels = { "customers.create": "新增客户", "warehouse.receive": "采购收货入库", "warehouse.ship": "销售发货出库", "crm.followup": "客户跟进", "quotations.create": "销售报价" };
class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
async function read(response: Response): Promise<Reply> {
  const value = await response.json();
  if (!response.ok) throw new RequestError(value.error || "读取办理资料失败", response.status);
  if (!value.draft) throw new Error("未收到草稿结果");
  return value;
}
function sourceLines(value: AiBusinessDraft): Line[] {
  return value.lines ?? (value.kind === "quotations.create" ? (value.fields.lines ?? []).map(line => ({
    id: 0, quantity: line.quantity, batchNumber: "", unitPrice: line.unitPrice ?? "",
  })) : []);
}
function hasNext(fields: AiDraftFields) {
  return !!(fields.nextDueDate || fields.nextContent || fields.nextSubject);
}
function listLabel(item: Option) {
  return [item.code, item.name, item.specification, item.unit].filter(Boolean).join(" · ");
}

export default function AiBusinessDraftEditor({ companyId, taskId, initial, onChanged }: Props) {
  const [draft, setDraft] = useState(initial), [fields, setFields] = useState(initial.fields);
  const [query, setQuery] = useState(initial.query), [customerId, setCustomerId] = useState(initial.customerId ?? 0);
  const [options, setOptions] = useState<Options>({}), [task, setTask] = useState<WarehouseTask | null>(null);
  const [warehouseId, setWarehouseId] = useState(initial.warehouseId ?? 0), [lines, setLines] = useState<Line[]>(() => sourceLines(initial));
  const [dirty, setDirty] = useState(false), [busy, setBusy] = useState(initial.status !== "posted");
  const [error, setError] = useState(""), [notice, setNotice] = useState(""), [warnings, setWarnings] = useState<string[]>([]);
  const [blocked, setBlocked] = useState(false), [attach, setAttach] = useState(hasNext(initial.fields));
  const [productQuery, setProductQuery] = useState(""), [reload, setReload] = useState(0);
  const [productLoading, setProductLoading] = useState(false), [productError, setProductError] = useState("");
  const productRequest = useRef<AbortController | null>(null);
  const flight = useRef(false), life = useRef<AbortController | null>(null);
  const warehouse = draft.kind.startsWith("warehouse."), ship = draft.kind === "warehouse.ship";
  const quote = draft.kind === "quotations.create", followup = draft.kind === "crm.followup";
  const posted = draft.status === "posted" || initial.status === "posted";
  const url = "/api/assistant/business?companyId=" + companyId + "&taskId=" + taskId;
  const today = businessToday();
  const page = options.productPage;
  const pageMatches = page?.query === productQuery.trim();
  const pageItems = (options.products ?? []).slice(0, page?.count);
  const pageIds = new Set(pageItems.map(item => item.id));

  function adopt(value: AiBusinessDraft) {
    setDraft(value); setFields(value.fields); setQuery(value.query); setCustomerId(value.customerId ?? 0);
    setWarehouseId(value.warehouseId ?? 0); setLines(sourceLines(value)); setAttach(hasNext(value.fields)); setDirty(false);
  }

  useEffect(() => {
    if (posted) return;
    const controller = new AbortController(); life.current = controller;
    async function load() {
      try {
        const data = await fetch(url, { cache: "no-store", signal: controller.signal }).then(read);
        if (controller.signal.aborted) return;
        adopt(data.draft); setOptions(data.options ?? {}); setWarnings(data.warnings ?? []); setTask(null); setProductQuery("");
        setProductError(""); setProductLoading(false);
        if (data.draft.orderId && data.draft.status === "draft") {
          const detail = await fetch(url + "&orderId=" + data.draft.orderId, { cache: "no-store", signal: controller.signal }).then(read);
          if (controller.signal.aborted) return;
          const source = detail.options?.task;
          if (!source || source.id !== data.draft.orderId || detail.draft.revision !== data.draft.revision) throw new Error("来源订单或草稿已更新");
          if (source.revision !== data.draft.orderRevision) {
            setLines([]); setWarehouseId(0); setDirty(true);
            setError("来源订单已更新，请重新选择并核对商品和数量。");
          } else {
            setTask(source);
            setLines((source.lines ?? []).map(line => data.draft.lines?.find(saved => saved.id === line.id)
              ?? { id: line.id, quantity: "", batchNumber: "" }));
          }
        }
        setBlocked(false);
      } catch (reason) {
        if (!controller.signal.aborted) { setBlocked(true); setError(reason instanceof Error ? reason.message : "读取失败"); }
      } finally { if (!controller.signal.aborted) setBusy(false); }
    }
    void load();
    return () => { productRequest.current?.abort(); controller.abort(); life.current = null; };
  }, [url, reload, posted]);

  function changed() {
    setDirty(true); setWarnings([]); setNotice(""); setError("");
  }
  function patchFields(patch: Partial<AiDraftFields>) {
    setFields(current => ({ ...current, ...patch })); changed();
  }
  function field(key: keyof AiDraftFields, value: string) { patchFields({ [key]: value }); }
  function setNext(enabled: boolean) {
    setAttach(enabled);
    if (!enabled) patchFields({ nextSubject: "", nextContent: "", nextDueDate: "" });
    else changed();
  }
  function changeQuery(value: string) {
    setQuery(value); changed();
    if (warehouse) { setTask(null); setWarehouseId(0); setLines([]); }
    else setCustomerId(0);
  }

  function cancelProductSearch() {
    productRequest.current?.abort(); productRequest.current = null;
    setProductLoading(false);
  }

  function fetchProducts(value: string, number = 1, debounce = false) {
    if (flight.current || !life.current || blocked) return;
    productRequest.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    productRequest.current = controller;
    setProductQuery(value); setProductError(""); setProductLoading(true); setNotice("");
    async function run() {
      try {
        const params = new URLSearchParams({ productQuery: value.trim(), productPage: String(number) });
        const data = await fetch(url + "&" + params, { cache: "no-store", signal }).then(read);
        if (signal.aborted || productRequest.current !== controller) return;
        if (data.draft.revision !== draft.revision || data.draft.status === "posted") {
          setBlocked(true); throw new Error("草稿已在其他窗口更新，请刷新。");
        }
        const next = data.options;
        if (!next?.productPage || next.productPage.page !== number || next.productPage.query !== value.trim()) {
          throw new Error("未收到对应页的商品，请重新搜索。");
        }
        // A candidate page is independent of the customer's search, quantities and prices.
        setOptions(current => ({
          ...current, productPage: next.productPage,
          products: mergeQuoteCandidates(next.products ?? [], current.products ?? [], lines, data.draft.lines),
        }));
      } catch (reason) {
        if (signal.aborted || productRequest.current !== controller) return;
        if (reason instanceof RequestError && [401, 403, 404, 409].includes(reason.status)) setBlocked(true);
        setProductError(reason instanceof Error ? reason.message : "搜索商品失败，请重试。");
      } finally {
        if (productRequest.current === controller && !signal.aborted) { productRequest.current = null; setProductLoading(false); }
      }
    }
    if (!debounce) { void run(); return; }
    const timer = window.setTimeout(run, 250);
    signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
  }

  async function search(orderId?: number) {
    if (flight.current || !life.current || blocked) return;
    cancelProductSearch();
    const signal = life.current.signal;
    flight.current = true; setBusy(true); setError("");
    try {
      const params = new URLSearchParams({ q: query, productQuery });
      if (quote && page && pageMatches) params.set("productPage", String(page.page));
      if (orderId) params.set("orderId", String(orderId));
      const data = await fetch(url + "&" + params, { cache: "no-store", signal }).then(read);
      if (signal.aborted) return;
      if (draft.revision !== data.draft.revision || data.draft.status === "posted") {
        setBlocked(true); throw new Error("草稿已在其他窗口更新");
      }
      const next = data.options ?? {};
      if (orderId) {
        const source = next.task;
        if (!source || source.id !== orderId) throw new Error("请重新选择有效的来源订单");
        setTask(source); setWarehouseId(source.warehouseId ?? 0);
        setLines(matchWarehouseLines(source.lines ?? [], fields.lines));
        setOptions(current => ({ ...current, warehouses: next.warehouses }));
      } else {
        // Search never changes a selection. Keep unsaved picks across pages of results.
        const selected = options.customers?.find(customer => customer.id === customerId);
        const retain = selected && !next.customers?.some(item => item.id === selected.id);
        setOptions({
          ...next,
          customers: retain ? [...(next.customers ?? []), selected] : next.customers,
          products: mergeQuoteCandidates(next.products ?? [], options.products ?? [], lines, data.draft.lines),
        });
        setProductError("");
        setNotice(warehouse ? "" : "搜索完成，请从列表核对对应记录。");
      }
    } catch (reason) {
      if (reason instanceof RequestError && [401, 403, 404, 409].includes(reason.status)) setBlocked(true);
      setError(reason instanceof Error ? reason.message : "搜索失败");
    } finally { flight.current = false; if (!signal.aborted) setBusy(false); }
  }
  function chooseOrder(id: number) {
    setTask(null); setLines([]); setWarehouseId(0); changed();
    if (id) void search(id);
  }
  function changeLine(index: number, patch: Partial<Line>) {
    setLines(current => current.map((line, i) => i === index ? { ...line, ...patch } : line)); changed();
  }
  function pickProduct(index: number, id: number) {
    // Keep the employee's original quantities for an unresolved line only. A replacement
    // of an already selected SKU must never inherit that SKU's negotiated price.
    if (lines[index].id && lines[index].id !== id) {
      changeLine(index, { id, quantity: "", unitPrice: "" });
      if (fields.lines?.[index]) patchFields({ lines: fields.lines.map((item, i) => i === index
        ? { product: "", quantity: "", batchNumber: "", unitPrice: "" } : item) });
      setNotice("已更换商品，请重新填写该行数量和单价。");
    } else changeLine(index, { id });
  }
  function removeLine(index: number) {
    setLines(current => current.filter((_, i) => i !== index));
    if (fields.lines) patchFields({ lines: fields.lines.filter((_, i) => i !== index) });
    changed();
  }

  const disabled = busy || blocked || posted;
  const customer = options.customers?.find(item => item.id === customerId);
  const selectedWarehouse = options.warehouses?.find(item => item.id === (ship ? warehouseId : task?.warehouseId));
  const isTask = fields.activityKind === "task";
  const isPair = followup && attach;
  const quoteCheck = quote ? quotePreview(lines, fields.taxRate) : undefined;
  const unresolved = quote ? lines.filter(line => !options.products?.some(item => item.id === line.id)).length : 0;
  const moving = warehouse ? lines.filter(line => line.quantity.trim()) : [];
  const missing: string[] = [];
  if (draft.kind === "customers.create") {
    if (!fields.name?.trim()) missing.push("客户名称");
    if (fields.email && !fields.contactName?.trim()) missing.push("联系人姓名");
  } else {
    if (!isStrictCalendarDate(fields.businessDate)) missing.push("业务日期");
    else if ((quote || (followup && !isTask)) && fields.businessDate > today) missing.push("业务日期不能晚于今天");
    if (warehouse) {
      if (!task) missing.push("来源订单");
      if (ship && !selectedWarehouse) missing.push("发货仓库");
      if (!moving.length || moving.some(line => !(Number(line.quantity) > 0))) missing.push("本次数量须大于零");
      if (selectedWarehouse?.batchManaged && moving.some(line => !line.batchNumber.trim())) missing.push("商品批次");
    } else {
      if (!customer) missing.push(customerId ? "原客户已不可选，请重新选择" : "客户");
      if (quote) {
        if (!isStrictCalendarDate(fields.validUntil)) missing.push("报价有效期");
        else if (isStrictCalendarDate(fields.businessDate) && fields.validUntil < fields.businessDate) missing.push("有效期早于报价日期");
        if (unresolved) missing.push(unresolved + " 行商品待核对");
        if (quoteCheck?.error) missing.push(quoteCheck.error);
      } else {
        if (!fields.subject?.trim()) missing.push(isTask ? "待办主题" : "跟进主题");
        if (isTask && (!isStrictCalendarDate(fields.dueDate) || fields.dueDate < today || (isStrictCalendarDate(fields.businessDate) && fields.dueDate < fields.businessDate))) missing.push("待办截止日期不能早于今天或业务日期");
        if (isPair) {
          if (isTask) missing.push("请选择已完成的跟进类型或取消附带待办");
          if (!fields.content?.trim()) missing.push("跟进内容");
          if (!fields.nextSubject?.trim()) missing.push("回访主题");
          if (!isStrictCalendarDate(fields.nextDueDate) || fields.nextDueDate < today) missing.push("回访截止日期须为今天或以后");
        }
      }
    }
  }
  const actionLabel = followup ? (isPair ? "1 条跟进 + 1 条回访待办" : isTask ? "1 条待办" : "1 条跟进")
    : quote ? "1 份报价草稿" : warehouse ? (ship ? "发货 " : "收货 ") + moving.length + " 行"
    : fields.contactName?.trim() ? "1 位客户 + 1 位联系人" : "1 位客户";

  async function mutate(action: "save" | "post") {
    if (flight.current || !life.current || disabled || unresolved || (action === "post" && (missing.length || warnings.length))) return;
    cancelProductSearch();
    const signal = life.current.signal;
    flight.current = true; setBusy(true); setError(""); setNotice("");
    async function write(operation: "save" | "post", revision: number) {
      const payload = { companyId, taskId, action: operation, revision,
        ...(operation === "save" ? { draft: { fields, query, ...(customerId ? { customerId } : {}), ...(warehouseId ? { warehouseId } : {}),
          ...(task ? { orderId: task.id, orderRevision: task.revision } : {}), lines } } : {}) };
      const value = await fetch("/api/assistant/business", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal, body: JSON.stringify(payload),
      }).then(read);
      if (signal.aborted) throw new Error("已离开草稿");
      const next = value.draft;
      if (next.kind !== draft.kind || (next.status !== "posted" && (operation === "post" || next.revision !== revision + 1))) {
        throw new Error("草稿版本不一致");
      }
      adopt(next); setWarnings(value.warnings ?? []); onChanged?.(next);
      return value;
    }
    let saved = false;
    try {
      let revision = draft.revision;
      if (action === "save" || dirty) {
        const value = await write("save", revision);
        if (value.draft.status === "posted") return;
        saved = true; revision = value.draft.revision;
        if (action === "save" || value.warnings?.length) {
          setNotice("草稿已保存，尚未写入业务记录。"); return;
        }
      }
      // Always confirm the exact revision the server just accepted, never an earlier React state.
      await write("post", revision);
    } catch (reason) {
      if (signal.aborted) return;
      const uncertain = !(reason instanceof RequestError) || ![400, 422].includes(reason.status);
      if (uncertain) setBlocked(true);
      setError((saved ? "已保存草稿。" : "") + (reason instanceof Error ? reason.message : "操作未完成"));
    } finally { flight.current = false; if (!signal.aborted) setBusy(false); }
  }

  if (posted) return <section className={styles.card} data-draft-dirty="false" data-draft-id={taskId} aria-label={labels[draft.kind] + "回执"}>
    <strong>{labels[draft.kind]} · 已办理</strong><p role="status">{draft.receipt || initial.receipt}</p>
  </section>;

  return <section className={styles.card} data-draft-dirty={dirty ? "true" : "false"} data-draft-id={taskId} aria-label={labels[draft.kind] + "草稿"}>
    <div className={styles.heading}><strong>{labels[draft.kind]} · 待核对</strong>
      <button type="button" disabled={busy} onClick={() => {
        setBusy(true); setError(""); setNotice(""); setReload(v => v + 1);
      }}>{dirty ? "刷新并放弃未保存内容" : "刷新草稿"}</button>
    </div>
    {warehouse && <p className={styles.hint}>请选择已有订单。确认后将实际变更库存。</p>}
    {quote && <p className={styles.hint}>请核对商品、数量及含税单价，生成报价草稿后仍需提交审核。</p>}
    <fieldset disabled={disabled}>
      {draft.kind === "customers.create" ? <div className={styles.grid}>
        {([["name", "客户名称 *"], ["contactName", "联系人"], ["contactPhone", "联系电话"], ["email", "联系人邮箱"], ["taxNumber", "统一社会信用代码（可后补）"]] as const)
          .map(([key, label]) => <label key={key}>{label}<input maxLength={200} value={fields[key] ?? ""} onChange={event => field(key, event.target.value)} /></label>)}
      </div> : <>
        <div className={styles.search}>
          <label>{warehouse ? "单号或客户 / 供应商" : "客户名称或编码"}
            <input value={query} maxLength={120} onChange={event => changeQuery(event.target.value)}
              onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void search(); } }} />
          </label>
          <button type="button" onClick={() => void search()}>{warehouse ? "搜索订单" : "搜索客户"}</button>
        </div>
        {warehouse ? <label>来源订单 *
          <select value={task?.id ?? ""} onChange={event => chooseOrder(Number(event.target.value))}>
            <option value="">请选择并核对来源订单</option>
            {options.tasks?.map(item => <option key={item.id} value={item.id}>{item.orderNumber} · {item.partnerName} · 剩余 {item.remainingQuantity}</option>)}
            {task && !options.tasks?.some(item => item.id === task.id) && <option value={task.id}>{task.orderNumber} · {task.partnerName}</option>}
          </select>
        </label> : <label>客户 *
          <select value={customer?.id ?? ""} onChange={event => {
            const item = options.customers?.find(entry => entry.id === Number(event.target.value));
            setCustomerId(item?.id ?? 0); setQuery(item?.code ?? ""); changed();
          }}>
            <option value="">请选择客户，重名时请核对编码</option>
            {options.customers?.map(item => <option key={item.id} value={item.id}>{listLabel(item)}</option>)}
          </select>
        </label>}
        {warehouse && <small>最多展示 100 条订单，请用单号缩小范围。{options.total === 0 && "没有匹配订单，可清空搜索词后重新搜索。"}</small>}
        <div className={styles.grid}>
          <label>{quote ? "报价日期" : "业务日期"} *<input type="date" value={fields.businessDate ?? ""} onChange={event => field("businessDate", event.target.value)} /></label>
          <button type="button" onClick={() => field("businessDate", today)}>使用今天</button>
          {warehouse && (ship ? <label>发货仓库 *
            <select value={warehouseId || ""} onChange={event => {
              setWarehouseId(Number(event.target.value)); setLines(current => current.map(line => ({ ...line, batchNumber: "" }))); changed();
            }}><option value="">请选择仓库</option>
              {options.warehouses?.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}{item.batchManaged ? "（必填批次）" : ""}</option>)}
            </select>
          </label> : <p>收货仓库 · {task?.warehouseName || "选择采购单后显示"}</p>)}
          {quote && <>
            <label>有效期至 *<input type="date" value={fields.validUntil ?? ""} onChange={event => field("validUntil", event.target.value)} /></label>
            <label>税率 *（13% 填 0.13）<input inputMode="decimal" value={fields.taxRate ?? ""} onChange={event => field("taxRate", event.target.value)} /></label>
          </>}
        </div>
        {followup && <>
          <div className={styles.grid}>
            <label>类型<select value={fields.activityKind || "note"} onChange={event => {
              const kind = event.target.value;
              if (kind === "task") setNext(false);
              patchFields({ activityKind: kind, dueDate: "" });
            }}>
              {Object.entries({ note: "记录", call: "电话", email: "邮件", meeting: "会议", task: "待办" }).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
            </select></label>
            {isTask && <label>待办截止日期 *<input type="date" min={today} value={fields.dueDate ?? ""} onChange={event => field("dueDate", event.target.value)} /></label>}
          </div>
          <label>{isTask ? "待办主题" : "跟进主题"} *<input value={fields.subject ?? ""} maxLength={200} onChange={event => field("subject", event.target.value)} /></label>
          <label>{isTask ? "待办内容" : "跟进内容"}{isPair && " *"}<textarea rows={3} maxLength={2000} value={fields.content ?? ""} onChange={event => field("content", event.target.value)} /></label>
          {(!isTask || attach) && <label className={styles.toggle}>
            <input type="checkbox" checked={attach} onChange={event => setNext(event.target.checked)} />同时创建回访待办
          </label>}
          {isPair && <div className={styles.next}>
            <div className={styles.grid}>
              <label>回访主题 *<input value={fields.nextSubject ?? ""} maxLength={200} onChange={event => field("nextSubject", event.target.value)} /></label>
              <label>回访截止日期 *<input type="date" min={today} value={fields.nextDueDate ?? ""} onChange={event => field("nextDueDate", event.target.value)} /></label>
            </div>
            <label>回访内容<textarea rows={2} maxLength={2000} value={fields.nextContent ?? ""} onChange={event => field("nextContent", event.target.value)} /></label>
            <small>两条记录会一并写入这位客户的档案，任一项失败都不会入库。</small>
          </div>}
        </>}
        {warehouse && task && <div className={styles.lines}>
          {task.lines?.map((item, index) => <div key={item.id}>
            <strong>{item.productCode} · {item.productName}</strong>
            <small>剩余 {item.remainingQuantity} {item.unit}{item.productId === null ? " · 请先在订单关联库存商品" : ""}</small>
            <div className={styles.grid}>
              <label>本次数量<input inputMode="decimal" value={lines[index]?.quantity ?? ""} onChange={event => changeLine(index, { quantity: event.target.value })} /></label>
              <label>批次<input maxLength={100} value={lines[index]?.batchNumber ?? ""} onChange={event => changeLine(index, { batchNumber: event.target.value })} /></label>
            </div>
          </div>)}
        </div>}
        {quote && <>
          <div className={styles.search}>
            <label>商品搜索<input maxLength={120} placeholder="商品编码、名称或规格" value={productQuery}
              onChange={event => fetchProducts(event.target.value, 1, true)}
              onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void fetchProducts(productQuery); } }} /></label>
            <button type="button" onClick={() => fetchProducts(productQuery)}>搜索商品</button>
          </div>
          <div className={styles.pager} role="group" aria-label="商品候选翻页">
            <span role="status">{productLoading ? "正在搜索商品…" : !pageMatches ? "请重新搜索商品"
              : page && page.count ? "第 " + page.page + " 页 · 本页 " + page.count + " 项"
                : "本页无匹配商品"}</span>
            <button type="button" disabled={productLoading || !pageMatches || !page || page.page < 2}
              onClick={() => page && fetchProducts(page.query, page.page - 1)}>上一页商品</button>
            <button type="button" disabled={productLoading || !pageMatches || !page?.hasMore}
              onClick={() => page && fetchProducts(page.query, page.page + 1)}>下一页商品</button>
          </div>
          {productError && <p role="alert" className={styles.error}>{productError}</p>}
          <div className={styles.lines}>
            {lines.map((line, index) => {
              const product = options.products?.find(item => item.id === line.id);
              const original = fields.lines?.[index]?.product;
              return <div key={index}>
                <div className={styles.heading}>
                  <strong>第 {index + 1} 行{original && " · " + original}</strong>
                  {!product && <span className={styles.unmatched}>待核对</span>}
                  {!product && original && <button type="button" onClick={() => fetchProducts(original)}>按原词查找</button>}
                </div>
                <label>报价商品 *<select value={product?.id ?? ""} disabled={productLoading || !pageMatches}
                  onChange={event => pickProduct(index, Number(event.target.value))}>
                  <option value="">{line.id && !product ? "原商品已不可选，请重新选择" : "请选择并核对商品"}</option>
                  {pageItems.map(item => <option key={item.id} value={item.id}>{listLabel(item)}</option>)}
                  {product && !pageIds.has(product.id) && <option value={product.id}>已选 · {listLabel(product)}</option>}
                </select></label>
                <div className={styles.grid}>
                  <label>数量 *<input inputMode="decimal" value={line.quantity} onChange={event => changeLine(index, { quantity: event.target.value })} /></label>
                  <label>含税单价 *<input inputMode="decimal" value={line.unitPrice ?? ""} onChange={event => changeLine(index, { unitPrice: event.target.value })} /></label>
                </div>
                <div className={styles.heading}>
                  <small>{quoteCheck?.amounts?.[index] && "含税小计 ¥" + quoteCheck.amounts[index].amountIncludingTax}</small>
                  <button type="button" onClick={() => removeLine(index)}>删除此行</button>
                </div>
              </div>;
            })}
            <button type="button" disabled={lines.length >= 100} onClick={() => {
              setLines(current => [...current, { id: 0, quantity: "", batchNumber: "", unitPrice: "" }]); changed();
            }}>添加报价商品</button>
          </div>
          <div className={styles.total}>
            <strong>含税合计 {quoteCheck?.totals ? "¥" + quoteCheck.totals.amountIncludingTax : "待补齐"}</strong>
            {quoteCheck?.totals && <small>未税 ¥{quoteCheck.totals.amountExcludingTax} · 税额 ¥{quoteCheck.totals.taxAmount}</small>}
          </div>
          <label>报价备注<textarea rows={2} maxLength={2000} value={fields.notes ?? ""} onChange={event => field("notes", event.target.value)} /></label>
        </>}
      </>}
    </fieldset>
    {warehouse && !!fields.lines?.length && <details><summary>查看识别到的商品资料</summary>
      {fields.lines.map((line, i) => <p key={i}>{line.product} · 数量 {line.quantity || "待补充"} · 批次 {line.batchNumber || "待补充"}</p>)}
    </details>}
    {warnings.length > 0 && <div className={styles.warn} role="alert">{warnings.map((item, index) => <div key={index}>{item}</div>)}</div>}
    {!busy && missing.length > 0 && <p className={styles.hint} role="status">待核对 · {missing.join("、")}</p>}
    {!busy && !missing.length && !warnings.length && !blocked && <p className={styles.review}>
      {customer ? listLabel(customer) : task ? task.orderNumber + " · " + task.partnerName : fields.name}
      {" · "}{actionLabel}{isPair && " · 回访截止 " + fields.nextDueDate}
    </p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p className={styles.error} role="alert">{error}{blocked && "。请刷新草稿核对最新办理状态。"}</p>}
    <div className={styles.actions}>
      <button type="button" disabled={disabled || !!unresolved} onClick={() => void mutate("save")}>保存草稿</button>
      <button type="button" disabled={disabled || !!missing.length || !!warnings.length} onClick={() => void mutate("post")}>
        {busy ? "处理中…" : (dirty ? "确认保存并办理" : "确认办理") + " · " + actionLabel}
      </button>
    </div>
  </section>;
}
