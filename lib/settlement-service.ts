import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { assertOperationNotStopped } from "./operation-recovery-service";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, enumValue, optionalText, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { purchaseRequestFingerprint } from "./purchasing-input";
import { settlementMoney } from "./settlement-input";
import { settlementSignedSql as signed, settlementPaidSql as paid, settlementCreditSql as credit, syncOrderPaymentStatus } from "./settlement-return-service";
import { assertLiveOrder } from "./order-history-policy";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
const ACTIONS = ["create_account", "create_bill", "pay", "reverse_payment", "refund", "reverse_refund", "cancel_bill"] as const;
const net = `(b.amount-${credit})`;
const billSql = `SELECT b.*,b.amount::text AS amount,${credit}::text AS credit_amount,${net}::text AS net_amount,${paid}::text AS paid_amount,
  (CASE WHEN b.status='cancelled' THEN 0 ELSE GREATEST(${net}-${paid},0) END)::text AS remaining_amount,
  (CASE WHEN b.status='cancelled' THEN 0 ELSE GREATEST(${paid}-${net},0) END)::text AS refund_due_amount,
  CASE WHEN b.status='cancelled' THEN 'cancelled' WHEN ${paid}>${net} THEN 'refund_due' WHEN ${paid}=${net} THEN 'settled' WHEN ${paid}=0 THEN 'open' ELSE 'partial' END AS display_status,
  (SELECT r.inventory_document_id FROM purchase_receipts r
    JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id
    WHERE b.source_type='purchase_receipt' AND r.id=b.purchase_receipt_id AND r.company_id=b.company_id) AS source_inventory_document_id,
  u.display_name AS created_by FROM settlement_bills b JOIN users u ON u.id=b.created_by_user_id`;

export async function getSettlements(db: Db, companyId: number, params: URLSearchParams) {
  const customerId = params.has("customerId") ? positiveInteger(params.get("customerId"), "客户") : 0;
  if (customerId && params.get("direction") === "payable") throw new AuthError("客户筛选仅适用于应收账款", 400, "customer_filter_incompatible");
  const accounts = await getAccounts(db, companyId);
  const sources = await getSources(db, companyId, optionalText(params.get("sourceQuery"), "来源搜索词", 120), customerId);
  if (params.has("id")) {
    const id = positiveInteger(params.get("id"), "账单");
    if (customerId && !await db.prepare("SELECT b.id FROM settlement_bills b JOIN orders o ON o.id=b.order_id AND o.company_id=b.company_id WHERE b.id=? AND b.company_id=? AND b.direction='receivable' AND o.customer_id=?").bind(id, companyId, customerId).first()) throw new AuthError("账单不属于指定客户", 404, "settlement_bill_not_found");
    return { bill: await getSettlementBill(db, companyId, id), accounts, sources };
  }
  const page = pageNumber(params.get("page"), 1, 1_000_000), pageSize = pageNumber(params.get("pageSize"), 20, 100);
  const query = optionalText(params.get("q"), "搜索词", 120);
  const direction = params.get("direction") ? enumValue(params.get("direction"), ["receivable", "payable"] as const, "往来方向") : customerId ? "receivable" : "";
  const status = params.get("status") ? enumValue(params.get("status"), ["open", "partial", "settled", "refund_due", "cancelled"] as const, "账单状态") : "";
  const conditions = "company_id=? AND (?=0 OR EXISTS(SELECT 1 FROM orders o WHERE o.id=bill_view.order_id AND o.company_id=bill_view.company_id AND o.customer_id=?)) AND (?='' OR bill_number ILIKE ? OR party_name ILIKE ? OR source_number ILIKE ?) AND (?='' OR direction=?) AND (?='' OR display_status=?)";
  const values = [companyId, customerId, customerId, query, `%${query}%`, `%${query}%`, `%${query}%`, direction, direction, status, status];
  const count = await db.prepare(`SELECT COUNT(*)::integer AS total FROM (${billSql}) bill_view WHERE ${conditions}`).bind(...values).first<{ total: number }>();
  const bills = await db.prepare(`SELECT * FROM (${billSql}) bill_view WHERE ${conditions} ORDER BY business_date DESC,id DESC LIMIT ? OFFSET ?`).bind(...values, pageSize, (page - 1) * pageSize).all<Row>();
  return { bills: bills.results.map(mapBill), total: Number(count?.total ?? 0), page, pageSize, accounts, sources };
}

