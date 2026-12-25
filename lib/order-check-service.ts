import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { assertOnlyKeys, enumValue, optionalText, plainObject, requiredText } from "./enterprise-api-security";
import { forecastOrder, creditChannels, type OrderDemand, type StockLot, type Supply } from "./order-check-model";
import {
  canDecideCredit, creditMember, creditAudit, customerCreditPolicy, customerCreditRisk,
  lockCreditLedger, matchingCreditRequest, type CreditScope,
} from "./order-credit";
import { purchaseRequestFingerprint } from "./purchasing-input";

type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string; permissions: readonly string[] };
const forbidden = () => new AuthError("当前账号没有操作权限",403,"permission_denied");
const conflict = () => new AuthError("客户、政策或申请已变化，请刷新后重新核对",409,"credit_conflict");
function invalid(message: string): never { throw new AuthError(message,400,"order_check_invalid"); }
export function orderCheckId(value: unknown) {
  if (!["number","string"].includes(typeof value) || !/^[1-9]\d{0,9}$/.test(String(value)) || Number(value)>2147483647)
    invalid("请选择有效的记录");
  return Number(value);
}
const optionalId = (v: unknown) => v == null || v === "" ? null : orderCheckId(v);
const canStock = (p: readonly string[]) => p.includes("inventory.read") && p.includes("products.read");
function requiredAccess(p: readonly string[]) {
  if (!p.includes("orders.read") || !p.includes("customers.read")) throw forbidden();
}
function amountText(v: unknown, zero = false) {
  if (!["string","number"].includes(typeof v) || !/^\d{1,18}(\.\d{1,2})?$/.test(String(v))) invalid("含税金额须为非负数，最多两位小数");
  const [whole, decimal = ""] = String(v).split(".");
  const value = String(BigInt(whole)) + "." + decimal.padEnd(2,"0");
  if (!zero && value === "0.00") invalid("请输入大于零的含税金额");
  return value;
}
function readScope(body: Row, companyId: number, actor: Actor): CreditScope {
  const channel = enumValue(body.channel ?? "manual",creditChannels,"开单来源");
  const quotationId = optionalId(body.quotationId), quotationRevision = optionalId(body.quotationRevision);
  if (channel === "quotation") {
    if (!actor.permissions.includes("quotations.read")) throw forbidden();
    if (!quotationId || !quotationRevision) invalid("缺少报价编号或版本");
  } else if (quotationId || quotationRevision) invalid("请核对开单来源");
  return { companyId, actorId: actor.id, customerId: orderCheckId(body.customerId), amount: amountText(body.amountIncludingTax,body.action === "preview"),
    channel, quotationId, quotationRevision };
}
function canApply(actor: Actor, scope: CreditScope) {
  if (scope.channel === "review") return actor.permissions.includes("reviews.approve");
  if (scope.channel === "correction") return actor.permissions.includes("records.correct");
  return actor.permissions.includes("orders.write") && (scope.channel !== "ai" || actor.permissions.includes("products.read"));
}
async function verifyQuotation(db: Db, s: CreditScope, lock: boolean) {
  if (!s.quotationId) return;
  const row = await db.prepare(`SELECT q.status,q.valid_until::text AS until FROM sales_quotations q
    WHERE q.company_id=? AND q.id=? AND q.revision=? AND q.customer_id=? AND q.status NOT IN ('converted','cancelled')
      AND (SELECT SUM(amount_including_tax) FROM sales_quotation_lines WHERE company_id=q.company_id AND quotation_id=q.id)=?::numeric
      ${lock ? "FOR SHARE OF q" : ""}`)
    .bind(s.companyId,s.quotationId,s.quotationRevision!,s.customerId,s.amount).first<{ status: string; until: string }>();
  if (!row) throw conflict();
  if (lock && (row.status !== "approved" || row.until < businessToday()))
    throw new AuthError("请先核准报价并确认仍在有效期内，再申请接单特批",409,"credit_quote_not_approved");
  return row.status === "approved" && row.until >= businessToday();
}

