import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { mutateSettlements } from "./settlement-service";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, enumValue, optionalText, plainObject, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { purchaseDecimal, purchaseRequestFingerprint, PURCHASE_STATUSES } from "./purchasing-input";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
const ACTIONS = ["create", "approve", "receive", "cancel", "update_draft", "copy", "close_remaining"] as const;
// JSON projection keeps read-only views compatible until the additive migration is applied.
const closedQuantitySql = "COALESCE((to_jsonb(l)->>'closed_quantity')::numeric,0)";
const amountSelect = `COALESCE((SELECT SUM(l.amount_excluding_tax) FROM purchase_order_lines l WHERE l.purchase_order_id=o.id AND l.company_id=o.company_id),0)::text AS amount_excluding_tax,
  COALESCE((SELECT SUM(l.tax_amount) FROM purchase_order_lines l WHERE l.purchase_order_id=o.id AND l.company_id=o.company_id),0)::text AS tax_amount,
  COALESCE((SELECT SUM(l.amount_including_tax) FROM purchase_order_lines l WHERE l.purchase_order_id=o.id AND l.company_id=o.company_id),0)::text AS amount_including_tax,
  COALESCE((SELECT SUM(l.quantity) FROM purchase_order_lines l WHERE l.purchase_order_id=o.id AND l.company_id=o.company_id),0)::text AS quantity,
  COALESCE((SELECT SUM(l.received_quantity) FROM purchase_order_lines l WHERE l.purchase_order_id=o.id AND l.company_id=o.company_id),0)::text AS received_quantity,
  COALESCE((SELECT SUM(${closedQuantitySql}) FROM purchase_order_lines l WHERE l.purchase_order_id=o.id AND l.company_id=o.company_id),0)::text AS closed_quantity,
  COALESCE((SELECT SUM(l.quantity-l.received_quantity-${closedQuantitySql}) FROM purchase_order_lines l WHERE l.purchase_order_id=o.id AND l.company_id=o.company_id),0)::text AS remaining_quantity`;
const orderSelect = `SELECT o.*,s.name AS supplier_name,s.status AS supplier_status,w.name AS warehouse_name,w.status AS warehouse_status,w.batch_managed,cu.display_name AS created_by,
  au.display_name AS approved_by,clu.display_name AS closed_by,${amountSelect} FROM purchase_orders o
  JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id
  JOIN warehouses w ON w.id=o.warehouse_id AND w.company_id=o.company_id
  JOIN users cu ON cu.id=o.created_by_user_id LEFT JOIN users au ON au.id=o.approved_by_user_id
  LEFT JOIN users clu ON clu.id=(to_jsonb(o)->>'closed_by_user_id')::integer`;

export async function getPurchasing(db: Db, companyId: number, params: URLSearchParams) {
  const productQuery = optionalText(params.get("productQuery"), "商品关键词", 120);
  const options = await purchaseOptions(db, companyId, productQuery);
  if (params.has("id")) {
    const id = positiveInteger(params.get("id"), "采购单");
    const order = await getPurchaseOrder(db, companyId, id);
    if (params.has("version")) {
      const version = await db.prepare("SELECT snapshot_json FROM purchase_order_versions WHERE company_id=? AND purchase_order_id=? AND revision=?")
        .bind(companyId, id, positiveInteger(params.get("version"), "历史版本")).first<Row>();
      if (!version) throw new AuthError("此版本没有可读取的完整快照", 404, "purchase_version_not_found");
      return { order, options, versionSnapshot: version.snapshot_json };
    }
    return { order, options };
  }
  const page = boundedPage(params.get("page"), 1, 1_000_000);
  const pageSize = boundedPage(params.get("pageSize"), 20, 100);
  const query = optionalText(params.get("q"), "搜索词", 120);
  const status = params.get("status") ? enumValue(params.get("status"), PURCHASE_STATUSES, "采购单状态") : "";
  const values: Array<string | number> = [companyId];
  let where = "o.company_id=?";
  if (query) { where += " AND (o.order_number ILIKE ? OR s.name ILIKE ?)"; values.push(`%${query}%`, `%${query}%`); }
  if (status) { where += " AND o.status=?"; values.push(status); }
  const count = await db.prepare(`SELECT COUNT(*)::integer AS total FROM purchase_orders o JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id WHERE ${where}`)
    .bind(...values).first<{ total: number }>();
  const rows = await db.prepare(`${orderSelect} WHERE ${where} ORDER BY o.order_date DESC,o.id DESC LIMIT ? OFFSET ?`)
    .bind(...values, pageSize, (page - 1) * pageSize).all<Row>();
  return { orders: rows.results.map(mapOrder), total: Number(count?.total ?? 0), page, pageSize, options };
}

async function purchaseOptions(db: Db, companyId: number, query: string) {
  // A repeatable-read detail request uses one transaction-bound pg client.
  const suppliers = await db.prepare("SELECT id,code,name FROM suppliers WHERE company_id=? AND status='active' ORDER BY code,id").bind(companyId).all<Row>();
  const warehouses = await db.prepare("SELECT id,code,name,batch_managed FROM warehouses WHERE company_id=? AND status='active' ORDER BY code,id").bind(companyId).all<Row>();
  const products = await db.prepare(`SELECT id,code,name,specification,unit,tax_rate::text AS tax_rate FROM products WHERE company_id=? AND status='active'
      AND (?='' OR code ILIKE ? OR name ILIKE ? OR COALESCE(specification,'') ILIKE ?) ORDER BY code,id LIMIT 100`)
      .bind(companyId, query, `%${query}%`, `%${query}%`, `%${query}%`).all<Row>();
  const base = (row: Row) => ({ id: Number(row.id), code: String(row.code), name: String(row.name) });
  return { suppliers: suppliers.results.map(base), warehouses: warehouses.results.map(row => ({ ...base(row), batchManaged: Number(row.batch_managed) === 1 })),
    products: products.results.map(row => ({ ...base(row), status: "active", specification: String(row.specification ?? ""), unit: String(row.unit ?? ""), taxRate: String(row.tax_rate ?? "0") })) };
}