async function getAccounts(db: Db, companyId: number) {
  const rows = await db.prepare(`SELECT a.*,
    COALESCE(SUM(CASE WHEN b.direction='receivable' AND p.event_type IN ('payment','reversal') THEN CASE WHEN p.event_type='payment' THEN p.amount ELSE -p.amount END
      WHEN b.direction='payable' AND p.event_type IN ('refund','refund_reversal') THEN CASE WHEN p.event_type='refund' THEN p.amount ELSE -p.amount END ELSE 0 END),0)::text AS recorded_inflow,
    COALESCE(SUM(CASE WHEN b.direction='payable' AND p.event_type IN ('payment','reversal') THEN CASE WHEN p.event_type='payment' THEN p.amount ELSE -p.amount END
      WHEN b.direction='receivable' AND p.event_type IN ('refund','refund_reversal') THEN CASE WHEN p.event_type='refund' THEN p.amount ELSE -p.amount END ELSE 0 END),0)::text AS recorded_outflow,
    COALESCE(SUM(CASE WHEN b.direction='receivable' THEN ${signed} ELSE -(${signed}) END),0)::text AS recorded_net_movement
    FROM cash_accounts a LEFT JOIN settlement_payments p ON p.account_id=a.id AND p.company_id=a.company_id
    LEFT JOIN settlement_bills b ON b.id=p.bill_id AND b.company_id=p.company_id
    WHERE a.company_id=? GROUP BY a.id ORDER BY a.code,a.id`).bind(companyId).all<Row>();
  return rows.results.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name), accountType: String(row.account_type), currency: String(row.currency),
    status: String(row.status), recordedInflow: String(row.recorded_inflow), recordedOutflow: String(row.recorded_outflow), recordedNetMovement: String(row.recorded_net_movement) }));
}

async function getSources(db: Db, companyId: number, query: string, customerId = 0) {
  const sales = await db.prepare(`SELECT o.id,'sales_order' AS source_type,o.order_number AS source_number,c.name AS party_name,o.order_date AS business_date,
    o.amount_including_tax::text AS amount,o.payment_status AS legacy_payment_status,o.revision AS source_revision,
    COALESCE((SELECT SUM(${net}) FROM settlement_bills b WHERE b.order_id=o.id AND b.company_id=o.company_id AND b.status='open'),0)::text AS confirmed_amount,
    COALESCE((SELECT SUM(amount) FROM settlement_return_credits WHERE order_id=o.id AND company_id=o.company_id),0)::text AS credit_amount,
    (o.amount_including_tax-COALESCE((SELECT SUM(amount) FROM settlement_return_credits WHERE order_id=o.id AND company_id=o.company_id),0)
      -COALESCE((SELECT SUM(${net}) FROM settlement_bills b WHERE b.order_id=o.id AND b.company_id=o.company_id AND b.status='open'),0))::text AS available_amount,
    (o.payment_status IN ('paid','partial') AND NOT EXISTS(SELECT 1 FROM settlement_bills b WHERE b.order_id=o.id AND b.company_id=o.company_id)) AS opening_migration_required
    FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
    WHERE o.company_id=? AND (?=0 OR o.customer_id=?) AND o.migration_mode='live' AND o.status IN ('stored','completed') AND o.amount_including_tax>0
      AND (?='' OR o.order_number ILIKE ? OR c.name ILIKE ?) ORDER BY o.order_date DESC,o.id DESC LIMIT 100`)
    .bind(companyId, customerId, customerId, query, `%${query}%`, `%${query}%`).all<Row>();
  const purchases = await db.prepare(`SELECT r.id,'purchase_receipt' AS source_type,d.document_number AS source_number,s.name AS party_name,r.business_date,
    totals.amount::text AS amount,'' AS legacy_payment_status,false AS opening_migration_required,NULL::integer AS source_revision,
    COALESCE((SELECT SUM(${net}) FROM settlement_bills b WHERE b.purchase_receipt_id=r.id AND b.company_id=r.company_id AND b.status='open'),0)::text AS confirmed_amount,
    COALESCE((SELECT SUM(amount) FROM settlement_return_credits WHERE purchase_receipt_id=r.id AND company_id=r.company_id),0)::text AS credit_amount,
    (totals.amount-COALESCE((SELECT SUM(amount) FROM settlement_return_credits WHERE purchase_receipt_id=r.id AND company_id=r.company_id),0)
      -COALESCE((SELECT SUM(${net}) FROM settlement_bills b WHERE b.purchase_receipt_id=r.id AND b.company_id=r.company_id AND b.status='open'),0))::text AS available_amount
    FROM purchase_receipts r JOIN purchase_orders o ON o.id=r.purchase_order_id AND o.company_id=r.company_id
    JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id
    JOIN LATERAL (SELECT SUM(l.amount_including_tax) AS amount FROM purchase_receipt_lines l WHERE l.receipt_id=r.id AND l.company_id=r.company_id) totals ON true
    WHERE r.company_id=? AND ?=0 AND d.status='posted' AND totals.amount>0 AND (?='' OR d.document_number ILIKE ? OR s.name ILIKE ?)
    ORDER BY r.business_date DESC,r.id DESC LIMIT 100`).bind(companyId, customerId, query, `%${query}%`, `%${query}%`).all<Row>();
  return [...sales.results, ...purchases.results].map(row => ({ id: Number(row.id), sourceType: String(row.source_type), sourceNumber: String(row.source_number), partyName: String(row.party_name),
    businessDate: String(row.business_date), amount: String(row.amount), creditAmount: String(row.credit_amount), confirmedAmount: String(row.confirmed_amount), availableAmount: String(row.available_amount),
    legacyPaymentStatus: String(row.legacy_payment_status), openingMigrationRequired: Boolean(row.opening_migration_required),
    sourceRevision: row.source_revision == null ? null : Number(row.source_revision) }));
}

