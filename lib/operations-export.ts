import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, type CompanyPermission } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, enumValue, optionalText, positiveInteger } from "./enterprise-api-security";
import { csvCell } from "./csv";
import { settlementPaidSql as paid, settlementCreditSql as credit } from "./settlement-return-service";
import { PURCHASE_STATUSES } from "./purchasing-input";

export const OPERATIONS_EXPORT_LIMITS = { documents: 5000, rows: 20000, bytes: 8 * 1024 * 1024 } as const;
export const OPERATION_MODULES = ["purchasing", "sales-fulfillment", "settlements", "returns"] as const;
type Module = typeof OPERATION_MODULES[number];
type Row = Record<string, unknown>;
type Column = readonly [string, string];
export type OperationsExportInput = { companyId: number; module: Module; format: "summary" | "detail"; q: string; status: string; kind: string; direction: string; dateFrom: string; dateTo: string; customerId?: number; sourceType?: "sales_order" | "purchase_receipt"; sourceId?: number };
const LABELS = { purchasing: "采购", "sales-fulfillment": "销售履约", settlements: "往来结算", returns: "退货" };
export function parseOperationsExport(value: Row): OperationsExportInput {
  assertOnlyKeys(value, ["companyId", "module", "format", "q", "status", "kind", "direction", "dateFrom", "dateTo", "customerId", "sourceType", "sourceId"]);
  const companyId = positiveInteger(value.companyId, "公司"), moduleName = enumValue(value.module, OPERATION_MODULES, "导出模块");
  const format = enumValue(value.format, ["summary", "detail"] as const, "导出类型"), q = optionalText(value.q, "搜索词", 120);
  const dateFrom = optionalText(value.dateFrom, "开始日期", 10) || "1900-01-01", dateTo = optionalText(value.dateTo, "结束日期", 10) || businessToday();
  if (!isStrictCalendarDate(dateFrom) || !isStrictCalendarDate(dateTo) || dateFrom > dateTo) throw new AuthError("导出日期范围无效", 400, "invalid_export_dates");
  const rawStatus = optionalText(value.status, "状态", 40), rawKind = optionalText(value.kind, "退货类型", 40), rawDirection = optionalText(value.direction, "往来方向", 40);
  const status = rawStatus ? moduleName === "purchasing" ? enumValue(rawStatus, PURCHASE_STATUSES, "采购状态") : moduleName === "settlements" ? enumValue(rawStatus, ["open", "partial", "settled", "cancelled", "refund_due"] as const, "账单状态") : invalidFilter("状态") : "";
  const kind = rawKind ? moduleName === "returns" ? enumValue(rawKind, ["sales_return", "purchase_return"] as const, "退货类型") : invalidFilter("退货类型") : "";
  const direction = rawDirection ? moduleName === "settlements" ? enumValue(rawDirection, ["receivable", "payable"] as const, "往来方向") : invalidFilter("往来方向") : "";
  const customerId = value.customerId == null ? undefined : positiveInteger(value.customerId, "客户");
  const hasSource = value.sourceType != null || value.sourceId != null;
  const sourceType = hasSource ? enumValue(value.sourceType, ["sales_order", "purchase_receipt"] as const, "来源类型") : undefined;
  const sourceId = hasSource ? positiveInteger(value.sourceId, "来源单据") : undefined;
  if (hasSource && (moduleName !== "settlements" || (direction && direction !== (sourceType === "sales_order" ? "receivable" : "payable")) || (customerId && sourceType !== "sales_order"))) throw new AuthError("来源筛选与导出模块或往来方向不一致", 400, "source_filter_incompatible");
  if (customerId && (moduleName === "purchasing" || kind === "purchase_return" || direction === "payable")) throw new AuthError("客户筛选不能用于采购、采购退货或应付导出", 400, "customer_filter_incompatible");
  return { companyId, module: moduleName, format, q, status, kind: customerId && moduleName === "returns" ? "sales_return" : kind, direction: sourceType ? sourceType === "sales_order" ? "receivable" : "payable" : customerId && moduleName === "settlements" ? "receivable" : direction, dateFrom, dateTo, ...(customerId ? { customerId } : {}), ...(sourceType ? { sourceType, sourceId } : {}) };
}
function invalidFilter(label: string): never { throw new AuthError(`此导出模块不支持${label}筛选`, 400, "unsupported_export_filter"); }
export function operationsExportPermissions(module: Module, kind = ""): CompanyPermission[] {
  const permissions: CompanyPermission[] = ["reports.export", "reports.read"];
  if (module === "settlements") permissions.push("finance.read");
  if (module === "purchasing") permissions.push("suppliers.read");
  if (module === "sales-fulfillment") permissions.push("orders.read", "inventory.read");
  if (module === "returns") {
    permissions.push("inventory.read");
    if (kind !== "purchase_return") permissions.push("orders.read");
    if (kind !== "sales_return") permissions.push("suppliers.read");
  }
  return permissions;
}

