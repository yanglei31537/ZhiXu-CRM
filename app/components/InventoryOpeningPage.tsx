"use client";

import { AlertCircle, ArrowRight, CheckCircle2, Copy, Database, Info, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { businessToday, isStrictCalendarDate } from "../../lib/business-date";
import { productionMoney } from "../../lib/production-ui";
import GuardedModalLayer, { notifyWorkspaceFormSaved } from "./GuardedModalLayer";
import InventoryOpeningOutputActions from "./InventoryOpeningOutputActions";
import { BusinessFields, BusinessValues, businessFieldPayload } from "./BusinessFields";
import ConfigurableDataTable, { type TableColumn } from "./ConfigurableDataTable";
import styles from "./InventoryOpeningPage.module.css";

type Props = { companyId: number; permissions: string[]; targetId?: number | null; targetRequestKey?: number | string; onChanged?: () => void | Promise<void>; onOpenInventoryDocument?: (id: number) => void };
type OpeningStatus = "draft" | "approved" | "cancelled" | "reversed";
type Warehouse = { id: number; code: string; name: string; batchManaged: boolean; eligible: boolean; blockReason: string; activeOpeningId: number | null; cutoffDate: string | null };
type Product = { id: number; code: string; name: string; unit: string };
type Project = { id: string; name: string; sourceProvider: string; revision: number; pendingRows: number };
type Options = { warehouses: Warehouse[]; products: Product[]; projects: Project[] };
type OpeningLine = { id: number; lineNumber: number; productId: number; productCode: string; productName: string; unit: string; batchNumber: string; quantity: string; unitCost: string; sourceAmount: string; inventoryCostAmount: string; roundingDifference: string; zeroCostReason: string; sourceRecordId: number | null; sourceRecordRevision: number | null; documentLineId: number | null };
type Opening = { id: number; openingNumber: string; warehouseId: number; warehouseCode: string; warehouseName: string; batchManaged: boolean; cutoffDate: string; costBasis: "book_cost"; status: OpeningStatus; revision: number; reason: string; sourceProjectId: string | null; sourceProjectRevision: number | null; correctsOpeningId: number | null; documentId: number | null; reversalDocumentId: number | null; createdBy: string; createdAt: string; approvedBy: string | null; approvedAt: string | null; cancelReason: string | null; reverseReason: string | null; lineCount: number; sourceAmount: string; inventoryCostAmount: string; roundingDifference: string; lines?: OpeningLine[]; corrections?: Array<{ id: number; openingNumber: string; status: OpeningStatus }> };
type Listing = { openings: Opening[]; total: number; page: number; pageSize: number; options: Options };
type Mutation = { opening: Opening; replayed: boolean };
type OnSaved = (result: Mutation) => void | Promise<void>;
type DraftLine = { key: string; productId: number; productCode: string; productName: string; unit: string; batchNumber: string; quantity: string; unitCost: string; sourceAmount: string; zeroCostReason: string };
type Action = "approve" | "cancel" | "reverse";
type DialogState = { kind: "create"; corrects?: Opening } | { kind: "migration" } | { kind: "detail"; id: number; initial?: Opening } | { kind: "action"; action: Action; opening: Opening };
type Errors = Record<string, string>;
const STATUS: Record<OpeningStatus, string> = { draft: "待审核", approved: "已承接", cancelled: "已取消", reversed: "已冲销" };
const ACTION: Record<Action, string> = { approve: "审核并承接库存", cancel: "取消期初草稿", reverse: "冲销期初库存" };
const EMPTY_OPTIONS: Options = { warehouses: [], products: [], projects: [] };
function decimal(value: string, digits: number, places: number): bigint | null {
  const text = value.trim(); if (!new RegExp(`^\\d{1,${digits}}(?:\\.\\d{1,${places}})?$`).test(text)) return null;
  const [whole, fraction = ""] = text.split("."); return BigInt(whole) * BigInt(10) ** BigInt(places) + BigInt(fraction.padEnd(places, "0"));
}
function scaledText(value: bigint, places: number, minimum = 0) { const negative = value < BigInt(0); const absolute = negative ? -value : value, scale = BigInt(10) ** BigInt(places); const fraction = String(absolute % scale).padStart(places, "0").replace(/0+$/, "").padEnd(minimum, "0"); return `${negative ? "-" : ""}${absolute / scale}${fraction ? `.${fraction}` : ""}`; }
function openingAmount(quantity: string, unitCost: string): { exact: string; rounded: string; exactScaled: bigint } | null {
  const qty = decimal(quantity, 14, 6), cost = decimal(unitCost, 14, 6); if (qty === null || cost === null) return null;
  const amount = qty * cost, cents = (amount + BigInt(5_000_000_000)) / BigInt(10_000_000_000);
  return { exact: scaledText(amount, 12), rounded: scaledText(cents, 2, 2), exactScaled: amount };
}
function yesterday() { const [year, month, day] = businessToday().split("-").map(Number); return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10); }
function cutoffError(value: string) { if (!isStrictCalendarDate(value)) return "请选择有效截止日期"; return value >= businessToday() ? "截止日期必须早于今天；截止日之后才开始新系统收发货" : ""; }
function openingLineErrors(lines: DraftLine[], batchManaged: boolean) {
  const errors: Errors = {}, seen = new Set<string>();
  if (!lines.length || lines.length > 500) errors.lines = "请填写 1–500 行完整的整仓期初资料";
  lines.forEach((line, index) => {
    const at = (name: string) => `lines.${index}.${name}`, quantity = decimal(line.quantity, 14, 6), cost = decimal(line.unitCost, 14, 6), amount = decimal(line.sourceAmount, 28, 2);
    if (!Number.isSafeInteger(line.productId) || line.productId < 1) errors[at("productId")] = "请选择有效商品";
    if (!line.unit.trim()) errors[at("unit")] = "商品缺少单位，请先完善商品档案";
    if (quantity === null) errors[at("quantity")] = "数量不能留空或为负，最多 14 位整数、6 位小数";
    if (cost === null) errors[at("unitCost")] = "账面单位成本必填且不能为负，最多 14 位整数、6 位小数";
    if (amount === null) errors[at("sourceAmount")] = "源账金额必填，最多 28 位整数、2 位小数";
    const calculated = openingAmount(line.quantity, line.unitCost);
    if (calculated && amount !== null && amount !== decimal(calculated.rounded, 28, 2)) errors[at("sourceAmount")] = `源账金额须与数量 × 账面成本一致（保留 2 位：${calculated.rounded}）`;
    if (quantity !== null && quantity > BigInt(0) && cost === BigInt(0) && line.zeroCostReason.trim().length < 4) errors[at("zeroCostReason")] = "有数量但成本为零，须填写至少 4 个字的依据";
    const batch = line.batchNumber.trim(); if (batchManaged && !batch) errors[at("batchNumber")] = "批次仓库必须填写批次号";
    if (batch.length > 100) errors[at("batchNumber")] = "批次号最多 100 字符";
    if (!batchManaged && batch) errors[at("batchNumber")] = "普通仓库不填写批次号";
    const identity = JSON.stringify([line.productId, batch]); if (seen.has(identity)) errors[at("productId")] = "同商品同批次重复，请合并为一行"; seen.add(identity);
  }); return errors;
}
function openingRequest(previous: { fingerprint: string; id: string } | null, body: Record<string, unknown>, nextId: () => string) { const fingerprint = JSON.stringify(body); return previous?.fingerprint === fingerprint ? previous : { fingerprint, id: nextId() }; }
class ApiError extends Error { constructor(message: string, readonly status: number, readonly fieldErrors: Errors = {}, readonly code = "") { super(message); } }
async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const data = await response.json().catch(() => { if (response.ok) throw new Error("服务器响应不完整，暂时无法确认结果"); return {}; });
  if (!response.ok) throw new ApiError(typeof data?.error === "string" ? data.error : `请求失败（${response.status}）`, response.status,
    data?.fieldErrors && typeof data.fieldErrors === "object" && !Array.isArray(data.fieldErrors) ? Object.fromEntries(Object.entries(data.fieldErrors).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {}, typeof data?.code === "string" ? data.code : "");
  return data as T;
}
const positiveId = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const exactAmount = (value: unknown) => typeof value === "string" && /^-?\d{1,40}(?:\.\d{1,12})?$/.test(value);
function checkedOpeningMutation(result: Mutation, body: Record<string, unknown>): Mutation {
  const opening = result?.opening, action = String(body.action), expected: Record<string, OpeningStatus> = { create: "draft", create_from_migration: "draft", approve: "approved", cancel: "cancelled", reverse: "reversed" };
  if (!result || typeof result.replayed !== "boolean" || !opening || !positiveId(opening.id) || !positiveId(opening.revision) || !positiveId(opening.warehouseId)
    || typeof opening.openingNumber !== "string" || !opening.openingNumber.trim() || !isStrictCalendarDate(opening.cutoffDate) || opening.costBasis !== "book_cost"
    || opening.status !== expected[action] || typeof opening.batchManaged !== "boolean" || ![opening.warehouseCode, opening.warehouseName, opening.createdBy, opening.reason].every(value => typeof value === "string")
    || ![opening.sourceAmount, opening.inventoryCostAmount, opening.roundingDifference].every(exactAmount)
    || !Array.isArray(opening.lines) || opening.lines.length < 1 || opening.lines.length > 500 || opening.lineCount !== opening.lines.length
    || new Set(opening.lines.map(line => line?.id)).size !== opening.lines.length || new Set(opening.lines.map(line => line?.lineNumber)).size !== opening.lines.length
    || !opening.lines.every(line => line && positiveId(line.id) && positiveId(line.lineNumber) && positiveId(line.productId) && typeof line.productCode === "string" && typeof line.productName === "string" && typeof line.unit === "string" && line.unit.trim()
      && typeof line.batchNumber === "string" && typeof line.zeroCostReason === "string" && typeof line.quantity === "string" && decimal(line.quantity, 14, 6) !== null && typeof line.unitCost === "string" && decimal(line.unitCost, 14, 6) !== null
      && typeof line.sourceAmount === "string" && decimal(line.sourceAmount, 28, 2) !== null && exactAmount(line.inventoryCostAmount) && exactAmount(line.roundingDifference))) throw new Error("期初操作结果不完整，暂时无法确认");
  if (body.id != null && (opening.id !== body.id || opening.revision !== Number(body.revision) + 1)) throw new Error("期初结果与原单或版本不一致");
  if (["draft", "cancelled"].includes(opening.status) && (opening.documentId !== null || opening.reversalDocumentId !== null)
    || opening.status === "approved" && opening.reversalDocumentId !== null) throw new Error("期初状态与实际库存单据不一致");
  if (opening.sourceProjectId !== null && (typeof opening.sourceProjectId !== "string" || !opening.sourceProjectId || !positiveId(opening.sourceProjectRevision)
    || opening.lines.some(line => !positiveId(line.sourceRecordId) || !positiveId(line.sourceRecordRevision)))) throw new Error("期初结果缺少完整迁移来源，暂时无法确认");
  if (["approved", "reversed"].includes(opening.status) && (!positiveId(opening.documentId) || opening.lines.some(line => decimal(line.quantity, 14, 6)! > BigInt(0) && !positiveId(line.documentLineId)))) throw new Error("期初结果缺少实际库存单据，暂时无法确认");
  if (opening.status === "reversed" && !positiveId(opening.reversalDocumentId)) throw new Error("期初结果缺少冲销库存单据，暂时无法确认");
  if (action === "create" || action === "create_from_migration") {
    if (opening.warehouseId !== body.warehouseId || opening.cutoffDate !== body.cutoffDate || opening.correctsOpeningId !== (body.correctsOpeningId ?? null) || opening.id === body.correctsOpeningId
      || opening.documentId !== null || opening.reversalDocumentId !== null) throw new Error("新期初草稿与提交仓库、截止日或更正来源不一致");
    if (action === "create_from_migration" && (opening.sourceProjectId !== body.projectId || opening.sourceProjectRevision !== body.projectRevision)) throw new Error("期初草稿的来源项目或版本不一致");
    if (action === "create") {
      const submitted = body.lines as Array<Record<string, unknown>>;
      if (opening.sourceProjectId !== null || !Array.isArray(submitted) || submitted.length !== opening.lines.length || opening.lines.some((line, index) => {
        const row = submitted[index];
        return !row || line.productId !== row.productId || line.unit !== row.unit || line.batchNumber !== String(row.batchNumber ?? "")
          || decimal(line.quantity, 14, 6) !== decimal(String(row.quantity ?? ""), 14, 6) || decimal(line.unitCost, 14, 6) !== decimal(String(row.unitCost ?? ""), 14, 6)
          || decimal(line.sourceAmount, 28, 2) !== decimal(String(row.sourceAmount ?? ""), 28, 2);
      })) throw new Error("期初草稿的商品明细与提交内容不一致");
    }
  }
  return result;
}
function useResource<T>(url: string | null, reload: number) {
  const token = `${url}:${reload}`, [state, setState] = useState<{ url: string; token: string; data: T | null; error: string }>({ url: "", token: "", data: null, error: "" });
  useEffect(() => { if (!url) return; const controller = new AbortController(); api<T>(url, { signal: controller.signal }).then(data => { if (!controller.signal.aborted) setState({ url, token, data, error: "" }); }).catch(error => { if (!controller.signal.aborted) setState(previous => ({ url, token, data: previous.url === url ? previous.data : null, error: error instanceof Error ? error.message : "读取失败" })); }); return () => controller.abort(); }, [url, token]);
  return { data: state.url === url ? state.data : null, error: state.url === url ? state.error : "", loading: Boolean(url && state.token !== token) };
}
function useOpeningMutation(companyId: number, onSaved?: OnSaved) {
  const [busy, setBusy] = useState(false), [uncertain, setUncertain] = useState(false), [saved, setSaved] = useState(false), [error, setError] = useState(""), [fieldErrors, setFieldErrors] = useState<Errors>({});
  const inFlight = useRef(false), committed = useRef(false), request = useRef<{ fingerprint: string; id: string; payload: Record<string, unknown>; uncertain: boolean } | null>(null), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  async function submit(payload: Record<string, unknown>, form?: HTMLFormElement): Promise<Mutation | null> {
    if (inFlight.current || committed.current || !active.current) return null;
    if (!request.current?.uncertain) {
      const identity = openingRequest(request.current, { ...payload, companyId }, () => crypto.randomUUID());
      if (request.current?.fingerprint !== identity.fingerprint) request.current = { ...identity, payload: JSON.parse(identity.fingerprint), uncertain: false };
    }
    const pending = request.current!; inFlight.current = true; setBusy(true); setError(""); setFieldErrors({});
    try {
      let result: Mutation;
      try { result = checkedOpeningMutation(await api<Mutation>("/api/inventory/opening", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...pending.payload, requestId: pending.id }), signal: AbortSignal.timeout(45000) }), pending.payload); }
      catch (failure) {
        // After an unknown outcome, even a later permission/conflict rejection cannot prove the original transaction failed.
        pending.uncertain = pending.uncertain || !(failure instanceof ApiError && failure.status >= 400 && failure.status < 500 && failure.status !== 408);
        if (active.current) { setUncertain(pending.uncertain); setError(pending.uncertain ? "暂时无法确认上次是否已保存。原内容和请求编号已锁定，只能重试确认上次结果；不会重新生成草稿或重复承接库存。" : failure instanceof Error ? failure.message : "期初操作失败"); if (failure instanceof ApiError && !pending.uncertain) setFieldErrors(failure.fieldErrors); }
        return null;
      }
      if (!active.current) return null;
      committed.current = true; setSaved(true); setUncertain(false); request.current = null;
      try { if (form) notifyWorkspaceFormSaved(form); await onSaved?.(result); }
      catch { if (active.current) setError("期初操作已保存成功，但刷新显示失败。请关闭后刷新核对，不要再次提交。"); }
      return result;
    } finally { inFlight.current = false; if (active.current) setBusy(false); }
  }
  return { busy, uncertain, saved, locked: busy || uncertain || saved, closeLocked: busy || uncertain, error, fieldErrors, submit,
    retry: (form: HTMLFormElement) => request.current?.uncertain ? submit({}, form) : null,
    close: (onClose: () => void) => { if (active.current && !inFlight.current && !request.current?.uncertain) onClose(); },
  };
}
function Modal({ title, subtitle, busy = false, onClose, children }: { title: string; subtitle?: string; busy?: boolean; onClose: () => void; children: ReactNode }) { return <GuardedModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label={title} busy={busy} onClose={onClose}><button className="modal-backdrop" type="button" disabled={busy} aria-label="关闭弹窗" data-dialog-dismiss onClick={onClose} /><section className={`modal-card ${styles.modal}`}><header className={styles.modalHeader}><div><h2>{title}</h2>{subtitle && <small>{subtitle}</small>}</div><button className="icon-only" type="button" disabled={busy} aria-label="关闭" data-dialog-dismiss onClick={onClose}><X size={18} /></button></header><div className={styles.modalBody}>{children}</div></section></GuardedModalLayer>; }
function ErrorBox({ error }: { error: string }) { return error ? <div className={styles.error} role="alert"><AlertCircle size={16} /><span>{error}</span></div> : null; }
function Notice({ children }: { children: ReactNode }) { return <div className={styles.notice}><Info size={16} /><span>{children}</span></div>; }
function FieldError({ message }: { message?: string }) { return message ? <small className={styles.fieldError} role="alert">{message}</small> : null; }
function State({ status }: { status: OpeningStatus }) { return <span className={styles.status} data-state={status}>{STATUS[status]}</span>; }
function Footer({ busy, uncertain = false, saved = false, onClose, text, disabled = false }: { busy: boolean; uncertain?: boolean; saved?: boolean; onClose: () => void; text: string; disabled?: boolean }) { return <footer className={styles.footer}><button className="secondary-btn" type="button" disabled={busy || uncertain} data-dialog-dismiss onClick={onClose}>返回</button><button type="submit" className="primary-btn" disabled={busy || saved || (!uncertain && disabled)}>{busy ? "正在处理…" : saved ? "已保存" : uncertain ? "重试确认上次结果" : text}</button></footer>; }
function Summary({ opening: value }: { opening: Opening }) { return <div className={styles.summary}>{[["期初单号 / 版本", `${value.openingNumber} / V${value.revision}`], ["仓库", `${value.warehouseCode} · ${value.warehouseName}`], ["截止日期", value.cutoffDate], ["状态", STATUS[value.status]], ["成本口径", "账面成本（book_cost），不是售价"], ["制单 / 审核", `${value.createdBy} / ${value.approvedBy || "未审核"}`], ["源账金额合计", productionMoney(value.sourceAmount)], ["库存精确成本", productionMoney(value.inventoryCostAmount)], ["源账舍入差额", productionMoney(value.roundingDifference)]].map(([label, content]) => <div key={label}><span>{label}</span><strong>{content}</strong></div>)}</div>; }
function Lines({ lines }: { lines: OpeningLine[] }) { return <div className="data-table-wrap"><table className={`data-table ${styles.lines}`}><thead><tr><th>商品</th><th>单位 / 批次</th><th>期初数量</th><th>账面单位成本</th><th>源账金额</th><th>库存精确成本</th><th>舍入差额</th><th>来源 / 零成本依据</th></tr></thead><tbody>{lines.map(line => <tr key={line.id}><td>{line.productCode}<small className="block-small">{line.productName}</small></td><td>{line.unit} / {line.batchNumber || "无批次"}</td><td>{line.quantity}</td><td>{productionMoney(line.unitCost)}</td><td>{productionMoney(line.sourceAmount)}</td><td>{productionMoney(line.inventoryCostAmount)}</td><td>{productionMoney(line.roundingDifference)}</td><td>{line.sourceRecordId ? `迁移记录 #${line.sourceRecordId} · V${line.sourceRecordRevision}` : "手工录入"}{line.zeroCostReason && <small className="block-small">{line.zeroCostReason}</small>}</td></tr>)}</tbody></table></div>; }
function Pager({ page, size, total, busy, onPage, onSize }: { page: number; size: number; total: number; busy: boolean; onPage: (page: number) => void; onSize: (size: number) => void }) { const pages = Math.max(1, Math.ceil(total / size)); return <div className={styles.pager}><span>共 {total} 张</span><select aria-label="每页期初单数" value={size} disabled={busy} onChange={e => onSize(Number(e.target.value))}>{[20, 50, 100].map(value => <option key={value} value={value}>{value} 条/页</option>)}</select><button className="small-btn" disabled={busy || page <= 1} onClick={() => onPage(page - 1)}>上一页</button><span>{page} / {pages}</span><button className="small-btn" disabled={busy || page >= pages} onClick={() => onPage(page + 1)}>下一页</button><form key={`${page}:${pages}`} data-workspace-filter onSubmit={e => { e.preventDefault(); const value = Number(new FormData(e.currentTarget).get("page")); if (Number.isSafeInteger(value) && value >= 1 && value <= pages) onPage(value); }}><label>跳至 <input name="page" type="number" min={1} max={pages} defaultValue={page} disabled={busy} aria-label="期初单跳转页码" /></label><button className="small-btn" disabled={busy}>确定</button></form></div>; }

