import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { safeAuditJson } from "./enterprise-api-security";
import { reconcileReturnInvoices } from "./invoice-return-service";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type ReturnCreditInput = {
  companyId: number; actor: { id: number; displayName: string }; returnId: number;
  kind: "sales_return" | "purchase_return"; orderId?: number; purchaseReceiptId?: number;
  amountIncludingTax: string; businessDate: string; reason: string;
};

export const settlementSignedSql = "CASE WHEN p.event_type IN ('payment','refund_reversal') THEN p.amount ELSE -p.amount END";
export const settlementPaidSql = `(SELECT COALESCE(SUM(${settlementSignedSql}),0) FROM settlement_payments p WHERE p.bill_id=b.id AND p.company_id=b.company_id)`;
export const settlementCreditSql = "(SELECT COALESCE(SUM(ca.amount),0) FROM settlement_credit_allocations ca WHERE ca.bill_id=b.id AND ca.company_id=b.company_id)";

// Call only inside the inventory return transaction, after acquiring inventory ->
// settlement company locks. Credit creation failure must roll back stock too.
export async function applyReturnCredit(tx: Db, input: ReturnCreditInput) {
  const { companyId, actor, returnId, kind, businessDate, reason } = input;
  const amount = input.amountIncludingTax;
  if (!/^\d{1,18}\.\d{2}$/.test(amount)) throw new AuthError("退货金额格式无效", 400, "return_credit_amount_invalid");
  const column = kind === "sales_return" ? "order_id" : "purchase_receipt_id";
  const sourceId = Number(kind === "sales_return" ? input.orderId : input.purchaseReceiptId);
  if (!Number.isSafeInteger(sourceId) || sourceId < 1) throw new AuthError("退货缺少结算来源", 409, "return_credit_source_invalid");
  await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-settlement-ledger-v1'),?)").bind(companyId).run();
  const existing = await getReturnCreditSummary(tx, companyId, returnId);
  if (existing) return existing;
  if (kind === "sales_return") {
    const legacy = await tx.prepare(`SELECT payment_status IN ('paid','partial') AND NOT EXISTS
      (SELECT 1 FROM settlement_bills WHERE company_id=? AND order_id=?) AS migration_required FROM orders WHERE id=? AND company_id=?`)
      .bind(companyId, sourceId, sourceId, companyId).first<{ migration_required: boolean }>();
    if (legacy?.migration_required) throw new AuthError("该历史订单尚未迁移原收款账本，请先核对期初往来，不能用退货覆盖原收款事实", 409, "legacy_opening_migration_required");
  }
  const latest = await tx.prepare(`SELECT MAX(day)::text AS day FROM (
    SELECT business_date AS day FROM settlement_bills WHERE company_id=? AND ${column}=?
    UNION ALL SELECT p.business_date FROM settlement_payments p JOIN settlement_bills b ON b.id=p.bill_id AND b.company_id=p.company_id WHERE b.company_id=? AND b.${column}=?
    UNION ALL SELECT business_date FROM settlement_return_credits WHERE company_id=? AND ${column}=?
  ) dates`).bind(companyId, sourceId, companyId, sourceId, companyId, sourceId).first<{ day: string | null }>();
  if (latest?.day && businessDate < latest.day) throw new AuthError(`退货日期不能早于该来源最新往来登记日期 ${latest.day}，请先核对业务日期`, 409, "return_before_settlement");
  const number = `RC-${businessDate.replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`;
  const inserted = await tx.prepare(`INSERT INTO settlement_return_credits(company_id,credit_number,return_id,kind,order_id,purchase_receipt_id,business_date,amount,reason,created_by_user_id)
    VALUES (?,?,?,?,?,?,?,?::numeric,?,?) RETURNING id`).bind(companyId, number, returnId, kind,
    kind === "sales_return" ? sourceId : null, kind === "purchase_return" ? sourceId : null, businessDate, amount, reason, actor.id).first<{ id: number }>();
  if (!inserted) throw new Error("退货贷项创建失败");
  let remaining = cents(amount);
  const bills = await tx.prepare(`SELECT b.id,(b.amount-${settlementCreditSql})::text AS uncredited FROM settlement_bills b
    WHERE b.company_id=? AND b.${column}=? AND b.status='open' ORDER BY b.business_date,b.id FOR UPDATE OF b`).bind(companyId, sourceId).all<Row>();
  for (const bill of bills.results) {
    if (remaining === BigInt(0)) break;
    const uncredited = cents(String(bill.uncredited)), portion = remaining < uncredited ? remaining : uncredited;
    if (portion <= BigInt(0)) continue;
    await tx.prepare("INSERT INTO settlement_credit_allocations(company_id,credit_id,bill_id,amount) VALUES (?,?,?,?::numeric)")
      .bind(companyId, inserted.id, Number(bill.id), decimal(portion)).run();
    await tx.prepare("UPDATE settlement_bills SET revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(Number(bill.id), companyId).run();
    remaining -= portion;
  }
  if (kind === "sales_return") {
    await syncOrderPaymentStatus(tx, companyId, Number(sourceId));
    await reconcileReturnInvoices(tx, { companyId, orderId: sourceId, actor, returnId, reason });
  }
  await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
    .bind(companyId, actor.id, actor.displayName, "return_credit", "settlement_return_credit", String(inserted.id),
      safeAuditJson({ returnId, kind, sourceId, amount, appliedAmount: decimal(cents(amount) - remaining), unallocatedAmount: decimal(remaining), businessDate, reason, actualBankOperation: false })).run();
  const summary = await getReturnCreditSummary(tx, companyId, returnId);
  if (!summary) throw new Error("退货贷项读取失败");
  return summary;
}

export async function getReturnCreditSummary(db: Db, companyId: number, returnId: number) {
  const row = await db.prepare(`SELECT c.id,c.credit_number,c.amount::text AS amount,
    COALESCE((SELECT SUM(a.amount) FROM settlement_credit_allocations a WHERE a.credit_id=c.id AND a.company_id=c.company_id),0)::text AS applied,
    COALESCE((SELECT SUM(GREATEST(${settlementPaidSql}-(b.amount-${settlementCreditSql}),0)) FROM settlement_bills b
      WHERE b.company_id=c.company_id AND b.status='open' AND EXISTS(SELECT 1 FROM settlement_credit_allocations a WHERE a.credit_id=c.id AND a.bill_id=b.id AND a.company_id=c.company_id)),0)::text AS refund_due
    FROM settlement_return_credits c WHERE c.company_id=? AND c.return_id=?`).bind(companyId, returnId).first<Row>();
  if (!row) return null;
  return { creditId: Number(row.id), creditNumber: String(row.credit_number), amount: String(row.amount), appliedAmount: String(row.applied),
    unallocatedAmount: decimal(cents(String(row.amount)) - cents(String(row.applied))), refundDueAmount: String(row.refund_due) };
}

export async function syncOrderPaymentStatus(tx: Db, companyId: number, orderId: number) {
  // Legacy status is only synchronized once a real ledger/return exists. A full
  // return with no cash is not labelled "collected"; the settlement shows zero due.
  await tx.prepare(`UPDATE orders SET payment_status=CASE WHEN totals.paid=0 THEN 'unpaid'
      WHEN totals.paid>=orders.amount_including_tax-totals.credited THEN 'paid' ELSE 'partial' END,
    revision=revision+1,updated_at=CURRENT_TIMESTAMP FROM (SELECT
      COALESCE((SELECT SUM(${settlementSignedSql}) FROM settlement_payments p JOIN settlement_bills b ON b.id=p.bill_id AND b.company_id=p.company_id
        WHERE b.company_id=? AND b.order_id=? AND b.status='open'),0) AS paid,
      COALESCE((SELECT SUM(amount) FROM settlement_return_credits WHERE company_id=? AND order_id=?),0) AS credited) totals
    WHERE orders.id=? AND orders.company_id=? AND orders.migration_mode='live'`).bind(companyId, orderId, companyId, orderId, orderId, companyId).run();
}

function cents(amount: string) { const [whole, fraction = ""] = amount.split("."); return BigInt(whole) * BigInt(100) + BigInt(fraction.padEnd(2, "0")); }
function decimal(value: bigint) { return `${value / BigInt(100)}.${String(value % BigInt(100)).padStart(2, "0")}`; }