export async function getSettlementBill(db: Db, companyId: number, id: number) {
  const row = await db.prepare(`${billSql} WHERE b.id=? AND b.company_id=?`).bind(id, companyId).first<Row>();
  if (!row) throw new AuthError("账单不存在或不属于当前公司", 404, "settlement_bill_not_found");
  const payments = await db.prepare(`SELECT p.*,p.amount::text AS amount,a.name AS account_name,u.display_name AS created_by,
    EXISTS(SELECT 1 FROM settlement_payments r WHERE r.reversal_of_id=p.id AND r.company_id=p.company_id) AS reversed
    FROM settlement_payments p JOIN cash_accounts a ON a.id=p.account_id AND a.company_id=p.company_id JOIN users u ON u.id=p.created_by_user_id
    WHERE p.bill_id=? AND p.company_id=? ORDER BY p.business_date,p.id`).bind(id, companyId).all<Row>();
  const credits = await db.prepare(`SELECT c.id,c.credit_number,c.return_id,c.kind,c.business_date,a.amount::text AS amount,c.reason
    FROM settlement_credit_allocations a JOIN settlement_return_credits c ON c.id=a.credit_id AND c.company_id=a.company_id
    WHERE a.bill_id=? AND a.company_id=? ORDER BY c.business_date,c.id`).bind(id, companyId).all<Row>();
  return { ...mapBill(row), payments: payments.results.map(mapPayment), credits: credits.results.map(c => ({ id: Number(c.id), creditNumber: String(c.credit_number),
    returnId: Number(c.return_id), kind: String(c.kind), businessDate: String(c.business_date), amount: String(c.amount), reason: String(c.reason) })) };
}

function mapBill(row: Row) { return { id: Number(row.id), billNumber: String(row.bill_number), direction: String(row.direction), sourceType: String(row.source_type),
  sourceInventoryDocumentId: row.source_inventory_document_id == null ? null : Number(row.source_inventory_document_id),
  sourceId: Number(row.order_id ?? row.purchase_receipt_id ?? row.module_record_id), sourceNumber: String(row.source_number), partyName: String(row.party_name), businessDate: String(row.business_date), dueDate: row.due_date ? String(row.due_date) : null,
  amount: String(row.amount), creditAmount: String(row.credit_amount), netAmount: String(row.net_amount), refundDueAmount: String(row.refund_due_amount),
  paidAmount: String(row.paid_amount), remainingAmount: String(row.remaining_amount), status: String(row.display_status), revision: Number(row.revision),
  notes: String(row.notes ?? ""), cancelReason: String(row.cancel_reason ?? ""), createdBy: String(row.created_by), createdAt: String(row.created_at) }; }