export async function getPurchaseOrder(db: Db, companyId: number, id: number, includeHistory = true) {
  const row = await db.prepare(`${orderSelect} WHERE o.id=? AND o.company_id=?`).bind(id, companyId).first<Row>();
  if (!row) throw new AuthError("采购单不存在或不属于当前公司", 404, "purchase_order_not_found");
  // Sequential queries also work on the transaction-bound single client (pg 9 does not allow concurrent client queries).
  const lines = await db.prepare(`SELECT l.*,l.quantity::text AS quantity,l.received_quantity::text AS received_quantity,${closedQuantitySql}::text AS closed_quantity,(l.quantity-l.received_quantity-${closedQuantitySql})::text AS remaining_quantity,
      l.unit_price::text AS unit_price,l.tax_rate::text AS tax_rate,l.amount_excluding_tax::text AS amount_excluding_tax,
      l.tax_amount::text AS tax_amount,l.amount_including_tax::text AS amount_including_tax,p.status AS product_status,p.specification,p.unit AS current_product_unit
      FROM purchase_order_lines l JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id
      WHERE l.purchase_order_id=? AND l.company_id=? ORDER BY l.line_number`).bind(id, companyId).all<Row>();
  const receipts = await db.prepare(`SELECT r.*,d.document_number,u.display_name AS created_by,
      (SELECT SUM(l.amount_excluding_tax)::text FROM purchase_receipt_lines l WHERE l.receipt_id=r.id AND l.company_id=r.company_id) AS amount_excluding_tax,
      (SELECT SUM(l.tax_amount)::text FROM purchase_receipt_lines l WHERE l.receipt_id=r.id AND l.company_id=r.company_id) AS tax_amount,
      (SELECT SUM(l.amount_including_tax)::text FROM purchase_receipt_lines l WHERE l.receipt_id=r.id AND l.company_id=r.company_id) AS amount_including_tax
      FROM purchase_receipts r JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id
      JOIN users u ON u.id=r.created_by_user_id WHERE r.purchase_order_id=? AND r.company_id=? ORDER BY r.business_date,r.id`).bind(id, companyId).all<Row>();
  const receiptLines = await db.prepare(`SELECT r.*,o.product_code,o.product_name,r.quantity::text AS quantity,r.unit_price::text AS unit_price,r.tax_rate::text AS tax_rate,
      r.amount_excluding_tax::text AS amount_excluding_tax,r.tax_amount::text AS tax_amount,r.amount_including_tax::text AS amount_including_tax
      FROM purchase_receipt_lines r JOIN purchase_order_lines o ON o.id=r.purchase_order_line_id AND o.company_id=r.company_id
      WHERE r.purchase_order_id=? AND r.company_id=? ORDER BY r.id`).bind(id, companyId).all<Row>();
  const copied = await db.prepare(`SELECT c.source_order_id,c.source_revision,o.order_number FROM purchase_order_copies c
    JOIN purchase_orders o ON o.id=c.source_order_id AND o.company_id=c.company_id WHERE c.purchase_order_id=? AND c.company_id=?`).bind(id, companyId).first<Row>();
  const history = includeHistory ? await db.prepare(`SELECT v.revision,v.action,v.reason,v.created_at,u.display_name AS actor
    FROM purchase_order_versions v JOIN users u ON u.id=v.actor_user_id WHERE v.purchase_order_id=? AND v.company_id=? ORDER BY v.revision DESC`)
    .bind(id, companyId).all<Row>() : { results: [] };
  return { ...mapOrder(row), copiedFrom: copied ? { id: Number(copied.source_order_id), revision: Number(copied.source_revision), orderNumber: String(copied.order_number) } : null,
    history: history.results.map(v => ({ revision: Number(v.revision), action: String(v.action), reason: String(v.reason), actor: String(v.actor), createdAt: String(v.created_at) })),
    lines: lines.results.map(line => ({ ...mapLine(line), lineNumber: Number(line.line_number), productStatus: String(line.product_status),
    specification: String(line.specification ?? ""), currentProductUnit: String(line.current_product_unit ?? ""),
    unit: String(line.unit), receivedQuantity: String(line.received_quantity), closedQuantity: String(line.closed_quantity), remainingQuantity: String(line.remaining_quantity), notes: String(line.notes ?? "") })),
    receipts: receipts.results.map(receipt => ({ id: Number(receipt.id), documentNumber: String(receipt.document_number),
      inventoryDocumentId: Number(receipt.inventory_document_id), businessDate: String(receipt.business_date), notes: String(receipt.notes ?? ""),
      createdBy: String(receipt.created_by), createdAt: String(receipt.created_at), ...mapAmounts(receipt),
      lines: receiptLines.results.filter(line => Number(line.receipt_id) === Number(receipt.id)).map(line => ({ ...mapLine(line),
        purchaseOrderLineId: Number(line.purchase_order_line_id), batchNumber: String(line.batch_number) })) })) };
}

