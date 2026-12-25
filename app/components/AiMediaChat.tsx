"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUp, Check, ChevronDown, Copy, FileText, FileUp, Image as Photo, LoaderCircle, Paperclip, RefreshCw, Square, Table2, Trash2, X } from "lucide-react";
import { ATTACHMENT_HINT, FILE_ACCEPT, MAX_FILES, MAX_TOTAL_BYTES, validateFileSelection, type ChatAttachment } from "../../lib/assistant-attachments";
import { DocumentInputError, validateQuestion } from "../../lib/assistant-document";
import styles from "./AiMediaChat.module.css";

export type AssistantModel = {
  ready: boolean; message: string; serviceName: string; model: string; target: string; intakeProvider: string | null;
};

type Props = { companyId: number; userId: number; model?: AssistantModel; refresh: () => Promise<void>; visible: boolean; onPaper?: (file: File) => void; paperBusy?: boolean };
type Exchange = { id: number; question: string; answer: string; files: string[] };
type PendingFile = { id: number; file: File; sent: boolean };
type FileEvent = { companyId: number; userId: number; files: File[] };

const summary = "请按附件逐一概括要点，并列出需要核实的地方。";
const examples = [
  ["对比报价", "对比这几份报价中的含税单价、交期和付款条件，将差异列成清单。"],
  ["核对表格", "核对表格里的单价、数量和金额，标出疑似重复或计算不一致的行。"],
  ["整理纪要", "请把这份沟通记录整理为会议结论、待办事项、负责人和截止日期。"],
];

function sizeLabel(bytes: number) {
  return bytes < 1048576 ? Math.ceil(bytes / 1024) + " KB" : +(bytes / 1048576).toFixed(1) + " MB";
}

function fileSize(files: PendingFile[]) {
  return files.reduce((size, entry) => size + entry.file.size, 0);
}

function clipboardFile(file: File, id: number) {
  const extension = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[file.type];
  if (!extension || !/^(?:image|blob|screenshot|截图)?(?:\.(?:jpe?g|png|webp))?$/i.test(file.name)) return file;
  return new File([file], "粘贴图片-" + id + "." + extension, { type: file.type });
}

// Keep only the File in memory. Do not decode or render untrusted file contents in the browser.
function encode(file: File, signal: AbortSignal): Promise<ChatAttachment> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const reader = new FileReader();
    const abort = () => reader.abort();
    signal.addEventListener("abort", abort, { once: true });
    reader.onloadend = () => {
      signal.removeEventListener("abort", abort);
      const result = reader.result;
      if (signal.aborted) reject(signal.reason);
      else if (typeof result !== "string" || !result.includes(",")) reject(new DocumentInputError("文件读取失败，请重新选择。"));
      else resolve({ name: file.name, data: result.slice(result.indexOf(",") + 1) });
    };
    reader.readAsDataURL(file);
  });
}

function Message({ turn }: { turn: Exchange }) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const answer = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copyAnswer() {
    try {
      await navigator.clipboard.writeText(turn.answer);
      setManual(false);
      setCopied(true);
    } catch {
      // Some desktop policies disable clipboard writes. Leave the answer selected for Ctrl+C.
      if (answer.current) window.getSelection()?.selectAllChildren(answer.current);
      setManual(true);
    }
  }

  return <article className={styles.turn}>
    <div className={styles.question}>
      {turn.files.length > 0 && <small><Paperclip size={12} />{turn.files.join("、")}</small>}
      {turn.question}
    </div>
    <div className={styles.answerTitle}>
      <strong>智序 AI</strong>
      <button type="button" onClick={copyAnswer} aria-label="复制回答">
        {copied ? <Check size={14}/> : <Copy size={14}/>}{copied ? "已复制" : manual ? "已选中，按 Ctrl+C" : "复制"}
      </button>
    </div>
    <p ref={answer} className={styles.answer}>{turn.answer}</p>
  </article>;
}

export default function AiMediaChat(props: Props) {
  return <Conversation key={props.userId + "-" + props.companyId} {...props} />;
}

