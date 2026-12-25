"use client";

import { useEffect, useRef, useState } from "react";
import type { GrowthProps } from "../../lib/growth-types";
import { conversionBlockedBy, decisions, receiptStates, type CurrentReceipt, type ReceiptChange, type ReceiptDetail, type ReceiptEvent,
  type ReceiptSnapshot, type ReceiptSummary } from "../../lib/quotation-receipts";
import { ReceiptReply, ReceiptView } from "./QuotationReceiptView";
import { notifyWorkspaceFormSaved } from "./GuardedModalLayer";
import styles from "./ReceiptsPanel.module.css";

const endpoint = "/api/growth/receipts";
const actionNames: Record<string, string> = {
  create: "新建", edit: "修改", submit: "提交", return: "退回", approve: "批准", convert: "转单", cancel: "作废",
};
const statusNames: Record<string, string> = {
  draft: "草稿", submitted: "待审核", approved: "已批准", converted: "已转单", cancelled: "已作废",
};
const eventNames = { issue: "生成链接", revoke: "撤销链接", offline: "线下录入", online: "外部回复" };
const message = (error: unknown) => error instanceof Error ? error.message : "请求失败，请重试";
type OwnerProps = Pick<GrowthProps, "currentUserId" | "permissions" | "companyId">;
type DetailProps = OwnerProps & { id: number; expectedRevision?: number; onChanged?: GrowthProps["onChanged"]; onReceiptChanged?: () => void };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", credentials: "same-origin", ...init });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || "暂时无法确认结果，请刷新后核对。");
  return data;
}
function useRead<T>(url: string) {
  const [run, setRun] = useState(0);
  const [result, setResult] = useState<{ url: string; run: number; value?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void api<T>(url, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setResult({ url, run, value });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ url, run, error: message(error) });
    });
    return () => controller.abort();
  }, [url, run]);
  const current = result?.url === url && result?.run === run ? result : undefined;
  return { value: current?.value, error: current?.error, pending: !!url && !current, refresh: () => setRun(n => n + 1) };
}
function Feedback({ pending, error, refresh }: { pending: boolean; error?: string; refresh: () => void }) {
  if (pending) return <p role="status" className={styles.hint}>正在读取…</p>;
  if (error) return <div className={styles.row}><p className={styles.error} role="alert">{error}</p>
    <button type="button" className={styles.secondary} onClick={refresh}>重试</button></div>;
  return null;
}

export function useCurrentReceipt(companyId: number, quote?: { id: number; revision: number }) {
  const result = useRead<CurrentReceipt>(quote ? endpoint + "?companyId=" + companyId + "&id=" + quote.id + "&statusRevision=" + quote.revision : "");
  const value = result.value;
  const valid = !!value && value.revision === quote?.revision && Object.hasOwn(receiptStates, value.state);
  const reason = valid ? conversionBlockedBy(value.state) : "";
  return {
    ...result, value: valid ? value : undefined, blocked: !!quote && (!valid || !!reason), reason,
    error: result.error || (quote && !result.pending && !valid ? "暂时无法核对回执，请刷新后重试。" : ""),
  };
}

