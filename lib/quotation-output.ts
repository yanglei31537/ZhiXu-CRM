import { createHash } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { csvCell } from "./csv";
import { safeAuditJson } from "./enterprise-api-security";

const STATUS: Record<string, string> = { draft: "草稿", submitted: "待审核", approved: "已批准", converted: "已转订单", cancelled: "已作废" };
export type QuotationOutputInput = { companyId: number; id: number; revision: number; format: "html" | "csv" };
type Row = Record<string, unknown>;
type OutputLine = { lineNumber: number; productCode: string; productName: string; specification: string; unit: string; quantity: string; unitPrice: string; taxRate: string; amountExcludingTax: string; taxAmount: string; amountIncludingTax: string; notes: string };
export type QuotationOutputDocument = {
  quote: { id: number; revision: number; quoteNumber: string; customerName: string; customerGroupName: string; orgUnitName: string; quoteDate: string; validUntil: string; status: string; notes: string; createdBy: string; approvedBy: string; amountExcludingTax: string; taxAmount: string; amountIncludingTax: string; lines: OutputLine[] };
  company: { name: string; taxNumber: string; address: string; phone: string };
  currentRevision: number; currentStatus: string; snapshotHash: string; snapshotCreatedAt: string; generatedAt: string; expired: boolean;
};