function mapOrder(row: Row) {
  return { id: Number(row.id), orderNumber: String(row.order_number), supplierId: Number(row.supplier_id), supplierName: String(row.supplier_name),
    supplierStatus: String(row.supplier_status), warehouseId: Number(row.warehouse_id), warehouseName: String(row.warehouse_name), warehouseStatus: String(row.warehouse_status), batchManaged: Number(row.batch_managed) === 1,
    orderDate: String(row.order_date), expectedDate: row.expected_date ? String(row.expected_date) : null, status: String(row.status), revision: Number(row.revision),
    notes: String(row.notes ?? ""), cancelReason: String(row.cancel_reason ?? ""), ...mapAmounts(row), quantity: String(row.quantity), receivedQuantity: String(row.received_quantity),
    closedQuantity: String(row.closed_quantity ?? "0"), remainingQuantity: String(row.remaining_quantity ?? "0"), closeReason: String(row.close_reason ?? ""),
    closedAt: row.closed_at ? String(row.closed_at) : null, closedBy: row.closed_by ? String(row.closed_by) : null,
    createdBy: String(row.created_by), approvedBy: row.approved_by ? String(row.approved_by) : null, approvedAt: row.approved_at ? String(row.approved_at) : null,
    createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
}
function mapAmounts(row: Row) { return { amountExcludingTax: String(row.amount_excluding_tax), taxAmount: String(row.tax_amount), amountIncludingTax: String(row.amount_including_tax) }; }
function mapLine(row: Row) { return { id: Number(row.id), productId: Number(row.product_id), productCode: String(row.product_code), productName: String(row.product_name),
  quantity: String(row.quantity), unitPrice: String(row.unit_price), taxRate: String(row.tax_rate), ...mapAmounts(row) }; }

export async function mutatePurchasing(db: Db, companyId: number, actor: Actor, payload: Row, canConfirmPayable = false) {
  const action = enumValue(payload.action, ACTIONS, "采购操作");
  // The warehouse endpoint also uses this service. Only the purchasing route may
  // grant the capability, and it must still be held when a request is replayed.
  const onCredit = Object.hasOwn(payload, "creditDueDate");
  if (onCredit && action !== "receive") throw new AuthError("仅收货时可以确认赊购应付", 400, "invalid_credit_action");
  if (onCredit && !canConfirmPayable) throw new AuthError("确认赊购应付需要收付款登记权限", 403, "permission_denied");
  const requestId = requiredText(payload.requestId, "请求标识", 100);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new AuthError("请求标识须为 8-100 位字母、数字、下划线或连字符", 400, "invalid_request_id");
  const fingerprint = purchaseRequestFingerprint(payload);
  return db.transaction(async tx => {
    // One lock namespace for every stock writer, including the existing inventory adjustment API.
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
    // Keep the same inventory -> settlement -> source lock order as returns.
    if (onCredit) await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-settlement-ledger-v1'),?)").bind(companyId).run();
    const previous = await tx.prepare("SELECT request_hash,actor_user_id,response_json FROM purchase_requests WHERE company_id=? AND request_id=?")
      .bind(companyId, requestId).first<Row>();
    if (previous) {
      if (String(previous.request_hash) !== fingerprint || Number(previous.actor_user_id) !== actor.id) throw new AuthError("请求标识已被其他操作使用，请刷新后重试", 409, "idempotency_conflict");
      const response = typeof previous.response_json === "string" ? JSON.parse(previous.response_json) : previous.response_json;
      return { ...(response as Row), replayed: true };
    }
    const company = await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR SHARE").bind(companyId).first();
    if (!company) throw new AuthError("公司不存在或已停用", 404, "company_not_found");
    let id: number;
    let receipt: Row | undefined;
    if (action === "create" || action === "copy") {
      if (action === "copy") {
        const sourceId = positiveInteger(payload.sourceOrderId, "源采购单");
        const sourceRevision = positiveInteger(payload.sourceRevision, "源采购单版本");
        const source = await tx.prepare("SELECT id,revision FROM purchase_orders WHERE id=? AND company_id=? FOR UPDATE").bind(sourceId, companyId).first<Row>();
        if (!source) throw new AuthError("源采购单不存在或不属于当前公司", 404, "purchase_order_not_found");
        if (Number(source.revision) !== sourceRevision) throw new AuthError("源采购单已更新，请重新打开后复制", 409, "revision_conflict");
        const reason = await inputField("reason", () => purchaseReason(payload.reason));
        await savePurchaseVersion(tx, companyId, actor, sourceId, "baseline", "首次记录当前源单完整快照", requestId);
        id = await createPurchase(tx, companyId, actor, payload);
        await tx.prepare(`INSERT INTO purchase_order_copies(company_id,purchase_order_id,source_order_id,source_revision,reason,actor_user_id,request_id)
          VALUES (?,?,?,?,?,?,?)`).bind(companyId, id, sourceId, sourceRevision, reason, actor.id, requestId).run();
        await audit(tx, companyId, actor, "copy", id, { sourceOrderId: sourceId, sourceRevision, reason });
      } else id = await createPurchase(tx, companyId, actor, payload);
    }
    else {
      id = positiveInteger(payload.id, "采购单");
      const revision = positiveInteger(payload.revision, "版本");
      const order = await tx.prepare("SELECT * FROM purchase_orders WHERE id=? AND company_id=? FOR UPDATE").bind(id, companyId).first<Row>();
      if (!order) throw new AuthError("采购单不存在或不属于当前公司", 404, "purchase_order_not_found");
      if (Number(order.revision) !== revision) throw new AuthError("采购单已被更新，请刷新后重试", 409, "revision_conflict");
      await savePurchaseVersion(tx, companyId, actor, id, "baseline", "首次记录当前采购单完整快照", requestId);
      if (action === "update_draft") await updatePurchaseDraft(tx, companyId, actor, payload, order);
      else if (action === "receive") receipt = await receivePurchase(tx, companyId, actor, payload, order);
      else if (action === "close_remaining") await closeRemainingPurchase(tx, companyId, actor, payload, order);
      else await transitionPurchase(tx, companyId, actor, payload, order, action);
    }
    await savePurchaseVersion(tx, companyId, actor, id, action, optionalText(payload.reason, "原因", 500), requestId);
    if (action === "close_remaining") {
      await tx.prepare(`INSERT INTO purchase_order_closures(company_id,purchase_order_id,source_revision,closed_revision,reason,actor_user_id,request_id,snapshot_json,created_at)
        SELECT o.company_id,o.id,o.revision-1,o.revision,o.close_reason,o.closed_by_user_id,?,v.snapshot_json,o.closed_at
        FROM purchase_orders o JOIN purchase_order_versions v ON v.purchase_order_id=o.id AND v.company_id=o.company_id AND v.revision=o.revision
        WHERE o.company_id=? AND o.id=?`).bind(requestId, companyId, id).run();
    }
    const result = { order: await getPurchaseOrder(tx, companyId, id), ...(receipt ? { receipt } : {}), replayed: false };
    await tx.prepare(`INSERT INTO purchase_requests (company_id,request_id,request_hash,action,actor_user_id,purchase_order_id,response_json)
      VALUES (?,?,?,?,?,?,?::jsonb)`).bind(companyId, requestId, fingerprint, action, actor.id, id, JSON.stringify(result)).run();
    return result;
  });
}

async function createPurchase(tx: Db, companyId: number, actor: Actor, payload: Row) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "supplierId", "warehouseId", "orderDate", "expectedDate", "notes", "lines",
    ...(payload.action === "copy" ? ["sourceOrderId", "sourceRevision", "reason"] : [])]);
  const { supplierId, warehouseId, orderDate, expectedDate, notes, lines } = await parsePurchaseDraft(tx, companyId, payload);
  const row = await tx.prepare(`INSERT INTO purchase_orders (company_id,order_number,supplier_id,warehouse_id,order_date,expected_date,notes,created_by_user_id)
    VALUES (?,?,?,?,?,?,?,?) RETURNING id`).bind(companyId, documentNumber("PO"), supplierId, warehouseId, orderDate, expectedDate, notes, actor.id).first<{ id: number }>();
  if (!row) throw new Error("采购单创建失败");
  for (const [index, line] of lines.entries()) await writePurchaseLine(tx, companyId, Number(row.id), index + 1, line);
  if (payload.action !== "copy") await audit(tx, companyId, actor, "create", row.id, { supplierId, warehouseId, orderDate, lineCount: lines.length });
  return Number(row.id);
}

