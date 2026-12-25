import type { PostgresDatabase as Db, PostgresBindValue } from "../db/postgres-compat";
import { AuthError, isCompanyRole, permissionsForMembership, type CompanyPermission } from "./auth";
import { businessToday } from "./business-date";
import { assertOnlyKeys, enumValue, optionalText, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { purchaseRequestFingerprint as fingerprint } from "./purchasing-input";
import { mutateQuotation } from "./quotation-service";
import { REPEAT_READ, previewRepeat, repeatCadence, validRule, type RepeatAction, type RepeatCustomer,
  type RepeatDue, type RepeatProduct, type RepeatReceipt, type RepeatResult, type RepeatSuggestion } from "./growth-repeat";

type Row = Record<string, unknown>;
type Filters = { companyId: number; customerId?: number; search?: string; product?: string; pending?: boolean; page?: number };
const PAGE = 12;
const conflict = (message: string) => new AuthError(message, 409, "repeat_conflict");
const invalid = (message: string) => new AuthError(message, 400, "invalid_repeat");
const numberId = (value: unknown, name: string) => {
  if ((typeof value !== "number" && typeof value !== "string") || !/^[1-9]\d{0,9}$/.test(String(value)) || Number(value) > 2147483647)
    throw invalid(name + "无效");
  return positiveInteger(value, name);
};
const pattern = (s: string) => "%" + s.replace(/[\\%_]/g, "\\$&") + "%";
const actionable = "c.status!='archived' AND g.status!='archived'";

export function checkRepeatAccess(permissions: readonly string[], action?: RepeatAction) {
  const needs: CompanyPermission[] = [...REPEAT_READ];
  if (action === "quote") needs.push("orders.write");
  if (action && action !== "quote") needs.push("customers.write");
  if (action === "approve" || action === "reject") needs.push("records.correct");
  if (needs.some(p => !permissions.includes(p))) throw new AuthError("当前角色没有执行此操作的权限", 403, "permission_denied");
}

export function parseRepeatQuery(params: URLSearchParams): Filters {
  for (const k of params.keys()) if (!["companyId","customerId","search","product","pending","page"].includes(k) || params.getAll(k).length > 1)
    throw invalid("复购查询参数错误或重复");
  const page = params.has("page") ? numberId(params.get("page"), "页码") : 1;
  if (page > 100000 || (params.has("pending") && !["0","1"].includes(params.get("pending")!))) throw invalid("查询范围无效");
  return { companyId: numberId(params.get("companyId"), "公司"),
    customerId: params.has("customerId") ? numberId(params.get("customerId"), "客户") : undefined,
    search: optionalText(params.get("search"), "客户搜索", 100), product: optionalText(params.get("product"), "商品搜索", 100),
    pending: params.get("pending") === "1", page };
}

async function customer(db: Db, companyId: number, customerId: number, lock = false) {
  const found = await db.prepare(`SELECT c.id,c.name,COALESCE(c.code,'') AS code FROM customers c
    JOIN customer_groups g ON g.company_id=c.company_id AND g.id=c.customer_group_id
    WHERE c.company_id=? AND c.id=? AND ${actionable} ${lock ? "FOR SHARE OF c,g" : ""}`)
    .bind(companyId, customerId).first<RepeatCustomer>();
  if (!found) throw new AuthError("客户不存在或已归档", 404, "repeat_customer_not_found");
  return found;
}

export async function readRepeat(db: Db, f: Filters): Promise<RepeatResult> {
  const today = businessToday(), term = pattern(f.search ?? "");
  const list = await db.prepare(`SELECT c.id,c.name,COALESCE(c.code,'') AS code FROM customers c
    JOIN customer_groups g ON g.company_id=c.company_id AND g.id=c.customer_group_id
    WHERE c.company_id=? AND ${actionable} AND (c.code ILIKE ? OR c.name ILIKE ?)
    ${f.pending ? "AND EXISTS (SELECT 1 FROM repeat_customer_rules r WHERE r.company_id=c.company_id AND r.customer_id=c.id AND r.state='pending')" : ""}
    ORDER BY CASE WHEN c.code=? THEN 0 WHEN c.name=? THEN 1 ELSE 2 END,c.name,c.id LIMIT 50`)
    .bind(f.companyId, term, term, f.search ?? "", f.search ?? "").all<RepeatCustomer>();
  const chosen = f.customerId ? await customer(db, f.companyId, f.customerId) : null;
  const products = chosen ? await recommendations(db, f, chosen, today) : [];
  const due = chosen || f.pending || !list.results.length ? [] : await dueCustomers(db, f, today);
  return { today, customer: chosen, customers: list.results, products: products.slice(0, PAGE),
    due: due.slice(0, PAGE), hasMore: products.length > PAGE || due.length > PAGE };
}

// Rank within each customer/SKU before removing fully returned or changed packs. The
// latest order must still be usable, even if older orders show a regular cadence.
async function dueCustomers(db: Db, f: Filters, today: string) {
  const term = pattern(f.search ?? "");
  const rows = await db.prepare(`WITH recent AS (
      SELECT o.customer_id,i.product_id,o.id AS order_id,o.order_date,p.unit,SUM(i.quantity) AS qty,
        bool_and(COALESCE(i.unit,'')=p.unit AND COALESCE(i.specification,'')=COALESCE(p.specification,'')) AS fits,
        row_number() OVER(PARTITION BY o.customer_id,i.product_id ORDER BY o.order_date DESC,o.id DESC) AS n
      FROM orders o JOIN order_items i ON i.company_id=o.company_id AND i.order_id=o.id
      JOIN customers c ON c.company_id=o.company_id AND c.id=o.customer_id
      JOIN customer_groups g ON g.company_id=c.company_id AND g.id=c.customer_group_id
      JOIN products p ON p.company_id=i.company_id AND p.id=i.product_id
      WHERE o.company_id=? AND o.status IN ('stored','completed') AND o.migration_mode='live' AND o.order_date<=?
        AND p.status='active' AND p.unit<>'' AND ${actionable} AND (c.name ILIKE ? OR c.code ILIKE ?)
      GROUP BY o.id,i.product_id,p.unit
    ), returned AS (
      SELECT h.order_id,l.product_id,SUM(l.quantity) AS qty,MIN(l.unit) AS first_unit,MAX(l.unit) AS last_unit
      FROM inventory_returns h JOIN inventory_return_lines l ON l.company_id=h.company_id AND l.return_id=h.id
      WHERE h.company_id=? AND h.kind='sales_return' AND l.kind='sales_return' GROUP BY h.order_id,l.product_id
    ), evidence AS (
      SELECT a.*,a.fits AND a.qty>COALESCE(r.qty,0) AND (r.qty IS NULL OR (a.unit=r.first_unit AND a.unit=r.last_unit)) AS usable,
        bool_or(r.qty IS NOT NULL) OVER(PARTITION BY a.customer_id,a.product_id) AS has_returns
      FROM recent a LEFT JOIN returned r ON a.order_id=r.order_id AND a.product_id=r.product_id WHERE a.n<=12
    ), days AS (
      SELECT customer_id,product_id,order_date,bool_or(n=1) AS latest,bool_or(has_returns) AS has_returns,
        order_date-lag(order_date) OVER(PARTITION BY customer_id,product_id ORDER BY order_date) AS gap
      FROM evidence WHERE usable GROUP BY customer_id,product_id,order_date
    ), periods AS (
      SELECT customer_id,product_id,MAX(order_date) AS last_day,COUNT(*)::integer AS days,
        ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY gap)::numeric)::integer AS span,bool_or(has_returns) AS has_returns
      FROM days GROUP BY customer_id,product_id HAVING COUNT(*)>=3 AND bool_or(latest)
    )
    SELECT c.id AS "customerId",c.code AS "customerCode",c.name AS "customerName",p.id AS "productId",p.code,p.name,
      (d.last_day+d.span)::text AS due,d.span AS "interval",d.days,d.has_returns AS returns
    FROM periods d JOIN customers c ON c.id=d.customer_id JOIN products p ON p.id=d.product_id AND p.company_id=c.company_id
    WHERE c.company_id=? AND d.last_day+d.span<=?
    ORDER BY d.last_day+d.span DESC,c.id,p.id LIMIT ? OFFSET ?`)
    .bind(f.companyId,today,term,term,f.companyId,f.companyId,today,PAGE+1,((f.page ?? 1)-1)*PAGE).all<RepeatDue>();
  return rows.results;
}

// Aggregate split lines before subtracting posted returns. Joining raw lines to returns would
// multiply both quantities. Bound the response to the latest twelve orders per displayed SKU.
async function recommendations(db: Db, f: Filters, chosen: RepeatCustomer, today: string, onlyProductId?: number) {
  const args: PostgresBindValue[] = [f.companyId, chosen.id, today];
  let filter = "";
  if (onlyProductId) { filter += " AND p.id=?"; args.push(onlyProductId); }
  if (f.product) {
    const term = pattern(f.product);
    filter += ` AND (p.name ILIKE ? OR p.code ILIKE ? OR EXISTS (
      SELECT 1 FROM repeat_customer_rules a WHERE a.company_id=p.company_id AND a.customer_id=o.customer_id
        AND a.product_id=p.id AND a.kind='alias' AND a.state='confirmed' AND a.product_revision=p.revision AND a.label ILIKE ?))`;
    args.push(term, term, term);
  }
  if (f.pending) filter += ` AND EXISTS (SELECT 1 FROM repeat_customer_rules a WHERE a.company_id=p.company_id
    AND a.customer_id=o.customer_id AND a.product_id=p.id AND a.state='pending')`;
  const result = await db.prepare(`WITH purchases AS (
      SELECT o.company_id,o.customer_id,o.order_date,o.id AS order_id,o.order_number,i.product_id,MAX(p.code) AS product_code,
        SUM(i.quantity) AS qty, MIN(COALESCE(i.unit,'')) AS unit, MIN(COALESCE(i.specification,'')) AS spec,
        COUNT(DISTINCT COALESCE(i.unit,''))=1 AND COUNT(DISTINCT COALESCE(i.specification,''))=1 AS compatible,
        CASE WHEN MIN(i.unit_price)=MAX(i.unit_price) AND MIN(i.unit_price)>0
          AND bool_and(round(i.unit_price*i.quantity,2)=i.amount_including_tax) THEN MIN(i.unit_price)::text END AS price,
        CASE WHEN MIN(i.tax_rate)=MAX(i.tax_rate) THEN MIN(i.tax_rate)::text END AS rate
      FROM orders o JOIN order_items i ON i.company_id=o.company_id AND i.order_id=o.id
      JOIN products p ON p.company_id=i.company_id AND p.id=i.product_id
      WHERE o.company_id=? AND o.customer_id=? AND o.order_date<=? AND o.status IN ('stored','completed')
        AND o.migration_mode='live' ${filter}
      GROUP BY o.id,i.product_id
    ), page AS (
      SELECT product_id, MAX(order_date) AS latest FROM purchases GROUP BY product_id
      ORDER BY (MAX(product_code)=?) DESC,latest DESC,product_id LIMIT ? OFFSET ?
    ), ranked AS (
      SELECT a.*, ROW_NUMBER() OVER(PARTITION BY a.product_id ORDER BY a.order_date DESC,a.order_id DESC) AS n
      FROM purchases a JOIN page b ON b.product_id=a.product_id
    ), evidence AS (
      SELECT a.product_id, a.company_id, a.customer_id,
        jsonb_agg(jsonb_build_object(
          'date',a.order_date::text,'orderId',a.order_id,'orderNumber',a.order_number,
          'quantity',a.qty::text,'unit',a.unit,'spec',a.spec,'unitPrice',a.price,'taxRate',a.rate,
          'returnId',r.last_id,'returned',COALESCE(r.qty,0)::text,'net',(a.qty-COALESCE(r.qty,0))::text,
          'consistent',a.compatible AND COALESCE(r.ok,true)
        ) ORDER BY a.n) AS history
      FROM ranked a LEFT JOIN LATERAL (
        SELECT SUM(l.quantity) AS qty, MAX(h.id) AS last_id, bool_and(l.unit=a.unit) AS ok
        FROM inventory_returns h JOIN inventory_return_lines l ON l.company_id=h.company_id AND l.return_id=h.id
        WHERE h.company_id=a.company_id AND h.order_id=a.order_id AND l.product_id=a.product_id
          AND h.kind='sales_return' AND l.kind='sales_return'
      ) r ON true WHERE a.n<=12 GROUP BY a.product_id,a.company_id,a.customer_id
    ) SELECT p.id,p.code,p.name,p.revision,p.status='active' AS active,p.tax_rate::text AS "taxRate",
      COALESCE(p.unit,'') AS unit,COALESCE(p.specification,'') AS spec,e.history,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id',r.id,'kind',r.kind,'label',r.label,'factor',r.factor::text,
        'state',r.state,'revision',r.revision,'createdBy',r.created_by,'productRevision',r.product_revision,
        'baseUnit',r.base_unit) ORDER BY r.id) FROM repeat_customer_rules r
        WHERE r.company_id=e.company_id AND r.customer_id=e.customer_id AND r.product_id=p.id
          AND r.state IN ('confirmed','approved','pending')),'[]'::jsonb) AS rules
    FROM evidence e JOIN products p ON p.company_id=e.company_id AND p.id=e.product_id
    JOIN page b ON b.product_id=p.id ORDER BY b.latest DESC,p.id`)
    .bind(...args, f.product ?? "", PAGE + 1, ((f.page ?? 1) - 1) * PAGE).all<RepeatProduct>();
  return result.results.map(p => ({ ...p, snapshot: fingerprint({ companyId: f.companyId, chosen, today, p }), cadence: repeatCadence(p, today) }));
}

const common = ["companyId","customerId","productId","action","requestId","snapshot","confirmed"];
const fields = {
  alias: ["label"], propose: ["label","factor"], approve: ["ruleId","revision"], reject: ["ruleId","revision"],
  revoke: ["ruleId","revision"], quote: ["quantity","unit","phrase","unitPrice","taxRate","validUntil"],
};
export function repeatAction(body: Row) {
  const action = enumValue(body.action, ["alias","propose","approve","reject","revoke","quote"] as const, "复购操作");
  assertOnlyKeys(body, [...common, ...fields[action]]);
  if (body.confirmed !== true) throw invalid("请先核对并确认本次操作");
  const requestId = requiredText(body.requestId,"请求标识",80);
  if (!/^[\w-]{8,80}$/.test(requestId)) throw invalid("请求标识无效");
  return { action, requestId, companyId: numberId(body.companyId,"公司"), customerId: numberId(body.customerId,"客户"),
    productId: numberId(body.productId,"商品"), snapshot: requiredText(body.snapshot, "核对版本", 64) };
}

export async function mutateRepeat(db: Db, actorId: number, body: Row): Promise<RepeatReceipt> {
  const { action, requestId, companyId, customerId, productId, snapshot } = repeatAction(body);
  const hash = fingerprint(body);
  return db.transaction(async tx => {
    const member = await tx.prepare(`SELECT m.role,m.access_policy,u.display_name FROM companies c
      JOIN company_members m ON m.company_id=c.id JOIN users u ON u.id=m.user_id
      WHERE c.id=? AND m.user_id=? AND c.status='active' AND m.status='active' AND u.status='active'
      AND u.must_change_password=0 FOR UPDATE OF c FOR SHARE OF m,u`).bind(companyId, actorId).first<Row>();
    if (!member || !isCompanyRole(member.role)) throw new AuthError("没有当前公司权限", 403, "permission_denied");
    const permissions = permissionsForMembership(member.role, member.access_policy);
    checkRepeatAccess(permissions, action);
    const actor = { id: actorId, displayName: String(member.display_name), canApprove: permissions.includes("records.correct") };
    const receipt = await tx.prepare("SELECT actor_user_id,request_hash,response_json FROM repeat_requests WHERE company_id=? AND request_id=?")
      .bind(companyId, requestId).first<{ actor_user_id: number; request_hash: string; response_json: RepeatReceipt }>();
    if (receipt) {
      if (receipt.actor_user_id !== actorId || receipt.request_hash !== hash) throw conflict("请求标识已用于其他操作");
      return { ...receipt.response_json, replayed: true };
    }
    const chosen = await customer(tx, companyId, customerId, true), today = businessToday();
    await tx.prepare("SELECT id FROM products WHERE company_id=? AND id=? FOR SHARE").bind(companyId, productId).first();
    // Sales returns and order corrections lock the originating order before they write.
    await tx.prepare(`SELECT o.id FROM orders o WHERE o.company_id=? AND o.customer_id=? AND o.order_date<=?
      AND o.status IN ('stored','completed') AND o.migration_mode='live'
      AND EXISTS (SELECT 1 FROM order_items i WHERE i.company_id=o.company_id AND i.order_id=o.id AND i.product_id=?)
      ORDER BY o.order_date DESC,o.id DESC LIMIT 12 FOR SHARE OF o`).bind(companyId, customerId, today, productId).all();
    const [p] = await recommendations(tx, { companyId }, chosen, today, productId);
    if (!p || p.snapshot !== snapshot) throw conflict("客户、商品、订单、退货或规则已变化，请刷新后重新核对");
    const result: RepeatReceipt = { ok: true, replayed: false };
    let quoteKey: string | null = null;
    let detail: Row;
    if (action === "quote") {
      const input = { phrase: optionalText(body.phrase, "复购原话", 120), quantity: optionalText(body.quantity,"数量",20),
        unit: optionalText(body.unit,"单位",32), unitPrice: requiredText(body.unitPrice,"含税单价",20), taxRate: requiredText(body.taxRate,"税率",10) };
      const validUntil = requiredText(body.validUntil,"有效期",10);
      let preview;
      try { preview = previewRepeat(p, input); } catch (e) { throw invalid((e as Error).message); }
      if (preview.term) await assertUniqueTerm(tx, companyId, customerId, productId, preview.term);
      const { line, unit, quantity, factor } = preview;
      const sourceId = p.history[0].orderId;
      quoteKey = fingerprint({ customerId, productId, productRevision: p.revision, sourceId, today, validUntil, line });
      const old = await tx.prepare(`SELECT q.id,q.quote_number FROM repeat_requests r JOIN sales_quotations q
        ON q.company_id=r.company_id AND q.id=r.quotation_id WHERE r.company_id=? AND r.quote_key=?
        AND q.customer_id=? AND q.status='draft' AND q.revision=1 LIMIT 1`)
        .bind(companyId, quoteKey, customerId).first<{ id: number; quote_number: string }>();
      if (old) {
        result.quotationId = old.id; result.quoteNumber = old.quote_number; result.replayed = true;
      } else {
        const created = await mutateQuotation(tx, companyId, actor, { action: "create", companyId, customerId,
          requestId: "repeat_" + requestId, quoteDate: today, validUntil, taxRate: line.taxRate, reason: "复购核对后建立报价草稿",
          lines: [{ productId, unit: p.unit, quantity: line.quantity, unitPrice: line.unitPrice }] });
        if (created.replayed) throw conflict("此报价请求编号已使用，请重新核对");
        result.quotationId = created.quotation.id; result.quoteNumber = created.quotation.quoteNumber;
      }
      result.amount = line.amountIncludingTax;
      detail = { sourceId, quantity, unit, factor, baseQuantity: line.quantity, quotationId: result.quotationId, replayed: result.replayed };
    } else {
      const changed = await changeRule(tx, companyId, customerId, actor, p, action, body);
      result.ruleId = changed.ruleId; detail = changed;
    }
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES(?,?,?,?,?,?,?)")
      .bind(companyId, actor.id, actor.displayName, "repeat_" + action, "repeat_customer",
        String(customerId), safeAuditJson({ productId, productRevision: p.revision, ...detail })).run();
    await tx.prepare(`INSERT INTO repeat_requests(company_id,request_id,actor_user_id,request_hash,response_json,quote_key,quotation_id)
      VALUES(?,?,?,?,?::jsonb,?,?)`).bind(companyId, requestId, actorId, hash, JSON.stringify(result), quoteKey, result.quotationId ?? null).run();
    return result;
  });
}

async function assertUniqueTerm(db: Db, companyId: number, customerId: number, productId: number, term: string) {
  const other = await db.prepare(`SELECT id FROM products WHERE company_id=? AND id<>?
    AND (lower(name)=lower(?) OR lower(code)=lower(?))
    UNION ALL SELECT product_id FROM repeat_customer_rules WHERE company_id=? AND customer_id=? AND product_id<>?
    AND kind='alias' AND state='confirmed' AND lower(label)=lower(?) LIMIT 1`)
    .bind(companyId, productId, term, term, companyId, customerId, productId, term).first();
  if (other) throw conflict("名称、编码或别名对应多种商品，请核实后改用唯一商品编码");
}

async function changeRule(db: Db, companyId: number, customerId: number, actor: { id: number; canApprove: boolean },
  p: RepeatSuggestion, action: Exclude<RepeatAction, "quote">, body: Row) {
  if (action === "alias" || action === "propose") {
    if (!p.active || !p.unit) throw conflict("请先核对商品状态及单位");
    if (p.rules.length >= 20) throw conflict("当前商品最多保留 20 条规则，请先撤销失效规则");
    const pack = action === "propose", label = requiredText(body.label,"客户叫法或包装单位",pack ? 16 : 80);
    if (/[\x00-\x1f\x7f]/.test(label)) throw invalid("叫法含无效字符");
    const factor = pack ? requiredText(body.factor,"包装倍数",13) : null;
    if (pack) {
      if (!/^[\p{L}]{1,16}$/u.test(label) || label.toLowerCase() === p.unit.toLowerCase()) throw invalid("请输入不同于档案单位的包装名称");
      if (!factor || !/^\d{1,8}(?:\.\d{1,4})?$/.test(factor) || Number(factor) <= 0) throw invalid("包装倍数须大于零，最多 8 位整数和 4 位小数");
    } else await assertUniqueTerm(db, companyId, customerId, p.id, label);
    const row = await db.prepare(`INSERT INTO repeat_customer_rules(company_id,customer_id,product_id,product_revision,
      base_unit,kind,label,factor,state,created_by) VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING id`)
      .bind(companyId, customerId, p.id, p.revision, p.unit, pack ? "pack" : "alias", label, factor,
        pack ? "pending" : "confirmed", actor.id).first<{ id: number }>();
    return { ruleId: row!.id, label, factor, unit: p.unit };
  }
  const id = numberId(body.ruleId,"规则"), revision = numberId(body.revision,"规则版本");
  const rule = p.rules.find(r => r.id === id && r.revision === revision);
  if (!rule) throw conflict("规则已处理或已变更，请刷新");
  if (action === "revoke") {
    if (!actor.canApprove && (actor.id !== rule.createdBy || rule.state === "approved"))
      throw new AuthError("只能撤销自己未获批的申请或本人确认的别名",403,"permission_denied");
    await db.prepare("UPDATE repeat_customer_rules SET state='revoked',revision=revision+1 WHERE company_id=? AND id=? AND revision=?")
      .bind(companyId, id, revision).run();
  } else {
    if (rule.state !== "pending" || rule.kind !== "pack") throw conflict("只能审核待处理的包装申请");
    if (rule.createdBy === actor.id) throw new AuthError("申请人不能审核自己的包装换算",403,"repeat_self_review");
    if (action === "approve" && !validRule(p, rule)) throw conflict("商品状态或版本已变化，请驳回后重新申请");
    await db.prepare(`UPDATE repeat_customer_rules SET state=?,reviewed_by=?,reviewed_at=now(),revision=revision+1
      WHERE company_id=? AND id=? AND revision=?`)
      .bind(action === "approve" ? "approved" : "rejected", actor.id, companyId, id, revision).run();
  }
  return { ruleId: id, revision, label: rule.label, factor: rule.factor, unit: rule.baseUnit };
}
