"use client";
import ModalLayer from "./ModalLayer";

import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FileText,
  LoaderCircle,
  Sparkles,
  UploadCloud,
  X,
} from "lucide-react";
import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { businessToday, MIN_HISTORICAL_ORDER_DATE, normalizeHistoricalOrderDate } from "../../lib/business-date";
import {
  DATA_IMPORT_AI_MAPPING_INPUT_CHAR_LIMIT,
  DATA_IMPORT_AI_SAMPLE_ROW_LIMIT,
  DATA_IMPORT_AI_SHEET_LIMIT,
  DATA_IMPORT_MAX_BYTES,
  DATA_IMPORT_MAX_MIB,
  DATA_IMPORT_MAX_ROWS,
} from "../../lib/data-import-limits.js";

export type DataMigrationTargetType = "customers" | "orders";

export type DataMigrationCommitSummary = {
  createdCustomers: number;
  createdDepartments: number;
  createdOrders: number;
  skippedRows: number;
};

type JsonObject = Record<string, unknown>;

type ImportBatch = {
  id: string;
  status: string;
  targetType: DataMigrationTargetType;
  sourceProvider: string;
  fileName: string;
  aiProvider: string;
  aiModel: string;
  revision: number;
  summary: JsonObject;
};

type ProposedAssignment = {
  action?: string;
  customerGroupId?: number;
  customerId?: number;
  orgUnitId?: number;
  groupName?: string;
  customerName?: string;
  departmentPath?: string;
};

type EditableImportRow = {
  id: string | number;
  sheetName: string;
  rowNumber: number;
  status: string;
  confidence: number;
  warnings: string[];
  normalized: JsonObject;
  proposed: ProposedAssignment;
  include: boolean;
};

type DataMigrationImportModalProps = {
  open: boolean;
  companyId: number;
  targetType: DataMigrationTargetType;
  onClose: () => void;
  onCompleted: (summary: DataMigrationCommitSummary) => void | Promise<void>;
};

const ACCEPTED_EXTENSIONS = /\.(csv|xlsx|json)$/i;
const ACCEPTED_FILE_TYPES = ".csv,.xlsx,.json,text/csv,application/json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const NUMERIC_ORDER_FIELDS = new Set(["quantity", "unitPriceIncludingTax", "amountIncludingTax", "taxRate"]);
const PREVIEW_PAGE_SIZE = 100;
const ORDER_STATUS_OPTIONS = [{ value: "stored", label: "已入库" }, { value: "pending_review", label: "待审核" }, { value: "cancelled", label: "已取消" }];
const INVOICE_STATUS_OPTIONS = [{ value: "pending", label: "待开票" }, { value: "issued", label: "已开票" }, { value: "cancelled", label: "已取消" }];
const PAYMENT_STATUS_OPTIONS = [{ value: "unpaid", label: "未回款" }, { value: "partial", label: "部分回款" }, { value: "paid", label: "已回款" }];

const SUMMARY_LABELS: Record<string, string> = {
  totalRows: "总行数",
  rowCount: "总行数",
  orderDateRange: "订单日期范围",
  readyRows: "可导入",
  matchedRows: "已匹配",
  warningRows: "有风险",
  invalidRows: "不可导入",
  blockedRows: "待修正",
  skippedRows: "已跳过",
  customerCount: "客户",
  departmentCount: "部门",
  orderCount: "订单",
  newCustomers: "拟新建客户",
  newDepartments: "拟新建部门",
};

