import type { PostgresDatabase, PostgresBindValue } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { SETTLEMENT_AGING_BUCKETS, settlementBillLike, type SettlementBillsQuery } from "./settlement-bills-input";
import { settlementPaidSql, settlementCreditSql } from "./settlement-return-service";
import type { SettlementBillHeader, SettlementBillsBasis, SettlementBillsSummary, SettlementBillsResponse, SettlementBillCredit } from "./settlement-bills-types";

type Row = Record<string, unknown>;
const basis = (today: string): SettlementBillsBasis => ({ asOfDate: today, timeZone: "Asia/Shanghai", balanceBasis: "current_confirmed_bills", dateBasis: "bill_business_date", summaryBasis: "filtered_non_cancelled_bills" });
/** The source amounts and both ledger aggregates come from the existing settlement calculation helpers. */
function readScope(input: SettlementBillsQuery, today: string) {
  const f = input.filters, conditions = ["b.company_id=?"], values: PostgresBindValue[] = [input.companyId];
  const where = (sql: string, value: PostgresBindValue) => { conditions.push(sql); values.push(value); };
  if (input.id) where("b.id=?", input.id);
  if (f.direction) where("b.direction=?", f.direction);
  if (f.sourceType) where("b.source_type=?", f.sourceType);
  if (f.sourceId) where("COALESCE(b.order_id,b.purchase_receipt_id,b.module_record_id)=?", f.sourceId);
  if (f.customerId) where("EXISTS(SELECT 1 FROM orders o WHERE o.id=b.order_id AND o.company_id=b.company_id AND o.customer_id=?)", f.customerId);
  if (f.supplierId) where("EXISTS(SELECT 1 FROM purchase_receipts r JOIN purchase_orders po ON po.id=r.purchase_order_id AND po.company_id=r.company_id WHERE r.id=b.purchase_receipt_id AND r.company_id=b.company_id AND po.supplier_id=?)", f.supplierId);
  if (f.dateFrom) where("b.business_date>=?::date", f.dateFrom);
  if (f.dateTo) where("b.business_date<=?::date", f.dateTo);
  if (f.q) {
    conditions.push("(b.bill_number ILIKE ? ESCAPE E'\\\\' OR b.source_number ILIKE ? ESCAPE E'\\\\' OR b.party_name ILIKE ? ESCAPE E'\\\\')");
    values.push(...Array<PostgresBindValue>(3).fill(settlementBillLike(f.q)));
  }
  // Exactly one numerical row per bill: payments and credit allocations are NEVER joined into a multiplying cross product.
  let sql = `WITH balances AS MATERIALIZED (SELECT b.*,${settlementPaidSql} AS paid_amount,${settlementCreditSql} AS credit_amount
    FROM settlement_bills b WHERE ${conditions.join(" AND ")}),
  amounts AS (SELECT *,amount-credit_amount AS net_amount FROM balances),
  current_bills AS (SELECT *,
    CASE WHEN status='cancelled' THEN 0::numeric ELSE GREATEST(net_amount-paid_amount,0) END AS remaining_amount,
    CASE WHEN status='cancelled' THEN 0::numeric ELSE GREATEST(paid_amount-net_amount,0) END AS refund_due_amount,
    CASE WHEN status='cancelled' THEN 'cancelled' WHEN paid_amount>net_amount THEN 'refund_due' WHEN paid_amount=net_amount THEN 'settled' WHEN paid_amount=0 THEN 'open' ELSE 'partial' END AS display_status
    FROM amounts),
  aged AS (SELECT *,CASE WHEN remaining_amount>0 AND due_date IS NOT NULL THEN GREATEST(?::date-due_date,0) ELSE NULL END AS overdue_days
    FROM current_bills),
  bucketed AS (SELECT *,CASE WHEN remaining_amount<=0 THEN NULL WHEN due_date IS NULL THEN 'no_due_date'
    WHEN overdue_days=0 THEN 'not_due' WHEN overdue_days<=30 THEN 'overdue_1_30' WHEN overdue_days<=60 THEN 'overdue_31_60'
    WHEN overdue_days<=90 THEN 'overdue_61_90' ELSE 'overdue_91_plus' END AS aging_bucket FROM aged),
  filtered AS MATERIALIZED (SELECT * FROM bucketed`;
  values.push(today);
  const after: string[] = [];
  if (f.status) { after.push("display_status=?"); values.push(f.status); }
  if (f.agingBucket) { after.push("aging_bucket=?"); values.push(f.agingBucket); }
  sql += `${after.length ? ` WHERE ${after.join(" AND ")}` : ""})`;
  return { sql, values };
}
const HEADER = `SELECT s.id,s.bill_number,s.direction,s.source_type,s.order_id,s.purchase_receipt_id,s.module_record_id,s.source_number,s.party_name,
  s.business_date::text,s.due_date::text,s.status,s.display_status,s.revision,s.notes,s.cancel_reason,s.created_at::text,u.display_name AS created_by,
  s.amount::numeric(38,2)::text AS amount,s.credit_amount::numeric(38,2)::text AS credit_amount,s.net_amount::numeric(38,2)::text AS net_amount,
  s.paid_amount::numeric(38,2)::text AS paid_amount,s.remaining_amount::numeric(38,2)::text AS remaining_amount,s.refund_due_amount::numeric(38,2)::text AS refund_due_amount,
  s.aging_bucket,s.overdue_days,r.inventory_document_id AS source_inventory_document_id,pm.payment_count,cm.credit_count,
  GREATEST(s.business_date,pm.latest_date,cm.latest_date)::text AS latest_ledger_date
  FROM selected s JOIN users u ON u.id=s.created_by_user_id
  LEFT JOIN purchase_receipts r ON s.source_type='purchase_receipt' AND r.id=s.purchase_receipt_id AND r.company_id=s.company_id
  JOIN LATERAL (SELECT COUNT(*)::integer AS payment_count,MAX(p.business_date) AS latest_date FROM settlement_payments p WHERE p.bill_id=s.id AND p.company_id=s.company_id) pm ON true
  JOIN LATERAL (SELECT COUNT(*)::integer AS credit_count,MAX(c.business_date) AS latest_date FROM settlement_credit_allocations ca
    JOIN settlement_return_credits c ON c.id=ca.credit_id AND c.company_id=ca.company_id WHERE ca.bill_id=s.id AND ca.company_id=s.company_id) cm ON true
  ORDER BY s.business_date DESC,s.id DESC`;
