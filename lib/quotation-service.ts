import { enforceOrderCredit } from "./order-credit";
import { checkConversionReceipt } from "./quotation-receipt-service";
import { lockQuoteReservation, parseQuoteReservation, reserveConvertedQuote } from "./quotation-reservation";
import { randomUUID } from "node:crypto";
import type { PostgresDatabase, PostgresBindValue } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { assertOnlyKeys, enumValue, jsonRecord, jsonRecordForResponse, protectLoadedCustomValues, optionalPositiveInteger, optionalText, plainObject, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { purchaseRequestFingerprint } from "./purchasing-input";
import { QUOTATION_ACTIONS, QUOTATION_STATUSES, quotationDate, quotationLine, quotationRate, quotationTotals } from "./quotation-input";

type Db = PostgresDatabase; type Row = Record<string, unknown>;
export type QuotationActor = { id: number; displayName: string; canApprove: boolean };
const BASE = ["companyId", "action", "requestId", "id", "revision", "reason"];
const EDIT_FIELDS = ["customerId", "orgUnitId", "opportunityId", "quoteDate", "validUntil", "taxRate", "notes", "lines", "customValues"];
const quoteSelect = `SELECT q.*,q.tax_rate::text AS tax_rate,c.name AS customer_name,g.name AS customer_group_name,u.name AS org_unit_name,
  p.title AS opportunity_title,cu.display_name AS created_by,au.display_name AS approved_by,o.order_number AS converted_order_number,
  (SELECT COALESCE(SUM(l.amount_including_tax),0)::text FROM sales_quotation_lines l WHERE l.quotation_id=q.id AND l.company_id=q.company_id) AS amount_including_tax,
  (SELECT COALESCE(SUM(l.amount_excluding_tax),0)::text FROM sales_quotation_lines l WHERE l.quotation_id=q.id AND l.company_id=q.company_id) AS amount_excluding_tax,
  (SELECT COALESCE(SUM(l.tax_amount),0)::text FROM sales_quotation_lines l WHERE l.quotation_id=q.id AND l.company_id=q.company_id) AS tax_amount
  FROM sales_quotations q JOIN customers c ON c.id=q.customer_id AND c.company_id=q.company_id
  JOIN customer_groups g ON g.id=q.customer_group_id AND g.company_id=q.company_id
  LEFT JOIN customer_org_units u ON u.id=q.org_unit_id AND u.company_id=q.company_id
  LEFT JOIN crm_opportunities p ON p.id=q.opportunity_id AND p.company_id=q.company_id
  JOIN users cu ON cu.id=q.created_by_user_id LEFT JOIN users au ON au.id=q.approved_by_user_id
  LEFT JOIN orders o ON o.id=q.converted_order_id AND o.company_id=q.company_id`;

export async function getQuotations(db: Db, companyId: number, params: URLSearchParams) {
  const options = await getOptions(db, companyId, params);
  if (params.get("optionsOnly") === "1") return { options };
  if (params.get("id")) return { quotation: await getQuotation(db, companyId, positiveInteger(params.get("id"), "报价单"), true), options };
  const page = Math.min(positiveInteger(params.get("page") || 1, "页码"), 1_000_000), pageSize = Math.min(positiveInteger(params.get("pageSize") || 20, "每页条数"), 100);
  const query = optionalText(params.get("q"), "搜索词", 120), status = params.get("status") ? enumValue(params.get("status"), QUOTATION_STATUSES, "报价状态") : "";
  const bindings: PostgresBindValue[] = [companyId]; let where = "q.company_id=?";
  if (params.get("customerId")) { where += " AND q.customer_id=?"; bindings.push(positiveInteger(params.get("customerId"), "客户")); }
  if (status) { where += " AND q.status=?"; bindings.push(status); }
  if (query) { where += " AND (q.quote_number ILIKE ? OR c.name ILIKE ?)"; bindings.push(`%${query}%`, `%${query}%`); }
  const count = await db.prepare(`SELECT COUNT(*)::integer AS total FROM sales_quotations q JOIN customers c ON c.id=q.customer_id AND c.company_id=q.company_id WHERE ${where}`).bind(...bindings).first<Row>();
  const records = await db.prepare(`${quoteSelect} WHERE ${where} ORDER BY q.quote_date DESC,q.id DESC LIMIT ? OFFSET ?`).bind(...bindings, pageSize, (page - 1) * pageSize).all<Row>();
  return { quotations: await Promise.all(records.results.map(async row => ({ ...mapQuote(row), customValues: await jsonRecordForResponse(row.custom_values_json) }))), total: Number(count?.total ?? 0), page, pageSize, options };
}
async function getOptions(db: Db, companyId: number, params: URLSearchParams) {
  const productQuery = optionalText(params.get("productQuery"), "商品搜索", 120), customerQuery = optionalText(params.get("customerQuery"), "客户搜索", 120);
  const customerId = optionalPositiveInteger(params.get("customerId"), "客户");
  // Only callers with paging controls opt in. Existing quotation forms keep their 100 options.
  const page = params.has("productPage") ? positiveInteger(params.get("productPage"), "商品页码") : null;
  if (page && page > 1_000_000) throw new AuthError("商品页码过大", 400, "invalid_product_page");
  const size = page ? 30 : 100;
  const term = page ? productQuery.replace(/[\\%_]/g, "\\$&") : productQuery;
  const pattern = "%" + term + "%";
  const rankCode = page && productQuery;
  const order = rankCode
    ? "CASE WHEN code=? THEN 0 WHEN UPPER(code)=UPPER(?) THEN 1 ELSE 2 END,code,id"
    : "code,id";
  const customers = await db.prepare(`SELECT c.id,c.code,c.name FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
    WHERE c.company_id=? AND c.status!='archived' AND g.status!='archived' AND (?='' OR c.name ILIKE ? OR c.code ILIKE ?) ORDER BY c.name,c.id LIMIT 100`)
    .bind(companyId, customerQuery, `%${customerQuery}%`, `%${customerQuery}%`).all<Row>();
  const products = await db.prepare(`SELECT id,code,name,specification,unit,tax_rate::text AS tax_rate FROM products WHERE company_id=? AND status='active'
    AND (?='' OR code ILIKE ? OR name ILIKE ? OR COALESCE(specification,'') ILIKE ?) ORDER BY ${order} ${page ? "LIMIT ? OFFSET ?" : "LIMIT 100"}`)
    .bind(companyId, productQuery, pattern, pattern, pattern, ...(rankCode ? [productQuery, productQuery] : []),
      ...(page ? [size + 1, (page - 1) * size] : [])).all<Row>();
  const units = customerId ? await db.prepare("SELECT id,name,code FROM customer_org_units WHERE company_id=? AND customer_id=? AND status!='archived' ORDER BY code,id").bind(companyId, customerId).all<Row>() : { results: [] as Row[] };
  const opportunities = customerId ? await db.prepare("SELECT id,title FROM crm_opportunities WHERE company_id=? AND customer_id=? AND status='active' ORDER BY updated_at DESC,id DESC LIMIT 100").bind(companyId, customerId).all<Row>() : { results: [] as Row[] };
  return { customers: customers.results.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name) })),
    ...(page ? { productPage: { page, query: productQuery, count: Math.min(products.results.length, size), hasMore: products.results.length > size } } : {}),
    products: products.results.slice(0, size).map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name), specification: String(row.specification ?? ""), unit: String(row.unit ?? ""), taxRate: String(row.tax_rate ?? "0") })),
    units: units.results.map(row => ({ id: Number(row.id), name: String(row.name), code: String(row.code) })),
    opportunities: opportunities.results.map(row => ({ id: Number(row.id), title: String(row.title) })) };
}
// Keep the protected objects intact in both immutable snapshots and idempotency receipts.
// Only the authorized response path opens the fields, never the customer-facing document.
async function storedQuotation(db: Db, companyId: number, id: number) {
  const quote = await db.prepare(`${quoteSelect} WHERE q.company_id=? AND q.id=?`).bind(companyId, id).first<Row>();
  if (!quote) throw new AuthError("报价不存在或不属于当前公司", 404, "quotation_not_found");
  const lines = await db.prepare(`SELECT *,quantity::text AS quantity,unit_price::text AS unit_price,tax_rate::text AS tax_rate,
    amount_excluding_tax::text AS amount_excluding_tax,tax_amount::text AS tax_amount,amount_including_tax::text AS amount_including_tax
    FROM sales_quotation_lines WHERE company_id=? AND quotation_id=? ORDER BY line_number`).bind(companyId, id).all<Row>();
  const labels: Record<string, string> = {}, lineLabels: Record<string, string> = {};
  const catalog = await db.prepare(`SELECT field_key,label,entity_type FROM custom_field_definitions
    WHERE company_id=? AND entity_type IN ('quotation','quotation_item') ORDER BY sort_order,id`).bind(companyId).all<Row>();
  for (const field of catalog.results) {
    const map = field.entity_type === "quotation" ? labels : lineLabels;
    map[String(field.field_key)] = String(field.label);
  }
  return { ...mapQuote(quote), customLabels: labels, lineCustomLabels: lineLabels,
    customValues: quote.custom_values_json, lines: lines.results.map(line => ({ customValues: line.custom_values_json, id: Number(line.id), lineNumber: Number(line.line_number), productId: Number(line.product_id), productCode: String(line.product_code),
    productName: String(line.product_name), specification: String(line.specification), unit: String(line.unit), quantity: String(line.quantity), unitPrice: String(line.unit_price), taxRate: String(line.tax_rate),
    amountIncludingTax: String(line.amount_including_tax), amountExcludingTax: String(line.amount_excluding_tax), taxAmount: String(line.tax_amount), notes: String(line.notes) })) };
}

