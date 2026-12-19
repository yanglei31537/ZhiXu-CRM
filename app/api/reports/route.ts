import { moduleReport } from "../../../lib/custom-module-access";
import { noStore } from "../../../lib/enterprise-api-security";
import { readSalesFieldReport } from "../../../lib/report-sales-fields";
import { readReportSettlements } from "../../../lib/report-settlements";
import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission } from "../../../lib/auth";
import { businessToday, isStrictCalendarDate } from "../../../lib/business-date";

const BUCKETS = {
  day: "to_char(o.order_date::date,'YYYY-MM-DD')",
  month: "to_char(o.order_date::date,'YYYY-MM')",
  year: "to_char(o.order_date::date,'YYYY')",
} as const;
const GROUP_BY_ALIASES = {
  group: "customer_group",
  customer_group: "customer_group",
  entity: "entity",
  unit: "department",
  department: "department",
} as const;
type GroupByInput = keyof typeof GROUP_BY_ALIASES;

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = Number(params.get("companyId"));
    const granularity = params.get("granularity") ?? "month";
    const requestedGroupBy = params.get("groupBy") ?? "group";
    const groupBy = Object.hasOwn(GROUP_BY_ALIASES, requestedGroupBy)
      ? GROUP_BY_ALIASES[requestedGroupBy as GroupByInput]
      : null;
    const dateFrom = params.get("dateFrom")?.trim() || "1900-01-01";
    const dateTo = params.get("dateTo")?.trim() || businessToday();
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    if (!Object.hasOwn(BUCKETS, granularity)) return Response.json({ error: "报表粒度仅支持日、月、年" }, { status: 400 });
    if (!groupBy) return Response.json({ error: "报表分组仅支持归属公司、采购主体或部门" }, { status: 400 });
    if (!isStrictCalendarDate(dateFrom) || !isStrictCalendarDate(dateTo) || dateFrom > dateTo) return Response.json({ error: "报表日期范围无效" }, { status: 400 });
    const customerGroupId = optionalPositiveId(params.get("customerGroupId"));
    const customerId = optionalPositiveId(params.get("customerId"));
    const orgUnitId = optionalPositiveId(params.get("orgUnitId"));
    if ([customerGroupId, customerId, orgUnitId].includes(false)) return Response.json({ error: "报表组织筛选编号无效" }, { status: 400 });
    const {permissions} = await requireCompanyPermission(request, companyId, "reports.read");
    const pool = await ensureDatabase();
    return await pool.transaction(async db=>{
    await db.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").run();
    const bucket = BUCKETS[granularity as keyof typeof BUCKETS];
    const scope = buildOrderScope(companyId, dateFrom, dateTo, customerGroupId || null, customerId || null, orgUnitId || null);
    const returnScope = { sql: scope.sql.replaceAll("o.order_date", "r.business_date"), bindings: scope.bindings };
    const [bucketResult, total, customerResult, dimensionResult, productResult, returnTotal, settlements, fieldReport, moduleTotals] = await Promise.all([

      db.prepare(`SELECT period,SUM(order_count) AS order_count,SUM(sales) AS sales,SUM(tax) AS tax,
          SUM(returned) AS returned, SUM(sales)-SUM(returned) AS net_sales FROM (
        SELECT ${bucket} AS period,COUNT(*) AS order_count,SUM(o.amount_including_tax) AS sales,SUM(o.tax_amount) AS tax,0 AS returned
          FROM orders o WHERE ${scope.sql} GROUP BY 1
        UNION ALL
        SELECT ${bucket.replaceAll("o.order_date","r.business_date")} AS period,0,0,0,SUM(r.amount_including_tax)
          FROM inventory_returns r JOIN orders o ON o.id=r.order_id AND o.company_id=r.company_id
          WHERE r.kind='sales_return' AND r.financial_status='processed' AND ${returnScope.sql} GROUP BY 1
        ) buckets GROUP BY period ORDER BY period ASC`).bind(...scope.bindings,...returnScope.bindings).all<Record<string, unknown>>(),
      db.prepare(`SELECT COUNT(*) AS order_count,COALESCE(SUM(o.amount_including_tax),0) AS sales,
        COALESCE(SUM(o.tax_amount),0) AS tax FROM orders o WHERE ${scope.sql}`).bind(...scope.bindings).first<Record<string, unknown>>(),
      db.prepare(`SELECT c.id,c.code,c.name,COUNT(o.id) AS order_count,COALESCE(SUM(o.amount_including_tax),0) AS sales
        FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
        WHERE ${scope.sql} GROUP BY c.id,c.code,c.name ORDER BY sales DESC,c.id ASC LIMIT 20`).bind(...scope.bindings).all<Record<string, unknown>>(),
      dimensionQuery(db, groupBy, companyId, scope),
      db.prepare(`SELECT COALESCE(NULLIF(btrim(oi.product_code),''),'(未编码)') AS product_code,
        COALESCE(NULLIF(btrim(oi.product_name),''),'订单金额') AS product_name,
        COALESCE(oi.specification,'') AS specification,COALESCE(oi.unit,'') AS unit,
        COUNT(DISTINCT oi.order_id) AS order_count,COUNT(*) AS line_count,
        COALESCE(SUM(oi.quantity),0) AS quantity,COALESCE(SUM(oi.amount_including_tax),0) AS sales,
        COALESCE(SUM(oi.tax_amount),0) AS tax
        FROM order_items oi JOIN orders o ON o.id=oi.order_id AND o.company_id=oi.company_id
        WHERE ${scope.sql} GROUP BY COALESCE(NULLIF(btrim(oi.product_code),''),'(未编码)'),
          COALESCE(NULLIF(btrim(oi.product_name),''),'订单金额'),COALESCE(oi.specification,''),COALESCE(oi.unit,'')
        ORDER BY sales DESC,product_code ASC LIMIT 50`).bind(...scope.bindings).all<Record<string, unknown>>(),
      db.prepare(`SELECT COUNT(*) AS return_count,COALESCE(SUM(r.amount_including_tax),0) AS amount,COALESCE(SUM(r.tax_amount),0) AS tax
        FROM inventory_returns r JOIN orders o ON o.id=r.order_id AND o.company_id=r.company_id
        WHERE r.kind='sales_return' AND r.financial_status='processed' AND ${returnScope.sql}`).bind(...returnScope.bindings).first<Record<string, unknown>>(),
      permissions.includes("finance.read") && !customerGroupId && !customerId && !orgUnitId
        ? readReportSettlements(db,companyId,dateFrom,dateTo) : null,
      permissions.includes("orders.read") ? readSalesFieldReport(db,scope,bucket) : null,
      !customerGroupId && !customerId && !orgUnitId ? moduleReport(db,companyId,permissions,dateFrom,dateTo) : null,
    ]);
    return noStore(Response.json({
      settlements, fieldReport, moduleTotals,
      granularity,
      groupBy: requestedGroupBy,
      dateFrom,
      dateTo,
      filters: { customerGroupId: customerGroupId || null, customerId: customerId || null, orgUnitId: orgUnitId || null },
      totals: { orderCount: Number(total?.order_count ?? 0), sales: Number(total?.sales ?? 0), tax: Number(total?.tax ?? 0),
        returnCount: Number(returnTotal?.return_count ?? 0), returnedSales: Number(returnTotal?.amount ?? 0), returnedTax: Number(returnTotal?.tax ?? 0),
        netSales: Number(total?.sales ?? 0) - Number(returnTotal?.amount ?? 0) },
      buckets: bucketResult.results.map(row => ({ returnedSales:Number(row.returned),netSales:Number(row.net_sales),period: String(row.period), orderCount: Number(row.order_count), sales: Number(row.sales), tax: Number(row.tax) })),
      customers: customerResult.results.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name), orderCount: Number(row.order_count), sales: Number(row.sales) })),
      dimensions: dimensionResult.results.map(row => ({
        id: row.dimension_id == null ? null : Number(row.dimension_id),
        code: String(row.dimension_code ?? ""),
        name: String(row.dimension_name ?? "未分配部门"),
        path: String(row.dimension_path ?? row.dimension_name ?? "未分配部门"),
        orderCount: Number(row.order_count), sales: Number(row.sales), tax: Number(row.tax),
      })),
      breakdown: dimensionResult.results.map(row => ({
        key: `${groupBy}-${row.group_id ?? 0}-${row.customer_id ?? 0}-${row.org_unit_id ?? 0}`,
        groupId: row.group_id == null ? undefined : Number(row.group_id),
        customerId: row.customer_id == null ? undefined : Number(row.customer_id),
        orgUnitId: row.org_unit_id == null ? undefined : Number(row.org_unit_id),
        groupName: String(row.group_name ?? ""),
        entityName: String(row.entity_name ?? ""),
        unitName: String(row.unit_name ?? ""),
        unitPath: String(row.unit_path ?? ""),
        orderCount: Number(row.order_count), sales: Number(row.sales), tax: Number(row.tax),
      })),
      products: productResult.results.map(row => ({
        productCode: String(row.product_code), productName: String(row.product_name),
        specification: String(row.specification ?? ""), unit: String(row.unit ?? ""),
        orderCount: Number(row.order_count), lineCount: Number(row.line_count), quantity: Number(row.quantity),
        sales: Number(row.sales), tax: Number(row.tax),
      })),
      source: "orders",
      basis: "confirmed_order_amount",
      returnBasis: "return_business_date",
      excludedStatuses: ["pending_review", "exception", "cancelled"],
      limits: { customers: 20, products: 50 },
      recalculatedAt: new Date().toISOString(),
    }));
    });
  } catch (error) { return jsonError(error); }
}

