import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, enumValue, optionalText, plainObject, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { purchaseDecimal, purchaseRequestFingerprint } from "./purchasing-input";
import { getReturnCreditSummary, settlementCreditSql, settlementPaidSql } from "./settlement-return-service";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
export type ReturnCreditContext = { companyId: number; actor: Actor; returnId: number; kind: "sales_return" | "purchase_return"; orderId?: number; purchaseReceiptId?: number; businessDate: string; reason: string; amountIncludingTax: string };
export type ReturnCreditHandler = (tx: Db, context: ReturnCreditContext) => Promise<{ creditId: number; creditNumber: string; appliedAmount: string; unallocatedAmount: string }>;
const SOURCE_TYPES = ["sales_shipment", "purchase_receipt"] as const;

export async function getInventoryReturns(db: Db, companyId: number, params: URLSearchParams) {
  const customerId = params.has("customerId") ? positiveInteger(params.get("customerId"), "客户") : 0;
  if (customerId && (params.get("kind") === "purchase_return" || params.get("sourceType") === "purchase_receipt")) throw new AuthError("客户筛选仅适用于销售退货", 400, "customer_filter_incompatible");
  if (params.has("id")) {
    const id = positiveInteger(params.get("id"), "退货单");
    if (customerId && !await db.prepare("SELECT r.id FROM inventory_returns r JOIN orders o ON o.id=r.order_id AND o.company_id=r.company_id WHERE r.id=? AND r.company_id=? AND r.kind='sales_return' AND o.customer_id=?").bind(id, companyId, customerId).first()) throw new AuthError("退货单不属于指定客户", 404, "return_not_found");
    return { returnDocument: await getInventoryReturn(db, companyId, id) };
  }
  if (params.has("sourceId")) {
    const sourceType = enumValue(params.get("sourceType"), SOURCE_TYPES, "来源类型"), sourceId = positiveInteger(params.get("sourceId"), "来源单据");
    if (customerId && !await db.prepare("SELECT s.id FROM sales_shipments s JOIN orders o ON o.id=s.order_id AND o.company_id=s.company_id WHERE s.id=? AND s.company_id=? AND o.customer_id=?").bind(sourceId, companyId, customerId).first()) throw new AuthError("发货单不属于指定客户", 404, "return_source_invalid");
    return { source: await loadReturnSource(db, companyId, sourceType, sourceId) };
  }
  const query = optionalText(params.get("q"), "关键词", 120), kind = params.get("kind") ? enumValue(params.get("kind"), ["sales_return", "purchase_return"] as const, "退货类型") : customerId ? "sales_return" : "";
  const page = pageNumber(params.get("page"), 1, 1_000_000), pageSize = pageNumber(params.get("pageSize"), 20, 100);
  const where = "r.company_id=? AND (?=0 OR EXISTS(SELECT 1 FROM orders o WHERE o.id=r.order_id AND o.company_id=r.company_id AND o.customer_id=?)) AND (?='' OR r.kind=?) AND (?='' OR r.return_number ILIKE ? OR r.source_number ILIKE ? OR r.party_name ILIKE ?)";
  const values = [companyId, customerId, customerId, kind, kind, query, `%${query}%`, `%${query}%`, `%${query}%`];
  const count = await db.prepare(`SELECT COUNT(*)::integer AS total FROM inventory_returns r WHERE ${where}`).bind(...values).first<{ total: number }>();
  const rows = await db.prepare(`${returnSelect} WHERE ${where} ORDER BY r.business_date DESC,r.id DESC LIMIT ? OFFSET ?`).bind(...values, pageSize, (page - 1) * pageSize).all<Row>();
  const sources: Row[] = [];
  if (!kind || kind === "sales_return") {
    const sales = await db.prepare(`SELECT s.id,'sales_shipment' AS source_type,d.document_number,s.business_date,w.name AS warehouse_name,c.name AS party_name
      FROM sales_shipments s JOIN inventory_documents d ON d.id=s.inventory_document_id AND d.company_id=s.company_id
      JOIN orders o ON o.id=s.order_id AND o.company_id=s.company_id JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      JOIN warehouses w ON w.id=s.warehouse_id AND w.company_id=s.company_id
      WHERE s.company_id=? AND (?=0 OR o.customer_id=?) AND d.status='posted' AND (?='' OR d.document_number ILIKE ? OR c.name ILIKE ?)
      AND EXISTS(SELECT 1 FROM sales_shipment_lines l WHERE l.shipment_id=s.id AND l.company_id=s.company_id AND l.quantity>
        COALESCE((SELECT SUM(t.quantity) FROM inventory_return_lines t WHERE t.sales_shipment_line_id=l.id AND t.company_id=l.company_id),0))
      ORDER BY s.business_date DESC,s.id DESC LIMIT 100`).bind(companyId, customerId, customerId, query, `%${query}%`, `%${query}%`).all<Row>(); sources.push(...sales.results);
  }
  if (!kind || kind === "purchase_return") {
    const purchases = await db.prepare(`SELECT r.id,'purchase_receipt' AS source_type,d.document_number,r.business_date,w.name AS warehouse_name,s.name AS party_name
      FROM purchase_receipts r JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id
      JOIN purchase_orders o ON o.id=r.purchase_order_id AND o.company_id=r.company_id JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id
      JOIN warehouses w ON w.id=o.warehouse_id AND w.company_id=o.company_id
      WHERE r.company_id=? AND d.status='posted' AND (?='' OR d.document_number ILIKE ? OR s.name ILIKE ?)
      AND EXISTS(SELECT 1 FROM purchase_receipt_lines l WHERE l.receipt_id=r.id AND l.company_id=r.company_id AND l.quantity>
        COALESCE((SELECT SUM(t.quantity) FROM inventory_return_lines t WHERE t.purchase_receipt_line_id=l.id AND t.company_id=l.company_id),0))
      ORDER BY r.business_date DESC,r.id DESC LIMIT 100`).bind(companyId, query, `%${query}%`, `%${query}%`).all<Row>(); sources.push(...purchases.results);
  }
  return { returns: rows.results.map(mapReturn), total: Number(count?.total ?? 0), page, pageSize,
    sources: sources.map(row => ({ id: Number(row.id), sourceType: String(row.source_type), documentNumber: String(row.document_number), businessDate: String(row.business_date), warehouseName: String(row.warehouse_name), partyName: String(row.party_name) })) };
}