function mapPayment(row: Row) { return { id: Number(row.id), billId: Number(row.bill_id), accountId: Number(row.account_id), accountName: String(row.account_name ?? ""),
  eventType: String(row.event_type), amount: String(row.amount), businessDate: String(row.business_date), reference: String(row.reference ?? ""), notes: String(row.notes ?? ""),
  reason: String(row.reason ?? ""), reversalOfId: row.reversal_of_id ? Number(row.reversal_of_id) : null, reversed: Boolean(row.reversed), createdBy: String(row.created_by ?? ""), createdAt: String(row.created_at) }; }

export async function mutateSettlements(db: Db, companyId: number, actor: Actor, payload: Row) {
  const action = enumValue(payload.action, ACTIONS, "账款操作"), requestId = requiredText(payload.requestId, "请求标识", 100);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new AuthError("请求标识格式无效", 400, "invalid_request_id");
  const hash = purchaseRequestFingerprint(payload);
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-settlement-ledger-v1'),?)").bind(companyId).run();
    const old = await tx.prepare("SELECT actor_user_id,request_hash,response_json FROM settlement_requests WHERE company_id=? AND request_id=?").bind(companyId, requestId).first<Row>();
    if (old) {
      if (Number(old.actor_user_id) !== actor.id || old.request_hash !== hash) throw new AuthError("请求标识已用于另一操作", 409, "idempotency_conflict");
      return { ...(typeof old.response_json === "string" ? JSON.parse(old.response_json) : old.response_json) as Row, replayed: true };
    }
    await assertOperationNotStopped(tx, companyId, actor.id, "settlements", requestId);
    const company = await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR SHARE").bind(companyId).first();
    if (!company) throw new AuthError("公司不存在或已停用", 404, "company_not_found");
    let result: Row;
    if (action === "create_account") result = { account: await createAccount(tx, companyId, actor, payload) };
    else {
      let billId: number, paymentId: number | null = null;
      if (action === "create_bill") billId = await createBill(tx, companyId, actor, payload);
      else {
        billId = positiveInteger(payload.billId, "账单");
        const revision = positiveInteger(payload.revision, "版本");
        const bill = await tx.prepare("SELECT * FROM settlement_bills WHERE id=? AND company_id=? FOR UPDATE").bind(billId, companyId).first<Row>();
        if (!bill) throw new AuthError("账单不存在或不属于当前公司", 404, "settlement_bill_not_found");
        if (Number(bill.revision) !== revision) throw new AuthError("账单已被更新，请刷新后重试", 409, "revision_conflict");
        if (bill.status !== "open") throw new AuthError("已撤销账单不能继续登记", 409, "settlement_bill_cancelled");
        if (action === "cancel_bill" && await tx.prepare("SELECT id FROM order_opening_balances WHERE company_id=? AND bill_id=? AND status='active'").bind(companyId, billId).first()) {
          throw new AuthError("这是期初未结余额，请从原订单的期初往来中撤销更正，保留完整迁移记录", 409, "opening_use_void_workflow");
        }
        // Lock the original business source too, serializing against order corrections/cancellation.
        if (bill.source_type === "module_record") {
          const record = await tx.prepare(`SELECT id FROM custom_module_records
            WHERE company_id=? AND id=? AND status='posted' AND mode=? AND amount=?::numeric FOR UPDATE`)
            .bind(companyId, Number(bill.module_record_id), String(bill.direction), String(bill.amount)).first();
          if (!record) throw new AuthError("自定义功能来源与账单不一致，请核对", 409, "settlement_source_invalid");
        } else {
          await lockSource(tx, companyId, String(bill.source_type), Number(bill.order_id ?? bill.purchase_receipt_id));
        }
        if (action === "cancel_bill") await cancelBill(tx, companyId, actor, bill, payload);
        else paymentId = await postPayment(tx, companyId, actor, bill, payload, action);
      }
      const bill = await getSettlementBill(tx, companyId, billId);
      result = { bill, ...(paymentId ? { payment: bill.payments.find(payment => payment.id === paymentId) } : {}) };
    }
    const response = { ...result, replayed: false };
    await tx.prepare(`INSERT INTO settlement_requests(company_id,request_id,request_hash,action,actor_user_id,response_json) VALUES (?,?,?,?,?,?::jsonb)`)
      .bind(companyId, requestId, hash, action, actor.id, JSON.stringify(response)).run();
    return response;
  });
}

