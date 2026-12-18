"use client";

import { Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { SettlementPaymentFilters } from "../../lib/settlement-payments-types";
import { SETTLEMENT_PAYMENT_OUTPUT_LIMITS as LIMITS, settlementPaymentFilterKey, settlementPaymentOutputUrl } from "../../lib/settlement-payments-output-model";

type Props = { companyId: number; filters: SettlementPaymentFilters; canExport: boolean; disabled?: boolean };
export default function SettlementPaymentsExportButton(props: Props) {
  return <ExportButton key={JSON.stringify([props.companyId, settlementPaymentFilterKey(props.filters), props.canExport, !!props.disabled])} {...props} />;
}
function ExportButton({ companyId, filters, canExport, disabled = false }: Props) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState("");
  const active = useRef(true), pending = useRef(false), controller = useRef<AbortController | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; controller.current?.abort(); }; }, []);
  if (!canExport) return null;
  async function download() {
    if (!active.current || pending.current || disabled || !canExport) return;
    pending.current = true; setBusy(true); setError(""); setMessage("");
    const abort = new AbortController(); controller.current = abort;
    try {
      const response = await fetch(settlementPaymentOutputUrl(companyId, filters), { credentials: "same-origin", cache: "no-store", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]) });
      if (!active.current) return;
      if (!response.ok) { const result = await response.json().catch(() => ({})); throw new Error(typeof result.error === "string" ? result.error : `导出失败（${response.status}）`); }
      const count = (key: string, maximum: number) => {
        const value = response.headers.get(key);
        if (value == null || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > maximum) throw new Error("导出文件完整性信息无效，未下载。");
        return Number(value);
      };
      const rows = count("X-Export-Row-Count", LIMITS.rows), summaries = count("X-Export-Summary-Count", LIMITS.rows), bytes = count("X-Output-Byte-Count", LIMITS.bytes);
      if (response.headers.get("X-Output-Company-Id") !== String(companyId) || response.headers.get("X-Output-Filter-Key") !== encodeURIComponent(settlementPaymentFilterKey(filters)) ||
        !response.headers.get("content-type")?.toLowerCase().startsWith("text/csv") || (rows === 0 ? summaries !== 0 : summaries < 1 || summaries > rows)) throw new Error("导出格式、公司或筛选范围不一致，未下载。");
      const blob = await response.blob(); if (!active.current) return;
      if (!blob.size || blob.size !== bytes || blob.size > LIMITS.bytes) throw new Error("导出文件为空、不完整或超过8MiB，未下载。");
      const prefix = new Uint8Array(await blob.slice(0, 3).arrayBuffer()); if (!active.current) return;
      if (prefix[0] !== 0xef || prefix[1] !== 0xbb || prefix[2] !== 0xbf) throw new Error("导出文件缺少中文编码标识，未下载。");
      const encoded = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/)?.[1];
      const filename = (encoded ? decodeURIComponent(encoded) : "收付款记录.csv").replace(/[\\/:*?"<>|\r\n\u0000-\u001f\u007f]/g, "_").slice(0, 180);
      if (!filename.toLowerCase().endsWith(".csv")) throw new Error("导出文件名称类型不正确，未下载。");
      const href = URL.createObjectURL(blob), anchor = document.createElement("a");
      try { anchor.href = href; anchor.download = filename; document.body.appendChild(anchor); anchor.click(); }
      finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(href), 60000); }
      setMessage(`已生成全部匹配的 ${rows} 条收付款记录（不限当前页），浏览器将处理下载。`);
    } catch (cause) { if (active.current) setError(cause instanceof Error ? cause.message : "导出失败，请重试。"); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  }
  return <div data-settlement-payments-export>
    <button type="button" className="secondary-btn" disabled={disabled || busy} onClick={() => void download()} title="按收付款业务日期及当前筛选导出全部匹配记录，最多20,000条/8MiB；不是实时银行余额。"><Download size={15} />{busy ? "正在生成…" : "导出当前筛选收付款"}</button>
    {error && <p className="form-error" role="alert">{error}</p>}{message && <p className="muted" role="status">{message}</p>}
  </div>;
}