function CreateForm({ companyId, options, corrects, onClose, onSaved }: { companyId: number; options: Options; corrects?: Opening; onClose: () => void; onSaved: OnSaved }) {
  const [warehouseId, setWarehouseId] = useState(corrects ? String(corrects.warehouseId) : ""), [cutoffDate, setCutoffDate] = useState(corrects?.cutoffDate || yesterday()), [reason, setReason] = useState("");
  const [lines, setLines] = useState<DraftLine[]>(() => (corrects?.lines ?? []).map(line => ({ key: String(line.id), productId: line.productId, productCode: line.productCode, productName: line.productName, unit: line.unit, batchNumber: line.batchNumber, quantity: line.quantity, unitCost: line.unitCost, sourceAmount: line.sourceAmount, zeroCostReason: line.zeroCostReason })));
  const [query, setQuery] = useState(""), [q, setQ] = useState(""), [choice, setChoice] = useState(""), [confirmed, setConfirmed] = useState(false), [errors, setErrors] = useState<Errors>({});
  const candidates = useResource<{ options: Options }>(`/api/inventory/opening?companyId=${companyId}&optionsOnly=1&productQuery=${encodeURIComponent(q)}`, 0);
  const products = candidates.data?.options.products ?? options.products, warehouse = options.warehouses.find(item => item.id === Number(warehouseId)), batchManaged = corrects?.batchManaged ?? warehouse?.batchManaged ?? false;
  const mutation = useOpeningMutation(companyId, onSaved), errorFor = (field: string) => errors[field] || mutation.fieldErrors[field];
  function update(index: number, patch: Partial<DraftLine>) { setLines(current => current.map((line, position) => position === index ? { ...line, ...patch } : line)); setConfirmed(false); }
  function add() { const product = products.find(item => item.id === Number(choice)); if (!product || lines.length >= 500) return; setLines(current => [...current, { key: crypto.randomUUID(), productId: product.id, productCode: product.code, productName: product.name, unit: product.unit, batchNumber: "", quantity: "", unitCost: "", sourceAmount: "", zeroCostReason: "" }]); setChoice(""); setConfirmed(false); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const retry = mutation.retry(event.currentTarget); if (retry) { await retry; return; } if (mutation.locked) return; const next = openingLineErrors(lines, batchManaged);
    if (!warehouseId) next.warehouseId = "请选择仓库"; else if (!corrects && (!warehouse || !warehouse.eligible)) next.warehouseId = warehouse?.blockReason || "此仓库不能建立期初，请使用库存校正";
    const dateError = cutoffError(cutoffDate); if (dateError) next.cutoffDate = dateError;
    if (reason.trim().length < 4 || reason.trim().length > 500) next.reason = "请填写 4–500 个字的来源与核对依据";
    if (!confirmed) next.confirm = "请确认这是此仓完整的截止日快照";
    setErrors(next); if (Object.keys(next).length) return;
    let extra: ReturnType<typeof businessFieldPayload>;
    try { extra = businessFieldPayload(event.currentTarget); }
    catch (error) { setErrors({ businessFields: error instanceof Error ? error.message : "自定义字段尚未就绪" }); return; }
    await mutation.submit({ action: "create", ...extra, warehouseId: Number(warehouseId), cutoffDate, costBasis: "book_cost", reason: reason.trim(), ...(corrects ? { correctsOpeningId: corrects.id } : {}), lines: lines.map(line => ({ productId: line.productId, unit: line.unit, quantity: line.quantity.trim(), unitCost: line.unitCost.trim(), sourceAmount: line.sourceAmount.trim(), batchNumber: line.batchNumber.trim(), zeroCostReason: line.zeroCostReason.trim() })) }, event.currentTarget);
  }
  const amounts = lines.map(line => openingAmount(line.quantity, line.unitCost)), total = amounts.every(Boolean) ? scaledText(amounts.reduce((sum, value) => sum + (value?.exactScaled ?? BigInt(0)), BigInt(0)), 12) : null;
  return <Modal title={corrects ? "复制为更正草稿" : "手工建立库存期初"} subtitle={corrects ? `更正原单 ${corrects.openingNumber}，原单与历史流水不会修改` : "保存草稿不改变库存，审核通过后才承接"} busy={mutation.closeLocked} onClose={() => mutation.close(onClose)}><form onSubmit={submit} noValidate><fieldset className={styles.fieldset} disabled={mutation.locked}><Notice>填写整仓截止日快照，成本必须来自原账账面成本，不是售价或含税采购价。源账金额不得留空；零数量保留来源但不生成库存流水。</Notice><div className={styles.formGrid}><label><span>仓库 *</span><select value={warehouseId} disabled={Boolean(corrects)} onChange={e => { setWarehouseId(e.target.value); setConfirmed(false); }} aria-invalid={Boolean(errorFor("warehouseId"))}><option value="">选择待初始化仓库</option>{corrects && !warehouse && <option value={corrects.warehouseId}>{corrects.warehouseCode} · {corrects.warehouseName}</option>}{options.warehouses.map(item => <option key={item.id} value={item.id} disabled={!corrects && !item.eligible}>{item.code} · {item.name}{!item.eligible && !corrects ? `（${item.blockReason || "不能期初"}）` : ""}</option>)}</select><FieldError message={errorFor("warehouseId")} /></label><label><span>截止日期 *</span><input type="date" value={cutoffDate} max={yesterday()} readOnly={Boolean(corrects)} onChange={e => { setCutoffDate(e.target.value); setConfirmed(false); }} aria-invalid={Boolean(errorFor("cutoffDate"))} /><FieldError message={errorFor("cutoffDate")} /></label><label className={styles.wide}><span>来源及核对依据 *</span><textarea value={reason} maxLength={500} onChange={e => setReason(e.target.value)} aria-invalid={Boolean(errorFor("reason"))} /><FieldError message={errorFor("reason")} /></label></div><div className={styles.picker}><input type="search" aria-label="搜索期初商品" value={query} placeholder="商品编码 / 名称" onChange={e => setQuery(e.target.value)} /><button type="button" className="secondary-btn" disabled={candidates.loading} onClick={() => setQ(query.trim())}><Search size={14} />查询商品</button><select aria-label="选择期初商品" value={choice} onChange={e => setChoice(e.target.value)}><option value="">选择商品（最多显示 100 项，请搜索缩小范围）</option>{products.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name} / {item.unit}</option>)}</select><button type="button" className="secondary-btn" data-dirty-action disabled={!choice || lines.length >= 500} onClick={add}><Plus size={15} />添加行</button></div><ErrorBox error={candidates.error} /><FieldError message={errorFor("lines")} /><div className="data-table-wrap"><table className={`data-table ${styles.lines}`}><thead><tr><th>商品</th><th>单位</th><th>批次{batchManaged ? " *" : ""}</th><th>期初数量 *</th><th>账面单位成本 *</th><th>源账金额 *</th><th>精确成本 / 零成本依据</th><th>操作</th></tr></thead><tbody>{lines.map((line, index) => { const at = (field: string) => errorFor(`lines.${index}.${field}`), amount = amounts[index]; return <tr key={line.key}><td>{line.productCode}<small className="block-small">{line.productName}</small><FieldError message={at("productId")} /></td><td>{line.unit}<FieldError message={at("unit")} /></td><td><input aria-label={`第${index + 1}行批次`} value={line.batchNumber} readOnly={!batchManaged} maxLength={100} onChange={e => update(index, { batchNumber: e.target.value })} aria-invalid={Boolean(at("batchNumber"))} /><FieldError message={at("batchNumber")} /></td><td><input inputMode="decimal" aria-label={`第${index + 1}行数量`} value={line.quantity} onChange={e => update(index, { quantity: e.target.value })} aria-invalid={Boolean(at("quantity"))} /><FieldError message={at("quantity")} /></td><td><input inputMode="decimal" aria-label={`第${index + 1}行账面单位成本`} value={line.unitCost} onChange={e => update(index, { unitCost: e.target.value })} aria-invalid={Boolean(at("unitCost"))} /><FieldError message={at("unitCost")} /></td><td><input inputMode="decimal" aria-label={`第${index + 1}行源账金额`} value={line.sourceAmount} onChange={e => update(index, { sourceAmount: e.target.value })} aria-invalid={Boolean(at("sourceAmount"))} /><button type="button" className={styles.link} data-dirty-action disabled={!amount} onClick={() => amount && update(index, { sourceAmount: amount.rounded })}>采用计算金额</button><FieldError message={at("sourceAmount")} /></td><td><small>{amount ? productionMoney(amount.exact) : "待填写数量与成本"}</small><input aria-label={`第${index + 1}行零成本依据`} placeholder="零成本时必填依据" value={line.zeroCostReason} maxLength={500} onChange={e => update(index, { zeroCostReason: e.target.value })} aria-invalid={Boolean(at("zeroCostReason"))} /><FieldError message={at("zeroCostReason")} /></td><td><button type="button" className="icon-only" aria-label={`移除第${index + 1}行`} data-dirty-action onClick={() => { setLines(current => current.filter((_, position) => position !== index)); setConfirmed(false); }}><Trash2 size={15} /></button></td></tr>; })}{!lines.length && <tr><td colSpan={8} className={styles.empty}>添加商品后填写实际数量、单位成本及源账金额</td></tr>}</tbody></table></div><div className={styles.total}><span>{lines.length} 行</span><strong>库存精确成本合计：{total === null ? "待完成填写" : productionMoney(total)}</strong></div><label className={styles.confirm}><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /><span>确认以上是此仓截止日的完整快照，新增收发货业务日期必须晚于 {cutoffDate || "截止日"}。已有正常流水仓库请使用库存校正，不以期初覆盖。</span></label><FieldError message={errorFor("confirm")} />
    <BusinessFields companyId={companyId} entityType="opening" /><ErrorBox error={errors.businessFields || ""} />
    </fieldset><ErrorBox error={mutation.error} /><Footer busy={mutation.busy} uncertain={mutation.uncertain} saved={mutation.saved} onClose={() => mutation.close(onClose)} text={corrects ? "保存更正草稿" : "保存待审核草稿"} /></form></Modal>;
}

