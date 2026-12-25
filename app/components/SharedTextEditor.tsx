"use client";

import { Download, FileText, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import * as Y from "yjs";
import { BUSINESS_TIME_ZONE } from "../../lib/business-date";
import ModalLayer from "./ModalLayer";
import styles from "./SharedTextEditor.module.css";

type Props = {
  companyId: number;
  userId: number;
  messageId: number;
  filename: string;
  onClose: () => void;
};

type Revision = { version: number; by: string; at: string };
type Snapshot = Revision & { state: string };
type View = { revision: Revision | null; status: string; unsaved: boolean; error: string };
const limit = 256 * 1024;
const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function splitsPair(text: string, index: number) {
  const left = text.charCodeAt(index - 1), right = text.charCodeAt(index);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

// Both textarea and Y.Text count UTF-16 code units. In repeated text, prefer the
// shortest splice next to the actual caret so concurrent edits keep their anchors.
function spliceFor(before: string, after: string, caret: number) {
  const common = Math.min(before.length, after.length);
  let start = 0, suffix = 0;
  while (start < common && before[start] === after[start]) start++;
  while (suffix < common && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  start = Math.min(start, Math.max(common - suffix, caret - Math.max(0, after.length - before.length)));
  suffix = Math.min(suffix, common - start);
  if (splitsPair(before, start) || splitsPair(after, start)) start--;
  if (splitsPair(before, before.length - suffix) || splitsPair(after, after.length - suffix)) suffix--;
  return { start, end: before.length - suffix, insert: after.slice(start, after.length - suffix) };
}

function receive(doc: Y.Doc, text: Y.Text, area: HTMLTextAreaElement, state: string) {
  const { selectionStart, selectionEnd, selectionDirection, scrollTop, scrollLeft } = area;
  const start = Y.createRelativePositionFromTypeIndex(text, selectionStart, selectionStart === selectionEnd ? -1 : 0);
  const end = Y.createRelativePositionFromTypeIndex(text, selectionEnd, -1);
  Y.applyUpdate(doc, Uint8Array.from(atob(state), char => char.charCodeAt(0)));
  const next = text.toString();
  if (next === area.value) return;
  const delta = spliceFor(area.value, next, selectionStart);
  area.setRangeText(delta.insert, delta.start, delta.end, "preserve");
  const from = Y.createAbsolutePositionFromRelativePosition(start, doc)?.index ?? selectionStart;
  const to = Y.createAbsolutePositionFromRelativePosition(end, doc)?.index ?? selectionEnd;
  area.setSelectionRange(from, Math.max(from, to), selectionDirection);
  area.scrollTop = scrollTop;
  area.scrollLeft = scrollLeft;
}

function openSession(area: HTMLTextAreaElement, url: string, userId: number, render: (view: View) => void) {
  const doc = new Y.Doc(), text = doc.getText("content");
  const local = Symbol("local");
  const pending: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin === local) pending.push(update);
  });

  let revision: Revision | null = null;
  let composing = false, oversized = false, closed = false, posting = false;
  let timer = 0, readAt = 0, postAt = Infinity, retryAt = 0, retryDelay = 1500;
  let request: AbortController | undefined;
  let resume: (() => void) | undefined;
  let error = "";

  const unsaved = () => composing || oversized || pending.length > 0;
  function refresh() {
    const status = oversized ? "内容超限" : error ? (unsaved() ? "尚未同步" : "同步中断")
      : !revision ? "正在读取" : composing ? "输入中" : posting ? "正在保存" : unsaved() ? "待同步" : "已同步";
    render({ revision, status, unsaved: unsaved(), error: oversized
      ? "内容超过 256 KiB（UTF-8），已暂停同步。请先下载本地副本，或缩短内容后继续。" : error });
  }

  // A single request lane prevents a late read from moving the displayed version
  // backwards. Keep polling during long runs of typing without resetting the debounce.
  function schedule() {
    window.clearTimeout(timer);
    if (closed || request || composing || oversized || retryAt === Infinity) return;
    const due = Math.max(retryAt, Math.min(readAt, postAt));
    timer = window.setTimeout(sync, Math.max(0, due - Date.now()));
  }

  function input() {
    if (!revision || composing) return;
    const value = area.value;
    oversized = encoder.encode(value).length > limit;
    if (!oversized) {
      const previous = text.toString();
      if (value !== previous) {
        const { start, end, insert } = spliceFor(previous, value, area.selectionStart);
        doc.transact(() => {
          if (end > start) text.delete(start, end - start);
          if (insert) text.insert(start, insert);
        }, local);
        postAt = Date.now() + 500;
      }
      resume?.();
    }
    refresh();
    schedule();
  }

  function startComposition() { composing = true; window.clearTimeout(timer); refresh(); }
  function endComposition() { composing = false; input(); }

  async function sync() {
    if (closed || request || composing || oversized) return;
    const controller = new AbortController();
    request = controller;
    const timeout = window.setTimeout(() => controller.abort(), 12000);
    const headers = new Headers({ "X-Zhixu-Account": String(userId) });
    posting = pending.length > 0 && postAt <= Date.now();
    let failReason = "", permanent = false;
    try {
      let endpoint = url, body: string | undefined;
      if (posting) {
        // The first entry stays in the queue until acknowledged. Edits typed
        // during this request are appended behind it, including after a timeout.
        if (pending.length > 1) pending.splice(0, pending.length, Y.mergeUpdates(pending));
        headers.set("Content-Type", "application/json");
        body = JSON.stringify({ update: toBase64(pending[0]) });
        refresh();
      } else if (revision) {
        endpoint += `&since=${revision.version}`;
      }
      const response = await fetch(endpoint, {
        method: posting ? "POST" : "GET", headers, body, signal: controller.signal, cache: "no-store",
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        failReason = typeof detail?.error === "string" ? detail.error : `同步失败（${response.status}）`;
        permanent = response.status < 500 && ![408, 429].includes(response.status);
        throw new Error();
      }
      if (response.status === 204) {
        if (posting || !revision) throw new Error();
      } else {
        const snapshot: Snapshot = await response.json();
        if (!snapshot.state || !Number.isInteger(snapshot.version) || closed) throw new Error();
        // Never interrupt the IME's composing range or overwrite an oversized paste.
        if (composing || oversized) await new Promise<void>(resolve => { resume = resolve; });
        resume = undefined;
        if (closed) return;
        receive(doc, text, area, snapshot.state);
        revision = { version: snapshot.version, by: snapshot.by, at: snapshot.at };
        if (posting) pending.shift();
        if (!pending.length) postAt = Infinity;
        oversized = encoder.encode(area.value).length > limit;
      }
      error = "";
      retryAt = 0;
      retryDelay = 1500;
      readAt = Date.now() + 1500;
    } catch {
      if (closed) return;
      error = permanent ? failReason : `${failReason || "连接中断"}，正在自动重试。`;
      retryAt = permanent ? Infinity : Date.now() + retryDelay;
      retryDelay = Math.min(15000, retryDelay * 2);
    } finally {
      window.clearTimeout(timeout);
      request = undefined;
      posting = false;
      if (!closed) { refresh(); schedule(); }
    }
  }

  function retry() {
    retryAt = readAt = 0;
    if (pending.length) postAt = 0;
    schedule();
  }
  function protect(event: BeforeUnloadEvent) {
    if (unsaved()) { event.preventDefault(); event.returnValue = true; }
  }
  area.addEventListener("input", input);
  area.addEventListener("compositionstart", startComposition);
  area.addEventListener("compositionend", endComposition);
  window.addEventListener("beforeunload", protect);
  window.addEventListener("online", retry);
  schedule();
  return {
    retry, unsaved,
    dispose() {
      closed = true;
      window.clearTimeout(timer);
      request?.abort();
      resume?.();
      area.removeEventListener("input", input);
      area.removeEventListener("compositionstart", startComposition);
      area.removeEventListener("compositionend", endComposition);
      window.removeEventListener("beforeunload", protect);
      window.removeEventListener("online", retry);
      doc.destroy();
    },
  };
}

export function SharedTextEditor(props: Props) {
  return <Editor key={`${props.companyId}/${props.userId}/${props.messageId}`} {...props} />;
}

function Editor({ companyId, userId, messageId, filename, onClose }: Props) {
  const url = `/api/company-chat/files/${messageId}?companyId=${companyId}`;
  const area = useRef<HTMLTextAreaElement>(null);
  const session = useRef<ReturnType<typeof openSession> | null>(null);
  const transfer = useRef<AbortController | null>(null);
  const [view, setView] = useState<View>({ revision: null, status: "正在读取", unsaved: false, error: "" });
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const { revision, status, unsaved, error } = view;
  const localCopy = unsaved || (!!revision && !!error);
  const downloadLabel = localCopy ? "下载本地副本" : "下载当前版本";

  useEffect(() => {
    if (!area.current) return;
    const current = openSession(area.current, url, userId, setView);
    session.current = current;
    return () => { current.dispose(); session.current = null; transfer.current?.abort(); };
  }, [url, userId]);

  function close() {
    if (session.current?.unsaved() && !window.confirm("仍有修改未同步。关闭后可能丢失这些内容，确定关闭吗？")) return;
    onClose();
  }

  async function download() {
    if (transfer.current || !area.current) return;
    const controller = new AbortController();
    transfer.current = controller;
    setDownloading(true);
    setDownloadError("");
    try {
      let blob: Blob;
      if (localCopy) {
        blob = new Blob([area.current.value], { type: "text/plain;charset=utf-8" });
      } else {
        const response = await fetch(`${url}&download=1`, {
          headers: { "X-Zhixu-Account": String(userId) }, signal: controller.signal, cache: "no-store",
        });
        if (!response.ok) throw new Error();
        blob = await response.blob();
      }
      if (controller.signal.aborted) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = localCopy ? `本地副本-${filename}` : filename;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    } catch {
      if (!controller.signal.aborted) setDownloadError("下载失败，请稍后重试。");
    } finally {
      transfer.current = null;
      if (!controller.signal.aborted) setDownloading(false);
    }
  }

  // ModalLayer portals to document.body and coordinates focus with other CRM dialogs.
  return <ModalLayer className={styles.overlay} onClick={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "Escape" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
        event.preventDefault();
        close();
      }
    }}>
    <section role="dialog" aria-modal="true" aria-label={`共享编辑 ${filename}`} className={styles.panel} data-testid="shared-text-editor">
      <header className={styles.header}>
        <FileText size={21} aria-hidden="true" />
        <h2 title={filename}>{filename}</h2>
        <button type="button" aria-label={downloadLabel} onClick={download} disabled={downloading || (!revision && !error)}>
          <Download size={15} aria-hidden="true" />{downloading ? "下载中" : downloadLabel}
        </button>
        <button type="button" aria-label="关闭共享编辑" title="关闭共享编辑" onClick={close}>
          <X size={18} aria-hidden="true" />关闭
        </button>
      </header>
      <div className={styles.details}>
        <strong role="status" data-testid="shared-text-status" data-ready={!!revision && !error && !unsaved}>{status}</strong>
        {revision && <>
          <span data-testid="shared-text-version">版本 {revision.version}</span>
          <span>修改人 {revision.by || "未知"}</span>
          <time dateTime={revision.at}>北京时间 {new Date(revision.at).toLocaleString("zh-CN", { timeZone: BUSINESS_TIME_ZONE, hour12: false })}</time>
        </>}
      </div>
      {(error || downloadError) && <div className={styles.warning} role="alert">
        <span>{error} {downloadError}</span>
        {error && status !== "内容超限" && <button type="button" onClick={() => session.current?.retry()}>重试同步</button>}
      </div>}
      <textarea ref={area} aria-label="共享文件内容" className={styles.text} readOnly={!revision}
        spellCheck={false} autoCapitalize="off" autoCorrect="off" wrap={/\.(csv|tsv)$/i.test(filename) ? "off" : "soft"}
        placeholder={revision ? "在这里输入内容，修改会自动同步" : ""} />
    </section>
  </ModalLayer>;
}