async function createAccount(tx: Db, companyId: number, actor: Actor, payload: Row) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "code", "name", "accountType"]);
  const code = requiredText(payload.code, "账户编码", 50).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(code)) throw new AuthError("账户编码只能使用字母、数字、下划线和连字符", 400, "invalid_account_code");
  const name = requiredText(payload.name, "账户名称", 100), accountType = enumValue(payload.accountType, ["cash", "bank"] as const, "账户类型");
  const row = await tx.prepare("INSERT INTO cash_accounts(company_id,code,name,account_type,created_by_user_id) VALUES (?,?,?,?,?) RETURNING id")
    .bind(companyId, code, name, accountType, actor.id).first<{ id: number }>();
  if (!row) throw new Error("资金账户创建失败");
  await audit(tx, companyId, actor, "create_account", "cash_account", row.id, { code, name, accountType, actualBankOperation: false });
  return (await getAccounts(tx, companyId)).find(account => account.id === Number(row.id));
}

async function lockSource(tx: Db, companyId: number, type: string, id: number) {
  if (type === "sales_order") {
    const row = await tx.prepare(`SELECT o.*,o.amount_including_tax::text AS source_amount,c.name AS party_name FROM orders o
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id WHERE o.id=? AND o.company_id=? FOR UPDATE OF o`).bind(id, companyId).first<Row>();
    if (!row || !["stored", "completed"].includes(String(row.status))) throw new AuthError("应收来源必须是当前公司已登记且有效的销售订单", 409, "settlement_source_invalid");
    return { ...row, revision: Number(row.revision), sourceNumber: String(row.order_number), sourceDate: String(row.order_date), sourceAmount: String(row.source_amount), partyName: String(row.party_name), legacyPaymentStatus: String(row.payment_status) };
  }
  const row = await tx.prepare(`SELECT r.*,d.document_number,d.status AS document_status,s.name AS party_name,
    (SELECT SUM(l.amount_including_tax)::text FROM purchase_receipt_lines l WHERE l.receipt_id=r.id AND l.company_id=r.company_id) AS source_amount
    FROM purchase_receipts r JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id
    JOIN purchase_orders o ON o.id=r.purchase_order_id AND o.company_id=r.company_id JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id
    WHERE r.id=? AND r.company_id=? FOR UPDATE OF r,d`).bind(id, companyId).first<Row>();
  if (!row || row.document_status !== "posted") throw new AuthError("应付来源必须是当前公司已入库的采购收货单", 409, "settlement_source_invalid");
  return { ...row, revision: null, sourceNumber: String(row.document_number), sourceDate: String(row.business_date), sourceAmount: String(row.source_amount), partyName: String(row.party_name), legacyPaymentStatus: "" };
}