export function CurrentReceiptNotice({ receipt }: { receipt: ReturnType<typeof useCurrentReceipt> }) {
  const current = receipt.value;
  if (!current) return <Feedback {...receipt} />;
  const attention = ["decline", "revise", "issued"].includes(current.state);
  return <div className={styles.between} role="status">
    <span className={attention ? styles.error : undefined}>
      <strong>v{current.revision} 回签 · {receiptStates[current.state]}</strong>
      {current.expiresOn && "　截止日 " + current.expiresOn + "（北京时间）"}
      {attention && (current.state === "issued" ? "　" + receipt.reason : "　请另制报价并重新提交审批。")}
      {current.state === "accept" && "　仍需人工核实回复人和成交意向。"}
    </span>
    <button type="button" className={styles.link} onClick={receipt.refresh}>刷新回签</button>
  </div>;
}
function access({ permissions }: OwnerProps) {
  return permissions.includes("quotations.read") && permissions.includes("orders.read");
}
function Compare({ base, versions }: { base: string; versions: ReceiptDetail["versions"] }) {
  const [from, setFrom] = useState(versions[1]?.revision), [to, setTo] = useState(versions[0]?.revision);
  const [open, setOpen] = useState(false);
  const result = useRead<{ changes: ReceiptChange[] }>(open && from !== to ? base + "&from=" + from + "&to=" + to : "");
  if (versions.length < 2) return <p className={styles.hint}>仅有一个版本，暂时无法比较。</p>;
  const choices = versions.map(v => <option key={v.revision} value={v.revision}>v{v.revision} · {actionNames[v.action]}</option>);
  return <section className={styles.stack}>
    <div className={styles.row}>
      <strong>版本比较</strong>
      <select aria-label="对比前版本" value={from} onChange={e => setFrom(Number(e.target.value))}>{choices}</select>
      <span>→</span>
      <select aria-label="对比后版本" value={to} onChange={e => setTo(Number(e.target.value))}>{choices}</select>
      <button type="button" className={styles.secondary} onClick={() => setOpen(!open)} disabled={!open && from === to}>{open ? "收起差异" : "查看差异"}</button>
    </div>
    {from === to && <p className={styles.hint}>请选择两个不同版本。</p>}
    <Feedback {...result} />
    {open && result.value && <>
      <p className={styles.hint}>最近 100 个版本。按商品编码匹配，同编码先匹配相同明细，再按行序比较。仅比较报价内容，不含审批状态和自定义字段。</p>
      {result.value.changes.length ? <div className={styles.scroll}><table><thead><tr>
        <th>位置</th><th>变更项</th><th>v{from}</th><th>v{to}</th></tr></thead>
        <tbody>{result.value.changes.map((c, i) => <tr key={i}>
          <td>{c.item}</td><td>{c.field}</td><td className={styles.text}>{c.before || "—"}</td>
          <td className={styles.text}><strong>{c.after || "—"}</strong></td>
        </tr>)}</tbody></table></div> : <p className={styles.hint}>所比较的报价内容一致。</p>}
    </>}
  </section>;
}
function EventSnapshot({ base, id }: { base: string; id: number }) {
  const result = useRead<{ snapshot: ReceiptSnapshot }>(base + "&event=" + id);
  return <><Feedback {...result} />{result.value && <ReceiptView snapshot={result.value.snapshot} />}</>;
}
function History({ base, detail }: { base: string; detail: ReceiptDetail }) {
  const [selected, setSelected] = useState(0);
  const [stack, setStack] = useState<number[]>([]);
  const page = useRead<Pick<ReceiptDetail, "events" | "hasOlder">>(stack.length ? base + "&before=" + stack.at(-1) : "");
  const data = stack.length ? page.value : detail;
  return <section className={styles.stack}>
    <strong>回签记录 · 北京时间</strong>
    <Feedback {...page} />
    {data && !data.events.length && <p className={styles.hint}>暂无回执或链接。</p>}
    {data?.events.map((e: ReceiptEvent) => <article key={e.id} className={styles.entry}>
      <div className={styles.between}><strong>#{e.id}　v{e.revision} · {eventNames[e.kind]}{e.decision && " · " + decisions[e.decision]}</strong>
        <time dateTime={e.createdAt}>{new Date(e.createdAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</time></div>
      <p>{e.actor}{e.respondent && "　回复人（填报） " + e.respondent}{e.linkId && "　关联链接 #" + e.linkId}
        {e.expiresOn && "　原截止日期 " + e.expiresOn}</p>
      {e.memo && <p className={styles.text}>{e.memo}</p>}
      {e.kind !== "revoke" && <button type="button" className={styles.link} onClick={() => setSelected(selected === e.id ? 0 : e.id)}>
        {selected === e.id ? "收起快照" : "查看当时的报价快照"}</button>}
      {selected === e.id && <EventSnapshot base={base} id={e.id} />}
    </article>)}
    <div className={styles.row}>
      {stack.length > 0 && <button type="button" className={styles.secondary} onClick={() => setStack(stack.slice(0, -1))}>较新记录</button>}
      {data?.hasOlder && <button type="button" className={styles.secondary} onClick={() => setStack([...stack, data.events.at(-1)!.id])}>较早记录</button>}
    </div>
  </section>;
}

function LinkResult({ value, dismiss }: { value: string; dismiss: () => void }) {
  const [feedback, setFeedback] = useState("");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  return <div className={styles.notice}>
    <strong>链接仅显示本次，未自动发送。任何持有者均可查看并回复一次。</strong>
    {local ? <p>当前为本机地址，客户无法从另一台设备打开。请使用已配置的可访问服务，或登记线下回执。</p>
      : <p>仅向指定接收人分享。请先确认对方能通过 HTTPS 访问本服务。</p>}
    <div className={styles.row}>
      <input aria-label="本次回签链接" className={styles.grow} value={value} readOnly onFocus={e => e.target.select()} />
      <button className={styles.secondary} type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(value); setFeedback("已复制"); }
        catch { setFeedback("请选中链接后手动复制"); }
      }}>复制链接</button>
      <button className={styles.secondary} type="button" onClick={dismiss}>隐藏</button>
      <span role="status">{feedback}</span>
    </div>
  </div>;
}