type DraftLine = { id: number | null; productId: number; productCode: string; productName: string; unit: string; quantity: string; unitPrice: string; taxRate: string; notes: string };
async function inputField<T>(field: string, work: () => T | Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    if (error instanceof AuthError) Object.assign(error, { fieldErrors: { [field]: error.message } });
    throw error;
  }
}
function purchaseReason(value: unknown) {
  const reason = requiredText(value, "修改或复制原因", 500);
  if (reason.length < 4) throw new AuthError("修改或复制原因至少 4 个字符", 400, "reason_too_short");
  return reason;
}
async function parsePurchaseDraft(tx: Db, companyId: number, payload: Row, existing?: Map<number, Row>) {
  const supplierId = await inputField("supplierId", () => positiveInteger(payload.supplierId, "供应商"));
  const warehouseId = await inputField("warehouseId", () => positiveInteger(payload.warehouseId, "收货仓库"));
  const orderDate = await inputField("orderDate", () => calendarDate(payload.orderDate, "采购日期"));
  const expectedDate = await inputField("expectedDate", () => {
    const result = payload.expectedDate ? calendarDate(payload.expectedDate, "预计到货日期", true) : null;
    if (result && result < orderDate) throw new AuthError("预计到货日期不能早于采购日期", 400, "invalid_expected_date");
    return result;
  });
  const notes = await inputField("notes", () => optionalText(payload.notes, "备注", 2000));
  const entries = await inputField("lines", () => lineArray(payload.lines));
  await inputField("supplierId", () => activeReference(tx, "suppliers", supplierId, companyId, "供应商"));
  await inputField("warehouseId", () => activeReference(tx, "warehouses", warehouseId, companyId, "收货仓库"));
  const seen = new Set<number>();
  const lines: DraftLine[] = [];
  for (const [index, entry] of entries.entries()) {
    assertOnlyKeys(entry, ["productId", "quantity", "unitPrice", "taxRate", "notes", ...(existing ? ["id"] : [])]);
    const prefix = `lines.${index}`;
    const id = await inputField(`${prefix}.id`, () => {
      if (entry.id === undefined) return null;
      const parsed = positiveInteger(entry.id, `第 ${index + 1} 行明细标识`);
      if (!existing?.has(parsed) || seen.has(parsed)) throw new AuthError("商品行标识重复或不属于当前采购单", 409, "purchase_line_identity_conflict");
      seen.add(parsed); return parsed;
    });
    const productId = await inputField(`${prefix}.productId`, () => positiveInteger(entry.productId, `第 ${index + 1} 行商品`));
    const product = await inputField(`${prefix}.productId`, () => activeReference(tx, "products", productId, companyId, `第 ${index + 1} 行商品`));
    const old = id ? existing?.get(id) : undefined;
    const sameProduct = old && Number(old.product_id) === productId;
    const unit = await inputField(`${prefix}.productId`, () => {
      if (!String(product.unit ?? "").trim()) throw new AuthError("商品未设置计量单位，请先完善商品档案", 409, "purchase_unit_missing");
      if (sameProduct && String(old.unit).trim() !== String(product.unit).trim()) throw new AuthError("原采购商品单位与当前档案不一致，请核实单位换算后重新选择商品", 409, "purchase_unit_mismatch");
      return String(sameProduct ? old.unit : product.unit);
    });
    lines.push({ id, productId, unit, productCode: String(sameProduct ? old.product_code : product.code), productName: String(sameProduct ? old.product_name : product.name),
      quantity: await inputField(`${prefix}.quantity`, () => decimal(entry.quantity, `第 ${index + 1} 行数量`, { positive: true })),
      unitPrice: await inputField(`${prefix}.unitPrice`, () => decimal(entry.unitPrice, `第 ${index + 1} 行未税单价`)),
      taxRate: await inputField(`${prefix}.taxRate`, () => decimal(entry.taxRate ?? String(product.tax_rate ?? "0"), `第 ${index + 1} 行税率`, { rate: true })),
      notes: await inputField(`${prefix}.notes`, () => optionalText(entry.notes, "商品行备注", 500)) });
  }
  return { supplierId, warehouseId, orderDate, expectedDate, notes, lines };
}