const SUMMARY: Record<Module, readonly Column[]> = {
  purchasing: [["number", "采购单号"], ["party", "供应商"], ["warehouse", "仓库"], ["business_date", "订单日期"], ["status", "状态代码"], ["quantity", "原订数量"], ["fulfilled", "累计已收数量"], ["closed_quantity", "已终止数量"], ["remaining", "剩余待收数量"], ["amount_excluding_tax", "原单未税金额"], ["tax_amount", "原单税额"], ["amount_including_tax", "原单含税金额"], ["operator", "录单人"], ["approver", "审核人"], ["closed_by", "结束操作人"], ["closed_at", "结束时间"], ["close_reason", "结束原因"], ["reason", "备注/取消原因"]],
  "sales-fulfillment": [["number", "销售订单号"], ["party", "客户"], ["business_date", "订单日期"], ["status", "订单状态代码"], ["migration_mode", "订单业务模式"], ["fulfillment_status", "履约进度代码"], ["quantity", "订购数量"], ["fulfilled", "已发数量"], ["remaining", "待发数量"], ["amount_excluding_tax", "订单未税金额"], ["tax_amount", "订单税额"], ["amount_including_tax", "订单含税金额"]],
  settlements: [["number", "账单号"], ["direction", "往来方向代码"], ["party", "往来方"], ["source_number", "来源单号"], ["business_date", "确认日期"], ["status", "结算状态代码"], ["amount", "原账单金额"], ["credit_amount", "退货抵减"], ["net_amount", "净应收付"], ["paid_amount", "净已收付"], ["remaining", "未结金额"], ["refund_due", "待实际退款"], ["operator", "确认人"], ["reason", "备注/撤销原因"]],
  returns: [["number", "退货单号"], ["kind", "退货类型代码"], ["source_number", "原发收单号"], ["party", "往来方"], ["warehouse", "原仓库"], ["business_date", "退货日期"], ["amount_excluding_tax", "退货未税金额"], ["tax_amount", "退货税额"], ["amount_including_tax", "退货含税金额"], ["stock_cost", "库存成本金额"], ["status", "财务处理代码"], ["operator", "操作人"], ["reason", "退货原因"]],
};
const DETAIL: readonly Column[] = [["record_type", "记录类型(不同类型不可直接合计)"], ["number", "主单号"], ["source_number", "来源/执行单号"], ["party", "往来方"], ["warehouse", "仓库"], ["business_date", "实际业务日期"], ["line_id", "来源明细/记录编号"], ["product_code", "原商品编码"], ["product_name", "原商品名称"], ["unit", "原单位"], ["batch", "原批次"], ["quantity", "该记录数量"], ["fulfilled", "订单行累计已收/发"], ["remaining", "订单行待收/发"], ["amount_excluding_tax", "该记录未税金额"], ["tax_amount", "该记录税额"], ["amount_including_tax", "该记录含税金额"], ["stock_cost", "库存成本(非成交金额)"], ["amount", "收付/退款/信用登记金额"], ["account", "资金账户"], ["reference", "凭证参考号/冲销原记录"], ["operator", "操作人(未记录时留空)"], ["reason", "备注/原因"], ["status", "状态代码"], ["migration_mode", "订单业务模式"], ["fulfillment_status", "履约进度代码"]];

