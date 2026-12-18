"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import GuardedModalLayer, { notifyWorkspaceFormSaved } from "./GuardedModalLayer";
import { businessToday, isStrictCalendarDate } from "../../lib/business-date";
import { settlementMoney } from "../../lib/settlement-input";

type Entry = { id: number; billId: number; billNumber: string; cutoffDate: string; outstandingAmount: string; remainingAmount: string; sourceReference: string; reason: string; status: string; createdBy: string; createdAt: string; voidReason: string };
type Opening = { orderId: number; migrationMode: string; revision: number; entries: Entry[] };
type Props = { companyId: number; orderId: number; orderDate: string; migrationMode: string; canRead: boolean; canWrite: boolean; onChanged: () => Promise<void> };

export default function OrderOpeningPanel({ companyId, orderId, orderDate, migrationMode, canRead, canWrite, onChanged }: Props) {
  const [open, setOpen] = useState(false), [data, setData] = useState<Opening | null>(null), [loading, setLoading] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState(""), [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [reload, setReload] = useState(0);
  const [cutoff, setCutoff] = useState(businessToday()), [amount, setAmount] = useState(""), [sourceReference, setSourceReference] = useState(""), [reason, setReason] = useState("");
  const lock = useRef(false), request = useRef({ signature: "", id: "" });
  const current = data?.entries.find(x => x.status === "active");
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    void fetch(`/api/orders/${orderId}/opening?companyId=${companyId}`, { credentials: "include", cache: "no-store", signal: abort.signal })
      .then(async r => { const body = await r.json(); if (!r.ok) throw new Error(body.error || "期初往来读取失败"); if (!abort.signal.aborted) setData(body); })
      .catch(e => { if (!abort.signal.aborted) setError(e instanceof Error ? e.message : "读取失败"); })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [open, orderId, companyId, reload]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); event.stopPropagation();
    if (lock.current || !data || !canWrite) return;
    const form = event.currentTarget, next: Record<string, string> = {};
    if (reason.trim().length < 4) next.reason = "请填写至少4个字的核对或更正原因";
    if (!current) {
      if (!isStrictCalendarDate(cutoff) || cutoff < orderDate || cutoff > businessToday()) next.cutoff = "截止日期须在订单日期与今天之间";
      if (!sourceReference.trim()) next.sourceReference = "请填写对账单号、原系统余额记录等依据";
      try { settlementMoney(amount); } catch (e) { next.amount = e instanceof Error ? e.message : "请输入有效未结金额"; }
    }
    setErrors(next); if (Object.keys(next).length) return;
    const payload = { companyId, revision: data.revision, action: current ? "void" : "initialize", reason: reason.trim(),
      ...(current ? { openingId: current.id } : { cutoffDate: cutoff, outstandingAmount: amount.trim(), sourceReference: sourceReference.trim() }) };
    const signature = JSON.stringify(payload);
    if (request.current.signature !== signature) request.current = { signature, id: crypto.randomUUID() };
    lock.current = true; setBusy(true); setError("");
    let saved = false;
    try {
      const response = await fetch(`/api/orders/${orderId}/opening`, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, requestId: request.current.id }), signal: AbortSignal.timeout(45000) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "期初处理失败");
      saved = true;
      notifyWorkspaceFormSaved(form); setOpen(false); setData(result); setMessage(current ? "期初已撤销，历史记录保留。" : "期初余额已保存，可在应收账单中登记后续实际收款。请勿重复建立。" );
      await onChanged();
    } catch (e) { setError(saved ? "期初处理已成功，但页面刷新失败。请关闭订单后重新打开核对，不要重复提交。" : e instanceof Error ? e.message : "操作失败，请重试核对"); }
    finally { lock.current = false; setBusy(false); }
  }
  if (migrationMode === "live") return null;
  const fieldError = (key: string) => errors[key] && <small className="form-error" role="alert">{errors[key]}</small>;
  return <>
    {!open && message && <p role="status">{message}</p>}{!open && error && <p className="form-error" role="alert">{error}</p>}
    <div className="validation-box"><div><strong>{migrationMode === "opening_outstanding" ? "历史订单 · 已承接期初未结往来" : "历史订单 · 仅归档"}</strong><span>原日期、原回款和开票状态作为来源快照保留；不会重复发货或开票。期初余额及后续实际收款在应收账单中单独跟踪。</span></div>
      {canRead && <button type="button" className="icon-text-btn" data-dialog-navigation onClick={() => { setLoading(true); setError(""); setErrors({}); setData(null); setReason(""); setOpen(true); }}>期初往来 / 更正记录</button>}</div>
    {open && <GuardedModalLayer onClose={() => setOpen(false)} busy={busy} className="modal-layer" role="dialog" aria-modal="true" aria-label="历史订单期初往来">
      <button className="modal-backdrop" type="button" aria-label="关闭期初往来" disabled={busy} data-dialog-dismiss onClick={() => setOpen(false)} />
      <form className="modal-card modal-wide" noValidate onSubmit={save}>
        <div className="panel-title"><h2>历史订单期初往来</h2><button type="button" className="icon-only" data-dialog-dismiss disabled={busy} aria-label="关闭期初往来" onClick={() => setOpen(false)}><X size={18} /></button></div>
        {loading && <p role="status">正在核对往来记录…</p>}{error && <div role="alert"><p className="form-error">{error}</p><button type="button" className="small-btn" disabled={busy || loading} onClick={() => { setError(""); setLoading(true); setReload(value => value + 1); }}>重新核对记录（保留输入）</button></div>}
        {data && <>
          <p>只承接切换时尚未结清的余额，不重记历史营业额，不补造旧收款流水。零余额订单不需要建立期初。</p>
          {current && <div className="detail-summary"><span><small>期初应收账单</small><strong>{current.billNumber}</strong></span><span><small>截止日期</small><strong>{current.cutoffDate}</strong></span><span><small>原期初金额</small><strong>¥{current.outstandingAmount}</strong></span><span><small>当前未结</small><strong>¥{current.remainingAmount}</strong></span></div>}
          {canWrite && <fieldset className="settings-fieldset" disabled={busy}>
            <div className="form-grid">
              {!current && <><label><span>期初截止日期 *</span><input type="date" min={orderDate} max={businessToday()} value={cutoff} onChange={e => setCutoff(e.target.value)} aria-invalid={!!errors.cutoff} />{fieldError("cutoff")}</label>
                <label><span>核对后的未结金额 *</span><input inputMode="decimal" maxLength={17} value={amount} onChange={e => setAmount(e.target.value)} aria-invalid={!!errors.amount} />{fieldError("amount")}</label>
                <label className="wide"><span>对账依据 *</span><input maxLength={200} value={sourceReference} onChange={e => setSourceReference(e.target.value)} aria-invalid={!!errors.sourceReference} placeholder="原系统对账单号 / 截止日余额记录" />{fieldError("sourceReference")}</label></>}
              <label className="wide"><span>{current ? "撤销更正原因" : "核对说明"} *</span><textarea rows={2} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} aria-invalid={!!errors.reason} />{fieldError("reason")}</label>
            </div>
            {current && <p>如期初录错，可在实际收付款净额为零时撤销，再录入正确余额。原快照和所有收付、冲销记录保留。</p>}
            <div className="review-actions"><button className={current ? "danger-btn" : "primary-btn"} disabled={busy || loading}>{busy ? "正在处理…" : current ? "撤销本次期初，保留记录" : "确认余额并建立应收"}</button></div>
          </fieldset>}
          <h3>期初核对历史</h3>{!data.entries.length ? <p className="muted">尚未建立期初。原单继续保留在历史报表中。</p> : data.entries.map(x => <details key={x.id}><summary>{x.cutoffDate} · ¥{x.outstandingAmount} · {x.status === "active" ? "有效" : "已撤销"} · {x.createdBy}</summary><p>{x.sourceReference}</p><p>{x.reason}</p>{x.voidReason && <p>撤销原因：{x.voidReason}</p>}<small>{x.billNumber} · {x.createdAt}</small></details>)}
        </>}
        <div className="review-actions"><button type="button" className="secondary-btn" disabled={busy} data-dialog-dismiss onClick={() => setOpen(false)}>关闭</button></div>
      </form>
    </GuardedModalLayer>}
  </>;
}