function parseDemand(raw: unknown): OrderDemand[] {
  if (!Array.isArray(raw) || raw.length > 200) invalid("请提交不超过 200 行的商品");
  return raw.map((item,i) => {
    const line = plainObject(item);
    assertOnlyKeys(line,["productId","quantity","warehouseId","batch","unit"]);
    const q = String(line.quantity);
    if (!["string","number"].includes(typeof line.quantity) || !/^\d{1,14}(\.\d{1,6})?$/.test(q) || !/[1-9]/.test(q))
      invalid(`第 ${i+1} 行数量须为正数，最多六位小数`);
    return { productId: optionalId(line.productId), quantity: q, warehouseId: optionalId(line.warehouseId),
      batch: optionalText(line.batch,"批次",120), unit: optionalText(line.unit,"单位",32) };
  });
}
async function stockPreview(db: Db, companyId: number, demand: OrderDemand[]) {
  const ids = [...new Set(demand.map(l => l.productId).filter((v): v is number => v !== null))];
  const warehouses = [...new Set(demand.map(l => l.warehouseId).filter((v): v is number => v !== null))];
  const placeholders = (values: number[]) => values.map(() => "?").join(",");
  const today = businessToday();
  if (warehouses.length) {
    const result = await db.prepare(`SELECT id FROM warehouses WHERE company_id=? AND status='active' AND id IN (${placeholders(warehouses)})`)
      .bind(companyId,...warehouses).all();
    if (result.results.length !== warehouses.length) invalid("所选仓库无效或已停用");
  }
  if (!ids.length) return { ...forecastOrder(demand,[],[],[],today), lots: [] as StockLot[], incoming: [] as Supply[] };
  const products = await db.prepare(`SELECT id,name,COALESCE(unit,'') AS unit FROM products
    WHERE company_id=? AND status='active' AND id IN (${placeholders(ids)})`)
    .bind(companyId,...ids).all<{id: number; name: string; unit: string}>();
  if (products.results.length !== ids.length) invalid("商品无效或已停用，请重新选择");
  const scope = `w.status='active' AND NOT EXISTS (SELECT 1 FROM inventory_openings op WHERE op.company_id=w.company_id
    AND op.warehouse_id=w.id AND op.status IN ('approved','reversed') AND op.cutoff_date>=?::date)`;
  const balances = await db.prepare(`SELECT b.warehouse_id AS "warehouseId",w.name AS warehouse,b.product_id AS "productId",
      b.batch_number AS batch,b.quantity_on_hand::text AS "onHand",b.quantity_reserved::text AS reserved
    FROM inventory_balances b JOIN warehouses w ON w.id=b.warehouse_id AND w.company_id=b.company_id
    WHERE b.company_id=? AND b.product_id IN (${placeholders(ids)}) AND b.quantity_on_hand>0
      AND ((w.batch_managed=1)=(b.batch_number<>'')) AND ${scope}
    ORDER BY b.product_id,b.warehouse_id,b.batch_number LIMIT 5001`).bind(companyId,...ids,today).all<StockLot>();
  const deliveries = await db.prepare(`SELECT o.warehouse_id AS "warehouseId",w.name AS warehouse,l.product_id AS "productId",
      SUM(l.quantity-l.received_quantity-l.closed_quantity)::text AS remaining,o.expected_date::text AS expected
    FROM purchase_order_lines l JOIN purchase_orders o ON o.id=l.purchase_order_id AND o.company_id=l.company_id
    JOIN warehouses w ON w.id=o.warehouse_id AND w.company_id=o.company_id
    JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id AND p.unit=l.unit AND p.unit<>''
    WHERE l.company_id=? AND l.product_id IN (${placeholders(ids)}) AND o.status IN ('approved','partial_received')
      AND o.approved_at IS NOT NULL AND l.quantity>l.received_quantity+l.closed_quantity AND ${scope}
    GROUP BY o.warehouse_id,w.name,l.product_id,o.expected_date ORDER BY o.expected_date,o.warehouse_id,l.product_id LIMIT 5001`)
    .bind(companyId,...ids,today).all<Supply>();
  if (balances.results.length > 5000 || deliveries.results.length > 5000) invalid("相关仓批或采购记录过多，请减少试算商品种类");
  const visible = (item: StockLot | Supply) => demand.some(l => l.productId === item.productId && (!l.warehouseId || item.warehouseId === l.warehouseId)
    && (!l.batch || ("batch" in item && item.batch === l.batch)));
  const lots = balances.results.filter(visible), incoming = deliveries.results.filter(visible);
  return { ...forecastOrder(demand,products.results,lots,incoming,today), lots, incoming };
}

