"use client";

import { Download, Printer } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Props = { companyId: number; canExport: boolean; disabled?: boolean } & (
  { openingId: number; revision: number; q?: never; status?: never; warehouseId?: never } |
  { openingId?: never; revision?: never; q: string; status: string; warehouseId: string }
);
export default function InventoryOpeningOutputActions(props: Props) {
  return <OutputActions key={JSON.stringify([props.companyId, props.openingId, props.revision, props.q, props.status, props.warehouseId, props.canExport])} {...props} />;
}
function OutputActions(props: Props) {
  const { companyId, canExport, disabled = false, openingId, revision } = props;
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState("");
  const controller = useRef<AbortController | null>(null), active = useRef(true), pending = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; controller.current?.abort(); }; }, []);
  if (!canExport) return null;
  const params = new URLSearchParams({ companyId: String(companyId) });
  if (openingId) { params.set("id", String(openingId)); params.set("revision", String(revision)); }
  else { params.set("q", props.q!); params.set("status", props.status!); params.set("warehouseId", props.warehouseId!); }
  const url = (format: string) => `/api/inventory/opening/output?${params}&format=${format}`;
  async function download() {
    if (pending.current || disabled || !canExport) return;
    pending.current = true; setBusy(true); setError(""); setMessage("");
    const abort = new AbortController(); controller.current = abort;
    try {
      const response = await fetch(url("csv"), { credentials: "same-origin", cache: "no-store", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]) });
      if (!response.ok) { const result = await response.json().catch(() => ({})); throw new Error(typeof result.error === "string" ? result.error : `导出失败（${response.status}）`); }
      const rowCount = response.headers.get("X-Export-Row-Count"), hash = response.headers.get("X-Snapshot-SHA256");
      if (!response.headers.get("content-type")?.startsWith("text/csv") || !hash || !/^[a-f0-9]{64}$/.test(hash) || !rowCount || !/^\d+$/.test(rowCount) || response.headers.get("X-Opening-Output-Scope") !== (openingId ? "detail" : "list") || (openingId && (response.headers.get("X-Opening-Id") !== String(openingId) || response.headers.get("X-Opening-Revision") !== String(revision)))) throw new Error("期初文件格式、范围或版本不一致，未下载，请刷新核对后重试。");
      const blob = await response.blob(); if (!active.current) return;
      if (!blob.size || blob.size > 8 * 1024 * 1024) throw new Error("导出文件为空或超过 8 MiB，未下载。");
      const encodedName = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/)?.[1];
      const filename = (encodedName ? decodeURIComponent(encodedName) : "库存期初.csv").replace(/[\\/:*?"<>|\r\n]/g, "_");
      const href = URL.createObjectURL(blob), anchor = document.createElement("a");
      try { anchor.href = href; anchor.download = filename; document.body.appendChild(anchor); anchor.click(); }
      finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(href), 60000); }
      setMessage(openingId ? `已生成 V${revision} 本单 ${rowCount} 行明细，浏览器将处理下载。` : `已生成当前筛选全部 ${rowCount} 张期初单汇总（不限当前页），浏览器将处理下载。`);
    } catch (cause) { if (active.current) setError(cause instanceof Error ? cause.message : "导出失败，请重试。"); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  }
  return <div data-opening-output={openingId ? "detail" : "list"}>
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
      {openingId && <a className="secondary-btn" href={disabled || busy ? undefined : url("html")} target="_blank" rel="noopener noreferrer" aria-disabled={disabled || busy} tabIndex={disabled || busy ? -1 : undefined}><Printer size={15} />打印预览（V{revision}）</a>}
      <button type="button" className="secondary-btn" disabled={disabled || busy} onClick={() => void download()}><Download size={15} />{busy ? "正在生成…" : openingId ? "导出本单明细" : "导出当前筛选汇总"}</button>
      {!openingId && <span className="muted">全部匹配单据，最多 5,000 张</span>}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}{message && <p className="muted" role="status">{message}</p>}
  </div>;
}