function Conversation({ companyId, userId, model, refresh, visible, onPaper, paperBusy }: Props) {
  const [question, setQuestion] = useState("");
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [messages, setMessages] = useState<Exchange[]>([]);
  const [boundTarget, setBoundTarget] = useState("");
  const [status, setStatus] = useState<"ready" | "refreshing" | "reading" | "waiting">("ready");
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [showFormats, setShowFormats] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const active = useRef<AbortController | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const sequence = useRef(0);
  const busy = status !== "ready";
  const sending = status === "waiting" || status === "reading";
  const hasData = !!(question.trim() || files.length || messages.length);
  const changed = !!(hasData && boundTarget && boundTarget !== model?.target);
  const canSubmit = !!(model?.ready && !changed && !busy && !confirmClear && (files.length || question.trim()));

  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!visible) return;
    const el = thread.current;
    if (el) el.scrollTop = el.scrollHeight;
    if (!busy) composer.current?.focus({ preventScroll: true });
  }, [messages, visible, busy]);

  function clear() {
    setFiles([]); setMessages([]); setQuestion(""); setBoundTarget("");
    setError(""); setConfirmClear(false); setShowFormats(false);
  }

  const add = useCallback((incoming: File[], pasted = false) => {
    if (active.current || busy || !incoming.length) return;
    if (changed) { setError("请先清空上个服务的对话和附件。"); return; }
    if (incoming.length + files.length > MAX_FILES) { setError("最多同时添加 " + MAX_FILES + " 个文件。"); return; }
    const additions: PendingFile[] = [];
    const rejected: string[] = [];
    let total = fileSize(files);
    for (const [index, original] of incoming.entries()) {
      const id = ++sequence.current;
      const file = pasted ? clipboardFile(original, id) : original;
      try {
        validateFileSelection(file.name, file.size);
        if (total + file.size > MAX_TOTAL_BYTES) throw new Error("附件合计不能超过 " + sizeLabel(MAX_TOTAL_BYTES) + "。");
        additions.push({id, file, sent: false});
        total += file.size;
      } catch (reason) {
        rejected.push("第 " + (index + 1) + " 个文件未添加。" + (reason instanceof Error ? reason.message : "文件不受支持。"));
      }
    }
    if (additions.length) {
      if (!hasData || !boundTarget) setBoundTarget(model?.target ?? "");
      setFiles([...files, ...additions]);
      setShowFormats(false); setConfirmClear(false);
      composer.current?.focus({ preventScroll: true });
    }
    setError(rejected.join("\n"));
  }, [boundTarget, busy, changed, files, hasData, model?.target]);

  // The business tab can hand off a drop or paste without moving its draft into chat.
  useEffect(() => {
    function handoff(event: Event) {
      const detail = (event as CustomEvent<FileEvent>).detail;
      if (detail?.companyId !== companyId || detail.userId !== userId || busy || changed) return;
      if (!Array.isArray(detail.files) || !detail.files.every(file => file instanceof File)) return;
      if (detail.files.length) add(detail.files, true);
      else picker.current?.click();
    }
    window.addEventListener("zhixu-assistant-files", handoff);
    return () => window.removeEventListener("zhixu-assistant-files", handoff);
  }, [add, userId, companyId, busy, changed]);

  function stop() {
    active.current?.abort();
    active.current = null;
    setStatus("ready");
    setError(status === "reading" ? "已停止读取文件，草稿已保留。" : "已停止等待回复，草稿已保留。服务可能已收到请求。");
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || !model?.ready || active.current) return;
    const prompt = question.trim() || summary;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setError(""); setShowFormats(false); setBoundTarget(model.target);
    try {
      validateQuestion(prompt);
      const attachments: ChatAttachment[] = [];
      if (files.length) setStatus("reading");
      for (const {file} of files) attachments.push(await encode(file, signal));
      signal.throwIfAborted();
      setStatus("waiting");
      const history = messages.slice(-3).map(({question, answer}) => ({question, answer}));
      const response = await fetch("/api/assistant/media?companyId=" + companyId, {
        method: "POST", credentials: "same-origin", redirect: "error", signal,
        headers: { "Content-Type": "application/json", "X-Zhixu-Account": String(userId) },
        body: JSON.stringify({ target: model.target, question: prompt, attachments, history }),
      });
      if (signal.aborted) return;
      if (response.status === 401) {
        clear();
        window.dispatchEvent(new Event("zhixu-auth-expired"));
        return;
      }
      const data = await response.json().catch(() => null);
      if (signal.aborted) return;
      if (!response.ok || typeof data?.answer !== "string" || !data.answer.trim()) {
        setError(typeof data?.error === "string" ? data.error : "暂时无法回答，请检查服务后重试。");
        return;
      }
      const turn = { id: ++sequence.current, question: prompt, files: files.map(item => item.file.name), answer: data.answer };
      setMessages(current => [...current.slice(-49), turn]);
      setFiles(files.map(entry => ({...entry, sent: true})));
      setQuestion("");
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof DocumentInputError ? reason.message : "连接中断，请检查 AI 服务后重试。");
    } finally {
      if (active.current === controller) { active.current = null; setStatus("ready"); }
    }
  }

  async function reload() {
    if (busy || active.current) return;
    setStatus("refreshing"); setError("");
    try { await refresh(); } catch { setError("刷新失败，请检查登录状态。"); }
    finally { setStatus("ready"); }
  }

  return <section hidden={!visible} className={styles.workspace} aria-label="自由对话"
    data-assistant-unsaved={!!question.trim() || files.some(entry => !entry.sent) || sending}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault(); event.stopPropagation();
      event.dataTransfer.dropEffect = busy || changed ? "none" : "copy";
      setDragging(!busy && !changed);
    }}
    onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
    }}
    onDrop={event => {
      event.preventDefault(); event.stopPropagation(); setDragging(false);
      add(Array.from(event.dataTransfer.files));
    }}
    onPaste={event => {
      const incoming = Array.from(event.clipboardData.files);
      if (!incoming.length) for (const item of Array.from(event.clipboardData.items)) {
        const file = item.kind === "file" && item.getAsFile();
        if (file) incoming.push(file);
      }
      if (!incoming.length) return;
      event.preventDefault(); event.stopPropagation();
      add(incoming, true);
    }}>
    {dragging && <div className={styles.drop}><FileUp size={28}/>松开鼠标添加附件</div>}
    <div className={styles.toolbar}>
      <div className={styles.model} data-ready={model?.ready}
        title={model?.ready ? model.serviceName + " · " + model.model : model?.message}>
        {model?.ready ? model.serviceName + " · " + model.model : model ? "请在系统设置中启用 AI 服务" : "正在读取 AI 服务…"}
      </div>
      <button type="button" className={styles.refresh} disabled={busy} onClick={reload} title="刷新配置" aria-label="刷新配置">
        <RefreshCw size={14} className={status === "refreshing" ? styles.spin : undefined}/><span>刷新配置</span>
      </button>
      <button type="button" disabled={busy || !hasData} onClick={()=>setConfirmClear(true)} aria-label="清空对话">
        <Trash2 size={14}/>清空
      </button>
    </div>
    {confirmClear && <div className={styles.warning} role="alert">
      <span>清空当前对话、附件和草稿？</span>
      <button type="button" onClick={()=>setConfirmClear(false)}>取消</button>
      <button type="button" onClick={clear}>确认清空</button>
    </div>}
    {changed && !confirmClear && <div className={styles.warning} role="alert">
      <span>助手服务已变化，旧对话和附件不会转交。请清空后再使用新服务。</span>
      <button type="button" disabled={busy} onClick={clear}>清空并切换</button>
    </div>}
    <div ref={thread} className={styles.thread} role="log" aria-label="对话记录" aria-live="polite">
      {!messages.length && !sending && <div className={styles.empty}>
        <h3>想聊点什么？</h3>
        <p>直接提问，或者把文件拖到这里。可以一次对比多份资料，也可以按 Ctrl+V 粘贴截图。</p>
        <div className={styles.examples}>
          {examples.map(([label, prompt]) => <button key={label} type="button"
            disabled={busy || changed || confirmClear || !!question.trim()} title={prompt}
            onClick={() => {
              if (!hasData) setBoundTarget(model?.target ?? "");
              setQuestion(prompt);
              composer.current?.focus();
            }}>{label}</button>)}
        </div>
      </div>}
      {messages.map(turn => <Message key={turn.id} turn={turn}/>)}
      {sending && <div className={styles.progress} role="status">
        <LoaderCircle size={16} className={styles.spin}/>{status === "reading" ? "正在读取附件…" : "正在等待回答…"}
      </div>}
    </div>
    <form className={styles.composer} onSubmit={send}>
      {error && <div role="alert" className={styles.warning}>
        <span>{error}</span>
        <button type="button" aria-label="关闭提示" onClick={()=>setError("")}><X size={14}/></button>
      </div>}
      <div className={styles.inputBox}>
        {files.length > 0 && <>
          <div className={styles.filesHeader}>
            <span>{files.length}/{MAX_FILES} 个 · {sizeLabel(fileSize(files))} · 追问时一同发送</span>
            <button type="button" disabled={busy} onClick={()=>{setFiles([]); setError("");}}>移除全部</button>
          </div>
          <ul className={styles.files} aria-label="本次发送的附件">
            {files.map(({id,file}) => {
              const Icon = /\.(jpe?g|png|webp)$/i.test(file.name) ? Photo : /\.(csv|xlsx|tsv|ods)$/i.test(file.name) ? Table2 : FileText;
              const canTransfer = onPaper && Icon === Photo && ["image/jpeg", "image/png", "image/webp"].includes(file.type);
              return <li key={id} title={file.name} className={canTransfer ? styles.paperRow : undefined}>
                <Icon size={15}/><bdi>{file.name}</bdi><small>{sizeLabel(file.size)}</small>
                {canTransfer && <button type="button" className={styles.toReview} disabled={busy || changed || confirmClear || paperBusy}
                  title="确认后仅将这张图片发送至公司配置的订单识别服务" onClick={() => onPaper(file)}>转订单审核</button>}
                <button type="button" disabled={busy} aria-label={"移除附件 " + file.name}
                  onClick={()=>{setFiles(items=>items.filter(item=>item.id!==id)); setError("");}}><X size={14}/></button>
              </li>;
            })}
          </ul>
        </>}
        <textarea ref={composer} value={question} maxLength={4000} rows={2}
          aria-label="输入问题" disabled={busy || changed || confirmClear}
          placeholder={files.length ? "说说你的需求，留空可直接总结附件" : messages.length ? "继续追问，或添加新文件…" : "输入问题，也可以粘贴截图…"}
          onChange={event => {
            if (!hasData || !boundTarget) setBoundTarget(model?.target ?? "");
            setQuestion(event.target.value); setError("");
          }}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (!event.repeat && canSubmit) event.currentTarget.form?.requestSubmit();
          }}/>
        <div className={styles.actions}>
          <input type="file" multiple hidden ref={picker} accept={FILE_ACCEPT} aria-label="选择文件或图片"
            onChange={event=>{add(Array.from(event.target.files ?? [])); event.target.value = "";}}/>
          <button type="button" className={styles.attach} disabled={busy || changed || confirmClear || files.length >= MAX_FILES}
            onClick={()=>picker.current?.click()} title="选择一个或多个文件"><Paperclip size={16}/>添加附件</button>
          <button type="button" aria-expanded={showFormats} onClick={()=>setShowFormats(value=>!value)}>
            支持格式<ChevronDown size={13}/>
          </button>
          <span className={styles.count}>{question.length > 3500 ? question.length + "/4000" : "Shift+Enter 换行"}</span>
          {sending
            ? <button type="button" className={styles.stop} onClick={stop}><Square size={12} fill="currentColor"/>停止</button>
            : <button type="submit" className={styles.send} disabled={!canSubmit}><ArrowUp size={16}/>
              {files.length && !question.trim() ? "总结" : "发送"}
            </button>}
        </div>
      </div>
      {showFormats && <div className={styles.formats}>
        <p>{ATTACHMENT_HINT}</p>
        <p>可用扩展名 {FILE_ACCEPT.replaceAll(".", "").replaceAll(",", "、")}</p>
      </div>}
      <small className={styles.notice}>
        只读对话 · 发送本次附件和最近 3 轮问答 · 关闭后清空
        {files.some(f => /\.pdf$/i.test(f.file.name)) && <strong>PDF 将按原文件发送，请先移除敏感信息。</strong>}
      </small>
    </form>
  </section>;
}