type Change = { action: "revoke" | "issue" | "offline" } & Record<string, unknown>;
function Actions({ detail: d, currentUserId, permissions, busy, save }: {
  detail: ReceiptDetail; currentUserId: number; permissions: string[]; busy: boolean; save: (input: Change) => void;
}) {
  const [mode, setMode] = useState<"offline" | "issue" | "">("");
  const [notes, setNotes] = useState(false), [reason, setReason] = useState("");
  const [expiresOn, setExpiry] = useState(d.deadline);
  const writable = permissions.includes("orders.write") && (currentUserId === d.ownerId || permissions.includes("records.correct"));
  const canIssue = permissions.includes("reports.export");
  if (d.state === "invalid") return <p className={styles.hint}>报价已过期、作废或转单。旧链接及历史回复均不能继续使用。</p>;
  if (d.state === "unavailable") return <p className={styles.hint}>仅已批准且在有效期内的当前报价可发起回签。</p>;
  if (d.state in decisions) return <p className={styles.hint}>本版本已有回执。请核实回复身份及内容后再决定下一步。未自动转单。</p>;
  if (!writable) return <p className={styles.hint}>仅有订单写入权限的制单人或管理员可以办理回签。</p>;
  if (d.state === "issued") return <div className={styles.stack}>
    <p>等待客户回复，截止 {d.expiresOn} 当日结束（北京时间）。重新生成或改为线下登记前，请先撤销链接。</p>
    <div className={styles.row}>
      <input className={styles.grow} aria-label="撤销原因" placeholder="撤销原因" maxLength={500} value={reason} disabled={busy} onChange={e => setReason(e.target.value)} />
      <button className={styles.secondary} type="button" disabled={busy || !reason.trim()} onClick={() => save({ action: "revoke", reason })}>撤销链接</button>
    </div>
  </div>;
  const preview = notes ? d.snapshot : { ...d.snapshot, notes: "", lines: d.snapshot.lines.map(l => ({ ...l, notes: "" })) };
  return <div className={styles.stack}>
    <div className={styles.row}>
      {canIssue && <button type="button" disabled={busy} className={mode === "issue" ? styles.primary : styles.secondary}
        onClick={() => { setMode("issue"); setNotes(false); }}>发起链接回签</button>}
      <button type="button" disabled={busy} className={mode === "offline" ? styles.primary : styles.secondary}
        onClick={() => { setMode("offline"); setNotes(false); }}>登记线下回执</button>
      {!canIssue && <span className={styles.hint}>外部链接需要报表导出权限。</span>}
    </div>
    {mode && <>
      <label className={styles.choice}><input type="checkbox" checked={notes} disabled={busy} onChange={e => setNotes(e.target.checked)} />
        包含整单及全部明细备注（请逐项核对，勿泄露内部信息）</label>
      <strong>{mode === "issue" ? "客户可见内容预览" : "线下回执对应内容"}</strong>
      <ReceiptView snapshot={preview} />
      {mode === "issue" ? <div className={styles.stack}>
        <p className={styles.hint}>链接最长有效 30 天，截止日按北京时间计算。请核对预览后生成。系统不会发送消息，也不会核验接收人身份。</p>
        <div className={styles.row}>
          <label>回复截止日 <input type="date" value={expiresOn} min={d.today} max={d.deadline} disabled={busy}
            onChange={e => setExpiry(e.target.value)} /></label>
          <button type="button" className={styles.primary} disabled={busy || expiresOn < d.today || expiresOn > d.deadline}
            onClick={() => save({ action: "issue", expiresOn, shareNotes: notes })}>{busy ? "生成中…" : "确认生成链接"}</button>
        </div>
      </div> : <ReceiptReply offline busy={busy} onSubmit={input => save({ action: "offline", shareNotes: notes, ...input })} />}
    </>}
  </div>;
}