const returnSelect = `SELECT r.*,w.name AS warehouse_name,u.display_name AS created_by,r.amount_excluding_tax::text AS amount_excluding_tax,
  r.tax_amount::text AS tax_amount,r.amount_including_tax::text AS amount_including_tax,r.stock_cost_amount::text AS stock_cost_amount,
  (r.amount_excluding_tax-r.stock_cost_amount)::text AS cost_difference_amount,
  rd.id AS return_inventory_document_id,rd.document_number AS return_inventory_document_number,
  sd.id AS source_inventory_document_id,sd.document_number AS source_inventory_document_number
  FROM inventory_returns r JOIN warehouses w ON w.id=r.warehouse_id AND w.company_id=r.company_id JOIN users u ON u.id=r.created_by_user_id
  LEFT JOIN inventory_documents rd ON rd.id=r.inventory_document_id AND rd.company_id=r.company_id
  LEFT JOIN sales_shipments ss ON r.source_type='sales_shipment' AND ss.id=r.sales_shipment_id AND ss.company_id=r.company_id
  LEFT JOIN purchase_receipts pr ON r.source_type='purchase_receipt' AND pr.id=r.purchase_receipt_id AND pr.company_id=r.company_id
  LEFT JOIN inventory_documents sd ON sd.id=COALESCE(ss.inventory_document_id,pr.inventory_document_id) AND sd.company_id=r.company_id`;
