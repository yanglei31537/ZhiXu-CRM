import { createHash } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { csvCell } from "./csv";
import { safeAuditJson } from "./enterprise-api-security";
import { escapeQuotationHtml } from "./quotation-output";

export const OPENING_OUTPUT_LIMITS = { documents: 5000, lines: 500, bytes: 8 * 1024 * 1024 } as const;
const STATUS: Record<string, string> = { draft: "待审核", approved: "已承接", cancelled: "已取消", reversed: "已冲销" };
const DISCLAIMER = "库存期初截止日整仓快照；成本口径为源账存货账面成本（book_cost），不是售价、销售收入或总账凭证。草稿/已取消单未承接库存，已冲销单不代表现存库存。输出不会重新过账库存、资金或总账。";
type Row = Record<string, unknown>;
export type OpeningOutputInput = { companyId: number; format: "csv" | "html"; id: number | null; revision: number | null; q: string; status: string; warehouseId: number };
export type OpeningOutputSnapshot = { companyId: number; companyName: string; mode: "detail" | "list"; filters: { q: string; status: string; warehouseId: number }; headers: Row[]; lines: Row[] };
export type OpeningOutputDocument = OpeningOutputSnapshot & { generatedAt: string; snapshotHash: string };
function fail(message: string, status = 400, code = "opening_output_input_invalid"): never { throw new AuthError(message, status, code); }
export function parseOpeningOutput(params: URLSearchParams): OpeningOutputInput {
  const keys = new Set(["companyId", "format", "id", "revision", "q", "status", "warehouseId"]);
  for (const key of params.keys()) if (!keys.has(key) || params.getAll(key).length !== 1) fail("导出参数重复或包含不支持的字段");
  const idValue = (key: string) => { const value = params.get(key) ?? ""; if (!/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) fail("请选择有效的公司、单据及保存版本"); return Number(value); };
  const companyId = idValue("companyId"), format = params.get("format") ?? "csv";
  if (format !== "csv" && format !== "html") fail("仅支持 CSV 或打印预览");
  const detail = params.has("id");
  if (detail && ["q", "status", "warehouseId"].some(key => params.has(key))) fail("单据输出不能同时指定列表筛选");
  if (!detail && (params.has("revision") || format === "html")) fail("打印预览必须选择单据和保存版本");
  const q = (params.get("q") ?? "").trim(), status = params.get("status") ?? "";
  if (q.length > 120 || (status && !Object.hasOwn(STATUS, status))) fail("关键词过长或状态无效");
  return { companyId, format, id: detail ? idValue("id") : null, revision: detail ? idValue("revision") : null, q, status, warehouseId: params.get("warehouseId") ? idValue("warehouseId") : 0 };
}
const HEADER_FIELDS: readonly (readonly [string, string])[] = [
  ["id", "期初单ID"], ["openingNumber", "期初单号"], ["revision", "保存版本"], ["status", "单据状态"], ["warehouseId", "仓库ID"], ["warehouseCode", "原仓库编码"], ["warehouseName", "原仓库名称"], ["cutoffDate", "库存截止日"], ["costBasis", "成本口径"], ["batchManaged", "批次管理"], ["lineCount", "明细行数"],
  ["sourceAmount", "源账金额(至分)"], ["inventoryCostAmount", "精确库存成本"], ["roundingDifference", "舍入差额(源账金额减精确成本)"], ["reason", "操作依据"],
  ["sourceProjectId", "来源迁移项目ID"], ["sourceProjectRevision", "来源项目版本"], ["correctsOpeningId", "更正原期初单ID"], ["correctsOpeningNumber", "更正原期初单号"], ["corrections", "后续更正单(ID/单号/状态)"],
  ["documentId", "承接库存单据ID"], ["documentNumber", "承接库存单号"], ["documentDate", "承接库存业务日期"], ["reversalDocumentId", "冲销库存单据ID"], ["reversalDocumentNumber", "冲销库存单号"], ["reversalDocumentDate", "冲销业务日期"],
  ["createdBy", "制单人(当前姓名)"], ["createdAt", "制单时间"], ["approvedBy", "审核人(当前姓名)"], ["approvedAt", "审核时间"], ["cancelReason", "取消原因"], ["reverseReason", "冲销原因"],
];
const LINE_FIELDS: readonly (readonly [string, string])[] = [
  ["id", "期初明细ID"], ["lineNumber", "行号"], ["productId", "商品ID"], ["productCode", "原商品编码"], ["productName", "原商品名称"], ["unit", "原单位"], ["batchNumber", "批次"], ["quantity", "数量"], ["unitCost", "账面单位成本"], ["sourceAmount", "行源账金额(至分)"], ["inventoryCostAmount", "行精确库存成本"], ["roundingDifference", "行舍入差额"], ["zeroCostReason", "零成本依据"], ["sourceRecordId", "来源迁移记录ID"], ["sourceRecordRevision", "来源记录版本"], ["documentLineId", "承接库存单据明细ID"],
];
const value = (row: Row, key: string) => key === "status" ? STATUS[String(row[key])] ?? String(row[key] ?? "") : String(row[key] ?? "");
function csvRows(document: OpeningOutputDocument) {
  const suffix = [String(document.companyId), document.companyName, document.filters.q, document.filters.status ? STATUS[document.filters.status] : "全部状态", document.filters.warehouseId ? String(document.filters.warehouseId) : "全部仓库", document.snapshotHash, document.generatedAt, DISCLAIMER];
  const suffixHeaders = ["公司ID", "公司名称(当前资料)", "关键词筛选", "状态筛选", "仓库筛选", "输出快照SHA256", "生成时间(UTC)", "使用说明"];
  if (document.mode === "detail") return [[...HEADER_FIELDS.map(f => f[1]), ...LINE_FIELDS.map(f => f[1]), ...suffixHeaders], ...document.lines.map(line => [...HEADER_FIELDS.map(f => value(document.headers[0], f[0])), ...LINE_FIELDS.map(f => value(line, f[0])), ...suffix])];
  return [[...HEADER_FIELDS.map(f => f[1]), ...suffixHeaders], ...document.headers.map(header => [...HEADER_FIELDS.map(f => value(header, f[0])), ...suffix])];
}
export function renderOpeningCsv(document: OpeningOutputDocument) { return "\uFEFF" + csvRows(document).map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n"; }
const PRINT_COLUMN_WIDTHS = [4, 10, 13, 4, 9, 11, 11, 12, 14, 12];
const CSS = `${PRINT_COLUMN_WIDTHS.map((width, index) => `.col-${index}{width:${width}%}`).join("")}*{box-sizing:border-box}body{font:12px/1.45 "Microsoft YaHei",sans-serif;color:#243247;background:#edf1f6;margin:0}.instructions,main{max-width:1120px;margin:18px auto;padding:24px;background:white}.instructions{font-size:12px;padding:12px 18px;border:1px solid #c9d6e5}.document-header{display:flex;gap:24px;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #243247;padding-bottom:12px;margin-bottom:14px}.document-title{min-width:0}h1{font-size:24px;line-height:1.2;letter-spacing:2px;margin:0 0 6px}h2{font-size:13px;margin:18px 0 7px}.company{margin:0;font-weight:600}.document-number{text-align:right;max-width:52%;font-size:12px}.document-number strong{display:block;font-size:15px}.muted{color:#58677a}p,td,dd,strong,.trace{overflow-wrap:anywhere;white-space:pre-wrap}.meta-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px 20px;margin:0 0 14px}.meta-item{min-width:0}.meta-item dt{font-size:10px;color:#58677a;margin-bottom:2px}.meta-item dd{margin:0;font-weight:600}.totals{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border:1px solid #aebed0;margin:0 0 14px;background:#f5f8fc}.total{padding:10px 12px;min-width:0}.total+.total{border-left:1px solid #c9d6e5}.total span{display:block;font-size:10px;color:#58677a}.total strong{display:block;margin-top:4px;font-size:16px;font-variant-numeric:tabular-nums}.notice{font-size:10px;margin:12px 0 0;padding:9px 10px;border-left:3px solid #93a8c0;background:#f4f7fb}.table-section{margin-top:6px}table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:10px;margin:0}th,td{border:1px solid #c1ccda;padding:6px;vertical-align:top}th{background:#edf3f9;text-align:left;font-weight:600}td.numeric{font-variant-numeric:tabular-nums;text-align:right}thead{display:table-header-group}.continuation th{border:0;border-bottom:1px solid #aebed0;background:white;padding:4px 0 7px;font-size:10px;font-weight:400}.continuation span{display:block;overflow-wrap:anywhere}.line-group{break-inside:avoid;page-break-inside:avoid}tr{break-inside:avoid;page-break-inside:avoid}.line-identifiers{display:block;font-size:8px;color:#64748b;margin-top:4px}.line-trace td{font-size:9px;color:#58677a;border-top-style:dotted;padding:4px 6px;background:#fafbfd}.trace-section{margin-top:14px}.trace-grid{font-size:10px;gap:7px 18px}.trace-grid dd{font-weight:400}.operation-reason{font-size:11px;margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.approval-grid{border-top:1px solid #aebed0;margin-top:16px;padding-top:10px}.trace{font-size:9px;border-top:1px solid #ccd6e2;margin-top:14px;padding-top:8px;overflow-wrap:anywhere}.trace p{margin:3px 0}.document-header,.totals,.meta-item,.approval-grid{break-inside:avoid;page-break-inside:avoid}h2{break-after:avoid;page-break-after:avoid}@page{size:A4 landscape;margin:12mm}@media print{body{background:white;font-size:10px}.instructions{display:none}main{max-width:none;margin:0;padding:0}.document-header{padding-bottom:8px;margin-bottom:10px}h1{font-size:20px}.document-number strong{font-size:13px}.meta-grid{gap:6px 14px;margin-bottom:10px}.totals{margin-bottom:10px}.total{padding:7px 10px}.total strong{font-size:13px}table{font-size:9px}th,td{padding:4px}.line-trace td{font-size:8px;padding:3px 4px}.trace-grid{font-size:9px}.notice{font-size:9px}.trace{font-size:8px}}@media screen and (max-width:720px){.instructions,main{margin:10px;padding:14px}.document-header{gap:12px}.meta-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.total{padding:7px}.total strong{font-size:12px}table{font-size:9px}th,td{padding:4px}}`;
export const OPENING_OUTPUT_CSP = `default-src 'none'; style-src 'sha256-${createHash("sha256").update(CSS).digest("base64")}'; script-src 'none'; img-src 'none'; connect-src 'none'; font-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
export function renderOpeningHtml(document: OpeningOutputDocument) {
  const e = escapeQuotationHtml, header = document.headers[0], label = (key: string) => HEADER_FIELDS.find(field => field[0] === key)![1];
  const metadata = (keys: string[], optional = false) => keys.filter(key => !optional || value(header, key).trim()).map(key => `<div class="meta-item" data-field="${key}"><dt>${e(label(key))}</dt><dd>${e(value(header, key) || "—")}</dd></div>`).join("");
  const mainFields = ["warehouseName", "warehouseCode", "cutoffDate", "status", "batchManaged", "lineCount"];
  const approvalFields = ["createdBy", "createdAt", "approvedBy", "approvedAt"];
  const shownFields = new Set(["openingNumber", "revision", "sourceAmount", "inventoryCostAmount", "roundingDifference", "reason", ...mainFields, ...approvalFields]);
  const traceFields = HEADER_FIELDS.map(([key]) => key).filter(key => !shownFields.has(key));
  const cells = ["lineNumber", "productCode", "productName", "unit", "batchNumber", "quantity", "unitCost", "sourceAmount", "inventoryCostAmount", "roundingDifference"];
  const tableRows = document.lines.map(line => {
    const trace = [["sourceRecordId", "来源记录 ID"], ["sourceRecordRevision", "来源版本"], ["documentLineId", "承接库存行 ID"], ["zeroCostReason", "零成本依据"]].filter(([key]) => value(line, key).trim()).map(([key, title]) => `${title}：${value(line, key)}`).join(" · ");
    return `<tbody class="line-group"><tr>${cells.map(key => `<td${["quantity", "unitCost", "sourceAmount", "inventoryCostAmount", "roundingDifference"].includes(key) ? ' class="numeric"' : ""}>${e(value(line, key))}${key === "productCode" && value(line, "productId") ? `<small class="line-identifiers">商品 ID ${e(value(line, "productId"))}</small>` : ""}${key === "productName" && value(line, "id") ? `<small class="line-identifiers">期初明细 ID ${e(value(line, "id"))}</small>` : ""}</td>`).join("")}</tr>${trace ? `<tr class="line-trace"><td colspan="10">${e(trace)}</td></tr>` : ""}</tbody>`;
  }).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(value(header, "openingNumber"))} · 库存期初 v${e(value(header, "revision"))}</title><style>${CSS}</style></head><body>
<aside class="instructions">打印预览：使用浏览器“打印”或 Ctrl+P，可另存为 PDF；本页不会自动打印。系统仅记录生成预览，不代表已实际打印。</aside>
<main><header class="document-header"><div class="document-title"><h1>库存期初单</h1><p class="company">${e(document.companyName)}</p><span class="muted">公司名称为当前资料</span></div><div class="document-number"><strong>${e(value(header, "openingNumber"))}</strong>保存版本 v${e(value(header, "revision"))} · ${e(value(header, "status"))}</div></header>
<dl class="meta-grid" aria-label="期初核心信息">${metadata(mainFields)}</dl>
<section class="totals" aria-label="期初成本汇总">${[["sourceAmount", "源账金额（至分）"], ["inventoryCostAmount", "精确库存成本"], ["roundingDifference", "舍入差额（源账金额 − 精确成本）"]].map(([key, title]) => `<div class="total"><span>${e(title)}</span><strong>${e(value(header, key))}</strong></div>`).join("")}</section>
<section class="table-section"><table aria-label="库存期初商品明细"><colgroup>${PRINT_COLUMN_WIDTHS.map((_width, index) => `<col class="col-${index}">`).join("")}</colgroup><thead><tr class="continuation"><th colspan="10"><span>${e(document.companyName)} · 库存期初商品明细 · ${e(value(header, "openingNumber"))} · V${e(value(header, "revision"))} · 截止 ${e(value(header, "cutoffDate"))} · 共 ${document.lines.length} 行</span></th></tr><tr>${cells.map(key => `<th scope="col">${e(LINE_FIELDS.find(f => f[0] === key)![1])}</th>`).join("")}</tr></thead>${tableRows}</table></section>
${value(header, "reason").trim() ? `<section class="trace-section"><h2>操作依据</h2><p class="operation-reason">${e(value(header, "reason"))}</p></section>` : ""}
<section class="trace-section" aria-label="来源与关联单据"><h2>来源与关联单据</h2><dl class="meta-grid trace-grid">${metadata(traceFields, true)}</dl></section>
<dl class="meta-grid approval-grid" aria-label="制单与审核">${metadata(approvalFields, true)}</dl>
<p class="notice">${e(DISCLAIMER)}</p>
<footer class="trace"><p>本次生成读取同一数据库快照；金额、数量与成本保留十进制原精度，不按售价重算。非总账记账凭证；未确认实际打印。</p><p>生成时间（UTC）：${e(document.generatedAt)}</p><p>输出快照 SHA-256：${e(document.snapshotHash)}</p></footer></main></body></html>`;
}