function Detail({ companyId, id, permissions, currentUserId, expectedRevision, onChanged, onReceiptChanged }: DetailProps) {
  const base = endpoint + "?companyId=" + companyId + "&id=" + id;
  const result = useRead<ReceiptDetail>(base);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [link, setLink] = useState<{ eventId: number; value: string } | null>(null);
  const [notice, setNotice] = useState("");
  const operation = useRef<AbortController | null>(null);
  const section = useRef<HTMLElement>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const d = result.value;
  async function save(input: Change) {
    if (operation.current || !d) return;
    const controller = new AbortController();
    operation.current = controller;
    setError(""); setNotice(""); setBusy(true);
    try {
      const saved = await api<{ eventId: number; token?: string }>(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ companyId, id, revision: d.revision, lastId: d.lastId, ...input }),
      });
      if (controller.signal.aborted) return;
      if (!saved.eventId || (input.action === "issue" && !saved.token)) throw new Error("保存结果不完整，请刷新后核对。");
      const form = section.current?.querySelector("form");
      if (form) notifyWorkspaceFormSaved(form);
      setLink(saved.token ? { eventId: saved.eventId, value: location.origin + "/receipt#" + saved.token } : null);
      setNotice(input.action === "offline" ? "已登记线下回执。" : input.action === "revoke" ? "链接已撤销。" : "回签链接已生成。");
      result.refresh();
      onReceiptChanged?.();
      void Promise.resolve().then(() => onChanged?.()).catch(() => { if (!controller.signal.aborted) setError("回签已保存，工作台刷新失败。"); });
    } catch (e) {
      if (!controller.signal.aborted) setError(message(e));
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <section ref={section} className={styles.box}>
    <div className={styles.between}>
      <strong>{d ? d.quoteNumber + " · v" + d.revision + " · " + receiptStates[d.state] : "报价回签"}</strong>
      <button type="button" disabled={result.pending || busy} className={styles.secondary}
        onClick={() => { setNotice(""); setError(""); result.refresh(); onReceiptChanged?.(); }}>刷新回执</button>
    </div>
    <Feedback {...result} />
    {notice && <p role="status" className={styles.success}>{notice}</p>}
    {d && <>
      <div className={styles.row}>
        <span>{d.customerName}</span><span>{statusNames[d.status]}</span>
        <span>有效期至 {d.validUntil}</span><strong>¥{d.snapshot.amountIncludingTax}</strong>
      </div>
      {link && d.lastId === link.eventId && d.state === "issued" && <LinkResult value={link.value} dismiss={() => setLink(null)} />}
      {expectedRevision && d.revision !== expectedRevision ? <p className={styles.error}>报价已改版，请重新打开报价详情。</p>
        : <Actions key={d.revision + "-" + d.lastId} detail={d} currentUserId={currentUserId} permissions={permissions} busy={busy} save={save} />}
      {error && <p className={styles.error} role="alert">{error}</p>}
      <Compare base={base} versions={d.versions} />
      <History base={base} detail={d} />
    </>}
  </section>;
}