async function writePurchaseLine(tx: Db, companyId: number, orderId: number, lineNumber: number, line: DraftLine) {
  if (line.id) {
    const changed = await tx.prepare(`UPDATE purchase_order_lines SET product_id=?,line_number=?,product_code=?,product_name=?,unit=?,quantity=v.q,unit_price=v.p,tax_rate=v.t,
      amount_excluding_tax=ROUND(v.q*v.p,2),tax_amount=ROUND(ROUND(v.q*v.p,2)*v.t,2),amount_including_tax=ROUND(v.q*v.p,2)+ROUND(ROUND(v.q*v.p,2)*v.t,2),notes=?,updated_at=CURRENT_TIMESTAMP
      FROM (SELECT ?::numeric AS q,?::numeric AS p,?::numeric AS t) v WHERE id=? AND purchase_order_id=? AND company_id=? AND received_quantity=0 RETURNING id`)
      .bind(line.productId, lineNumber, line.productCode, line.productName, line.unit, line.notes, line.quantity, line.unitPrice, line.taxRate, line.id, orderId, companyId).first();
    if (!changed) throw new AuthError("采购商品行已变化，请重新打开草稿", 409, "purchase_line_identity_conflict");
  } else await tx.prepare(`INSERT INTO purchase_order_lines(company_id,purchase_order_id,product_id,line_number,product_code,product_name,unit,quantity,unit_price,tax_rate,
    amount_excluding_tax,tax_amount,amount_including_tax,notes) SELECT ?,?,?,?,?,?,?,q,p,t,ROUND(q*p,2),ROUND(ROUND(q*p,2)*t,2),ROUND(q*p,2)+ROUND(ROUND(q*p,2)*t,2),?
    FROM (SELECT ?::numeric AS q,?::numeric AS p,?::numeric AS t) v`)
    .bind(companyId, orderId, line.productId, lineNumber, line.productCode, line.productName, line.unit, line.notes, line.quantity, line.unitPrice, line.taxRate).run();
}

async function updatePurchaseDraft(tx: Db, companyId: number, actor: Actor, payload: Row, order: Row) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision", "reason", "supplierId", "warehouseId", "orderDate", "expectedDate", "notes", "lines"]);
  const reason = await inputField("reason", () => purchaseReason(payload.reason));
  const id = Number(order.id);
  if (order.status !== "draft" || order.approved_by_user_id || order.approved_at) throw new AuthError("只有尚未审核、从未收货的草稿采购单可以编辑", 409, "purchase_draft_required");
  const received = await tx.prepare(`SELECT 1 WHERE EXISTS(SELECT 1 FROM purchase_receipts WHERE company_id=? AND purchase_order_id=?)
    OR EXISTS(SELECT 1 FROM purchase_order_lines WHERE company_id=? AND purchase_order_id=? AND received_quantity<>0)`)
    .bind(companyId, id, companyId, id).first();
  if (received) throw new AuthError("采购单已有收货记录，不能编辑草稿", 409, "purchase_already_received");
  const existingRows = await tx.prepare("SELECT * FROM purchase_order_lines WHERE company_id=? AND purchase_order_id=? FOR UPDATE").bind(companyId, id).all<Row>();
  const existing = new Map(existingRows.results.map(row => [Number(row.id), row]));
  const draft = await parsePurchaseDraft(tx, companyId, payload, existing);
  const retained = new Set(draft.lines.map(line => line.id).filter((value): value is number => value !== null));
  for (const lineId of existing.keys()) if (!retained.has(lineId)) {
    // The complete previous version is immutable and already captured in this transaction.
    await tx.prepare("DELETE FROM purchase_order_lines WHERE id=? AND purchase_order_id=? AND company_id=? AND received_quantity=0").bind(lineId, id, companyId).run();
  }
  // Move retained positions aside before arbitrary reordering, without violating positive/unique positions.
  const offset = Math.max(0, ...existingRows.results.map(row => Number(row.line_number))) + 100;
  await tx.prepare("UPDATE purchase_order_lines SET line_number=line_number+? WHERE purchase_order_id=? AND company_id=?").bind(offset, id, companyId).run();
  for (const [index, line] of draft.lines.entries()) await writePurchaseLine(tx, companyId, id, index + 1, line);
  await tx.prepare(`UPDATE purchase_orders SET supplier_id=?,warehouse_id=?,order_date=?,expected_date=?,notes=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND company_id=?`).bind(draft.supplierId, draft.warehouseId, draft.orderDate, draft.expectedDate, draft.notes, id, companyId).run();
  await audit(tx, companyId, actor, "update_draft", id, { previousRevision: Number(order.revision), revision: Number(order.revision) + 1, reason,
    removedLineIds: [...existing.keys()].filter(lineId => !retained.has(lineId)), fullHistory: "purchase_order_versions" });
}

async function savePurchaseVersion(tx: Db, companyId: number, actor: Actor, id: number, action: string, reason: string, requestId: string) {
  const current = await tx.prepare("SELECT revision FROM purchase_orders WHERE company_id=? AND id=?").bind(companyId, id).first<{ revision: number }>();
  if (!current) throw new Error("采购单快照来源不存在");
  if (action === "baseline" && await tx.prepare("SELECT id FROM purchase_order_versions WHERE company_id=? AND purchase_order_id=? AND revision=?").bind(companyId, id, current.revision).first()) return;
  const snapshot = await getPurchaseOrder(tx, companyId, id, false);
  await tx.prepare(`INSERT INTO purchase_order_versions(company_id,purchase_order_id,revision,action,reason,actor_user_id,request_id,snapshot_json)
    VALUES (?,?,?,?,?,?,?,?::jsonb)`).bind(companyId, id, current.revision, action, reason, actor.id, requestId, JSON.stringify(snapshot)).run();
}

