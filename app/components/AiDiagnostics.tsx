"use client";

import { useEffect, useState } from "react";
import { Bug, X } from "lucide-react";
import ModalLayer from "./ModalLayer";
import type { AiDiagnostic } from "../../lib/ai-assistant-diagnostics";
import styles from "./AiDiagnostics.module.css";

type View = { page: number; total: number; tasks: { id: string; conversationId: string; actor: string; module: string; createdAt: string; summary: string; diagnostic: AiDiagnostic | null }[] };

function DiagnosticPanel({ companyId, onClose }: { companyId: number; onClose: () => void }) {
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      setLoading(true); setError(""); setView(null);
      try {
        const response = await fetch(`/api/assistant/diagnostics?companyId=${companyId}&page=${page}`, { credentials: "include", cache: "no-store", signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "读取诊断失败");
        if (!controller.signal.aborted) setView(data);
      } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "读取失败"); }
      finally { if (!controller.signal.aborted) setLoading(false); }
    })();
    return () => controller.abort();
  }, [companyId, page, revision]);
  return <ModalLayer className={`modal-layer ${styles.layer}`} onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); onClose(); } }}>
    <button type="button" className="modal-backdrop" aria-label="关闭 AI 诊断" onClick={onClose} />
    <section className={styles.panel} role="dialog" aria-modal="true" aria-labelledby="ai-diagnostic-title">
      <header><div><h2 id="ai-diagnostic-title">AI 诊断 · 系统管理员</h2><p>当前公司的失败任务；诊断已脱敏，不展示请求密钥。供应商响应最多保留 8 KiB。</p></div><button type="button" className="icon-only" aria-label="关闭 AI 诊断" onClick={onClose}><X size={20} /></button></header>
      <div className={styles.body} aria-busy={loading}>
        {loading && <p role="status">正在读取诊断…</p>}{error && <p role="alert">{error}</p>}
        {view && !view.tasks.length && <p>当前公司暂无失败任务。</p>}
        {view?.tasks.map(task => <article key={task.id}>
          <h3>{task.actor} · {new Date(task.createdAt).toLocaleString("zh-CN")}</h3><p>{task.summary}</p>
          <small>任务：{task.id}<br />会话：{task.conversationId} · 模块：{task.module}</small>
          {task.diagnostic ? <>
            <p>阶段：{task.diagnostic.stage}{task.diagnostic.httpStatus ? ` · HTTP ${task.diagnostic.httpStatus}` : ""}</p>
            <pre>{task.diagnostic.name}: {task.diagnostic.message}</pre>
            {task.diagnostic.providerBody && <><strong>供应商响应（已脱敏）</strong><pre>{task.diagnostic.providerBody}</pre></>}
            {task.diagnostic.causes.map((cause, index) => <div key={index}><p>原因 {index + 1}{cause.code ? ` · ${cause.code}` : ""}</p><pre>{cause.name}: {cause.message}</pre></div>)}
            <details><summary>查看完整诊断与错误堆栈</summary><pre>{JSON.stringify(task.diagnostic, null, 2)}</pre></details>
          </> : <p className={styles.legacy}>这条历史记录没有保存详细诊断，无法还原当时的原始错误。升级后新发生的失败才会记录详细信息。</p>}
        </article>)}
      </div>
      <footer><button type="button" disabled={loading} onClick={() => setRevision(value => value + 1)}>刷新</button><span>第 {page} 页 · {view?.total ?? "—"} 条</span><button type="button" disabled={loading || page <= 1} onClick={() => setPage(value => value - 1)}>上一页</button><button type="button" disabled={loading || !view || page * 20 >= view.total} onClick={() => setPage(value => value + 1)}>下一页</button></footer>
    </section>
  </ModalLayer>;
}

export default function AiDiagnostics({ companyId, isSystemAdmin }: { companyId: number; isSystemAdmin: boolean }) {
  const [open, setOpen] = useState(false);
  if (!isSystemAdmin) return null;
  return <><button type="button" className={styles.trigger} onClick={() => setOpen(true)}><Bug size={15} />AI 诊断</button>{open && <DiagnosticPanel key={companyId} companyId={companyId} onClose={() => setOpen(false)} />}</>;
}