const HEADER_SQL = `SELECT o.id,o.opening_number AS "openingNumber",o.revision,o.status,o.warehouse_id AS "warehouseId",o.warehouse_code AS "warehouseCode",o.warehouse_name AS "warehouseName",o.cutoff_date AS "cutoffDate",o.cost_basis AS "costBasis",CASE WHEN o.batch_managed=1 THEN '是' ELSE '否' END AS "batchManaged",
 a.line_count AS "lineCount",a.source_amount AS "sourceAmount",a.inventory_cost_amount AS "inventoryCostAmount",a.rounding_difference AS "roundingDifference",o.reason,
 o.source_project_id AS "sourceProjectId",o.source_project_revision AS "sourceProjectRevision",o.corrects_opening_id AS "correctsOpeningId",original.opening_number AS "correctsOpeningNumber",
 (SELECT string_agg(c.id::text||'/'||c.opening_number||'/'||c.status,'; ' ORDER BY c.id) FROM inventory_openings c WHERE c.company_id=o.company_id AND c.corrects_opening_id=o.id) AS corrections,
 o.document_id AS "documentId",d.document_number AS "documentNumber",d.business_date AS "documentDate",o.reversal_document_id AS "reversalDocumentId",r.document_number AS "reversalDocumentNumber",r.business_date AS "reversalDocumentDate",
 u.display_name AS "createdBy",o.created_at AS "createdAt",ap.display_name AS "approvedBy",o.approved_at AS "approvedAt",o.cancel_reason AS "cancelReason",o.reverse_reason AS "reverseReason"
 FROM inventory_openings o JOIN users u ON u.id=o.created_by_user_id LEFT JOIN users ap ON ap.id=o.approved_by_user_id
 LEFT JOIN inventory_openings original ON original.company_id=o.company_id AND original.id=o.corrects_opening_id
 LEFT JOIN inventory_documents d ON d.company_id=o.company_id AND d.id=o.document_id LEFT JOIN inventory_documents r ON r.company_id=o.company_id AND r.id=o.reversal_document_id
 CROSS JOIN LATERAL (SELECT count(*)::integer AS line_count,COALESCE(sum(l.source_amount),0)::text AS source_amount,COALESCE(sum(l.quantity*l.unit_cost),0)::text AS inventory_cost_amount,COALESCE(sum(l.source_amount-l.quantity*l.unit_cost),0)::text AS rounding_difference FROM inventory_opening_lines l WHERE l.company_id=o.company_id AND l.opening_id=o.id) a`;
