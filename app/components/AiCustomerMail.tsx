"use client";

import { useEffect, useRef, useState } from "react";
import { Mail, RefreshCw, Send } from "lucide-react";
import type { AiMailDraft, AiMailOptions } from "../../lib/ai-assistant-types";
import styles from "./AiCustomerMail.module.css";

type Props = { companyId: number; taskId: string; initial: AiMailDraft; onChanged: (value: AiMailDraft) => void };
type Reply = { mail: AiMailDraft; options?: AiMailOptions; replayed?: boolean };
type Action = "load" | "refresh" | "search" | "select" | "save" | "send";
type Choice = { customerId: number; contactId: number; recipient: string };
const empty: Choice = { customerId: 0, contactId: 0, recipient: "" };
const titles = { draft: "邮件草稿", sending: "正在发送", sent: "已发送", failed: "发送失败", unknown: "发送结果待核对" };
const validEmail = (text: string) => /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(text);

async function read(response: Response): Promise<Reply> {
  if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "邮件操作未完成");
  if (!data.mail || !Object.hasOwn(titles, data.mail.status) || !Number.isSafeInteger(data.mail.revision)) {
    throw new Error("未收到有效邮件状态");
  }
  return data;
}

// Never infer recipients from ordering, similar names or unverified free-form text.
// A previously reviewed email must still belong to that exact CRM contact.
function resolveChoice(options: AiMailOptions, previous?: Partial<Choice>): Choice {
  const customerId = previous?.customerId || options.customerId;
  if (!customerId || !options.customers.some(item => item.id === customerId)) return empty;
  const contactId = previous?.contactId ?? options.contactId;
  const contact = options.contacts.find(item => item.customerId === customerId && item.id === contactId);
  if (!contact || !validEmail(contact.email) || (previous?.recipient && previous.recipient !== contact.email)) {
    return { ...empty, customerId };
  }
  return { customerId, contactId: contact.id, recipient: contact.email };
}

