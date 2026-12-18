import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, enumValue, optionalText, plainObject, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { purchaseDecimal, purchaseRequestFingerprint } from "./purchasing-input";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
const header = `SELECT t.*,d.document_number,d.business_date,d.warehouse_id,d.target_warehouse_id,d.status,d.revision,d.reason,d.approved_at,
  sw.name AS source_name,tw.name AS target_name,u.display_name AS created_by,a.display_name AS approved_by,
  rd.document_number AS reversal_number,rd.business_date AS reversal_date,ru.display_name AS reversed_by
  FROM inventory_transfers t JOIN inventory_documents d ON d.id=t.document_id AND d.company_id=t.company_id
  JOIN warehouses sw ON sw.id=d.warehouse_id AND sw.company_id=d.company_id JOIN warehouses tw ON tw.id=d.target_warehouse_id AND tw.company_id=d.company_id
  JOIN users u ON u.id=d.created_by_user_id LEFT JOIN users a ON a.id=d.approved_by_user_id
  LEFT JOIN inventory_documents rd ON rd.id=t.reversal_document_id AND rd.company_id=t.company_id LEFT JOIN users ru ON ru.id=rd.created_by_user_id`;
function mapHeader(r: Row) { return { id: Number(r.id), documentId: Number(r.document_id), transferNumber: String(r.document_number), businessDate: String(r.business_date),
  sourceWarehouseId: Number(r.warehouse_id), targetWarehouseId: Number(r.target_warehouse_id), sourceWarehouseName: String(r.source_name), targetWarehouseName: String(r.target_name),
  status: r.reversal_document_id ? "reversed" : String(r.status), revision: Number(r.revision), reason: String(r.reason), cancelReason: String(r.cancel_reason ?? ""),
  createdBy: String(r.created_by), createdAt: String(r.created_at), approvedBy: r.approved_by ? String(r.approved_by) : null, approvedAt: r.approved_at ?? null,
  reversal: r.reversal_document_id ? { documentId: Number(r.reversal_document_id), documentNumber: String(r.reversal_number), businessDate: String(r.reversal_date), reason: String(r.reversal_reason), createdBy: String(r.reversed_by) } : null }; }