type StoredQuotation = Awaited<ReturnType<typeof storedQuotation>>;
async function quotationForResponse(quote: StoredQuotation) {
  const lines = await Promise.all(quote.lines.map(async line => ({
    ...line, customValues: await jsonRecordForResponse(line.customValues),
  })));
  return { ...quote, customValues: await jsonRecordForResponse(quote.customValues), lines };
}

export async function getQuotation(db: Db, companyId: number, id: number, history = false) {
  const quote = await quotationForResponse(await storedQuotation(db, companyId, id));
  if (!history) return quote;
  const versions = await db.prepare(`SELECT v.revision,v.action,v.reason,v.snapshot_json,v.created_at,u.display_name AS actor FROM sales_quotation_versions v
    JOIN users u ON u.id=v.actor_user_id WHERE v.company_id=? AND v.quotation_id=? ORDER BY revision DESC LIMIT 100`).bind(companyId, id).all<Row>();
  const snapshots = [];
  for (const row of versions.results) {
    const stored = typeof row.snapshot_json === "string" ? JSON.parse(row.snapshot_json) : row.snapshot_json;
    snapshots.push({ revision: Number(row.revision), action: String(row.action), reason: String(row.reason),
      actor: String(row.actor), createdAt: String(row.created_at), snapshot: await quotationForResponse(stored as StoredQuotation) });
  }
  return { ...quote, versions: snapshots };
}
function mapQuote(row: Row) {
  return { id: Number(row.id), quoteNumber: String(row.quote_number), customerId: Number(row.customer_id), customerGroupId: Number(row.customer_group_id), customerName: String(row.customer_name),
    customerGroupName: String(row.customer_group_name), orgUnitId: row.org_unit_id == null ? null : Number(row.org_unit_id), orgUnitName: String(row.org_unit_name ?? ""),
    opportunityId: row.opportunity_id == null ? null : Number(row.opportunity_id), opportunityTitle: String(row.opportunity_title ?? ""), quoteDate: String(row.quote_date), validUntil: String(row.valid_until),
    taxRate: String(row.tax_rate), status: String(row.status), revision: Number(row.revision), notes: String(row.notes), createdByUserId: Number(row.created_by_user_id), createdBy: String(row.created_by),
    approvedBy: String(row.approved_by ?? ""), approvedAt: row.approved_at == null ? null : String(row.approved_at), convertedOrderId: row.converted_order_id == null ? null : Number(row.converted_order_id),
    convertedOrderNumber: String(row.converted_order_number ?? ""), amountIncludingTax: String(row.amount_including_tax), amountExcludingTax: String(row.amount_excluding_tax), taxAmount: String(row.tax_amount),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at), expired: String(row.valid_until) < businessToday() };
}

