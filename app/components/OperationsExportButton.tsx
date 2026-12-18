"use client";

import { Download, X } from "lucide-react";
import { FormEvent, useRef, useState } from "react";
import ModalLayer from "./ModalLayer";
import { businessToday, isStrictCalendarDate } from "../../lib/business-date";
import styles from "./PurchasingPage.module.css";

type Module = "purchasing" | "sales-fulfillment" | "settlements" | "returns";
type Props = { companyId: number; module: Module; permissions: string[]; filters: { q: string; status?: string; kind?: string; direction?: string; customerId?: number; sourceType?: "sales_order" | "purchase_receipt"; sourceId?: number }; disabled?: boolean };
const DATE_LABEL = { purchasing: "采购订单日期", "sales-fulfillment": "销售订单日期", settlements: "账单确认日期", returns: "退货业务日期" };

export default function OperationsExportButton({ companyId, module, permissions, filters, disabled }: Props) {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [format, setFormat] = useState<"summary" | "detail">("summary");
  const [dateFrom, setDateFrom] = useState(""), [dateTo, setDateTo] = useState("");
  const [message, setMessage] = useState("");
  const busyRef = useRef(false);
  const has = (permission: string) => permissions.includes(permission);
  const allowed = (module !== "settlements" || has("finance.read")) && has("reports.export") && has("reports.read") && (module === "purchasing" ? has("suppliers.read") : module === "sales-fulfillment" ? has("orders.read") && has("inventory.read") : module === "returns" ? has("inventory.read") && (filters.kind === "sales_return" ? has("orders.read") : filters.kind === "purchase_return" ? has("suppliers.read") : has("orders.read") && has("suppliers.read")) : true);
  if (!allowed) return null;
  function close() { if (!busyRef.current) setOpen(false); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busyRef.current) return;
    const from = dateFrom || "1900-01-01", to = dateTo || businessToday();
    if (!isStrictCalendarDate(from) || !isStrictCalendarDate(to) || from > to) { setError("请选择有效的日期范围，开始日期不能晚于结束日期。"); return; }
    busyRef.current = true; setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch("/api/operations/export", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId, module, format, ...filters, dateFrom: from, dateTo: to }), signal: AbortSignal.timeout(90000) });
      if (!response.ok) { const payload = await response.json().catch(() => ({})); throw new Error(payload.error || `导出失败（${response.status}），未下载文件`); }
      if (!response.headers.get("content-type")?.startsWith("text/csv")) throw new Error("服务器未返回CSV文件，已停止下载，请重试。");
      const blob = await response.blob(), url = URL.createObjectURL(blob), anchor = document.createElement("a");
      const encoded = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/)?.[1];
      anchor.href = url; anchor.download = encoded ? decodeURIComponent(encoded) : `${module}-${format}.csv`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      setMessage(`已生成 ${response.headers.get("X-Export-Document-Count") || ""} 笔匹配单据、${response.headers.get("X-Export-Row-Count") || ""} 行数据的CSV文件，请查看浏览器下载。`);
    } catch (caught) { setError(caught instanceof Error && caught.name !== "TimeoutError" && caught.name !== "AbortError" ? caught.message : "导出超时，请缩小日期范围后重试。未下载不完整文件。"); }
    finally { busyRef.current = false; setBusy(false); }
  }
  return <>
    <button type="button" className="icon-text-btn" disabled={disabled} onClick={() => { setOpen(true); setError(""); setMessage(""); }}><Download size={15} />导出</button>
    {open && <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label="导出全部匹配数据" data-business-dialog="true" data-busy={String(busy)} onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
    }}>
      <button type="button" className="modal-backdrop" aria-label="关闭导出" disabled={busy} onClick={close} />
      <div className={`modal-card ${styles.modal}`} style={{ maxWidth: 650 }} tabIndex={-1}>
        <div className={`panel-title ${styles.modalTitle}`}><h2>导出全部匹配数据</h2><button type="button" className="icon-only" aria-label="关闭" disabled={busy} onClick={close}><X size={18} /></button></div>
        <div className={styles.modalBody}>{error && <div className={styles.error} role="alert">{error}</div>}{message && <div className={styles.success} role="status">{message}</div>}
          <form data-workspace-filter noValidate onSubmit={submit}><fieldset className={styles.fieldset} disabled={busy}>
            <p className={styles.hint}>使用当前已查询的关键词、状态、类别及客户筛选{filters.customerId ? `（客户 #${filters.customerId}）` : ""}，导出所有匹配记录，不只导出当前页。可再按{DATE_LABEL[module]}缩小范围。</p>
            <div className="form-grid"><label className="wide"><span>导出内容</span><select value={format} onChange={event => setFormat(event.target.value as "summary" | "detail")}><option value="summary">单据汇总（每笔单据一行）</option><option value="detail">业务明细及执行历史（按记录类型区分）</option></select></label><label><span>{DATE_LABEL[module]}从</span><input type="date" value={dateFrom} onChange={event => setDateFrom(event.target.value)} /></label><label><span>至</span><input type="date" value={dateTo} onChange={event => setDateTo(event.target.value)} /></label></div>
            <p className={styles.hint}>日期留空为1900年至今天。明细包含选中单据的完整发收货、退货或收付历史，历史记录日期可能超出主单日期范围。不同记录类型不可混合求和。</p>
            <p className={styles.hint}>单次最多5,000笔单据、20,000行明细或8MiB；超限会提示，请按日期或关键词分段导出，不会静默截断。CSV使用UTF-8 BOM，中文可用Excel打开。</p>
          </fieldset><div className={styles.footer}><button type="button" className="secondary-btn" disabled={busy} onClick={close}>关闭</button><button className="primary-btn" disabled={busy}>{busy ? "正在生成完整文件…" : "生成CSV并下载"}</button></div></form>
        </div>
      </div>
    </ModalLayer>}
  </>;
}