export async function getInventoryTransfer(db: Db, companyId: number, id: number) {
  const row = await db.prepare(`${header} WHERE t.company_id=? AND t.id=?`).bind(companyId, id).first<Row>();
  if (!row) throw new AuthError("调拨单不存在或不属于当前公司", 404, "transfer_not_found");
  const lines = await transferLines(db, companyId, id);
  return { ...mapHeader(row), lines: lines.map(l => ({ id: Number(l.id), productId: Number(l.product_id), productCode: String(l.product_code), productName: String(l.product_name), unit: String(l.unit),
    quantity: String(l.quantity), unitCost: l.source_movement_id ? String(l.unit_cost) : null, sourceBatchNumber: String(l.source_batch_number), targetBatchNumber: String(l.target_batch_number),
    stockCostAmount: l.source_movement_id ? String(l.stock_cost) : null, valuationRoundingDifference: l.valuation_rounding_difference === null ? null : String(l.valuation_rounding_difference) })) };
}
async function transferLines(db: Db, companyId: number, id: number) {
  return (await db.prepare(`SELECT l.*,i.line_number,i.quantity::text AS quantity,i.unit_cost::text AS unit_cost,(i.quantity*i.unit_cost)::text AS stock_cost,
    l.source_quantity_before::text AS source_quantity_before,l.target_quantity_before::text AS target_quantity_before,l.source_cost_before::text AS source_cost_before,
    l.target_cost_before::text AS target_cost_before,l.target_cost_after::text AS target_cost_after,l.valuation_rounding_difference::text AS valuation_rounding_difference
    FROM inventory_transfer_lines l JOIN inventory_document_lines i ON i.id=l.document_line_id AND i.company_id=l.company_id
    WHERE l.transfer_id=? AND l.company_id=? ORDER BY i.line_number`).bind(id, companyId).all<Row>()).results;
}
export async function getInventoryTransfers(db: Db, companyId: number, params: URLSearchParams) {
  const q = optionalText(params.get("q"), "关键词", 120), productQuery = optionalText(params.get("productQuery"), "商品关键词", 120);
  const options = { warehouses: (await db.prepare("SELECT id,code,name,batch_managed FROM warehouses WHERE company_id=? AND status='active' ORDER BY code,id").bind(companyId).all<Row>()).results.map(r => ({ id: Number(r.id), code: String(r.code), name: String(r.name), batchManaged: Number(r.batch_managed) === 1 })),
    products: (await db.prepare("SELECT id,code,name,unit FROM products WHERE company_id=? AND status='active' AND (?='' OR code ILIKE ? OR name ILIKE ?) ORDER BY code,id LIMIT 100").bind(companyId, productQuery, `%${productQuery}%`, `%${productQuery}%`).all<Row>()).results };
  const transfer = params.has("id") ? await getInventoryTransfer(db, companyId, positiveInteger(params.get("id"), "调拨单")) : null;
  const warehouseId = transfer?.sourceWarehouseId ?? (params.has("sourceWarehouseId") ? positiveInteger(params.get("sourceWarehouseId"), "源仓库") : 0);
  const stock = warehouseId ? (await db.prepare(`SELECT b.product_id,p.code AS product_code,p.name AS product_name,p.unit,b.batch_number,b.quantity_on_hand::text AS on_hand,
    b.quantity_reserved::text AS reserved,(b.quantity_on_hand-b.quantity_reserved)::text AS available,b.average_cost::text AS cost
    FROM inventory_balances b JOIN products p ON p.id=b.product_id AND p.company_id=b.company_id WHERE b.company_id=? AND b.warehouse_id=?
    AND (?='' OR p.code ILIKE ? OR p.name ILIKE ?) ORDER BY p.code,b.batch_number LIMIT 501`).bind(companyId, warehouseId, productQuery, `%${productQuery}%`, `%${productQuery}%`).all<Row>()).results : [];
  const stockView = stock.slice(0, 500).map(r => ({ productId: Number(r.product_id), productCode: String(r.product_code), productName: String(r.product_name), unit: String(r.unit), batchNumber: String(r.batch_number), quantityOnHand: String(r.on_hand), quantityReserved: String(r.reserved), availableQuantity: String(r.available), averageCost: String(r.cost) }));
  if (transfer) return { transfer, options, stock: stockView, stockTruncated: stock.length > 500 };
  const status = params.get("status") ? enumValue(params.get("status"), ["draft", "posted", "cancelled", "reversed"] as const, "状态") : "";
  const page = pageNumber(params.get("page"), 1, 1000000), pageSize = pageNumber(params.get("pageSize"), 20, 100);
  const where = "t.company_id=? AND (?='' OR CASE WHEN t.reversal_document_id IS NOT NULL THEN 'reversed' ELSE d.status END=?) AND (?='' OR d.document_number ILIKE ? OR sw.name ILIKE ? OR tw.name ILIKE ?)";
  const values = [companyId, status, status, q, `%${q}%`, `%${q}%`, `%${q}%`];
  const count = await db.prepare(`SELECT COUNT(*)::integer AS total FROM (${header} WHERE ${where}) v`).bind(...values).first<{ total: number }>();
  const rows = await db.prepare(`${header} WHERE ${where} ORDER BY d.business_date DESC,t.id DESC LIMIT ? OFFSET ?`).bind(...values, pageSize, (page - 1) * pageSize).all<Row>();
  return { transfers: rows.results.map(mapHeader), total: Number(count?.total ?? 0), page, pageSize, options, stock: stockView, stockTruncated: stock.length > 500 };
}
export async function mutateInventoryTransfer(db: Db, companyId: number, actor: Actor, p: Row) {
  const action = enumValue(p.action, ["create", "approve", "cancel", "reverse"] as const, "操作"), requestId = requiredText(p.requestId, "请求标识", 100);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new AuthError("请求标识格式无效", 400, "invalid_request_id");
  const hash = purchaseRequestFingerprint(p);
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
    const prior = await tx.prepare("SELECT actor_user_id,request_hash,response_json FROM inventory_transfer_requests WHERE company_id=? AND request_id=?").bind(companyId, requestId).first<Row>();
    if (prior) {
      if (Number(prior.actor_user_id) !== actor.id || prior.request_hash !== hash) throw new AuthError("请求标识已用于不同操作", 409, "idempotency_conflict");
      return { ...(typeof prior.response_json === "string" ? JSON.parse(prior.response_json) : prior.response_json) as Row, replayed: true };
    }
    if (!await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR SHARE").bind(companyId).first()) throw new AuthError("公司不存在或已停用", 404, "company_not_found");
    let id: number;
    if (action === "create") id = await createTransfer(tx, companyId, actor, p);
    else {
      assertOnlyKeys(p, ["companyId", "action", "requestId", "id", "revision", ...(action === "approve" ? [] : action === "reverse" ? ["businessDate", "reason"] : ["reason"])]);
      id = positiveInteger(p.id, "调拨单");
      const row = await tx.prepare(`SELECT t.*,d.status,d.revision,d.business_date,d.warehouse_id,d.target_warehouse_id FROM inventory_transfers t
        JOIN inventory_documents d ON d.id=t.document_id AND d.company_id=t.company_id WHERE t.id=? AND t.company_id=? FOR UPDATE OF t,d`).bind(id, companyId).first<Row>();
      if (!row) throw new AuthError("调拨单不存在或不属于当前公司", 404, "transfer_not_found");
      if (Number(row.revision) !== positiveInteger(p.revision, "版本")) throw new AuthError("单据已变更，请刷新后重试", 409, "revision_conflict");
      if (action === "reverse") await reverseTransfer(tx, companyId, actor, row, p);
      else {
        if (row.status !== "draft") throw new AuthError("只有草稿可审核或取消；已过账只能冲销", 409, "transfer_not_draft");
        if (action === "approve") await postTransfer(tx, companyId, actor, row);
        else {
          await tx.prepare("UPDATE inventory_transfers SET cancel_reason=? WHERE id=? AND company_id=?").bind(reason(p.reason), id, companyId).run();
          await tx.prepare("UPDATE inventory_documents SET status='cancelled',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(Number(row.document_id), companyId).run();
        }
      }
    }
    const response = { transfer: await getInventoryTransfer(tx, companyId, id), replayed: false };
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)").bind(companyId, actor.id, actor.displayName, action, "inventory_transfer", String(id), safeAuditJson({ ...p, requestId: undefined, scope: "same_company_immediate_transfer", noRevenue: true })).run();
    await tx.prepare("INSERT INTO inventory_transfer_requests(company_id,request_id,request_hash,actor_user_id,response_json) VALUES (?,?,?,?,?::jsonb)").bind(companyId, requestId, hash, actor.id, JSON.stringify(response)).run();
    return response;
  });
}
async function createTransfer(tx: Db, companyId: number, actor: Actor, p: Row) {
  assertOnlyKeys(p, ["companyId", "action", "requestId", "sourceWarehouseId", "targetWarehouseId", "businessDate", "reason", "lines"]);
  const sourceId = positiveInteger(p.sourceWarehouseId, "源仓库"), targetId = positiveInteger(p.targetWarehouseId, "目标仓库");
  if (sourceId === targetId) throw new AuthError("源仓库与目标仓库不能相同", 400, "transfer_same_warehouse");
  const source = await warehouse(tx, companyId, sourceId), target = await warehouse(tx, companyId, targetId), day = date(p.businessDate), note = reason(p.reason);
  if (!Array.isArray(p.lines) || p.lines.length < 1 || p.lines.length > 100) throw new AuthError("请填写 1-100 行调拨商品", 400, "transfer_invalid_lines");
  const documentId = await insertId(tx, "INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,target_warehouse_id,status,reason,created_by_user_id) VALUES (?,?,'transfer',?,?,?,'draft',?,?)", [companyId, number("TR"), day, sourceId, targetId, note, actor.id]);
  const id = await insertId(tx, "INSERT INTO inventory_transfers(company_id,document_id) VALUES (?,?)", [companyId, documentId]);
  const seen = new Set<string>();
  for (const [index, value] of p.lines.entries()) {
    const l = plainObject(value); assertOnlyKeys(l, ["productId", "quantity", "sourceBatchNumber", "targetBatchNumber"]);
    const productId = positiveInteger(l.productId, "商品"), product = await productRecord(tx, companyId, productId), qty = quantity(l.quantity);
    const sourceBatch = batch(l.sourceBatchNumber, source), targetBatch = batch(l.targetBatchNumber, target), key = `${productId}:${sourceBatch}:${targetBatch}`;
    if (seen.has(key)) throw new AuthError("相同商品与来源/目标批次请合并成一行", 400, "transfer_duplicate_line"); seen.add(key);
    const lineId = await insertId(tx, "INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES (?,?,?,?,?::numeric,0,?)", [companyId, documentId, productId, index + 1, qty, sourceBatch]);
    await tx.prepare("INSERT INTO inventory_transfer_lines(company_id,transfer_id,document_line_id,product_id,product_code,product_name,unit,source_batch_number,target_batch_number) VALUES (?,?,?,?,?,?,?,?,?)").bind(companyId, id, lineId, productId, String(product.code), String(product.name), String(product.unit).trim(), sourceBatch, targetBatch).run();
  }
  return id;
}
async function postTransfer(tx: Db, companyId: number, actor: Actor, row: Row) {
  const day = date(row.business_date), sourceId = Number(row.warehouse_id), targetId = Number(row.target_warehouse_id), documentId = Number(row.document_id);
  const source = await warehouse(tx, companyId, sourceId), target = await warehouse(tx, companyId, targetId);
  for (const l of await transferLines(tx, companyId, Number(row.id))) {
    await checkUnit(tx, companyId, l); const productId = Number(l.product_id), qty = String(l.quantity), sourceBatch = batch(l.source_batch_number, source), targetBatch = batch(l.target_batch_number, target);
    await noBackdate(tx, companyId, sourceId, productId, sourceBatch, day); await noBackdate(tx, companyId, targetId, productId, targetBatch, day);
    const from = await balance(tx, companyId, sourceId, productId, sourceBatch), to = await balance(tx, companyId, targetId, productId, targetBatch);
    const sourceChanged = await tx.prepare("UPDATE inventory_balances SET quantity_on_hand=quantity_on_hand-?::numeric,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND quantity_on_hand-quantity_reserved>=?::numeric RETURNING id").bind(qty, Number(from.id), qty).first();
    if (!sourceChanged) throw new AuthError(`商品 ${l.product_code} 来源批次可用库存不足`, 409, "transfer_insufficient_stock");
    const changed = await tx.prepare(`UPDATE inventory_balances SET average_cost=ROUND((quantity_on_hand*average_cost+?::numeric*?::numeric)/(quantity_on_hand+?::numeric),6),
      quantity_on_hand=quantity_on_hand+?::numeric,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? RETURNING average_cost::text AS cost,quantity_on_hand::text AS qty`).bind(qty, String(from.cost), qty, qty, Number(to.id)).first<{ cost: string; qty: string }>();
    if (!changed) throw new Error("目标库存更新失败");
    await tx.prepare("UPDATE inventory_document_lines SET unit_cost=?::numeric WHERE id=? AND company_id=?").bind(String(from.cost), Number(l.document_line_id), companyId).run();
    const out = await movement(tx, companyId, actor.id, documentId, Number(l.document_line_id), sourceId, productId, "transfer_out", day, qty, "-1", String(from.cost), sourceBatch);
    const incoming = await movement(tx, companyId, actor.id, documentId, Number(l.document_line_id), targetId, productId, "transfer_in", day, qty, "1", String(from.cost), targetBatch);
    await tx.prepare(`UPDATE inventory_transfer_lines SET source_movement_id=?,target_movement_id=?,source_quantity_before=?::numeric,target_quantity_before=?::numeric,
      source_cost_before=?::numeric,target_cost_before=?::numeric,target_cost_after=?::numeric,
      valuation_rounding_difference=?::numeric*?::numeric+?::numeric*?::numeric-?::numeric*?::numeric WHERE id=? AND company_id=?`)
      .bind(out, incoming, String(from.qty), String(to.qty), String(from.cost), String(to.cost), changed.cost, String(to.qty), String(to.cost), qty, String(from.cost), changed.qty, changed.cost, Number(l.id), companyId).run();
  }
  await tx.prepare("UPDATE inventory_documents SET status='posted',approved_by_user_id=?,approved_at=CURRENT_TIMESTAMP,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(actor.id, documentId, companyId).run();
}
async function reverseTransfer(tx: Db, companyId: number, actor: Actor, row: Row, p: Row) {
  if (row.status !== "posted" || row.reversal_document_id) throw new AuthError("仅未冲销的已过账调拨可冲销", 409, "transfer_not_reversible");
  const day = date(p.businessDate, String(row.business_date)), note = reason(p.reason), sourceId = Number(row.warehouse_id), targetId = Number(row.target_warehouse_id);
  const lines = await transferLines(tx, companyId, Number(row.id));
  for (const l of lines) {
    await checkUnit(tx, companyId, l);
    for (const [warehouseId, batchNumber] of [[sourceId, String(l.source_batch_number)], [targetId, String(l.target_batch_number)]] as const) {
      const later = await tx.prepare(`SELECT id FROM inventory_movements WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=?
        AND document_id<>? AND id>(SELECT MIN(id) FROM inventory_movements WHERE document_id=? AND company_id=?) LIMIT 1`).bind(companyId, warehouseId, Number(l.product_id), batchNumber, Number(row.document_id), Number(row.document_id), companyId).first();
      if (later) throw new AuthError("相关仓库商品批次已有后续库存流水，不能冲销旧调拨；请按当前库存和成本建立新的反向调拨", 409, "transfer_reversal_later_movement");
      await noBackdate(tx, companyId, warehouseId, Number(l.product_id), batchNumber, day);
    }
  }
  const reversalId = await insertId(tx, "INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reference_entity_type,reference_entity_id,reason,created_by_user_id,approved_by_user_id,approved_at) VALUES (?,?,'reversal',?,?,'posted','inventory_transfer',?,?,?,?,CURRENT_TIMESTAMP)", [companyId, number("TRR"), day, targetId, String(row.id), note, actor.id, actor.id]);
  for (const [index, l] of [...lines].reverse().entries()) {
    const productId = Number(l.product_id), qty = String(l.quantity), sourceBatch = String(l.source_batch_number), targetBatch = String(l.target_batch_number);
    const from = await balance(tx, companyId, sourceId, productId, sourceBatch), to = await balance(tx, companyId, targetId, productId, targetBatch);
    const targetChanged = await tx.prepare(`UPDATE inventory_balances SET quantity_on_hand=?::numeric,average_cost=?::numeric,revision=revision+1,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND quantity_on_hand=?::numeric+?::numeric AND average_cost=?::numeric AND quantity_on_hand-quantity_reserved>=?::numeric RETURNING id`)
      .bind(String(l.target_quantity_before), String(l.target_cost_before), Number(to.id), String(l.target_quantity_before), qty, String(l.target_cost_after), qty).first();
    if (!targetChanged) throw new AuthError("目标仓库存已变化或已被预占，不能冲销调拨", 409, "transfer_reversal_stock_conflict");
    const sourceChanged = await tx.prepare(`UPDATE inventory_balances SET quantity_on_hand=?::numeric,average_cost=?::numeric,revision=revision+1,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND quantity_on_hand=?::numeric-?::numeric AND average_cost=?::numeric RETURNING id`).bind(String(l.source_quantity_before), String(l.source_cost_before), Number(from.id), String(l.source_quantity_before), qty, String(l.source_cost_before)).first();
    if (!sourceChanged) throw new AuthError("源仓库存或成本已变化，不能冲销调拨", 409, "transfer_reversal_stock_conflict");
    const lineId = await insertId(tx, "INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES (?,?,?,?,?::numeric,?::numeric,?)", [companyId, reversalId, productId, index + 1, qty, String(l.unit_cost), targetBatch]);
    await movement(tx, companyId, actor.id, reversalId, lineId, targetId, productId, "reversal", day, qty, "-1", String(l.unit_cost), targetBatch, Number(l.target_movement_id));
    await movement(tx, companyId, actor.id, reversalId, lineId, sourceId, productId, "reversal", day, qty, "1", String(l.unit_cost), sourceBatch, Number(l.source_movement_id));
  }
  await tx.prepare("UPDATE inventory_transfers SET reversal_document_id=?,reversal_reason=? WHERE id=? AND company_id=?").bind(reversalId, note, Number(row.id), companyId).run();
  await tx.prepare("UPDATE inventory_documents SET revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(Number(row.document_id), companyId).run();
}
async function insertId(db: Db, sql: string, values: (string | number)[]) { const r = await db.prepare(`${sql} RETURNING id`).bind(...values).first<{ id: number }>(); if (!r) throw new Error("调拨记录创建失败"); return Number(r.id); }
async function movement(db: Db, companyId: number, actorId: number, documentId: number, lineId: number, warehouseId: number, productId: number, type: string, day: string, qty: string, sign: string, cost: string, batchNumber: string, reversalOf: number | null = null) {
  const r = await db.prepare("INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id,reversal_of_id) VALUES (?,?,?,?,?,?,?,?::numeric*?::numeric,?::numeric,?,?,?) RETURNING id").bind(companyId, documentId, lineId, warehouseId, productId, type, day, qty, sign, cost, batchNumber, actorId, reversalOf).first<{ id: number }>(); if (!r) throw new Error("调拨流水创建失败"); return Number(r.id);
}
async function balance(db: Db, companyId: number, warehouseId: number, productId: number, batchNumber: string) {
  await db.prepare("INSERT INTO inventory_balances(company_id,warehouse_id,product_id,batch_number,quantity_on_hand,quantity_reserved,average_cost) VALUES (?,?,?,?,0,0,0) ON CONFLICT(company_id,warehouse_id,product_id,batch_number) DO NOTHING").bind(companyId, warehouseId, productId, batchNumber).run();
  const b = await db.prepare("SELECT id,quantity_on_hand::text AS qty,average_cost::text AS cost,quantity_on_hand>=0 AND quantity_on_hand>=quantity_reserved AS valid FROM inventory_balances WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=? FOR UPDATE").bind(companyId, warehouseId, productId, batchNumber).first<Row>();
  if (!b?.valid) throw new AuthError("相关库存为负数或预占异常，请先核对库存", 409, "transfer_invalid_balance"); return b;
}
async function warehouse(db: Db, companyId: number, id: number) { const w = await db.prepare("SELECT batch_managed FROM warehouses WHERE company_id=? AND id=? AND status='active' FOR SHARE").bind(companyId, id).first<Row>(); if (!w) throw new AuthError("仓库不存在、已停用或不属于当前公司", 409, "transfer_invalid_warehouse"); return Number(w.batch_managed) === 1; }
async function productRecord(db: Db, companyId: number, id: number) { const p = await db.prepare("SELECT code,name,unit FROM products WHERE company_id=? AND id=? AND status='active' FOR SHARE").bind(companyId, id).first<Row>(); if (!p || !String(p.unit ?? "").trim()) throw new AuthError("商品必须有效且设有库存单位", 409, "transfer_invalid_product"); return p; }
async function checkUnit(db: Db, companyId: number, l: Row) { if (String((await productRecord(db, companyId, Number(l.product_id))).unit).trim() !== String(l.unit)) throw new AuthError("商品单位与调拨快照不一致，不能过账或冲销", 409, "transfer_unit_mismatch"); }
async function noBackdate(db: Db, companyId: number, warehouseId: number, productId: number, batchNumber: string, day: string) { const r = await db.prepare("SELECT MAX(business_date)::text AS latest FROM inventory_movements WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=?").bind(companyId, warehouseId, productId, batchNumber).first<{ latest: string | null }>(); if (r?.latest && day < r.latest) throw new AuthError("相关商品批次存在更晚库存业务日期，不能倒序调拨", 409, "transfer_backdate_conflict"); }
function quantity(v: unknown) { try { return purchaseDecimal(v, "调拨数量", { positive: true }); } catch (e) { throw new AuthError(e instanceof Error ? e.message : "数量无效", 400, "transfer_invalid_quantity"); } }
function batch(v: unknown, managed: boolean) { const b = optionalText(v, "批次", 120); if (managed && !b || !managed && b) throw new AuthError(managed ? "批次仓库必须填写批次" : "非批次仓库不允许填写批次", 400, "transfer_invalid_batch"); return b; }
function reason(v: unknown) { const s = requiredText(v, "原因", 500); if (s.length < 4) throw new AuthError("原因至少 4 个字符", 400, "reason_too_short"); return s; }
function date(v: unknown, earliest = "") { const d = requiredText(v, "业务日期", 10); if (!isStrictCalendarDate(d) || d > businessToday() || d < earliest) throw new AuthError("日期无效、晚于今天或早于原单日期", 400, "transfer_invalid_date"); return d; }
function pageNumber(v: string | null, fallback: number, max: number) { const n = v ? Number(v) : fallback; if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new AuthError("分页参数无效", 400, "invalid_pagination"); return n; }
function number(prefix: string) { return `${prefix}-${businessToday().replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`; }