async function createBill(tx: Db, companyId: number, actor: Actor, payload: Row) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "sourceType", "sourceId", "expectedSourceRevision", "businessDate", "dueDate", "amount", "notes"]);
  const sourceType = enumValue(payload.sourceType, ["sales_order", "purchase_receipt"] as const, "来源类型"), sourceId = positiveInteger(payload.sourceId, "来源单据");
  // Only new requests reach this validation. Previously committed requests replay
  // their original actor-bound hash/response before entering createBill.
  if (sourceType === "sales_order") {
    if (!Object.hasOwn(payload, "expectedSourceRevision")) throw new AuthError("请刷新并重新选择销售来源，确认订单版本后再登记应收", 400, "source_revision_required");
    if (typeof payload.expectedSourceRevision !== "number" || !Number.isSafeInteger(payload.expectedSourceRevision) || payload.expectedSourceRevision < 1 || payload.expectedSourceRevision > 2_147_483_647) {
      throw new AuthError("销售来源版本必须是有效的正整数", 400, "invalid_source_revision");
    }
  } else if (Object.hasOwn(payload, "expectedSourceRevision")) throw new AuthError("采购收货单为不可变来源，不接受销售订单版本参数", 400, "unexpected_source_revision");
  const amount = money(payload.amount), businessDate = calendarDate(payload.businessDate, "确认日期");
  const dueDate = payload.dueDate ? calendarDate(payload.dueDate, "到期日期", true) : null, notes = optionalText(payload.notes, "备注", 2000);
  if (dueDate && dueDate < businessDate) throw new AuthError("到期日期不能早于确认日期", 400, "invalid_due_date");
  const source = await lockSource(tx, companyId, sourceType, sourceId);
  if (sourceType === "sales_order") {
    assertLiveOrder(source, "按原金额重新确认应收");
    if (Number(source.revision) !== payload.expectedSourceRevision) throw new AuthError("来源订单已更新，请刷新来源后重新核对并确认应收", 409, "settlement_source_revision_conflict");
  }
  if (businessDate < source.sourceDate) throw new AuthError("确认日期不能早于来源单据日期", 400, "bill_before_source");
  const column = sourceType === "sales_order" ? "order_id" : "purchase_receipt_id";
  if (sourceType === "sales_order" && ["paid", "partial"].includes(source.legacyPaymentStatus)) {
    const existing = await tx.prepare("SELECT id FROM settlement_bills WHERE company_id=? AND order_id=? LIMIT 1").bind(companyId, sourceId).first();
    if (!existing) throw new AuthError("该历史订单已标记已收款或部分收款，但没有可追溯的新账本。请先完成期初往来迁移，不能覆盖原付款事实", 409, "legacy_opening_migration_required");
  }
  const credits = await tx.prepare(`SELECT COALESCE(SUM(amount),0)::text AS amount,MAX(business_date)::text AS latest FROM settlement_return_credits WHERE company_id=? AND ${column}=?`)
    .bind(companyId, sourceId).first<{ amount: string; latest: string | null }>();
  if (credits?.latest && businessDate < credits.latest) throw new AuthError("确认日期不能早于该来源最新退货日期", 400, "bill_before_return");
  const allowed = await tx.prepare(`SELECT ?::numeric>0 AND ?::numeric<=?::numeric-?::numeric-COALESCE(SUM(${net}),0) AS allowed FROM settlement_bills b WHERE b.company_id=? AND b.${column}=? AND b.status='open'`)
    .bind(source.sourceAmount, amount, source.sourceAmount, credits?.amount ?? "0", companyId, sourceId).first<{ allowed: boolean }>();
  if (!allowed?.allowed) throw new AuthError("本次确认金额超过来源单据尚未确认金额，或来源金额无效", 409, "settlement_source_exceeded");
  const direction = sourceType === "sales_order" ? "receivable" : "payable";
  const row = await tx.prepare(`INSERT INTO settlement_bills(company_id,bill_number,direction,source_type,order_id,purchase_receipt_id,source_number,party_name,business_date,due_date,amount,notes,created_by_user_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?::numeric,?,?) RETURNING id`).bind(companyId, billNumber(direction), direction, sourceType,
    sourceType === "sales_order" ? sourceId : null, sourceType === "purchase_receipt" ? sourceId : null, source.sourceNumber, source.partyName,
    businessDate, dueDate, amount, notes, actor.id).first<{ id: number }>();
  if (!row) throw new Error("往来账单创建失败");
  await audit(tx, companyId, actor, "create_bill", "settlement_bill", row.id, { direction, sourceType, sourceId, sourceAmount: source.sourceAmount, amount, businessDate });
  return Number(row.id);
}