export async function getInventoryReturn(db: Db, companyId: number, id: number) {
  const row = await db.prepare(`${returnSelect} WHERE r.id=? AND r.company_id=?`).bind(id, companyId).first<Row>();
  if (!row) throw new AuthError("退货单不存在或不属于当前公司", 404, "return_not_found");
  const lines = await db.prepare(`SELECT *,quantity::text AS quantity,unit_cost::text AS unit_cost,original_unit_cost::text AS original_unit_cost,
    amount_excluding_tax::text AS amount_excluding_tax,tax_amount::text AS tax_amount,amount_including_tax::text AS amount_including_tax,
    stock_cost_amount::text AS stock_cost_amount,(amount_excluding_tax-stock_cost_amount)::text AS cost_difference_amount
    FROM inventory_return_lines WHERE return_id=? AND company_id=? ORDER BY id`).bind(id, companyId).all<Row>();
  const summary = await getReturnCreditSummary(db, companyId, id);
  const financial = summary ? { ...summary, bills: await getReturnAllocatedBills(db, companyId, id) } : null;
  return { ...mapReturn(row), financial, lines: lines.results.map(line => ({ id: Number(line.id), sourceLineId: Number(line.sales_shipment_line_id ?? line.purchase_receipt_line_id),
    productId: Number(line.product_id), productCode: String(line.product_code), productName: String(line.product_name), unit: String(line.unit), batchNumber: String(line.batch_number),
    quantity: String(line.quantity), unitCost: String(line.unit_cost), originalUnitCost: String(line.original_unit_cost), ...mapAmounts(line) })) };
}
function mapAmounts(row: Row) { return { amountExcludingTax: String(row.amount_excluding_tax), taxAmount: String(row.tax_amount), amountIncludingTax: String(row.amount_including_tax), stockCostAmount: String(row.stock_cost_amount), costDifferenceAmount: String(row.cost_difference_amount) }; }
function mapReturn(row: Row) { return { id: Number(row.id), returnNumber: String(row.return_number), kind: String(row.kind), sourceType: String(row.source_type),
  sourceId: Number(row.sales_shipment_id ?? row.purchase_receipt_id), sourceNumber: String(row.source_number), warehouseId: Number(row.warehouse_id), warehouseName: String(row.warehouse_name),
  sourceInventoryDocument: row.source_inventory_document_id ? { id: Number(row.source_inventory_document_id), documentNumber: String(row.source_inventory_document_number) } : null,
  inventoryDocument: row.return_inventory_document_id ? { id: Number(row.return_inventory_document_id), documentNumber: String(row.return_inventory_document_number) } : null,
  partyName: String(row.party_name), businessDate: String(row.business_date), reason: String(row.reason), ...mapAmounts(row), financialStatus: row.financial_status === "processed" ? "credited" : String(row.financial_status),
  createdBy: String(row.created_by), createdAt: String(row.created_at) }; }

// Resolve only actual allocations of this return's credit. Correlated money sums
// prevent credit/payment joins multiplying amounts when one return spans bills.
async function getReturnAllocatedBills(db: Db, companyId: number, returnId: number) {
  const rows = await db.prepare(`WITH allocated AS (
    SELECT a.bill_id,SUM(a.amount) AS allocated_amount FROM settlement_credit_allocations a
    JOIN settlement_return_credits c ON c.id=a.credit_id AND c.company_id=a.company_id
    WHERE c.company_id=? AND c.return_id=? GROUP BY a.bill_id
  ), related AS (
    SELECT b.id,b.bill_number,b.direction,b.status,b.business_date,b.amount,
      a.allocated_amount,${settlementPaidSql} AS paid,${settlementCreditSql} AS credited
    FROM allocated a JOIN settlement_bills b ON b.id=a.bill_id AND b.company_id=?
  ) SELECT id,bill_number,direction,amount::text AS amount,allocated_amount::text AS allocated_amount,
    paid::text AS paid,credited::text AS credited,
    CASE WHEN status='cancelled' THEN 'cancelled' WHEN paid>amount-credited THEN 'refund_due' WHEN paid=amount-credited THEN 'settled' WHEN paid=0 THEN 'open' ELSE 'partial' END AS display_status,
    (CASE WHEN status='cancelled' THEN 0 ELSE GREATEST(amount-credited-paid,0) END)::text AS outstanding,
    (CASE WHEN status='cancelled' THEN 0 ELSE GREATEST(paid-(amount-credited),0) END)::text AS refund_due
    FROM related ORDER BY business_date,id`).bind(companyId, returnId, companyId).all<Row>();
  return rows.results.map(row => ({ billId: Number(row.id), billNumber: String(row.bill_number), direction: String(row.direction), status: String(row.display_status),
    allocatedAmount: String(row.allocated_amount), amount: String(row.amount), paidAmount: String(row.paid), creditedAmount: String(row.credited), outstandingAmount: String(row.outstanding), refundDueAmount: String(row.refund_due) }));
}