function MigrationForm({ companyId, initialOptions, onClose, onSaved }: { companyId: number; initialOptions: Options; onClose: () => void; onSaved: OnSaved }) {
  const [projectId, setProjectId] = useState(""), [warehouseId, setWarehouseId] = useState(""), [cutoffDate, setCutoffDate] = useState(yesterday()), [reason, setReason] = useState(""), [confirmed, setConfirmed] = useState(false), [errors, setErrors] = useState<Errors>({}), [reload, setReload] = useState(0);
  const latest = useResource<{ options: Options }>(`/api/inventory/opening?companyId=${companyId}&optionsOnly=1`, reload), options = latest.data?.options ?? initialOptions;
  const project = options.projects.find(item => item.id === projectId), warehouse = options.warehouses.find(item => item.id === Number(warehouseId));
  const mutation = useOpeningMutation(companyId, onSaved), errorFor = (field: string) => errors[field] || mutation.fieldErrors[field];
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const retry = mutation.retry(event.currentTarget); if (retry) { await retry; return; } if (latest.loading || latest.error || mutation.locked) return; const next: Errors = {};
    if (!project) next.projectId = "请选择已分析且有未处理期初记录的迁移项目";
    if (!warehouse || !warehouse.eligible) next.warehouseId = warehouse?.blockReason || "请选择可初始化仓库";
    const dateError = cutoffError(cutoffDate); if (dateError) next.cutoffDate = dateError;
    if (reason.trim().length < 4) next.reason = "请填写至少 4 个字的来源和核对依据";
    if (!confirmed) next.confirm = "请确认整仓来源范围和账面成本口径";
    setErrors(next); if (Object.keys(next).length || !project) return;
    let extra: ReturnType<typeof businessFieldPayload>;
    try { extra = businessFieldPayload(event.currentTarget); }
    catch (error) { setErrors({ businessFields: error instanceof Error ? error.message : "自定义字段尚未就绪" }); return; }
    await mutation.submit({ action: "create_from_migration", ...extra, projectId: project.id, projectRevision: project.revision, warehouseId: Number(warehouseId), cutoffDate, costBasis: "book_cost", reason: reason.trim() }, event.currentTarget);
  }
  return <Modal title="从迁移项目生成期初草稿" subtitle="只生成待审核单，不立即改变库存" busy={mutation.closeLocked} onClose={() => mutation.close(onClose)}><form noValidate onSubmit={submit}><fieldset className={styles.fieldset} disabled={mutation.locked}><Notice>读取所选项目中此仓全部未处理的库存期初记录，最多 500 行。需明确商品、单位、数量、账面单位成本与源账金额；缺失或不一致将阻断，不会自动补零。请先在迁移工作台修正来源。</Notice><div className={styles.formGrid}><label className={styles.wide}><span>已分析迁移项目 *</span><select value={projectId} onChange={e => { setProjectId(e.target.value); setConfirmed(false); }} aria-invalid={Boolean(errorFor("projectId"))}><option value="">请选择来源项目</option>{options.projects.map(item => <option key={item.id} value={item.id}>{item.name} · {item.pendingRows} 条待处理 · V{item.revision}</option>)}</select><FieldError message={errorFor("projectId")} /></label><label><span>目标仓库 *</span><select value={warehouseId} onChange={e => { setWarehouseId(e.target.value); setConfirmed(false); }} aria-invalid={Boolean(errorFor("warehouseId"))}><option value="">选择此批来源对应的仓库</option>{options.warehouses.map(item => <option key={item.id} value={item.id} disabled={!item.eligible}>{item.code} · {item.name}{!item.eligible ? `（${item.blockReason || "不能期初"}）` : ""}</option>)}</select><FieldError message={errorFor("warehouseId")} /></label><label><span>截止日期 *</span><input type="date" max={yesterday()} value={cutoffDate} onChange={e => { setCutoffDate(e.target.value); setConfirmed(false); }} aria-invalid={Boolean(errorFor("cutoffDate"))} /><FieldError message={errorFor("cutoffDate")} /></label><label className={styles.wide}><span>核对依据 *</span><textarea value={reason} maxLength={500} onChange={e => setReason(e.target.value)} aria-invalid={Boolean(errorFor("reason"))} /><FieldError message={errorFor("reason")} /></label></div><button className="secondary-btn" type="button" disabled={latest.loading} onClick={() => { setReload(value => value + 1); setConfirmed(false); }}><RefreshCw size={14} />刷新来源项目和版本</button><ErrorBox error={latest.error} /><Notice>多仓项目按仓分别生成草稿。审核一个仓会推进来源项目版本；其它旧版本草稿需取消并重新生成，避免承接未经复核的新数据。</Notice><label className={styles.confirm}><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /><span>确认采用原账账面成本，并将此仓所有未处理期初记录作为截止日完整快照。</span></label><FieldError message={errorFor("confirm")} />
    <BusinessFields companyId={companyId} entityType="opening" /><ErrorBox error={errors.businessFields || ""} />
    </fieldset><ErrorBox error={mutation.error} />{Object.entries(mutation.fieldErrors).filter(([field]) => !["projectId", "warehouseId", "cutoffDate", "reason", "confirm"].includes(field)).map(([field, message]) => <FieldError key={field} message={`${field}：${message}`} />)}<Footer busy={mutation.busy} uncertain={mutation.uncertain} saved={mutation.saved} onClose={() => mutation.close(onClose)} text="生成待审核草稿" disabled={latest.loading} /></form></Modal>;
}

