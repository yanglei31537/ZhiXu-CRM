import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError, isCompanyRole, permissionsForMembership } from "./auth";
import { businessToday } from "./business-date";
import { safeAuditJson } from "./enterprise-api-security";
import { assessCredit, type CreditChannel, type CreditPolicy, type Exposure } from "./order-check-model";
import { settlementCreditSql, settlementPaidSql } from "./settlement-return-service";

export type CreditScope = {
  companyId: number; customerId: number; actorId: number; amount: string;
  channel: CreditChannel; quotationId?: number | null; quotationRevision?: number | null;
};
export const canDecideCredit = (permissions: readonly string[]) =>
  permissions.includes("finance.read") && permissions.includes("finance.correct");
export type CreditRisk = ReturnType<typeof assessCredit>;

export async function creditMember(db: Db, companyId: number, id: number, lock: boolean) {
  const member = await db.prepare(`SELECT m.role,m.access_policy,u.display_name FROM company_members m
    JOIN users u ON u.id=m.user_id JOIN companies c ON c.id=m.company_id
    WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND u.status='active'
      AND c.status='active' AND u.must_change_password=0 ${lock ? "FOR SHARE OF m,u,c" : ""}`)
    .bind(companyId,id).first<{ role: string; access_policy: unknown; display_name: string }>();
  if (!member || !isCompanyRole(member.role)) return null;
  return { id, displayName: member.display_name, permissions: permissionsForMembership(member.role,member.access_policy) };
}

export async function creditAudit(db: Db, companyId: number, actor: { id: number; displayName: string },
  action: string, id: number, detail: Record<string, unknown>) {
  // Audit readers need not have finance permission. Policy amounts and reasons
  // live in the version/decision records, accessible only through the finance view.
  await db.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
    .bind(companyId,actor.id,actor.displayName,action,action === "credit_policy" ? "order_credit_policy" : "order_credit_request",
      String(id),safeAuditJson(detail)).run();
}

export async function customerCreditPolicy(db: Db, companyId: number, customerId: number, lock: "read" | "share" | "edit") {
  // Configuration and merges take the exclusive customer lock. Acquire this
  // before the ledger lock, even for a customer with no policy row yet.
  const customer = await db.prepare(`SELECT c.id
    FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
    WHERE c.company_id=? AND c.id=? AND c.status!='archived' AND g.status!='archived'
    ${lock === "read" ? "" : lock === "edit" ? "FOR UPDATE OF c" : "FOR SHARE OF c"}`)
    .bind(companyId,customerId).first();
  if (!customer) throw new AuthError("客户不存在、已归档或不属于当前公司",409,"credit_customer_invalid");
  // A lock wait may have spanned a policy edit. Read its newly committed
  // revision in a fresh statement, not in the pre-wait join snapshot.
  return await db.prepare(`SELECT enabled,revision,limit_amount::text AS "limit",grace_days AS "graceDays"
    FROM order_credit_policies WHERE company_id=? AND customer_id=?`).bind(companyId,customerId).first<CreditPolicy>()
    ?? {enabled:false,revision:0,limit:null,graceDays:null};
}

export async function lockCreditLedger(db: Db, companyId: number) {
  await db.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-settlement-ledger-v1'),?)").bind(companyId).run();
}

