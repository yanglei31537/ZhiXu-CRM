import type { ensureDatabase } from "../db/runtime";
import { AuthError } from "./auth";
import { isStrictCalendarDate } from "./business-date";
import { buildOrgUnitPaths } from "./customer-organization";

type Db = Awaited<ReturnType<typeof ensureDatabase>>;
type Row = Record<string, unknown>;
const statuses = ["pending_review", "stored", "completed", "cancelled", "exception"] as const;
const allowedParameters = new Set(["companyId", "page", "pageSize", "q", "status", "pending_invoice", "includeCancelled", "dateFrom", "dateTo", "customerGroupId", "customerId", "orgUnitId"]);
const pendingInvoice = `o.status IN ('stored','completed') AND o.migration_mode='live' AND o.invoice_status='pending' AND o.amount_including_tax>
  COALESCE((SELECT SUM(r.amount_including_tax) FROM inventory_returns r WHERE r.order_id=o.id AND r.company_id=o.company_id AND r.kind='sales_return'),0)`;
const joins = `FROM orders o JOIN customer_groups g ON g.id=o.customer_group_id AND g.company_id=o.company_id
  JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
  LEFT JOIN customer_org_units u ON u.id=o.org_unit_id AND u.customer_id=o.customer_id AND u.customer_group_id=o.customer_group_id AND u.company_id=o.company_id`;

export function parseOrderListQuery(params: URLSearchParams) {
  for (const key of params.keys()) if (!allowedParameters.has(key) || params.getAll(key).length !== 1) throw new AuthError(`不支持或重复的订单筛选参数：${key}`, 400, "invalid_order_filter");
  const integer = (name: string, fallback?: number, max = Number.MAX_SAFE_INTEGER) => {
    const value = params.get(name);
    if (value === null && fallback !== undefined) return fallback;
    if (value === null) return null;
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) throw new AuthError(`${name} 必须是 1-${max} 的整数`, 400, "invalid_order_filter");
    return Number(value);
  };
  const flag = (name: string) => { const value = params.get(name); if (value !== null && value !== "0" && value !== "1") throw new AuthError(`${name} 只能填写 0 或 1`, 400, "invalid_order_filter"); return value === "1"; };
  const page = integer("page", 1, 10_000_000)!, pageSize = integer("pageSize", 20, 200)!;
  const q = (params.get("q") ?? "").trim();
  if (q.length > 120 || /[\u0000-\u001f]/.test(q)) throw new AuthError("订单搜索关键词最多120个字符，不能包含控制字符", 400, "invalid_order_filter");
  const statusInput = params.get("status") ?? "all", status = statusInput === "" ? "all" : statusInput;
  if (!["all", "pending_invoice", ...statuses].includes(status)) throw new AuthError("订单状态筛选无效", 400, "invalid_order_status");
  const onlyPendingInvoice = flag("pending_invoice") || status === "pending_invoice";
  if (onlyPendingInvoice && status !== "all" && status !== "pending_invoice") throw new AuthError("待开票筛选不能同时指定其他订单状态", 400, "invalid_order_filter");
  const dateFrom = (params.get("dateFrom") ?? "").trim(), dateTo = (params.get("dateTo") ?? "").trim();
  if ((dateFrom && !isStrictCalendarDate(dateFrom)) || (dateTo && !isStrictCalendarDate(dateTo)) || (dateFrom && dateTo && dateFrom > dateTo)) throw new AuthError("订单日期范围无效", 400, "invalid_order_date_range");
  return { page, pageSize, q, status, onlyPendingInvoice, includeCancelled: flag("includeCancelled"), dateFrom, dateTo,
    customerGroupId: integer("customerGroupId"), customerId: integer("customerId"), orgUnitId: integer("orgUnitId") };
}

