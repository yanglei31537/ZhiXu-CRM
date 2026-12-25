"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, CheckCheck, ChevronLeft, ChevronRight, Inbox, Mail, MailOpen, Paperclip, RefreshCw, Reply, Search, ShieldAlert, Sparkles, X } from "lucide-react";
import { BUSINESS_TIME_ZONE } from "../../lib/business-date";
import ModalLayer from "./ModalLayer";
import styles from "./CustomerInbox.module.css";

type Props = {
  companyId: number;
  permissions: readonly string[];
  onCase?: (messageId: number) => void;
  onReply?: (draft: { id: number; code: string; contact: string; subject: string }) => void;
};
type Stats = { unreadCount: number; enabled: boolean; lastSyncAt: string | null };
type Message = {
  id: number; customerId: number; customer: string; code: string; contact: string; from: string;
  subject: string; text: string; receivedAt: string; attachments: number; truncated: boolean; read: boolean; summary: string;
};
type Page = Stats & { items: Message[]; total: number };
type Filter = { q: string; unread: boolean; page: number };
const pageSize = 20;
const compactDate = new Intl.DateTimeFormat("zh-CN", {
  timeZone: BUSINESS_TIME_ZONE, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const fullDate = new Intl.DateTimeFormat("zh-CN", {
  timeZone: BUSINESS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
function dateLabel(value: string, full = false) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间待核对" : (full ? fullDate : compactDate).format(date);
}

class InboxError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function request<T>(url: string, signal: AbortSignal, body?: object): Promise<T> {
  const response = await fetch(url, {
    cache: "no-store", credentials: "include", signal,
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
  const data = response.status === 204 ? {} : await response.json();
  if (!response.ok) throw new InboxError(data.error || "来信操作未完成", response.status);
  return data;
}

function InboxDialog({ companyId, permissions, onCase, onReply, stats, onStats, close }: Props & {
  stats: Stats | null; onStats: (value: Stats) => void; close: () => void;
}) {
  const url = "/api/customer-inbox?companyId=" + companyId;
  const [data, setData] = useState<Page | null>(null);
  const [filter, setFilter] = useState<Filter>({ q: "", unread: false, page: 1 });
  const [query, setQuery] = useState(""), [activeId, setActiveId] = useState(0);
  const [detail, setDetail] = useState(false), [loading, setLoading] = useState(true);
  const [operation, setOperation] = useState<"read" | "sync" | null>(null);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const action = useRef<AbortController | null>(null);
  const canSync = permissions.includes("services.write");
  const canReply = permissions.includes("email.send") && !!onReply;
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / pageSize));
  const selected = data?.items.find(item => item.id === activeId) ?? data?.items[0];
  const busy = loading || !!operation;

  useEffect(() => () => action.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ q: filter.q, unread: filter.unread ? "1" : "0", page: String(filter.page) });
    request<Page>(url + "&" + params, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      onStats(result);
      const pages = Math.max(1, Math.ceil(result.total / pageSize));
      if (filter.page > pages) { setFilter({ ...filter, page: pages }); return; }
      setData(result); setLoading(false);
      if (!result.items.length) setDetail(false);
    }).catch(reason => {
      if (controller.signal.aborted) return;
      setData(null); setDetail(false); setLoading(false);
      setError(reason instanceof Error ? reason.message : "读取来信失败，请刷新重试。");
    });
    return () => controller.abort();
  }, [filter, onStats, url]);

  function reload(next: Filter, keepSelection = false, message = "") {
    setError(""); setNotice(message); setLoading(true);
    if (!keepSelection) { setDetail(false); setActiveId(0); setData(null); }
    setFilter({ ...next });
  }

  async function update(kind: "read" | "sync") {
    if (busy || action.current || (kind === "read" && (!selected || selected.read))
      || (kind === "sync" && (!canSync || !stats?.enabled))) return;
    const controller = new AbortController(); action.current = controller;
    setOperation(kind); setNotice(""); setError("");
    try {
      const result = await request<{ received?: number; skipped?: number; warning?: string }>(
        url, controller.signal, { companyId, action: kind, ...(kind === "read" ? { id: selected!.id } : {}) });
      if (controller.signal.aborted) return;
      if (kind === "sync") {
        const message = Number.isSafeInteger(result?.received)
          ? "已同步 " + result.received + " 封来信" + (result.skipped ? "，跳过 " + result.skipped + " 封" : "") + "。"
          : "已请求同步，请核对最近同步时间。";
        reload({ ...filter, page: 1 }, false, message + (result?.warning || ""));
      }
      else reload(filter, !filter.unread, "已在智序内标记已读，原邮箱状态不变。");
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof InboxError && [401, 403].includes(reason.status)) { setData(null); setDetail(false); }
      setError(reason instanceof Error ? reason.message : "操作中断，请刷新后核对结果。");
    } finally {
      if (!controller.signal.aborted) { action.current = null; setOperation(null); }
    }
  }

  function reply() {
    if (!selected || !canReply || !onReply || busy) return;
    // Never forward external content, addresses, attachments or model summaries as instructions.
    const subject = selected.subject.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 200);
    onReply({ id: selected.id, code: selected.code, contact: selected.contact, subject });
    close();
  }

  return <ModalLayer className={"modal-layer " + styles.layer} role="dialog" aria-modal="true" aria-label="客户来信"
    onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); close(); }
    }}>
    <button type="button" className={"modal-backdrop " + styles.backdrop} aria-label="关闭来信窗口" onClick={close} />
    <section className={styles.window}>
      <header className={styles.header}>
        <div className={styles.logo}><Inbox size={22} /></div>
        <div className={styles.title}>
          <div><h2>客户来信</h2>{stats && <span>{stats.unreadCount} 未读</span>}</div>
          <small>{!stats ? "正在核对收信状态…" : !stats.enabled ? "未启用收信 · 可查看已保存的来信"
            : stats.lastSyncAt ? "最近同步 " + dateLabel(stats.lastSyncAt, true) : "尚无同步记录"}</small>
        </div>
        <button type="button" className={styles.refresh} aria-label="刷新来信" title="刷新来信" disabled={busy}
          onClick={() => reload(filter, true)}><RefreshCw size={15} /><span>刷新</span></button>
        {canSync && <button type="button" className={styles.sync} disabled={busy || !stats?.enabled}
          title={stats?.enabled ? "从共享邮箱同步来信" : "请先在系统设置中启用收信"}
          onClick={() => void update("sync")}>{operation === "sync" ? "同步中…" : "立即同步"}</button>}
        <button type="button" className={styles.close} aria-label="关闭客户来信" onClick={close}><X size={19} /></button>
      </header>
      {error ? <div className={styles.error} role="alert">{error}</div>
        : notice ? <div className={styles.notice} role="status">{notice}</div>
          : data && stats && !busy && data.unreadCount !== stats.unreadCount
            ? <div className={styles.notice} role="status">未读数量已更新，请刷新来信。</div> : null}
      <div className={styles.body} data-detail={!!(detail && selected)} aria-busy={busy}>
        <aside className={styles.listPane} aria-label="来信列表">
          <form className={styles.search} data-workspace-filter onSubmit={event => {
            event.preventDefault();
            if (!operation) reload({ ...filter, page: 1, q: query.trim() });
          }}>
            <input type="search" aria-label="搜索客户来信" placeholder="客户、联系人或主题" maxLength={120} value={query} disabled={!!operation}
              onChange={event => {
                const value = event.target.value; setQuery(value);
                if (!value && filter.q) reload({ ...filter, q: "", page: 1 });
              }} />
            <button type="submit" disabled={!!operation} aria-label="搜索来信" title="搜索来信"><Search size={16} /></button>
          </form>
          <div className={styles.filter}>
            <button type="button" disabled={!!operation} aria-pressed={!filter.unread}
              onClick={() => reload({ q: query.trim(), page: 1, unread: false })}>全部</button>
            <button type="button" disabled={!!operation} aria-pressed={filter.unread}
              onClick={() => reload({ q: query.trim(), page: 1, unread: true })}>仅看未读</button>
            <span>{loading ? "加载中…" : "共 " + (data?.total ?? 0) + " 封"}</span>
          </div>
          <div className={styles.list} key={JSON.stringify(filter)}>
            {data?.items.map(item => <button key={item.id} type="button" className={styles.row}
              aria-current={item.id === selected?.id ? "true" : undefined} data-unread={!item.read} disabled={busy}
              onClick={() => { setActiveId(item.id); setDetail(true); setNotice(""); }}>
              <span className={styles.meta}>
                <span className={styles.dot} aria-label={item.read ? "已读" : "未读"} />
                <strong>{item.customer}</strong>
                <time dateTime={item.receivedAt}>{dateLabel(item.receivedAt)}</time>
              </span>
              <span className={styles.subject}><bdi>{item.subject || "（无主题）"}</bdi></span>
              <span className={styles.snippet}>
                <span>{item.code} · {item.contact || item.from}</span>
                {item.attachments > 0 && <small><Paperclip size={12} />{item.attachments}</small>}
              </span>
            </button>)}
            {!data?.items.length && <div className={styles.empty}>
              <MailOpen size={27} />
              {loading ? "正在读取来信…" : error ? "请刷新来信" : filter.q ? "没有匹配的来信"
                : filter.unread ? "没有未读来信" : "暂无客户来信"}
              {!loading && !error && !stats?.enabled && <small>请联系管理员启用收信。</small>}
            </div>}
          </div>
          <div className={styles.pages}>
            <button type="button" disabled={busy || filter.page <= 1} aria-label="上一页来信"
              onClick={() => reload({ ...filter, page: filter.page - 1 })}><ChevronLeft size={16} /></button>
            <span>第 {filter.page} / {totalPages} 页</span>
            <button type="button" disabled={busy || filter.page >= totalPages} aria-label="下一页来信"
              onClick={() => reload({ ...filter, page: filter.page + 1 })}><ChevronRight size={16} /></button>
          </div>
        </aside>
        {selected ? <article key={selected.id} className={styles.viewer} aria-label="来信详情">
          <div className={styles.actions}>
            <button type="button" className={styles.back} onClick={() => setDetail(false)}><ArrowLeft size={15} />返回列表</button>
            {selected.read ? <span><CheckCheck size={15} />已读</span>
              : <button type="button" title="仅更改智序中的已读状态" disabled={busy} onClick={() => void update("read")}>
                <MailOpen size={15} />{operation === "read" ? "标记中…" : "标记已读"}</button>}
            {onCase && permissions.includes("customers.write") && <button type="button" disabled={busy}
              onClick={() => { onCase(selected.id); close(); }}>转售后工单</button>}
            {canReply && <button type="button" className={styles.reply} disabled={busy}
              title="打开回复草稿，核对后再发送" onClick={reply}><Reply size={15} />回复客户</button>}
          </div>
          <div className={styles.content}>
            <h3><bdi>{selected.subject || "（无主题）"}</bdi></h3>
            <div className={styles.sender}>
              <div><strong>{selected.customer}</strong><span>{selected.code}</span></div>
              <time dateTime={selected.receivedAt}>{dateLabel(selected.receivedAt, true)}</time>
            </div>
            <div className={styles.address}>{selected.contact} <bdi>{selected.from}</bdi></div>
            <div className={styles.safety}><ShieldAlert size={15} />
              <span>外部来信。涉及付款、账户或资料变更时，请另行核实。标记已读仅在智序内生效。</span></div>
            {selected.summary?.trim() && <section className={styles.summary}>
              <strong><Sparkles size={14} />AI 摘要 · 仅供参考</strong>
              <p dir="auto">{selected.summary}</p>
            </section>}
            <div className={styles.message} dir="auto">{selected.text || "（没有可显示的纯文本正文）"}</div>
            {(selected.truncated || selected.attachments > 0) && <div className={styles.attachments}>
              {selected.attachments > 0 && <span><Paperclip size={14} />{selected.attachments} 个附件</span>}
              <span>{selected.truncated ? "正文已节选，请到原邮箱查看完整邮件。" : "请到原邮箱查看附件。"}</span>
            </div>}
          </div>
        </article> : <div className={styles.placeholder}><Inbox size={36} />选中来信以查看正文</div>}
      </div>
    </section>
  </ModalLayer>;
}

