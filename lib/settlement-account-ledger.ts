import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { isStrictCalendarDate } from "./business-date";
import { positiveInteger } from "./enterprise-api-security";
import { csvCell } from "./csv";
import { settlementSignedSql } from "./settlement-return-service";
import { accountLedgerEventLabel, type AccountLedgerRow, type AccountLedgerPayload } from "./settlement-account-ledger-model";

export const ACCOUNT_LEDGER_EXPORT_LIMIT = 20_000;
const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
export type AccountLedgerInput = { companyId: number; accountId: number; dateFrom: string; dateTo: string; page: number; pageSize: number };
type Row = Record<string, unknown>;

export function parseAccountLedgerInput(params: URLSearchParams, exporting = false): AccountLedgerInput {
  const keys = new Set(["companyId", "accountId", "dateFrom", "dateTo", ...(exporting ? [] : ["page", "pageSize"])]);
  for (const key of params.keys()) if (!keys.has(key) || params.getAll(key).length !== 1) throw new AuthError("资金流水包含不支持或重复的查询参数", 400, "account_ledger_query_invalid");
  const companyId = positiveInteger(params.get("companyId"), "公司"), accountId = positiveInteger(params.get("accountId"), "资金账户");
  const dateFrom = params.get("dateFrom") || "", dateTo = params.get("dateTo") || "";
  if ((dateFrom && !isStrictCalendarDate(dateFrom)) || (dateTo && !isStrictCalendarDate(dateTo)) || (dateFrom && dateTo && dateFrom > dateTo)) throw new AuthError("日期范围无效，开始日期不能晚于结束日期", 400, "account_ledger_dates_invalid");
  const page = params.has("page") ? positiveInteger(params.get("page"), "页码") : 1;
  const pageSize = params.has("pageSize") ? positiveInteger(params.get("pageSize"), "每页条数") : 20;
  if (page > 1_000_000 || ![20, 50, 100].includes(pageSize)) throw new AuthError("页码或每页条数无效", 400, "account_ledger_page_invalid");
  return { companyId, accountId, dateFrom, dateTo, page, pageSize };
}

// Same signed payment semantics as bill/account summaries. Credit notes are deliberately absent.
const netSql = `CASE b.direction WHEN 'receivable' THEN ${settlementSignedSql} ELSE -(${settlementSignedSql}) END`;
const incomeCategory = "((b.direction='receivable' AND p.event_type IN ('payment','reversal')) OR (b.direction='payable' AND p.event_type IN ('refund','refund_reversal')))";
const events = `SELECT p.*,b.bill_number,b.direction,b.source_type,COALESCE(b.order_id,b.purchase_receipt_id,b.module_record_id) AS source_id,b.source_number,b.party_name,
  r.inventory_document_id AS source_inventory_document_id,u.display_name AS created_by,
  (${netSql}) AS net_movement,CASE WHEN ${incomeCategory} THEN (${netSql}) ELSE 0::numeric END AS inflow,
  CASE WHEN NOT ${incomeCategory} THEN -(${netSql}) ELSE 0::numeric END AS outflow
  FROM settlement_payments p JOIN settlement_bills b ON b.id=p.bill_id AND b.company_id=p.company_id
  JOIN cash_accounts a ON a.id=p.account_id AND a.company_id=p.company_id
  JOIN users u ON u.id=p.created_by_user_id
  LEFT JOIN purchase_receipts r ON b.source_type='purchase_receipt' AND r.id=b.purchase_receipt_id AND r.company_id=b.company_id
  WHERE p.company_id=? AND p.account_id=?`;
const interval = "(?='' OR business_date>=NULLIF(?,'')::date) AND (?='' OR business_date<=NULLIF(?,'')::date)";
const periodArgs = (i: AccountLedgerInput) => [i.dateFrom, i.dateFrom, i.dateTo, i.dateTo];

