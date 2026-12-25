"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlignLeft, ArrowDown, ArrowLeft, Check, CheckCheck, Copy, Download,
  FilePlus2, FileText, FolderOpen, GripHorizontal, Image as Picture, Maximize2, MessageSquare,
  Minimize2, Minus, Paperclip, PencilLine, Reply, Search, Send, Smile, X,
} from "lucide-react";
import { BUSINESS_TIME_ZONE } from "../../lib/business-date";
import dynamic from "next/dynamic";
import Image from "next/image";
import ModalLayer from "./ModalLayer";
import { useChatWindow } from "./useChatWindow";
import { useFloatingPanel } from "./useFloatingPanel";
import { AccountAvatar } from "./AccountAvatar";
import styles from "./CompanyChat.module.css";

const SharedTextEditor = dynamic(() => import("./SharedTextEditor").then(m => m.SharedTextEditor), { ssr:false });

type Account = { companyId: number; userId: number };
type ChatProps = Account & { userName: string; standalone?: boolean };
type Quoted = { id: number; senderId: number; text: string };
type Contact = {
  id: number; name: string; username: string; unread: number;
  preview: string; at: string | null; active: boolean;
};
type Directory = { me: number; unread: number; contacts: Contact[] };
type ChatFile = { name: string; hash: string; size: number; editable: boolean };
type Message = {
  id: number; senderId: number; text: string; at: string; clientId: string; file?: ChatFile;
  readAt?: string | null; reply?: Quoted;
};
type Page = { messages: Message[]; hasMore: boolean; peerReadThrough: number };
type Draft = {
  text: string; file?: File; documentName?: string; reply?: Quoted;
  clientId?: string; sending?: boolean; error?: string;
};
type Editor = { messageId: number; filename: string };
const endpoint = "/api/company-chat";
const empty: Draft = { text: "" };
const maxSize = 10 * 1024 * 1024;
const timestamp = new Intl.DateTimeFormat("zh-CN", {
  timeZone: BUSINESS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function dayLabel(value: string) {
  const today = timestamp.format(new Date()).slice(0,10);
  if (value === today) return "今天";
  if (timestamp.format(new Date(Date.now() - 86400000)).slice(0,10) === value) return "昨天";
  return value.startsWith(today.slice(0,4)) ? value.slice(5) : value;
}

function Time({ at, short = false }: { at: string; short?: boolean }) {
  const full = timestamp.format(new Date(at));
  const day = dayLabel(full.slice(0,10));
  return <time dateTime={at} title={full + "（北京时间）"}>{short && day !== "今天" ? day : full.slice(-5)}</time>;
}

function Monogram({ name, id }: { name: string; id: number }) {
  const parts = Array.from(name.replace(/[（(].*$/, "").trim());
  const initials = (parts.length===3 ? parts.slice(-2) : parts.slice(0,2)).join("");
  return <span aria-hidden="true" className={styles.initial} data-tone={id % 4}>{initials || "同事"}</span>;
}

function Badge({ count }: { count: number }) {
  return count > 0 ? <span className={styles.badge} aria-label={count + " 条未读"}>{count > 99 ? "99+" : count}</span> : null;
}

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  return bytes < 1024 ** 2 ? (bytes / 1024).toFixed(1) + " KB" : (bytes / 1024 ** 2).toFixed(1) + " MB";
}

class ChatError extends Error {
  constructor(message: string, readonly status = 0) { super(message); }
}
function errorText(reason: unknown) {
  return reason instanceof ChatError ? reason.message : "网络连接中断，请稍后重试。";
}

async function request(userId: number, url: string, signal: AbortSignal, body?: object) {
  const headers = new Headers({ "X-Zhixu-Account": String(userId) });
  if (body) headers.set("Content-Type", "application/json");
  const response = await fetch(url, {
    cache: "no-store", credentials: "same-origin", signal, headers,
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    if (response.status === 401 && !signal.aborted) window.dispatchEvent(new Event("zhixu-auth-expired"));
    const detail = await response.json().catch(() => null);
    throw new ChatError(detail?.error || "聊天服务暂时不可用。", response.status);
  }
  return response;
}

function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new ChatError("文件读取失败，请重新选择。"));
    reader.readAsDataURL(file);
  });
}