function mapHeader(row: Row): SettlementBillHeader {
  return { id: Number(row.id), billNumber: String(row.bill_number), direction: row.direction as SettlementBillHeader["direction"], currency: "CNY",
    sourceType: row.source_type as SettlementBillHeader["sourceType"], sourceId: Number(row.order_id ?? row.purchase_receipt_id ?? row.module_record_id), sourceNumber: String(row.source_number),
    sourceInventoryDocumentId: row.source_inventory_document_id == null ? null : Number(row.source_inventory_document_id), partyName: String(row.party_name),
    businessDate: String(row.business_date), dueDate: row.due_date == null ? null : String(row.due_date), latestLedgerDate: String(row.latest_ledger_date),
    amount: String(row.amount), creditAmount: String(row.credit_amount), netAmount: String(row.net_amount), paidAmount: String(row.paid_amount),
    remainingAmount: String(row.remaining_amount), refundDueAmount: String(row.refund_due_amount), status: row.display_status as SettlementBillHeader["status"],
    revision: Number(row.revision), notes: String(row.notes ?? ""), cancelReason: String(row.cancel_reason ?? ""), createdBy: String(row.created_by), createdAt: String(row.created_at),
    paymentCount: Number(row.payment_count), creditCount: Number(row.credit_count), agingBucket: row.aging_bucket == null ? null : row.aging_bucket as SettlementBillHeader["agingBucket"], overdueDays: row.overdue_days == null ? null : Number(row.overdue_days) };
}
async function checkFilterScope(tx: PostgresDatabase, input: SettlementBillsQuery) {
  if (input.filters.sourceId && input.filters.sourceType === "module_record") {
    if (!await tx.prepare("SELECT id FROM settlement_bills WHERE company_id=? AND module_record_id=?").bind(input.companyId, input.filters.sourceId).first())
      throw new AuthError("来源单据不存在或不属于当前公司", 404, "settlement_bills_scope_not_found");
    return;
  }
  for (const [id, table, label] of [[input.filters.customerId, "customers", "客户"], [input.filters.supplierId, "suppliers", "供应商"],
    [input.filters.sourceId, input.filters.sourceType === "sales_order" ? "orders" : "purchase_receipts", "来源单据"]] as const) {
    if (id && !await tx.prepare(`SELECT id FROM ${table} WHERE id=? AND company_id=?`).bind(id, input.companyId).first()) throw new AuthError(`${label}不存在或不属于当前公司`, 404, "settlement_bills_scope_not_found");
  }
}
export async function getSettlementBills(db: PostgresDatabase, input: SettlementBillsQuery, permissions: readonly string[]): Promise<SettlementBillsResponse> {
  if (!permissions.includes("finance.read")) throw new AuthError("没有查看往来账单的权限", 403, "permission_denied");
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='30s'").run();
    const today = businessToday();
    await checkFilterScope(tx, input);
    if (input.section === "credits") {
      const bill = await tx.prepare("SELECT id,revision FROM settlement_bills WHERE id=? AND company_id=?").bind(input.id, input.companyId).first<{ id: number; revision: number }>();
      if (!bill) throw new AuthError("账单不存在或不属于当前公司", 404, "settlement_bill_not_found");
      const count = await tx.prepare("SELECT COUNT(*)::integer AS total FROM settlement_credit_allocations WHERE bill_id=? AND company_id=?").bind(input.id, input.companyId).first<{ total: number }>();
      const rows = await tx.prepare(`SELECT ca.id AS allocation_id,c.id,c.credit_number,c.return_id,c.kind,c.business_date::text,ca.amount::numeric(38,2)::text AS amount,
        c.reason,c.created_at::text,u.display_name AS created_by FROM settlement_credit_allocations ca
        JOIN settlement_return_credits c ON c.id=ca.credit_id AND c.company_id=ca.company_id JOIN users u ON u.id=c.created_by_user_id
        WHERE ca.bill_id=? AND ca.company_id=? ORDER BY c.business_date DESC,c.id DESC,ca.id DESC LIMIT ? OFFSET ?`)
        .bind(input.id, input.companyId, input.pageSize, (input.page - 1) * input.pageSize).all<Row>();
      const credits: SettlementBillCredit[] = rows.results.map(row => ({ id: Number(row.id), allocationId: Number(row.allocation_id), creditNumber: String(row.credit_number), returnId: Number(row.return_id),
        kind: row.kind as SettlementBillCredit["kind"], businessDate: String(row.business_date), amount: String(row.amount), reason: String(row.reason), createdBy: String(row.created_by), createdAt: String(row.created_at) }));
      return { companyId: input.companyId, billId: bill.id, billRevision: bill.revision, credits, total: Number(count?.total ?? 0), page: input.page, pageSize: input.pageSize };
    }
    const scope = readScope(input, today);
    if (input.id) {
      const row = await tx.prepare(`${scope.sql}, selected AS (SELECT * FROM filtered) ${HEADER}`).bind(...scope.values).first<Row>();
      if (!row) throw new AuthError("账单不存在或不属于当前公司", 404, "settlement_bill_not_found");
      return { companyId: input.companyId, bill: mapHeader(row), ...basis(today) };
    }
    const moneyNames = ["amount", "credit_amount", "net_amount", "paid_amount", "remaining_amount", "refund_due_amount"];
    const sums = await tx.prepare(`${scope.sql} SELECT direction,COUNT(*)::integer AS bill_count,
      COUNT(*) FILTER(WHERE display_status='cancelled')::integer AS cancelled_bill_count,COUNT(*) FILTER(WHERE remaining_amount>0)::integer AS outstanding_bill_count,
      ${moneyNames.map(name => `COALESCE(SUM(${name}) FILTER(WHERE display_status<>'cancelled'),0)::numeric(38,2)::text AS ${name}`).join(",")},
      ${SETTLEMENT_AGING_BUCKETS.map(name => `COALESCE(SUM(remaining_amount) FILTER(WHERE aging_bucket='${name}'),0)::numeric(38,2)::text AS ${name}`).join(",")}
      FROM filtered GROUP BY direction ORDER BY direction`).bind(...scope.values).all<Row>();
    const summary: SettlementBillsSummary[] = sums.results.map(row => ({ direction: row.direction as SettlementBillsSummary["direction"], currency: "CNY",
      billCount: Number(row.bill_count), cancelledBillCount: Number(row.cancelled_bill_count), outstandingBillCount: Number(row.outstanding_bill_count),
      amount: String(row.amount), creditAmount: String(row.credit_amount), netAmount: String(row.net_amount), paidAmount: String(row.paid_amount), remainingAmount: String(row.remaining_amount), refundDueAmount: String(row.refund_due_amount),
      aging: Object.fromEntries(SETTLEMENT_AGING_BUCKETS.map(key => [key, String(row[key])])) as SettlementBillsSummary["aging"] }));
    const total = summary.reduce((sum, value) => sum + value.billCount, 0);
    const rows = await tx.prepare(`${scope.sql}, selected AS MATERIALIZED (SELECT * FROM filtered ORDER BY business_date DESC,id DESC LIMIT ? OFFSET ?) ${HEADER}`)
      .bind(...scope.values, input.pageSize, (input.page - 1) * input.pageSize).all<Row>();
    return { companyId: input.companyId, bills: rows.results.map(mapHeader), total, page: input.page, pageSize: input.pageSize, filters: input.filters, summary, ...basis(today) };
  });
}
