import type { PostgresDatabase, PostgresBindValue } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { settlementSignedSql } from "./settlement-return-service";
import type { SettlementPaymentDetail, SettlementPaymentRecord, SettlementPaymentsList, SettlementPaymentsQuery, SettlementPaymentsSummary } from "./settlement-payments-types";

type Row = Record<string, unknown>;
export const SETTLEMENT_PAYMENTS_EXPORT_LIMIT = 20_000;
const net = `CASE b.direction WHEN 'receivable' THEN ${settlementSignedSql} ELSE -(${settlementSignedSql}) END`;
const income = "((b.direction='receivable' AND p.event_type IN ('payment','reversal')) OR (b.direction='payable' AND p.event_type IN ('refund','refund_reversal')))";
// Reuse the authoritative signed cash-event formula. Credits are not joined here.
const EVENTS = `SELECT p.id,p.company_id,p.bill_id,p.account_id,p.event_type,p.amount,p.business_date,p.reference,p.notes,p.reason,p.reversal_of_id,p.created_by_user_id,p.created_at,
  b.bill_number,b.direction,b.source_type,COALESCE(b.order_id,b.purchase_receipt_id,b.module_record_id) AS source_id,b.source_number,b.party_name,
  r.inventory_document_id AS source_inventory_document_id,
  a.code AS account_code,a.name AS account_name,a.account_type,a.status AS account_status,a.currency,u.display_name AS created_by,
  CASE WHEN ${income} THEN 'inflow' ELSE 'outflow' END AS cash_direction,
  CASE WHEN ${income} THEN (${net}) ELSE 0::numeric END AS inflow,
  CASE WHEN NOT ${income} THEN -(${net}) ELSE 0::numeric END AS outflow,(${net}) AS net_movement,
  reversed.id AS reversal_id
  FROM settlement_payments p
  JOIN settlement_bills b ON b.id=p.bill_id AND b.company_id=p.company_id
  JOIN cash_accounts a ON a.id=p.account_id AND a.company_id=p.company_id
  JOIN users u ON u.id=p.created_by_user_id
  LEFT JOIN purchase_receipts r ON b.source_type='purchase_receipt' AND r.id=b.purchase_receipt_id AND r.company_id=b.company_id
  LEFT JOIN settlement_payments reversed ON reversed.company_id=p.company_id AND reversed.reversal_of_id=p.id
  WHERE p.company_id=?`;
const PROJECTION = `e.*,e.business_date::text AS day,e.created_at::text AS timestamp,
  e.amount::numeric(38,2)::text AS amount_text,e.inflow::numeric(38,2)::text AS inflow_text,
  e.outflow::numeric(38,2)::text AS outflow_text,e.net_movement::numeric(38,2)::text AS net_text`;
const BASIS = { dateBasis: "payment_business_date", referenceDataBasis: "current_account_and_actor_names" } as const;

