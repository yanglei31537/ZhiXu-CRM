import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { purchaseReceiptLike, type PurchaseReceiptsQuery } from "./purchase-receipts-input";
import { settlementPaidSql, settlementCreditSql } from "./settlement-return-service";
import type { PurchaseReceiptAmounts, PurchaseReceiptBill, PurchaseReceiptDetail, PurchaseReceiptLine, PurchaseReceiptNamedReference, PurchaseReceiptOptions, PurchaseReceiptReturnState, PurchaseReceiptRow, PurchaseReceiptsResponse } from "./purchase-receipts-types";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Bind = string | number;
const joins = `FROM purchase_receipts r
  JOIN purchase_orders o ON o.id=r.purchase_order_id AND o.company_id=r.company_id
  JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id
  JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=r.company_id
  JOIN warehouses w ON w.id=d.warehouse_id AND w.company_id=r.company_id
  JOIN users u ON u.id=r.created_by_user_id`;
// Aggregate independent child sets before joining: neither returns nor bills may multiply receipt amounts.
const totals = `JOIN LATERAL (
  SELECT COUNT(*)::integer AS line_count,COALESCE(SUM(l.amount_excluding_tax),0) AS amount_excluding_tax,
    COALESCE(SUM(l.tax_amount),0) AS tax_amount,COALESCE(SUM(l.amount_including_tax),0) AS amount_including_tax,
    CASE WHEN COALESCE(SUM(ret.quantity),0)=0 THEN 'none'
      WHEN BOOL_AND(ret.quantity=l.quantity) THEN 'full' ELSE 'partial' END AS return_state
  FROM purchase_receipt_lines l
  LEFT JOIN LATERAL (SELECT COALESCE(SUM(x.quantity),0) AS quantity FROM inventory_return_lines x
    JOIN inventory_returns h ON h.id=x.return_id AND h.company_id=x.company_id
    WHERE x.purchase_receipt_line_id=l.id AND x.purchase_receipt_id=l.receipt_id AND x.company_id=l.company_id
      AND h.purchase_receipt_id=r.id AND h.kind='purchase_return') ret ON true
  WHERE l.receipt_id=r.id AND l.company_id=r.company_id
) totals ON true`;
const selection = `SELECT r.id,r.business_date::text,r.created_at::text,r.created_by_user_id,r.notes,u.display_name AS created_by,
  o.id AS purchase_order_id,o.order_number,o.status AS order_status,
  d.id AS document_id,d.document_number,d.status AS document_status,
  s.id AS supplier_id,s.code AS supplier_code,s.name AS supplier_name,s.status AS supplier_status,
  w.id AS warehouse_id,w.code AS warehouse_code,w.name AS warehouse_name,w.status AS warehouse_status,
  totals.line_count,totals.return_state,totals.amount_excluding_tax::text,totals.tax_amount::text,totals.amount_including_tax::text`;