export default function DataMigrationImportModal({
  open,
  companyId,
  targetType,
  onClose,
  onCompleted,
}: DataMigrationImportModalProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [sourceProvider, setSourceProvider] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [batch, setBatch] = useState<ImportBatch | null>(null);
  const [rows, setRows] = useState<EditableImportRow[]>([]);
  const [previewPage, setPreviewPage] = useState(1);
  const [analyzing, setAnalyzing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState("");
  const targetLabel = targetType === "customers" ? "客户档案" : "历史订单";
  const busy = analyzing || committing;
  const includedRows = useMemo(() => rows.filter(row => row.include), [rows]);
  const warningRows = useMemo(() => includedRows.filter(row => row.warnings.length > 0 || confidencePercent(row.confidence) < 80), [includedRows]);
  const summaryItems = useMemo(() => batch ? scalarSummaryItems(batch.summary) : [], [batch]);
  const previewPageCount = Math.max(1, Math.ceil(rows.length / PREVIEW_PAGE_SIZE));
  const pagedRows = useMemo(() => rows.slice((previewPage - 1) * PREVIEW_PAGE_SIZE, previewPage * PREVIEW_PAGE_SIZE), [previewPage, rows]);

  useEffect(() => {
    if (!open) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) closeModal();
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  });

  if (!open) return null;

  function resetState() {
    setStep(1);
    setSourceProvider("");
    setFile(null);
    setBatch(null);
    setRows([]);
    setPreviewPage(1);
    setAnalyzing(false);
    setCommitting(false);
    setError("");
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function closeModal() {
    if (busy) return;
    resetState();
    onClose();
  }

  function selectFile(nextFile: File | null) {
    setBatch(null);
    setRows([]);
    setStep(1);
    setError("");
    if (!nextFile) {
      setFile(null);
      return;
    }
    if (!ACCEPTED_EXTENSIONS.test(nextFile.name)) {
      rejectSelectedFile("文件格式必须是 CSV、XLSX 或 JSON");
      return;
    }
    if (nextFile.size <= 0) {
      rejectSelectedFile("导入文件不能为空");
      return;
    }
    if (nextFile.size > DATA_IMPORT_MAX_BYTES) {
      rejectSelectedFile(`导入文件不能超过 ${DATA_IMPORT_MAX_MIB} MiB`);
      return;
    }
    setFile(nextFile);
  }

  function rejectSelectedFile(message: string) {
    setFile(null);
    setError(message);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  async function analyze(event: FormEvent) {
    event.preventDefault();
    if (analyzing) return;
    const provider = sourceProvider.trim();
    if (!provider) {
      setError("请填写原数据来源服务商");
      return;
    }
    if (!file) {
      setError("请选择 CSV、XLSX 或 JSON 文件");
      return;
    }
    if (!ACCEPTED_EXTENSIONS.test(file.name)) {
      setError("文件格式必须是 CSV、XLSX 或 JSON");
      return;
    }
    if (file.size <= 0) {
      setError("导入文件不能为空");
      return;
    }
    if (file.size > DATA_IMPORT_MAX_BYTES) {
      setError(`导入文件不能超过 ${DATA_IMPORT_MAX_MIB} MiB`);
      return;
    }
    setAnalyzing(true);
    setError("");
    try {
      const form = new FormData();
      form.append("companyId", String(companyId));
      form.append("targetType", targetType);
      form.append("sourceProvider", provider);
      form.append("file", file);
      const response = await fetch("/api/data-imports/analyze", { method: "POST", credentials: "include", body: form });
      if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
      const payload = await responsePayload(response);
      if (response.status === 409 && typeof payload.existingBatchId === "string" && payload.existingBatchId) {
        await restoreExistingBatch(payload.existingBatchId, provider, file.name);
        return;
      }
      if (!response.ok) throw new Error(errorMessage(payload, "AI 分析失败"));
      const nextBatch = parseBatch(payload.batch, targetType, file.name);
      if (!nextBatch) throw new Error("分析结果缺少批次信息，请重新上传");
      if (!Array.isArray(payload.rows)) throw new Error("分析结果缺少预览行，请重新上传");
      const nextRows = payload.rows.map((row, index) => parseRow(row, index, targetType));
      setBatch(nextBatch);
      setRows(nextRows);
      setPreviewPage(1);
      setStep(2);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "AI 分析失败");
    } finally {
      setAnalyzing(false);
    }
  }

  async function restoreExistingBatch(batchId: string, fallbackProvider: string, fallbackFileName: string) {
    const response = await fetch(`/api/data-imports/${encodeURIComponent(batchId)}?companyId=${companyId}`, { credentials: "include" });
    if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
    const payload = await responsePayload(response);
    if (!response.ok) throw new Error(errorMessage(payload, "已有分析批次无法恢复，请稍后重试"));
    const nextBatch = parseBatch(payload.batch, targetType, fallbackFileName);
    if (!nextBatch) throw new Error("已有分析批次信息不完整，请稍后重试");
    if (nextBatch.status === "committed") throw new Error("这个文件已经完成导入，无需重复提交");
    if (nextBatch.status !== "ready") throw new Error("已有批次当前不能继续提交，请稍后重试或重新整理文件");
    if (!Array.isArray(payload.rows)) throw new Error("已有批次缺少预览行，请重新上传");
    setSourceProvider(nextBatch.sourceProvider || fallbackProvider);
    setBatch(nextBatch);
    setRows(payload.rows.map((row, index) => parseRow(row, index, targetType)));
    setPreviewPage(1);
    setStep(2);
  }

  function patchRow(id: string | number, field: string, value: string) {
    setRows(current => current.map(row => {
      if (row.id !== id) return row;
      const proposed = { ...row.proposed };
      if (field === "groupName") delete proposed.customerGroupId;
      if (field === "customerName" || field === "taxNumber") {
        delete proposed.customerGroupId;
        delete proposed.customerId;
        delete proposed.orgUnitId;
      }
      if (field === "departmentPath") delete proposed.orgUnitId;
      const normalized = { ...row.normalized, [field]: value };
      if (targetType !== "orders" || field !== "orderDate") return { ...row, proposed, normalized };
      const parsed = normalizeHistoricalOrderDate(value, { today: businessToday() });
      normalized.orderDate = parsed.value;
      const warnings = row.warnings.filter(message => !isOrderDateWarning(message));
      const dateWarning = historicalDateWarning(parsed.issue);
      if (dateWarning) warnings.push(dateWarning);
      const organizationBlocked = proposed.action === "blocked";
      const blocked = Boolean(dateWarning) || organizationBlocked || (row.status === "blocked" && warnings.length > 0);
      const status = row.status === "blocked" || blocked ? blocked ? "blocked" : "ready" : row.status;
      return { ...row, proposed, normalized, warnings, status, include: blocked ? false : row.include || status === "ready" };
    }));
    setError("");
  }

  function toggleRow(id: string | number, include: boolean) {
    setRows(current => current.map(row => row.id === id ? { ...row, include } : row));
    setError("");
  }

  function goToConfirmation() {
    if (!includedRows.length) {
      setError("至少选择一行数据后才能继续");
      return;
    }
    setError("");
    setStep(3);
  }

  async function commit() {
    if (!batch || committing) return;
    if (!includedRows.length) {
      setError("至少选择一行数据后才能入库");
      return;
    }
    setCommitting(true);
    setError("");
    try {
      const response = await fetch(`/api/data-imports/${encodeURIComponent(batch.id)}/commit`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          companyId,
          revision: batch.revision,
          rows: includedRows.map(row => ({
            id: row.id,
            include: true,
            normalized: normalizedForCommit(row.normalized, targetType),
            ...(row.proposed.customerGroupId ? { customerGroupId: row.proposed.customerGroupId } : {}),
            ...(row.proposed.customerId ? { customerId: row.proposed.customerId } : {}),
            ...(row.proposed.orgUnitId ? { orgUnitId: row.proposed.orgUnitId } : {}),
          })),
        }),
      });
      if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
      const payload = await responsePayload(response);
      if (!response.ok) throw new Error(errorMessage(payload, "导入提交失败"));
      const summary = parseCommitSummary(payload.summary);
      if (!summary) throw new Error("导入已返回，但结果汇总格式无效，请刷新页面核对");
      resetState();
      onClose();
      try {
        await onCompleted(summary);
      } catch (completionError) {
        console.error("导入完成后的页面刷新失败", completionError);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "导入提交失败");
    } finally {
      setCommitting(false);
    }
  }

  return <ModalLayer className="modal-layer data-migration-layer" role="dialog" aria-modal="true" aria-label={`${targetLabel} AI 智能导入`}>
    <button type="button" className="modal-backdrop" aria-label="关闭" disabled={busy} onClick={closeModal} />
    <section className="modal-card data-migration-modal">
      <div className="panel-title data-migration-heading">
        <div><span className="eyebrow">数据迁移</span><h2>{targetLabel} AI 智能导入</h2><p>AI 会读取业务数据并自动完成字段识别和组织归属；可导入项默认全选，异常项才需处理。</p></div>
        <button type="button" className="icon-only" aria-label="关闭" disabled={busy} onClick={closeModal}><X size={19} /></button>
      </div>
      {targetType === "orders" && <div className="notice-bar" role="status">历史订单按原业务日期归档，不重复发货、开票或生成全额应收。导入后如有未结欠款，请在订单详情中核对并建立期初余额。</div>}
      <ol className="data-migration-steps" aria-label="导入步骤">
        {[{ id: 1, label: "上传" }, { id: 2, label: "AI 自动处理" }, { id: 3, label: "确认入库" }].map(item => <li key={item.id} className={`${step === item.id ? "is-current" : ""} ${step > item.id ? "is-complete" : ""}`}>
          <span>{step > item.id ? <Check size={13} /> : item.id}</span><strong>{item.label}</strong>
        </li>)}
      </ol>

      {step === 1 && <form className="data-migration-upload" onSubmit={analyze}>
        <label className="data-migration-provider"><span>原数据来源服务商 *</span><input value={sourceProvider} maxLength={120} disabled={analyzing} onChange={event => { setSourceProvider(event.target.value); setError(""); }} placeholder="例如：原 ERP、CRM 或代账服务商名称" /></label>
        <label className={`data-migration-file ${file ? "has-file" : ""}`}>
          <input ref={fileInputRef} type="file" accept={ACCEPTED_FILE_TYPES} disabled={analyzing} onChange={event => selectFile(event.target.files?.[0] ?? null)} />
          <span>{file ? <FileText size={25} /> : <UploadCloud size={25} />}</span>
          <div><strong>{file?.name ?? "选择迁移数据文件"}</strong><small>{file ? formatFileSize(file.size) : `支持 CSV、XLSX、JSON · 单文件不超过 ${DATA_IMPORT_MAX_MIB} MiB · 合计不超过 ${DATA_IMPORT_MAX_ROWS} 行`}</small></div>
        </label>
        <div className="data-migration-template-link"><span>没有现成模板也可以直接上传原服务商文件。</span><a href={targetType === "customers" ? "/templates/客户档案迁移示例.csv" : "/templates/历史订单迁移示例.csv"} download>{targetLabel}示例 CSV</a></div>
        <div className="data-migration-ai-note"><Sparkles size={17} /><span><strong>已启用增强 AI 自动处理</strong><small>完整文件上限为 {DATA_IMPORT_MAX_MIB} MiB、合计 {DATA_IMPORT_MAX_ROWS} 行，不会把整份文件发送给 AI。字段映射仅发送最多 {DATA_IMPORT_AI_SHEET_LIMIT} 个工作表、每表 {DATA_IMPORT_AI_SAMPLE_ROW_LIMIT} 行代表性样本，单次映射输入预算不超过 {formatInteger(DATA_IMPORT_AI_MAPPING_INPUT_CHAR_LIMIT)} 个字符；客户和部门辅助匹配只按需发送必要业务上下文。完整文件由本机逐行处理；AI 不能修改账号、权限或系统配置。可导入项会默认全选，只需处理异常项。</small></span></div>
        {error && <InlineError message={error} />}
        <div className="review-actions"><button type="button" className="secondary-btn" disabled={analyzing} onClick={closeModal}>取消</button><button className="primary-btn" disabled={analyzing || !file}>{analyzing ? <><LoaderCircle className="data-migration-spinner" size={16} />正在分析...</> : <><Sparkles size={16} />开始分析</>}</button></div>
      </form>}

      {step === 2 && batch && <div className="data-migration-preview">
        <BatchMeta batch={batch} sourceProvider={sourceProvider} />
        {summaryItems.length > 0 && <div className="data-migration-summary">{summaryItems.map(item => <span key={item.key}><small>{item.label}</small><strong>{item.value}</strong></span>)}</div>}
        <div className="data-migration-preview-toolbar"><div><strong>AI 自动归类结果</strong><span>可导入项已默认全选：{includedRows.length} / {rows.length} 行；异常或风险 {warningRows.length} 行</span></div><div className="button-row"><button type="button" className="text-btn" onClick={() => setRows(current => current.map(row => ({ ...row, include: isSelectableStatus(row.status) })))}>全选可导入项</button><button type="button" className="text-btn" onClick={() => setRows(current => current.map(row => ({ ...row, include: false })))}>全不选</button></div></div>
        <div className="data-migration-table-wrap">
          <table className={`data-migration-table is-${targetType}`}>
            <thead><tr><th>导入</th><th>来源行</th>{targetType === "customers" ? <><th>客户集团</th><th>采购主体</th><th>统一社会信用代码</th><th>部门路径</th><th>联系人</th><th>联系电话</th><th>开票地址</th><th>开票电话</th><th>开户行</th><th>银行账号</th></> : <><th>客户 / 采购主体</th><th>统一社会信用代码</th><th>部门路径</th><th>客户订单号</th><th>订单日期</th><th>商品编码</th><th>商品</th><th>规格型号</th><th>数量</th><th>单位</th><th>含税单价</th><th>含税金额</th><th>税率（0.13=13%）</th><th>行类型</th><th>订单状态</th><th>开票状态</th><th>回款状态</th></>}<th>AI 置信度</th><th>风险</th></tr></thead>
            <tbody>{pagedRows.map(row => <tr key={String(row.id)} className={!row.include ? "is-excluded" : ""}>
              <td><input className="data-migration-include" type="checkbox" aria-label={`导入第 ${row.rowNumber} 行`} checked={row.include} onChange={event => toggleRow(row.id, event.target.checked)} /></td>
              <td><strong>{row.sheetName || "数据"}</strong><small>第 {row.rowNumber} 行</small></td>
              {targetType === "customers" ? <>
                <EditableCell row={row} field="groupName" label="客户集团" onPatch={patchRow} />
                <EditableCell row={row} field="customerName" label="采购主体" onPatch={patchRow} />
                <EditableCell row={row} field="taxNumber" label="统一社会信用代码" onPatch={patchRow} />
                <EditableCell row={row} field="departmentPath" label="部门路径" onPatch={patchRow} />
                <EditableCell row={row} field="contactName" label="联系人" onPatch={patchRow} />
                <EditableCell row={row} field="contactPhone" label="联系电话" onPatch={patchRow} />
                <EditableCell row={row} field="invoiceAddress" label="开票地址" onPatch={patchRow} />
                <EditableCell row={row} field="invoicePhone" label="开票电话" onPatch={patchRow} />
                <EditableCell row={row} field="bankName" label="开户行" onPatch={patchRow} />
                <SensitiveEditableCell row={row} field="bankAccount" label="银行账号" onPatch={patchRow} />
              </> : <>
                <EditableCell row={row} field="customerName" label="客户或采购主体" onPatch={patchRow} />
                <EditableCell row={row} field="taxNumber" label="统一社会信用代码" onPatch={patchRow} />
                <EditableCell row={row} field="departmentPath" label="部门路径" onPatch={patchRow} />
                <EditableCell row={row} field="customerOrderNumber" label="客户订单号" onPatch={patchRow} />
                <EditableCell row={row} field="orderDate" label="订单日期" type="date" onPatch={patchRow} />
                <EditableCell row={row} field="productCode" label="商品编码" onPatch={patchRow} />
                <EditableCell row={row} field="productName" label="商品" onPatch={patchRow} />
                <EditableCell row={row} field="specification" label="规格型号" onPatch={patchRow} />
                <EditableCell row={row} field="quantity" label="数量" type="number" onPatch={patchRow} />
                <EditableCell row={row} field="unit" label="单位" onPatch={patchRow} />
                <EditableCell row={row} field="unitPriceIncludingTax" label="含税单价" type="number" onPatch={patchRow} />
                <EditableCell row={row} field="amountIncludingTax" label="含税金额" type="number" onPatch={patchRow} />
                <EditableCell row={row} field="taxRate" label="税率" type="number" onPatch={patchRow} />
                <DisplayCell value={rowTypeLabel(row.normalized.rowType)} />
                <EditableSelectCell row={row} field="orderStatus" label="订单状态" options={ORDER_STATUS_OPTIONS} onPatch={patchRow} />
                <EditableSelectCell row={row} field="invoiceStatus" label="开票状态" options={INVOICE_STATUS_OPTIONS} onPatch={patchRow} />
                <EditableSelectCell row={row} field="paymentStatus" label="回款状态" options={PAYMENT_STATUS_OPTIONS} onPatch={patchRow} />
              </>}
              <td><Confidence value={row.confidence} /></td>
              <td><RiskCell row={row} /></td>
            </tr>)}</tbody>
          </table>
        </div>
        {rows.length > PREVIEW_PAGE_SIZE && <div className="data-migration-pagination"><span>第 {previewPage} / {previewPageCount} 页 · 每页 {PREVIEW_PAGE_SIZE} 行</span><div className="button-row"><button type="button" className="text-btn" disabled={previewPage <= 1} onClick={() => setPreviewPage(page => Math.max(1, page - 1))}>上一页</button><button type="button" className="text-btn" disabled={previewPage >= previewPageCount} onClick={() => setPreviewPage(page => Math.min(previewPageCount, page + 1))}>下一页</button></div></div>}
        {rows.length === 0 && <div className="data-migration-empty"><AlertCircle size={20} /><span>文件中没有可预览的数据行</span></div>}
        {error && <InlineError message={error} />}
        <div className="review-actions"><button type="button" className="secondary-btn" disabled={committing} onClick={() => { setStep(1); setError(""); }}><ChevronLeft size={15} />重新上传</button><button type="button" className="secondary-btn" disabled={committing || !includedRows.length} onClick={goToConfirmation}>查看确认清单<ChevronRight size={15} /></button><button type="button" className="primary-btn" disabled={committing || !includedRows.length} onClick={() => void commit()}>{committing ? <><LoaderCircle className="data-migration-spinner" size={16} />正在入库...</> : <><Sparkles size={16} />一键入库可导入项</>}</button></div>
      </div>}

      {step === 3 && batch && <div className="data-migration-confirm">
        <BatchMeta batch={batch} sourceProvider={sourceProvider} />
        <div className="data-migration-confirm-grid"><span><small>准备导入</small><strong>{includedRows.length} 行</strong></span><span><small>已排除</small><strong>{rows.length - includedRows.length} 行</strong></span><span className={warningRows.length ? "has-warning" : ""}><small>含风险提示</small><strong>{warningRows.length} 行</strong></span></div>
        <div className="data-migration-confirm-list"><header><strong>本次提交内容</strong><span>{targetLabel}</span></header>{includedRows.slice(0, 8).map(row => <div key={String(row.id)}><span>{row.sheetName || "数据"} · 第 {row.rowNumber} 行</span><strong>{commitRowTitle(row, targetType)}</strong><Confidence value={row.confidence} /></div>)}{includedRows.length > 8 && <footer>另有 {includedRows.length - 8} 行，将按当前预览内容一并提交。</footer>}</div>
        <div className="data-migration-commit-note"><AlertCircle size={18} /><div><strong>AI 自动处理结果已由你确认</strong><span>只有点击“确认入库”后才会写入业务库。后端仍会重新检查公司范围、重复数据、组织归属和字段格式。</span></div></div>
        {error && <InlineError message={error} />}
        <div className="review-actions"><button type="button" className="secondary-btn" disabled={committing} onClick={() => { setStep(2); setError(""); }}><ChevronLeft size={15} />返回修正</button><button type="button" className="primary-btn" disabled={committing || !includedRows.length} onClick={() => void commit()}>{committing ? <><LoaderCircle className="data-migration-spinner" size={16} />正在入库...</> : <><Check size={16} />确认入库</>}</button></div>
      </div>}
    </section>
  </ModalLayer>;
}

