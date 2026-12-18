import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, enumValue, positiveInteger, requiredText } from "./enterprise-api-security";
import { purchaseRequestFingerprint } from "./purchasing-input";
import { settlementMoney } from "./settlement-input";
import { settlementSignedSql } from "./settlement-return-service";

type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };

export async function getOrderOpening(db: PostgresDatabase, companyId: number, orderId: number) {
  const order = await db.prepare("SELECT id,migration_mode,revision FROM orders WHERE company_id=? AND id=?")
    .bind(companyId, orderId).first<Row>();
  if (!order) throw new AuthError("订单不存在或不属于当前公司", 404, "order_not_found");
  const rows = await db.prepare(`SELECT x.*,x.outstanding_amount::text AS outstanding_amount,b.bill_number,b.status AS bill_status,
    (x.outstanding_amount-COALESCE((SELECT SUM(${settlementSignedSql}) FROM settlement_payments p WHERE p.bill_id=x.bill_id AND p.company_id=x.company_id),0))::text AS remaining_amount,
    u.display_name AS created_by,v.display_name AS voided_by FROM order_opening_balances x
    JOIN settlement_bills b ON b.id=x.bill_id AND b.company_id=x.company_id JOIN users u ON u.id=x.created_by_user_id
    LEFT JOIN users v ON v.id=x.voided_by_user_id WHERE x.company_id=? AND x.order_id=? ORDER BY x.id DESC`)
    .bind(companyId, orderId).all<Row>();
  return { orderId, migrationMode: String(order.migration_mode), revision: Number(order.revision), entries: rows.results.map(x => ({
    id: Number(x.id), billId: Number(x.bill_id), billNumber: String(x.bill_number), cutoffDate: String(x.cutoff_date),
    outstandingAmount: String(x.outstanding_amount), remainingAmount: String(x.remaining_amount), sourcePaymentStatus: String(x.original_payment_status),
    sourceReference: String(x.source_reference), reason: String(x.reason), status: String(x.status), createdBy: String(x.created_by),
    createdAt: String(x.created_at), voidReason: String(x.void_reason ?? ""), voidedBy: String(x.voided_by ?? ""), voidedAt: x.voided_at ? String(x.voided_at) : null,
  })) };
}

