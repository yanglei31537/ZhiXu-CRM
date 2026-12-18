import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { assertLiveOrder } from "./order-history-policy";

type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
export type InvoiceBalance = {
  orderId: number; orderNumber: string; invoiceStatus: string; orderStatus: string; migrationMode: string;
  originalAmountIncludingTax: string; originalTaxAmount: string;
  returnedAmountIncludingTax: string; returnedTaxAmount: string;
  amountIncludingTax: string; taxAmount: string; amountExcludingTax: string; returnCount: number;
};

// SQL NUMERIC does the subtraction. Do not pass through the pg numeric->Number
// parser: tax pennies must be exactly those already posted on the return ledger.
export async function getInvoiceBalance(db: PostgresDatabase, companyId: number, orderId: number): Promise<InvoiceBalance> {
  const row = await db.prepare(`SELECT o.order_number,o.invoice_status,o.status,o.migration_mode,
    o.amount_including_tax::text AS original_amount,o.tax_amount::text AS original_tax,
    r.amount::text AS returned_amount,r.tax::text AS returned_tax,r.count,
    (o.amount_including_tax-r.amount)::text AS amount,(o.tax_amount-r.tax)::text AS tax,
    (o.amount_including_tax-r.amount-o.tax_amount+r.tax)::text AS net
    FROM orders o CROSS JOIN LATERAL (SELECT COALESCE(SUM(amount_including_tax),0) AS amount,
      COALESCE(SUM(tax_amount),0) AS tax,COUNT(*) AS count FROM inventory_returns
      WHERE company_id=o.company_id AND order_id=o.id AND kind='sales_return') r
    WHERE o.company_id=? AND o.id=?`).bind(companyId, orderId).first<Row>();
  if (!row) throw new AuthError("订单不存在或不属于当前公司", 404, "invoice_order_missing");
  if ([row.amount, row.tax, row.net].some(value => cents(String(value)) < BigInt(0))) {
    throw new AuthError("订单与已过账退货金额不一致，请先核对原成交和退货记录", 409, "invoice_return_balance_invalid");
  }
  return { orderId, orderNumber: String(row.order_number), invoiceStatus: String(row.invoice_status), orderStatus: String(row.status), migrationMode: String(row.migration_mode ?? "live"),
    originalAmountIncludingTax: decimal(cents(String(row.original_amount))), originalTaxAmount: decimal(cents(String(row.original_tax))),
    returnedAmountIncludingTax: decimal(cents(String(row.returned_amount))), returnedTaxAmount: decimal(cents(String(row.returned_tax))),
    amountIncludingTax: decimal(cents(String(row.amount))), taxAmount: decimal(cents(String(row.tax))), amountExcludingTax: decimal(cents(String(row.net))), returnCount: Number(row.count) };
}

export function invoiceMatchesBalance(invoice: Row, balance: InvoiceBalance) {
  return cents(String(invoice.amount_including_tax)) === cents(balance.amountIncludingTax)
    && cents(String(invoice.tax_amount)) === cents(balance.taxAmount);
}

export function assertInvoiceBalance(invoice: Row, balance: InvoiceBalance) {
  assertLiveOrder({ migration_mode: balance.migrationMode }, "重新开票");
  if (!["stored", "completed"].includes(balance.orderStatus)) {
    throw new AuthError("订单未确认入账或已取消，不能提交或手动确认开票；已发送平台的结果须保留并另行核对", 409, "invoice_order_not_confirmed");
  }
  if (!invoiceMatchesBalance(invoice, balance) || cents(balance.amountIncludingTax) <= BigInt(0)) {
    throw new AuthError(`订单退货后可开票含税金额为 ${balance.amountIncludingTax}，税额为 ${balance.taxAmount}；旧申请不能发送或确认开票，请先核对并重新申请`, 409, "invoice_return_amount_changed");
  }
}