export async function mutateQuotation(db: Db, companyId: number, actor: QuotationActor, payload: Row) {
  const action = enumValue(payload.action, QUOTATION_ACTIONS, "报价操作"), requestId = requiredText(payload.requestId, "请求标识", 100);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new AuthError("请求标识无效", 400, "quotation_request_invalid");
  assertOnlyKeys(payload, [...BASE, ...(["create", "edit"].includes(action) ? EDIT_FIELDS : action === "convert" ? ["orderDate","reservation"] : [])]);
  const plan = Object.hasOwn(payload,"reservation") ? parseQuoteReservation(payload.reservation) : undefined;
  if (["approve", "return"].includes(action) && !actor.canApprove) throw new AuthError("审核报价需要管理员权限", 403, "quotation_approval_forbidden");
  const reason = action === "create" ? optionalText(payload.reason, "原因", 500) || "新增销售报价" : requiredText(payload.reason, "操作原因", 500);
  const hash = purchaseRequestFingerprint(payload);
  return db.transaction(async tx => {
    if (plan) await lockQuoteReservation(tx,companyId,actor.id);
    // Conversion must coexist with settlement writers taking a shared company
    // lock. Other quote actions retain their exclusive lock. Serialize the
    // converting peers before consulting the idempotency receipt.
    const company = await tx.prepare(action === "convert"
      ? "SELECT id FROM companies WHERE id=? AND status='active' FOR SHARE"
      : "SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
    if (!company) throw new AuthError("公司不存在或已停用", 404, "company_not_found");
    if (action === "convert") await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-quote-convert-v1'),?)").bind(companyId).run();
    const previous = await tx.prepare("SELECT request_hash,actor_user_id,response_json FROM sales_quotation_requests WHERE company_id=? AND request_id=?").bind(companyId, requestId).first<Row>();
    if (previous) {
      if (previous.request_hash !== hash || Number(previous.actor_user_id) !== actor.id) throw new AuthError("请求标识已用于其他操作，请刷新后重试", 409, "quotation_idempotency_conflict");
      const receipt = typeof previous.response_json === "string" ? JSON.parse(previous.response_json) : previous.response_json as Row;
      return { ...receipt, quotation: await quotationForResponse(receipt.quotation as StoredQuotation), replayed: true };
    }
    const before = action === "create" ? null : await tx.prepare("SELECT *,tax_rate::text AS tax_rate FROM sales_quotations WHERE company_id=? AND id=? FOR UPDATE").bind(companyId, positiveInteger(payload.id, "报价编号")).first<Row>();
    if (action !== "create" && !before) throw new AuthError("报价不存在或不属于当前公司", 404, "quotation_not_found");
    if (before && Number(before.revision) !== positiveInteger(payload.revision, "报价版本")) throw new AuthError("报价已变化，请刷新后重试", 409, "quotation_revision_conflict");
    if (before && ["converted", "cancelled"].includes(String(before.status))) throw new AuthError(before.status === "converted" ? "报价已转单，不能再次转换或修改；后续请在销售订单处理" : "报价已作废，不可修改", 409, "quotation_terminal");
    if (before && ["edit", "submit", "cancel"].includes(action) && !actor.canApprove && Number(before.created_by_user_id) !== actor.id) throw new AuthError("只有制单人或管理员可以处理此报价", 403, "quotation_owner_required");
    let id: number;
    let reservation: Awaited<ReturnType<typeof reserveConvertedQuote>> | undefined;
    if (action === "create" || action === "edit") {
      if (before && before.status !== "draft") throw new AuthError("只有草稿可编辑，请先退回草稿", 409, "quotation_not_draft");
      id = await saveDraft(tx, companyId, actor, payload, before);
    } else {
      id = Number(before!.id);
      if (action === "cancel") {
        if (before!.status === "approved" && !actor.canApprove) throw new AuthError("作废已批准报价需要管理员权限", 403, "quotation_approval_forbidden");
        await tx.prepare("UPDATE sales_quotations SET status='cancelled',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND id=?").bind(companyId, id).run();
      } else if (action === "return") {
        if (before!.status !== "submitted") throw new AuthError("只有待审核报价可以退回草稿", 409, "quotation_not_submitted");
        await tx.prepare("UPDATE sales_quotations SET status='draft',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND id=?").bind(companyId, id).run();
      } else {
        await validateUsable(tx, companyId, before!);
        if (action === "submit") {
          if (before!.status !== "draft") throw new AuthError("只有草稿可提交审核", 409, "quotation_not_draft");
          await tx.prepare("UPDATE sales_quotations SET status='submitted',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND id=?").bind(companyId, id).run();
        } else if (action === "approve") {
          if (before!.status !== "submitted") throw new AuthError("只有待审核报价可以批准", 409, "quotation_not_submitted");
          await tx.prepare("UPDATE sales_quotations SET status='approved',approved_by_user_id=?,approved_at=CURRENT_TIMESTAMP,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND id=?").bind(actor.id, companyId, id).run();
        } else {
          if (before!.status !== "approved") throw new AuthError("报价必须先由管理员批准才能转单", 409, "quotation_not_approved");
          const date = dateInput(payload.orderDate, "订单日期");
          if (date < String(before!.quote_date) || date < businessToday(new Date(String(before!.approved_at))) || date > businessToday() || date > String(before!.valid_until)) throw new AuthError("订单日期不得早于报价或审核日期，不得晚于今天或报价有效期", 400, "quotation_order_date_invalid");
          reservation = await convertToOrder(tx, companyId, actor, before!, date, reason, requestId, plan);
        }
      }
    }
    const quote = await storedQuotation(tx, companyId, id);
    await tx.prepare("INSERT INTO sales_quotation_versions(company_id,quotation_id,revision,action,reason,snapshot_json,actor_user_id) VALUES (?,?,?,?,?,?::jsonb,?)")
      .bind(companyId, id, quote.revision, action, reason, JSON.stringify(quote), actor.id).run();
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
      .bind(companyId, actor.id, actor.displayName, action, "sales_quotation", String(id), safeAuditJson({ reason, quoteNumber: quote.quoteNumber, previousRevision: before?.revision ?? 0, revision: quote.revision, status: quote.status, orderId: quote.convertedOrderId, amountIncludingTax: quote.amountIncludingTax })).run();
    const response = { ok: true, quotation: quote, replayed: false };
    const receipt = reservation ? { ...response, reservation } : response;
    await tx.prepare("INSERT INTO sales_quotation_requests(company_id,request_id,request_hash,actor_user_id,response_json) VALUES (?,?,?,?,?::jsonb)").bind(companyId, requestId, hash, actor.id, JSON.stringify(receipt)).run();
    return { ...receipt, quotation: await quotationForResponse(quote) };
  });
}
async function saveDraft(db: Db, companyId: number, actor: QuotationActor, body: Row, before: Row | null) {
  const customerId = positiveInteger(body.customerId, "客户"), orgUnitId = optionalPositiveInteger(body.orgUnitId, "采购部门"), opportunityId = optionalPositiveInteger(body.opportunityId, "商机");
  const customer = await validateReferences(db, companyId, customerId, orgUnitId, opportunityId);
  const quoteDate = dateInput(body.quoteDate, "报价日期"), validUntil = dateInput(body.validUntil, "有效期");
  if (quoteDate > businessToday() || validUntil < quoteDate) throw new AuthError("报价日期不得晚于今天，有效期不得早于报价日期", 400, "quotation_date_invalid");
  let taxRate: string; try { taxRate = quotationRate(body.taxRate); } catch (error) { throw new AuthError((error as Error).message, 400, "quotation_rate_invalid"); }
  const notes = optionalText(body.notes, "备注", 3000);
  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 200) throw new AuthError("报价需要 1 至 200 行商品", 400, "quotation_lines_invalid");
  // A single catalogue lock covers both levels and up to 200 lines.
  const { results: fields } = await db.prepare(`SELECT entity_type,field_key,label,data_type,required,options_json,validation_json
    FROM custom_field_definitions WHERE company_id=? AND entity_type IN ('quotation','quotation_item')
    AND status='active' ORDER BY sort_order,id FOR SHARE`).bind(companyId).all<Row>();
  const headerFields = fields.filter(f => f.entity_type === "quotation");
  const lineFields = fields.filter(f => f.entity_type === "quotation_item");
  const supplied = jsonRecord(body.customValues,"报价单自定义字段");
  const headerValues = await protectLoadedCustomValues(supplied, jsonRecord({
    ...await jsonRecordForResponse(before?.custom_values_json), ...supplied,
  }, "报价单自定义字段"), headerFields);
  // A draft rewrite re-creates line IDs. Match against the original quote by ID before
  // deletion so removing/reordering lines never moves archived data to another row.
  const originals = new Map<number, unknown>();
  if (before) {
    const { results } = await db.prepare(`SELECT id,custom_values_json FROM sales_quotation_lines
      WHERE company_id=? AND quotation_id=? FOR UPDATE`).bind(companyId,Number(before.id)).all<Row>();
    for (const row of results) originals.set(Number(row.id),row.custom_values_json);
  }
  const lines = [];
  for (let index = 0; index < body.lines.length; index++) {
    const item = plainObject(body.lines[index], `第 ${index + 1} 行`); assertOnlyKeys(item, ["id", "productId", "unit", "quantity", "unitPrice", "taxRate", "notes", "customValues"]);
    const lineId = optionalPositiveInteger(item.id,"原报价行");
    if (lineId && !originals.has(lineId)) throw new AuthError(`第 ${index+1} 行不属于该报价或已重复使用`,409,"quotation_line_conflict");
    const previousValues = lineId ? await jsonRecordForResponse(originals.get(lineId)) : {};
    if (lineId) originals.delete(lineId);
    const submitted = jsonRecord(item.customValues,"报价明细自定义字段");
    let customValues: string;
    try {
      customValues = await protectLoadedCustomValues(submitted, jsonRecord({...previousValues,...submitted},"报价明细自定义字段"),lineFields);
    } catch (error) {
      if (error instanceof AuthError) throw new AuthError(`第 ${index+1} 行 · ${error.message}`,error.status,error.code);
      throw error;
    }
    const productId = positiveInteger(item.productId, "商品");
    const product = await db.prepare("SELECT id,code,name,specification,unit FROM products WHERE company_id=? AND id=? AND status='active' FOR SHARE").bind(companyId, productId).first<Row>();
    if (!product) throw new AuthError(`第 ${index + 1} 行商品不存在、停用或不属于当前公司`, 409, "quotation_product_invalid");
    const unit = String(product.unit ?? "").trim();
    if (!unit || item.unit !== unit) throw new AuthError(`第 ${index + 1} 行单位与商品档案不一致，请重新选择商品`, 409, "quotation_unit_mismatch");
    let amount: ReturnType<typeof quotationLine>;
    try {
      if (item.taxRate != null && quotationRate(item.taxRate) !== taxRate) throw new Error("同一报价须采用相同税率，不同税率请分别开单");
      amount = quotationLine(item.quantity, item.unitPrice, taxRate);
    } catch (error) { throw new AuthError(`第 ${index + 1} 行：${(error as Error).message}`, 400, "quotation_line_invalid"); }
    lines.push({ customValues, productId, productCode: String(product.code), productName: String(product.name), specification: String(product.specification ?? ""), unit, notes: optionalText(item.notes, "行备注", 500), ...amount });
  }
  try { quotationTotals(lines); } catch (error) { throw new AuthError((error as Error).message, 400, "quotation_total_invalid"); }
  let id: number;
  if (before) {
    id = Number(before.id);
    await db.prepare("DELETE FROM sales_quotation_lines WHERE company_id=? AND quotation_id=?").bind(companyId, id).run();
    await db.prepare(`UPDATE sales_quotations SET customer_group_id=?,customer_id=?,org_unit_id=?,opportunity_id=?,quote_date=?,valid_until=?,tax_rate=?,notes=?,custom_values_json=?::jsonb,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND id=?`)
      .bind(Number(customer.customer_group_id), customerId, orgUnitId, opportunityId, quoteDate, validUntil, taxRate, notes, headerValues, companyId, id).run();
  } else {
    const created = await db.prepare(`INSERT INTO sales_quotations(company_id,quote_number,customer_group_id,customer_id,org_unit_id,opportunity_id,quote_date,valid_until,tax_rate,notes,created_by_user_id,custom_values_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?::jsonb) RETURNING id`)
      .bind(companyId, `QT-${businessToday().replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`, Number(customer.customer_group_id), customerId, orgUnitId, opportunityId, quoteDate, validUntil, taxRate, notes, actor.id, headerValues).first<Row>();
    id = Number(created!.id);
  }
  for (const [index, line] of lines.entries()) await db.prepare(`INSERT INTO sales_quotation_lines(company_id,quotation_id,line_number,product_id,product_code,product_name,specification,unit,quantity,unit_price,tax_rate,amount_excluding_tax,tax_amount,amount_including_tax,notes,custom_values_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?::jsonb)`)
    .bind(companyId, id, index + 1, line.productId, line.productCode, line.productName, line.specification, line.unit, line.quantity, line.unitPrice, line.taxRate, line.amountExcludingTax, line.taxAmount, line.amountIncludingTax, line.notes, line.customValues).run();
  return id;
}
async function validateReferences(db: Db, companyId: number, customerId: number, orgUnitId: number | null, opportunityId: number | null) {
  const customer = await db.prepare(`SELECT c.customer_group_id FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id WHERE c.id=? AND c.company_id=? AND c.status!='archived' AND g.status!='archived' FOR SHARE OF c,g`).bind(customerId, companyId).first<Row>();
  if (!customer) throw new AuthError("客户或集团不存在、已归档或不属于当前公司", 409, "quotation_customer_invalid");
  if (orgUnitId && !await db.prepare("SELECT id FROM customer_org_units WHERE id=? AND company_id=? AND customer_id=? AND customer_group_id=? AND status!='archived' FOR SHARE").bind(orgUnitId, companyId, customerId, Number(customer.customer_group_id)).first()) throw new AuthError("采购部门不属于当前客户或已归档", 409, "quotation_org_invalid");
  if (opportunityId && !await db.prepare("SELECT id FROM crm_opportunities WHERE id=? AND company_id=? AND customer_id=? AND status='active' FOR SHARE").bind(opportunityId, companyId, customerId).first()) throw new AuthError("商机须已关联当前客户且未归档", 409, "quotation_opportunity_invalid");
  return customer;
}
async function validateUsable(db: Db, companyId: number, quote: Row) {
  if (String(quote.valid_until) < businessToday()) throw new AuthError("报价已过有效期，请新建报价或退回草稿调整", 409, "quotation_expired");
  const customer = await validateReferences(db, companyId, Number(quote.customer_id), quote.org_unit_id == null ? null : Number(quote.org_unit_id), quote.opportunity_id == null ? null : Number(quote.opportunity_id));
  if (Number(customer.customer_group_id) !== Number(quote.customer_group_id)) throw new AuthError("客户集团归属已变化，请重新报价", 409, "quotation_customer_changed");
  const invalid = await db.prepare(`SELECT l.line_number FROM sales_quotation_lines l LEFT JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id WHERE l.company_id=? AND l.quotation_id=? AND (p.id IS NULL OR p.status!='active' OR p.unit IS DISTINCT FROM l.unit) LIMIT 1`).bind(companyId, Number(quote.id)).first<Row>();
  if (invalid) throw new AuthError(`第 ${invalid.line_number} 行商品已停用或单位发生变化，请重新报价`, 409, "quotation_product_changed");
  const count = await db.prepare("SELECT COUNT(*)::integer AS total FROM sales_quotation_lines WHERE company_id=? AND quotation_id=?").bind(companyId, Number(quote.id)).first<Row>();
  if (!count?.total) throw new AuthError("报价没有商品明细", 409, "quotation_lines_missing");
}
async function convertToOrder(db: Db, companyId: number, actor: QuotationActor, before: Row, date: string, reason: string,
  requestId: string, plan?: ReturnType<typeof parseQuoteReservation>) {
  await checkConversionReceipt(db, { companyId, id: Number(before.id), revision: Number(before.revision) });
  const quote = await getQuotation(db, companyId, Number(before.id));
  const number = `SO-${businessToday().replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
  const order = await db.prepare(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,org_unit_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status) VALUES (?,?,?,?,?,?,?,?,?,?,'stored') RETURNING id`)
    .bind(companyId, number, quote.customerGroupId, quote.customerId, quote.orgUnitId, date, quote.amountExcludingTax, quote.taxAmount, quote.amountIncludingTax, quote.taxRate).first<Row>();
  const orderId = Number(order!.id);
  await enforceOrderCredit(db, { companyId, customerId: quote.customerId, actorId: actor.id, amount: quote.amountIncludingTax,
    channel: "quotation", quotationId: quote.id, quotationRevision: quote.revision }, orderId, actor.displayName);
  for (const line of quote.lines) await db.prepare(`INSERT INTO order_items(company_id,order_id,line_number,product_id,product_code,product_name,specification,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(companyId, orderId, line.lineNumber, line.productId, line.productCode, line.productName, line.specification, line.quantity, line.unit, line.unitPrice, line.amountExcludingTax, line.taxAmount, line.amountIncludingTax, line.taxRate).run();
  const reservation = plan ? await reserveConvertedQuote(db,companyId,actor,quote,orderId,requestId,plan) : undefined;
  await db.prepare("UPDATE sales_quotations SET status='converted',converted_order_id=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND id=?").bind(orderId, companyId, quote.id).run();
  await db.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
    .bind(companyId, actor.id, actor.displayName, "create_from_quote", "order", String(orderId), safeAuditJson({ reason, quotationId: quote.id, quoteNumber: quote.quoteNumber, orderNumber: number, amountIncludingTax: quote.amountIncludingTax, itemCount: quote.lines.length })).run();
  return reservation;
}
function dateInput(value: unknown, label: string) { try { return quotationDate(value, label); } catch (error) { throw new AuthError((error as Error).message, 400, "quotation_date_invalid"); } }
