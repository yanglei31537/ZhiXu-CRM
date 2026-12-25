"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Bot, CheckCircle2, ChevronRight, Clock3, LoaderCircle, MessageSquarePlus, Paperclip, Send } from "lucide-react";
import { openDesktopBusinessWindow, validateDesktopWindowTarget } from "../../lib/desktop-window";
import AssistantWindowFrame from "./AssistantWindowFrame";
import frame from "./AssistantWindow.module.css";
import AiMediaChat, { type AssistantModel } from "./AiMediaChat";
import mediaStyles from "./AiMediaChat.module.css";
import { canUsePrompt, canUseTool, growthIntent } from "../../lib/growth-navigation";
import GrowthAssistant, { type GrowthPrompt } from "./GrowthAssistant";
import AiCustomerMail from "./AiCustomerMail";
import AiCustomerImport from "./AiCustomerImport";
import AiDiagnostics from "./AiDiagnostics";
import { BatchInput, BatchReview } from "./AiBatch";
import AiBusinessDraftEditor from "./AiBusinessDraft";
import type { AiCapabilityId, AiCapabilityInfo, AiConversation, AiTask, AiCard, AiRowRef } from "../../lib/ai-assistant-types";
import styles from "./AiAssistant.module.css";

type Props = { role?: string; companyId: number; companyName: string; currentUserId: number; permissions: readonly string[]; module: string; moduleLabel: string; isSystemAdmin?: boolean; onOpenReview?: () => void; standalone?: boolean; initialConversationId?: string };
type Listing = { conversations: AiConversation[]; capabilities: AiCapabilityInfo[]; model: AssistantModel };
type MessagePayload = { action: "message"; companyId: number; conversationId: string; requestId: string; text: string; module: string; capability: AiCapabilityId | null; source?: AiRowRef };