function EditableCell({ row, field, label, type = "text", onPatch }: { row: EditableImportRow; field: string; label: string; type?: "text" | "date" | "number"; onPatch: (id: string | number, field: string, value: string) => void }) {
  const precision = field === "taxRate" ? "0.000001" : field === "quantity" || field === "unitPriceIncludingTax" ? "0.0001" : "0.01";
  const min = type === "number" ? "0" : field === "orderDate" ? MIN_HISTORICAL_ORDER_DATE : undefined;
  const max = field === "taxRate" ? "1" : field === "orderDate" ? businessToday() : undefined;
  return <td><input className="data-migration-cell-input" aria-label={`第${row.rowNumber}行${label}`} type={type} min={min} max={max} step={type === "number" ? precision : undefined} value={displayValue(row.normalized[field])} onChange={event => onPatch(row.id, field, event.target.value)} /></td>;
}

function isOrderDateWarning(message: string) {
  return /订单日期(?:缺失|格式无效|不能早于|晚于|无效)/.test(message);
}

function historicalDateWarning(issue: ReturnType<typeof normalizeHistoricalOrderDate>["issue"]) {
  if (issue === "missing") return "订单日期缺失";
  if (issue === "invalid") return "订单日期格式无效";
  if (issue === "before_minimum") return `订单日期不能早于 ${MIN_HISTORICAL_ORDER_DATE}`;
  if (issue === "future") return `订单日期晚于北京时间业务日 ${businessToday()}，历史订单不能直接入库`;
  return "";
}