function queryScope(input: OperationsExportInput) {
  const { module } = input;
  let sql: string;
  if (module === "purchasing") sql = `SELECT o.id,o.company_id,o.order_number AS number,s.name AS party,w.name AS warehouse,o.order_date AS business_date,o.status,
    sums.quantity,sums.fulfilled,sums.closed_quantity,sums.remaining,sums.amount_excluding_tax,sums.tax_amount,sums.amount_including_tax,u.display_name AS operator,a.display_name AS approver,
    closer.display_name AS closed_by,to_jsonb(o)->>'closed_at' AS closed_at,to_jsonb(o)->>'close_reason' AS close_reason,concat_ws(' / ',o.notes,o.cancel_reason) AS reason
    FROM purchase_orders o JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id JOIN warehouses w ON w.id=o.warehouse_id AND w.company_id=o.company_id
    JOIN users u ON u.id=o.created_by_user_id LEFT JOIN users a ON a.id=o.approved_by_user_id LEFT JOIN users closer ON closer.id=(to_jsonb(o)->>'closed_by_user_id')::integer
    LEFT JOIN LATERAL(SELECT COALESCE(SUM(l.quantity),0)::text AS quantity,COALESCE(SUM(l.received_quantity),0)::text AS fulfilled,COALESCE(SUM(l.amount_excluding_tax),0)::text AS amount_excluding_tax,
      COALESCE(SUM(COALESCE((to_jsonb(l)->>'closed_quantity')::numeric,0)),0)::text AS closed_quantity,
      COALESCE(SUM(l.quantity-l.received_quantity-COALESCE((to_jsonb(l)->>'closed_quantity')::numeric,0)),0)::text AS remaining,
      COALESCE(SUM(l.tax_amount),0)::text AS tax_amount,COALESCE(SUM(l.amount_including_tax),0)::text AS amount_including_tax FROM purchase_order_lines l WHERE l.purchase_order_id=o.id AND l.company_id=o.company_id) sums ON true`;
  else if (module === "sales-fulfillment") sql = `SELECT o.id,o.company_id,o.customer_id,o.order_number AS number,c.name AS party,o.order_date AS business_date,o.status,o.migration_mode,
    CASE WHEN o.migration_mode<>'live' THEN 'historical' WHEN quantities.quantity<>0 AND quantities.quantity=quantities.shipped THEN 'shipped' WHEN quantities.shipped=0 THEN 'unshipped' ELSE 'partial_shipped' END AS fulfillment_status,
    quantities.quantity::text AS quantity,CASE WHEN o.migration_mode='live' THEN quantities.shipped::text ELSE '—' END AS fulfilled,
    CASE WHEN o.migration_mode='live' THEN (quantities.quantity-quantities.shipped)::text ELSE '—' END AS remaining,
    o.amount_excluding_tax::text AS amount_excluding_tax,o.tax_amount::text AS tax_amount,o.amount_including_tax::text AS amount_including_tax
    FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
    LEFT JOIN LATERAL(SELECT COALESCE((SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id),0) AS quantity,
      COALESCE((SELECT SUM(l.quantity) FROM sales_shipment_lines l WHERE l.order_id=o.id AND l.company_id=o.company_id),0) AS shipped) quantities ON true`;
  else if (module === "settlements") sql = `SELECT b.id,b.company_id,b.source_type,CASE WHEN b.source_type='sales_order' THEN b.order_id ELSE b.purchase_receipt_id END AS source_id,(SELECT o.customer_id FROM orders o WHERE o.id=b.order_id AND o.company_id=b.company_id) AS customer_id,b.bill_number AS number,b.party_name AS party,b.source_number,b.business_date,b.direction,
    CASE WHEN b.status='cancelled' THEN 'cancelled' WHEN ${paid}>(b.amount-${credit}) THEN 'refund_due' WHEN ${paid}=(b.amount-${credit}) THEN 'settled' WHEN ${paid}=0 THEN 'open' ELSE 'partial' END AS status,
    b.amount::text AS amount,${credit}::text AS credit_amount,(b.amount-${credit})::text AS net_amount,${paid}::text AS paid_amount,
    (CASE WHEN b.status='cancelled' THEN 0 ELSE GREATEST(b.amount-${credit}-${paid},0) END)::text AS remaining,
    (CASE WHEN b.status='cancelled' THEN 0 ELSE GREATEST(${paid}-(b.amount-${credit}),0) END)::text AS refund_due,
    u.display_name AS operator,concat_ws(' / ',b.notes,b.cancel_reason) AS reason
    FROM settlement_bills b JOIN users u ON u.id=b.created_by_user_id`;
  else sql = `SELECT r.id,r.company_id,(SELECT o.customer_id FROM orders o WHERE o.id=r.order_id AND o.company_id=r.company_id) AS customer_id,r.return_number AS number,r.source_number,r.party_name AS party,r.kind,r.business_date,w.name AS warehouse,r.reason,u.display_name AS operator,
    r.amount_excluding_tax::text AS amount_excluding_tax,r.tax_amount::text AS tax_amount,r.amount_including_tax::text AS amount_including_tax,r.stock_cost_amount::text AS stock_cost,
    CASE WHEN r.financial_status='processed' THEN 'credited' ELSE r.financial_status END AS status
    FROM inventory_returns r JOIN warehouses w ON w.id=r.warehouse_id AND w.company_id=r.company_id JOIN users u ON u.id=r.created_by_user_id`;
  const where = ["v.company_id=?", "v.business_date>=?::date", "v.business_date<=?::date"], bindings: Array<string | number> = [input.companyId, input.dateFrom, input.dateTo];
  if (input.customerId) { where.push("v.customer_id=?"); bindings.push(input.customerId); }
  if (input.sourceType && input.sourceId) { where.push("v.source_type=?", "v.source_id=?"); bindings.push(input.sourceType, input.sourceId); }
  if (input.q) {
    const pattern = `%${module === "settlements" ? input.q.replace(/[\\%_]/g, "\\$&") : input.q}%`;
    where.push(`(v.number ILIKE ? OR v.party ILIKE ?${module === "returns" || module === "settlements" ? " OR v.source_number ILIKE ?" : ""})`);
    bindings.push(pattern, pattern); if (module === "returns" || module === "settlements") bindings.push(pattern);
  }
  if (input.status) { where.push("v.status=?"); bindings.push(input.status); }
  if (input.kind) { where.push("v.kind=?"); bindings.push(input.kind); }
  if (input.direction) { where.push("v.direction=?"); bindings.push(input.direction); }
  return { sql: `SELECT * FROM (${sql}) v WHERE ${where.join(" AND ")}`, bindings };
}