export async function getOrderList(db: Db, companyId: number, params: URLSearchParams, options: { exportAll?: boolean } = {}) {
  const input = parseOrderListQuery(params);
  const filters = ["o.company_id=?"], bindings: Array<string | number> = [companyId];
  if (input.dateFrom) { filters.push("o.order_date>=?"); bindings.push(input.dateFrom); }
  if (input.dateTo) { filters.push("o.order_date<=?"); bindings.push(input.dateTo); }
  for (const [column, value] of [["customer_group_id", input.customerGroupId], ["customer_id", input.customerId], ["org_unit_id", input.orgUnitId]] as const) {
    if (value) { filters.push(`o.${column}=?`); bindings.push(value); }
  }
  if (input.q) {
    const pattern = `%${input.q.replace(/[\\%_]/g, value => `\\${value}`)}%`;
    const like = "ILIKE ? ESCAPE E'\\\\'";
    filters.push(`(o.order_number ${like} OR COALESCE(o.customer_order_number,'') ${like} OR c.name ${like} OR g.name ${like}
      OR EXISTS (WITH RECURSIVE unit_path AS (
        SELECT id,parent_id,name,company_id,customer_id FROM customer_org_units WHERE id=o.org_unit_id AND company_id=o.company_id AND customer_id=o.customer_id
        UNION SELECT parent.id,parent.parent_id,parent.name,parent.company_id,parent.customer_id FROM customer_org_units parent JOIN unit_path child
          ON parent.id=child.parent_id AND parent.company_id=child.company_id AND parent.customer_id=child.customer_id
      ) SELECT 1 FROM unit_path WHERE name ${like}) OR EXISTS (SELECT 1 FROM order_items search_item WHERE search_item.order_id=o.id AND search_item.company_id=o.company_id
        AND (search_item.product_name ${like} OR COALESCE(search_item.product_code,'') ${like})))`);
    bindings.push(...Array<string>(7).fill(pattern));
  }
  const baseWhere = filters.join(" AND ");
  const listFilters = [...filters], listBindings = [...bindings];
  if (input.onlyPendingInvoice) listFilters.push(`(${pendingInvoice})`);
  else if (statuses.includes(input.status as typeof statuses[number])) { listFilters.push("o.status=?"); listBindings.push(input.status); }
  else if (!input.includeCancelled) listFilters.push("o.status!='cancelled'");
  return db.transaction(async tx => {
    // Keep page rows, matching count and line snapshots consistent under concurrent writes.
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").run();
    const countsRow = await tx.prepare(`SELECT COUNT(*)::integer AS all_count,
      COUNT(*) FILTER(WHERE o.status='pending_review')::integer AS pending_review,
      COUNT(*) FILTER(WHERE o.status='stored')::integer AS stored,
      COUNT(*) FILTER(WHERE o.status='completed')::integer AS completed,
      COUNT(*) FILTER(WHERE o.status='cancelled')::integer AS cancelled,
      COUNT(*) FILTER(WHERE o.status='exception')::integer AS exception,
      COUNT(*) FILTER(WHERE ${pendingInvoice})::integer AS pending_invoice ${joins} WHERE ${baseWhere}`).bind(...bindings).first<Row>();
    const counts = { all: Number(countsRow?.all_count ?? 0), pending_review: Number(countsRow?.pending_review ?? 0), stored: Number(countsRow?.stored ?? 0), completed: Number(countsRow?.completed ?? 0), cancelled: Number(countsRow?.cancelled ?? 0), exception: Number(countsRow?.exception ?? 0), pending_invoice: Number(countsRow?.pending_invoice ?? 0) };
    const total = input.onlyPendingInvoice ? counts.pending_invoice : statuses.includes(input.status as typeof statuses[number]) ? counts[input.status as typeof statuses[number]] : input.includeCancelled ? counts.all : counts.all - counts.cancelled;
    if (options.exportAll && total > 5000) throw new AuthError(`当前筛选有 ${total} 笔订单，单次导出最多5000笔，请缩小日期或客户范围`, 409, "order_export_limit");
    const page = options.exportAll ? 1 : input.page, pageSize = options.exportAll ? 5000 : input.pageSize;
    const orderResult = await tx.prepare(`SELECT o.*,g.code AS group_code,g.name AS group_name,c.name AS customer_name,c.name AS entity_name,
      u.name AS org_unit_name,u.code AS org_unit_code,d.original_name AS source_name,d.content_type AS source_type
      ${joins} LEFT JOIN source_documents d ON d.id=o.source_document_id AND d.company_id=o.company_id
      WHERE ${listFilters.join(" AND ")} ORDER BY o.order_date DESC,o.id DESC LIMIT ? OFFSET ?`)
      .bind(...listBindings, pageSize, (page - 1) * pageSize).all<Row>();
    const ids = orderResult.results.map(row => Number(row.id)), unitIds = [...new Set(orderResult.results.filter(row => row.org_unit_id != null).map(row => Number(row.org_unit_id)))];
    const [itemResult, unitResult] = await Promise.all([
      ids.length && !options.exportAll ? tx.prepare(`SELECT i.order_id,i.id,i.line_number,i.product_id,i.product_code,i.product_name,i.specification,i.quantity,i.unit,i.unit_price,
        i.amount_excluding_tax,i.tax_amount,i.amount_including_tax,i.tax_rate,
        COALESCE(ms.source_document_id,i.source_document_id) AS source_document_id,
        COALESCE(ms.source_row_number,provenance.source_row_number,i.source_row_number) AS source_row_number,
        COALESCE(ms.source_sheet,provenance.source_sheet) AS source_sheet
        FROM order_items i
        LEFT JOIN migration_order_sources ms ON ms.order_item_id=i.id AND ms.order_id=i.order_id AND ms.company_id=i.company_id
        LEFT JOIN LATERAL (
          SELECT r.source_row_number,r.source_sheet FROM data_import_rows r JOIN data_import_batches b ON b.id=r.batch_id AND b.company_id=r.company_id
          WHERE b.source_document_id=i.source_document_id AND r.company_id=i.company_id AND r.id=i.source_row_number ORDER BY r.id LIMIT 1
        ) provenance ON true WHERE i.company_id=? AND i.order_id IN (${ids.map(() => "?").join(",")}) ORDER BY i.order_id,i.line_number,i.id`)
        .bind(companyId, ...ids).all<Row>() : Promise.resolve({ results: [] as Row[] }),
      unitIds.length ? tx.prepare(`WITH RECURSIVE ancestry AS (
        SELECT id,parent_id,name,customer_id,company_id FROM customer_org_units WHERE company_id=? AND id IN (${unitIds.map(() => "?").join(",")})
        UNION SELECT parent.id,parent.parent_id,parent.name,parent.customer_id,parent.company_id FROM customer_org_units parent
          JOIN ancestry child ON parent.id=child.parent_id AND parent.company_id=child.company_id AND parent.customer_id=child.customer_id
      ) SELECT u.*,c.name AS customer_name FROM ancestry u JOIN customers c ON c.id=u.customer_id AND c.company_id=u.company_id`)
        .bind(companyId, ...unitIds).all<Row>() : Promise.resolve({ results: [] as Row[] }),
    ]);
    const paths = buildOrgUnitPaths(unitResult.results.map(row => ({ id: Number(row.id), parent_id: row.parent_id == null ? null : Number(row.parent_id), name: String(row.name), customer_id: Number(row.customer_id), customer_name: String(row.customer_name) })), true);
    const itemsByOrder = new Map<number, Row[]>();
    for (const row of itemResult.results) {
      const orderId = Number(row.order_id), items = itemsByOrder.get(orderId) ?? [];
      items.push({ id: Number(row.id), lineNumber: Number(row.line_number), productId: row.product_id == null ? null : Number(row.product_id), productCode: String(row.product_code ?? ""), productName: String(row.product_name), specification: String(row.specification ?? ""), quantity: Number(row.quantity), unit: String(row.unit ?? ""), unitPrice: Number(row.unit_price), amountExcludingTax: Number(row.amount_excluding_tax), taxAmount: Number(row.tax_amount), amountIncludingTax: Number(row.amount_including_tax), taxRate: Number(row.tax_rate), sourceDocumentId: String(row.source_document_id ?? ""), sourceSheet: String(row.source_sheet ?? ""), sourceRow: row.source_row_number == null ? null : Number(row.source_row_number) });
      itemsByOrder.set(orderId, items);
    }
    const hasMore = page * pageSize < total;
    return {
      orders: orderResult.results.map(row => ({ ...row, org_unit_path: row.org_unit_id == null ? "" : paths.get(Number(row.org_unit_id)) ?? String(row.org_unit_name ?? ""), items: itemsByOrder.get(Number(row.id)) ?? [] })),
      total, hasMore, truncated: total > orderResult.results.length, limit: pageSize, counts,
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize), hasMore },
    };
  });
}