function FileCard({ companyId, userId, messageId, file, edit }: Account & {
  messageId: number; file: ChatFile; edit: (editor: Editor) => void;
}) {
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => pending.current?.abort(), []);

  const [preview, setPreview] = useState("");
  const [zoom, setZoom] = useState(false);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  async function download(original = false, view = false) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    try {
      const url = endpoint + "/files/" + messageId + "?companyId=" + companyId + (view ? "&preview=1" : "&download=1") + (original ? "&original=1" : "");
      const response = await request(userId, url, controller.signal);
      const fileBlob = await response.blob();
      if (controller.signal.aborted) return;
      if (view) {
        if (fileBlob.type !== "image/jpeg") throw new ChatError("此图片无法预览，可下载原件。");
        setZoom(false);
        setPreview(URL.createObjectURL(fileBlob));
        return;
      }
      const link = document.createElement("a");
      const objectUrl = URL.createObjectURL(fileBlob);
      link.href = objectUrl;
      link.download = original ? "原始-" + file.name : file.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
    } catch (reason) {
      if (!controller.signal.aborted) setError(errorText(reason));
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <div className={styles.fileCard}>
    <div className={styles.fileInfo}>
      <span className={styles.fileIcon}>{/\.(png|webp|jpe?g|gif)$/i.test(file.name) ? <Picture size={23}/> : <FileText size={23}/>}</span>
      <div><strong title={file.name}>{file.name}</strong>
        <small>{file.name.match(/\.([a-z0-9]{1,10})$/i)?.[1].toUpperCase() || "文件"} · {file.editable && "原件 "}{sizeLabel(file.size)}</small>
      </div>
    </div>
    <div className={styles.fileActions}>
      <button type="button" aria-label={"下载文件 " + file.name} disabled={busy} onClick={() => void download()}>
        <Download size={14} />{busy ? "下载中" : file.editable ? "最新版" : "下载"}
      </button>
      {/\.(png|webp|jpe?g)$/i.test(file.name) && <button type="button" disabled={busy} aria-label={"查看图片 " + file.name}
        onClick={() => void download(false,true)}><Picture size={15}/>查看图片</button>}
      {file.editable && <button type="button" aria-label={"下载原始文件 " + file.name} disabled={busy}
        onClick={() => void download(true)}>原件</button>}
      {file.editable && <button type="button" aria-label={"协同编辑 " + file.name}
        onClick={() => edit({ messageId, filename: file.name })}><PencilLine size={14} />协同编辑</button>}
    </div>
    {error && <div className={styles.error} role="alert">{error}</div>}
    {preview && <ModalLayer className={styles.imageLayer} onKeyDown={event=>{
      event.stopPropagation();
      if(event.key==="Escape") {event.preventDefault();setPreview("");}
    }} onClick={event=>{event.stopPropagation();if(event.target===event.currentTarget)setPreview("");}}>
      <section role="dialog" aria-modal="true" aria-label="聊天图片预览" className={styles.viewer}>
        <div><strong>{file.name}</strong>
          <button type="button" onClick={()=>setZoom(!zoom)}>{zoom?"适应窗口":"实际大小"}</button>
          <button type="button" aria-label="关闭图片预览" onClick={()=>setPreview("")}><X size={18}/></button>
        </div>
        <div data-zoom={zoom}><Image unoptimized width={1024} height={1024} src={preview} alt={file.name}/></div>
      </section>
    </ModalLayer>}
  </div>;
}