function detailQuery(module: Module): string {
  if (module === "purchasing") return `SELECT jsonb_build_object('record_type','采购订单行','number',s.number,'party',s.party,'warehouse',s.warehouse,'business_date',s.business_date,'line_id',l.id,
    'product_code',l.product_code,'product_name',l.product_name,'unit',l.unit,'quantity',l.quantity::text,'fulfilled',l.received_quantity::text,
    'closed_quantity',COALESCE((to_jsonb(l)->>'closed_quantity')::numeric,0)::text,'remaining',(l.quantity-l.received_quantity-COALESCE((to_jsonb(l)->>'closed_quantity')::numeric,0))::text,
    'close_reason',s.close_reason,'closed_by',s.closed_by,'closed_at',s.closed_at,
    'amount_excluding_tax',l.amount_excluding_tax::text,'tax_amount',l.tax_amount::text,'amount_including_tax',l.amount_including_tax::text,'operator',s.operator,'reason',l.notes,'status',s.status) AS row
    FROM selected s JOIN purchase_order_lines l ON l.purchase_order_id=s.id AND l.company_id=s.company_id
    UNION ALL SELECT jsonb_build_object('record_type','采购收货入库行','number',s.number,'source_number',d.document_number,'party',s.party,'warehouse',s.warehouse,'business_date',r.business_date,'line_id',l.purchase_order_line_id,
    'product_code',o.product_code,'product_name',o.product_name,'unit',o.unit,'batch',l.batch_number,'quantity',l.quantity::text,'amount_excluding_tax',l.amount_excluding_tax::text,'tax_amount',l.tax_amount::text,
    'amount_including_tax',l.amount_including_tax::text,'operator',u.display_name,'reason',r.notes,'status',d.status) FROM selected s
    JOIN purchase_receipts r ON r.purchase_order_id=s.id AND r.company_id=s.company_id JOIN purchase_receipt_lines l ON l.receipt_id=r.id AND l.company_id=r.company_id
    JOIN purchase_order_lines o ON o.id=l.purchase_order_line_id AND o.company_id=l.company_id JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id JOIN users u ON u.id=r.created_by_user_id`;
  if (module === "sales-fulfillment") return `SELECT jsonb_build_object('record_type',CASE WHEN s.migration_mode='live' THEN '原销售订单行' ELSE '历史销售订单行（仅归档，不参与发货）' END,
    'number',s.number,'party',s.party,'business_date',s.business_date,'line_id',i.id,'product_code',i.product_code,'product_name',i.product_name,'unit',i.unit,
    'migration_mode',s.migration_mode,'fulfillment_status',s.fulfillment_status,
    'quantity',i.quantity::text,'fulfilled',CASE WHEN s.migration_mode='live' THEN shipped.quantity::text ELSE '—' END,
    'remaining',CASE WHEN s.migration_mode='live' THEN (i.quantity-shipped.quantity)::text ELSE '—' END,
    'amount_excluding_tax',i.amount_excluding_tax::text,'tax_amount',i.tax_amount::text,'amount_including_tax',i.amount_including_tax::text,'status',s.status) AS row
    FROM selected s JOIN order_items i ON i.order_id=s.id AND i.company_id=s.company_id
    JOIN LATERAL (SELECT COALESCE(SUM(l.quantity),0) AS quantity FROM sales_shipment_lines l WHERE l.order_item_id=i.id AND l.company_id=i.company_id) shipped ON true
    UNION ALL SELECT jsonb_build_object('record_type','实际销售出库行','number',s.number,'source_number',d.document_number,'party',s.party,'warehouse',w.name,'business_date',sh.business_date,
    'line_id',l.order_item_id,'product_code',i.product_code,'product_name',i.product_name,'unit',i.unit,'batch',l.batch_number,'quantity',l.quantity::text,'stock_cost',ROUND(l.quantity*l.unit_cost,2)::text,'operator',u.display_name,'reason',sh.notes,'status',d.status,
    'migration_mode',s.migration_mode,'fulfillment_status',s.fulfillment_status)
    FROM selected s JOIN sales_shipments sh ON sh.order_id=s.id AND sh.company_id=s.company_id JOIN sales_shipment_lines l ON l.shipment_id=sh.id AND l.company_id=sh.company_id
    JOIN order_items i ON i.id=l.order_item_id AND i.company_id=l.company_id JOIN inventory_documents d ON d.id=sh.inventory_document_id AND d.company_id=sh.company_id
    JOIN warehouses w ON w.id=sh.warehouse_id AND w.company_id=sh.company_id JOIN users u ON u.id=sh.created_by_user_id`;
  if (module === "settlements") return `SELECT jsonb_build_object('record_type','账单确认(原金额)','number',s.number,'source_number',s.source_number,'party',s.party,'business_date',s.business_date,'amount',s.amount,'operator',s.operator,'reason',s.reason,'status',s.status) AS row FROM selected s
    UNION ALL SELECT jsonb_build_object('record_type',CASE p.event_type WHEN 'payment' THEN CASE s.direction WHEN 'receivable' THEN '收款登记' ELSE '付款登记' END WHEN 'reversal' THEN '收付款冲销' WHEN 'refund' THEN CASE s.direction WHEN 'receivable' THEN '向客户退款登记' ELSE '供应商退款登记' END WHEN 'refund_reversal' THEN '退款冲销' END,
    'number',s.number,'source_number',s.source_number,'party',s.party,'business_date',p.business_date,'line_id',p.id,'amount',p.amount::text,'account',a.name,
    'reference',concat_ws(' / ',p.reference,CASE WHEN p.reversal_of_id IS NOT NULL THEN '冲销记录#'||p.reversal_of_id ELSE NULL END),'operator',u.display_name,'reason',concat_ws(' / ',p.reason,p.notes),
    'status',CASE WHEN EXISTS(SELECT 1 FROM settlement_payments x WHERE x.company_id=p.company_id AND x.reversal_of_id=p.id) THEN 'reversed' ELSE p.event_type END)
    FROM selected s JOIN settlement_payments p ON p.bill_id=s.id AND p.company_id=s.company_id JOIN cash_accounts a ON a.id=p.account_id AND a.company_id=p.company_id JOIN users u ON u.id=p.created_by_user_id
    UNION ALL SELECT jsonb_build_object('record_type','退货信用抵减(非现金)','number',s.number,'source_number',c.credit_number,'party',s.party,'business_date',c.business_date,'line_id',c.return_id,'amount',a.amount::text,'operator',u.display_name,'reason',c.reason,'status','credited')
    FROM selected s JOIN settlement_credit_allocations a ON a.bill_id=s.id AND a.company_id=s.company_id JOIN settlement_return_credits c ON c.id=a.credit_id AND c.company_id=a.company_id JOIN users u ON u.id=c.created_by_user_id`;
  return `SELECT jsonb_build_object('record_type',CASE s.kind WHEN 'sales_return' THEN '销售退货入库行' ELSE '采购退货出库行' END,'number',s.number,'source_number',s.source_number,'party',s.party,'warehouse',s.warehouse,'business_date',s.business_date,
    'line_id',COALESCE(l.sales_shipment_line_id,l.purchase_receipt_line_id),'product_code',l.product_code,'product_name',l.product_name,'unit',l.unit,'batch',l.batch_number,'quantity',l.quantity::text,
    'amount_excluding_tax',l.amount_excluding_tax::text,'tax_amount',l.tax_amount::text,'amount_including_tax',l.amount_including_tax::text,'stock_cost',l.stock_cost_amount::text,'operator',s.operator,'reason',s.reason,'status',s.status) AS row
    FROM selected s JOIN inventory_return_lines l ON l.return_id=s.id AND l.company_id=s.company_id`;
}

