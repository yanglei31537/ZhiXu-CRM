import { createHash } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { csvCell } from "./csv";
import { safeAuditJson } from "./enterprise-api-security";
import { parsePurchaseReceiptsQuery, type PurchaseReceiptsQuery } from "./purchase-receipts-input";
import { purchaseReceiptReadScope } from "./purchase-receipts-service";
import { PURCHASE_RECEIPT_OUTPUT_LIMITS as LIMITS } from "./purchase-receipts-output-model";
import { escapeQuotationHtml as escapeHtml } from "./quotation-output";
import { INVENTORY_DOCUMENT_STATUS } from "./inventory-document-types";

type Row = Record<string, unknown>;
type Column = readonly [string, string];
export type PurchaseReceiptOutputInput = { query: PurchaseReceiptsQuery; scope: "summary" | "detail"; format: "csv" | "html" };
export type PurchaseReceiptOutputDocument = {
  companyId: number; companyName: string; scope: "summary" | "detail"; receiptId: number | null;
  filters: Record<string, unknown>; receipts: Row[]; lines: Row[]; returns: Row[];
  generatedAt: string; snapshotHash: string;
};
export const PURCHASE_RECEIPT_OUTPUT_NOTICE = "原收货金额取自当次已存记录，包含分次收货累计舍入差额，不按单次数量乘单价重算。退货区展示本次生成时已登记退货，可能发生在收货筛选日期范围之后；不覆盖原收货，不代表当前库存、应付余额、付款或税票状态。供应商、仓库、人员与公司资料为当前资料；商品编码、名称和单位为采购行原快照。系统仅记录生成文件或打印预览，不代表已实际打印或发送。";
const RETURN_LABELS: Record<string, string> = { none: "未退货", partial: "部分退货", full: "全部退货" };
// Match the receiving workspace labels; CSV deliberately retains original status codes.
const PURCHASE_ORDER_LABELS: Record<string, string> = { draft: "草稿", approved: "已审核", partial_received: "部分收货", received: "已收齐", cancelled: "已取消", closed: "剩余采购已结束" };
const printStatus = (value: unknown, labels: Record<string, string>) => labels[String(value)] ?? `未知状态（${String(value ?? "未提供")}）`;
function fail(message: string, status = 400, code = "purchase_receipt_output_input_invalid"): never { throw new AuthError(message, status, code); }
export function parsePurchaseReceiptOutput(params: URLSearchParams): PurchaseReceiptOutputInput {
  const allowed = new Set(["companyId", "id", "q", "dateFrom", "dateTo", "supplierId", "warehouseId", "purchaseOrderId", "returnState", "scope", "format"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) fail("输出参数重复或包含不支持的字段");
  const scope = params.get("scope") ?? (params.has("id") ? "detail" : "summary"), format = params.get("format") ?? "csv";
  if (scope !== "summary" && scope !== "detail") fail("仅支持收货汇总或明细输出");
  if (format !== "csv" && format !== "html") fail("仅支持 CSV 或打印预览");
  if (params.has("id") && scope !== "detail") fail("指定收货单只能输出本单明细");
  if (format === "html" && (!params.has("id") || scope !== "detail")) fail("打印预览必须选择一张收货单");
  const queryParams = new URLSearchParams(params); queryParams.delete("scope"); queryParams.delete("format");
  return { query: parsePurchaseReceiptsQuery(queryParams), scope, format };
}
const HEADER: readonly Column[] = [
  ["id", "收货单ID"], ["document_number", "收货单号"], ["business_date", "收货业务日期"], ["document_id", "库存单据ID"], ["document_status", "库存单据状态"],
  ["purchase_order_id", "来源采购单ID"], ["order_number", "来源采购单号"], ["order_status", "采购单当前状态"],
  ["supplier_id", "供应商ID"], ["supplier_code", "供应商编码(当前)"], ["supplier_name", "供应商名称(当前资料)"], ["supplier_status", "供应商当前状态"],
  ["warehouse_id", "仓库ID"], ["warehouse_code", "仓库编码(当前)"], ["warehouse_name", "仓库名称(当前资料)"], ["warehouse_status", "仓库当前状态"],
  ["line_count", "原收货明细行数"], ["amount_excluding_tax", "原收货未税金额"], ["tax_amount", "原收货税额"], ["amount_including_tax", "原收货含税金额"],
  ["return_state", "生成时当前退货状态"], ["return_count", "生成时当前退货单数"], ["returned_net", "生成时当前退货未税金额"], ["returned_tax", "生成时当前退货税额"], ["returned_gross", "生成时当前退货含税金额"],
  ["created_by_user_id", "收货操作人ID"], ["created_by", "收货操作人(当前姓名)"], ["created_at", "收货登记时间"], ["notes", "原收货备注"],
];
const DETAIL: readonly Column[] = [
  ["record_type", "记录类型(收货与退货请分区汇总)"], ["receipt_id", "收货单ID"], ["receipt_number", "原收货单号"], ["receipt_date", "原收货日期"],
  ["order_number", "原采购单号"], ["supplier_name", "供应商名称(当前资料)"], ["supplier_status", "供应商当前状态"], ["warehouse_name", "仓库名称(当前资料)"], ["warehouse_status", "仓库当前状态"],
  ["return_number", "退货单号"], ["business_date", "该记录业务日期"], ["id", "该记录明细ID"], ["receipt_line_id", "来源收货行ID"], ["purchase_order_line_id", "来源采购行ID"], ["inventory_document_id", "该记录库存单ID"], ["inventory_document_line_id", "该记录库存行ID"],
  ["product_id", "商品ID"], ["product_code", "原商品编码"], ["product_name", "原商品名称"], ["unit", "原单位"], ["batch_number", "原批次"], ["quantity", "该记录数量"],
  ["unit_price", "原收货未税单价"], ["tax_rate", "原收货税率"], ["amount_excluding_tax", "该记录未税金额"], ["tax_amount", "该记录税额"], ["amount_including_tax", "该记录含税金额"],
  ["returned_quantity", "原收货行当前累计退货数量"], ["net_received_quantity", "原收货行扣退货数量(非现存库存)"], ["created_by", "该记录操作人(当前姓名)"], ["notes", "备注/退货原因"],
];
const val = (row: Row, key: string) => key === "return_state" ? RETURN_LABELS[String(row[key])] ?? String(row[key] ?? "") : String(row[key] ?? "");
const namedStatus = (value: unknown) => String(value) === "active" ? "启用" : `已停用/当前状态：${String(value ?? "未知")}`;
function exactSize(body: string) { if (Buffer.byteLength(body, "utf8") > LIMITS.bytes) fail("输出超过 8 MiB，请缩小筛选或核对过长内容；未生成截断文件", 413, "purchase_receipt_output_size_limit"); }
function detailedRows(doc: PurchaseReceiptOutputDocument) {
  const headers = new Map(doc.receipts.map(r => [Number(r.id), r]));
  return [...doc.lines.map((row): Row => ({ ...row, record_type: "原收货行" })), ...doc.returns.map((row): Row => ({ ...row, record_type: "生成时当前已登记退货行" }))].map(row => {
    const h = headers.get(Number(row.receipt_id))!;
    return { ...row, receipt_number: h.document_number, receipt_date: h.business_date, order_number: h.order_number, supplier_name: h.supplier_name, supplier_status: h.supplier_status, warehouse_name: h.warehouse_name, warehouse_status: h.warehouse_status };
  });
}
export function renderPurchaseReceiptCsv(doc: PurchaseReceiptOutputDocument) {
  const columns = doc.scope === "summary" ? HEADER : DETAIL, rows = doc.scope === "summary" ? doc.receipts : detailedRows(doc);
  const metaHeaders = ["公司ID", "公司名称(当前资料)", "收货筛选条件", "日期口径", "生成时间(UTC)", "输出快照SHA256", "说明"],
    meta = [String(doc.companyId), doc.companyName, JSON.stringify(doc.filters), "receipt_business_date", doc.generatedAt, doc.snapshotHash, PURCHASE_RECEIPT_OUTPUT_NOTICE];
  const chunks = ["\uFEFF" + [...columns.map(c => c[1]), ...metaHeaders].map(csvCell).join(",") + "\r\n"];
  let bytes = Buffer.byteLength(chunks[0], "utf8");
  for (const row of rows) {
    const line = [...columns.map(([key]) => val(row, key)), ...meta].map(csvCell).join(",") + "\r\n";
    bytes += Buffer.byteLength(line, "utf8");
    if (bytes > LIMITS.bytes) fail("输出超过 8 MiB，请缩小筛选分段导出；未生成截断文件", 413, "purchase_receipt_output_size_limit");
    chunks.push(line);
  }
  return chunks.join("");
}
const PRINT_CSS = `*{box-sizing:border-box}body{font:12px/1.5 "Microsoft YaHei",sans-serif;color:#243247;background:#edf1f6;margin:0}.instructions,main{max-width:1120px;margin:18px auto;background:white;padding:22px}.instructions{padding:12px;font-size:12px}h1{font-size:24px;margin:0}h2{font-size:15px;margin:20px 0 8px}p{margin:5px 0}.muted,.notice{font-size:11px;color:#52627a}.top{border-bottom:2px solid #243247;padding-bottom:10px}.metadata{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px 18px;margin:12px 0}.totals{padding:10px;border:1px solid #adbdcc;background:#f3f6fa;display:flex;gap:30px;flex-wrap:wrap;font-variant-numeric:tabular-nums}.notice{padding:10px;background:#f5f8fb;border-left:3px solid #93a8c0;margin:12px 0}table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:10px}th,td{border:1px solid #c1ccda;padding:5px;vertical-align:top;overflow-wrap:anywhere;white-space:pre-wrap}th{background:#eef4fa;text-align:left}thead{display:table-header-group}tr{break-inside:avoid;page-break-inside:avoid}h2{break-after:avoid;page-break-after:avoid}p,.metadata div,.trace{overflow-wrap:anywhere;white-space:pre-wrap}.money{text-align:right;font-variant-numeric:tabular-nums}.trace{font-size:9px;margin-top:14px;border-top:1px solid #ccd6e2;padding-top:8px}.small{display:block;font-size:9px;color:#52627a}.continuation th{background:white;border:0;padding:4px 0}.c1{width:5%}.c2{width:19%}.c3{width:6%}.c4{width:10%}.c5{width:10%}.c6{width:12%}.c7{width:8%}.c8{width:10%}.c9{width:9%}.c10{width:11%}@page{size:A4 landscape;margin:12mm}@media print{body{background:white}main{margin:0;padding:0;max-width:none}.instructions{display:none}th,td{padding:4px}h1{font-size:21px}}`;
export const PURCHASE_RECEIPT_OUTPUT_CSP = `default-src 'none'; style-src 'sha256-${createHash("sha256").update(PRINT_CSS).digest("base64")}'; script-src 'none'; img-src 'none'; connect-src 'none'; font-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
export function renderPurchaseReceiptHtml(doc: PurchaseReceiptOutputDocument) {
  const e = escapeHtml, h = doc.receipts[0];
  const originalRows = doc.lines.map((l, index) => `<tr><td>${index + 1}</td><td>${e(val(l, "product_code"))}<br>${e(val(l, "product_name"))}<span class="small">商品ID ${e(val(l, "product_id"))} · 收货行 ${e(val(l, "receipt_line_id"))} · 采购行 ${e(val(l, "purchase_order_line_id"))} · 库存行 ${e(val(l, "inventory_document_line_id"))}</span></td><td>${e(val(l, "unit"))}</td><td>${e(val(l, "batch_number"))}</td>${["quantity", "unit_price", "tax_rate", "amount_excluding_tax", "tax_amount", "amount_including_tax"].map(key => `<td class="money">${e(val(l, key))}</td>`).join("")}</tr>`).join("");
  const returns = doc.returns.map(l => `<tr><td>${e(val(l, "return_number"))}<span class="small">退货ID ${e(val(l, "return_id"))} · 库存单 ${e(val(l, "inventory_document_id"))}</span></td><td>${e(val(l, "business_date"))}</td><td>${e(val(l, "product_code"))}<br>${e(val(l, "product_name"))}<span class="small">原收货行 ${e(val(l, "receipt_line_id"))} · 退货行 ${e(val(l, "id"))}</span></td><td>${e(val(l, "unit"))} / ${e(val(l, "batch_number"))}</td>${["quantity", "amount_excluding_tax", "tax_amount", "amount_including_tax"].map(key => `<td class="money">${e(val(l, key))}</td>`).join("")}<td>${e(val(l, "created_by"))}<br>${e(val(l, "notes"))}</td></tr>`).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(val(h, "document_number"))} · 采购收货单</title><style>${PRINT_CSS}</style></head><body><aside class="instructions">打印预览：请使用浏览器“打印”或 Ctrl+P，可另存为 PDF；不会自动打印或发送。本页不是历史签章原件。</aside><main><header class="top"><h1>采购收货单</h1><p>${e(doc.companyName)} <span class="muted">（当前公司资料）</span></p><p>${e(val(h, "document_number"))} · 收货日期 ${e(val(h, "business_date"))} · 库存单状态 ${e(printStatus(h.document_status, INVENTORY_DOCUMENT_STATUS))}</p></header>
<section class="metadata"><div>供应商（当前）：${e(val(h, "supplier_code"))} ${e(val(h, "supplier_name"))}<br>${e(namedStatus(h.supplier_status))}</div><div>仓库（当前）：${e(val(h, "warehouse_code"))} ${e(val(h, "warehouse_name"))}<br>${e(namedStatus(h.warehouse_status))}</div><div>来源采购单：${e(val(h, "order_number"))}<br>当前状态 ${e(printStatus(h.order_status, PURCHASE_ORDER_LABELS))}</div><div>收货操作人（当前姓名）：${e(val(h, "created_by"))}</div><div>登记时间：${e(val(h, "created_at"))}</div><div>收货ID ${e(val(h, "id"))} · 库存单ID ${e(val(h, "document_id"))}</div></section>
<section class="totals">${[["amount_excluding_tax", "原收货未税金额"], ["tax_amount", "原收货税额"], ["amount_including_tax", "原收货含税金额"]].map(([k, title]) => `<span>${title}：<strong>${e(val(h, k))}</strong></span>`).join("")}</section>
<h2>原收货商品明细（不扣减后续退货）</h2><table aria-label="原收货明细"><colgroup>${Array.from({ length: 10 }, (_, i) => `<col class="c${i + 1}">`).join("")}</colgroup><thead><tr class="continuation"><th colspan="10">${e(val(h, "document_number"))} · ${e(val(h, "business_date"))} · 共 ${doc.lines.length} 行</th></tr><tr>${["#", "原商品编码 / 名称", "单位", "批次", "数量", "未税单价", "税率", "未税金额", "税额", "含税金额"].map(label => `<th>${label}</th>`).join("")}</tr></thead><tbody>${originalRows}</tbody></table>
<p>原收货备注：${e(val(h, "notes") || "无")}</p><h2>生成时当前退货情况 · ${e(val(h, "return_state"))}</h2><p class="muted">以下退货可能发生在收货筛选范围之后。数量和金额为独立退货记录；不得与上方原收货金额直接相加。扣退货数量也不是当前库存。</p><section class="totals">${[["returned_net", "累计退货未税金额"], ["returned_tax", "累计退货税额"], ["returned_gross", "累计退货含税金额"]].map(([k, title]) => `<span>${title}：${e(val(h, k))}</span>`).join("")}</section>
${doc.returns.length ? `<table aria-label="当前退货明细"><thead><tr>${["退货单", "退货日期", "原商品", "单位 / 批次", "退货数量", "未税金额", "税额", "含税金额", "操作人(当前) / 原因"].map(label => `<th>${label}</th>`).join("")}</tr></thead><tbody>${returns}</tbody></table>` : "<p>本次生成时没有已登记采购退货。</p>"}
<p class="notice">${e(PURCHASE_RECEIPT_OUTPUT_NOTICE)}</p><footer class="trace">金额币种：人民币（CNY）。来源采购单ID ${e(val(h, "purchase_order_id"))}。本次输出读取同一数据库快照。<br>生成时间（UTC）：${e(doc.generatedAt)}<br>输出快照 SHA-256：${e(doc.snapshotHash)}</footer></main></body></html>`;
}

