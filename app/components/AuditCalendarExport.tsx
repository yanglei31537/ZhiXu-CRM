"use client";

import { Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { businessToday, isStrictCalendarDate } from "../../lib/business-date";
import styles from "./AuditCalendarExport.module.css";

type Props = { companyId: number; userId: number; query: string; entityFilter: string };
type Format = "txt" | "xlsx";

export default function AuditCalendarExport({ companyId, userId, query, entityFilter }: Props) {
  const [dateTo, setDateTo] = useState(() => businessToday());
  const [dateFrom, setDateFrom] = useState(() => dateTo.slice(0, 7) + "-01");
  const invalidDates = !isStrictCalendarDate(dateFrom) || !isStrictCalendarDate(dateTo)
    ? "请选择有效的开始日期和结束日期。" : dateFrom > dateTo ? "开始日期不能晚于结束日期。" : "";
  const [pending, setPending] = useState<Format | null>(null);
  const busy = pending !== null;
  const [result, setResult] = useState<{ key: string; error: boolean; text: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  const filters = { companyId, dateFrom, dateTo, query: query.trim(), entityFilter };
  const key = JSON.stringify(filters);
  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, [companyId, userId]);

  async function download(format: Format) {
    if (invalidDates || !companyId || active.current) return;
    const label = format === "txt" ? "TXT" : "Excel";
    const mime = format === "txt" ? "text/plain" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const controller = new AbortController();
    active.current = controller;
    setPending(format);
    setResult(null);
    try {
      const response = await fetch("/api/audit-logs/export", {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
        headers: { "Content-Type": "application/json", "X-Zhixu-Account": String(userId) },
        body: JSON.stringify({ ...filters, format }), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(90000)]),
      });
      if (controller.signal.aborted) return;
      if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || "本次下载失败，请稍后再试。");
      }
      if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== mime)
        throw new Error("服务器未返回 " + label + " 文件，已停止下载。");
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const name = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      const link = document.createElement("a");
      const filename = name ? decodeURIComponent(name) : "";
      link.download = filename.toLowerCase().endsWith("." + format) ? filename : "操作日记_" + dateFrom + "_" + dateTo + "." + format;
      const url = URL.createObjectURL(blob);
      try {
        link.href = url;
        document.body.appendChild(link);
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
      const period = dateFrom === dateTo ? dateFrom : dateFrom + " 至 " + dateTo;
      setResult({ key, error: false, text: period + " 共 " + response.headers.get("X-Export-Row-Count") +
        " 条，已发起 " + label + " 下载。" + (format === "txt" ? "可用记事本查看每日记录。" : "可打印黑白月历和操作明细。") });
    } catch (error) {
      if (controller.signal.aborted) return;
      const text = error instanceof Error && error.name === "TimeoutError" ? "下载超时，请缩小筛选范围。" :
        error instanceof Error && error.name === "Error" ? error.message : "下载中断，请检查连接后重试。";
      setResult({ key, error: true, text: label + " · " + text });
    } finally {
      if (active.current === controller) { active.current = null; setPending(null); }
    }
  }

  return <section className={styles.export} aria-label="下载操作日记">
    <div className={styles.line}>
      <label>开始日期<input type="date" required disabled={busy} aria-invalid={!!invalidDates}
        value={dateFrom} onChange={event => setDateFrom(event.target.value)} /></label>
      <label>结束日期<input type="date" required disabled={busy} aria-invalid={!!invalidDates}
        value={dateTo} onChange={event => setDateTo(event.target.value)} /></label>
      <button type="button" className="icon-text-btn" onClick={() => download("txt")} disabled={busy || !companyId || !!invalidDates}>
        <Download size={15} />{pending === "txt" ? "正在生成 TXT…" : "下载 TXT"}
      </button>
      <button type="button" className="icon-text-btn" onClick={() => download("xlsx")} disabled={busy || !companyId || !!invalidDates}>
        <Download size={15} />{pending === "xlsx" ? "正在生成 Excel…" : "下载 Excel"}
      </button>
    </div>
    <p className={styles.hint}>TXT 按天列出纯文字记录，Excel 提供黑白月历和明细。按北京时间计算，包含首尾两天，沿用关键词和对象筛选，忽略列表时间范围和分页。</p>
    {invalidDates && <p className={styles.error} role="alert">{invalidDates}</p>}
    {result?.key === key && <p className={result.error ? styles.error : styles.success}
      role={result.error ? "alert" : "status"}>{result.text}</p>}
  </section>;
}
