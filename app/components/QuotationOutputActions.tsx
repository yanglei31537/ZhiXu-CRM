"use client";

import { Download, Printer } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Props = { companyId: number; quotationId: number; revision: number; canExport: boolean; disabled?: boolean };
export default function QuotationOutputActions(props: Props) { return <OutputActions key={`${props.companyId}:${props.quotationId}:${props.revision}`} {...props} />; }
function OutputActions({ companyId, quotationId, revision, canExport, disabled = false }: Props) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState("");
  const controller = useRef<AbortController | null>(null), active = useRef(true), pending = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; controller.current?.abort(); }; }, []);
  if (!canExport) return null;
  const url = (format: string) => `/api/quotations/document?${new URLSearchParams({ companyId: String(companyId), id: String(quotationId), revision: String(revision), format })}`;
  async function download() {
    if (pending.current || disabled) return;
    pending.current = true; setBusy(true); setError(""); setMessage("");
    const abort = new AbortController(); controller.current = abort;
    try {
      const response = await fetch(url("csv"), { credentials: "same-origin", cache: "no-store", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]) });
      if (!response.ok) { const result = await response.json().catch(() => ({})); throw new Error(result.error || `导出失败（${response.status}）`); }
      if (!response.headers.get("content-type")?.startsWith("text/csv") || response.headers.get("X-Quotation-Revision") !== String(revision)) throw new Error("报价文件格式或版本不一致，未下载，请刷新后重试。");
      const blob = await response.blob(); if (!active.current) return;
      const href = URL.createObjectURL(blob), anchor = document.createElement("a");
      const filename = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/)?.[1];
      anchor.href = href; anchor.download = filename ? decodeURIComponent(filename) : `报价-${quotationId}-v${revision}.csv`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(href), 60000);
      setMessage(`已生成 v${revision} 本单 ${response.headers.get("X-Export-Row-Count") || ""} 行明细，浏览器将处理下载。`);
    } catch (failure) { if (active.current) setError(failure instanceof Error && !["AbortError", "TimeoutError"].includes(failure.name) ? failure.message : "输出超时，未下载完整文件，请重试。"); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  }
  return <div data-quotation-output-actions>
    <div className="button-row" style={{ flexWrap: "wrap" }}>
      <a className="secondary-btn" href={disabled || busy ? undefined : url("html")} target="_blank" rel="noopener noreferrer" aria-disabled={disabled || busy} tabIndex={disabled || busy ? -1 : 0}><Printer size={15} />打印预览</a>
      <button type="button" className="secondary-btn" disabled={disabled || busy} onClick={() => void download()}><Download size={15} />{busy ? "正在生成…" : "导出本单明细"}</button>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}{message && <p className="muted" role="status">{message}</p>}
  </div>;
}