function ActionForm({ companyId, initial, action, onClose, onSaved }: { companyId: number; initial: Opening; action: Action; onClose: () => void; onSaved: OnSaved }) {
  const [reason, setReason] = useState(""), [businessDate, setBusinessDate] = useState(businessToday()), [confirmed, setConfirmed] = useState(false), [errors, setErrors] = useState<Errors>({}), [reload, setReload] = useState(0);
  const latest = useResource<{ opening: Opening }>(`/api/inventory/opening?companyId=${companyId}&id=${initial.id}`, reload), opening = latest.data?.opening ?? initial;
  const mutation = useOpeningMutation(companyId, onSaved), busy = mutation.busy || latest.loading, allowed = action === "reverse" ? opening.status === "approved" : opening.status === "draft";
  const errorFor = (field: string) => errors[field] || mutation.fieldErrors[field];
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const retry = mutation.retry(event.currentTarget); if (retry) { await retry; return; } if (busy || mutation.locked || latest.error) return; const next: Errors = {};
    if (!allowed) next.status = "单据状态已变化，不能继续此操作";
    if (reason.trim().length < 4 || reason.trim().length > 500) next.reason = "请填写 4–500 个字的操作依据";
    if (!confirmed) next.confirm = "请确认本次操作及其库存影响";
    if (action === "reverse" && (!isStrictCalendarDate(businessDate) || businessDate < opening.cutoffDate || businessDate > businessToday())) next.businessDate = `冲销日期须在 ${opening.cutoffDate} 至今天之间`;
    setErrors(next); if (Object.keys(next).length) return;
    await mutation.submit({ action, id: opening.id, revision: opening.revision, reason: reason.trim(), ...(action === "reverse" ? { businessDate } : {}) }, event.currentTarget);
  }
  return <Modal title={ACTION[action]} subtitle={`${opening.openingNumber} · V${opening.revision}`} busy={busy || mutation.uncertain} onClose={() => mutation.close(onClose)}><div className={styles.stack}><Summary opening={opening} /><BusinessValues companyId={companyId} entityType="opening" recordId={opening.id} /><Notice>{action === "approve" ? "审核将在截止日追加整仓期初库存与真实账面成本。此仓已有正常流水、来源版本变更或明细异常时会拒绝；新收发货业务日期必须晚于截止日。" : action === "cancel" ? "取消未审核草稿，不改变库存。原始明细和取消原因保留；取消后可以复制为更正草稿。" : "冲销会追加反向记录，原单与原流水保留。有后续收发货、预占或其它不满足冲销条件的业务时会拒绝；请改用库存校正。"}</Notice><ErrorBox error={latest.error} /><ErrorBox error={mutation.error || errors.status} />{(latest.error || mutation.error) && <button className="secondary-btn" type="button" disabled={busy || mutation.locked} onClick={() => { if (mutation.locked) return; setReload(value => value + 1); setConfirmed(false); }}><RefreshCw size={14} />重新核对版本（保留已填原因）</button>}<Lines lines={opening.lines ?? []} /><form noValidate onSubmit={submit}><fieldset className={styles.fieldset} disabled={busy || mutation.locked}><div className={styles.formGrid}>{action === "reverse" && <label><span>冲销业务日期 *</span><input type="date" min={opening.cutoffDate} max={businessToday()} value={businessDate} onChange={e => { setBusinessDate(e.target.value); setConfirmed(false); }} aria-invalid={Boolean(errorFor("businessDate"))} /><FieldError message={errorFor("businessDate")} /></label>}<label className={styles.wide}><span>操作依据 *</span><textarea value={reason} maxLength={500} onChange={e => setReason(e.target.value)} aria-invalid={Boolean(errorFor("reason"))} /><FieldError message={errorFor("reason")} /></label></div><label className={styles.confirm}><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /><span>{action === "approve" ? "已核对整仓数量、单位、账面成本、源账金额与截止日期，确认承接。" : action === "cancel" ? "确认取消草稿并保留原始资料与原因。" : "已核对实物及后续业务，确认追加冲销记录；不会直接删除历史流水。"}</span></label><FieldError message={errorFor("confirm")} />{Object.entries(mutation.fieldErrors).filter(([field]) => !["reason", "businessDate", "confirm"].includes(field)).map(([field, message]) => <FieldError key={field} message={`${field}：${message}`} />)}</fieldset><Footer busy={busy} uncertain={mutation.uncertain} saved={mutation.saved} onClose={() => mutation.close(onClose)} text={ACTION[action]} disabled={!allowed || Boolean(latest.error)} /></form></div></Modal>;
}

