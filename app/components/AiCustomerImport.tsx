"use client";

import { useEffect, useRef, useState } from "react";
import { CheckCircle2, FileSpreadsheet, LoaderCircle, Upload, X } from "lucide-react";
import type { CustomerSheetPreview } from "../../lib/ai-customer-import";
import styles from "./AiCustomerImport.module.css";

type Receipt = { importId: string; importedCount: number; firstCode: string; lastCode: string; needsUpdate: number };
type Props = { companyId: number; onClose: () => void };

function ImportSheet({ companyId, onClose }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<CustomerSheetPreview | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [busy, setBusy] = useState<"preview" | "commit" | null>(null);
  const [error, setError] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function upload(source: File, mapping?: string[], reviewToken?: string) {
    if (active.current) return;
    const action = reviewToken ? "commit" : "preview";
    const controller = new AbortController();
    active.current = controller;
    setBusy(action); setError("");
    try {
      const format = source.name.split(".").at(-1)?.toLowerCase();
      if (format !== "xlsx" && format !== "csv") throw new Error("请选择 XLSX 或 UTF-8 CSV 文件");
      if (source.size > 2 * 1024 * 1024) throw new Error("客户表格不能超过 2 MiB，请拆分后再选");
      const headers = new Headers({ "Content-Type": "application/octet-stream" });
      if (mapping) headers.set("X-Import-Mapping", mapping.join(","));
      if (reviewToken) headers.set("X-Import-Review", reviewToken);
      const response = await fetch("/api/assistant/customers?companyId=" + companyId + "&format=" + format + "&action=" + action, {
        method: "POST", credentials: "include", cache: "no-store", signal: controller.signal, headers, body: source,
      });
      if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) {
        if (data.mapping) setPreview(data);
        throw new Error(data.error || "客户表处理失败");
      }
      if (action === "preview") setPreview(data);
      else { setReceipt(data); setFile(null); setPreview(null); }
    } catch (reason) {
      if (controller.signal.aborted) return;
      setPreview(current => current && { ...current, reviewToken: undefined });
      const message = reason instanceof Error ? reason.message : "请求中断";
      setError(action === "commit" ? message + "。请先核对客户档案，再决定是否重新预检。" : message);
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  function selectFile(source: File) {
    setFile(source); setReceipt(null); setPreview(null);
    void upload(source);
  }

  function remap(index: number, field: string) {
    if (!preview || !file || busy) return;
    const mapping = preview.mapping.map((value, i) => index === i ? field : value);
    setPreview({ ...preview, mapping: mapping as CustomerSheetPreview["mapping"], reviewToken: undefined, sample: [], errors: [], errorCount: 0 });
    void upload(file, mapping);
  }

  const ignored = preview?.mapping.filter(field => !field).length ?? 0;
  return <section className={styles.box} aria-label="客户表格导入" aria-busy={!!busy}>
    <div className={styles.head}>
      <FileSpreadsheet size={18} /><strong>导入客户</strong>
      <button type="button" aria-label="关闭客户导入" onClick={onClose} disabled={busy === "commit"}><X size={16} /></button>
    </div>
    {receipt ? <div className={styles.success} role="status">
      <strong><CheckCircle2 size={15} />已导入 {receipt.importedCount} 位客户</strong>
      <div>{receipt.firstCode}{receipt.lastCode !== receipt.firstCode && " 至 " + receipt.lastCode}
        {receipt.needsUpdate > 0 && " · " + receipt.needsUpdate + " 位待补税号"}</div>
      <div>导入编号 {receipt.importId}</div>
    </div> : <div className={styles.hint}>
      单工作表 XLSX 或 UTF-8 CSV，最多 200 行、2 MiB。只在智序内校验，文件不会发给大模型。
    </div>}
    <div className={styles.file}>
      <input type="file" ref={picker} hidden accept=".csv,.xlsx" aria-label="选择客户表格" disabled={!!busy}
        onChange={event => { const source = event.target.files?.[0]; event.target.value = ""; if (source) selectFile(source); }} />
      <button type="button" disabled={!!busy} onClick={() => picker.current?.click()}><Upload size={13} />
        {receipt ? "继续导入" : file ? "换一份表" : "选择客户表格"}</button>
      {file && <span title={file.name}>{file.name}</span>}
    </div>
    {preview && file && <>
      <div className={styles.stats}>{preview.rowCount} 行 · 已对应 {preview.mapping.length - ignored} 列
        {ignored > 0 && <span> · {ignored} 列不导入</span>}</div>
      <div className={styles.mapping}>
        {preview.headers.map((header, index) => <label key={header}>
          <span title={header}>{header}</span>
          <select aria-label={"将“" + header + "”导入为"} disabled={!!busy} value={preview.mapping[index]}
            onChange={event => remap(index, event.target.value)}>
            <option value="">不导入</option>
            {preview.fields.map(field => <option key={field.key} value={field.key}>{field.label}</option>)}
          </select>
        </label>)}
      </div>
      {preview.errors.length > 0 && <div className={styles.error} role="alert">
        <strong>发现 {preview.errorCount} 项问题，整批未导入</strong>
        {preview.errors.map((issue, i) => <div key={i}>{issue.row ? "第 " + issue.row + " 行 · " : ""}{issue.field} · {issue.message}</div>)}
        {preview.errorCount > preview.errors.length && <div>仅列出前 {preview.errors.length} 项</div>}
        <div>调整列对应关系，或修正原表后重新选择。</div>
      </div>}
      {!!preview.sample.length && <div className={styles.sample}>
        <div>预览前 {preview.sample.length} 行 · 客户名称 / 电话 / 税号</div>
        {preview.sample.map(row => <div key={row.row}>{row.row} · {row.name || "缺少名称"} / {row.phone || "—"} / {row.tax || "—"}</div>)}
      </div>}
      {preview.reviewToken && <div className={styles.confirm}>
        <span>{preview.needsUpdate ? preview.needsUpdate + " 位缺税号，将标记为待完善" : "预检通过"} · 仅新增</span>
        <button type="button" disabled={!!busy} onClick={() => void upload(file, preview.mapping, preview.reviewToken)}>
          确认导入 {preview.rowCount} 位客户
        </button>
      </div>}
    </>}
    {busy && <div className={styles.progress} role="status"><LoaderCircle size={14} />
      {busy === "preview" ? "正在校验表格和已有客户…" : "正在写入客户档案，请等候回执…"}</div>}
    {error && <div className={styles.error} role="alert">{error}
      {file && <button type="button" disabled={!!busy} onClick={() => void upload(file, preview?.mapping)}>重新预检</button>}</div>}
  </section>;
}

export default function AiCustomerImport(props: Props) {
  return <ImportSheet key={props.companyId} {...props} />;
}