async function postPayment(tx: Db, companyId: number, actor: Actor, bill: Row, payload: Row, action: "pay" | "reverse_payment" | "refund" | "reverse_refund") {
  const billId = Number(bill.id), isRefund = action === "refund", isReversal = action === "reverse_payment" || action === "reverse_refund";
  const businessDate = calendarDate(payload.businessDate, isReversal ? "冲销日期" : isRefund ? "退款日期" : "收付款日期");
  if (businessDate < String(bill.business_date)) throw new AuthError("收付款日期不能早于账单确认日期", 400, "payment_before_bill");
  const lastEvent = await tx.prepare(`SELECT MAX(day)::text AS day FROM (
    SELECT business_date AS day FROM settlement_payments WHERE bill_id=? AND company_id=?
    UNION ALL SELECT c.business_date FROM settlement_credit_allocations a JOIN settlement_return_credits c ON c.id=a.credit_id AND c.company_id=a.company_id WHERE a.bill_id=? AND a.company_id=?
  ) dates`).bind(billId, companyId, billId, companyId).first<{ day: string | null }>();
  if (lastEvent?.day && businessDate < lastEvent.day) throw new AuthError(`登记日期不能早于本账单最新记录 ${lastEvent.day}`, 400, "payment_before_latest_event");
  let accountId: number, amount: string, reversalOfId: number | null = null, reason = "", reference = "", notes = "";
  if (!isReversal) {
    assertOnlyKeys(payload, ["companyId", "action", "requestId", "billId", "revision", "accountId", "businessDate", "amount", "reference", "notes", ...(isRefund ? ["reason"] : [])]);
    accountId = positiveInteger(payload.accountId, "资金账户"); amount = money(payload.amount);
    reference = optionalText(payload.reference, "凭证或流水号", 120); notes = optionalText(payload.notes, "备注", 2000);
    if (isRefund) reason = correctionReason(payload.reason);
    const account = await tx.prepare("SELECT id FROM cash_accounts WHERE id=? AND company_id=? AND status='active' FOR SHARE").bind(accountId, companyId).first();
    if (!account) throw new AuthError("资金账户不存在、已停用或不属于当前公司", 409, "settlement_account_invalid");
    const allowed = await tx.prepare(`SELECT ${isRefund ? `${paid}-${net}` : `${net}-${paid}`}>=?::numeric AS allowed
      FROM settlement_bills b WHERE b.id=? AND b.company_id=?`).bind(amount, billId, companyId).first<{ allowed: boolean }>();
    if (!allowed?.allowed) throw new AuthError(isRefund ? "退款金额超过本账单退货后的待退金额" : "收付款金额超过账单未结金额", 409, isRefund ? "settlement_over_refund" : "settlement_overpayment");
  } else {
    assertOnlyKeys(payload, ["companyId", "action", "requestId", "billId", "revision", "paymentId", "businessDate", "reason"]);
    reversalOfId = positiveInteger(payload.paymentId, "原收付款记录"); reason = correctionReason(payload.reason);
    const original = await tx.prepare("SELECT *,amount::text AS amount_text FROM settlement_payments WHERE id=? AND bill_id=? AND company_id=? FOR UPDATE").bind(reversalOfId, billId, companyId).first<Row>();
    const expectedType = action === "reverse_refund" ? "refund" : "payment";
    if (!original || original.event_type !== expectedType) throw new AuthError("只能冲销本账单中对应类型的原始记录", 409, "settlement_reversal_source_invalid");
    const reversal = await tx.prepare("SELECT id FROM settlement_payments WHERE reversal_of_id=? AND company_id=?").bind(reversalOfId, companyId).first();
    if (reversal) throw new AuthError("该收付款记录已冲销，不能重复冲销", 409, "settlement_already_reversed");
    if (businessDate < String(original.business_date)) throw new AuthError("冲销日期不能早于原收付款日期", 400, "reversal_before_payment");
    accountId = Number(original.account_id); amount = String(original.amount_text);
    if (action === "reverse_payment") {
      const enough = await tx.prepare(`SELECT ${paid}>=?::numeric AS allowed FROM settlement_bills b WHERE b.id=? AND b.company_id=?`).bind(amount, billId, companyId).first<{ allowed: boolean }>();
      if (!enough?.allowed) throw new AuthError("该账单已登记退款，直接冲销会造成负收付款；请先核对并冲销相关错误退款记录", 409, "settlement_reversal_negative");
    }
  }
  const eventType = action === "pay" ? "payment" : action === "refund" ? "refund" : action === "reverse_refund" ? "refund_reversal" : "reversal";
  const row = await tx.prepare(`INSERT INTO settlement_payments(company_id,bill_id,account_id,event_type,amount,business_date,reference,notes,reason,reversal_of_id,created_by_user_id)
    VALUES (?,?,?,?,?::numeric,?,?,?,?,?,?) RETURNING id`).bind(companyId, billId, accountId, eventType, amount, businessDate, reference, notes, reason || null, reversalOfId, actor.id).first<{ id: number }>();
  if (!row) throw new Error("收付款登记失败");
  await tx.prepare("UPDATE settlement_bills SET revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(billId, companyId).run();
  if (bill.order_id) await syncOrderPaymentStatus(tx, companyId, Number(bill.order_id));
  await audit(tx, companyId, actor, action, "settlement_bill", billId, { paymentId: row.id, accountId, amount, businessDate, reversalOfId, reason, actualBankOperation: false });
  return Number(row.id);
}

async function cancelBill(tx: Db, companyId: number, actor: Actor, bill: Row, payload: Row) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "billId", "revision", "reason"]);
  const reason = correctionReason(payload.reason);
  const credited = await tx.prepare("SELECT id FROM settlement_credit_allocations WHERE company_id=? AND bill_id=? LIMIT 1").bind(companyId, Number(bill.id)).first();
  if (credited) throw new AuthError("账单已关联真实退货贷项，不能撤销原账单，请按净应结金额继续结算", 409, "settlement_bill_has_credits");
  const balance = await tx.prepare(`SELECT COALESCE(SUM(${signed}),0)=0 AS empty FROM settlement_payments p WHERE p.bill_id=? AND p.company_id=?`).bind(Number(bill.id), companyId).first<{ empty: boolean }>();
  if (!balance?.empty) throw new AuthError("账单仍有净收付款，须先按原记录冲销后才能撤销", 409, "settlement_bill_has_payments");
  await tx.prepare("UPDATE settlement_bills SET status='cancelled',cancel_reason=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?")
    .bind(reason, Number(bill.id), companyId).run();
  if (bill.order_id) await syncOrderPaymentStatus(tx, companyId, Number(bill.order_id));
  if (bill.source_type === "module_record") {
    const record = await tx.prepare("UPDATE custom_module_records SET status='void',updated_at=now() WHERE company_id=? AND id=? AND status='posted' RETURNING id")
      .bind(companyId, Number(bill.module_record_id)).first<{ id: number }>();
    if (!record) throw new AuthError("自定义功能记录已更新，请刷新后重试", 409, "settlement_source_invalid");
    await audit(tx, companyId, actor, "cancel_bill", "custom_module_record", record.id, { reason, billId: bill.id, status: "void" });
  }
  await audit(tx, companyId, actor, "cancel_bill", "settlement_bill", Number(bill.id), { reason, previousRevision: bill.revision });
}