export async function generateOpeningOutput(db: PostgresDatabase, input: OpeningOutputInput, actor: { id: number; displayName: string }) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").run();
    await tx.prepare("SET LOCAL statement_timeout='15s'").run();
    const company = await tx.prepare("SELECT name FROM companies WHERE id=?").bind(input.companyId).first<{ name: string }>();
    if (!company) fail("公司不存在", 404, "opening_output_not_found");
    const headers = input.id ? (await tx.prepare(`${HEADER_SQL} WHERE o.company_id=? AND o.id=?`).bind(input.companyId, input.id).all<Row>()).results :
      (await tx.prepare(`${HEADER_SQL} WHERE o.company_id=? AND (?='' OR o.status=?) AND (?=0 OR o.warehouse_id=?) AND (?='' OR o.opening_number ILIKE ? OR o.warehouse_name ILIKE ? OR o.reason ILIKE ?) ORDER BY o.cutoff_date DESC,o.id DESC LIMIT ?`).bind(input.companyId, input.status, input.status, input.warehouseId, input.warehouseId, input.q, `%${input.q}%`, `%${input.q}%`, `%${input.q}%`, OPENING_OUTPUT_LIMITS.documents + 1).all<Row>()).results;
    if (headers.length > OPENING_OUTPUT_LIMITS.documents) fail("筛选结果超过 5,000 张期初单，请缩小筛选后导出；未生成截断文件", 413, "opening_output_size_limit");
    if (input.id && !headers.length) fail("期初单不存在或不属于当前公司", 404, "opening_output_not_found");
    if (input.id && Number(headers[0].revision) !== input.revision) fail("期初单版本已变化，未输出其他版本。请刷新详情核对后重新导出", 409, "opening_output_revision_conflict");
    const lines = input.id ? (await tx.prepare(`SELECT id,line_number AS "lineNumber",product_id AS "productId",product_code AS "productCode",product_name AS "productName",unit,batch_number AS "batchNumber",quantity::text AS quantity,unit_cost::text AS "unitCost",source_amount::text AS "sourceAmount",(quantity*unit_cost)::text AS "inventoryCostAmount",(source_amount-quantity*unit_cost)::text AS "roundingDifference",zero_cost_reason AS "zeroCostReason",source_record_id AS "sourceRecordId",source_record_revision AS "sourceRecordRevision",document_line_id AS "documentLineId" FROM inventory_opening_lines WHERE company_id=? AND opening_id=? ORDER BY line_number,id LIMIT ?`).bind(input.companyId, input.id, OPENING_OUTPUT_LIMITS.lines + 1).all<Row>()).results : [];
    if (input.id && (!lines.length || lines.length > OPENING_OUTPUT_LIMITS.lines || lines.length !== Number(headers[0].lineCount))) fail("期初明细不完整或超过 500 行，未生成文件", 409, "opening_output_snapshot_invalid");
    const snapshot: OpeningOutputSnapshot = { companyId: input.companyId, companyName: company.name, mode: input.id ? "detail" : "list", filters: { q: input.q, status: input.status, warehouseId: input.warehouseId }, headers, lines };
    const snapshotHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"), generatedAt = new Date().toISOString();
    const document = { ...snapshot, snapshotHash, generatedAt }, body = input.format === "html" ? renderOpeningHtml(document) : renderOpeningCsv(document), byteCount = Buffer.byteLength(body, "utf8");
    if (byteCount > OPENING_OUTPUT_LIMITS.bytes) fail("输出超过 8 MiB，请缩小筛选或核对过长内容；未生成截断文件", 413, "opening_output_size_limit");
    const rowCount = input.id ? lines.length : headers.length;
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'export',?,?,?)").bind(input.companyId, actor.id, actor.displayName, input.id ? "inventory_opening" : "inventory_opening_report", input.id ? String(input.id) : "list", safeAuditJson({ event: "inventory_opening_output_generated", format: input.format, mode: snapshot.mode, openingId: input.id, revision: input.revision, filters: snapshot.filters, documentCount: headers.length, rowCount, byteCount, snapshotHash, generatedAt, actualPrintingConfirmed: false, generalLedgerPosted: false })).run();
    const basename = (input.id ? `${String(headers[0].openingNumber)}-v${input.revision}-库存期初明细` : "库存期初-当前筛选汇总").replace(/[\\/:*?"<>|\r\n]/g, "_");
    return { body, filename: `${basename}.${input.format}`, contentType: input.format === "html" ? "text/html; charset=utf-8" : "text/csv; charset=utf-8", snapshotHash, rowCount, documentCount: headers.length };
  });
}