const scopeKeys = ["companyId","action","customerId","amountIncludingTax","channel","quotationId","quotationRevision"];
export async function previewOrderCheck(db: Db, companyId: number, actor: Actor, body: Row) {
  requiredAccess(actor.permissions);
  assertOnlyKeys(body,[...scopeKeys,"items"]);
  const scope = readScope(body,companyId,actor);
  const demand = parseDemand(body.items ?? []);
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='15s'").run();
    const quotable = await verifyQuotation(tx,scope,false);
    const policy = await customerCreditPolicy(tx,companyId,scope.customerId,"read");
    const financial = actor.permissions.includes("finance.read");
    const risk = financial || policy.enabled ? await customerCreditRisk(tx,scope,policy) : null;
    const request = risk && policy.enabled ? await matchingCreditRequest(tx,scope,risk,false) : null;
    const approved = request?.status === "approved";
    return {
      allowed: !risk?.blocked || approved,
      mayApply: !!risk?.blocked && !request && canApply(actor,scope) && quotable !== false && scope.amount !== "0.00",
      request: request ? { id: request.id, status: request.status, expires: request.expires } : null,
      ...(financial && risk ? { risk, signature: purchaseRequestFingerprint(risk) } : {}),
      stock: canStock(actor.permissions) && demand.length ? await stockPreview(tx,companyId,demand) : null,
      asOf: businessToday(),
    };
  });
}