export function settlementPaymentsReadScope(input: SettlementPaymentsQuery): { sql: string; values: PostgresBindValue[] } {
  const f = input.filters, conditions: string[] = [], values: PostgresBindValue[] = [input.companyId];
  const where = (sql: string, value: PostgresBindValue) => { conditions.push(sql); values.push(value); };
  if (f.dateFrom) where("e.business_date>=?::date", f.dateFrom);
  if (f.dateTo) where("e.business_date<=?::date", f.dateTo);
  if (f.direction) where("e.direction=?", f.direction);
  if (f.cashDirection) where("e.cash_direction=?", f.cashDirection);
  if (f.eventType) where("e.event_type=?", f.eventType);
  if (f.status) conditions.push(f.status === "reversed" ? "e.reversal_id IS NOT NULL" : "e.reversal_id IS NULL");
  if (f.accountId) where("e.account_id=?", f.accountId);
  if (f.billId) where("e.bill_id=?", f.billId);
  if (f.sourceType) where("e.source_type=?", f.sourceType);
  if (f.sourceId) where("e.source_id=?", f.sourceId);
  if (f.q) {
    const pattern = `%${f.q.replace(/[\\%_]/g, "\\$&")}%`;
    conditions.push("(e.bill_number ILIKE ? OR e.source_number ILIKE ? OR e.party_name ILIKE ? OR e.reference ILIKE ? OR e.account_code ILIKE ? OR e.account_name ILIKE ?)");
    values.push(...Array<PostgresBindValue>(6).fill(pattern));
  }
  return { sql: `SELECT * FROM (${EVENTS}) e${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""}`, values };
}
function mapRecord(r: Row): SettlementPaymentRecord {
  const reversalId = r.reversal_id == null ? null : Number(r.reversal_id);
  return { id: Number(r.id), businessDate: String(r.day), eventType: r.event_type as SettlementPaymentRecord["eventType"],
    cashDirection: r.cash_direction as SettlementPaymentRecord["cashDirection"], status: reversalId ? "reversed" : "active",
    billId: Number(r.bill_id), billNumber: String(r.bill_number), direction: r.direction as SettlementPaymentRecord["direction"],
    sourceType: r.source_type as SettlementPaymentRecord["sourceType"], sourceId: Number(r.source_id),
    sourceInventoryDocumentId: r.source_inventory_document_id == null ? null : Number(r.source_inventory_document_id), sourceNumber: String(r.source_number), partyName: String(r.party_name),
    accountId: Number(r.account_id), accountCode: String(r.account_code), accountName: String(r.account_name), accountType: r.account_type as "cash" | "bank", accountStatus: String(r.account_status), currency: String(r.currency),
    amount: String(r.amount_text), inflow: String(r.inflow_text), outflow: String(r.outflow_text), netMovement: String(r.net_text),
    reversalOfId: r.reversal_of_id == null ? null : Number(r.reversal_of_id), reversalId, reversed: reversalId !== null,
    reference: String(r.reference ?? ""), notes: String(r.notes ?? ""), reason: String(r.reason ?? ""),
    createdById: Number(r.created_by_user_id), createdBy: String(r.created_by), createdAt: String(r.timestamp) };
}
async function checkScope(tx: PostgresDatabase, input: SettlementPaymentsQuery) {
  let billRevision: number | undefined;
  for (const [id, table, label] of [[input.filters.accountId, "cash_accounts", "资金账户"], [input.filters.billId, "settlement_bills", "往来账单"]] as const) {
    if (!id) continue;
    const scope = await tx.prepare(`SELECT id${table === "settlement_bills" ? ",revision" : ""} FROM ${table} WHERE company_id=? AND id=?`).bind(input.companyId, id).first<Row>();
    if (!scope) throw new AuthError(`${label}不存在或不属于当前公司`, 404, "settlement_payments_scope_not_found");
    if (table === "settlement_bills") billRevision = Number(scope.revision);
  }
  if (input.filters.sourceId && input.filters.sourceType === "module_record") {
    if (!await tx.prepare("SELECT id FROM settlement_bills WHERE company_id=? AND module_record_id=?").bind(input.companyId, input.filters.sourceId).first())
      throw new AuthError("来源单据不存在或不属于当前公司", 404, "settlement_payments_scope_not_found");
  } else if (input.filters.sourceId) {
    const table = input.filters.sourceType === "sales_order" ? "orders" : "purchase_receipts";
    if (!await tx.prepare(`SELECT id FROM ${table} WHERE company_id=? AND id=?`).bind(input.companyId, input.filters.sourceId).first()) throw new AuthError("来源单据不存在或不属于当前公司", 404, "settlement_payments_scope_not_found");
  }
  return billRevision;
}
/** Caller provides a repeatable-read transaction so totals and rows share one snapshot. */
export async function readSettlementPayments(tx: PostgresDatabase, input: SettlementPaymentsQuery, exporting = false): Promise<SettlementPaymentsList> {
  const billRevision = await checkScope(tx, input);
  const scope = settlementPaymentsReadScope(input);
  const sums = await tx.prepare(`SELECT e.currency,COUNT(*)::integer AS count,
    SUM(e.inflow)::numeric(38,2)::text AS inflow,SUM(e.outflow)::numeric(38,2)::text AS outflow,SUM(e.net_movement)::numeric(38,2)::text AS net_movement
    FROM (${scope.sql}) e GROUP BY e.currency ORDER BY e.currency`).bind(...scope.values).all<Row>();
  const summary: SettlementPaymentsSummary[] = sums.results.map(r => ({ currency: String(r.currency), count: Number(r.count), inflow: String(r.inflow), outflow: String(r.outflow), netMovement: String(r.net_movement), basis: "recorded_events_only" }));
  const total = summary.reduce((sum, r) => sum + r.count, 0);
  if (exporting && total > SETTLEMENT_PAYMENTS_EXPORT_LIMIT) throw new AuthError("收付款记录超过20,000条，请缩小日期或其他筛选范围；未生成截断文件", 413, "settlement_payments_export_limit");
  if (!exporting && input.page > Math.max(1, Math.ceil(total / input.pageSize))) throw new AuthError("页码超出筛选结果，请返回第一页", 400, "settlement_payments_page_out_of_range");
  const result = await tx.prepare(`SELECT ${PROJECTION} FROM (${scope.sql}) e ORDER BY e.business_date DESC,e.id DESC LIMIT ? OFFSET ?`)
    .bind(...scope.values, exporting ? SETTLEMENT_PAYMENTS_EXPORT_LIMIT : input.pageSize, exporting ? 0 : (input.page - 1) * input.pageSize).all<Row>();
  return { companyId: input.companyId, filters: input.filters, total, page: exporting ? 1 : input.page, pageSize: exporting ? SETTLEMENT_PAYMENTS_EXPORT_LIMIT : input.pageSize, summary, rows: result.results.map(mapRecord), ...(billRevision === undefined ? {} : { billRevision }), ...BASIS };
}
async function readPaymentDetail(tx: PostgresDatabase, input: SettlementPaymentsQuery): Promise<SettlementPaymentDetail> {
  const raw = await tx.prepare(`SELECT ${PROJECTION} FROM (${EVENTS}) e WHERE e.id=?`).bind(input.companyId, input.id!).first<Row>();
  if (!raw) throw new AuthError("收付款记录不存在或不属于当前公司", 404, "settlement_payment_not_found");
  const payment = mapRecord(raw);
  const related = await tx.prepare(`SELECT ${PROJECTION} FROM (${EVENTS}) e WHERE e.id IN (?,?) ORDER BY e.business_date,e.id`)
    .bind(input.companyId, payment.reversalOfId, payment.reversalId).all<Row>();
  return { companyId: input.companyId, payment, relatedEvents: related.results.map(mapRecord), ...BASIS };
}
export async function getSettlementPayments(db: PostgresDatabase, input: SettlementPaymentsQuery): Promise<SettlementPaymentsList | SettlementPaymentDetail> {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='30s'").run();
    return input.id ? readPaymentDetail(tx, input) : readSettlementPayments(tx, input);
  });
}