async function readLedger(tx: PostgresDatabase, input: AccountLedgerInput, exporting: boolean): Promise<AccountLedgerPayload> {
  const account = await tx.prepare("SELECT id,code,name,account_type,currency,status FROM cash_accounts WHERE company_id=? AND id=?")
    .bind(input.companyId, input.accountId).first<Row>();
  if (!account) throw new AuthError("资金账户不存在或不属于当前公司", 404, "account_ledger_not_found");
  const sums = await tx.prepare(`WITH events AS (${events}), sums AS (SELECT
    COALESCE(SUM(net_movement) FILTER (WHERE ?<>'' AND business_date<NULLIF(?,'')::date),0)::numeric AS opening,
    COALESCE(SUM(inflow) FILTER (WHERE ${interval}),0)::numeric AS inflow,
    COALESCE(SUM(outflow) FILTER (WHERE ${interval}),0)::numeric AS outflow,
    COUNT(*) FILTER (WHERE ${interval})::integer AS total FROM events)
    SELECT opening::numeric(38,2)::text AS opening_balance,inflow::numeric(38,2)::text AS inflow,outflow::numeric(38,2)::text AS outflow,
      (inflow-outflow)::numeric(38,2)::text AS net_movement,(opening+inflow-outflow)::numeric(38,2)::text AS closing_balance,total FROM sums`)
    .bind(input.companyId, input.accountId, input.dateFrom, input.dateFrom, ...periodArgs(input), ...periodArgs(input), ...periodArgs(input)).first<Row>();
  const total = Number(sums?.total ?? 0);
  if (exporting && total > ACCOUNT_LEDGER_EXPORT_LIMIT) throw new AuthError("流水超过20,000条，请缩小日期范围分段导出；未生成截断文件", 413, "account_ledger_export_limit");
  if (!exporting && input.page > Math.max(1, Math.ceil(total / input.pageSize))) throw new AuthError("页码超出当前范围，请返回第一页重新查询", 400, "account_ledger_page_out_of_range");
  const rows = await tx.prepare(`WITH events AS (${events}), ordered AS (
    SELECT events.*,?::numeric+SUM(net_movement) OVER (ORDER BY business_date,id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS recorded_balance
    FROM events WHERE ${interval})
    SELECT ordered.*,business_date::text AS day,created_at::text AS timestamp,amount::text AS amount,
      inflow::numeric(38,2)::text AS inflow_text,outflow::numeric(38,2)::text AS outflow_text,
      net_movement::numeric(38,2)::text AS net_text,recorded_balance::numeric(38,2)::text AS balance_text,
      EXISTS(SELECT 1 FROM settlement_payments x WHERE x.company_id=ordered.company_id AND x.reversal_of_id=ordered.id) AS reversed
    FROM ordered ORDER BY business_date,id LIMIT ? OFFSET ?`)
    .bind(input.companyId, input.accountId, String(sums?.opening_balance ?? "0.00"), ...periodArgs(input), exporting ? ACCOUNT_LEDGER_EXPORT_LIMIT : input.pageSize, exporting ? 0 : (input.page - 1) * input.pageSize).all<Row>();
  return {
    account: { id: Number(account.id), code: String(account.code), name: String(account.name), accountType: account.account_type as "cash" | "bank", currency: String(account.currency), status: String(account.status) },
    filters: { dateFrom: input.dateFrom, dateTo: input.dateTo }, total, page: exporting ? 1 : input.page, pageSize: exporting ? ACCOUNT_LEDGER_EXPORT_LIMIT : input.pageSize,
    summary: { openingBalance: String(sums?.opening_balance ?? "0.00"), inflow: String(sums?.inflow ?? "0.00"), outflow: String(sums?.outflow ?? "0.00"), netMovement: String(sums?.net_movement ?? "0.00"), closingBalance: String(sums?.closing_balance ?? "0.00"), basis: "recorded_events_only" },
    rows: rows.results.map(r => ({ id: Number(r.id), businessDate: String(r.day), eventType: r.event_type as AccountLedgerRow["eventType"], billId: Number(r.bill_id), billNumber: String(r.bill_number), direction: r.direction as AccountLedgerRow["direction"], sourceType: r.source_type as AccountLedgerRow["sourceType"], sourceId: Number(r.source_id), sourceInventoryDocumentId: r.source_inventory_document_id == null ? null : Number(r.source_inventory_document_id), sourceNumber: String(r.source_number), partyName: String(r.party_name), amount: String(r.amount), inflow: String(r.inflow_text), outflow: String(r.outflow_text), netMovement: String(r.net_text), recordedBalance: String(r.balance_text), reversalOfId: r.reversal_of_id == null ? null : Number(r.reversal_of_id), reversed: r.reversed === true, reference: String(r.reference ?? ""), notes: String(r.notes ?? ""), reason: String(r.reason ?? ""), createdBy: String(r.created_by), createdAt: String(r.timestamp) })),
  };
}