export async function customerCreditRisk(db: Db, scope: CreditScope, policy: CreditPolicy, excludeOrderIds: number[] = []) {
  const { companyId, customerId, amount } = scope;
  const today = businessToday();
  const merges = await db.prepare("SELECT to_regclass('public.customer_merges') IS NOT NULL AS ready").first<{ ready: boolean }>();
  const parties = merges?.ready ? "UNION ALL SELECT source_id FROM customer_merges WHERE company_id=? AND master_id=? AND undone_at IS NULL" : "";
  // Deduct confirmed net principal (before cash) from the order remainder.
  // Cash only reduces the associated receivable. An opening balance carries
  // its outstanding bill alone, never the full historical sale.
  const row = await db.prepare(`WITH parties AS (SELECT ?::integer AS id ${parties}),
    sales AS MATERIALIZED (
      SELECT o.company_id,o.id,o.migration_mode,o.amount_including_tax,o.payment_status
      FROM orders o WHERE o.company_id=? AND o.customer_id IN (SELECT id FROM parties)
        AND o.migration_mode IN ('live','opening_outstanding') AND o.status IN ('stored','completed') AND o.id<>ALL(?::integer[])
    ), bills AS MATERIALIZED (
      SELECT b.order_id,b.due_date,b.amount-${settlementCreditSql} AS net,${settlementPaidSql} AS paid
      FROM settlement_bills b JOIN sales s ON s.company_id=b.company_id AND s.id=b.order_id
      WHERE b.direction='receivable' AND b.status='open'
    ), confirmed AS (
      SELECT order_id,SUM(net) AS principal,SUM(GREATEST(net-paid,0)) AS ar,
        SUM(GREATEST(net-paid,0)) FILTER (WHERE due_date<?::date) AS overdue,
        MAX(GREATEST(?::date-due_date,0)) FILTER (WHERE net>paid AND due_date IS NOT NULL) AS days
      FROM bills GROUP BY order_id
    ), returns AS (
      SELECT c.order_id,SUM(c.amount) AS returned FROM settlement_return_credits c
      JOIN sales s ON s.company_id=c.company_id AND s.id=c.order_id GROUP BY c.order_id
    )
    SELECT COALESCE(SUM(ar),0)::numeric(38,2)::text AS receivable,
      COALESCE(SUM(GREATEST(s.amount_including_tax-COALESCE(returned,0)-COALESCE(principal,0),0))
        FILTER (WHERE s.migration_mode='live' AND NOT (s.payment_status='paid' AND b.order_id IS NULL)),0)::numeric(38,2)::text AS commitment,
      COALESCE(SUM(overdue),0)::numeric(38,2)::text AS overdue,
      COALESCE(MAX(days),0)::integer AS "overdueDays",
      COUNT(*) FILTER (WHERE s.migration_mode='live' AND s.payment_status='partial' AND b.order_id IS NULL)::integer AS "legacyPartial"
    FROM sales s LEFT JOIN confirmed b ON b.order_id=s.id LEFT JOIN returns r ON r.order_id=s.id`)
    .bind(customerId,...(merges?.ready ? [companyId,customerId] : []),companyId,"{"+excludeOrderIds.join(",")+"}",today,today).first<Exposure>();
  if (!row) throw new Error("接单额度读取失败");
  return assessCredit(policy,row,amount);
}

export async function matchingCreditRequest(db: Db, s: CreditScope, risk: CreditRisk, lock: boolean) {
  const row = await db.prepare(`SELECT id,status,reviewer_id,expires_at::text AS expires,
    expires_at>clock_timestamp() AND policy_revision=? AND
    (status='pending' OR (exposure_cap>=?::numeric AND overdue_cap>=?::numeric AND overdue_days_cap>=?)) AS valid
    FROM order_credit_requests WHERE company_id=? AND customer_id=? AND applicant_id=? AND amount=?::numeric
      AND channel=? AND quotation_id IS NOT DISTINCT FROM ? AND quotation_revision IS NOT DISTINCT FROM ?
      AND status IN ('pending','approved') ORDER BY id DESC LIMIT 1 ${lock ? "FOR UPDATE" : ""}`)
    .bind(risk.policy.revision,risk.used,risk.overdue,risk.overdueDays,s.companyId,s.customerId,s.actorId,
      s.amount,s.channel,s.quotationId ?? null,s.quotationRevision ?? null)
    .first<{ id: number; status: "approved" | "pending"; reviewer_id: number; expires: string; valid: boolean }>();
  if (row?.status === "approved" && row.valid) {
    const member = await creditMember(db,s.companyId,row.reviewer_id,lock);
    row.valid = row.reviewer_id !== s.actorId && !!member && canDecideCredit(member.permissions);
  }
  if (row && !row.valid && lock) {
    await db.prepare("UPDATE order_credit_requests SET status='expired' WHERE company_id=? AND id=?")
      .bind(s.companyId,row.id).run();
  }
  return row?.valid ? row : null;
}

// New orders are checked after insertion, before a receivable is created.
// Corrections check the incremental exposure before changing the source row.
export async function enforceOrderCredit(db: Db, s: CreditScope, orderId: number, actorName: string, inserted = [orderId]) {
  const policy = await customerCreditPolicy(db,s.companyId,s.customerId,"share");
  if (!policy.enabled) return;
  await lockCreditLedger(db,s.companyId);
  const risk = await customerCreditRisk(db,s,policy,inserted);
  const request = await matchingCreditRequest(db,s,risk,true);
  if (request?.status === "approved") {
    const used = await db.prepare(`UPDATE order_credit_requests SET status='used',order_id=?,used_at=clock_timestamp()
      WHERE company_id=? AND id=? AND status='approved' AND expires_at>clock_timestamp() RETURNING id`)
      .bind(orderId,s.companyId,request.id).first();
    if (used) {
      await creditAudit(db,s.companyId,{id:s.actorId,displayName:actorName},"credit_used",request.id,
        {orderId,channel:s.channel,...(inserted.length>1 ? {orderIds:inserted} : {})});
      return;
    }
  }
  if (risk.blocked) throw new AuthError(s.channel==="quotation"
    ? "本次转单未获放行，请在已批准的报价详情试算并申请特批"
    : "本单未获放行，请到经营中心的接单核对中申请特批后重试",409,"order_credit_required");
}