async function assistantFetch<T>(url: string, signal: AbortSignal, body?: unknown): Promise<T> {
  const response = await fetch(url, { credentials: "include", cache: "no-store", signal,
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
  if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "AI 助手暂时不可用");
  return data as T;
}

function Evidence({ card, step, onPick, daily }: { card: AiCard; step: number; daily:boolean; onPick?: (index:number,label:string) => void }) {
  const pick = (row:Record<string,string>, index:number) => {
    const name = row.customer || (card.title === "客户档案" ? row.name : "");
    const code = row.customerCode || (card.title === "客户档案" ? row.code : "");
    if (!onPick || !code || !name) return null;
    return <button type="button" className={styles.pick} aria-label={"记跟进 · "+name} onClick={()=>onPick(index,name+" · "+code)}>记跟进</button>;
  };
  const selectable = onPick && card.rows.some((row,i)=>!!pick(row,i));
  return <div className={styles.card}>
    <strong>{step > 0 && <span>第 {step} 步 · </span>}{card.title}</strong>
    {daily && card.rows.map((row,i)=><div key={i} className={styles.person}>
      <span>{i+1}</span><div><b>{row.customer}</b> <small>{row.customerCode}</small><p>{row.reason} · {row.suggestion}</p>
      <small>最近跟进 {row.lastFollowDate || "暂无"}　最近下单 {row.lastOrderDate || "暂无"}　累计含税 ¥{row.totalAmount || "0"}</small></div>
      {pick(row,i)}
    </div>)}
    {!daily && !!card.rows.length && <div className={styles.tableWrap}><table><thead><tr><th>行</th>{selectable && <th>办理</th>}
      {card.columns.map(column => <th key={column.key}>{column.label}</th>)}
    </tr></thead><tbody>{card.rows.map((row, index) => <tr key={index}><td>{index + 1}</td>{selectable && <td>{pick(row,index)}</td>}
      {card.columns.map(column => <td key={column.key}>{row[column.key] || "—"}</td>)}
    </tr>)}</tbody></table></div>}
    {!card.rows.length && <p>暂无匹配记录</p>}
    <footer>{card.source}<br />{new Date(card.observedAt).toLocaleString("zh-CN")}
      {card.truncated && <> · 仅显示前 {card.rows.length} 条</>}</footer>
  </div>;
}

function AssistantWorkspace(props: Props) {
  const composer = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState<{source:AiRowRef;label:string}|null>(null);
  const [sheet,setSheet]=useState(false);
  const [importing, setImporting] = useState(false);
  const canImport = props.permissions.includes("customers.read") && props.permissions.includes("customers.write");
  const examples = [
    { label:"文字开单", text:"请为客户【客户编码】今天新建销售订单，商品【商品编码】，数量【数量】，含税单价【单价】元，税率【税率】%。", needs:["orders.read","orders.write","customers.read","products.read"] },
    { label:"客户资料", text:"按状态统计客户数量，再列出最近建档的 5 家待补全客户", needs:["customers.read"] },
    { label:"回访安排", text:"找出累计订单金额最高的客户，查最近 3 次跟进，再起草明天的回访待办", needs:["customers.read","orders.read","crm.read","customers.write"] },
    { label:"逾期账款", text:"按客户汇总已逾期的待收金额，列出欠款最多的前 5 家", needs:["finance.read","orders.read","customers.read"] },
    { label:"库存检查", text:"列出可用库存低于 5 的批次，按可用数量从少到多排序", needs:["inventory.read","products.read"] },
  ].filter(example => example.needs.every(permission => props.permissions.includes(permission)));
  const [open, setOpen] = useState(!!props.standalone);
  const [minimized, setMinimized] = useState(false);
  const [pendingReply, setPendingReply] = useState("");
  const [listing, setListing] = useState<Listing | null>(null);
  const [media, setMedia] = useState(false);
  const [growth, setGrowth] = useState(false);
  const [growthPrompt, setGrowthPrompt] = useState<GrowthPrompt>();
  const canGrowth = canUseTool("automation", props.permissions, props.role);
  const cloud = listing?.model.intakeProvider === "alibaba_bailian";
  const [conversationId, setConversationId] = useState("");
  const [tasks, setTasks] = useState<AiTask[]>([]);
  const [text, setText] = useState("");
  const [capability, setCapability] = useState<AiCapabilityId | "">("");
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [retryPayload, setRetryPayload] = useState<MessagePayload | null>(null);
  const [paperRetry, setPaperRetry] = useState<{ file: File; conversationId: string; requestId: string; fromChat?: boolean } | null>(null);
  const submittedPictures = useRef(new WeakSet<File>());
  const fileInput = useRef<HTMLInputElement>(null);
  const lifetime = useRef<AbortController | null>(null);
  const listEnd = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const initialized = useRef(!!props.initialConversationId);
  const selectedConversation = useRef(props.initialConversationId || "");
  const loadEpoch = useRef(0);
  const storageKey = `zhixu:ai-conversation:${props.currentUserId}:${props.companyId}`;
  const baseUrl = `/api/assistant?companyId=${props.companyId}`;

  useEffect(() => {
    const controller = new AbortController(); lifetime.current = controller;
    return () => { controller.abort(); lifetime.current = null; };
  }, []);

  const launch = useCallback(async (replyId?: string) => {
    if (open) {
      setMinimized(false);
      if (replyId && replyId !== selectedConversation.current) setPendingReply(replyId);
      else panel.current?.focus({ preventScroll: true });
      return;
    }
    const scope = lifetime.current;
    const result = await openDesktopBusinessWindow({
      companyId: props.companyId, userId: props.currentUserId,
      target: { module: "assistant", sourceModule: props.module, ...(replyId ? { conversationId: replyId } : {}) },
    });
    if (result.opened || !scope || scope.signal.aborted) return;
    // Popup blocked or an older desktop shell. Keep this page editable.
    if (replyId) {
      initialized.current = true;
      selectedConversation.current = replyId;
      setTasks([]); setConversationId(replyId);
    }
    setMinimized(false); setOpen(true);
  }, [open, props.companyId, props.currentUserId, props.module]);

  useEffect(() => {
    const showReply = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.companyId !== props.companyId) return;
      const target = validateDesktopWindowTarget({ module: "assistant", conversationId: detail.conversationId });
      if (target?.conversationId) void launch(target.conversationId);
    };
    window.addEventListener("zhixu-inbox-reply", showReply);
    return () => window.removeEventListener("zhixu-inbox-reply", showReply);
  }, [props.companyId, launch]);

  const loadConversation = useCallback(async (id: string, signal: AbortSignal) => {
    const epoch = ++loadEpoch.current;
    const view = await assistantFetch<{ tasks: AiTask[] }>(`${baseUrl}&conversationId=${encodeURIComponent(id)}`, signal);
    if (signal.aborted || epoch !== loadEpoch.current) return;
    setImporting(false); setTasks(view.tasks); setConversationId(id); selectedConversation.current = id;
    try { localStorage.setItem(storageKey, id); } catch { /* Storage is optional. */ }
  }, [baseUrl, storageKey]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    async function initialize() {
      setLoading(true); setError("");
      try {
        const result = await assistantFetch<Listing>(baseUrl, controller.signal);
        if (controller.signal.aborted) return;
        setListing(result);
        let saved = ""; try { saved = localStorage.getItem(storageKey) || ""; } catch { /* optional */ }
        const id = initialized.current ? selectedConversation.current : result.conversations.find(item => item.id === saved)?.id ?? result.conversations[0]?.id;
        initialized.current = true;
        if (id) await loadConversation(id, controller.signal);
      } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "加载失败"); }
      finally { if (!controller.signal.aborted) setLoading(false); }
    }
    void initialize();
    return () => controller.abort();
  }, [open, baseUrl, storageKey, loadConversation]);

  const running = tasks.some(task => task.status === "running");
  useEffect(() => {
    if (!open || !running || !conversationId || sending) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try { await loadConversation(conversationId, controller.signal); }
      catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "查询状态失败"); }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    timer = setTimeout(poll, 1500);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, running, conversationId, sending, loadConversation]);

  useEffect(() => {
    if (sheet || (!tasks.length && !sending)) listEnd.current?.parentElement?.scrollTo({ top: 0 });
    else listEnd.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [tasks, sending, sheet]);
  const busy = loading || sending || running;
  const locked = loading || sending || sheet;
  const canFollow = listing?.capabilities.some(c => c.id === "crm.followup");
  const canMail = listing?.capabilities.some(c => c.id === "crm.email");
  const canRank = listing?.capabilities.some(c => c.id === "crm.today");
  const dirty = () => !!panel.current?.querySelector('[data-draft-dirty="true"]');
  const unfinished = useCallback(() => !!(inFlight.current || running || importing || text.trim() || retryPayload || paperRetry ||
    panel.current?.querySelector('[data-draft-dirty="true"], [data-assistant-unsaved="true"]')),
    [running, importing, text, retryPayload, paperRetry]);
  useEffect(() => {
    if (!open) return;
    const guard = (event: BeforeUnloadEvent) => {
      if (!unfinished()) return;
      event.preventDefault(); event.returnValue = true;
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [open, unfinished]);
  function openAttachments(files: File[]) {
    setGrowth(false); setMedia(true);
    window.dispatchEvent(new CustomEvent("zhixu-assistant-files", {
      detail: { companyId: props.companyId, userId: props.currentUserId, files },
    }));
  }
  function protectDraft(){
    if(!dirty()) return false;
    setError("有手工修改尚未保存。请先保存草稿或刷新草稿后再继续。");
    return true;
  }
  function closePanel() {
    if (unfinished()) { setMinimized(true); return; }
    setPendingReply(""); setSelected(null); setCapability("");
    setGrowth(false); setGrowthPrompt(undefined); setMedia(false); setOpen(false);
  }

  async function selectConversation(id: string) {
    if (!id || locked || inFlight.current || !lifetime.current || protectDraft()) return;
    setSelected(null);setText("");
    setLoading(true); setError(""); setRetryPayload(null); setPaperRetry(null); setCapability("");
    try { await loadConversation(id, lifetime.current.signal); }
    catch (reason) { if (!lifetime.current?.signal.aborted) setError(reason instanceof Error ? reason.message : "加载失败"); }
    finally { if (lifetime.current) setLoading(false); }
  }

  function newConversation() {
    if (locked || inFlight.current || protectDraft()) return;
    setSelected(null);
    ++loadEpoch.current;
    selectedConversation.current = "";
    setImporting(false); setConversationId(""); setTasks([]); setText(""); setCapability(""); setError(""); setRetryPayload(null); setPaperRetry(null);
    try { localStorage.removeItem(storageKey); } catch { /* optional */ }
  }

  async function previewTable(rows:unknown[],requestId:string) {
    const signal = lifetime.current?.signal;
    if (!signal || busy || inFlight.current) throw new Error("当前请求仍在处理中。");
    inFlight.current=true;
    setSending(true); setError("");
    try {
      const id=conversationId || crypto.randomUUID();
      if(!conversationId){
        await assistantFetch("/api/assistant",signal,{action:"create",companyId:props.companyId,conversationId:id});
        if(signal.aborted)return;
        setConversationId(id);selectedConversation.current=id;
        try{localStorage.setItem(storageKey,id);}catch{/* optional */}
      }
      const {task}=await assistantFetch<{task:AiTask}>("/api/assistant/batch",signal,
        {action:"preview",companyId:props.companyId,conversationId:id,requestId,rows});
      if(signal.aborted)return;
      if(!task.result?.batch)throw new Error(task.result?.text||"请刷新会话确认预览结果。");
      setTasks(current=>[...current.filter(t=>t.id!==task.id),task]);
      setSheet(false);
      void assistantFetch<Listing>(baseUrl,signal).then(data=>{if(!signal.aborted)setListing(data);}).catch(()=>{});
    } finally { inFlight.current=false;setSending(false); }
  }

  async function send(existing?: MessagePayload, daily = false) {
    if (inFlight.current || busy || !lifetime.current || (!daily && !existing && !text.trim() && !capability) || protectDraft()) return;
    // Only route a fresh, automatic request. Existing drafts and follow-ups stay in their conversation.
    if (!daily && !existing && !capability && !selected && !editable && !pending) {
      const tool = growthIntent(text);
      if (tool) {
        if (!canGrowth || !canUsePrompt(tool, text, props.permissions, props.role)) {
          setError("当前岗位没有使用该经营工具的权限。");
          return;
        }
        setGrowthPrompt({ tool, phrase: text.trim(), seed: Date.now() });
        setMedia(false); setGrowth(true); setText(""); setError(""); setRetryPayload(null);
        return;
      }
    }
    const signal = lifetime.current.signal;
    inFlight.current = true; setSending(true); setError("");
    let payload: MessagePayload | undefined = existing;
    let confirmed = false;
    try {
      let id = existing?.conversationId || conversationId;
      if (!id) {
        id = crypto.randomUUID();
        await assistantFetch("/api/assistant", signal, { action: "create", companyId: props.companyId, conversationId: id });
        if (signal.aborted) return;
        setConversationId(id); selectedConversation.current = id;
        try { localStorage.setItem(storageKey, id); } catch { /* optional */ }
      }
      payload ??= { action: "message", companyId: props.companyId, conversationId: id, requestId: crypto.randomUUID(), text: daily ? "今天先联系谁？" : text.trim(), module: props.module, capability: daily ? "crm.today" : capability || null, ...(selected && !daily ? {source:selected.source}:{}) };
      setRetryPayload(payload);
      const response = await assistantFetch<{ task: AiTask }>("/api/assistant", signal, payload);
      if (signal.aborted) return;
      confirmed = true;
      if (response.task.result?.importCustomers && canImport) setImporting(true);
      if (!daily) { setText(""); setCapability(""); setSelected(null); }
      setRetryPayload(null);
      if (response.task.result?.replacesTaskId) await loadConversation(id, signal);
      else setTasks(current => [...current.filter(task => task.id !== response.task.id), response.task]);
      const result = await assistantFetch<Listing>(baseUrl, signal);
      if (!signal.aborted) setListing(result);
    } catch (reason) {
      if (!signal.aborted) { setError(reason instanceof Error ? reason.message : "发送失败，请刷新会话核对结果"); if (payload && !confirmed) setRetryPayload(payload); }
    } finally { inFlight.current = false; if (!signal.aborted) setSending(false); }
  }

  async function uploadPaper(file: File, previous?: NonNullable<typeof paperRetry>, fromChat = previous?.fromChat) {
    if (busy || inFlight.current || !lifetime.current) return;
    if (cloud && (file.type === "application/pdf" || file.size > 7 * 1024 * 1024)) { setError("百炼纸单识别支持 7MB 以内的照片，请先将 PDF 转成图片。"); return; }
    if (!file.size || file.size > 20 * 1024 * 1024) { setError("请选择 20MB 以内的照片或 PDF"); return; }
    const signal = lifetime.current.signal;
    inFlight.current = true; setSending(true); setError(""); setRetryPayload(null);
    let payload = previous;
    try {
      let id = previous?.conversationId || conversationId;
      if (!id) {
        id = crypto.randomUUID();
        await assistantFetch("/api/assistant", signal, { action: "create", companyId: props.companyId, conversationId: id });
        if (signal.aborted) return;
        setConversationId(id); selectedConversation.current = id;
        try { localStorage.setItem(storageKey, id); } catch { /* optional */ }
      }
      payload ??= { file, conversationId: id, requestId: crypto.randomUUID(), fromChat }; setPaperRetry(payload);
      const form = new FormData(); form.set("companyId", String(props.companyId)); form.set("conversationId", payload.conversationId); form.set("requestId", payload.requestId); form.set("file", payload.file);
      const response = await fetch("/api/assistant/paper", { method: "POST", body: form, signal, credentials: "include" });
      const body = await response.json(); if (!response.ok) throw new Error(body.error || "文件识别失败");
      if (signal.aborted) return;
      if (!body.task) throw new Error("请刷新会话核对识别结果");
      setTasks(current => [...current.filter(task => task.id !== body.task.id), body.task]); setPaperRetry(null);
      if (!fromChat) { setCapability(""); setText(""); }
      else if (body.task.status !== "failed") submittedPictures.current.add(file);
      payload = undefined;
      setListing(await assistantFetch<Listing>(baseUrl, signal));
    } catch (reason) { if (!signal.aborted) { setError(reason instanceof Error ? reason.message : "上传中断，请核对原请求"); if (payload) setPaperRetry(payload); } }
    finally { inFlight.current = false; if (!signal.aborted) setSending(false); }
  }
  function submit(event: FormEvent) { event.preventDefault(); void send(); }
  const latest = tasks.at(-1);
  const [expandedFor,setExpandedFor]=useState("");
  const awaitingReview=latest?.result?.batch && ["ready","partial"].includes(latest.result.batch.status);
  const compact=awaitingReview && expandedFor!==latest?.id && !error && !selected && !text;
  const pending = latest?.status === "needs_input" ? latest.result?.capability : null;
  const retry = latest?.result?.retryFollowup;
  const candidate = retry ? tasks.find(t=>t.id === retry.id && t.result?.draft?.revision === retry.revision) : latest;
  const editable = candidate?.result?.draft?.kind === "crm.followup" && candidate.result.draft.status === "draft";
  function transferPicture(file: File) {
    if (busy || inFlight.current || !listing) return;
    if (submittedPictures.current.has(file)) {
      window.alert("这张图片已提交，请到业务办理或审核中心核对，避免重复录单。");
      return;
    }
    if (paperRetry || retryPayload) {
      setGrowth(false); setMedia(false);
      window.alert("上次提交的结果待核对，请先在业务办理中核对原请求或重试。");
      return;
    }
    if (sheet || importing || dirty() || awaitingReview || selected || (pending && pending !== "orders.capture")) {
      window.alert("请先处理业务办理中的待办或草稿，再转订单审核。");
      return;
    }
    const service = cloud ? "已配置的百炼云端识别服务" : "公司配置的订单识别服务";
    if (!window.confirm("将「" + file.name + "」发送至" + service + "，生成待审核订单？\n仅提交这一张图片，不发送聊天内容或其他附件。审核通过后才会入库。")) return;
    setGrowth(false); setMedia(false);
    void uploadPaper(file, undefined, true);
  }
  return <>
    {!props.standalone && <button type="button" className={styles.trigger} aria-label="AI 助手" title="在独立窗口打开 AI 助手" onClick={() => void launch()}><Bot size={18} /><span>AI 助手</span></button>}
    {open && <AssistantWindowFrame panel={panel} standalone={props.standalone} minimized={minimized}
      onMinimize={() => setMinimized(true)} onRestore={() => setMinimized(false)} onClose={closePanel}>
        {pendingReply && pendingReply !== conversationId && <div className={frame.reply} role="status">
          客户邮件回复草稿已就绪。
          <button type="button" disabled={busy} onClick={() => {
            if (unfinished()) { window.alert("请先处理当前输入、附件或草稿，再切换到客户邮件。"); return; }
            setGrowth(false); setMedia(false); void selectConversation(pendingReply); setPendingReply("");
          }}>查看草稿</button>
          <button type="button" onClick={() => setPendingReply("")}>稍后</button>
        </div>}
        <div className={styles.context}><span>{props.companyName}</span><ChevronRight size={13} /><span>{props.moduleLabel}</span><small>仅本人会话</small></div>
        <div className={mediaStyles.modes} role="group" aria-label="助手模式">
          <button type="button" aria-pressed={!media && !growth} onClick={() => { setGrowth(false); setMedia(false); }}>业务办理</button>
          {canGrowth && <button type="button" aria-pressed={growth} onClick={() => {
            setMedia(false); setGrowth(true);
            setGrowthPrompt(previous => previous ?? { tool: "automation", phrase: "", seed: Date.now() });
          }}>经营助手</button>}
          <button type="button" aria-pressed={media} onClick={() => { setGrowth(false); setMedia(true); }}>自由对话 · 文件与图片</button>
        </div>
        <AiMediaChat visible={media} companyId={props.companyId} userId={props.currentUserId}
          onPaper={props.permissions.includes("intake.create") && props.permissions.includes("reviews.read") ? transferPicture : undefined}
          paperBusy={busy || !listing}
          model={listing?.model} refresh={async () => {
            const signal = lifetime.current?.signal;
            if (!signal) return;
            const updated = await assistantFetch<Listing>(baseUrl, signal);
            if (!signal.aborted) setListing(updated);
          }}/>
        {canGrowth && growthPrompt && <GrowthAssistant key={growthPrompt.seed} visible={growth} prompt={growthPrompt}
          companyId={props.companyId} currentUserId={props.currentUserId} role={props.role} permissions={props.permissions} />}
        <div hidden={media || growth} className={mediaStyles.business}
          onDragOver={event => {
            if (!media && !importing && event.dataTransfer.types.includes("Files")) {
              event.preventDefault(); event.dataTransfer.dropEffect = "copy";
            }
          }}
          onDrop={event => {
            if (media || importing || sheet || event.defaultPrevented || !event.dataTransfer.files.length) return;
            event.preventDefault(); openAttachments(Array.from(event.dataTransfer.files));
          }}
          onPaste={event => {
            if (media || importing || event.defaultPrevented || !event.clipboardData.files.length) return;
            event.preventDefault(); openAttachments(Array.from(event.clipboardData.files));
          }}>
        <div className={styles.history}><select aria-label="历史会话" value={conversationId} disabled={locked} onChange={event => void selectConversation(event.target.value)}><option value="">新会话</option>{listing?.conversations.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}{conversationId && !listing?.conversations.some(item => item.id === conversationId) && <option value={conversationId}>当前会话</option>}</select><button type="button" disabled={locked} onClick={newConversation}><MessageSquarePlus size={16} />新建</button><AiDiagnostics companyId={props.companyId} isSystemAdmin={props.isSystemAdmin === true} /></div>
        <div className={styles.messages} aria-live="polite" aria-busy={busy}>
          {!tasks.length && !sending && !importing && !sheet && <div className={styles.welcome}>
            <h3>今天要办什么？</h3>
            <p>可以先查数据，再连续办理。试试“找出上月销售额最高的客户，查看最近两次跟进，安排明天电话回访”。多笔录入或修改可直接用下方的表格批量办理。</p>
            {canFollow && <div className={styles.quick}>
              <button type="button" disabled={busy} onClick={()=>{setCapability("crm.followup");composer.current?.focus();}}>记沟通和回访</button>
              {canRank && <button type="button" disabled={busy} onClick={()=>void send(undefined,true)}>今天先联系谁</button>}
            </div>}
            {listing?.model.ready && <div className={styles.features}>{examples.map(item =>
              <button type="button" key={item.label} disabled={busy} onClick={() => { setText(item.text); setSelected(null);setCapability("");composer.current?.focus(); }}>
                <strong>{item.label}<ChevronRight size={14} /></strong><span>{item.text}</span>
              </button>)}</div>}
            <small>下方也可直接选择业务，手动查询或创建草稿。保存和确认前请核对客户、日期与金额。</small>
          </div>}
          {sheet && <BatchInput companyId={props.companyId} permissions={props.permissions} preview={previewTable} close={()=>setSheet(false)}/>}
          {!importing && !sheet && tasks.map(task => {
            const result = task.result;
            const cards = result?.cards ?? (result?.card ? [result.card] : []);
            return <div key={task.id} className={styles.turn}>
              <div className={styles.user}>{task.input || "开始查询"}</div>
              <div className={styles.answer}>
                <div className={styles.answerLabel}><Bot size={15} />智序助手<span>{result?.batch ? "按本人权限办理" : result?.guidance ? "未查业务数据" : cards.length ? "已查业务数据" : result?.mode === "model" ? "AI 识别" : "手动办理"}</span></div>
                {task.status === "running" ? <p><LoaderCircle size={15} className={styles.spinner} />正在处理，关闭面板后可继续查看。</p> : <>
                  {(!result?.batch || result.batch.status==="ready") && result?.draft?.status !== "posted" && (!result?.mail || result.mail.status === "draft") && <p>{result?.text}</p>}
                  {cards.map((card,i) => <Evidence key={i} card={card} step={cards.length > 1 ? i+1 : 0} daily={result?.capability === "crm.today"}
                    onPick={canFollow && !busy && task.status === "completed" ? (index,label)=>{
                      if(protectDraft())return;
                      setSelected({source:{taskId:task.id,card:i+1,row:index+1},label});setCapability("crm.followup");setError("");setRetryPayload(null);
                      composer.current?.focus();
                    }:undefined} />)}
                  {result?.importCustomers && canImport && <button type="button" className="secondary-btn" disabled={busy} onClick={() => {if(!protectDraft())setImporting(true);}}>选择客户表格</button>}
                  {result?.reviewId && <button type="button" className="primary-btn" onClick={() => { props.onOpenReview?.(); if (!props.standalone) setMinimized(true); }}>打开审核中心 · {result.reviewId}</button>}
                  {result?.mail && <AiCustomerMail companyId={props.companyId} taskId={task.id} initial={result.mail}
                    onChanged={mail=>setTasks(current=>current.map(t=>t.id===task.id && t.result ? {...t,result:{...t.result,mail}}:t))} />}
                  {result?.batch && <BatchReview companyId={props.companyId} taskId={task.id} plan={result.batch} disabled={busy}
                    change={batch=>setTasks(current=>current.map(t=>t.id===task.id && t.result ? {...t,result:{...t.result,batch}}:t))}/>}
                  {result?.draft && <AiBusinessDraftEditor companyId={props.companyId} taskId={task.id} initial={result.draft}
                    onChanged={draft=>setTasks(current=>current.map(t=>t.id===task.id && t.result ? {...t,result:{...t.result,draft}}:t))} />}
                  {!result?.batch && !result?.draft && !result?.mail && <div className={styles.taskStatus}>{task.status === "completed" ? <CheckCircle2 size={13} /> : <Clock3 size={13} />}
                    {({ completed: "处理完成", needs_input: "等待补充", unsupported: "需要更多信息", failed: "未完成" } as Record<string,string>)[task.status]}</div>}
                </>}
              </div>
            </div>;
          })}
          {importing && canImport && <AiCustomerImport key={props.companyId + "-" + conversationId} companyId={props.companyId} onClose={() => setImporting(false)} />}
          {sending && <div className={styles.working}><LoaderCircle size={15} className={styles.spinner} />正在理解需求、核对业务资料…</div>}
          <div ref={listEnd} />
        </div>
        {awaitingReview && !sheet && !importing && <div className={styles.history}>
          <button type="button" onClick={()=>setExpandedFor(compact ? latest?.id ?? "" : "")} disabled={!!text || !!selected || !!error}>{compact?"继续提问":"收起输入区"}</button>
          <button type="button" disabled={busy} onClick={()=>void selectConversation(conversationId)}>刷新办理进度</button>
        </div>}
        <div className={styles.composer} hidden={importing || sheet || !!compact}>
          {error && <div className={styles.error} role="alert">{error}<div>{paperRetry && <button type="button" disabled={busy} onClick={() => void uploadPaper(paperRetry.file, paperRetry)}>核对原文件请求 / 重试</button>}{retryPayload && <button type="button" disabled={busy} onClick={() => void send(retryPayload)}>核对原请求 / 重试</button>}<button type="button" disabled={busy || !conversationId} onClick={() => void selectConversation(conversationId)}>刷新会话</button></div></div>}
          <p className={styles.modelStatus} data-ready={listing?.model.ready}>{listing?.model.message || "正在读取公司 AI 服务配置…"}</p>
          {pending && <p className={styles.pending}>待补充：{listing?.capabilities.find(item => item.id === pending)?.prompt} 可以切换处理方式或新建会话。</p>}
          {selected ? <div className={styles.ref}>跟进客户 · {selected.label}<button type="button" disabled={busy} onClick={()=>{setSelected(null);setCapability("");setRetryPayload(null);}}>取消选择</button></div>
            : editable && <div className={styles.ref}>可以接着更正这份草稿，例如“回访改到后天”。</div>}
          <div className={styles.uploads}>
            <button type="button" className="secondary-btn" title="在自由对话中分析附件，保留当前业务输入" onClick={() => openAttachments([])}>
              <Paperclip size={14}/>添加附件
            </button>
            <button type="button" className="secondary-btn" disabled={busy || !!selected} onClick={()=>{if(!protectDraft()) setSheet(true);}}>表格批量办理</button>
            {canMail && <button type="button" className="secondary-btn" disabled={busy || !!selected} onClick={()=>{if(protectDraft())return;setCapability("crm.email");setRetryPayload(null);composer.current?.focus();}}>给客户发邮件</button>}{canRank && !!tasks.length && <button type="button" className="secondary-btn" disabled={busy} onClick={()=>void send(undefined,true)}>今天先联系谁</button>}{canImport && <button type="button" className="secondary-btn" disabled={busy} onClick={() => setImporting(true)}>导入客户表 · Excel / CSV</button>}
          {props.permissions.includes("intake.create") && props.permissions.includes("reviews.read") && <div><input ref={fileInput} type="file" hidden accept={cloud ? "image/jpeg,image/png,image/webp" : "image/jpeg,image/png,image/webp,application/pdf"} onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void uploadPaper(file); }} /><button type="button" className="secondary-btn" disabled={busy} onClick={() => fileInput.current?.click()}>{cloud ? "纸单图片 · 发至百炼识别" : "上传纸质单据 · 照片 / PDF"}</button></div>}</div><form onSubmit={submit}><label className={styles.mode}>处理方式<select aria-label="处理方式" value={capability} disabled={busy || !!selected} onChange={event => {setCapability(event.target.value as AiCapabilityId | "");setRetryPayload(null);}}><option value="">{pending ? "继续补充" : "自动分步办理"}</option>{listing?.capabilities.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><textarea ref={composer} aria-label="输入业务需求" placeholder={selected ? "不用重写客户名，直接粘贴通话内容和回访要求…" : capability ? listing?.capabilities.find(item => item.id === capability)?.prompt : "描述你的需求，Enter 发送，Shift+Enter 换行"} maxLength={2000} rows={3} value={text} disabled={busy} onChange={event => { setText(event.target.value); setRetryPayload(null); }} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} /><div className={styles.sendRow}><span>{text.length}/2000 · 业务权限随账号校验</span><button type="submit" disabled={busy || (!text.trim() && !capability) || !listing}>{sending ? <LoaderCircle size={16} className={styles.spinner} /> : <Send size={16} />}发送</button></div></form>
        </div>
        </div>
    </AssistantWindowFrame>}
  </>;
}

export default function AiAssistant(props: Props) {
  if (!props.permissions.includes("company.read")) return null;
  return <AssistantWorkspace {...props} key={`${props.currentUserId}:${props.companyId}:${props.isSystemAdmin}:${props.permissions.join(",")}`} />;
}