// The GET cursor advances independently of POST acknowledgements. A concurrent
// incoming message can have a lower ID than the reply we just sent.
function merge(current: Message[] | null, batch: Message[]) {
  if (!batch.length) return current ?? [];
  const byId = new Map(current?.map(message => [message.id, message]));
  for (const message of batch) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

type ThreadProps = ChatProps & {
  peer: Contact; draft: Draft; change: (draft: Draft) => void;
  send: () => Promise<Message | undefined>; refresh: () => void;
  edit: (editor: Editor) => void; back: () => void;
};

function Thread({ companyId, userId, userName, peer, draft, change, send, refresh, edit, back }: ThreadProps) {
  const peerId = peer.id;
  const url = endpoint + "?companyId=" + companyId + "&peerId=" + peerId;
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [earlierError, setEarlierError] = useState("");
  const [syncError, setSyncError] = useState("");
  const [received, setReceived] = useState(0);
  const [peerRead, setPeerRead] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [emoji, setEmoji] = useState(false);
  const [view, setView] = useState<"search" | "files" | null>(null);
  const [phrase, setPhrase] = useState("");
  const [copied, setCopied] = useState(0);
  const [notice, setNotice] = useState("");
  const [highlight, setHighlight] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  const reset = useRef<number | undefined>(undefined);
  const sender = (id: number) => id === userId ? userName : peer.name;
  const hits = view === null ? [] : (messages ?? []).filter(m => (view !== "files" || !!m.file) &&
    (!phrase.trim() || [m.text,m.file?.name,m.reply?.text].some(t=>t?.toLowerCase().includes(phrase.trim().toLowerCase()))));
  const [away, setAway] = useState(false);
  const [dragging, setDragging] = useState(false);
  const history = useRef<AbortController | null>(null);
  const root = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const follow = useRef(true);
  const anchor = useRef<number | null>(null);
  const acknowledged = useRef(0);
  useLayoutEffect(() => {
    const log = list.current;
    if (!log) return;
    const resize = new ResizeObserver(() => {
      if (follow.current && log.clientHeight > 0) log.scrollTop = log.scrollHeight;
    });
    resize.observe(log);
    return () => resize.disconnect();
  }, []);
  const creating = draft.documentName !== undefined;
  const canSend = peer.active && !draft.sending && !!(draft.text.trim() || draft.file || creating)
    && (!creating || !!draft.documentName?.trim());

  useEffect(() => {
    (input.current ?? root.current)?.focus({ preventScroll: true });
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    let cursor = 0;
    async function poll() {
      let delay = 3000;
      try {
        const response = await request(userId, url + (cursor ? "&after=" + cursor : ""), signal);
        const page: Page = await response.json();
        if (signal.aborted) return;
        if (!cursor) setHasMore(page.hasMore);
        if (cursor && page.hasMore && page.messages.length) delay = 0;
        cursor = page.messages.at(-1)?.id ?? cursor;
        setReceived(cursor);
        setPeerRead(current => Math.max(current, page.peerReadThrough ?? 0));
        setMessages(current => merge(current, page.messages));
        setSyncError("");
      } catch (reason) {
        if (!signal.aborted) setSyncError(errorText(reason));
      }
      if (!signal.aborted) timer = window.setTimeout(poll, delay);
    }
    void poll();
    return () => {
      controller.abort();
      history.current?.abort();
      window.clearTimeout(reset.current);
      window.clearTimeout(timer);
    };
  }, [url, userId]);

  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    if (anchor.current !== null) {
      node.scrollTop = node.scrollHeight - anchor.current;
      anchor.current = null;
    } else if (follow.current) node.scrollTop = node.scrollHeight;
  }, [messages]);

  const unread = peer.unread > 0;
  useEffect(() => {
    if (!unread || !received || received <= acknowledged.current || view) return;
    const controller = new AbortController();
    const thread = root.current;
    const scroller = list.current;
    let busy = false;
    async function markRead() {
      if (busy || acknowledged.current >= received || document.visibilityState !== "visible"
        || !document.hasFocus() || !thread?.contains(document.activeElement) || !scroller
        || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 24) return;
      busy = true;
      try {
        await request(userId, endpoint, controller.signal, { companyId, peerId, readThrough: received });
        if (controller.signal.aborted) return;
        acknowledged.current = received;
        refresh();
      } catch {
        // Leave the badge in place. A later focused pass will retry.
      } finally { busy = false; }
    }
    void markRead();
    const timer = window.setInterval(markRead, 2500);
    window.addEventListener("focus", markRead);
    thread?.addEventListener("focusin", markRead);
    scroller?.addEventListener("scroll", markRead);
    document.addEventListener("visibilitychange", markRead);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", markRead);
      thread?.removeEventListener("focusin", markRead);
      scroller?.removeEventListener("scroll", markRead);
      document.removeEventListener("visibilitychange", markRead);
    };
  }, [companyId, peerId, received, refresh, unread, userId, view]);

  async function older() {
    if (!messages?.length || !hasMore || history.current) return;
    const controller = new AbortController();
    history.current = controller;
    setLoadingOlder(true);
    setEarlierError("");
    try {
      const response = await request(userId, url + "&before=" + messages[0].id, controller.signal);
      const page: Page = await response.json();
      if (controller.signal.aborted) return;
      const node = list.current;
      if (node && page.messages.length) anchor.current = node.scrollHeight - node.scrollTop;
      setMessages(current => merge(current, page.messages));
      setHasMore(page.hasMore);
    } catch (reason) {
      if (!controller.signal.aborted) setEarlierError(errorText(reason));
    } finally {
      history.current = null;
      if (!controller.signal.aborted) setLoadingOlder(false);
    }
  }

  async function submit() {
    if (!canSend || composing.current) return;
    const message = await send();
    if (!message) return;
    follow.current = true;
    setMessages(current => merge(current, [message]));
    input.current?.focus({ preventScroll: true });
  }

  function attach(files: FileList | null) {
    if (!files?.length || draft.sending || !peer.active) return;
    const file = files[0];
    if (files.length !== 1 || file.size > maxSize || !file.size) {
      change({ ...draft, error: files.length !== 1 ? "每条消息只能附一个文件。" :
        file.size ? "文件不能超过 10 MB。" : "请选择非空文件。" });
      return;
    }
    change({ text: draft.text, reply: draft.reply, file });
    input.current?.focus();
  }

  function flash(text: string, id = 0) {
    window.clearTimeout(reset.current);
    setNotice(text); setCopied(id);
    reset.current = window.setTimeout(() => { setNotice(""); setCopied(0); }, 2100);
  }

  function toggleView(next: typeof view) {
    setView(view === next ? null : next);
    setPhrase("");
    requestAnimationFrame(() => (findInput.current ?? input.current)?.focus({preventScroll:true}));
  }

  function jump(id: number) {
    const row = list.current?.querySelector<HTMLElement>('[data-message-id="' + id + '"]');
    if (!row) {
      flash("原消息较早，请先加载更早消息");
      return;
    }
    setView(null);
    setHighlight(id);
    requestAnimationFrame(() => {
      row.scrollIntoView({ block: "center" });
      list.current?.focus({preventScroll:true});
    });
  }

  function quote(message: Message) {
    if (draft.sending) return;
    const text = Array.from(message.text.replace(/\s+/g, " ")).slice(0,120).join("");
    change({ ...draft, clientId:undefined, error:"", reply:{id:message.id,senderId:message.senderId,text} });
    input.current?.focus({preventScroll:true});
  }

  function addEmoji(value: string) {
    const node = input.current;
    if (!node || draft.sending) return;
    const from = node.selectionStart;
    const text = draft.text.slice(0,from) + value + draft.text.slice(node.selectionEnd);
    if (text.length > 8000) return;
    change({...draft, text, clientId:undefined, error:""});
    setEmoji(false);
    requestAnimationFrame(() => { node.focus(); node.setSelectionRange(from+value.length,from+value.length); });
  }

  return <section className={styles.thread} ref={root} tabIndex={-1} aria-label={"与" + peer.name + "的对话"}
    onKeyDown={event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setView("search");
        requestAnimationFrame(() => findInput.current?.focus());
      }
      if (event.key === "Escape" && !event.nativeEvent.isComposing && (view || emoji || expanded || draft.reply)) {
        event.preventDefault();
        event.stopPropagation();
        if (view) toggleView(null);
        else if (emoji) setEmoji(false);
        else if (expanded) setExpanded(false);
        else if (!draft.sending) change({...draft,reply:undefined,clientId:undefined});
      }
    }}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      if (peer.active && !draft.sending) setDragging(true);
    }}
    onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
    }}
    onDrop={event => {event.preventDefault(); setDragging(false); attach(event.dataTransfer.files); setView(null);}}>
    <div className={styles.identity}>
      <button type="button" className={styles.back} aria-label="返回联系人" onClick={back}><ArrowLeft size={19} /></button>
      <div className={styles.person}><strong data-chat-name>{peer.name}</strong><span>@{peer.username}</span></div>
      <div className={styles.actions}>
        <button type="button" aria-label="查找聊天记录" title="查找聊天记录 (Ctrl+F)" aria-pressed={view === "search"} onClick={()=>toggleView("search")}><Search size={18}/></button>
        <button type="button" aria-label="会话文件" title="会话文件" aria-pressed={view === "files"} onClick={()=>toggleView("files")}><FolderOpen size={19}/></button>
      </div>
    </div>
    {syncError && <div className={styles.error} role="status">{syncError} 正在重新连接…</div>}
    <div className={styles.timeline}>
      <div ref={list} role="log" className={styles.messages} aria-label="聊天记录" tabIndex={0}
        onScroll={event => {
          const node = event.currentTarget;
          follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
          setAway(!follow.current);
        }}>
        {hasMore && <button className={styles.older} type="button" onClick={older} disabled={loadingOlder}
          aria-label="加载更早消息">{loadingOlder ? "加载中…" : "加载更早消息"}</button>}
        {earlierError && <div role="alert" className={styles.error}>{earlierError}</div>}
        {!messages && !syncError && <p className={styles.hint}>正在读取聊天记录…</p>}
        {messages?.length === 0 && <p className={styles.hint}>还没有消息</p>}
        {messages?.map((message,index) => {
          const mine = message.senderId === userId;
          const day = timestamp.format(new Date(message.at)).slice(0,10);
          const divider = !index || timestamp.format(new Date(messages[index-1].at)).slice(0,10) !== day;
          const read = !!message.readAt || message.id <= peerRead;
          const name = sender(message.senderId);
          return <div key={message.id}>
            {divider && <div className={styles.day}>{dayLabel(day)}</div>}
            <div className={styles.message} data-message-id={message.id} data-mine={mine}
              data-highlight={highlight===message.id} onAnimationEnd={() => setHighlight(0)}>
              <Monogram name={name} id={message.senderId}/>
              <div className={styles.stack}>
                <div className={styles.byline}><strong data-chat-name>{name}</strong><Time at={message.at}/></div>
                {message.reply && <button type="button" data-quote className={styles.quoted} title="定位原消息" onClick={()=>jump(message.reply!.id)}>
                  <span data-chat-name>{sender(message.reply.senderId)}</span><span dir="auto">{message.reply.text}</span>
                </button>}
                <div className={styles.bodyRow}>
                  <div className={styles.parts}>
                    {message.text && !(message.file && message.text === "[文件] " + message.file.name) &&
                      <div className={styles.bubble} data-message-text dir="auto">{message.text}</div>}
                    {message.file && <FileCard companyId={companyId} userId={userId} messageId={message.id} file={message.file} edit={edit}/>}
                  </div>
                  <div className={styles.quick}>
                    {peer.active && <button type="button" aria-label="引用回复" title="引用回复" disabled={draft.sending}
                      onClick={()=>quote(message)}><Reply size={16}/></button>}
                    <button type="button" aria-label="复制消息" title="复制消息" onClick={async ()=>{
                      try { await navigator.clipboard.writeText(message.text); flash("消息已复制",message.id); }
                      catch { flash("无法使用剪贴板，请选择文字后复制"); }
                    }}>{copied===message.id?<Check size={15}/>:<Copy size={15}/>}</button>
                  </div>
                </div>
                {mine && <span className={styles.receipt} data-read={read} title={message.readAt ? "已读于 " + timestamp.format(new Date(message.readAt)) : undefined}>
                  {read ? <CheckCheck size={14}/> : <Check size={13}/>}{read ? "已读" : "未读"}
                </span>}
              </div>
            </div>
          </div>;
        })}
      </div>
      {away && !view && <button type="button" className={styles.latest} onClick={() => {
        if (list.current) list.current.scrollTop = list.current.scrollHeight;
        input.current?.focus({ preventScroll: true });
      }}><ArrowDown size={14} />回到最新</button>}
      {notice && <div className={styles.toast} role="status">{notice}</div>}
    </div>
    {!peer.active ? <p className={styles.hint}>该账号已停用，仅可查看历史消息。</p> :
      <div className={styles.composer} data-expanded={expanded}>
        {draft.error && <div role="alert" className={styles.error}>{draft.error}</div>}
        <div className={styles.tools} onBlur={event=>{if (!event.currentTarget.contains(event.relatedTarget)) setEmoji(false);}}>
          <input hidden type="file" ref={picker} aria-label="聊天附件" onChange={event => {
            attach(event.target.files);
            event.target.value = "";
          }} />
          <button type="button" aria-label="表情" title="表情" aria-expanded={emoji} disabled={draft.sending}
            onClick={() => setEmoji(!emoji)}><Smile size={19}/></button>
          <button type="button" aria-label="选择文件" title="选择文件，单个不超过 10 MB" disabled={draft.sending}
            onClick={() => picker.current?.click()}><Paperclip size={18}/></button>
          <button type="button" aria-label="新建协作文档" title="新建协作文档" disabled={draft.sending || creating}
            onClick={() => change({ text: draft.text, reply:draft.reply, documentName: "新建文档.txt" })}><FilePlus2 size={18}/><span>协作文档</span></button>
          <button type="button" aria-label={expanded ? "收起输入框" : "展开输入框"} title={expanded ? "收起输入框" : "展开输入框"}
            onClick={()=>{setExpanded(!expanded); input.current?.focus();}}>{expanded?<Minimize2 size={16}/>:<Maximize2 size={16}/>}</button>
          {emoji && <div className={styles.emoji} role="group" aria-label="常用表情">{["👍","👌","🤝","🙏","👏","💪","😊","🙂","😁","🎉","✅","📌","❤️","👀","☕","💡"].map(symbol=>
            <button key={symbol} type="button" onClick={()=>addEmoji(symbol)}>{symbol}</button>)}</div>}
        </div>
        {draft.reply && <div className={styles.attachment} data-reply-preview>
          <Reply size={15}/><div><strong data-chat-name>{sender(draft.reply.senderId)}</strong><span>{draft.reply.text}</span></div>
          <button type="button" disabled={draft.sending} aria-label="取消引用" onClick={()=>change({...draft,reply:undefined,clientId:undefined,error:""})}><X size={16}/></button>
        </div>}
        {(draft.file || creating) && <div className={styles.attachment}>
          <FileText size={15} />
          {creating ? <input aria-label="协作文档名称" autoFocus maxLength={120} value={draft.documentName}
            readOnly={draft.sending} onFocus={event => event.target.select()}
            onChange={event => change({ text: draft.text, reply:draft.reply, documentName: event.target.value })}/>
            : <span title={draft.file?.name}>{draft.file?.name} · {sizeLabel(draft.file!.size)}</span>}
          <button type="button" disabled={draft.sending} aria-label="移除附件" onClick={() => change({ text: draft.text, reply:draft.reply })}><X size={15}/></button>
        </div>}
        <textarea ref={input} rows={3} aria-label="消息内容" placeholder={creating ? "可附上消息，发送后打开协同编辑" : "输入消息，或粘贴图片、拖入文件"}
          value={draft.text} maxLength={8000} readOnly={draft.sending}
          onPaste={event=>{ if(event.clipboardData.files.length) { event.preventDefault(); attach(event.clipboardData.files); } }}
          onChange={event => change({ text: event.target.value, file: draft.file, documentName: draft.documentName, reply:draft.reply })}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || composing.current || event.nativeEvent.isComposing
              || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            if (!event.repeat) void submit();
          }}/>
        <div className={styles.submitRow}>
          <span>{draft.text.length >= 7600 ? draft.text.length + "/8000" : "Enter 发送　Shift + Enter 换行"}</span>
          <button type="button" className={styles.send} disabled={!canSend} onClick={submit}
            aria-label={creating ? "创建并发送" : "发送消息"}>
            <Send size={14} />{draft.sending ? "发送中" : creating ? "创建并发送" : "发送"}
          </button>
        </div>
      </div>}
    {view && <section className={styles.find} aria-label={view==="search"?"查找聊天记录":"会话文件"}>
      <div className={styles.findHead}>
        <label className={styles.search}><Search size={15}/><input ref={findInput} type="search" aria-label="会话内搜索" value={phrase}
          placeholder={view==="search"?"搜索消息或文件名":"搜索文件名"} onChange={event=>setPhrase(event.target.value)}/></label>
        <button type="button" aria-label="关闭查找" onClick={()=>toggleView(null)}><X size={18}/></button>
      </div>
      <div className={styles.findResults}>
        <div className={styles.resultsTitle}>{view==="search"?"消息":"文件"} · {hits.length} {hasMore ? "（仅已加载记录）" : ""}</div>
        {[...hits].reverse().map(m=><div className={styles.hit} key={m.id}>
          <button type="button" title="回到这条消息" onClick={()=>jump(m.id)}>
            <strong data-chat-name>{sender(m.senderId)}</strong><time>{timestamp.format(new Date(m.at))}</time>
            <span>{m.text}</span>
          </button>
          {view==="files" && m.file && <FileCard companyId={companyId} userId={userId} messageId={m.id} file={m.file} edit={edit}/>}
        </div>)}
        {!hits.length && <p className={styles.hint}>{messages ? "没有匹配的记录" : "正在读取…"}</p>}
        {hasMore && <button type="button" className={styles.older} onClick={older} disabled={loadingOlder}>{loadingOlder?"加载中…":"加载更早消息"}</button>}
        {earlierError && <div className={styles.error}>{earlierError}</div>}
      </div>
    </section>}
    {dragging && <div className={styles.drop}>松开以添加一个文件，最大 10 MB</div>}
  </section>;
}

