import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { settlementMoney } from "./settlement-input";

type ModuleBillInput = {
  recordId: number;
  number: string;
  partyName: string;
  direction: "receivable" | "payable";
  businessDate: string;
  dueDate: string | null;
  amount: string;
};

// Called only by the authorized module approval transaction. The public bill
// creation endpoint intentionally does not accept this source.
export async function createModuleBill(tx: PostgresDatabase, companyId: number, actorId: number, input: ModuleBillInput): Promise<{ id: number; billNumber: string }> {
  const recordId = positiveInteger(input.recordId, "自定义功能记录");
  const sourceNumber = requiredText(input.number, "记录编号", 120);
  const party = requiredText(input.partyName, "往来方", 200);
  const { businessDate, direction } = input;
  const dueDate = input.dueDate || null;
  if (!["receivable", "payable"].includes(direction) || !isStrictCalendarDate(businessDate) || businessDate > businessToday()
    || (dueDate && (!isStrictCalendarDate(dueDate) || dueDate < businessDate))) {
    throw new AuthError("请核对往来方向、业务日期与到期日", 400, "invalid_module_bill");
  }
  let amount: string;
  try {
    amount = settlementMoney(input.amount.replace(/(\.\d{2})0{1,2}$/, "$1"));
  } catch {
    throw new AuthError("应收应付金额必须大于零且精确到分", 400, "invalid_module_amount");
  }
  const billNumber = (direction === "receivable" ? "AR-M-" : "AP-M-") + recordId;
  const bill = await tx.prepare(`INSERT INTO settlement_bills
    (company_id,bill_number,direction,source_type,module_record_id,source_number,party_name,business_date,due_date,amount,created_by_user_id)
    SELECT r.company_id,?,r.mode,'module_record',r.id,?,?,r.business_date,r.due_date,r.amount,?
    FROM custom_module_records r
    WHERE r.company_id=? AND r.id=? AND r.status='posted' AND r.mode=? AND r.amount=?::numeric
      AND r.business_date=?::date AND r.due_date IS NOT DISTINCT FROM ?::date
      AND r.party_name=? AND r.approved_by_user_id=?
    ON CONFLICT (company_id,module_record_id) WHERE module_record_id IS NOT NULL DO NOTHING
    RETURNING id`).bind(billNumber, sourceNumber, party, actorId, companyId, recordId, direction, amount, businessDate, dueDate, party, actorId).first<{ id: number }>();
  if (!bill) throw new AuthError("此记录已生成账单或与审核内容不一致，请刷新核对", 409, "module_bill_conflict");

  await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    SELECT ?,id,display_name,'create_bill','settlement_bill',?,? FROM users WHERE id=?`)
    .bind(companyId, String(bill.id), safeAuditJson({ direction, sourceType: "module_record", sourceId: recordId, amount, businessDate, actualBankOperation: false }), actorId).run();
  return { id: bill.id, billNumber };
}
