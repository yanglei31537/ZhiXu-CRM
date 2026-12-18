import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { cashAccountLike, type CashAccountsQuery } from "./cash-accounts-input";
import { settlementSignedSql } from "./settlement-return-service";
import type { CashAccount, CashAccountsResponse } from "./cash-accounts-types";

type Row = Record<string, unknown>;
// Identical direction/sign semantics to AccountLedger. Credit allocations are NOT money events.
const net = `CASE b.direction WHEN 'receivable' THEN ${settlementSignedSql} ELSE -(${settlementSignedSql}) END`;
const isInflow = "((b.direction='receivable' AND p.event_type IN ('payment','reversal')) OR (b.direction='payable' AND p.event_type IN ('refund','refund_reversal')))";
const projection = `SELECT a.id,a.code,a.name,a.account_type,a.currency,a.status,a.created_at::text,u.display_name AS created_by,
  totals.recorded_inflow,totals.recorded_outflow,totals.recorded_net_movement,totals.event_count,totals.last_business_date
  FROM selected a JOIN users u ON u.id=a.created_by_user_id
  JOIN LATERAL (SELECT
    COALESCE(SUM(CASE WHEN ${isInflow} THEN (${net}) ELSE 0::numeric END),0)::numeric(38,2)::text AS recorded_inflow,
    COALESCE(SUM(CASE WHEN NOT ${isInflow} THEN -(${net}) ELSE 0::numeric END),0)::numeric(38,2)::text AS recorded_outflow,
    COALESCE(SUM(${net}),0)::numeric(38,2)::text AS recorded_net_movement,
    COUNT(*)::integer AS event_count,MAX(p.business_date)::text AS last_business_date
    FROM settlement_payments p JOIN settlement_bills b ON b.id=p.bill_id AND b.company_id=p.company_id
    WHERE p.account_id=a.id AND p.company_id=a.company_id
  ) totals ON true ORDER BY a.code,a.id`;
function mapAccount(row: Row): CashAccount {
  return { id: Number(row.id), code: String(row.code), name: String(row.name), accountType: row.account_type as CashAccount["accountType"],
    currency: row.currency as "CNY", status: row.status as CashAccount["status"], createdAt: String(row.created_at), createdBy: String(row.created_by),
    recordedInflow: String(row.recorded_inflow), recordedOutflow: String(row.recorded_outflow), recordedNetMovement: String(row.recorded_net_movement),
    eventCount: Number(row.event_count), lastBusinessDate: row.last_business_date == null ? null : String(row.last_business_date) };
}
export async function getCashAccounts(db: PostgresDatabase, query: CashAccountsQuery, permissions: readonly string[]): Promise<CashAccountsResponse> {
  if (!permissions.includes("finance.read")) throw new AuthError("没有查看资金账户的权限", 403, "permission_denied");
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='30s'").run();
    if (query.id !== null) {
      const row = await tx.prepare(`WITH selected AS MATERIALIZED (SELECT * FROM cash_accounts WHERE company_id=? AND id=?) ${projection}`)
        .bind(query.companyId, query.id).first<Row>();
      if (!row) throw new AuthError("资金账户不存在或不属于当前公司", 404, "cash_account_not_found");
      return { companyId: query.companyId, account: mapAccount(row), basis: "recorded_events_only" };
    }
    const where = "a.company_id=? AND (?='' OR a.code ILIKE ? ESCAPE E'\\\\' OR a.name ILIKE ? ESCAPE E'\\\\') AND (?='' OR a.account_type=?) AND (?='' OR a.status=?)";
    const values = [query.companyId, query.q, cashAccountLike(query.q), cashAccountLike(query.q), query.accountType, query.accountType, query.status, query.status];
    const count = await tx.prepare(`SELECT COUNT(*)::integer AS total FROM cash_accounts a WHERE ${where}`).bind(...values).first<{ total: number }>();
    // Paginate master records BEFORE aggregating: never fetch or sum all company accounts just to show one page.
    const rows = await tx.prepare(`WITH selected AS MATERIALIZED (SELECT a.* FROM cash_accounts a WHERE ${where} ORDER BY a.code,a.id LIMIT ? OFFSET ?) ${projection}`)
      .bind(...values, query.pageSize, (query.page - 1) * query.pageSize).all<Row>();
    return { companyId: query.companyId, accounts: rows.results.map(mapAccount), total: Number(count?.total ?? 0), page: query.page, pageSize: query.pageSize,
      filters: { q: query.q, accountType: query.accountType, status: query.status }, basis: "recorded_events_only" };
  });
}