const LINES_SQL = `SELECT l.id,l.id AS receipt_line_id,l.receipt_id,l.purchase_order_line_id,l.product_id,l.inventory_document_id,l.inventory_document_line_id,dl.line_number,
  pl.product_code,pl.product_name,pl.unit,l.batch_number,l.quantity::text,l.unit_price::text,l.tax_rate::text,
  l.amount_excluding_tax::text,l.tax_amount::text,l.amount_including_tax::text,r.business_date::text,u.display_name AS created_by,r.notes,
  ret.quantity::text AS returned_quantity,(l.quantity-ret.quantity)::text AS net_received_quantity
  FROM purchase_receipt_lines l JOIN purchase_receipts r ON r.id=l.receipt_id AND r.company_id=l.company_id
  JOIN purchase_order_lines pl ON pl.id=l.purchase_order_line_id AND pl.purchase_order_id=l.purchase_order_id AND pl.company_id=l.company_id
  JOIN inventory_document_lines dl ON dl.id=l.inventory_document_line_id AND dl.document_id=l.inventory_document_id AND dl.company_id=l.company_id JOIN users u ON u.id=r.created_by_user_id
  LEFT JOIN LATERAL(SELECT COALESCE(SUM(x.quantity),0) AS quantity FROM inventory_return_lines x JOIN inventory_returns h ON h.id=x.return_id AND h.company_id=x.company_id
    WHERE x.purchase_receipt_line_id=l.id AND x.purchase_receipt_id=l.receipt_id AND x.company_id=l.company_id AND h.purchase_receipt_id=l.receipt_id AND h.kind='purchase_return') ret ON true
  WHERE l.company_id=? AND l.receipt_id=ANY(?::integer[]) ORDER BY r.business_date DESC,r.id DESC,dl.line_number,l.id LIMIT ?`;
