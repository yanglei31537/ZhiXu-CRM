import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { businessToday, isStrictCalendarDate } from "../../../../lib/business-date";
import { csvCell } from "../../../../lib/csv";

const REPORT_TYPES = new Set(["orders", "customers", "customer_groups", "entities", "departments", "products"]);
const GROUP_BY_ALIASES = {
  group: "customer_groups",
  customer_group: "customer_groups",
  entity: "entities",
  unit: "departments",
  department: "departments",
} as const;
type GroupByInput = keyof typeof GROUP_BY_ALIASES;

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!payload || Array.isArray(payload)) return Response.json({ error: "导出参数不是有效的 JSON 对象" }, { status: 400 });
    const companyId = Number(payload.companyId);
    const requestedReportType = String(payload.type ?? "orders");
    const requestedGroupBy = String(payload.groupBy ?? "group");
    const reportType = requestedReportType === "customers"
      ? Object.hasOwn(GROUP_BY_ALIASES, requestedGroupBy)
        ? GROUP_BY_ALIASES[requestedGroupBy as GroupByInput]
        : null
      : requestedReportType;
    const dateFrom = String(payload.dateFrom ?? "1900-01-01").trim();
    const dateTo = String(payload.dateTo ?? businessToday()).trim();
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择公司" }, { status: 400 });
    if (!reportType || !REPORT_TYPES.has(reportType)) return Response.json({ error: "不支持的报表类型或汇总维度" }, { status: 400 });
    if (!isStrictCalendarDate(dateFrom) || !isStrictCalendarDate(dateTo) || dateFrom > dateTo) return Response.json({ error: "导出日期范围无效" }, { status: 400 });
    const customerGroupId = optionalPositiveId(payload.customerGroupId);
    const customerId = optionalPositiveId(payload.customerId);
    const orgUnitId = optionalPositiveId(payload.orgUnitId);
    if ([customerGroupId, customerId, orgUnitId].includes(false)) return Response.json({ error: "导出组织筛选编号无效" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "reports.export");
    const db = await ensureDatabase();
    const scope = buildOrderScope(companyId, dateFrom, dateTo, customerGroupId || null, customerId || null, orgUnitId || null);
    const exported = await exportRows(db, reportType, companyId, dateFrom, dateTo, scope);
    const csv = `\uFEFF${exported.rows.map(row => row.map(csvCell).join(",")).join("\r\n")}`;
    await db.prepare(`INSERT INTO audit_logs
      (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`).bind(
      companyId,
      auth.user.id,
      auth.user.displayName,
      "export",
      "report",
      reportType,
      JSON.stringify({ requestedReportType, reportType, groupBy: requestedGroupBy, reportLabel: exported.label, rowCount: Math.max(0, exported.rows.length - 1), dateFrom, dateTo, customerGroupId: customerGroupId || null, customerId: customerId || null, orgUnitId: orgUnitId || null }),
    ).run();
    return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${exported.label}_${dateFrom}_${dateTo}.csv`)}`, "Cache-Control": "no-store" } });
  } catch (error) { return jsonError(error); }
}

export function GET() {
  return Response.json({ error: "报表导出必须从系统内发起" }, { status: 405, headers: { Allow: "POST" } });
}

type ExportDatabase = Awaited<ReturnType<typeof ensureDatabase>>;
type Scope = { sql: string; bindings: Array<string | number> };

