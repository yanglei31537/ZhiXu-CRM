import type { PostgresDatabase } from "../db/postgres-compat";
import { BUSINESS_TIME_ZONE, isStrictCalendarDate } from "./business-date";
import { parseSettlementPaymentsQuery } from "./settlement-payments-input";
import { settlementPaymentsReadScope } from "./settlement-payments-service";

type Amounts = {
  inflow: string; outflow: string; netMovement: string;
  salesNetReceipts: string; purchaseNetPayments: string; moduleNetReceipts: string; moduleNetPayments: string;
  receivable: string; payable: string; refundToCustomers: string; refundFromSuppliers: string;
};
export type ReportSettlementsData = Amounts & { dateFrom: string; dateTo: string; currency: "CNY" };

// The caller must check both reports.read and finance.read and use a company-wide scope.
// Keep cash and balances in one statement so concurrent postings cannot split the snapshot.
export async function readReportSettlements(db: PostgresDatabase, companyId: number, dateFrom: string, dateTo: string): Promise<ReportSettlementsData> {
  if (!isStrictCalendarDate(dateFrom) || !isStrictCalendarDate(dateTo) || dateFrom > dateTo)
    throw new RangeError("资金报表日期范围无效");
  // Read through the cutoff, including prior payments and any originals reversed later.
  // Only cash flows use the lower bound. The existing ledger supplies all event signs.
  const events = settlementPaymentsReadScope(parseSettlementPaymentsQuery(new URLSearchParams({ companyId: String(companyId), dateTo })));
  const sums = await db.prepare(`
    WITH bounds AS (SELECT ?::integer AS company_id, ?::date AS start_day, ?::date AS cutoff),
    payments AS (
      SELECT e.company_id,e.bill_id,
        SUM(CASE WHEN e.direction='receivable' THEN e.net_movement ELSE -e.net_movement END) AS paid,
        SUM(e.inflow) FILTER (WHERE e.business_date>=d.start_day) AS inflow,
        SUM(e.outflow) FILTER (WHERE e.business_date>=d.start_day) AS outflow
      FROM (${events.sql}) e CROSS JOIN bounds d
      WHERE e.currency='CNY'
      GROUP BY e.company_id,e.bill_id
    ), credits AS (
      SELECT ca.company_id,ca.bill_id,SUM(ca.amount) AS credited
      FROM settlement_credit_allocations ca
      JOIN settlement_return_credits c ON c.id=ca.credit_id AND c.company_id=ca.company_id
      JOIN bounds d ON d.company_id=ca.company_id
      WHERE c.business_date<=d.cutoff
      GROUP BY ca.company_id,ca.bill_id
    ), balances AS (
      SELECT b.direction,b.source_type,COALESCE(p.inflow,0) AS inflow,COALESCE(p.outflow,0) AS outflow,
        CASE WHEN b.status='cancelled' AND (b.updated_at AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date<=d.cutoff
          THEN 0 ELSE b.amount-COALESCE(c.credited,0)-COALESCE(p.paid,0) END AS balance
      FROM settlement_bills b JOIN bounds d ON d.company_id=b.company_id
      LEFT JOIN payments p ON p.company_id=b.company_id AND p.bill_id=b.id
      LEFT JOIN credits c ON c.company_id=b.company_id AND c.bill_id=b.id
      WHERE b.business_date<=d.cutoff
    )
    SELECT COALESCE(SUM(inflow),0)::numeric(38,2)::text AS inflow,
      COALESCE(SUM(outflow),0)::numeric(38,2)::text AS outflow,
      COALESCE(SUM(inflow-outflow),0)::numeric(38,2)::text AS "netMovement",
      COALESCE(SUM(inflow-outflow) FILTER (WHERE source_type='sales_order'),0)::numeric(38,2)::text AS "salesNetReceipts",
      COALESCE(SUM(outflow-inflow) FILTER (WHERE source_type='purchase_receipt'),0)::numeric(38,2)::text AS "purchaseNetPayments",
      COALESCE(SUM(inflow-outflow) FILTER (WHERE source_type='module_record' AND direction='receivable'),0)::numeric(38,2)::text AS "moduleNetReceipts",
      COALESCE(SUM(outflow-inflow) FILTER (WHERE source_type='module_record' AND direction='payable'),0)::numeric(38,2)::text AS "moduleNetPayments",
      COALESCE(SUM(GREATEST(balance,0)) FILTER (WHERE direction='receivable'),0)::numeric(38,2)::text AS receivable,
      COALESCE(SUM(GREATEST(balance,0)) FILTER (WHERE direction='payable'),0)::numeric(38,2)::text AS payable,
      COALESCE(SUM(GREATEST(-balance,0)) FILTER (WHERE direction='receivable'),0)::numeric(38,2)::text AS "refundToCustomers",
      COALESCE(SUM(GREATEST(-balance,0)) FILTER (WHERE direction='payable'),0)::numeric(38,2)::text AS "refundFromSuppliers"
    FROM balances`).bind(companyId, dateFrom, dateTo, ...events.values).first<Amounts>();
  if (!sums) throw new Error("资金报表汇总失败");
  return { dateFrom, dateTo, currency: "CNY", ...sums };
}