const RETURNS_SQL = `SELECT l.id,r.id AS return_id,r.return_number,l.purchase_receipt_id AS receipt_id,l.purchase_receipt_line_id AS receipt_line_id,
  pl.purchase_order_line_id,l.product_id,r.inventory_document_id,l.inventory_document_line_id,l.product_code,l.product_name,l.unit,l.batch_number,
  l.quantity::text,pl.unit_price::text,pl.tax_rate::text,l.amount_excluding_tax::text,l.tax_amount::text,l.amount_including_tax::text,r.business_date::text,u.display_name AS created_by,r.reason AS notes
  FROM inventory_return_lines l JOIN inventory_returns r ON r.id=l.return_id AND r.company_id=l.company_id AND r.purchase_receipt_id=l.purchase_receipt_id
  JOIN purchase_receipt_lines pl ON pl.id=l.purchase_receipt_line_id AND pl.receipt_id=l.purchase_receipt_id AND pl.company_id=l.company_id
  JOIN users u ON u.id=r.created_by_user_id WHERE l.company_id=? AND l.purchase_receipt_id=ANY(?::integer[]) AND r.kind='purchase_return'
  ORDER BY r.business_date DESC,r.id DESC,l.id LIMIT ?`;
export async function generatePurchaseReceiptOutput(db: PostgresDatabase, input: PurchaseReceiptOutputInput, actor: { id: number; displayName: string }, permissions: readonly string[]) {
  for (const permission of ["suppliers.read", "inventory.read", "reports.export"]) if (!permissions.includes(permission)) fail("没有生成采购收货文件的权限", 403, "permission_denied");
  const q = input.query;
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").run();
    await tx.prepare("SET LOCAL statement_timeout='20s'").run();
    const company = await tx.prepare("SELECT name FROM companies WHERE id=?").bind(q.companyId).first<{ name: string }>();
    if (!company) fail("公司不存在", 404, "purchase_receipt_output_not_found");
    const scope = purchaseReceiptReadScope(q);
    const headers = (await tx.prepare(`${scope.sql} ORDER BY business_date DESC,id DESC LIMIT ?`).bind(...scope.values, LIMITS.documents + 1).all<Row>()).results;
    if (headers.length > LIMITS.documents) fail("匹配收货单超过 5,000 张，请缩小收货日期或筛选范围；未生成截断文件", 413, "purchase_receipt_output_document_limit");
    if (q.id && headers.length !== 1) fail("收货单不存在或不属于当前公司", 404, "purchase_receipt_output_not_found");
    if (headers.some(row => !Number.isSafeInteger(Number(row.line_count)) || Number(row.line_count) < 1 || Number(row.line_count) > LIMITS.receiptLines)) fail("原收货明细缺失或超过单据100行上限，请核对来源；未输出不完整单据", 409, "purchase_receipt_output_snapshot_invalid");
    exactSize(JSON.stringify(headers));
    const ids = `{${headers.map(row => Number(row.id)).join(",")}}`;
    const aggregates = headers.length ? (await tx.prepare(`SELECT r.purchase_receipt_id AS receipt_id,COUNT(*)::integer AS return_count,
      COALESCE(SUM(r.amount_excluding_tax),0)::text AS returned_net,COALESCE(SUM(r.tax_amount),0)::text AS returned_tax,COALESCE(SUM(r.amount_including_tax),0)::text AS returned_gross,
      COALESCE(SUM((SELECT COUNT(*) FROM inventory_return_lines l WHERE l.return_id=r.id AND l.company_id=r.company_id)),0)::integer AS return_line_count
      FROM inventory_returns r WHERE r.company_id=? AND r.purchase_receipt_id=ANY(?::integer[]) AND r.kind='purchase_return' GROUP BY r.purchase_receipt_id`).bind(q.companyId, ids).all<Row>()).results : [];
    const aggregateMap = new Map(aggregates.map(row => [Number(row.receipt_id), row]));
    const receipts: Row[] = headers.map(row => ({ ...row, return_count: 0, returned_net: "0.00", returned_tax: "0.00", returned_gross: "0.00", ...aggregateMap.get(Number(row.id)) }));
    const expectedLines = headers.reduce((n, row) => n + Number(row.line_count), 0), expectedReturns = aggregates.reduce((n, row) => n + Number(row.return_line_count), 0);
    if (input.scope === "detail" && expectedLines + expectedReturns > LIMITS.rows) fail("收货与当前退货明细合计超过 20,000 行，请缩小筛选；未生成截断文件", 413, "purchase_receipt_output_row_limit");
    const lines = input.scope === "detail" && headers.length ? (await tx.prepare(LINES_SQL).bind(q.companyId, ids, LIMITS.rows + 1).all<Row>()).results : [];
    const returns = input.scope === "detail" && headers.length ? (await tx.prepare(RETURNS_SQL).bind(q.companyId, ids, LIMITS.rows + 1).all<Row>()).results : [];
    if (input.scope === "detail" && (lines.length !== expectedLines || returns.length !== expectedReturns)) fail("收货或退货来源关联不完整，未生成截断或错属文件，请联系管理员核对", 409, "purchase_receipt_output_snapshot_invalid");
    const filters = { q: q.q, dateFrom: q.dateFrom, dateTo: q.dateTo, supplierId: q.supplierId, warehouseId: q.warehouseId, purchaseOrderId: q.purchaseOrderId, returnState: q.returnState };
    const snapshot = { companyId: q.companyId, companyName: company.name, scope: input.scope, receiptId: q.id, filters, receipts, lines, returns };
    const snapshotHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"), generatedAt = new Date().toISOString();
    const doc = { ...snapshot, snapshotHash, generatedAt }, body = input.format === "html" ? renderPurchaseReceiptHtml(doc) : renderPurchaseReceiptCsv(doc);
    exactSize(body);
    const rowCount = input.scope === "summary" ? receipts.length : lines.length + returns.length, byteCount = Buffer.byteLength(body, "utf8");
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'export',?,?,?)")
      .bind(q.companyId, actor.id, actor.displayName, q.id ? "purchase_receipt" : "purchase_receipt_report", q.id ? String(q.id) : "list", safeAuditJson({ event: "purchase_receipt_output_generated", format: input.format, scope: input.scope, receiptId: q.id, filters, dateBasis: "receipt_business_date", returnsBasis: "current_at_generation", documentCount: receipts.length, rowCount, receiptLineCount: lines.length, returnLineCount: returns.length, byteCount, snapshotHash, generatedAt, completeMatch: true, actualPrintingConfirmed: false, financialLedgerIncluded: false })).run();
    const basename = q.id ? `采购收货-${String(receipts[0].document_number)}-本单明细` : `采购收货-${input.scope === "summary" ? "汇总" : "明细及当前退货"}-${q.dateFrom || "不限起日"}-${q.dateTo || "不限止日"}`;
    return { body, filename: `${basename.replace(/[\\/:*?"<>|\r\n\u0000-\u001f]/g, "_").slice(0, 160)}.${input.format}`, contentType: input.format === "html" ? "text/html; charset=utf-8" : "text/csv; charset=utf-8", rowCount, documentCount: receipts.length, receiptLineCount: lines.length, returnLineCount: returns.length, byteCount, snapshotHash };
  });
}