type Scope = { sql: string; bindings: Array<string | number> };
type ReportsDatabase = Awaited<ReturnType<typeof ensureDatabase>>;

function buildOrderScope(companyId: number, dateFrom: string, dateTo: string, customerGroupId: number | null, customerId: number | null, orgUnitId: number | null): Scope {
  const filters = ["o.company_id=?", "o.status IN ('stored','completed')", "o.order_date>=?", "o.order_date<=?"];
  const bindings: Array<string | number> = [companyId, dateFrom, dateTo];
  if (customerGroupId) { filters.push("o.customer_group_id=?"); bindings.push(customerGroupId); }
  if (customerId) { filters.push("o.customer_id=?"); bindings.push(customerId); }
  if (orgUnitId) {
    filters.push(`o.org_unit_id IN (WITH RECURSIVE selected_units AS (
      SELECT id FROM customer_org_units WHERE id=? AND company_id=?
      UNION ALL SELECT child.id FROM customer_org_units child JOIN selected_units parent ON child.parent_id=parent.id
      WHERE child.company_id=?) SELECT id FROM selected_units)`);
    bindings.push(orgUnitId, companyId, companyId);
  }
  return { sql: filters.join(" AND "), bindings };
}

function dimensionQuery(db: ReportsDatabase, groupBy: string, companyId: number, scope: Scope) {
  if (groupBy === "entity") {
    return db.prepare(`SELECT c.id AS dimension_id,c.code AS dimension_code,c.name AS dimension_name,c.name AS dimension_path,
      g.id AS group_id,g.name AS group_name,c.id AS customer_id,c.name AS entity_name,
      NULL::bigint AS org_unit_id,NULL::text AS unit_name,NULL::text AS unit_path,
      COUNT(o.id) AS order_count,COALESCE(SUM(o.amount_including_tax),0) AS sales,COALESCE(SUM(o.tax_amount),0) AS tax
      FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      JOIN customer_groups g ON g.id=o.customer_group_id AND g.company_id=o.company_id
      WHERE ${scope.sql} GROUP BY g.id,g.name,c.id,c.code,c.name ORDER BY sales DESC,c.id`).bind(...scope.bindings).all<Record<string, unknown>>();
  }
  if (groupBy === "department") {
    return db.prepare(`WITH RECURSIVE unit_paths AS (
      SELECT id,parent_id,customer_id,customer_group_id,company_id,code,name,name::text AS path
      FROM customer_org_units WHERE company_id=? AND parent_id IS NULL
      UNION ALL
      SELECT child.id,child.parent_id,child.customer_id,child.customer_group_id,child.company_id,child.code,child.name,
        (parent.path || ' / ' || child.name)::text AS path
      FROM customer_org_units child JOIN unit_paths parent ON child.parent_id=parent.id
        AND child.customer_id=parent.customer_id AND child.customer_group_id=parent.customer_group_id AND child.company_id=parent.company_id
      WHERE child.company_id=?
    ) SELECT up.id AS dimension_id,up.code AS dimension_code,COALESCE(up.name,'未分配部门') AS dimension_name,
      COALESCE(up.path,'未分配部门') AS dimension_path,g.id AS group_id,g.name AS group_name,
      c.id AS customer_id,c.name AS entity_name,up.id AS org_unit_id,COALESCE(up.name,'未分配部门') AS unit_name,
      COALESCE(up.path,'未分配部门') AS unit_path,
      COUNT(o.id) AS order_count,COALESCE(SUM(o.amount_including_tax),0) AS sales,COALESCE(SUM(o.tax_amount),0) AS tax
      FROM orders o LEFT JOIN unit_paths up ON up.id=o.org_unit_id AND up.company_id=o.company_id
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      JOIN customer_groups g ON g.id=o.customer_group_id AND g.company_id=o.company_id
      WHERE ${scope.sql} GROUP BY g.id,g.name,c.id,c.name,up.id,up.code,up.name,up.path
      ORDER BY sales DESC,g.id,c.id,up.id NULLS LAST`)
      .bind(companyId, companyId, ...scope.bindings).all<Record<string, unknown>>();
  }
  return db.prepare(`SELECT g.id AS dimension_id,g.code AS dimension_code,g.name AS dimension_name,g.name AS dimension_path,
    g.id AS group_id,g.name AS group_name,NULL::bigint AS customer_id,NULL::text AS entity_name,
    NULL::bigint AS org_unit_id,NULL::text AS unit_name,NULL::text AS unit_path,
    COUNT(o.id) AS order_count,COALESCE(SUM(o.amount_including_tax),0) AS sales,COALESCE(SUM(o.tax_amount),0) AS tax
    FROM orders o JOIN customer_groups g ON g.id=o.customer_group_id AND g.company_id=o.company_id
    WHERE ${scope.sql} GROUP BY g.id,g.code,g.name ORDER BY sales DESC,g.id`).bind(...scope.bindings).all<Record<string, unknown>>();
}

function optionalPositiveId(value: string | null): number | false | null {
  if (value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : false;
}