async function audit(tx: Db, companyId: number, actor: Actor, action: string, entityType: string, id: number, detail: unknown) {
  await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
    .bind(companyId, actor.id, actor.displayName, action, entityType, String(id), safeAuditJson(detail)).run();
}
function money(value: unknown) { try { return settlementMoney(value); } catch (error) { throw new AuthError(error instanceof Error ? error.message : "金额无效", 400, "invalid_settlement_amount"); } }
function calendarDate(value: unknown, label: string, allowFuture = false) {
  const date = requiredText(value, label, 10);
  if (!isStrictCalendarDate(date) || (!allowFuture && date > businessToday())) throw new AuthError(`${label}无效${allowFuture ? "" : "或晚于今天"}`, 400, "invalid_settlement_date");
  return date;
}
function correctionReason(value: unknown) { const reason = requiredText(value, "原因", 500); if (reason.length < 4) throw new AuthError("原因至少 4 个字符", 400, "reason_too_short"); return reason; }
function pageNumber(value: string | null, fallback: number, max: number) { if (!value) return fallback; const n = Number(value); if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new AuthError("分页参数无效", 400, "invalid_pagination"); return n; }
function billNumber(direction: string) { return `${direction === "receivable" ? "AR" : "AP"}-${businessToday().replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`; }