function SensitiveEditableCell({ row, field, label, onPatch }: { row: EditableImportRow; field: string; label: string; onPatch: (id: string | number, field: string, value: string) => void }) {
  const [visible, setVisible] = useState(false);
  return <td><span className="data-migration-sensitive"><input className="data-migration-cell-input" aria-label={`第${row.rowNumber}行${label}`} type={visible ? "text" : "password"} autoComplete="off" value={displayValue(row.normalized[field])} onChange={event => onPatch(row.id, field, event.target.value)} /><button type="button" aria-label={visible ? `隐藏第${row.rowNumber}行${label}` : `显示第${row.rowNumber}行${label}`} onClick={() => setVisible(value => !value)}>{visible ? <EyeOff size={14} /> : <Eye size={14} />}</button></span></td>;
}

function EditableSelectCell({ row, field, label, options, onPatch }: { row: EditableImportRow; field: string; label: string; options: Array<{ value: string; label: string }>; onPatch: (id: string | number, field: string, value: string) => void }) {
  return <td><select className="data-migration-cell-input" aria-label={`第${row.rowNumber}行${label}`} value={displayValue(row.normalized[field])} onChange={event => onPatch(row.id, field, event.target.value)}>{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></td>;
}

function DisplayCell({ value }: { value: string }) {
  return <td><span className="data-migration-readonly">{value || "—"}</span></td>;
}

function BatchMeta({ batch, sourceProvider }: { batch: ImportBatch; sourceProvider: string }) {
  return <div className="data-migration-batch-meta"><span><small>来源服务商</small><strong>{sourceProvider}</strong></span><span><small>文件</small><strong title={batch.fileName}>{batch.fileName}</strong></span><span><small>AI 服务</small><strong>{[batch.aiProvider, batch.aiModel].filter(Boolean).join(" / ") || "未返回"}</strong></span><span><small>批次</small><strong>{batch.id}</strong></span></div>;
}

function Confidence({ value }: { value: number }) {
  const percent = confidencePercent(value);
  const tone = percent >= 90 ? "green" : percent >= 80 ? "blue" : percent >= 60 ? "amber" : "red";
  return <span className={`data-migration-confidence tone-${tone}`}><i style={{ width: `${percent}%` }} /><strong>{percent}%</strong></span>;
}

function RiskCell({ row }: { row: EditableImportRow }) {
  const label = statusLabel(row.status);
  const tone = ["blocked", "invalid", "error"].includes(row.status) ? "red" : row.warnings.length || confidencePercent(row.confidence) < 80 ? "amber" : "green";
  const warningText = row.warnings.join("；");
  return <div className="data-migration-risk"><span className={`data-migration-status tone-${tone}`}>{label}</span>{warningText && <small title={warningText}>{warningText}</small>}</div>;
}

function InlineError({ message }: { message: string }) {
  return <div className="data-migration-error" role="alert"><AlertCircle size={17} /><span>{message}</span></div>;
}

function parseBatch(value: unknown, targetType: DataMigrationTargetType, fallbackFileName: string): ImportBatch | null {
  const batch = asRecord(value);
  const id = String(batch.id ?? "").trim();
  if (!id) return null;
  return {
    id,
    status: String(batch.status ?? "analyzed"),
    targetType: batch.targetType === "customers" || batch.targetType === "orders" ? batch.targetType : targetType,
    sourceProvider: String(batch.sourceProvider ?? ""),
    fileName: String(batch.fileName ?? fallbackFileName),
    aiProvider: String(batch.aiProvider ?? ""),
    aiModel: String(batch.aiModel ?? ""),
    revision: positiveRevision(batch.revision),
    summary: asRecord(batch.summary),
  };
}

function parseRow(value: unknown, index: number, targetType: DataMigrationTargetType): EditableImportRow {
  const raw = asRecord(value);
  const proposedRaw = asRecord(raw.proposed);
  const proposed: ProposedAssignment = {
    action: optionalString(proposedRaw.action),
    customerGroupId: optionalPositiveNumber(proposedRaw.customerGroupId),
    customerId: optionalPositiveNumber(proposedRaw.customerId),
    orgUnitId: optionalPositiveNumber(proposedRaw.orgUnitId),
    groupName: optionalString(proposedRaw.groupName),
    customerName: optionalString(proposedRaw.customerName),
    departmentPath: optionalString(proposedRaw.departmentPath),
  };
  const normalized = { ...asRecord(raw.normalized) };
  for (const key of ["customerName", "departmentPath"] as const) {
    if (!displayValue(normalized[key]) && proposed[key]) normalized[key] = proposed[key];
  }
  if (targetType === "orders") {
    if (!displayValue(normalized.customerOrderNumber) && displayValue(normalized.orderNumber)) normalized.customerOrderNumber = normalized.orderNumber;
    if (!displayValue(normalized.unitPriceIncludingTax) && displayValue(normalized.unitPrice)) normalized.unitPriceIncludingTax = normalized.unitPrice;
  }
  const status = String(raw.status ?? "ready");
  return {
    id: typeof raw.id === "number" ? raw.id : String(raw.id ?? `row-${index + 1}`),
    sheetName: String(raw.sheetName ?? ""),
    rowNumber: Number.isSafeInteger(Number(raw.rowNumber)) && Number(raw.rowNumber) > 0 ? Number(raw.rowNumber) : index + 1,
    status,
    confidence: finiteNumber(raw.confidence, 0),
    warnings: warningMessages(raw.warnings),
    normalized,
    proposed,
    include: !["blocked", "invalid", "error", "skipped"].includes(status),
  };
}

function isSelectableStatus(status: string) {
  return !["blocked", "invalid", "error", "skipped"].includes(status);
}

function normalizedForCommit(normalized: JsonObject, targetType: DataMigrationTargetType) {
  if (targetType !== "orders") return normalized;
  const result = { ...normalized };
  for (const field of NUMERIC_ORDER_FIELDS) {
    if (!Object.hasOwn(result, field) || result[field] === "") continue;
    const numeric = Number(result[field]);
    if (Number.isFinite(numeric)) result[field] = numeric;
  }
  return result;
}

function parseCommitSummary(value: unknown): DataMigrationCommitSummary | null {
  const summary = asRecord(value);
  const fields = ["createdCustomers", "createdDepartments", "createdOrders", "skippedRows"] as const;
  if (fields.some(field => !Number.isFinite(Number(summary[field])))) return null;
  return {
    createdCustomers: Number(summary.createdCustomers),
    createdDepartments: Number(summary.createdDepartments),
    createdOrders: Number(summary.createdOrders),
    skippedRows: Number(summary.skippedRows),
  };
}

async function responsePayload(response: Response): Promise<JsonObject> {
  try { return asRecord(await response.json()); }
  catch { return {}; }
}

function errorMessage(payload: JsonObject, fallback: string) {
  const direct = String(payload.error ?? payload.message ?? "").trim();
  if (direct) return direct;
  return fallback;
}

function scalarSummaryItems(summary: JsonObject) {
  return Object.entries(summary).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value)).slice(0, 6).map(([key, value]) => ({
    key,
    label: SUMMARY_LABELS[key] ?? key,
    value: typeof value === "boolean" ? value ? "是" : "否" : String(value),
  }));
}

