import { ensureDatabase, jsonError, maskPhone } from "../../../db/runtime";
import { requireCompanyPermission } from "../../../lib/auth";
import { extractionForResponse } from "../../../lib/secrets";
import { businessToday } from "../../../lib/business-date";
import { BOOTSTRAP_MONTHLY_SALES_SQL, BOOTSTRAP_ORDER_SUMMARY_SQL } from "../../../lib/bootstrap-sales";

export async function GET(request: Request) {
  try {
    const companyId = Number(new URL(request.url).searchParams.get("companyId"));
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "reports.read");
    const db = await ensureDatabase();
    const businessMonth = businessToday().slice(0, 7);
    const canReadCustomers = auth.permissions.includes("customers.read");
    const canReadOrders = auth.permissions.includes("orders.read");
    const canReadReviews = auth.permissions.includes("reviews.read");
    const customerQuery = canReadCustomers
      ? db.prepare(`SELECT c.id,c.customer_group_id,c.is_primary,c.code,c.name,c.tax_number,c.contact_name,c.contact_phone,c.status,
        g.code AS customer_group_code,g.name AS customer_group_name,
        COUNT(o.id) AS order_count,COALESCE(SUM(o.amount_including_tax),0) AS total_amount
        FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        LEFT JOIN orders o ON o.customer_id=c.id AND o.company_id=c.company_id AND o.status!='cancelled'
        WHERE c.company_id=? AND c.status!='archived' GROUP BY c.id,g.id ORDER BY c.created_at DESC`).bind(companyId).all()
      : Promise.resolve({ results: [] as Record<string, unknown>[] });
    const orderQuery = canReadOrders
      ? db.prepare(`SELECT o.*,c.name AS customer_name,c.code AS customer_code,g.name AS customer_group_name,
        g.code AS customer_group_code,u.name AS org_unit_name,u.code AS org_unit_code
        FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
        JOIN customer_groups g ON g.id=o.customer_group_id AND g.company_id=o.company_id
        LEFT JOIN customer_org_units u ON u.id=o.org_unit_id AND u.company_id=o.company_id
        WHERE o.company_id=? AND o.status!='cancelled' ORDER BY o.order_date DESC,o.id DESC LIMIT 100`).bind(companyId).all()
      : Promise.resolve({ results: [] as Record<string, unknown>[] });
    const reviewQuery = canReadReviews
      ? db.prepare(`SELECT r.*,d.original_name,d.extraction_json,d.status AS document_status,
        c.name AS customer_name,c.code AS customer_code,g.name AS customer_group_name
        FROM review_tasks r JOIN source_documents d ON d.id=r.source_document_id AND d.company_id=r.company_id
        LEFT JOIN customers c ON c.id=r.customer_id AND c.company_id=r.company_id
        LEFT JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        WHERE r.company_id=? ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END,r.risk_count DESC,r.created_at DESC LIMIT 100`).bind(companyId).all()
      : Promise.resolve({ results: [] as Record<string, unknown>[] });
    const extractionRowsQuery = canReadReviews
      ? db.prepare(`WITH bootstrap_reviews AS (
          SELECT source_document_id FROM review_tasks WHERE company_id=?
          ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,risk_count DESC,created_at DESC LIMIT 100
        ) SELECT e.* FROM document_extraction_rows e
        JOIN bootstrap_reviews r ON r.source_document_id=e.source_document_id
        WHERE e.company_id=? ORDER BY e.source_document_id,e.source_row_number`).bind(companyId, companyId).all<Record<string, unknown>>()
      : Promise.resolve({ results: [] as Record<string, unknown>[] });
    const [customerResult, orderResult, reviewResult, overviewResult, monthlyResult, extractedRowsResult, financialResult] = await Promise.all([
      customerQuery,
      orderQuery,
      reviewQuery,
      db.prepare(`WITH selected AS (SELECT ?::integer AS company_id,?::text AS business_month) SELECT
        (SELECT COUNT(*) FROM customer_groups WHERE company_id=(SELECT company_id FROM selected) AND status!='archived') AS customer_count,
        (SELECT COUNT(*) FROM customers WHERE company_id=(SELECT company_id FROM selected) AND status!='archived') AS customer_entity_count,
        (SELECT COUNT(*) FROM customer_groups WHERE company_id=(SELECT company_id FROM selected) AND to_char(created_at::timestamptz AT TIME ZONE 'Asia/Shanghai','YYYY-MM')=(SELECT business_month FROM selected)) AS new_customer_count,
        (SELECT COUNT(*) FROM customers WHERE company_id=(SELECT company_id FROM selected) AND status='needs_update') AS customer_risk_count,
        (SELECT COUNT(*) FROM review_tasks WHERE company_id=(SELECT company_id FROM selected) AND status='pending') AS pending_review_count,
        (SELECT COUNT(*) FROM review_tasks WHERE company_id=(SELECT company_id FROM selected) AND status='pending' AND risk_count>0) AS risky_review_count`).bind(companyId, businessMonth).first(),
      db.prepare(BOOTSTRAP_MONTHLY_SALES_SQL).bind(companyId).all(),
      extractionRowsQuery,
      db.prepare(BOOTSTRAP_ORDER_SUMMARY_SQL).bind(companyId, businessMonth).first(),
    ]);

    const customers = customerResult.results.map((row: Record<string, unknown>) => ({
      id: Number(row.id), code: String(row.code), name: String(row.name), tax: String(row.tax_number ?? ""),
      groupId: Number(row.customer_group_id), groupCode: String(row.customer_group_code ?? ""),
      groupName: String(row.customer_group_name ?? ""), isPrimary: Number(row.is_primary) === 1,
      contact: String(row.contact_name ?? ""), phone: maskPhone(String(row.contact_phone ?? "")),
      orders: Number(row.order_count), amount: Number(row.total_amount), status: String(row.status),
    }));
    const orders = orderResult.results.map((row: Record<string, unknown>) => ({
      id: Number(row.id), no: String(row.order_number), customerId: Number(row.customer_id), customer: String(row.customer_name),
      groupId: Number(row.customer_group_id), groupName: String(row.customer_group_name ?? ""),
      groupCode: String(row.customer_group_code ?? ""), entityName: String(row.customer_name ?? ""),
      orgUnitId: row.org_unit_id ? Number(row.org_unit_id) : null, orgUnitName: String(row.org_unit_name ?? ""),
      orgUnitPath: String(row.org_unit_name ?? ""), orgUnitCode: String(row.org_unit_code ?? ""),
      customerCode: String(row.customer_code), customerOrderNumber: String(row.customer_order_number ?? ""), date: String(row.order_date),
      amount: Number(row.amount_including_tax), tax: Number(row.tax_amount), taxRate: Number(row.tax_rate),
      status: String(row.status), invoiceStatus: String(row.invoice_status), paymentStatus: String(row.payment_status), migrationMode: String(row.migration_mode),
    }));
    const rowsByDocument = new Map<string, Record<string, unknown>[]>();
    for (const row of extractedRowsResult.results) {
      const documentId = String(row.source_document_id);
      const documentRows = rowsByDocument.get(documentId) ?? [];
      documentRows.push(row);
      rowsByDocument.set(documentId, documentRows);
    }
    const reviews = await Promise.all(reviewResult.results.map(async (row: Record<string, unknown>) => {
      const extraction = safeParse(String(row.extraction_json ?? "{}"));
      const persistedRows = rowsByDocument.get(String(row.source_document_id)) ?? [];
      const mergedExtraction = persistedRows.length === 0 ? extraction : {
        ...extraction,
        rows: persistedRows.map(item => ({
          ...safeParse(String(item.raw_json ?? "{}")),
          extractionRowId: Number(item.id),
          rowKey: String(item.row_key),
          rowNumber: Number(item.source_row_number),
          rowType: String(item.row_type),
          customerGroupId: item.customer_group_id == null ? null : Number(item.customer_group_id),
          customerId: item.customer_id == null ? null : Number(item.customer_id),
          orgUnitId: item.org_unit_id == null ? null : Number(item.org_unit_id),
          riskCount: Number(item.risk_count ?? 0),
          status: String(item.status),
        })),
      };
      return {
        id: String(row.id), documentId: String(row.source_document_id), name: String(row.original_name),
        customerId: row.customer_id ? Number(row.customer_id) : null, customer: String(row.customer_name ?? "未匹配客户"),
        customerCode: String(row.customer_code ?? ""), customerGroup: String(row.customer_group_name ?? ""),
        risk: Number(row.risk_count), status: String(row.status),
        assignee: String(row.assignee ?? ""), createdAt: String(row.created_at),
        extraction: await extractionForResponse(mergedExtraction, auth.permissions.includes("reviews.approve")),
      };
    }));
    const overview = { ...overviewResult, ...financialResult } as Record<string, unknown>;
    return Response.json({
      customers, orders, reviews,
      overview: {
        customerCount: Number(overview.customer_count ?? 0), customerEntityCount: Number(overview.customer_entity_count ?? 0),
        newCustomerCount: Number(overview.new_customer_count ?? 0),
        customerRiskCount: Number(overview.customer_risk_count ?? 0), pendingReviewCount: Number(overview.pending_review_count ?? 0),
        riskyReviewCount: Number(overview.risky_review_count ?? 0), monthSales: Number(overview.month_sales ?? 0),
        monthTax: Number(overview.month_tax ?? 0), monthOrderCount: Number(overview.month_order_count ?? 0),
        monthReturnedSales: Number(overview.month_returned_sales ?? 0), monthNetSales: Number(overview.month_net_sales ?? 0),
        monthReturnedTax: Number(overview.month_returned_tax ?? 0), monthNetTax: Number(overview.month_net_tax ?? 0),
        pendingInvoiceAmount: Number(overview.pending_invoice_amount ?? 0), pendingInvoiceCount: Number(overview.pending_invoice_count ?? 0),
      },
      reports: { monthly: monthlyResult.results.map((row: Record<string, unknown>) => ({ month: String(row.month), sales: Number(row.sales), returnedSales: Number(row.returned_sales), netSales: Number(row.net_sales), orderCount: Number(row.order_count) })) },
      basis: "confirmed_order_amount", returnBasis: "return_business_date", businessMonth,
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return jsonError(error);
  }
}

function safeParse(value: string): Record<string, unknown> {
  try { return JSON.parse(value) as Record<string, unknown>; } catch { return {}; }
}