function ChatSession({ companyId, userId, userName, standalone = false }: ChatProps) {
  const [open, setOpen] = useState(standalone);
  const [minimized, setMinimized] = useState(false);
  const [filter, setFilter] = useState<"all"|"unread"|"directory">("all");
  const launch = useChatWindow(companyId,userId);
  const panel = useRef<HTMLElement>(null);
  const drag = useFloatingPanel(panel, standalone, !open || minimized);
  const [unread, setUnread] = useState(0);
  const [contacts, setContacts] = useState<Contact[] | null>(null);
  const [peerId, setPeerId] = useState(0);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const [editor, setEditor] = useState<Editor | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const pending = useRef(new Map<number, AbortController>());
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const selected = contacts?.find(contact => contact.id === peerId);
  const needle = query.trim().toLowerCase();
  const results = contacts?.filter(contact => (filter !== "unread" || contact.unread || contact.id === peerId)
    && (contact.name + " " + contact.username).toLowerCase().includes(needle));
  if (filter === "directory") results?.sort((a,b) => a.name.localeCompare(b.name,"zh-CN"));

  useEffect(() => {
    if (!standalone || !Object.values(drafts).some(d => d.text || d.file || d.documentName || d.sending)) return;
    function beforeClose(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = true; }
    window.addEventListener("beforeunload",beforeClose);
    return () => window.removeEventListener("beforeunload",beforeClose);
  }, [standalone,drafts]);

  async function show() {
    if (open) {
      setMinimized(false);
      panel.current?.focus({preventScroll:true});
      return;
    }
    if (!await launch().catch(()=>false)) setOpen(true);
  }

  useEffect(() => {
    const sends = pending.current;
    return () => { for (const controller of sends.values()) controller.abort(); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const url = endpoint + "?companyId=" + companyId + (open ? "" : "&summary=1");
    let timer: number;
    async function poll() {
      try {
        const response = await request(userId, url, signal);
        const data: Directory | { unread: number } = await response.json();
        if (signal.aborted) return;
        if (open) {
          if (!("me" in data) || data.me !== userId) throw new ChatError("登录账号已变更，请重新登录。", 401);
          setContacts(data.contacts);
        }
        setUnread(data.unread);
        setError("");
      } catch (reason) {
        if (signal.aborted) return;
        if (reason instanceof ChatError && [401, 403, 409].includes(reason.status)) {
          setContacts(null);
          setUnread(0);
          setPeerId(0);
          setDrafts({});
          setEditor(null);
          for (const controller of pending.current.values()) controller.abort();
        }
        setError(errorText(reason));
      }
      if (!signal.aborted) timer = window.setTimeout(poll, open ? 3000 : 12000);
    }
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [companyId, open, revision, userId]);

  function close() {
    setOpen(false);
    setMinimized(false);
    setContacts(null);
    setPeerId(0);
    setQuery("");
    trigger.current?.focus();
  }

  function saveDraft(id: number, draft: Draft) {
    setDrafts(previous => ({ ...previous, [id]: draft }));
  }

  async function send() {
    const draft = drafts[peerId];
    if (!draft || !selected?.active || pending.current.has(peerId)) return;
    // Retain the same key on an unchanged retry, including a lost HTTP response.
    const clientId = draft.clientId ?? (crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-"));
    const controller = new AbortController();
    const { signal } = controller;
    pending.current.set(peerId, controller);
    saveDraft(peerId, { ...draft, clientId, sending: true, error: "" });
    try {
      let attachment;
      if (draft.documentName !== undefined) {
        const name = draft.documentName.trim().replace(/\.txt$/i, "").trim();
        if (!name || /[\\/:*?"<>|]/.test(name)) throw new ChatError("请填写有效的文档名称。");
        attachment = { name: name + ".txt", data: btoa("\n") };
      } else if (draft.file) {
        attachment = { name: draft.file.name, data: await encode(draft.file) };
      }
      if (signal.aborted) return;
      const response = await request(userId, endpoint, signal, { companyId, peerId, clientId, text: draft.text, attachment, replyToId: draft.reply?.id });
      const { message }: { message: Message } = await response.json();
      if (signal.aborted) return;
      if (message.senderId !== userId || message.clientId !== clientId) throw new ChatError("未能核对发送结果，请重试。");
      saveDraft(peerId, empty);
      refresh();
      if (draft.documentName !== undefined && message.file?.editable) {
        const file = message.file;
        setEditor(current => current ?? { messageId: message.id, filename: file.name });
      }
      return message;
    } catch (reason) {
      if (!signal.aborted) saveDraft(peerId, { ...draft, clientId, sending: false, error: errorText(reason) });
    } finally { pending.current.delete(peerId); }
  }

  const dialog = open && <section role="dialog" ref={panel} tabIndex={-1} hidden={minimized}
      aria-label="内部聊天窗口" className={styles.window} data-standalone={standalone}
      onKeyDown={event => {
        event.stopPropagation();
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==="k") {
          event.preventDefault();
          if (!search.current?.offsetWidth) setPeerId(0);
          requestAnimationFrame(()=>search.current?.focus());
        }
        if (!standalone && event.key === "Escape" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) setMinimized(true);
      }}
      onClick={event => event.stopPropagation()}
      onDragOver={event => event.preventDefault()} onDrop={event => event.preventDefault()}>
      {!standalone && <div className={styles.title} {...drag} title="拖动标题栏移动，拖动右下角调整大小">
        <GripHorizontal size={19}/><strong>内部聊天</strong>
        <button type="button" aria-label="最小化内部聊天" title="最小化 (Esc)" onClick={()=>setMinimized(true)}><Minus size={17}/></button>
        <button type="button" aria-label="关闭内部聊天" title="关闭" onClick={close}><X size={17}/></button>
      </div>}
      {error && <div className={styles.error} role="status">{error}<button type="button" onClick={refresh}>重试</button></div>}
      <div className={styles.content} data-selected={!!selected}>
        <div className={styles.directory}>
          <div className={styles.directoryHead}>
            <div className={styles.directoryTitle}><MessageSquare size={20}/><strong>消息</strong>{unread>0 && <span>{unread} 条未读</span>}</div>
            <label className={styles.search}>
              <Search size={16}/>
              <input ref={search} type="search" aria-label="搜索联系人" placeholder="搜索姓名或账号"
                value={query} onChange={event => setQuery(event.target.value)} />
              {!query && <kbd>Ctrl K</kbd>}
            </label>
            <div className={styles.filters}>
              {([["all","全部"],["unread","未读"],["directory","通讯录"]] as const).map(([key,label])=>
                <button type="button" key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>{label}</button>)}
            </div>
          </div>
          <div className={styles.contacts} role="group" aria-label="公司联系人">
            {!contacts && !error && <p className={styles.hint}>正在加载联系人…</p>}
            {results?.length === 0 && <p className={styles.hint}>{needle ? "未找到联系人" : filter==="unread"?"暂无未读消息":"暂无其他成员"}</p>}
            {results?.map(contact => {
              const draft = drafts[contact.id];
              const hasDraft = !!draft && !!(draft.text || draft.file || draft.documentName) && !draft.sending;
              return <button type="button" key={contact.id} className={styles.contact}
                aria-label={contact.name + " @" + contact.username} aria-pressed={contact.id === peerId}
                title={contact.name+"  @"+contact.username} onClick={() => setPeerId(contact.id)}>
                <Monogram id={contact.id} name={contact.name}/>
                <span className={styles.details}>
                  <span><strong data-chat-name>{contact.name}</strong><Badge count={contact.unread}/></span>
                  <span>
                    <small>{!contact.active ? "账号已停用" : filter==="directory" ? "@"+contact.username :
                      hasDraft ? <><b>草稿</b> {draft.text || draft.file?.name || draft.documentName}</> :
                      contact.preview || "@" + contact.username}</small>
                    {contact.at && filter!=="directory" && <Time short at={contact.at}/>}
                  </span>
                </span>
              </button>;
            })}
          </div>
          <div className={styles.self}>
            <AccountAvatar userId={userId} name={userName}/>
            <strong data-chat-name>{userName}</strong><span>我</span>
          </div>
        </div>
        {selected ? <Thread key={selected.id} companyId={companyId} userId={userId} userName={userName} peer={selected}
          draft={drafts[peerId] ?? empty} change={draft => saveDraft(peerId, draft)} send={send} refresh={refresh}
          edit={value => setEditor(current => current ?? value)}
          back={() => { setPeerId(0); requestAnimationFrame(() => search.current?.focus()); }} />
          : <div className={styles.welcome}>
            <div><MessageSquare size={34} strokeWidth={1.6}/><AlignLeft size={16}/></div>
            <strong>{unread ? "有 " + unread + " 条消息待查看" : "选择同事开始对话"}</strong>
            <span>私聊、发送文件或共同编辑一份文档</span>
            {unread>0 ? <button type="button" onClick={()=>{setQuery("");setFilter("unread");}}>查看未读会话</button> :
              <button type="button" onClick={()=>{setQuery("");setFilter("directory");search.current?.focus();}}>查找同事</button>}
          </div>}
      </div>
    </section>;

  return <>
    {!standalone && <span className={styles.entry}>
      <button type="button" ref={trigger} aria-label="内部聊天" aria-expanded={open && !minimized} aria-haspopup="dialog"
        title={unread ? "内部聊天 · " + unread + " 条未读" : "内部聊天"}
        onClick={() => void show()}>
        <MessageSquare size={18}/><Badge count={unread}/>
      </button>
    </span>}
    {standalone ? dialog : open && createPortal(<>
      {dialog}
      {minimized && <button type="button" className={styles.restore} aria-label="还原内部聊天" onClick={()=>setMinimized(false)}>
        <MessageSquare size={17}/>还原内部聊天<Badge count={unread}/>
      </button>}
    </>,document.body)}
    {editor && <SharedTextEditor companyId={companyId} userId={userId} messageId={editor.messageId}
      filename={editor.filename} onClose={() => setEditor(null)} />}
  </>;
}

export function CompanyChat(props: ChatProps) {
  if (!props.companyId || !props.userId) return null;
  return <ChatSession key={props.companyId + ":" + props.userId} {...props} />;
}