export function parseQuotationOutput(params: URLSearchParams): QuotationOutputInput {
  const allowed = new Set(["companyId", "id", "revision", "format"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) throw new AuthError("报价输出参数重复或包含不支持的字段", 400, "quotation_output_input_invalid");
  function identifier(key: string) {
    const value = params.get(key) ?? "";
    if (!/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) throw new AuthError("请选择有效的公司、报价和已保存版本", 400, "quotation_output_input_invalid");
    return Number(value);
  }
  const format = params.get("format") || "html";
  if (format !== "html" && format !== "csv") throw new AuthError("仅支持打印预览或 CSV 明细", 400, "quotation_output_input_invalid");
  return { companyId: identifier("companyId"), id: identifier("id"), revision: identifier("revision"), format };
}
function invalidSnapshot(): never { throw new AuthError("此报价版本快照不完整，未生成文件；请联系管理员核对原记录", 409, "quotation_output_snapshot_invalid"); }
function record(value: unknown): Row { if (!value || typeof value !== "object" || Array.isArray(value)) return invalidSnapshot(); return value as Row; }
function text(value: unknown, max = 500, optional = false) { if (value == null && optional) return ""; if (typeof value !== "string" || value.length > max || (!optional && !value.trim())) return invalidSnapshot(); return value; }
function amount(value: unknown) { const result = text(value, 40); if (!/^\d{1,14}\.\d{2}$/.test(result)) return invalidSnapshot(); return result; }
function decimal(value: unknown, places: number) { const result = text(value, 40); if (!new RegExp(`^\\d{1,14}(?:\\.\\d{1,${places}})?$`).test(result)) return invalidSnapshot(); return result; }
function date(value: unknown) { const result = text(value, 10); if (!isStrictCalendarDate(result)) return invalidSnapshot(); return result; }
const cents = (value: string) => BigInt(value.replace(".", ""));
export function validateQuotationSnapshot(value: unknown, id: number, revision: number): QuotationOutputDocument["quote"] {
  const q = record(value);
  if (q.id !== id || q.revision !== revision || !Object.hasOwn(STATUS, String(q.status)) || !Array.isArray(q.lines) || q.lines.length < 1 || q.lines.length > 200) return invalidSnapshot();
  const lines = q.lines.map((value, index) => {
    const line = record(value);
    if (line.lineNumber !== index + 1) return invalidSnapshot();
    const result: OutputLine = { lineNumber: index + 1, productCode: text(line.productCode), productName: text(line.productName), specification: text(line.specification, 2000, true), unit: text(line.unit),
      quantity: decimal(line.quantity, 4), unitPrice: decimal(line.unitPrice, 4), taxRate: decimal(line.taxRate, 6), amountExcludingTax: amount(line.amountExcludingTax), taxAmount: amount(line.taxAmount), amountIncludingTax: amount(line.amountIncludingTax), notes: text(line.notes, 500, true) };
    if (cents(result.amountExcludingTax) + cents(result.taxAmount) !== cents(result.amountIncludingTax)) return invalidSnapshot();
    return result;
  });
  const quote = { id, revision, quoteNumber: text(q.quoteNumber), customerName: text(q.customerName), customerGroupName: text(q.customerGroupName, 500, true), orgUnitName: text(q.orgUnitName, 500, true),
    quoteDate: date(q.quoteDate), validUntil: date(q.validUntil), status: String(q.status), notes: text(q.notes, 3000, true), createdBy: text(q.createdBy, 500, true), approvedBy: text(q.approvedBy, 500, true),
    amountExcludingTax: amount(q.amountExcludingTax), taxAmount: amount(q.taxAmount), amountIncludingTax: amount(q.amountIncludingTax), lines };
  for (const key of ["amountExcludingTax", "taxAmount", "amountIncludingTax"] as const) if (lines.reduce((sum, line) => sum + cents(line[key]), BigInt(0)) !== cents(quote[key])) return invalidSnapshot();
  return quote;
}
export function quotationOutputUrl(companyId: number, quotationId: number, revision: number, format: "html" | "csv") {
  return `/api/quotations/document?${new URLSearchParams({ companyId: String(companyId), id: String(quotationId), revision: String(revision), format })}`;
}
export function escapeQuotationHtml(value: string) { return value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!); }
function percentage(value: string) { const [integer, fraction = ""] = value.split("."); const scaled = BigInt(integer) * BigInt(1_000_000) + BigInt(fraction.padEnd(6, "0")); const whole = scaled / BigInt(10_000), decimalPart = (scaled % BigInt(10_000)).toString().padStart(4, "0").replace(/0+$/, ""); return `${whole}${decimalPart ? `.${decimalPart}` : ""}%`; }
function generatedTime(value: string) { return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "medium", hour12: false }).format(new Date(value)); }
function outputWarning(document: QuotationOutputDocument) {
  const q = document.quote;
  return `保存版本 v${q.revision}：${STATUS[q.status]}；当前最新 v${document.currentRevision}：${STATUS[document.currentStatus] ?? document.currentStatus}。${document.expired ? "按输出日期已过有效期。" : ""}${q.status === "draft" || q.status === "submitted" ? "此版本未经批准，不作为已批准报价。" : ""}${document.currentStatus === "cancelled" ? "当前报价已作废，不可作为有效报价。" : ""}${q.revision !== document.currentRevision ? "此为历史版本，不代表当前有效报价。" : ""}`;
}
const PRINT_CSS = `*{box-sizing:border-box}body{margin:0;background:#eef1f6;color:#243247;font:13px/1.5 "Microsoft YaHei","Noto Sans CJK SC",sans-serif}.instructions{max-width:1000px;margin:16px auto;padding:12px 18px;background:#e9f2ff;border:1px solid #c9dcf4}.sheet{max-width:1000px;margin:16px auto;padding:32px;background:white}h1{text-align:center;font-size:24px;margin:0 0 6px}.number{text-align:center;margin:0 0 22px}.meta{display:grid;grid-template-columns:1fr 1fr;gap:7px 24px}.meta p{margin:0;overflow-wrap:anywhere}.notice{padding:10px 12px;border:1px solid #e5cfa7;background:#fff9ed;white-space:pre-wrap;overflow-wrap:anywhere}.company{margin:15px 0;padding:10px 12px;border:1px solid #dce3eb}.company h2{margin:0 0 4px;font-size:14px}.company p{margin:2px 0;overflow-wrap:anywhere}table{border-collapse:collapse;width:100%;table-layout:fixed;margin-top:20px;font-size:11px}th,td{border:1px solid #cfd7e2;padding:7px 5px;vertical-align:top;overflow-wrap:anywhere}th{background:#edf3fa;text-align:left}thead{display:table-header-group}.quote-line{break-inside:avoid;page-break-inside:avoid}.num{text-align:right;font-variant-numeric:tabular-nums}.line-note{display:block;margin-top:4px;color:#65758b;white-space:pre-wrap}.totals{display:flex;justify-content:flex-end;gap:18px;flex-wrap:wrap;margin:14px 0;font-weight:600}.notes{white-space:pre-wrap;overflow-wrap:anywhere}.trace{border-top:1px solid #dce3eb;margin-top:24px;padding-top:10px;font-size:10px;color:#64748b;overflow-wrap:anywhere}.print-end{break-inside:avoid;page-break-inside:avoid}.col1{width:4%}.col2{width:27%}.col3{width:5%}.col4{width:10%}.col5{width:12%}.col6{width:7%}.col7{width:12%}.col8{width:10%}.col9{width:13%}@page{size:A4 portrait;margin:12mm}@media print{body{background:#fff;font-size:10px}.instructions{display:none}.sheet{max-width:none;margin:0;padding:0}h1{font-size:20px}table{font-size:9px}th,td{padding:5px 3px}th{background:#f3f3f3}.notice{background:#fff}.trace{font-size:8px}.company{break-inside:avoid;page-break-inside:avoid}}`;
export const QUOTATION_OUTPUT_CSP = `default-src 'none'; style-src 'sha256-${createHash("sha256").update(PRINT_CSS).digest("base64")}'; script-src 'none'; img-src 'none'; connect-src 'none'; font-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
export function renderQuotationHtml(document: QuotationOutputDocument) {
  const { quote: q, company: c } = document, e = escapeQuotationHtml;
  const rows = q.lines.map(line => `<tr class="quote-line"><td>${line.lineNumber}</td><td>${e(line.productCode)}<br><strong>${e(line.productName)}</strong>${line.specification ? `<br>${e(line.specification)}` : ""}${line.notes ? `<span class="line-note">${e(line.notes)}</span>` : ""}</td><td>${e(line.unit)}</td><td class="num">${e(line.quantity)}</td><td class="num">${e(line.unitPrice)}</td><td class="num">${percentage(line.taxRate)}</td><td class="num">${line.amountExcludingTax}</td><td class="num">${line.taxAmount}</td><td class="num">${line.amountIncludingTax}</td></tr>`).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(q.quoteNumber)} · v${q.revision} · 销售报价</title><style>${PRINT_CSS}</style></head><body><aside class="instructions">打印预览：请使用浏览器菜单的“打印”或 Ctrl+P，可选择“另存为 PDF”。本页不会自动打印或发送。以下为指定已保存版本的输出，不是原始签章文件。</aside><main class="sheet"><h1>销售报价单</h1><p class="number">${e(q.quoteNumber)} · 保存版本 v${q.revision}</p><div class="meta"><p>客户：${e(q.customerName)}</p><p>报价日期：${q.quoteDate}</p><p>客户集团：${e(q.customerGroupName || "—")}</p><p>有效期至：${q.validUntil}</p><p>采购部门：${e(q.orgUnitName || "—")}</p><p>制单人 / 审核人：${e(q.createdBy || "—")} / ${e(q.approvedBy || "—")}</p></div><p class="notice">${e(outputWarning(document))}</p><section class="company"><h2>销售方抬头 · 当前公司资料</h2><p>${e(c.name)} · 税号：${e(c.taxNumber)}</p><p>当前地址：${e(c.address || "未填写")} · 当前电话：${e(c.phone || "未填写")}</p><p>此处资料读取于本次输出时间，未保存在原报价版本中，不代表历史抬头。</p></section><table aria-label="报价商品明细"><colgroup><col class="col1"><col class="col2"><col class="col3"><col class="col4"><col class="col5"><col class="col6"><col class="col7"><col class="col8"><col class="col9"></colgroup><thead><tr><th>#</th><th>原商品编码 / 名称 / 规格</th><th>单位</th><th>数量</th><th>含税单价</th><th>税率</th><th>未税金额</th><th>税额</th><th>含税金额</th></tr></thead><tbody>${rows}</tbody></table><div class="print-end"><div class="totals"><span>未税合计 ¥${q.amountExcludingTax}</span><span>税额 ¥${q.taxAmount}</span><span>价税合计 ¥${q.amountIncludingTax}</span></div><p class="notes">报价备注：${e(q.notes || "无")}</p></div><footer class="trace">金额币种：人民币（CNY）。金额取自本版本已保存快照；单价为含税单价。本单不是发票、付款凭证或出入库凭证。<br>版本记录时间：${e(generatedTime(document.snapshotCreatedAt))}（北京时间） · 生成时间：${e(generatedTime(document.generatedAt))}（北京时间）<br>版本快照校验值 SHA-256：${document.snapshotHash}<br>系统仅记录生成预览，不保证用户已实际打印。</footer></main></body></html>`;
}
export function renderQuotationCsv(document: QuotationOutputDocument) {
  const q = document.quote, c = document.company;
  const headers = ["报价单号", "保存版本", "版本状态", "当前版本", "当前状态", "有效期提示", "报价日期", "有效期至", "原客户名", "原客户集团", "原采购部门", "行号", "原商品编码", "原商品名称", "原规格", "原单位", "数量", "含税单价", "税率", "未税金额", "税额", "含税金额", "行备注", "报价备注", "原制单人", "原审核人", "销售方名称(当前公司资料)", "销售方税号(当前公司资料)", "销售方地址(当前公司资料)", "销售方电话(当前公司资料)", "版本快照SHA256", "生成时间(北京时间)"];
  const rows = q.lines.map(line => [q.quoteNumber, String(q.revision), STATUS[q.status], String(document.currentRevision), STATUS[document.currentStatus] || document.currentStatus, outputWarning(document), q.quoteDate, q.validUntil, q.customerName, q.customerGroupName, q.orgUnitName,
    String(line.lineNumber), line.productCode, line.productName, line.specification, line.unit, line.quantity, line.unitPrice, percentage(line.taxRate), line.amountExcludingTax, line.taxAmount, line.amountIncludingTax, line.notes, q.notes, q.createdBy, q.approvedBy,
    c.name, c.taxNumber, c.address, c.phone, document.snapshotHash, generatedTime(document.generatedAt)]);
  return "\uFEFF" + [headers, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** One repeatable snapshot for immutable version, current header metadata, and audit. */
export async function generateQuotationOutput(db: PostgresDatabase, input: QuotationOutputInput, actor: { id: number; displayName: string }) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").run();
    await tx.prepare("SET LOCAL statement_timeout='15s'").run();
    const row = await tx.prepare(`SELECT v.snapshot_json,v.created_at AS snapshot_created_at,q.revision AS current_revision,q.status AS current_status,
      c.name,c.tax_number,c.invoice_address,c.phone
      FROM sales_quotation_versions v JOIN sales_quotations q ON q.id=v.quotation_id AND q.company_id=v.company_id
      JOIN companies c ON c.id=v.company_id
      WHERE v.company_id=? AND v.quotation_id=? AND v.revision=?`).bind(input.companyId, input.id, input.revision).first<Row>();
    if (!row) throw new AuthError("报价版本不存在或不属于当前公司", 404, "quotation_output_not_found");
    let snapshot: unknown;
    try { snapshot = typeof row.snapshot_json === "string" ? JSON.parse(row.snapshot_json) : row.snapshot_json; } catch { return invalidSnapshot(); }
    const quote = validateQuotationSnapshot(snapshot, input.id, input.revision), generatedAt = new Date().toISOString();
    const document: QuotationOutputDocument = { quote, company: { name: String(row.name), taxNumber: String(row.tax_number), address: String(row.invoice_address ?? ""), phone: String(row.phone ?? "") },
      currentRevision: Number(row.current_revision), currentStatus: String(row.current_status), snapshotHash: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"), snapshotCreatedAt: new Date(String(row.snapshot_created_at)).toISOString(), generatedAt, expired: quote.validUntil < businessToday(new Date(generatedAt)) };
    const body = input.format === "html" ? renderQuotationHtml(document) : renderQuotationCsv(document), byteCount = Buffer.byteLength(body, "utf8");
    if (byteCount > 2 * 1024 * 1024) throw new AuthError("单据输出超过 2MiB，未生成不完整文件；请核对过长备注", 413, "quotation_output_size_limit");
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'export','sales_quotation',?,?)")
      .bind(input.companyId, actor.id, actor.displayName, String(input.id), safeAuditJson({ event: "quotation_document_generated", format: input.format, quotationId: input.id, revision: input.revision,
        currentRevision: document.currentRevision, snapshotHash: document.snapshotHash, rowCount: quote.lines.length, byteCount, actualPrintingConfirmed: false, companyHeaderSource: "current_company_data" })).run();
    return { body, contentType: input.format === "html" ? "text/html; charset=utf-8" : "text/csv; charset=utf-8", filename: `报价-${quote.quoteNumber.replace(/[\\/:*?"<>|\r\n]/g, "_").slice(0, 100)}-v${input.revision}.${input.format}`, rowCount: quote.lines.length, snapshotHash: document.snapshotHash };
  });
}