async function loadReturnSource(db: Db, companyId: number, sourceType: typeof SOURCE_TYPES[number], id: number, lock = false) {
  let header: Row | null;
  let rows: Row[];
  if (sourceType === "sales_shipment") {
    header = await db.prepare(`SELECT s.id,s.order_id,s.warehouse_id,s.business_date,d.document_number,d.status AS document_status,w.name AS warehouse_name,c.name AS party_name
      FROM sales_shipments s JOIN inventory_documents d ON d.id=s.inventory_document_id AND d.company_id=s.company_id JOIN warehouses w ON w.id=s.warehouse_id AND w.company_id=s.company_id
      JOIN orders o ON o.id=s.order_id AND o.company_id=s.company_id JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      WHERE s.id=? AND s.company_id=?${lock ? " FOR UPDATE OF s,o" : ""}`).bind(id, companyId).first<Row>();
    if (!header || header.document_status !== "posted") throw new AuthError("销售退货来源必须是本公司已过账发货单", 409, "return_source_invalid");
    const consistent = await db.prepare(`SELECT o.amount_excluding_tax=(SELECT SUM(i.amount_excluding_tax) FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id)
      AND o.tax_amount=(SELECT SUM(i.tax_amount) FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id)
      AND o.amount_including_tax=o.amount_excluding_tax+o.tax_amount
      AND NOT EXISTS(SELECT 1 FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id AND i.amount_including_tax<>i.amount_excluding_tax+i.tax_amount) AS valid
      FROM orders o WHERE o.id=? AND o.company_id=?`).bind(Number(header.order_id), companyId).first<{ valid: boolean }>();
    if (!consistent?.valid) throw new AuthError("历史销售订单金额与商品明细不一致，须先核对成交数据后再办理退货", 409, "return_sale_amount_inconsistent");
    rows = (await db.prepare(`SELECT l.id,l.product_id,i.product_code,i.product_name,i.unit,l.batch_number,l.quantity::text AS quantity,l.unit_cost::text AS unit_cost,
      (ROUND((prior.quantity+l.quantity)/i.quantity*i.amount_excluding_tax,2)-ROUND(prior.quantity/i.quantity*i.amount_excluding_tax,2))::text AS amount_excluding_tax,
      (ROUND((prior.quantity+l.quantity)/i.quantity*i.tax_amount,2)-ROUND(prior.quantity/i.quantity*i.tax_amount,2))::text AS tax_amount,
      COALESCE((SELECT SUM(r.quantity) FROM inventory_return_lines r WHERE r.sales_shipment_line_id=l.id AND r.company_id=l.company_id),0)::text AS returned_quantity
      FROM sales_shipment_lines l JOIN order_items i ON i.id=l.order_item_id AND i.company_id=l.company_id
      JOIN LATERAL (SELECT COALESCE(SUM(x.quantity),0) AS quantity FROM sales_shipment_lines x WHERE x.order_item_id=l.order_item_id AND x.company_id=l.company_id AND x.id<l.id) prior ON true
      WHERE l.shipment_id=? AND l.company_id=? ORDER BY l.id${lock ? " FOR UPDATE OF l" : ""}`).bind(id, companyId).all<Row>()).results;
  } else {
    header = await db.prepare(`SELECT r.id,r.purchase_order_id,o.warehouse_id,r.business_date,d.document_number,d.status AS document_status,w.name AS warehouse_name,s.name AS party_name
      FROM purchase_receipts r JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id
      JOIN purchase_orders o ON o.id=r.purchase_order_id AND o.company_id=r.company_id JOIN warehouses w ON w.id=o.warehouse_id AND w.company_id=o.company_id
      JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id WHERE r.id=? AND r.company_id=?${lock ? " FOR UPDATE OF r,o" : ""}`).bind(id, companyId).first<Row>();
    if (!header || header.document_status !== "posted") throw new AuthError("采购退货来源必须是本公司已过账收货单", 409, "return_source_invalid");
    rows = (await db.prepare(`SELECT l.id,l.product_id,o.product_code,o.product_name,o.unit,l.batch_number,l.quantity::text AS quantity,l.unit_price::text AS unit_cost,
      l.amount_excluding_tax::text AS amount_excluding_tax,l.tax_amount::text AS tax_amount,
      COALESCE((SELECT SUM(r.quantity) FROM inventory_return_lines r WHERE r.purchase_receipt_line_id=l.id AND r.company_id=l.company_id),0)::text AS returned_quantity
      FROM purchase_receipt_lines l JOIN purchase_order_lines o ON o.id=l.purchase_order_line_id AND o.company_id=l.company_id
      WHERE l.receipt_id=? AND l.company_id=? ORDER BY l.id${lock ? " FOR UPDATE OF l" : ""}`).bind(id, companyId).all<Row>()).results;
  }
  const lines = [];
  for (const row of rows) {
    const amount = await db.prepare("SELECT (?::numeric+?::numeric)::text AS gross,(?::numeric-?::numeric)::text AS remaining").bind(String(row.amount_excluding_tax), String(row.tax_amount), String(row.quantity), String(row.returned_quantity)).first<{ gross: string; remaining: string }>();
    lines.push({ id: Number(row.id), productId: Number(row.product_id), productCode: String(row.product_code ?? ""), productName: String(row.product_name), unit: String(row.unit ?? ""),
      batchNumber: String(row.batch_number), quantity: String(row.quantity), returnedQuantity: String(row.returned_quantity), remainingQuantity: amount!.remaining,
      unitCost: String(row.unit_cost), amountExcludingTax: String(row.amount_excluding_tax), taxAmount: String(row.tax_amount), amountIncludingTax: amount!.gross });
  }
  return { id, sourceType, documentNumber: String(header.document_number), orderId: header.order_id ? Number(header.order_id) : null,
    purchaseOrderId: header.purchase_order_id ? Number(header.purchase_order_id) : null, businessDate: String(header.business_date),
    warehouseId: Number(header.warehouse_id), warehouseName: String(header.warehouse_name), partyName: String(header.party_name), lines };
}