export async function mutateOrderOpening(db: PostgresDatabase, companyId: number, orderId: number, actor: Actor, payload: Row) {
  const action = enumValue(payload.action, ["initialize", "void"] as const, "期初操作");
  const requestId = requiredText(payload.requestId, "请求标识", 100);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new AuthError("请求标识格式无效", 400, "invalid_request_id");
  const revision = positiveInteger(payload.revision, "订单版本");
  const reason = requiredText(payload.reason, "核对原因", 500);
  if (reason.length < 4) throw new AuthError("核对原因至少4个字符", 400, "reason_too_short");
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "revision", "reason", ...(action === "initialize" ? ["cutoffDate", "outstandingAmount", "sourceReference"] : ["openingId"])]);
  const hash = purchaseRequestFingerprint({ ...payload, orderId });
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-settlement-ledger-v1'),?)").bind(companyId).run();
    const prior = await tx.prepare("SELECT * FROM order_opening_requests WHERE company_id=? AND request_id=?").bind(companyId, requestId).first<Row>();
    if (prior) {
      if (prior.request_hash !== hash || Number(prior.actor_user_id) !== actor.id) throw new AuthError("请求标识已用于其他操作", 409, "idempotency_conflict");
      return { ...(typeof prior.response_json === "string" ? JSON.parse(prior.response_json) : prior.response_json) as Row, replayed: true };
    }
    const active = await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR SHARE").bind(companyId).first();
    if (!active) throw new AuthError("公司不存在或已停用", 409, "company_inactive");
    const order = await tx.prepare(`SELECT o.*,o.amount_including_tax::text AS original_amount,c.name AS customer_name FROM orders o
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id WHERE o.id=? AND o.company_id=? FOR UPDATE OF o`)
      .bind(orderId, companyId).first<Row>();
    if (!order) throw new AuthError("订单不存在或不属于当前公司", 404, "order_not_found");
    if (Number(order.revision) !== revision) throw new AuthError("订单已变化，请刷新后重新核对", 409, "revision_conflict");
    let openingId: number;
    if (action === "initialize") {
      if (order.migration_mode !== "archive_only") throw new AuthError("只能从尚未承接往来的历史归档订单建立期初余额", 409, "opening_not_archived");
      if (!["stored", "completed"].includes(String(order.status))) throw new AuthError("待审核、异常或已取消的历史订单须先完成资料核对", 409, "opening_order_unconfirmed");
      const cutoffDate = requiredText(payload.cutoffDate, "期初截止日期", 10);
      if (!isStrictCalendarDate(cutoffDate) || cutoffDate < String(order.order_date) || cutoffDate > businessToday()) throw new AuthError("截止日期须在订单日期与今天之间", 400, "invalid_cutoff_date");
      const sourceReference = requiredText(payload.sourceReference, "对账依据", 200);
      let amount: string;
      try { amount = settlementMoney(payload.outstandingAmount); } catch (error) { throw new AuthError(error instanceof Error ? error.message : "余额无效", 400, "invalid_opening_amount"); }
      const valid = await tx.prepare("SELECT ?::numeric>0 AND ?::numeric<=?::numeric AS ok").bind(amount, amount, String(order.original_amount)).first<{ ok: boolean }>();
      if (!valid?.ok) throw new AuthError("期初未结金额须大于0且不得超过原单金额；零余额订单保留历史归档即可", 400, "invalid_opening_amount");
      const existing = await tx.prepare(`SELECT EXISTS(SELECT 1 FROM sales_shipments WHERE order_id=? AND company_id=?)
        OR EXISTS(SELECT 1 FROM settlement_bills WHERE order_id=? AND company_id=? AND status='open')
        OR EXISTS(SELECT 1 FROM invoice_requests WHERE order_id=? AND company_id=?) AS conflict`)
        .bind(orderId, companyId, orderId, companyId, orderId, companyId).first<{ conflict: boolean }>();
      if (existing?.conflict) throw new AuthError("该订单已有当前业务记录，请先核对，不能重复建立期初", 409, "opening_business_conflict");
      const number = `AR-OPEN-${randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`;
      const bill = await tx.prepare(`INSERT INTO settlement_bills(company_id,bill_number,direction,source_type,order_id,source_number,party_name,business_date,amount,notes,created_by_user_id)
        VALUES (?,?,'receivable','sales_order',?,?,?,?,?::numeric,?,?) RETURNING id`)
        .bind(companyId, number, orderId, String(order.order_number), String(order.customer_name), cutoffDate, amount,
          `期初未结余额，非历史收入重记；依据：${sourceReference}`, actor.id).first<{ id: number }>();
      if (!bill) throw new Error("期初账单创建失败");
      const opening = await tx.prepare(`INSERT INTO order_opening_balances(company_id,order_id,bill_id,cutoff_date,outstanding_amount,original_payment_status,source_reference,reason,created_by_user_id)
        VALUES (?,?,?,?,?::numeric,?,?,?,?) RETURNING id`).bind(companyId, orderId, bill.id, cutoffDate, amount, String(order.payment_status), sourceReference, reason, actor.id).first<{ id: number }>();
      if (!opening) throw new Error("期初快照创建失败");
      openingId = Number(opening.id);
      await tx.prepare("UPDATE orders SET migration_mode='opening_outstanding',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(orderId, companyId).run();
    } else {
      openingId = positiveInteger(payload.openingId, "期初记录");
      const opening = await tx.prepare(`SELECT x.*,b.status AS bill_status FROM order_opening_balances x
        JOIN settlement_bills b ON b.id=x.bill_id AND b.company_id=x.company_id
        WHERE x.id=? AND x.order_id=? AND x.company_id=? FOR UPDATE OF x,b`).bind(openingId, orderId, companyId).first<Row>();
      if (!opening || opening.status !== "active" || opening.bill_status !== "open" || order.migration_mode !== "opening_outstanding") throw new AuthError("期初记录不存在或已撤销", 409, "opening_not_active");
      const balance = await tx.prepare(`SELECT COALESCE(SUM(${settlementSignedSql}),0)=0 AS zero FROM settlement_payments p WHERE p.bill_id=? AND p.company_id=?`)
        .bind(Number(opening.bill_id), companyId).first<{ zero: boolean }>();
      if (!balance?.zero) throw new AuthError("已有未冲销的收付款记录，请先按真实情况冲销，再更正期初；不得抹去资金记录", 409, "opening_has_payment");
      await tx.prepare("UPDATE settlement_bills SET status='cancelled',cancel_reason=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(reason, Number(opening.bill_id), companyId).run();
      await tx.prepare("UPDATE order_opening_balances SET status='void',void_reason=?,voided_by_user_id=?,voided_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(reason, actor.id, openingId, companyId).run();
      await tx.prepare("UPDATE orders SET migration_mode='archive_only',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(orderId, companyId).run();
    }
    await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
      VALUES (?,?,?,?, 'order',?,?)`).bind(companyId, actor.id, actor.displayName, `opening_${action}`, String(orderId),
        JSON.stringify({ openingId, reason, beforeMode: order.migration_mode, cashReplayed: false, stockReplayed: false })).run();
    const response = { ...await getOrderOpening(tx, companyId, orderId), replayed: false };
    await tx.prepare("INSERT INTO order_opening_requests(company_id,request_id,request_hash,actor_user_id,response_json) VALUES (?,?,?,?,?::jsonb)")
      .bind(companyId, requestId, hash, actor.id, JSON.stringify(response)).run();
    return response;
  });
}