function amounts(row: Row): PurchaseReceiptAmounts { return { amountExcludingTax: String(row.amount_excluding_tax), taxAmount: String(row.tax_amount), amountIncludingTax: String(row.amount_including_tax) }; }
function named(row: Row, prefix: string): PurchaseReceiptNamedReference {
  return { id: Number(row[`${prefix}_id`]), code: String(row[`${prefix}_code`]), name: String(row[`${prefix}_name`]), status: String(row[`${prefix}_status`]) };
}
function mapReceipt(row: Row): PurchaseReceiptRow {
  return { id: Number(row.id), businessDate: String(row.business_date), createdAt: String(row.created_at),
    createdById: Number(row.created_by_user_id), createdBy: String(row.created_by), notes: String(row.notes ?? ""),
    purchaseOrder: { id: Number(row.purchase_order_id), number: String(row.order_number), currentStatus: String(row.order_status) },
    inventoryDocument: { id: Number(row.document_id), number: String(row.document_number), status: String(row.document_status) },
    supplier: named(row, "supplier"), warehouse: named(row, "warehouse"), lineCount: Number(row.line_count),
    returnState: row.return_state as PurchaseReceiptReturnState, ...amounts(row) };
}
function conditions(q: PurchaseReceiptsQuery) {
  const clauses = ["r.company_id=?"], values: Bind[] = [q.companyId];
  if (q.id) { clauses.push("r.id=?"); values.push(q.id); }
  if (q.dateFrom) { clauses.push("r.business_date>=?::date"); values.push(q.dateFrom); }
  if (q.dateTo) { clauses.push("r.business_date<=?::date"); values.push(q.dateTo); }
  if (q.supplierId) { clauses.push("s.id=?"); values.push(q.supplierId); }
  if (q.warehouseId) { clauses.push("w.id=?"); values.push(q.warehouseId); }
  if (q.purchaseOrderId) { clauses.push("o.id=?"); values.push(q.purchaseOrderId); }
  if (q.returnState) { clauses.push("totals.return_state=?"); values.push(q.returnState); }
  if (q.q) {
    const like = purchaseReceiptLike(q.q);
    clauses.push(`(d.document_number ILIKE ? OR o.order_number ILIKE ? OR s.code ILIKE ? OR s.name ILIKE ?
      OR w.code ILIKE ? OR w.name ILIKE ? OR EXISTS(SELECT 1 FROM purchase_receipt_lines ql
      JOIN purchase_order_lines pl ON pl.id=ql.purchase_order_line_id AND pl.company_id=ql.company_id
      WHERE ql.company_id=r.company_id AND ql.receipt_id=r.id AND (pl.product_code ILIKE ? OR pl.product_name ILIKE ?)))`);
    values.push(like, like, like, like, like, like, like, like);
  }
  return { where: clauses.join(" AND "), values };
}
/** Shared read scope for date/filter-consistent exports; does not include ordering or pagination. */
export function purchaseReceiptReadScope(q: PurchaseReceiptsQuery): { sql: string; values: Bind[] } {
  const c = conditions(q);
  return { sql: `${selection} ${joins} ${totals} WHERE ${c.where}`, values: c.values };
}
async function referenceOptions(db: Db, q: PurchaseReceiptsQuery): Promise<PurchaseReceiptOptions> {
  async function read(table: "suppliers" | "warehouses", query: string, selected: number | null) {
    // Keep historical inactive entries, cap suggestion lists and explicitly return their full count.
    const like = purchaseReceiptLike(query), match = "company_id=? AND (?='' OR code ILIKE ? OR name ILIKE ?)";
    const total = await db.prepare(`SELECT COUNT(*)::integer AS total FROM ${table} WHERE ${match}`).bind(q.companyId, query, like, like).first<{ total: number }>();
    const rows = await db.prepare(`SELECT id,code,name,status FROM ${table} WHERE ${match} ORDER BY code,id LIMIT 100`).bind(q.companyId, query, like, like).all<Row>();
    if (selected && !rows.results.some(row => Number(row.id) === selected)) {
      const row = await db.prepare(`SELECT id,code,name,status FROM ${table} WHERE company_id=? AND id=?`).bind(q.companyId, selected).first<Row>();
      if (row) rows.results.push(row);
    }
    return { total: Number(total?.total ?? 0), items: rows.results.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name), status: String(row.status) })) };
  }
  const suppliers = await read("suppliers", q.supplierQuery, q.supplierId), warehouses = await read("warehouses", q.warehouseQuery, q.warehouseId);
  return { options: { suppliers: suppliers.items, warehouses: warehouses.items }, optionTotals: { suppliers: suppliers.total, warehouses: warehouses.total } };
}
async function detail(db: Db, q: PurchaseReceiptsQuery, canReadFinancial: boolean): Promise<PurchaseReceiptDetail> {
  const c = conditions(q), row = await db.prepare(`${selection} ${joins} ${totals} WHERE ${c.where}`).bind(...c.values).first<Row>();
  if (!row) throw new AuthError("收货单不存在或不属于当前公司", 404, "purchase_receipt_not_found");
  // Current receiving allows at most 100 source lines. Do not silently truncate anomalous historical rows.
  if (Number(row.line_count) > 100) throw new AuthError("收货明细超过当前支持的100行，未返回截断数据，请联系管理员核对来源", 409, "purchase_receipt_line_limit");
  const lines = await db.prepare(`SELECT l.id,l.product_id,l.purchase_order_line_id,l.inventory_document_line_id,
    pl.line_number AS purchase_order_line_number,pl.product_code,pl.product_name,pl.unit,dl.line_number,
    l.batch_number,l.quantity::text,l.unit_price::text,l.tax_rate::text,l.amount_excluding_tax::text,l.tax_amount::text,l.amount_including_tax::text,
    returned.quantity::text AS returned_quantity,(l.quantity-returned.quantity)::text AS returnable_quantity
    FROM purchase_receipt_lines l
    JOIN purchase_order_lines pl ON pl.id=l.purchase_order_line_id AND pl.purchase_order_id=l.purchase_order_id AND pl.company_id=l.company_id
    JOIN inventory_document_lines dl ON dl.id=l.inventory_document_line_id AND dl.document_id=l.inventory_document_id AND dl.company_id=l.company_id
    LEFT JOIN LATERAL (SELECT COALESCE(SUM(x.quantity),0) AS quantity FROM inventory_return_lines x
      JOIN inventory_returns h ON h.id=x.return_id AND h.company_id=x.company_id
      WHERE x.purchase_receipt_line_id=l.id AND x.purchase_receipt_id=l.receipt_id AND x.company_id=l.company_id
        AND h.purchase_receipt_id=l.receipt_id AND h.kind='purchase_return') returned ON true
    WHERE l.company_id=? AND l.receipt_id=? ORDER BY dl.line_number,l.id`).bind(q.companyId, q.id).all<Row>();
  const returns = await db.prepare("SELECT COUNT(*)::integer AS total FROM inventory_returns WHERE company_id=? AND purchase_receipt_id=? AND kind='purchase_return'").bind(q.companyId, q.id).first<{ total: number }>();
  const receipt: PurchaseReceiptDetail = { ...mapReceipt(row), returnCount: Number(returns?.total ?? 0), lines: lines.results.map((l): PurchaseReceiptLine => ({
    id: Number(l.id), receiptLineId: Number(l.id), lineNumber: Number(l.line_number), purchaseOrderLineId: Number(l.purchase_order_line_id),
    purchaseOrderLineNumber: Number(l.purchase_order_line_number), inventoryDocumentLineId: Number(l.inventory_document_line_id), productId: Number(l.product_id),
    productCode: String(l.product_code), productName: String(l.product_name), unit: String(l.unit), batchNumber: String(l.batch_number),
    quantity: String(l.quantity), returnedQuantity: String(l.returned_quantity), returnableQuantity: String(l.returnable_quantity), netReceivedQuantity: String(l.returnable_quantity),
    unitPrice: String(l.unit_price), taxRate: String(l.tax_rate), ...amounts(l) })) };
  if (canReadFinancial) {
    const bills = await db.prepare("SELECT COUNT(*)::integer AS total FROM settlement_bills WHERE company_id=? AND purchase_receipt_id=? AND source_type='purchase_receipt' AND direction='payable'").bind(q.companyId, q.id).first<{ total: number }>();
    receipt.billCount = Number(bills?.total ?? 0);
  }
  return receipt;
}
async function related(db: Db, q: PurchaseReceiptsQuery): Promise<PurchaseReceiptsResponse> {
  const identity = await db.prepare("SELECT id FROM purchase_receipts WHERE company_id=? AND id=?").bind(q.companyId, q.id).first();
  if (!identity) throw new AuthError("收货单不存在或不属于当前公司", 404, "purchase_receipt_not_found");
  const pagination = { companyId: q.companyId, receiptId: q.id!, page: q.page, pageSize: q.pageSize };
  if (q.section === "returns") {
    const count = await db.prepare("SELECT COUNT(*)::integer AS total FROM inventory_returns WHERE company_id=? AND purchase_receipt_id=? AND kind='purchase_return'").bind(q.companyId, q.id).first<{ total: number }>();
    const rows = await db.prepare(`SELECT r.id,r.return_number,r.business_date::text,r.reason,r.inventory_document_id,r.created_at::text,r.created_by_user_id,u.display_name AS created_by,
      r.amount_excluding_tax::text,r.tax_amount::text,r.amount_including_tax::text,
      (SELECT COUNT(*)::integer FROM inventory_return_lines l WHERE l.company_id=r.company_id AND l.return_id=r.id) AS line_count
      FROM inventory_returns r JOIN users u ON u.id=r.created_by_user_id
      WHERE r.company_id=? AND r.purchase_receipt_id=? AND r.kind='purchase_return' ORDER BY r.business_date DESC,r.id DESC LIMIT ? OFFSET ?`)
      .bind(q.companyId, q.id, q.pageSize, (q.page - 1) * q.pageSize).all<Row>();
    return { ...pagination, section: "returns", total: Number(count?.total ?? 0), returns: rows.results.map(r => ({ id: Number(r.id), number: String(r.return_number),
      businessDate: String(r.business_date), reason: String(r.reason), inventoryDocumentId: Number(r.inventory_document_id), createdAt: String(r.created_at),
      createdById: Number(r.created_by_user_id), createdBy: String(r.created_by), lineCount: Number(r.line_count), ...amounts(r) })) };
  }
  const count = await db.prepare("SELECT COUNT(*)::integer AS total FROM settlement_bills WHERE company_id=? AND purchase_receipt_id=? AND source_type='purchase_receipt' AND direction='payable'").bind(q.companyId, q.id).first<{ total: number }>();
  // Page before evaluating financial amounts. Reuse the authoritative signed/credit SQL, not a receipt-level approximation.
  const rows = await db.prepare(`WITH page AS (SELECT b.* FROM settlement_bills b WHERE b.company_id=? AND b.purchase_receipt_id=? AND b.source_type='purchase_receipt'
    AND b.direction='payable' ORDER BY b.business_date DESC,b.id DESC LIMIT ? OFFSET ?), valued AS (
    SELECT b.*,${settlementPaidSql} AS paid,${settlementCreditSql} AS credit FROM page b)
    SELECT b.id,b.bill_number,b.purchase_receipt_id,b.source_number,b.party_name,b.business_date::text,b.due_date::text,b.revision,b.cancel_reason,b.created_at::text,b.created_by_user_id,u.display_name AS created_by,
      b.amount::text,b.credit::text AS credit_amount,(b.amount-b.credit)::text AS net_amount,b.paid::text AS paid_amount,
      (CASE WHEN b.status='cancelled' THEN 0 ELSE GREATEST(b.amount-b.credit-b.paid,0) END)::text AS remaining_amount,
      (CASE WHEN b.status='cancelled' THEN 0 ELSE GREATEST(b.paid-(b.amount-b.credit),0) END)::text AS refund_due_amount,
      CASE WHEN b.status='cancelled' THEN 'cancelled' WHEN b.paid>b.amount-b.credit THEN 'refund_due' WHEN b.paid=b.amount-b.credit THEN 'settled' WHEN b.paid=0 THEN 'open' ELSE 'partial' END AS display_status
    FROM valued b JOIN users u ON u.id=b.created_by_user_id ORDER BY b.business_date DESC,b.id DESC`)
    .bind(q.companyId, q.id, q.pageSize, (q.page - 1) * q.pageSize).all<Row>();
  return { ...pagination, section: "bills", total: Number(count?.total ?? 0), bills: rows.results.map((b): PurchaseReceiptBill => ({
    id: Number(b.id), billNumber: String(b.bill_number), direction: "payable", sourceType: "purchase_receipt", sourceId: Number(b.purchase_receipt_id),
    sourceNumber: String(b.source_number), partyName: String(b.party_name), businessDate: String(b.business_date), dueDate: b.due_date == null ? null : String(b.due_date),
    amount: String(b.amount), creditAmount: String(b.credit_amount), netAmount: String(b.net_amount), paidAmount: String(b.paid_amount), remainingAmount: String(b.remaining_amount), refundDueAmount: String(b.refund_due_amount),
    status: b.display_status as PurchaseReceiptBill["status"], revision: Number(b.revision), cancelReason: String(b.cancel_reason ?? ""),
    createdAt: String(b.created_at), createdById: Number(b.created_by_user_id), createdBy: String(b.created_by) })) };
}
export async function getPurchaseReceipts(db: Db, q: PurchaseReceiptsQuery, permissions: readonly string[]): Promise<PurchaseReceiptsResponse> {
  if (!permissions.includes("suppliers.read") || !permissions.includes("inventory.read")) throw new AuthError("没有查看采购收货的权限", 403, "permission_denied");
  const capabilities = { canReadFinancial: permissions.includes("finance.read") };
  if (q.section === "bills" && !capabilities.canReadFinancial) throw new AuthError("没有查看应付账款的权限", 403, "permission_denied");
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    if (q.id) {
      if (q.section !== "detail") return related(tx, q);
      return { companyId: q.companyId, receipt: await detail(tx, q, capabilities.canReadFinancial), capabilities };
    }
    const options = await referenceOptions(tx, q);
    if (q.optionsOnly) return { companyId: q.companyId, ...options, capabilities };
    const c = conditions(q);
    const summary = await tx.prepare(`SELECT COUNT(*)::integer AS total,COALESCE(SUM(totals.amount_excluding_tax),0)::text AS amount_excluding_tax,
      COALESCE(SUM(totals.tax_amount),0)::text AS tax_amount,COALESCE(SUM(totals.amount_including_tax),0)::text AS amount_including_tax
      ${joins} ${totals} WHERE ${c.where}`).bind(...c.values).first<Row>();
    const scope = purchaseReceiptReadScope(q);
    const rows = await tx.prepare(`${scope.sql} ORDER BY r.business_date DESC,r.id DESC LIMIT ? OFFSET ?`)
      .bind(...scope.values, q.pageSize, (q.page - 1) * q.pageSize).all<Row>();
    const total = Number(summary?.total ?? 0);
    return { companyId: q.companyId, receipts: rows.results.map(mapReceipt), total, page: q.page, pageSize: q.pageSize,
      summary: { receiptCount: total, ...amounts(summary!) }, ...options, capabilities };
  });
}