type CreditRecord = {
  id: number; customerId: number; customer: string; applicant: string; mine: boolean; amount: string; status: string;
  channel: CreditScope["channel"]; expires: string; orderId: number | null; quoteNumber: string | null;
  reason?: string; reviewReason?: string; reviewer?: string; usedAt?: string; cap?: string; created: string;
  revoked?: { actor: string; at: string; reason: string };
};
type Option = {id: number; name: string; code: string};
export async function orderCheckOptions(db: Db, companyId: number, actor: Actor, params: URLSearchParams) {
  requiredAccess(actor.permissions);
  const keys = ["companyId","customer","product","customerId","before"];
  for (const key of params.keys()) if (!keys.includes(key) || params.getAll(key).length !== 1) invalid("查询字段无效或重复");
  const search = (key: string) => optionalText(params.get(key),key,80).replace(/[\\%_]/g,"\\$&");
  const customerId = optionalId(params.get("customerId")), before = optionalId(params.get("before"));
  const customer = search("customer"), product = search("product");
  const financial = actor.permissions.includes("finance.read");
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='15s'").run();
    const customers = await tx.prepare(`SELECT c.id,c.code,c.name FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
      WHERE c.company_id=? AND c.status<>'archived' AND g.status<>'archived' AND (c.id=? OR c.code ILIKE ? OR c.name ILIKE ?)
      ORDER BY (c.id=?) DESC,c.code,c.id LIMIT 51`).bind(companyId,customerId ?? 0,"%"+customer+"%","%"+customer+"%",customerId ?? 0).all<Option>();
    const products = canStock(actor.permissions) ? (await tx.prepare(`SELECT id,code,name,unit FROM products
      WHERE company_id=? AND status='active' AND (code ILIKE ? OR name ILIKE ?) ORDER BY code,id LIMIT 51`)
      .bind(companyId,"%"+product+"%","%"+product+"%").all<Option & {unit: string}>()).results : [];
    const warehouses = canStock(actor.permissions) ? (await tx.prepare("SELECT id,code,name FROM warehouses WHERE company_id=? AND status='active' ORDER BY code,id LIMIT 500")
      .bind(companyId).all<Option>()).results : [];
    const records = await tx.prepare(`SELECT r.id,r.customer_id AS "customerId",c.name AS customer,u.display_name AS applicant,r.applicant_id=? AS mine,
        r.amount::text AS amount,r.channel,r.expires_at::text AS expires,r.order_id AS "orderId",r.created_at::text AS created,
        CASE WHEN r.status IN ('approved','pending') AND (r.expires_at<=now() OR p.revision<>r.policy_revision
          OR (r.quotation_id IS NOT NULL AND (q.revision<>r.quotation_revision OR q.valid_until<?::date))) THEN 'expired' ELSE r.status END AS status
        ${actor.permissions.includes("quotations.read") ? ',q.quote_number AS "quoteNumber"' : ""}
        ${financial ? ',r.reason,r.review_reason AS "reviewReason",a.display_name AS reviewer,r.used_at::text AS "usedAt",r.exposure_cap::text AS cap' : ""}
        ${financial ? `,CASE WHEN r.status='revoked' THEN
          (SELECT jsonb_build_object('actor',v.display_name,'at',op.created_at,'reason',op.response_json->>'reason')
          FROM order_credit_operations op JOIN users v ON v.id=op.actor_id
          WHERE op.company_id=r.company_id AND op.response_json->>'action'='revoke'
            AND op.response_json->>'id'=r.id::text LIMIT 1) END AS revoked` : ""}
      FROM order_credit_requests r JOIN customers c ON c.id=r.customer_id AND c.company_id=r.company_id
      JOIN order_credit_policies p ON p.company_id=r.company_id AND p.customer_id=r.customer_id
      JOIN users u ON u.id=r.applicant_id LEFT JOIN users a ON a.id=r.reviewer_id
      LEFT JOIN sales_quotations q ON q.id=r.quotation_id AND q.company_id=r.company_id
      WHERE r.company_id=? ${financial ? "" : "AND r.applicant_id=?"} ${before ? "AND r.id<?" : ""}
      ORDER BY r.id DESC LIMIT 31`).bind(actor.id,businessToday(),companyId,...(financial ? [] : [actor.id]),...(before ? [before] : [])).all<CreditRecord>();
    const versions = financial && customerId ? (await tx.prepare(`SELECT v.revision,v.enabled,v.limit_amount::text AS "limit",v.grace_days AS "graceDays",
      u.display_name AS actor,v.reason,v.updated_at::text AS updated FROM order_credit_versions v JOIN users u ON u.id=v.actor_id
      WHERE v.company_id=? AND v.customer_id=? ORDER BY v.revision DESC LIMIT 5`).bind(companyId,customerId)
      .all<{revision: number; enabled: boolean; limit: string | null; graceDays: number | null; actor: string; reason: string; updated: string}>()).results : [];
    return { customers: customers.results.slice(0,50), products: products.slice(0,50), warehouses,
      moreCustomers: customers.results.length > 50, moreProducts: products.length > 50,
      records: records.results.slice(0,30), moreRecords: records.results.length>30, versions };
  });
}