async function transitionPurchase(tx: Db, companyId: number, actor: Actor, payload: Row, order: Row, action: "approve" | "cancel") {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision", "reason"]);
  const id = Number(order.id);
  if (action === "approve") {
    if (order.status !== "draft") throw new AuthError("只有草稿采购单可以审核", 409, "invalid_purchase_transition");
    await activeReference(tx, "suppliers", Number(order.supplier_id), companyId, "供应商");
    await activeReference(tx, "warehouses", Number(order.warehouse_id), companyId, "收货仓库");
    const products = await tx.prepare("SELECT product_id FROM purchase_order_lines WHERE purchase_order_id=? AND company_id=? ORDER BY product_id")
      .bind(id, companyId).all<{ product_id: number }>();
    if (!products.results.length) throw new AuthError("采购单没有商品行", 409, "empty_purchase_order");
    for (const product of products.results) await activeReference(tx, "products", Number(product.product_id), companyId, "采购商品");
    await tx.prepare(`UPDATE purchase_orders SET status='approved',approved_by_user_id=?,approved_at=CURRENT_TIMESTAMP,
      revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`).bind(actor.id, id, companyId).run();
  } else {
    const reason = requiredText(payload.reason, "取消原因", 500);
    if (reason.length < 4) throw new AuthError("取消原因至少 4 个字符", 400, "reason_too_short");
    if (!["draft", "approved"].includes(String(order.status))) throw new AuthError("仅草稿或尚未收货的已审核采购单可以取消；已收货单请通过退货流程处理", 409, "invalid_purchase_transition");
    const received = await tx.prepare("SELECT id FROM purchase_order_lines WHERE purchase_order_id=? AND company_id=? AND received_quantity>0 LIMIT 1").bind(id, companyId).first();
    if (received) throw new AuthError("采购单已有收货记录，不能直接取消", 409, "purchase_already_received");
    await tx.prepare("UPDATE purchase_orders SET status='cancelled',cancel_reason=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?")
      .bind(reason, id, companyId).run();
  }
  await audit(tx, companyId, actor, action, id, { previousStatus: order.status, reason: optionalText(payload.reason, "原因", 500), previousRevision: order.revision });
}

async function closeRemainingPurchase(tx: Db, companyId: number, actor: Actor, payload: Row, order: Row) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision", "reason"]);
  const reason = await inputField("reason", () => {
    const value = requiredText(payload.reason, "结束剩余采购原因", 500);
    if (value.length < 4) throw new AuthError("结束剩余采购原因至少 4 个字符", 400, "reason_too_short");
    return value;
  });
  if (!["approved", "partial_received"].includes(String(order.status)) || !order.approved_by_user_id || !order.approved_at) {
    throw new AuthError("只有已审核且仍有待收数量的采购单可以结束剩余采购；已结束单不可重开，请另建补采单", 409, "purchase_not_closable");
  }
  const id = Number(order.id);
  const lines = await tx.prepare(`SELECT id FROM purchase_order_lines WHERE purchase_order_id=? AND company_id=? ORDER BY id FOR UPDATE`).bind(id, companyId).all();
  if (!lines.results.length || !await tx.prepare(`SELECT id FROM purchase_order_lines WHERE purchase_order_id=? AND company_id=? AND quantity>received_quantity LIMIT 1`).bind(id, companyId).first()) {
    throw new AuthError("采购单已无待收数量，不能重复结束", 409, "purchase_nothing_remaining");
  }
  // No inventory, receipt, financial or original commercial fields are changed.
  await tx.prepare(`UPDATE purchase_order_lines SET closed_quantity=quantity-received_quantity,updated_at=CURRENT_TIMESTAMP WHERE purchase_order_id=? AND company_id=?`).bind(id, companyId).run();
  await tx.prepare(`UPDATE purchase_orders SET status='closed',close_reason=?,closed_by_user_id=?,closed_at=CURRENT_TIMESTAMP,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`).bind(reason, actor.id, id, companyId).run();
  const totals = await tx.prepare(`SELECT SUM(closed_quantity)::text AS closed_quantity,SUM(quantity-received_quantity-closed_quantity)::text AS remaining_quantity FROM purchase_order_lines WHERE purchase_order_id=? AND company_id=?`).bind(id, companyId).first<Row>();
  await audit(tx, companyId, actor, "close_remaining", id, { orderNumber: order.order_number, revision: Number(order.revision) + 1,
    closedQuantity: String(totals?.closed_quantity), remainingQuantity: String(totals?.remaining_quantity), reason,
    previousStatus: order.status, sourceRevision: order.revision, closedRevision: Number(order.revision) + 1, fullSnapshot: "purchase_order_versions" });
}