async function exportRows(db: ExportDatabase, reportType: string, companyId: number, dateFrom: string, dateTo: string, scope: Scope) {
  if (reportType === "orders") {
    const result = await db.prepare(`WITH RECURSIVE unit_paths AS (
      SELECT id,parent_id,customer_id,customer_group_id,company_id,name,name::text AS path
      FROM customer_org_units WHERE company_id=? AND parent_id IS NULL
      UNION ALL SELECT child.id,child.parent_id,child.customer_id,child.customer_group_id,child.company_id,child.name,
        (parent.path || ' / ' || child.name)::text AS path FROM customer_org_units child
      JOIN unit_paths parent ON child.parent_id=parent.id AND child.customer_id=parent.customer_id
        AND child.customer_group_id=parent.customer_group_id AND child.company_id=parent.company_id WHERE child.company_id=?
    ) SELECT o.order_number,g.name AS group_name,c.name AS customer_name,c.tax_number,COALESCE(up.path,'') AS department_path,
      o.customer_order_number,o.order_date,o.amount_excluding_tax AS order_amount_excluding_tax,o.tax_amount AS order_tax_amount,
      o.amount_including_tax AS order_amount_including_tax,o.tax_rate AS order_tax_rate,o.status,o.invoice_status,o.payment_status,
      COALESCE(oi.line_number,1) AS line_number,COALESCE(oi.product_code,'') AS product_code,
      COALESCE(oi.product_name,'订单金额') AS product_name,COALESCE(oi.specification,'') AS specification,
      COALESCE(oi.quantity,1) AS quantity,COALESCE(oi.unit,'项') AS unit,COALESCE(oi.unit_price,o.amount_including_tax) AS unit_price,
      COALESCE(oi.amount_including_tax,o.amount_including_tax) AS line_amount_including_tax,
      COALESCE(d.original_name,'手工录入') AS source_name,COALESCE(oi.source_row_number,e.source_row_number) AS source_row_number
      FROM orders o JOIN customer_groups g ON g.id=o.customer_group_id AND g.company_id=o.company_id
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      LEFT JOIN unit_paths up ON up.id=o.org_unit_id AND up.company_id=o.company_id
      LEFT JOIN order_items oi ON oi.order_id=o.id AND oi.company_id=o.company_id
      LEFT JOIN document_extraction_rows e ON e.posted_order_id=o.id AND e.posted_order_item_id IS NULL AND e.company_id=o.company_id
      LEFT JOIN source_documents d ON d.id=o.source_document_id AND d.company_id=o.company_id
      WHERE ${scope.sql} ORDER BY o.order_date DESC,o.id DESC,oi.line_number ASC`)
      .bind(companyId, companyId, ...scope.bindings).all<Record<string, unknown>>();
    return {
      label: "订单与产品明细",
      rows: [["订单编号","归属公司","采购主体","采购主体税号","部门路径","客户订单号","订单日期","订单不含税金额","订单税额","订单含税金额","订单税率","订单状态","开票状态","回款状态","明细行号","产品编码","产品名称","规格","数量","单位","含税单价","明细含税金额","源文件","源行"],
        ...result.results.map(row => ["order_number","group_name","customer_name","tax_number","department_path","customer_order_number","order_date","order_amount_excluding_tax","order_tax_amount","order_amount_including_tax","order_tax_rate","status","invoice_status","payment_status","line_number","product_code","product_name","specification","quantity","unit","unit_price","line_amount_including_tax","source_name","source_row_number"].map(field => field.includes("tax_rate") ? `${Number(row[field] ?? 0) * 100}%` : String(row[field] ?? "")))],
    };
  }
  if (reportType === "customers" || reportType === "entities") {
    const result = await db.prepare(`SELECT g.code AS group_code,g.name AS group_name,c.code,c.name,c.tax_number,c.contact_name,c.contact_phone,c.status,
      COUNT(o.id) AS order_count,COALESCE(SUM(o.amount_including_tax),0) AS total_amount
      FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
      LEFT JOIN orders o ON o.customer_id=c.id AND o.company_id=c.company_id AND ${scope.sql}
      WHERE c.company_id=? GROUP BY g.id,g.code,g.name,c.id HAVING COUNT(o.id)>0 ORDER BY g.code,c.code`)
      .bind(...scope.bindings, companyId).all<Record<string, unknown>>();
    return {
      label: "采购主体经营汇总",
      rows: [["归属公司编号","归属公司","采购主体编号","采购主体","统一社会信用代码","联系人","联系电话","状态","订单数","累计成交额"],
        ...result.results.map(row => ["group_code","group_name","code","name","tax_number","contact_name","contact_phone","status","order_count","total_amount"].map(field => String(row[field] ?? "")))],
    };
  }
  if (reportType === "products") {
    const result = await db.prepare(`SELECT COALESCE(NULLIF(btrim(oi.product_code),''),'(未编码)') AS product_code,
      COALESCE(NULLIF(btrim(oi.product_name),''),'订单金额') AS product_name,COALESCE(oi.specification,'') AS specification,
      COALESCE(oi.unit,'') AS unit,COUNT(DISTINCT oi.order_id) AS order_count,COUNT(*) AS line_count,
      COALESCE(SUM(oi.quantity),0) AS quantity,COALESCE(SUM(oi.amount_including_tax),0) AS total_amount,
      COALESCE(SUM(oi.tax_amount),0) AS total_tax FROM order_items oi JOIN orders o ON o.id=oi.order_id AND o.company_id=oi.company_id
      WHERE ${scope.sql} GROUP BY COALESCE(NULLIF(btrim(oi.product_code),''),'(未编码)'),
        COALESCE(NULLIF(btrim(oi.product_name),''),'订单金额'),COALESCE(oi.specification,''),COALESCE(oi.unit,'')
      ORDER BY total_amount DESC,product_code`).bind(...scope.bindings).all<Record<string, unknown>>();
    return {
      label: "产品经营汇总",
      rows: [["产品编码","产品名称","规格","单位","订单数","明细行数","数量","含税金额","税额"],
        ...result.results.map(row => ["product_code","product_name","specification","unit","order_count","line_count","quantity","total_amount","total_tax"].map(field => String(row[field] ?? "")))],
    };
  }
  if (reportType === "departments") {
    const result = await db.prepare(`WITH RECURSIVE unit_paths AS (
      SELECT id,parent_id,customer_id,customer_group_id,company_id,code,name,name::text AS path
      FROM customer_org_units WHERE company_id=? AND parent_id IS NULL
      UNION ALL SELECT child.id,child.parent_id,child.customer_id,child.customer_group_id,child.company_id,child.code,child.name,
        (parent.path || ' / ' || child.name)::text AS path FROM customer_org_units child JOIN unit_paths parent
        ON child.parent_id=parent.id AND child.customer_id=parent.customer_id AND child.customer_group_id=parent.customer_group_id
        AND child.company_id=parent.company_id WHERE child.company_id=?
    ) SELECT g.name AS group_name,c.name AS customer_name,c.tax_number,COALESCE(up.code,'') AS department_code,
      COALESCE(up.path,'未分配部门') AS department_path,COUNT(o.id) AS order_count,
      COALESCE(SUM(o.amount_including_tax),0) AS total_amount,COALESCE(SUM(o.tax_amount),0) AS total_tax
      FROM orders o JOIN customer_groups g ON g.id=o.customer_group_id AND g.company_id=o.company_id
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      LEFT JOIN unit_paths up ON up.id=o.org_unit_id AND up.company_id=o.company_id WHERE ${scope.sql}
      GROUP BY g.id,g.name,c.id,c.name,c.tax_number,up.id,up.code,up.path ORDER BY total_amount DESC,g.id,c.id,up.id NULLS LAST`)
      .bind(companyId, companyId, ...scope.bindings).all<Record<string, unknown>>();
    return {
      label: "部门经营汇总",
      rows: [["归属公司","采购主体","采购主体税号","部门编号","部门路径","订单数","含税金额","税额"],
        ...result.results.map(row => ["group_name","customer_name","tax_number","department_code","department_path","order_count","total_amount","total_tax"].map(field => String(row[field] ?? "")))],
    };
  }
  const result = await db.prepare(`SELECT g.code,g.name,COUNT(o.id) AS order_count,
    COALESCE(SUM(o.amount_including_tax),0) AS total_amount,COALESCE(SUM(o.tax_amount),0) AS total_tax
    FROM customer_groups g LEFT JOIN orders o ON o.customer_group_id=g.id AND o.company_id=g.company_id AND ${scope.sql}
    WHERE g.company_id=? GROUP BY g.id,g.code,g.name HAVING COUNT(o.id)>0 ORDER BY total_amount DESC,g.code`)
    .bind(...scope.bindings, companyId).all<Record<string, unknown>>();
  return {
    label: "客户归属公司经营汇总",
    rows: [["归属公司编号","归属公司","订单数","含税金额","税额"],
      ...result.results.map(row => ["code","name","order_count","total_amount","total_tax"].map(field => String(row[field] ?? "")))],
  };
}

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

function optionalPositiveId(value: unknown): number | false | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : false;
}

