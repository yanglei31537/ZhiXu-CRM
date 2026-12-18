import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { csvCell } from "./csv";
import { accountLedgerEventLabel } from "./settlement-account-ledger-model";
import { readSettlementPayments } from "./settlement-payments-service";
import type { SettlementPaymentsList, SettlementPaymentsQuery } from "./settlement-payments-types";

export const SETTLEMENT_PAYMENTS_EXPORT_MAX_BYTES = 8 * 1024 * 1024;
const HEADINGS = ["记录类别", "币种", "流水ID", "业务日期", "登记类型", "现金类别", "原账单方向", "账单ID", "账单号", "来源类型", "来源ID", "来源单号", "往来方", "账户ID", "账户编码", "账户名称(当前)", "账户状态(当前)", "登记金额", "登记收入(冲销为负)", "登记支出(冲销为负)", "净发生额(非余额)", "冲销原流水ID", "冲销记录ID", "当前已被冲销(可能区间外)", "参考号", "备注", "原因", "操作人(当前名称)", "登记时间", "匹配记录数", "说明"];
export function renderSettlementPaymentsCsv(data: SettlementPaymentsList): string {
  const chunks = [`\uFEFF${HEADINGS.map(csvCell).join(",")}\r\n`]; let bytes = Buffer.byteLength(chunks[0]);
  const add = (cells: (string | number | null)[]) => {
    const line = cells.map(value => csvCell(value == null ? "" : String(value))).join(",") + "\r\n";
    bytes += Buffer.byteLength(line);
    if (bytes > SETTLEMENT_PAYMENTS_EXPORT_MAX_BYTES) throw new AuthError("收付款记录导出超过8MiB，请缩小筛选范围；未生成截断文件", 413, "settlement_payments_export_size_limit");
    chunks.push(line);
  };
  for (const row of data.rows) add(["收付款记录", row.currency, row.id, row.businessDate, accountLedgerEventLabel(row), row.cashDirection === "inflow" ? "收入(冲销为负)" : "支出(冲销为负)", row.direction === "receivable" ? "应收" : "应付", row.billId, row.billNumber, row.sourceType, row.sourceId, row.sourceNumber, row.partyName, row.accountId, row.accountCode, row.accountName, row.accountStatus, row.amount, row.inflow, row.outflow, row.netMovement, row.reversalOfId, row.reversalId, row.reversed ? "是" : "否", row.reference, row.notes, row.reason, row.createdBy, row.createdAt, "", "按收付款业务日期筛选；不含退货信用抵扣，不代表银行执行或银行余额"]);
  for (const summary of data.summary) {
    const cells = Array<string | number | null>(HEADINGS.length).fill("");
    cells[0] = "同币种期间发生额合计"; cells[1] = summary.currency;
    cells[18] = summary.inflow; cells[19] = summary.outflow; cells[20] = summary.netMovement; cells[29] = summary.count;
    cells[30] = "仅系统登记现金事件；不同币种分别汇总，未折汇；冲销不是新增银行收付，不含期初资金余额";
    add(cells);
  }
  return chunks.join("");
}
export async function exportSettlementPayments(db: PostgresDatabase, input: SettlementPaymentsQuery, actor: { id: number; displayName: string }) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").run();
    await tx.prepare("SET LOCAL statement_timeout='30s'").run();
    const data = await readSettlementPayments(tx, input, true);
    const csv = renderSettlementPaymentsCsv(data), bytes = Buffer.byteLength(csv);
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'export','settlement_payment_report',?,?)")
      .bind(input.companyId, actor.id, actor.displayName, String(input.companyId), JSON.stringify({ report: "settlement_payments", filters: input.filters, rowCount: data.total, summaryCount: data.summary.length, currencies: data.summary.map(r => r.currency), bytes, dateBasis: "payment_business_date", amountBasis: "recorded_events_only", completeMatch: true, actualBankOperation: false })).run();
    return { csv, rowCount: data.total, summaryCount: data.summary.length, filename: `收付款记录_${input.companyId}_${input.filters.dateFrom || "全部"}_${input.filters.dateTo || "全部"}.csv` };
  });
}