export async function postInventoryReturn(db: Db, companyId: number, actor: Actor, payload: Row, applyCredit: ReturnCreditHandler) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "sourceType", "sourceId", "businessDate", "reason", "lines"]);
  enumValue(payload.action, ["post"] as const, "退货操作");
  const sourceType = enumValue(payload.sourceType, SOURCE_TYPES, "来源类型"), sourceId = positiveInteger(payload.sourceId, "来源单据");
  const requestId = requiredText(payload.requestId, "请求标识", 100), reason = requiredText(payload.reason, "退货原因", 500), businessDate = requiredText(payload.businessDate, "退货日期", 10);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new AuthError("请求标识格式无效", 400, "invalid_request_id");
  if (reason.length < 4) throw new AuthError("退货原因至少 4 个字符", 400, "reason_too_short");
  if (!isStrictCalendarDate(businessDate) || businessDate > businessToday()) throw new AuthError("退货日期无效或晚于今天", 400, "invalid_return_date");
  if (!Array.isArray(payload.lines) || !payload.lines.length || payload.lines.length > 100) throw new AuthError("退货明细必须为 1-100 行", 400, "invalid_return_lines");
  const entries = payload.lines.map((entry, index) => {
    const line = plainObject(entry, `第 ${index + 1} 行退货明细`); assertOnlyKeys(line, ["sourceLineId", "quantity"]);
    let quantity: string;
    try { quantity = purchaseDecimal(line.quantity, "退货数量", { positive: true }); } catch (error) { throw new AuthError(error instanceof Error ? error.message : "退货数量无效", 400, "invalid_return_quantity"); }
    return { sourceLineId: positiveInteger(line.sourceLineId, "来源商品行"), quantity };
  });
  if (new Set(entries.map(line => line.sourceLineId)).size !== entries.length) throw new AuthError("同一来源行不能重复选择", 400, "duplicate_return_line");
  const kind = sourceType === "sales_shipment" ? "sales_return" : "purchase_return", hash = purchaseRequestFingerprint(payload);
  return db.transaction(async tx => {
    // Shared lock order: inventory -> settlement -> source rows.
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-settlement-ledger-v1'),?)").bind(companyId).run();
    const previous = await tx.prepare("SELECT actor_user_id,request_hash,response_json FROM inventory_return_requests WHERE company_id=? AND request_id=?").bind(companyId, requestId).first<Row>();
    if (previous) {
      if (Number(previous.actor_user_id) !== actor.id || previous.request_hash !== hash) throw new AuthError("请求标识已用于另一操作", 409, "idempotency_conflict");
      return { ...(typeof previous.response_json === "string" ? JSON.parse(previous.response_json) : previous.response_json) as Row, replayed: true };
    }
    const source = await loadReturnSource(tx, companyId, sourceType, sourceId, true);
    if (businessDate < source.businessDate) throw new AuthError("退货日期不能早于原收发货日期", 400, "return_before_source");
    const warehouse = await tx.prepare("SELECT id FROM warehouses WHERE id=? AND company_id=? AND status='active' FOR UPDATE").bind(source.warehouseId, companyId).first();
    if (!warehouse) throw new AuthError("原仓库已停用，不能直接过账退货", 409, "return_warehouse_invalid");
    const normalized = [];
    for (const entry of entries) {
      const original = source.lines.find(line => line.id === entry.sourceLineId);
      if (!original) throw new AuthError("退货商品行不属于选定原单", 409, "return_line_source_invalid");
      const allowed = await tx.prepare("SELECT ?::numeric<=?::numeric AS allowed").bind(entry.quantity, original.remainingQuantity).first<{ allowed: boolean }>();
      if (!allowed?.allowed) throw new AuthError(`商品 ${original.productCode} 退货数量超过原单剩余可退数量`, 409, "return_quantity_exceeded");
      const product = await tx.prepare("SELECT unit FROM products WHERE id=? AND company_id=? AND status='active' FOR SHARE").bind(original.productId, companyId).first<{ unit: string | null }>();
      if (!product || !original.unit.trim() || original.unit.trim() !== String(product.unit ?? "").trim()) throw new AuthError("库存商品已停用或单位与原单不一致，须先核对后退货", 409, "return_product_unit_invalid");
      const latest = await tx.prepare("SELECT MAX(business_date)::text AS business_date FROM inventory_movements WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=?")
        .bind(companyId, source.warehouseId, original.productId, original.batchNumber).first<{ business_date: string | null }>();
      if (latest?.business_date && businessDate < latest.business_date) throw new AuthError("该商品批次已有更晚的库存记录，不能倒序退货影响成本", 409, "return_backdate_conflict");
      let cost = original.unitCost;
      if (kind === "purchase_return") {
        const balance = await tx.prepare(`UPDATE inventory_balances SET quantity_on_hand=quantity_on_hand-?::numeric,revision=revision+1,updated_at=CURRENT_TIMESTAMP
          WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=? AND quantity_on_hand-quantity_reserved>=?::numeric RETURNING average_cost::text AS unit_cost`)
          .bind(entry.quantity, companyId, source.warehouseId, original.productId, original.batchNumber, entry.quantity).first<{ unit_cost: string }>();
        if (!balance) throw new AuthError("采购退货可用库存不足，不能占用已预留库存", 409, "return_insufficient_stock");
        cost = balance.unit_cost;
      } else {
        await tx.prepare(`INSERT INTO inventory_balances(company_id,warehouse_id,product_id,batch_number,quantity_on_hand,quantity_reserved,average_cost)
          VALUES (?,?,?,?,?::numeric,0,?::numeric) ON CONFLICT(company_id,warehouse_id,product_id,batch_number) DO UPDATE SET
          average_cost=CASE WHEN inventory_balances.quantity_on_hand>0 THEN
          (inventory_balances.quantity_on_hand*inventory_balances.average_cost+EXCLUDED.quantity_on_hand*EXCLUDED.average_cost)/(inventory_balances.quantity_on_hand+EXCLUDED.quantity_on_hand)
          ELSE EXCLUDED.average_cost END,quantity_on_hand=inventory_balances.quantity_on_hand+EXCLUDED.quantity_on_hand,revision=inventory_balances.revision+1,updated_at=CURRENT_TIMESTAMP`)
          .bind(companyId, source.warehouseId, original.productId, original.batchNumber, entry.quantity, cost).run();
      }
      const amounts = await tx.prepare(`SELECT (ROUND((b+q)/total*net,2)-ROUND(b/total*net,2))::text AS net,
        (ROUND((b+q)/total*tax,2)-ROUND(b/total*tax,2))::text AS tax,ROUND(q*cost,2)::text AS stock_cost
        FROM(SELECT ?::numeric AS b,?::numeric AS q,?::numeric AS total,?::numeric AS net,?::numeric AS tax,?::numeric AS cost) v`)
        .bind(original.returnedQuantity, entry.quantity, original.quantity, original.amountExcludingTax, original.taxAmount, cost).first<{ net: string; tax: string; stock_cost: string }>();
      normalized.push({ original, quantity: entry.quantity, cost, amounts: amounts! });
    }
    const returnNumber = `${kind === "sales_return" ? "SR" : "PRT"}-${businessToday().replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`;
    const document = await tx.prepare(`INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reference_entity_type,reference_entity_id,reason,created_by_user_id,approved_by_user_id,approved_at)
      VALUES (?,?,?,?,?,'posted',?,?,?,?,?,CURRENT_TIMESTAMP) RETURNING id`).bind(companyId, returnNumber, kind, businessDate, source.warehouseId, sourceType, String(sourceId), reason, actor.id, actor.id).first<{ id: number }>();
    if (!document) throw new Error("退货库存单创建失败");
    const returned = await tx.prepare(`INSERT INTO inventory_returns(company_id,return_number,kind,source_type,sales_shipment_id,purchase_receipt_id,order_id,purchase_order_id,inventory_document_id,warehouse_id,source_number,party_name,business_date,reason,created_by_user_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`).bind(companyId, returnNumber, kind, sourceType, sourceType === "sales_shipment" ? sourceId : null,
      sourceType === "purchase_receipt" ? sourceId : null, source.orderId, source.purchaseOrderId, document.id, source.warehouseId, source.documentNumber, source.partyName, businessDate, reason, actor.id).first<{ id: number }>();
    if (!returned) throw new Error("退货记录创建失败");
    for (const [index, line] of normalized.entries()) {
      const original = line.original;
      const inventoryLine = await tx.prepare(`INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number)
        VALUES (?,?,?,?,?::numeric,?::numeric,?) RETURNING id`).bind(companyId, document.id, original.productId, index + 1, line.quantity, line.cost, original.batchNumber).first<{ id: number }>();
      if (!inventoryLine) throw new Error("退货库存明细创建失败");
      await tx.prepare(`INSERT INTO inventory_return_lines(company_id,return_id,kind,sales_shipment_id,purchase_receipt_id,sales_shipment_line_id,purchase_receipt_line_id,
        inventory_document_id,inventory_document_line_id,product_id,product_code,product_name,unit,batch_number,quantity,source_quantity,returned_quantity_before,source_amount_excluding_tax,source_tax_amount,
        unit_cost,original_unit_cost,amount_excluding_tax,tax_amount,amount_including_tax,stock_cost_amount)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?::numeric,?::numeric,?::numeric,?::numeric,?::numeric,?::numeric,?::numeric,?::numeric,?::numeric,?::numeric+?::numeric,?::numeric)`)
        .bind(companyId, returned.id, kind, sourceType === "sales_shipment" ? sourceId : null, sourceType === "purchase_receipt" ? sourceId : null,
          sourceType === "sales_shipment" ? original.id : null, sourceType === "purchase_receipt" ? original.id : null, document.id, inventoryLine.id, original.productId,
          original.productCode, original.productName, original.unit, original.batchNumber, line.quantity, original.quantity, original.returnedQuantity, original.amountExcludingTax, original.taxAmount,
          line.cost, original.unitCost, line.amounts.net, line.amounts.tax, line.amounts.net, line.amounts.tax, line.amounts.stock_cost).run();
      await tx.prepare(`INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id)
        VALUES (?,?,?,?,?,?,?,?::numeric*?::numeric,?::numeric,?,?)`).bind(companyId, document.id, inventoryLine.id, source.warehouseId, original.productId, kind,
        businessDate, line.quantity, kind === "sales_return" ? "1" : "-1", line.cost, original.batchNumber, actor.id).run();
    }
    await tx.prepare(`UPDATE inventory_returns r SET amount_excluding_tax=t.net,tax_amount=t.tax,amount_including_tax=t.net+t.tax,stock_cost_amount=t.cost
      FROM(SELECT SUM(amount_excluding_tax) AS net,SUM(tax_amount) AS tax,SUM(stock_cost_amount) AS cost FROM inventory_return_lines WHERE return_id=? AND company_id=?) t WHERE r.id=? AND r.company_id=?`)
      .bind(returned.id, companyId, returned.id, companyId).run();
    const totals = await tx.prepare("SELECT amount_including_tax::text AS amount FROM inventory_returns WHERE id=? AND company_id=?").bind(returned.id, companyId).first<{ amount: string }>();
    const financial = await applyCredit(tx, { companyId, actor, returnId: Number(returned.id), kind, orderId: source.orderId ?? undefined,
      purchaseReceiptId: sourceType === "purchase_receipt" ? sourceId : undefined, businessDate, reason, amountIncludingTax: totals!.amount });
    await tx.prepare("UPDATE inventory_returns SET financial_status='processed' WHERE id=? AND company_id=?").bind(returned.id, companyId).run();
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'post','inventory_return',?,?)")
      .bind(companyId, actor.id, actor.displayName, String(returned.id), safeAuditJson({ kind, sourceType, sourceId, inventoryDocumentId: document.id, businessDate, reason,
        amountIncludingTax: totals!.amount, fulfillmentReopened: false, lineCount: normalized.length, creditId: financial.creditId, creditNumber: financial.creditNumber })).run();
    const response = { returnDocument: await getInventoryReturn(tx, companyId, returned.id), financial, replayed: false };
    await tx.prepare("INSERT INTO inventory_return_requests(company_id,request_id,request_hash,actor_user_id,return_id,response_json) VALUES (?,?,?,?,?,?::jsonb)")
      .bind(companyId, requestId, hash, actor.id, returned.id, JSON.stringify(response)).run();
    return response;
  });
}
function pageNumber(value: string | null, fallback: number, max: number) { if (!value) return fallback; const n = Number(value); if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new AuthError("分页参数无效", 400, "invalid_pagination"); return n; }
