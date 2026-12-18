"use client";

import { Download, Printer } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { PURCHASE_RECEIPT_OUTPUT_LIMITS as LIMITS, purchaseReceiptOutputUrl, type PurchaseReceiptOutputSelection } from "../../lib/purchase-receipts-output-model";

type Props = { companyId: number; canExport: boolean; disabled?: boolean } & PurchaseReceiptOutputSelection;
export default function PurchaseReceiptOutputActions(props: Props) {
  return <OutputActions key={JSON.stringify([props.companyId, props.receiptId, props.filters, props.canExport, !!props.disabled])} {...props} />;
}
function OutputActions(props: Props) {
  const { companyId, canExport, disabled = false, receiptId } = props;
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState("");
  const active = useRef(true), pending = useRef(false), controller = useRef<AbortController | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; controller.current?.abort(); }; }, []);
  if (!canExport) return null;
  const url = (scope: "summary" | "detail", format: "csv" | "html") => purchaseReceiptOutputUrl(companyId, props, scope, format);
  async function download(scope: "summary" | "detail") {
    if (pending.current || disabled || !canExport || !active.current) return;
    pending.current = true; setBusy(true); setError(""); setMessage("");
    const abort = new AbortController(); controller.current = abort;
    try {
      const response = await fetch(url(scope, "csv"), { credentials: "same-origin", cache: "no-store", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]) });
      if (!active.current) return;
      if (!response.ok) { const result = await response.json().catch(() => ({})); throw new Error(typeof result.error === "string" ? result.error : `导出失败（${response.status}）`); }
      const count = (key: string, max: number) => {
        const value = response.headers.get(key);
        if (value === null || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) throw new Error("导出文件的完整行数信息无效，未下载。");
        return Number(value);
      };
      const rows = count("X-Export-Row-Count", LIMITS.rows), documents = count("X-Export-Document-Count", LIMITS.documents),
        receiptLines = count("X-Receipt-Line-Count", LIMITS.rows), returnLines = count("X-Return-Line-Count", LIMITS.rows), bytes = count("X-Output-Byte-Count", LIMITS.bytes);
      if (!response.headers.get("content-type")?.toLowerCase().startsWith("text/csv") || !/^[a-f0-9]{64}$/.test(response.headers.get("X-Snapshot-SHA256") ?? "") ||
        response.headers.get("X-Receipt-Output-Scope") !== scope || response.headers.get("X-Receipt-Id") !== (receiptId ? String(receiptId) : "") || response.headers.get("X-Output-Company-Id") !== String(companyId) ||
        (scope === "summary" ? rows !== documents || receiptLines !== 0 || returnLines !== 0 : rows !== receiptLines + returnLines || (documents > 0 && receiptLines < documents)) ||
        (receiptId && (documents !== 1 || receiptLines < 1 || receiptLines > LIMITS.receiptLines))) throw new Error("导出文件格式、公司或单据范围不一致，未下载，请刷新核对后重试。");
      const blob = await response.blob(); if (!active.current) return;
      if (!blob.size || blob.size > LIMITS.bytes || blob.size !== bytes) throw new Error("导出文件为空、不完整或超过 8 MiB，未下载。");
      const prefix = new Uint8Array(await blob.slice(0, 3).arrayBuffer()); if (!active.current) return;
      if (prefix[0] !== 0xef || prefix[1] !== 0xbb || prefix[2] !== 0xbf) throw new Error("导出文件缺少中文编码标识，未下载。");
      const encoded = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/)?.[1];
      const name = encoded ? decodeURIComponent(encoded) : "采购收货.csv";
      const filename = name.replace(/[\\/:*?"<>|\r\n\u0000-\u001f\u007f]/g, "_").slice(0, 180);
      if (!filename.toLowerCase().endsWith(".csv")) throw new Error("导出文件名称类型不正确，未下载。");
      const href = URL.createObjectURL(blob), anchor = document.createElement("a");
      try { anchor.href = href; anchor.download = filename; document.body.appendChild(anchor); anchor.click(); }
      finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(href), 60000); }
      setMessage(scope === "summary" ? `已生成全部匹配的 ${documents} 张收货单汇总（不限当前页），浏览器将处理下载。` : `已生成 ${documents} 张收货单的 ${receiptLines} 行原收货及 ${returnLines} 行当前退货，浏览器将处理下载。`);
    } catch (cause) { if (active.current) setError(cause instanceof Error ? cause.message : "导出失败，请重试。"); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  }
  return <div data-purchase-receipt-output={receiptId ? "receipt" : "list"}>
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
      {receiptId && <a className="secondary-btn" href={disabled || busy ? undefined : url("detail", "html")} target="_blank" rel="noopener noreferrer" aria-disabled={disabled || busy} tabIndex={disabled || busy ? -1 : undefined}><Printer size={15} />打印预览</a>}
      {!receiptId && <button type="button" className="secondary-btn" disabled={disabled || busy} onClick={() => void download("summary")}><Download size={15} />导出当前筛选汇总</button>}
      <button type="button" className="secondary-btn" disabled={disabled || busy} onClick={() => void download("detail")}><Download size={15} />{busy ? "正在生成…" : receiptId ? "导出本单明细" : "导出当前筛选明细"}</button>
    </div>
    {!receiptId && <p className="muted">全部匹配收货单，最多 5,000 张 / 20,000 行 / 8 MiB；日期按收货日。</p>}
    {error && <p className="form-error" role="alert">{error}</p>}{message && <p className="muted" role="status">{message}</p>}
  </div>;
}