function MailEditor({ companyId, taskId, initial, onChanged }: Props) {
  const url = "/api/assistant/email?companyId=" + companyId + "&taskId=" + taskId;
  const [mail, setMail] = useState(initial);
  const [options, setOptions] = useState<AiMailOptions | null>(null);
  const [choice, setChoice] = useState<Choice>(empty);
  const [query, setQuery] = useState(initial.query);
  const [subject, setSubject] = useState(initial.subject), [content, setContent] = useState(initial.content);
  const [dirty, setDirty] = useState(false), [discard, setDiscard] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [notice, setNotice] = useState(""), [error, setError] = useState("");
  const [busy, setBusy] = useState<Action | null>(initial.status === "draft" ? "load" : null);
  const flight = useRef<AbortController | null>(null);
  const initialDraft = initial.status === "draft";

  function adopt(next: AiMailDraft, list?: AiMailOptions, allowSuggestion = true) {
    if (next.status === "draft" && !list) throw new Error("通讯录未加载，请刷新");
    const picked = !list || (!allowSuggestion && !next.customerId) ? empty
      : resolveChoice(list, allowSuggestion ? next : { ...next, contactId: next.contactId ?? 0 });
    setMail(next); setOptions(list ?? null); setChoice(picked);
    setQuery(next.query); setSubject(next.subject); setContent(next.content);
    setDirty(false); setDiscard(false); setBlocked(false);
    if (list && next.contactId && !picked.contactId) setNotice("原收件人已变更或不可用，请重新核对联系人。");
  }

  useEffect(() => {
    if (!initialDraft) return () => flight.current?.abort();
    const controller = new AbortController();
    flight.current = controller;
    fetch(url, { cache: "no-store", signal: controller.signal }).then(read).then(result => {
      if (!controller.signal.aborted) adopt(result.mail, result.options);
    }).catch(reason => {
      if (!controller.signal.aborted) { setError(reason instanceof Error ? reason.message : "加载邮件失败"); setBlocked(true); }
    }).finally(() => {
      if (flight.current === controller && !controller.signal.aborted) { flight.current = null; setBusy(null); }
    });
    return () => { flight.current?.abort(); };
  }, [url, initialDraft]);

  const shown = initial.status !== "draft" && initial.revision > mail.revision ? initial : mail;
  const sender = options?.sender;
  const customer = options?.customers.find(item => item.id === choice.customerId);
  const contacts = (options?.contacts ?? []).filter(item => item.customerId === customer?.id && validEmail(item.email));
  const contact = contacts.find(item => item.id === choice.contactId && item.email === choice.recipient);
  const invalid = !subject.trim() || !content.trim() || /[\r\n]/.test(subject) || subject.length > 200 || content.length > 4000;
  const canSend = !!(sender?.ready && sender.from && customer && contact && !invalid);
  const disabled = !!busy || blocked || !options;
  const editing = dirty || busy === "send" || busy === "save";

  function edit() { setDirty(true); setDiscard(false); setNotice(""); }
  function changeQuery(text: string) {
    edit(); setQuery(text); setChoice(empty);
    if (options) setOptions({ ...options, customers: [], contacts: [], customerId: undefined, contactId: undefined, truncated: false });
  }

  async function perform(action: Exclude<Action, "load">, selected?: number) {
    if (flight.current || busy || (action !== "refresh" && (disabled || shown.status !== "draft"))) return;
    if (action === "send" && !canSend) return;
    const controller = new AbortController();
    const { signal } = controller;
    flight.current = controller;
    setBusy(action); setError(""); setNotice(""); setDiscard(false);
    try {
      const posting = action === "save" || action === "send";
      const params = new URLSearchParams();
      if (!posting && shown.status === "draft" && (action !== "refresh" || dirty)) {
        params.set("q", query.trim());
        const id = selected || (action === "refresh" ? choice.customerId : 0);
        if (id) params.set("customerId", String(id));
      }
      const response = posting
        ? await fetch("/api/assistant/email", {
          method: "POST", signal, headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            companyId, taskId, action, revision: mail.revision, customerId: customer?.id ?? null, contactId: contact?.id ?? null,
            subject, content, query: query.trim(), recipient: contact?.email ?? "", senderRevision: sender?.revision ?? 0,
          }),
        })
        : await fetch(url + "&" + params, { cache: "no-store", signal });
      const result = await read(response);
      if (signal.aborted) return;
      const next = result.mail;
      if (next.status !== "draft") {
        adopt(next); onChanged(next); return;
      }
      if (shown.status !== "draft" || action === "send") throw new Error("未能确认发送状态");
      if (action === "save") {
        adopt(next, options ?? undefined, false); onChanged(next); setNotice("邮件草稿已保存，尚未发送。"); return;
      }
      const list = result.options;
      if (!list) throw new Error("未收到通讯录");
      if (next.revision !== mail.revision) {
        if (action !== "refresh" || dirty) {
          throw new Error("草稿版本已变化，已保留本地内容。请先复制需保留的文字，再放弃修改并刷新");
        }
        adopt(next, list); onChanged(next); return;
      }
      setOptions(list); setBlocked(false);
      // Lookup and refresh must not overwrite the user's subject or body.
      if (action === "refresh") {
        const picked = resolveChoice(list, choice.customerId ? choice : dirty ? { contactId: 0 } : mail);
        setChoice(picked);
        if (choice.contactId && !picked.contactId) setNotice("联系人或邮箱已变化，请重新选择并核对。");
        else setNotice(dirty ? "已刷新通讯录，保留了本地编辑。" : "已刷新邮件状态和通讯录。");
      } else {
        const picked = resolveChoice(list, selected ? { customerId: selected, contactId: 0 } : undefined);
        setChoice(picked); setDirty(true);
        if (action === "select") setNotice("已保留标题和正文，请重新核对称呼、金额及收件人。");
        else if (!list.customers.length) setNotice("未找到客户，请改用客户编码或名称搜索。");
      }
    } catch (reason) {
      if (signal.aborted) return;
      setBlocked(true);
      setError((reason instanceof Error ? reason.message : "邮件请求中断") + "。请先刷新核对状态，避免重复发送。");
    } finally {
      if (flight.current === controller && !signal.aborted) { flight.current = null; setBusy(null); }
    }
  }

  if (shown.status !== "draft") return <section className={styles.card} data-draft-dirty="false" data-draft-id={taskId} aria-label="邮件回执">
    <div className={styles.heading}><Mail size={17} /><strong>客户邮件 · {titles[shown.status]}</strong>
      {shown.status === "sending" && <button type="button" disabled={!!busy} onClick={() => void perform("refresh")}>刷新发送状态</button>}
    </div>
    <p>{shown.subject}</p>
    <div>收件人　{shown.contactName} {shown.recipient || "请查看回执"}</div>
    <div className={shown.status === "sent" ? styles.done : styles.warning} role="status">
      {shown.receipt || (shown.status === "sent" ? "邮件已交给发件服务。" : "请核对发件记录，避免重复发送。")}
    </div>
    {error && <div className={styles.error} role="alert">{error}</div>}
  </section>;

  return <section className={styles.card} data-draft-dirty={editing ? "true" : "false"} data-draft-id={taskId} aria-label="客户邮件草稿" aria-busy={!!busy}>
    <div className={styles.heading}>
      <Mail size={17} /><strong>客户邮件 · 待核对</strong>
      <button type="button" disabled={!!busy} onClick={() => void perform("refresh")}><RefreshCw size={13} />刷新</button>
    </div>
    <div className={styles.sender}>共享发件邮箱　{sender?.from || (busy === "load" ? "读取中…" : "未配置")}</div>
    {sender && !sender.ready && <div className={styles.warning}>{sender.reason || "共享邮箱尚未就绪。"}目前只能保存草稿。</div>}
    <fieldset disabled={!!busy || !options}>
      <div className={styles.search}>
        <label>客户名称或编码
          <input aria-label="搜索邮件客户" disabled={blocked} maxLength={120} value={query} onChange={event => changeQuery(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void perform("search"); } }} />
        </label>
        <button type="button" disabled={blocked} onClick={() => void perform("search")}>搜索客户</button>
      </div>
      <label>客户
        <select aria-label="邮件客户" disabled={blocked} value={customer?.id ?? ""} onChange={event => {
          const id = Number(event.target.value);
          edit(); setChoice(empty);
          if (id) void perform("select", id);
        }}>
          <option value="">请选择客户，重名时请核对编码</option>
          {options?.customers.map(item => <option value={item.id} key={item.id}>{item.code} · {item.name}</option>)}
        </select>
      </label>
      {options?.truncated && <small>仅展示前 40 位客户，可输入完整客户编码缩小范围。</small>}
      <label>收件人
        <select aria-label="邮件收件人" value={contact?.id ?? ""} disabled={blocked || !customer || !contacts.length} onChange={event => {
          const person = contacts.find(item => item.id === Number(event.target.value));
          edit(); setChoice({ ...choice, contactId: person?.id ?? 0, recipient: person?.email ?? "" });
        }}>
          <option value="">{customer ? "请选择通讯录中的联系人" : "请先选择客户"}</option>
          {contacts.map(item => <option key={item.id} value={item.id}>{item.name} · {item.email}</option>)}
        </select>
      </label>
      {customer && !contacts.length && <small>该客户没有可用的收件邮箱。请在客户关系的联系人里补充邮箱后刷新。</small>}
      {mail.contactName && !contact && <small>原收件人提示 · {mail.contactName}，请核对后再选择。</small>}
      <label><span>主题 <small>{subject.length}/200</small></span>
        <input aria-label="邮件主题" readOnly={blocked} value={subject} maxLength={200} onChange={event => { edit(); setSubject(event.target.value); }} />
      </label>
      <label><span>正文 <small>{content.length}/4000</small></span>
        <textarea aria-label="邮件正文" readOnly={blocked} rows={7} maxLength={4000} value={content} onChange={event => { edit(); setContent(event.target.value); }} />
      </label>
    </fieldset>
    {notice && <div role="status" className={styles.hint}>{notice}</div>}
    {error && <div className={styles.error} role="alert">{error}</div>}
    {customer && contact && <div className={styles.review}>
      <strong>{customer.code} · {customer.name}</strong>
      <div>将发给 {contact.name}　{contact.email}</div>
    </div>}
    {!busy && !blocked && !canSend && <div className={styles.hint}>
      {!customer || !contact ? "请核对客户和收件邮箱。" : invalid ? "请填写有效主题和正文。" : "请先启用共享邮箱。"}
    </div>}
    <div className={styles.actions}>
      <button type="button" disabled={disabled} onClick={() => void perform("save")}>{busy === "save" ? "正在保存…" : "保存草稿"}</button>
      {dirty && <button type="button" disabled={!!busy} onClick={() => setDiscard(!discard)}>{discard ? "保留编辑" : "放弃修改"}</button>}
      <button type="button" className={styles.primary} disabled={disabled || !canSend} onClick={() => void perform("send")}>
        <Send size={13} />{busy === "send" ? "正在发送…" : "确认发送邮件"}
      </button>
    </div>
    {dirty && discard && <div className={styles.warning}>
      将丢弃尚未保存的修改。
      <button type="button" disabled={!!busy} onClick={() => {
        adopt(mail, options ?? undefined, false); setBlocked(true); setNotice("未保存的编辑已放弃，请刷新核对最新草稿。");
      }}>确认放弃修改</button>
    </div>}
  </section>;
}

export default function AiCustomerMail(props: Props) {
  return <MailEditor key={props.companyId + ":" + props.taskId} {...props} />;
}