type Request = {
  id: number; customer_id: number; applicant_id: number; amount: string; channel: CreditScope["channel"];
  quotation_id: number | null; quotation_revision: number | null; policy_revision: number; status: string;
};
const actionKeys = ["companyId","action","requestId","reason"];
async function savePolicy(tx: Db, companyId: number, actor: Actor, body: Row, reason: string) {
  assertOnlyKeys(body,[...actionKeys,"customerId","revision","enabled","limit","graceDays"]);
  const customerId = orderCheckId(body.customerId);
  const previous = await customerCreditPolicy(tx,companyId,customerId,"edit");
  if (body.revision !== previous.revision) throw conflict();
  if (typeof body.enabled !== "boolean") invalid("请选择是否启用");
  const enabled = body.enabled;
  const limit = body.limit == null || body.limit === "" ? null : amountText(body.limit,true);
  const grace = body.graceDays == null || body.graceDays === "" ? null : body.graceDays;
  if (grace !== null && (typeof grace !== "number" || !Number.isInteger(grace) || grace < 0 || grace > 3650))
    invalid("宽限期须为 0 至 3650 的整数天数");
  if (enabled && limit === null && grace === null) invalid("启用前请设置额度或逾期宽限期");
  if (previous.enabled === enabled && previous.limit === limit && previous.graceDays === grace) invalid("政策没有变化");
  const revision = previous.revision + 1;
  await tx.prepare(`INSERT INTO order_credit_policies(company_id,customer_id,revision,enabled,limit_amount,grace_days)
    VALUES (?,?,?,?,?,?) ON CONFLICT (company_id,customer_id) DO UPDATE SET revision=excluded.revision,
      enabled=excluded.enabled,limit_amount=excluded.limit_amount,grace_days=excluded.grace_days`)
    .bind(companyId,customerId,revision,enabled,limit,grace).run();
  await tx.prepare(`INSERT INTO order_credit_versions(company_id,customer_id,revision,enabled,limit_amount,grace_days,actor_id,reason)
    VALUES (?,?,?,?,?,?,?,?)`).bind(companyId,customerId,revision,enabled,limit,grace,actor.id,reason).run();
  await tx.prepare("UPDATE order_credit_requests SET status='expired' WHERE company_id=? AND customer_id=? AND status IN ('pending','approved')")
    .bind(companyId,customerId).run();
  await creditAudit(tx,companyId,actor,"credit_policy",customerId,{revision});
  return { customerId, revision };
}
async function applyCredit(tx: Db, companyId: number, actor: Actor, body: Row, reason: string) {
  assertOnlyKeys(body,[...scopeKeys,...actionKeys]);
  const s = readScope(body,companyId,actor);
  if (!canApply(actor,s)) throw forbidden();
  await verifyQuotation(tx,s,true);
  const policy = await customerCreditPolicy(tx,companyId,s.customerId,"share");
  await lockCreditLedger(tx,companyId);
  const risk = await customerCreditRisk(tx,s,policy);
  if (!risk.blocked) throw new AuthError("当前可以接单，无需特批",409,"credit_not_required");
  if (await matchingCreditRequest(tx,s,risk,true)) throw new AuthError("同一范围已有特批或待审申请，请刷新查看",409,"credit_exists");
  const request = await tx.prepare(`INSERT INTO order_credit_requests(company_id,customer_id,policy_revision,applicant_id,
    amount,channel,quotation_id,quotation_revision,reason) VALUES(?,?,?,?,?,?,?,?,?) RETURNING id`)
    .bind(companyId,s.customerId,policy.revision,actor.id,s.amount,s.channel,s.quotationId ?? null,s.quotationRevision ?? null,reason)
    .first<{id: number}>();
  if (!request) throw conflict();
  await creditAudit(tx,companyId,actor,"credit_apply",request.id,{customerId:s.customerId,channel:s.channel});
  return { id: request.id };
}
async function reviewCredit(tx: Db, companyId: number, actor: Actor, body: Row, reason: string, action: "approve" | "reject" | "revoke") {
  assertOnlyKeys(body,[...actionKeys,"id","signature"]);
  const id = orderCheckId(body.id);
  const req = await tx.prepare("SELECT *,amount::text AS amount FROM order_credit_requests WHERE company_id=? AND id=?")
    .bind(companyId,id).first<Request>();
  if (!req || req.status !== (action === "revoke" ? "approved" : "pending")) throw conflict();
  if (action === "approve" && req.applicant_id === actor.id)
    throw new AuthError("不能批准本人申请。请由另一位有财务更正权限的成员审核，单人公司可在客户授信政策中停用限制",403,"credit_self_approval");
  const s: CreditScope = { companyId, customerId:req.customer_id, actorId:req.applicant_id, amount:req.amount,
    channel:req.channel, quotationId:req.quotation_id, quotationRevision:req.quotation_revision };
  if (action === "approve") await verifyQuotation(tx,s,true);
  const policy = await customerCreditPolicy(tx,companyId,s.customerId,"share");
  if (!policy.enabled || policy.revision !== req.policy_revision) throw conflict();
  await lockCreditLedger(tx,companyId);
  const risk = await customerCreditRisk(tx,s,policy);
  if (action === "approve" && (!risk.blocked || body.signature !== purchaseRequestFingerprint(risk))) throw conflict();
  const status = {approve:"approved",reject:"rejected",revoke:"revoked"}[action];
  // Keep the original approval and risk limits when a manager later cancels it.
  const row = action === "revoke" ? await tx.prepare(`UPDATE order_credit_requests SET status='revoked'
    WHERE company_id=? AND id=? AND status='approved' AND expires_at>clock_timestamp() RETURNING id`)
    .bind(companyId,id).first() : await tx.prepare(`UPDATE order_credit_requests SET status=?,reviewer_id=?,review_reason=?,reviewed_at=clock_timestamp(),
      exposure_cap=?,overdue_cap=?,overdue_days_cap=?,expires_at=clock_timestamp()+interval '24 hours'
    WHERE company_id=? AND id=? AND status=? AND expires_at>clock_timestamp() RETURNING id`)
    .bind(status,actor.id,reason,risk.used,risk.overdue,risk.overdueDays,companyId,id,req.status).first();
  if (!row) throw conflict();
  await creditAudit(tx,companyId,actor,"credit_"+action,id,{customerId:s.customerId,channel:s.channel});
  return { id };
}

