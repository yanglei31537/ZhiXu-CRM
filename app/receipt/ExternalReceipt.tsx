"use client";

import { useEffect, useRef, useState } from "react";
import { ReceiptReply, ReceiptView, type ReplyInput } from "../components/QuotationReceiptView";
import { decisions, type ReceiptSnapshot } from "../../lib/quotation-receipts";
import styles from "../components/ReceiptsPanel.module.css";

type Document = { snapshot: ReceiptSnapshot; expiresOn: string };

async function request<T>(token: string, signal: AbortSignal, reply?: ReplyInput): Promise<T> {
  const result = await fetch("/api/growth/receipts/respond", {
    method: "POST", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, action: reply ? "respond" : "view", ...reply }),
  });
  if (result.status === 410) throw new Error("gone");
  if (!result.ok) throw new Error("failed");
  return result.json();
}

export default function ExternalReceipt() {
  const token = useRef(""), lock = useRef(false), operation = useRef<AbortController | null>(null);
  const [data, setData] = useState<Document | null>(null), [busy, setBusy] = useState(false);
  const [error, setError] = useState(""), [done, setDone] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    // Fragments never enter HTTP request paths. Keep the value in this component only.
    if (location.hash) {
      token.current = location.hash.slice(1);
      history.replaceState(history.state, "", location.pathname);
    }
    // Opening another link in the same tab can be a fragment-only navigation.
    // Never leave the previous quote or its reply form bound to the new link.
    function changeLink() {
      if (location.hash) location.reload();
    }
    window.addEventListener("hashchange", changeLink);
    const controller = new AbortController();
    void request<Document>(token.current, controller.signal).then(value => {
      if (!controller.signal.aborted) setData(value);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason.message === "gone" ? "链接已失效或已回复，请联系报价方核实。" : "暂时无法读取报价，请重试。");
    });
    return () => {
      window.removeEventListener("hashchange", changeLink);
      controller.abort(); operation.current?.abort();
    };
  }, [attempt]);

  async function reply(input: ReplyInput) {
    if (lock.current) return;
    lock.current = true;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true); setError("");
    try {
      const result = await request<{ confirmed: boolean; createdAt: string }>(token.current, controller.signal, input);
      if (!result.confirmed || !result.createdAt) throw new Error("failed");
      if (controller.signal.aborted) return;
      token.current = "";
      setDone("已记录您的回复「" + decisions[input.decision] + "」 · " + new Date(result.createdAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) + "（北京时间）");
      setData(null);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof Error && reason.message === "gone") {
        setData(null); setError("链接已失效或已回复，请联系报价方核实。");
      } else setError("未能确认回复结果，请重试或联系报价方核实。");
    } finally {
      lock.current = false;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <main className={styles.external}>
    <h1>报价确认</h1>
    {done && <p role="status" className={styles.success}>{done}</p>}
    {!done && !data && !error && <p role="status">正在读取报价…</p>}
    {data && <>
      <p className={styles.hint}>请在 {data.expiresOn} 当日结束前回复（北京时间）。请勿转发此链接。</p>
      <ReceiptView snapshot={data.snapshot} />
      <ReceiptReply busy={busy} onSubmit={reply} />
    </>}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {error.startsWith("暂时") && <button type="button" className={styles.secondary} onClick={() => {
      setError(""); setAttempt(value => value + 1);
    }}>重新读取</button>}
  </main>;
}