function commitRowTitle(row: EditableImportRow, targetType: DataMigrationTargetType) {
  if (targetType === "customers") return displayValue(row.normalized.customerName) || displayValue(row.normalized.groupName) || "未命名客户";
  return [displayValue(row.normalized.customerOrderNumber), displayValue(row.normalized.customerName), displayValue(row.normalized.productName)].filter(Boolean).join(" · ") || "未命名订单";
}

function statusLabel(status: string) {
  const labels: Record<string, string> = { ready: "待确认", blocked: "需修正后勾选", matched: "已匹配", warning: "有风险", invalid: "不可导入", error: "错误", new: "拟新建", skipped: "已跳过", analyzed: "已分析" };
  return labels[status] ?? (status || "待确认");
}

function rowTypeLabel(value: unknown) {
  const labels: Record<string, string> = { detail: "订单明细", subtotal: "小计（不入账）", grand_total: "总计（不入账）" };
  return labels[String(value ?? "")] ?? "订单明细";
}

function confidencePercent(value: number) {
  const numeric = Number.isFinite(value) ? value : 0;
  return Math.max(0, Math.min(100, Math.round(numeric <= 1 ? numeric * 100 : numeric)));
}

function warningMessages(value: unknown) {
  if (Array.isArray(value)) return value.map(item => typeof item === "string" ? item : String(asRecord(item).message ?? "")).filter(Boolean);
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function asRecord(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function displayValue(value: unknown) {
  return value === null || value === undefined ? "" : String(value);
}

function optionalString(value: unknown) {
  const result = String(value ?? "").trim();
  return result || undefined;
}

function optionalPositiveNumber(value: unknown) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : undefined;
}

function positiveRevision(value: unknown) {
  const revision = Number(value);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : 1;
}

function finiteNumber(value: unknown, fallback: number) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

function formatInteger(value: number) {
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 }).format(value);
}