async function receivePurchase(tx: Db, companyId: number, actor: Actor, payload: Row, order: Row) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision", "businessDate", "notes", "lines", "creditDueDate"]);
  if (!["approved", "partial_received"].includes(String(order.status)) || !order.approved_by_user_id || !order.approved_at) throw new AuthError("只有已审核且尚未收齐的采购单可以收货", 409, "purchase_not_receivable");
  const businessDate = calendarDate(payload.businessDate, "收货日期");
  if (businessDate < String(order.order_date)) throw new AuthError("收货日期不能早于采购日期", 400, "receipt_before_order");
  const creditDueDate = Object.hasOwn(payload, "creditDueDate") ? calendarDate(payload.creditDueDate, "赊购到期日", true) : null;
  if (creditDueDate && creditDueDate < businessDate) throw new AuthError("赊购到期日不能早于收货日期", 400, "invalid_due_date");
  const notes = optionalText(payload.notes, "收货备注", 2000);
  const warehouseId = Number(order.warehouse_id);
  const warehouse = await activeReference(tx, "warehouses", warehouseId, companyId, "收货仓库");
  await activeReference(tx, "suppliers", Number(order.supplier_id), companyId, "供应商");
  const entries = lineArray(payload.lines);
  const seen = new Set<number>();
  const normalized = [];
  for (const [index, entry] of entries.entries()) {
    assertOnlyKeys(entry, ["purchaseOrderLineId", "quantity", "batchNumber"]);
    const lineId = positiveInteger(entry.purchaseOrderLineId, `第 ${index + 1} 行采购明细`);
    if (seen.has(lineId)) throw new AuthError("同一采购明细在一次收货中只能出现一次；不同批次请分次收货", 400, "duplicate_receipt_line");
    seen.add(lineId);
    const quantity = decimal(entry.quantity, `第 ${index + 1} 行收货数量`, { positive: true });
    const source = await tx.prepare(`SELECT *,unit_price::text AS price_text,tax_rate::text AS rate_text,received_quantity::text AS quantity_before FROM purchase_order_lines
      WHERE id=? AND purchase_order_id=? AND company_id=? FOR UPDATE`).bind(lineId, Number(order.id), companyId).first<Row>();
    if (!source) throw new AuthError("收货商品行不属于当前采购单", 409, "receipt_source_invalid");
    const product = await activeReference(tx, "products", Number(source.product_id), companyId, "收货商品");
    if (!String(source.unit ?? "").trim() || String(source.unit).trim() !== String(product.unit ?? "").trim()) {
      throw new AuthError("采购单商品单位与当前库存商品单位不一致，请先核实单位换算后处理", 409, "purchase_unit_mismatch");
    }
    const batchNumber = Number(warehouse.batch_managed) === 1 ? requiredText(entry.batchNumber, `第 ${index + 1} 行批次号`, 100) : "";
    const latest = await tx.prepare(`SELECT MAX(business_date)::text AS latest_date FROM inventory_movements
      WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=?`)
      .bind(companyId, warehouseId, Number(source.product_id), batchNumber).first<{ latest_date: string | null }>();
    if (latest?.latest_date && businessDate < latest.latest_date) throw new AuthError(`商品 ${String(source.product_code)} 已有更晚的库存业务，不能倒序收货影响成本`, 409, "receipt_backdate_conflict");
    const updated = await tx.prepare(`UPDATE purchase_order_lines SET received_quantity=received_quantity+?::numeric,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND purchase_order_id=? AND company_id=? AND received_quantity+?::numeric<=quantity-COALESCE((to_jsonb(purchase_order_lines)->>'closed_quantity')::numeric,0) RETURNING id`)
      .bind(quantity, lineId, Number(order.id), companyId, quantity).first();
    if (!updated) throw new AuthError(`第 ${index + 1} 行收货数量超过剩余待收数量`, 409, "purchase_over_receipt");
    normalized.push({ source, quantity, batchNumber });
  }
  const number = documentNumber("PR");
  const document = await tx.prepare(`INSERT INTO inventory_documents (company_id,document_number,document_type,business_date,warehouse_id,status,
    reference_entity_type,reference_entity_id,reason,created_by_user_id,approved_by_user_id,approved_at)
    VALUES (?,?,'purchase_receipt',?,?,'posted','purchase_order',?,?,?,?,?::timestamptz) RETURNING id`)
    .bind(companyId, number, businessDate, warehouseId, String(order.id), notes || "采购订单收货", actor.id, Number(order.approved_by_user_id), String(order.approved_at)).first<{ id: number }>();
  if (!document) throw new Error("收货库存单创建失败");
  const receipt = await tx.prepare(`INSERT INTO purchase_receipts (company_id,purchase_order_id,inventory_document_id,business_date,notes,created_by_user_id)
    VALUES (?,?,?,?,?,?) RETURNING id`).bind(companyId, Number(order.id), document.id, businessDate, notes, actor.id).first<{ id: number }>();
  if (!receipt) throw new Error("收货记录创建失败");
  for (const [index, line] of normalized.entries()) {
    const productId = Number(line.source.product_id);
    const price = String(line.source.price_text);
    const taxRate = String(line.source.rate_text);
    const inventoryLine = await tx.prepare(`INSERT INTO inventory_document_lines (company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number)
      VALUES (?,?,?,?,?::numeric,?::numeric,?) RETURNING id`).bind(companyId, document.id, productId, index + 1, line.quantity, price, line.batchNumber).first<{ id: number }>();
    if (!inventoryLine) throw new Error("收货库存明细创建失败");
    await tx.prepare(`INSERT INTO purchase_receipt_lines (company_id,receipt_id,purchase_order_id,purchase_order_line_id,inventory_document_id,
      inventory_document_line_id,product_id,quantity,quantity_before,unit_price,tax_rate,amount_excluding_tax,tax_amount,amount_including_tax,batch_number)
      SELECT ?,?,?,?,?,?,?,q,b,p,t,net,tax,net+tax,? FROM (
        SELECT *,ROUND((b+q)*p,2)-ROUND(b*p,2) AS net,
          ROUND(ROUND((b+q)*p,2)*t,2)-ROUND(ROUND(b*p,2)*t,2) AS tax
        FROM (SELECT ?::numeric AS q,?::numeric AS p,?::numeric AS t,?::numeric AS b) values_input
      ) amounts`)
      .bind(companyId, receipt.id, Number(order.id), Number(line.source.id), document.id, inventoryLine.id, productId, line.batchNumber, line.quantity, price, taxRate, String(line.source.quantity_before)).run();
    await tx.prepare(`INSERT INTO inventory_movements (company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,
      business_date,quantity_delta,unit_cost,batch_number,created_by_user_id) VALUES (?,?,?,?,?,'purchase_in',?,?::numeric,?::numeric,?,?)`)
      .bind(companyId, document.id, inventoryLine.id, warehouseId, productId, businessDate, line.quantity, price, line.batchNumber, actor.id).run();
    await tx.prepare(`INSERT INTO inventory_balances (company_id,warehouse_id,product_id,batch_number,quantity_on_hand,quantity_reserved,average_cost)
      VALUES (?,?,?,?,?::numeric,0,?::numeric) ON CONFLICT (company_id,warehouse_id,product_id,batch_number) DO UPDATE SET
      average_cost=CASE WHEN inventory_balances.quantity_on_hand>0 THEN
        ((inventory_balances.quantity_on_hand*inventory_balances.average_cost)+(EXCLUDED.quantity_on_hand*EXCLUDED.average_cost))
        /(inventory_balances.quantity_on_hand+EXCLUDED.quantity_on_hand) ELSE EXCLUDED.average_cost END,
      quantity_on_hand=inventory_balances.quantity_on_hand+EXCLUDED.quantity_on_hand,revision=inventory_balances.revision+1,updated_at=CURRENT_TIMESTAMP`)
      .bind(companyId, warehouseId, productId, line.batchNumber, line.quantity, price).run();
  }
  await tx.prepare(`UPDATE purchase_orders SET status=CASE WHEN EXISTS (SELECT 1 FROM purchase_order_lines WHERE purchase_order_id=? AND company_id=? AND received_quantity<quantity)
    THEN 'partial_received' ELSE 'received' END,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`)
    .bind(Number(order.id), companyId, Number(order.id), companyId).run();
  const payable = creditDueDate ? await confirmReceiptPayable(tx, companyId, actor, Number(receipt.id), businessDate, creditDueDate) : null;
  await audit(tx, companyId, actor, "receive", Number(order.id), { receiptId: receipt.id, inventoryDocumentId: document.id, documentNumber: number,
    ...(payable ? { payable } : {}),
    businessDate, warehouseId, approvedByUserId: order.approved_by_user_id, lines: normalized.map(line => ({ purchaseOrderLineId: line.source.id, quantity: line.quantity, batchNumber: line.batchNumber })) });
  return { id: Number(receipt.id), documentNumber: number, inventoryDocumentId: Number(document.id), businessDate, ...(payable ? { payable } : {}) };
}