function Workspace({ companyId, permissions, targetId, targetRequestKey, onChanged, onOpenInventoryDocument }: Props) {
  const canExport = permissions.includes("inventory.read") && permissions.includes("reports.export");
  const canWrite = permissions.includes("inventory.write"), canApprove = permissions.includes("inventory.approve") && permissions.includes("inventory.adjust"), canReverse = canApprove && permissions.includes("records.correct"), canMigrate = canWrite && permissions.includes("migrations.commit") && permissions.includes("migrations.read");
  const [query, setQuery] = useState(""), [q, setQ] = useState(""), [status, setStatus] = useState(""), [warehouseId, setWarehouseId] = useState(""), [page, setPage] = useState(1), [pageSize, setPageSize] = useState(20), [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<DialogState | null>(null), [success, setSuccess] = useState(""), [refreshWarning, setRefreshWarning] = useState("");
  const list = useResource<Listing>(`/api/inventory/opening?companyId=${companyId}&page=${page}&pageSize=${pageSize}&q=${encodeURIComponent(q)}&status=${status}&warehouseId=${warehouseId}`, reload);
  const data = list.data, options = data?.options ?? EMPTY_OPTIONS, detailId = dialog?.kind === "detail" ? dialog.id : null;
  const detail = useResource<{ opening: Opening }>(detailId ? `/api/inventory/opening?companyId=${companyId}&id=${detailId}` : null, reload), opening = detail.data?.opening ?? (dialog?.kind === "detail" ? dialog.initial : undefined);
  const handledTarget = useRef("");
  const active = useRef(true), savedSequence = useRef(0);
  useEffect(() => { const requests = savedSequence; active.current = true; return () => { active.current = false; requests.current++; }; }, []);
  useEffect(() => {
    if (!targetId || !Number.isSafeInteger(targetId) || targetId < 1) return;
    const request = `${targetId}:${targetRequestKey ?? ""}`; if (handledTarget.current === request) return;
    let active = true; queueMicrotask(() => {
      if (!active) return;
      if (dialog && dialog.kind !== "detail") { setRefreshWarning("已收到其它窗口的期初详情请求；当前表单将保留，关闭或完成后自动打开目标单据。"); return; }
      handledTarget.current = request; setDialog({ kind: "detail", id: targetId });
    }); return () => { active = false; };
  }, [targetId, targetRequestKey, dialog]);
  function saved(result: Mutation) {
    if (!active.current) return;
    const sequence = ++savedSequence.current;
    setSuccess(`${result.opening.openingNumber}：${STATUS[result.opening.status]}${result.replayed ? "（已核对上次请求成功，未重复承接）" : ""}`); setRefreshWarning("");
    setDialog({ kind: "detail", id: result.opening.id, initial: result.opening }); setReload(value => value + 1);
    const refreshFailed = () => { if (active.current && sequence === savedSequence.current) setRefreshWarning("单据操作已成功，但其它模块刷新失败。请刷新查看，不要重复提交。"); };
    try { Promise.resolve(onChanged?.()).catch(refreshFailed); } catch { refreshFailed(); }
  }
  function openDocument(id: number) { if (!onOpenInventoryDocument) return; setDialog(null); onOpenInventoryDocument(id); }
  const columns: TableColumn<Opening>[] = [
    { key: "openingNumber", label: "期初单号", defaultWidth: 190, requiredVisible: true, render: item => <><button type="button" className={styles.link} onClick={() => setDialog({ kind: "detail", id: item.id })}>{item.openingNumber}</button><small>V{item.revision}</small></> },
    { key: "cutoffDate", label: "截止日期", defaultWidth: 130, render: item => item.cutoffDate },
    { key: "warehouse", label: "仓库", defaultWidth: 190, render: item => <>{item.warehouseCode}<small>{item.warehouseName}</small></> },
    { key: "status", label: "状态", defaultWidth: 110, render: item => <State status={item.status} /> },
    { key: "source", label: "来源", defaultWidth: 170, render: item => <>{item.sourceProjectId ? "迁移项目" : "手工录入"}{item.correctsOpeningId && <small>更正原单 #{item.correctsOpeningId}</small>}</> },
    { key: "lineCount", label: "行数", defaultWidth: 80, render: item => item.lineCount },
    { key: "sourceAmount", label: "源账金额", defaultWidth: 170, render: item => productionMoney(item.sourceAmount) },
    { key: "inventoryCostAmount", label: "库存账面成本", defaultWidth: 180, render: item => productionMoney(item.inventoryCostAmount) },
    { key: "actions", label: "操作", defaultWidth: 120, requiredVisible: true, allowFreeze: false, render: item => <button type="button" className="small-btn" onClick={() => setDialog({ kind: "detail", id: item.id })}>查看详情</button> },
  ];
  return <section className={styles.page}><header className={styles.header}><div><h2><Database size={20} />库存期初</h2><small>整仓截止日快照 · 账面成本承接 · 历史来源与更正链保留</small></div><div className={styles.actions}><button type="button" className="secondary-btn" disabled={list.loading} onClick={() => setReload(value => value + 1)}><RefreshCw size={15} />刷新</button>{canMigrate && <button type="button" className="secondary-btn" disabled={!data || list.loading} onClick={() => setDialog({ kind: "migration" })}>从迁移项目生成</button>}{canWrite && <button type="button" className="primary-btn" disabled={!data || list.loading} onClick={() => setDialog({ kind: "create" })}><Plus size={16} />手工期初草稿</button>}</div></header><InventoryOpeningOutputActions companyId={companyId} canExport={canExport} q={q} status={status} warehouseId={warehouseId} disabled={list.loading || Boolean(list.error)} /><Notice>期初只用于尚未开展新系统收发货的仓库。已有正常流水请使用库存校正；审核后，新业务日期必须晚于期初截止日。此处不是货位级 WMS。</Notice>{success && <div className={styles.success} role="status"><CheckCircle2 size={16} />{success}</div>}<ErrorBox error={refreshWarning} /><ErrorBox error={list.error ? `${success ? "此前单据操作已成功；列表刷新失败：" : ""}${list.error}` : ""} /><article className="panel"><form className={styles.toolbar} data-workspace-filter onSubmit={event => { event.preventDefault(); setQ(query.trim()); setPage(1); }}><Search size={16} /><input type="search" maxLength={120} aria-label="搜索期初单" placeholder="期初单号 / 仓库" value={query} onChange={e => setQuery(e.target.value)} /><select aria-label="期初状态" value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}><option value="">全部状态</option>{Object.entries(STATUS).map(([key, value]) => <option key={key} value={key}>{value}</option>)}</select><select aria-label="期初仓库" value={warehouseId} onChange={e => { setWarehouseId(e.target.value); setPage(1); }}><option value="">全部仓库</option>{options.warehouses.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}</select><button className="secondary-btn">查询</button></form><ConfigurableDataTable tableId="inventory-opening.list" customEntityType="opening" tableLabel="库存期初" columns={columns} rows={data?.openings ?? []} rowKey="id" className={styles.table} loading={list.loading} empty={<div className={styles.empty}>暂无匹配的期初单</div>} /><Pager page={data?.page ?? page} size={pageSize} total={data?.total ?? 0} busy={list.loading} onPage={setPage} onSize={value => { setPageSize(value); setPage(1); }} /></article>
    {dialog?.kind === "create" && <CreateForm companyId={companyId} options={options} corrects={dialog.corrects} onClose={() => setDialog(null)} onSaved={saved} />}
    {dialog?.kind === "migration" && <MigrationForm companyId={companyId} initialOptions={options} onClose={() => setDialog(null)} onSaved={saved} />}
    {dialog?.kind === "action" && <ActionForm key={`${dialog.opening.id}:${dialog.action}`} companyId={companyId} initial={dialog.opening} action={dialog.action} onClose={() => setDialog({ kind: "detail", id: dialog.opening.id })} onSaved={saved} />}
    {dialog?.kind === "detail" && <Modal title="库存期初详情" subtitle={opening?.openingNumber} onClose={() => setDialog(null)}><div className={styles.stack}><ErrorBox error={detail.error ? `${dialog.initial ? "操作已成功，最新详情刷新失败；下方保留已返回结果。" : ""}${detail.error}` : ""} />{detail.error && <button type="button" className="secondary-btn" onClick={() => setReload(value => value + 1)}><RefreshCw size={14} />重试读取详情</button>}{detail.loading && !opening && <p className={styles.empty}>正在加载明细…</p>}{opening && <><Summary opening={opening} /><BusinessValues companyId={companyId} entityType="opening" recordId={opening.id} /><InventoryOpeningOutputActions companyId={companyId} canExport={canExport} openingId={opening.id} revision={opening.revision} disabled={detail.loading || Boolean(detail.error)} /><Notice>这是截止日整仓快照，不含货架货位管理。源账金额按原账保留至分，库存精确成本保留数量 × 成本的精度；差额是舍入尾差，不是销售额或利润。</Notice><Lines lines={opening.lines ?? []} /><div className={styles.muted}>来源及核对依据：{opening.reason}{opening.sourceProjectId && <>；迁移项目 {opening.sourceProjectId} · V{opening.sourceProjectRevision}</>}{opening.cancelReason && <p>取消原因：{opening.cancelReason}</p>}{opening.reverseReason && <p>冲销原因：{opening.reverseReason}</p>}</div>{(opening.correctsOpeningId || opening.corrections?.length) ? <div className={styles.chain}><strong>更正链</strong>{opening.correctsOpeningId && <><button className={styles.link} onClick={() => setDialog({ kind: "detail", id: opening.correctsOpeningId! })}>原单 #{opening.correctsOpeningId}</button><ArrowRight size={14} /></>}<span>{opening.openingNumber}</span>{opening.corrections?.map(item => <span key={item.id}><ArrowRight size={12} /> <button className={styles.link} onClick={() => setDialog({ kind: "detail", id: item.id })}>{item.openingNumber} · {STATUS[item.status]}</button></span>)}</div> : null}{opening.status === "draft" && <Notice>草稿明细有误时，先取消，再复制为更正草稿。原始来源及已填明细会保留，不直接覆盖历史。</Notice>}<footer className={styles.footer}>{onOpenInventoryDocument && opening.documentId && <button className="secondary-btn" onClick={() => openDocument(opening.documentId!)}>查看承接库存单据</button>}{onOpenInventoryDocument && opening.reversalDocumentId && <button className="secondary-btn" onClick={() => openDocument(opening.reversalDocumentId!)}>查看冲销库存单据</button>}{opening.status === "draft" && canWrite && <button className="secondary-btn" disabled={detail.loading || Boolean(detail.error)} onClick={() => setDialog({ kind: "action", opening, action: "cancel" })}>取消草稿</button>}{opening.status === "draft" && canApprove && (!opening.sourceProjectId || permissions.includes("migrations.commit")) && <button className="primary-btn" disabled={detail.loading || Boolean(detail.error)} onClick={() => setDialog({ kind: "action", opening, action: "approve" })}>审核承接</button>}{opening.status === "approved" && canReverse && <button className="secondary-btn" disabled={detail.loading || Boolean(detail.error)} onClick={() => setDialog({ kind: "action", opening, action: "reverse" })}>冲销期初</button>}{["cancelled", "reversed"].includes(opening.status) && canWrite && <button className="primary-btn" disabled={detail.loading || Boolean(detail.error)} onClick={() => setDialog({ kind: "create", corrects: opening })}><Copy size={14} />复制为更正草稿</button>}<button className="secondary-btn" data-dialog-dismiss onClick={() => setDialog(null)}>关闭</button></footer></>}</div></Modal>}
  </section>;
}

export default function InventoryOpeningPage(props: Props) { if (!props.permissions.includes("inventory.read")) return <div className="permission-note">当前账号没有查看库存期初的权限。</div>; return <Workspace key={props.companyId} {...props} />; }