/** A single repeatable snapshot: filters are applied before limits, never to a page. */
export async function exportOperations(db: PostgresDatabase, input: OperationsExportInput, actor: { id: number; displayName: string }) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").run();
    await tx.prepare("SET LOCAL statement_timeout='30s'").run();
    const scope = queryScope(input), maxDocuments = OPERATIONS_EXPORT_LIMITS.documents;
    const documents = await tx.prepare(`${scope.sql} ORDER BY business_date DESC,id DESC LIMIT ?`).bind(...scope.bindings, maxDocuments + 1).all<Row>();
    if (documents.results.length > maxDocuments) throw new AuthError(`匹配单据超过 ${maxDocuments} 笔，请缩小导出日期或搜索范围后分段导出；未生成截断文件`, 413, "operations_export_document_limit");
    const columns = input.format === "summary" ? SUMMARY[input.module] : input.module === "purchasing"
      ? [...DETAIL, ["closed_quantity", "已终止数量"], ["closed_by", "结束操作人"], ["closed_at", "结束时间"], ["close_reason", "结束原因"]] as readonly Column[] : DETAIL;
    let rows: Row[] = documents.results;
    if (input.format === "detail") {
      const details = await tx.prepare(`WITH selected AS (${scope.sql}) SELECT row FROM (${detailQuery(input.module)}) details ORDER BY row->>'number',row->>'record_type',row->>'business_date',row->>'line_id' LIMIT ?`)
        .bind(...scope.bindings, OPERATIONS_EXPORT_LIMITS.rows + 1).all<{ row: Row }>();
      rows = details.results.map(result => result.row);
    }
    if (rows.length > OPERATIONS_EXPORT_LIMITS.rows) throw new AuthError(`明细超过 ${OPERATIONS_EXPORT_LIMITS.rows} 行，请缩小日期或搜索范围分段导出；未生成截断文件`, 413, "operations_export_row_limit");
    const chunks = [`\uFEFF${columns.map(([, label]) => csvCell(label)).join(",")}\r\n`];
    let bytes = Buffer.byteLength(chunks[0], "utf8");
    for (const row of rows) {
      const line = `${columns.map(([key]) => csvCell(String(row[key] ?? ""))).join(",")}\r\n`;
      bytes += Buffer.byteLength(line, "utf8");
      if (bytes > OPERATIONS_EXPORT_LIMITS.bytes) throw new AuthError("导出文件超过 8MiB，请缩小范围分段导出；未生成截断文件", 413, "operations_export_size_limit");
      chunks.push(line);
    }
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
      .bind(input.companyId, actor.id, actor.displayName, "export", "operations_report", input.module, JSON.stringify({ format: input.format, filters: { q: input.q, status: input.status, kind: input.kind, direction: input.direction, dateFrom: input.dateFrom, dateTo: input.dateTo, customerId: input.customerId ?? null }, documentCount: documents.results.length, rowCount: rows.length, bytes, dateBasis: "parent_document_business_date", completeMatch: true })).run();
    return { csv: chunks.join(""), rowCount: rows.length, documentCount: documents.results.length, filename: `${LABELS[input.module]}_${input.format === "summary" ? "汇总" : "明细及历史"}_${input.dateFrom}_${input.dateTo}.csv` };
  });
}