// Called in the SAME transaction as a return credit, and again after an external
// result. Lock order before request/delivery, matching every invoice writer.
// This never calls a provider, creates a red invoice, or changes invoice amounts.
export async function reconcileReturnInvoices(tx: PostgresDatabase, input: { companyId: number; orderId: number; actor: Actor; returnId?: number; reason?: string }) {
  const { companyId, orderId, actor } = input;
  await tx.prepare("SELECT id FROM orders WHERE id=? AND company_id=? FOR UPDATE").bind(orderId, companyId).run();
  const balance = await getInvoiceBalance(tx, companyId, orderId);
  if (!balance.returnCount) return;
  const invoices = await tx.prepare(`SELECT *,amount_including_tax::text AS amount_including_tax,tax_amount::text AS tax_amount
    FROM invoice_requests WHERE company_id=? AND order_id=? AND status IN ('requested','issued') ORDER BY id FOR UPDATE`).bind(companyId, orderId).all<Row>();
  for (const invoice of invoices.results) {
    if (invoiceMatchesBalance(invoice, balance)) continue;
    const delivery = await tx.prepare("SELECT * FROM invoice_deliveries WHERE invoice_request_id=? AND company_id=? FOR UPDATE").bind(Number(invoice.id), companyId).first<Row>();
    const issued = String(invoice.status) === "issued";
    const active = delivery && !["failed", "cancelled"].includes(String(delivery.status));
    const handling = issued ? "invoice_red_review" : active ? "provider_reconciliation" : "cancel_unsubmitted";
    const reason = `销售退货后开票金额变化；${input.reason || "核对已过账退货与原开票快照"}`.slice(0, 500);
    const audit = await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
      VALUES (?,?,?,'invoice_return_review','invoice_request',?,?) RETURNING id`).bind(companyId, actor.id, actor.displayName, String(invoice.request_number), JSON.stringify({
      returnId: input.returnId ?? null, orderId, reason, handling, changedFields: ["amountIncludingTax", "taxAmount"],
      before: { amountIncludingTax: String(invoice.amount_including_tax), taxAmount: String(invoice.tax_amount) },
      after: { amountIncludingTax: balance.amountIncludingTax, taxAmount: balance.taxAmount }, automaticTaxOperation: false,
    })).first<{ id: number }>();
    if (!audit) throw new Error("退货开票核对审计写入失败");
    if (issued) {
      const task = await tx.prepare("SELECT id FROM invoice_reconciliations WHERE company_id=? AND order_id=? AND status='pending' FOR UPDATE").bind(companyId, orderId).first();
      if (!task) {
        const number = String(invoice.invoice_number ?? "").trim();
        if (!number) throw new AuthError("已开票记录缺少发票号码，请先核对原票后再退货", 409, "invoice_number_missing");
        await tx.prepare(`INSERT INTO invoice_reconciliations(id,company_id,order_id,original_invoice_request_id,correction_audit_id,correction_reason,old_invoice_number)
          VALUES (?,?,?,?,?,?,?)`).bind(`IR-${randomUUID()}`, companyId, orderId, Number(invoice.id), audit.id,
            `${reason}。核对平台是否需整票红冲或其他红字处理；当前系统仅记录已确认整票红冲，不自动开红票。`.slice(0, 500), number).run();
      }
      await tx.prepare("UPDATE orders SET invoice_status='reconciliation_required',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND invoice_status<>'reconciliation_required'").bind(orderId, companyId).run();
    } else if (active) {
      // An in-flight call must be allowed to record its actual response. It is
      // flagged now; finalizeAttempt performs this check again under order lock.
      await tx.prepare(`UPDATE invoice_deliveries SET status=CASE WHEN status='sending' THEN status ELSE 'reconciliation_required' END,
        last_error_safe=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`).bind(
        "订单已退货，原开票快照不可继续提交；平台是否已开票须人工核对，禁止重复发送或擅自取消。", Number(delivery.id), companyId).run();
    } else {
      await tx.prepare("UPDATE invoice_requests SET status='cancelled' WHERE id=? AND company_id=? AND status='requested'").bind(Number(invoice.id), companyId).run();
      await tx.prepare("UPDATE orders SET invoice_status='pending',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND invoice_status='requested'").bind(orderId, companyId).run();
    }
  }
}

export function cents(value: string): bigint {
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(value)) throw new Error("开票金额不是精确的两位小数");
  const negative = value.startsWith("-"), [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  return (BigInt(whole) * BigInt(100) + BigInt(fraction.padEnd(2, "0"))) * BigInt(negative ? -1 : 1);
}
function decimal(value: bigint) { const negative = value < BigInt(0); const absolute = negative ? -value : value; return `${negative ? "-" : ""}${absolute / BigInt(100)}.${String(absolute % BigInt(100)).padStart(2, "0")}`; }