export async function getAccountLedger(db: PostgresDatabase, input: AccountLedgerInput) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='30s'").run();
    return readLedger(tx, input, false);
  });
}

export async function exportAccountLedger(db: PostgresDatabase, input: AccountLedgerInput, actor: { id: number; displayName: string }) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").run();
    await tx.prepare("SET LOCAL statement_timeout='30s'").run();
    const result = await readLedger(tx, input, true), { account, summary } = result;
    const heading = ["记录类别", "账户编码", "账户名称", "币种", "筛选开始日期", "筛选结束日期", "业务日期", "流水ID", "登记类型", "账单号", "来源单号", "往来方", "登记收入(冲销为负)", "登记支出(冲销为负)", "登记净变动", "系统登记余额(非银行余额)", "冲销原流水ID", "当前已被冲销(可能区间外)", "参考号", "备注", "原因", "操作人", "登记时间", "说明"];
    const chunks = [`\uFEFF${heading.map(csvCell).join(",")}\r\n`]; let bytes = Buffer.byteLength(chunks[0]);
    const add = (type: string, values: string[]) => {
      const row = [type, account.code, account.name, account.currency, input.dateFrom, input.dateTo, ...values];
      const line = row.map(csvCell).join(",") + "\r\n"; bytes += Buffer.byteLength(line);
      if (bytes > MAX_EXPORT_BYTES) throw new AuthError("流水导出超过8MiB，请缩小日期范围分段导出；未生成截断文件", 413, "account_ledger_export_size_limit");
      chunks.push(line);
    };
    const summaryRow = (label: string, balance: string, inflow = "", outflow = "", net = "") => add(label, ["", "", "", "", "", "", inflow, outflow, net, balance, "", "", "", "", "", "", "", "仅系统收付事件累计，未登记期初资金，不是实时银行余额；冲销不是新的银行收付"]);
    summaryRow("期前系统登记余额", summary.openingBalance);
    for (const row of result.rows) add("流水", [row.businessDate, String(row.id), accountLedgerEventLabel(row), row.billNumber, row.sourceNumber, row.partyName, row.inflow, row.outflow, row.netMovement, row.recordedBalance, row.reversalOfId == null ? "" : String(row.reversalOfId), row.reversed ? "是" : "否", row.reference, row.notes, row.reason, row.createdBy, row.createdAt, ""]);
    summaryRow("期间合计及期末系统登记余额", summary.closingBalance, summary.inflow, summary.outflow, summary.netMovement);
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'export','cash_account',?,?)")
      .bind(input.companyId, actor.id, actor.displayName, String(input.accountId), JSON.stringify({ report: "account_ledger", filters: result.filters, rowCount: result.total, bytes, currency: account.currency, dateBasis: "payment_business_date", completeMatch: true, balanceBasis: "recorded_events_only" })).run();
    return { csv: chunks.join(""), rowCount: result.total, filename: `资金账户流水_${account.id}_${input.dateFrom || "全部"}_${input.dateTo || "全部"}.csv` };
  });
}