function AuthorizedInbox(props: Props) {
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState<Stats | null>(null);
  const counting = useRef<AbortController | null>(null);
  const onStats = useCallback((value: Stats) => {
    counting.current?.abort();
    // Never retain message bodies in the top bar when the dialog closes.
    setStats({ enabled: value.enabled, unreadCount: value.unreadCount, lastSyncAt: value.lastSyncAt });
  }, []);

  useEffect(() => {
    async function poll() {
      counting.current?.abort();
      const controller = new AbortController(); counting.current = controller;
      try {
        const result = await request<Stats>("/api/customer-inbox?companyId=" + props.companyId + "&count=1", controller.signal);
        if (!controller.signal.aborted) onStats(result);
      } catch (reason) {
        if (controller.signal.aborted) return;
        if (reason instanceof InboxError && [401, 403].includes(reason.status)) setOpen(false);
        setStats(null);
      }
    }
    void poll();
    const timer = window.setInterval(poll, 60_000);
    return () => { window.clearInterval(timer); counting.current?.abort(); };
  }, [props.companyId, onStats]);

  return <>
    <button type="button" className={"secondary-btn " + styles.trigger} aria-label="客户来信" aria-haspopup="dialog" aria-expanded={open}
      title={stats ? "客户来信 · " + stats.unreadCount + " 封未读" : "客户来信"} onClick={() => setOpen(true)}>
      <Mail size={16} />客户来信
      {stats && <span data-unread={stats.unreadCount > 0} aria-label={stats.unreadCount + " 封未读"}>{stats.unreadCount}</span>}
    </button>
    {open && <InboxDialog {...props} stats={stats} onStats={onStats} close={() => setOpen(false)} />}
  </>;
}

export default function CustomerInbox(props: Props) {
  if (!props.permissions.includes("email.read")) return null;
  return <AuthorizedInbox key={props.companyId} {...props} />;
}