export function QuotationReceipts(props: DetailProps) {
  const [visible, setVisible] = useState(false);
  if (!access(props)) return null;
  return <div className={styles.stack}>
    <div><button className={styles.secondary} type="button" aria-expanded={visible} onClick={() => setVisible(!visible)}>
      {visible ? "收起回签与版本比较" : "报价回签与版本比较"}</button></div>
    {visible && <Detail key={[props.companyId, props.currentUserId, props.permissions.join(), props.id, props.expectedRevision].join("-")} {...props} />}
  </div>;
}

function Workspace(props: GrowthProps) {
  const [id, setId] = useState(props.targetId), [page, setPage] = useState(1);
  const [q, setQ] = useState(""), [query, setQuery] = useState("");
  const result = useRead<{ rows: ReceiptSummary[]; hasMore: boolean }>(id ? "" :
    endpoint + "?" + new URLSearchParams({ companyId: String(props.companyId), page: String(page), q: query }));
  if (id) return <div className={styles.stack}>
    <div className={styles.row}>
      <button type="button" className={styles.secondary} onClick={() => { setId(undefined); result.refresh(); }}>返回报价列表</button>
      {props.onOpen && <button type="button" className={styles.link} onClick={() => props.onOpen?.("quotation", id)}>打开原报价</button>}
    </div>
    <Detail key={id} {...props} id={id} />
  </div>;
  return <div className={styles.stack}>
    <form data-workspace-filter className={styles.row} onSubmit={e => {
      e.preventDefault(); setPage(1); setQuery(q.trim()); result.refresh();
    }}>
      <input className={styles.grow} aria-label="搜索报价单号或客户" type="search" maxLength={120} placeholder="搜索报价单号或客户" value={q} onChange={e => setQ(e.target.value)} />
      <button className={styles.primary} type="submit">搜索</button>
      <button className={styles.secondary} type="button" disabled={result.pending} onClick={result.refresh}>刷新</button>
    </form>
    <Feedback {...result} />
    {result.value && <>
      <p className={styles.hint}>有效的已批准报价排在前面。选择报价可查看回签、登记线下回复和比较版本。</p>
      {result.value.rows.length ? <div className={styles.scroll}><table><thead><tr>
        <th>报价单号</th><th>客户</th><th>状态</th><th>有效期</th><th>当前版本回签</th></tr></thead>
        <tbody>{result.value.rows.map(row => <tr key={row.id}>
          <td><button type="button" className={styles.link} onClick={() => setId(row.id)}>{row.quoteNumber} · v{row.revision}</button></td>
          <td>{row.customerName}</td><td>{statusNames[row.status]}</td><td>{row.validUntil}</td>
          <td><strong>{receiptStates[row.state]}</strong>{row.state === "issued" && " · 至 " + row.expiresOn}</td>
        </tr>)}</tbody></table></div> : <p className={styles.hint}>暂无符合条件的报价。</p>}
      <div className={styles.row}>
        <button type="button" className={styles.secondary} disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</button>
        <span>第 {page} 页</span>
        <button type="button" className={styles.secondary} disabled={!result.value.hasMore} onClick={() => setPage(page + 1)}>下一页</button>
      </div>
    </>}
  </div>;
}

export default function ReceiptsPanel(props: GrowthProps) {
  if (!access(props)) return <p className={styles.hint}>需要报价和订单查看权限。</p>;
  return <Workspace key={[props.companyId, props.currentUserId, props.permissions.join(), props.targetId].join("-")} {...props} />;
}