export async function changeOrderCredit(db: Db, companyId: number, actorId: number, body: Row) {
  const action = enumValue(body.action,["policy","apply","approve","reject","revoke"] as const,"接单操作");
  const requestId = requiredText(body.requestId,"请求编号",100), reason = requiredText(body.reason,"原因",300);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId) || reason.length<2) invalid("请提供有效的请求编号并填写至少两个字的原因");
  const hash = purchaseRequestFingerprint(body);
  return db.transaction(async tx => {
    const actor = await creditMember(tx,companyId,actorId,true);
    if (!actor) throw forbidden();
    requiredAccess(actor.permissions);
    if (action !== "apply" && !canDecideCredit(actor.permissions)) throw forbidden();
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-order-credit-actions-v1'),?)").bind(companyId).run();
    const previous = await tx.prepare("SELECT actor_id,request_hash,response_json FROM order_credit_operations WHERE company_id=? AND request_id=?")
      .bind(companyId,requestId).first<{actor_id: number; request_hash: string; response_json: Row}>();
    if (previous) {
      if (previous.actor_id !== actorId || previous.request_hash !== hash) throw conflict();
      const { action: _action, reason: _reason, ...response } = previous.response_json;
      void _action; void _reason;
      return { ...response, replayed: true };
    }
    const result = action === "policy" ? await savePolicy(tx,companyId,actor,body,reason)
      : action === "apply" ? await applyCredit(tx,companyId,actor,body,reason)
        : await reviewCredit(tx,companyId,actor,body,reason,action);
    await tx.prepare("INSERT INTO order_credit_operations(company_id,request_id,actor_id,request_hash,response_json) VALUES(?,?,?,?,?::jsonb)")
      .bind(companyId,requestId,actor.id,hash,JSON.stringify(action==="revoke" ? {...result,action,reason} : result)).run();
    return { ...result, replayed:false };
  });
}