async function confirmReceiptPayable(tx: Db, companyId: number, actor: Actor, receiptId: number, businessDate: string, dueDate: string) {
  // The posted batch includes cumulative rounding. Never use the purchase order total or a client amount.
  const totals = await tx.prepare("SELECT SUM(amount_including_tax)::text AS amount FROM purchase_receipt_lines WHERE receipt_id=? AND company_id=?")
    .bind(receiptId, companyId).first<{ amount: string | null }>();
  if (!totals?.amount || /^0(?:\.0+)?$/.test(totals.amount)) throw new AuthError("本次收货含税金额为零，不能挂应付。可取消赊购后单独入库。", 400, "zero_receipt_payable");
  // The outer purchase request handles retries. Use a private key for the nested ledger write.
  const result = await mutateSettlements(tx, companyId, actor, { companyId, action: "create_bill", requestId: "purchase_credit_" + randomUUID(),
    sourceType: "purchase_receipt", sourceId: receiptId, businessDate, dueDate, amount: totals.amount, notes: "赊购 · 收货确认应付" }) as Row;
  const bill = result.bill as Row | undefined;
  if (result.replayed !== false || !bill || bill.direction !== "payable" || bill.sourceId !== receiptId || bill.sourceType !== "purchase_receipt"
    || bill.amount !== totals.amount || bill.dueDate !== dueDate || !bill.id || !bill.billNumber) throw new Error("赊购应付核对失败，已停止入库");
  return { id: Number(bill.id), billNumber: String(bill.billNumber), amount: totals.amount, dueDate };
}

async function activeReference(tx: Db, table: "suppliers" | "products" | "warehouses", id: number, companyId: number, label: string) {
  const row = await tx.prepare(`SELECT * FROM ${table} WHERE id=? AND company_id=? AND status='active' FOR SHARE`).bind(id, companyId).first<Row>();
  if (!row) throw new AuthError(`${label}不存在、已停用或不属于当前公司`, 409, "purchase_reference_invalid");
  return row;
}
async function audit(tx: Db, companyId: number, actor: Actor, action: string, id: number, detail: unknown) {
  await tx.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,'purchase_order',?,?)`)
    .bind(companyId, actor.id, actor.displayName, action, String(id), safeAuditJson(detail)).run();
}
function lineArray(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new AuthError("商品明细必须为 1-100 行", 400, "invalid_purchase_lines");
  return value.map((row, index) => plainObject(row, `第 ${index + 1} 行商品`));
}
function decimal(value: unknown, label: string, options?: Parameters<typeof purchaseDecimal>[2]) {
  try { return purchaseDecimal(value, label, options); } catch (error) { throw new AuthError(error instanceof Error ? error.message : `${label}无效`, 400, "invalid_purchase_decimal"); }
}
function calendarDate(value: unknown, label: string, allowFuture = false) {
  const date = requiredText(value, label, 10);
  if (!isStrictCalendarDate(date) || (!allowFuture && date > businessToday())) throw new AuthError(`${label}无效${allowFuture ? "" : "或晚于今天"}`, 400, "invalid_purchase_date");
  return date;
}
function boundedPage(value: string | null, fallback: number, max: number) {
  if (!value) return fallback;
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1 || result > max) throw new AuthError("分页参数无效", 400, "invalid_pagination");
  return result;
}
function documentNumber(prefix: string) { return `${prefix}-${businessToday().replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`; }
