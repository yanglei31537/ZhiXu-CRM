import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { assertOperationNotStopped } from "./operation-recovery-service";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, enumValue, optionalText, plainObject, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { purchaseDecimal, purchaseRequestFingerprint } from "./purchasing-input";
import { assertLiveOrder } from "./order-history-policy";
import { reservationText, reservationUnits } from "./sales-stock-reservation-input";
import { reservationSchemaReady, requireReservationSchema, reserveSalesStock, releaseSalesStock, planReservationConsumption, recordReservationEvent } from "./sales-stock-reservation-mutations";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
const orderSql = `SELECT o.id,o.order_number,o.order_date,o.status,o.revision,o.migration_mode,o.customer_id,c.name AS customer_name,
  (SELECT COUNT(*)::integer FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id) AS item_count,
  (SELECT COUNT(*)::integer FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id AND i.product_id IS NULL) AS unmatched_line_count,
  COALESCE((SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id),0)::text AS quantity,
  COALESCE((SELECT SUM(l.quantity) FROM sales_shipment_lines l WHERE l.order_id=o.id AND l.company_id=o.company_id),0)::text AS shipped_quantity,
  (COALESCE((SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id),0)
    -COALESCE((SELECT SUM(l.quantity) FROM sales_shipment_lines l WHERE l.order_id=o.id AND l.company_id=o.company_id),0))::text AS remaining_quantity
  FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id`;

export async function getSalesFulfillment(db: Db, companyId: number, params: URLSearchParams) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='30s'").run();
    return readSalesFulfillment(tx, companyId, params);
  });
}

async function readSalesFulfillment(db: Db, companyId: number, params: URLSearchParams) {
  const customerId = params.has("customerId") ? positiveInteger(params.get("customerId"), "客户") : 0;
  const query = optionalText(params.get("q"), "搜索词", 120);
  const productQuery = optionalText(params.get("productQuery"), "商品搜索词", 120);
  const warehouseRows = await db.prepare("SELECT id,code,name,batch_managed FROM warehouses WHERE company_id=? AND status='active' ORDER BY code,id").bind(companyId).all<Row>();
  const productRows = await db.prepare(`SELECT id,code,name,unit FROM products WHERE company_id=? AND status='active'
    AND (?='' OR code ILIKE ? OR name ILIKE ?) ORDER BY code,id LIMIT 100`).bind(companyId, productQuery, `%${productQuery}%`, `%${productQuery}%`).all<Row>();
  const options = { warehouses: warehouseRows.results.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name), batchManaged: Number(row.batch_managed) === 1 })),
    products: productRows.results.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name), unit: String(row.unit ?? "") })) };
  if (params.has("id")) {
    const id = positiveInteger(params.get("id"), "销售订单");
    const order = await getSalesFulfillmentOrder(db, companyId, id);
    if (customerId && order.customerId !== customerId) throw new AuthError("销售订单不属于指定客户", 404, "sales_order_not_found");
    const reservationReady = await reservationSchemaReady(db);
    const ownReserved = reservationReady ? `COALESCE((SELECT SUM(r.quantity-COALESCE((SELECT SUM(e.quantity) FROM sales_stock_reservation_events e WHERE e.company_id=r.company_id AND e.reservation_id=r.id),0)) FROM sales_stock_reservations r WHERE r.company_id=b.company_id AND r.balance_id=b.id AND r.order_id=${id}),0)` : "0";
    const ownLineReservations = reservationReady ? `(SELECT COALESCE(jsonb_agg(jsonb_build_object('orderItemId',x.order_item_id,'remainingQuantity',x.quantity::text) ORDER BY x.order_item_id),'[]'::jsonb)
      FROM (SELECT r.order_item_id,SUM(r.quantity-COALESCE((SELECT SUM(e.quantity) FROM sales_stock_reservation_events e WHERE e.company_id=r.company_id AND e.reservation_id=r.id),0)) AS quantity
        FROM sales_stock_reservations r WHERE r.company_id=b.company_id AND r.balance_id=b.id AND r.order_id=${id} GROUP BY r.order_item_id) x WHERE x.quantity>0)` : "'[]'::jsonb";
    const stock = await db.prepare(`SELECT b.id AS balance_id,b.warehouse_id,w.name AS warehouse_name,b.product_id,b.batch_number,b.quantity_on_hand::text AS quantity_on_hand,
      b.quantity_reserved::text AS quantity_reserved,(b.quantity_on_hand-b.quantity_reserved)::text AS available_quantity
      ,(${ownReserved})::text AS own_reserved_quantity,(b.quantity_on_hand-b.quantity_reserved+${ownReserved})::text AS fulfillable_quantity
      ,${ownLineReservations} AS line_reservations
      FROM inventory_balances b JOIN warehouses w ON w.id=b.warehouse_id AND w.company_id=b.company_id
      WHERE b.company_id=? AND w.status='active' AND b.product_id IN (SELECT product_id FROM order_items WHERE order_id=? AND company_id=?)
      ORDER BY w.code,b.product_id,b.batch_number`).bind(companyId, id, companyId).all<Row>();
    return { order, options, reservationReady, stock: stock.results.map(row => ({ balanceId: Number(row.balance_id), warehouseId: Number(row.warehouse_id), warehouseName: String(row.warehouse_name),
      productId: Number(row.product_id), batchNumber: String(row.batch_number), quantityOnHand: String(row.quantity_on_hand), quantityReserved: String(row.quantity_reserved), availableQuantity: String(row.available_quantity),
      ownReservedQuantity: String(row.own_reserved_quantity), fulfillableQuantity: String(row.fulfillable_quantity), lineReservations: row.line_reservations as { orderItemId: number; remainingQuantity: string }[] })) };
  }
  const page = pagination(params.get("page"), 1, 1_000_000), pageSize = pagination(params.get("pageSize"), 20, 100);
  const where = "o.company_id=? AND (?=0 OR o.customer_id=?) AND (?='' OR o.order_number ILIKE ? OR c.name ILIKE ?)";
  const bindings = [companyId, customerId, customerId, query, `%${query}%`, `%${query}%`];
  const total = await db.prepare(`SELECT COUNT(*)::integer AS total FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id WHERE ${where}`).bind(...bindings).first<{ total: number }>();
  const rows = await db.prepare(`${orderSql} WHERE ${where} ORDER BY o.order_date DESC,o.id DESC LIMIT ? OFFSET ?`).bind(...bindings, pageSize, (page - 1) * pageSize).all<Row>();
  return { orders: rows.results.map(mapOrder), total: Number(total?.total ?? 0), page, pageSize, options };
}

export async function getSalesFulfillmentOrder(db: Db, companyId: number, id: number) {
  const row = await db.prepare(`${orderSql} WHERE o.id=? AND o.company_id=?`).bind(id, companyId).first<Row>();
  if (!row) throw new AuthError("销售订单不存在或不属于当前公司", 404, "sales_order_not_found");
  const reservationReady = await reservationSchemaReady(db);
  const reserved = reservationReady ? "COALESCE((SELECT SUM(r.quantity-COALESCE((SELECT SUM(e.quantity) FROM sales_stock_reservation_events e WHERE e.company_id=r.company_id AND e.reservation_id=r.id),0)) FROM sales_stock_reservations r WHERE r.company_id=i.company_id AND r.order_item_id=i.id),0)" : "0";
  const lines = await db.prepare(`SELECT i.id,i.product_id,i.product_code,i.product_name,i.unit,i.quantity::text AS quantity,(${reserved})::text AS reserved_quantity,
    p.code AS linked_product_code,p.name AS linked_product_name,p.unit AS linked_product_unit,p.status AS linked_product_status,
    COALESCE((SELECT SUM(l.quantity) FROM sales_shipment_lines l WHERE l.order_item_id=i.id AND l.company_id=i.company_id),0)::text AS shipped_quantity,
    (i.quantity-COALESCE((SELECT SUM(l.quantity) FROM sales_shipment_lines l WHERE l.order_item_id=i.id AND l.company_id=i.company_id),0))::text AS remaining_quantity
    FROM order_items i LEFT JOIN products p ON p.id=i.product_id AND p.company_id=i.company_id WHERE i.order_id=? AND i.company_id=? ORDER BY i.line_number`).bind(id, companyId).all<Row>();
  const shipments = await db.prepare(`SELECT s.*,d.document_number,w.name AS warehouse_name,u.display_name AS created_by
    FROM sales_shipments s JOIN inventory_documents d ON d.id=s.inventory_document_id AND d.company_id=s.company_id
    JOIN warehouses w ON w.id=s.warehouse_id AND w.company_id=s.company_id JOIN users u ON u.id=s.created_by_user_id
    WHERE s.order_id=? AND s.company_id=? ORDER BY s.business_date,s.id`).bind(id, companyId).all<Row>();
  const shipmentLines = await db.prepare(`SELECT l.shipment_id,l.order_item_id,l.quantity::text AS quantity,l.batch_number,i.product_code,i.product_name
    FROM sales_shipment_lines l JOIN order_items i ON i.id=l.order_item_id AND i.company_id=l.company_id WHERE l.order_id=? AND l.company_id=? ORDER BY l.id`).bind(id, companyId).all<Row>();
  return { ...mapOrder(row), reservationReady, reservedQuantity: reservationText(lines.results.reduce((sum, line) => sum + reservationUnits(String(line.reserved_quantity)), BigInt(0))),
    lines: lines.results.map(line => ({ id: Number(line.id), productId: line.product_id == null ? null : Number(line.product_id),
    productCode: String(line.product_code ?? ""), productName: String(line.product_name), unit: String(line.unit ?? ""), linkedProductCode: String(line.linked_product_code ?? ""),
    linkedProductName: String(line.linked_product_name ?? ""), linkedProductUnit: String(line.linked_product_unit ?? ""), linkedProductStatus: String(line.linked_product_status ?? ""), quantity: String(line.quantity), shippedQuantity: String(line.shipped_quantity), remainingQuantity: String(line.remaining_quantity), reservedQuantity: String(line.reserved_quantity) })),
    shipments: shipments.results.map(shipment => ({ id: Number(shipment.id), documentNumber: String(shipment.document_number), inventoryDocumentId: Number(shipment.inventory_document_id),
      warehouseId: Number(shipment.warehouse_id), warehouseName: String(shipment.warehouse_name), businessDate: String(shipment.business_date), notes: String(shipment.notes),
      createdBy: String(shipment.created_by), createdAt: String(shipment.created_at), lines: shipmentLines.results.filter(line => Number(line.shipment_id) === Number(shipment.id)).map(line => ({
        orderItemId: Number(line.order_item_id), productCode: String(line.product_code ?? ""), productName: String(line.product_name), quantity: String(line.quantity), batchNumber: String(line.batch_number) })) })) };
}

function mapOrder(row: Row) {
  const quantity = String(row.quantity), shipped = String(row.shipped_quantity), remaining = String(row.remaining_quantity);
  const isZero = (value: string) => /^0(?:\.0+)?$/.test(value);
  return { id: Number(row.id), orderNumber: String(row.order_number), customerId: Number(row.customer_id), customerName: String(row.customer_name), orderDate: String(row.order_date),
    status: String(row.status), migrationMode: String(row.migration_mode ?? "live"), revision: Number(row.revision), itemCount: Number(row.item_count), unmatchedLineCount: Number(row.unmatched_line_count),
    quantity, shippedQuantity: row.migration_mode !== "live" ? "—" : shipped, remainingQuantity: row.migration_mode !== "live" ? "—" : remaining,
    fulfillmentStatus: row.migration_mode !== "live" ? "historical" : !isZero(quantity) && isZero(remaining) ? "shipped" : isZero(shipped) ? "unshipped" : "partial_shipped" };
}

export async function mutateSalesFulfillment(db: Db, companyId: number, actor: Actor, payload: Row) {
  const action = enumValue(payload.action, ["bind_product", "ship", "reserve_stock", "release_stock"] as const, "销售履约操作");
  const requestId = requiredText(payload.requestId, "请求标识", 100);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new AuthError("请求标识须为 8-100 位字母、数字、下划线或连字符", 400, "invalid_request_id");
  const hash = purchaseRequestFingerprint(payload);
  const mutationPayload = { ...payload, requestId };
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
    const previous = await tx.prepare("SELECT request_hash,actor_user_id,response_json FROM sales_fulfillment_requests WHERE company_id=? AND request_id=?").bind(companyId, requestId).first<Row>();
    if (previous) {
      if (previous.request_hash !== hash || Number(previous.actor_user_id) !== actor.id) throw new AuthError("请求标识已用于另一操作", 409, "idempotency_conflict");
      return { ...(typeof previous.response_json === "string" ? JSON.parse(previous.response_json) : previous.response_json) as Row, replayed: true };
    }
    await assertOperationNotStopped(tx, companyId, actor.id, "sales_fulfillment", requestId);
    const company = await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR SHARE").bind(companyId).first();
    if (!company) throw new AuthError("公司不存在或已停用", 404, "company_not_found");
    const id = positiveInteger(payload.id, "销售订单"), revision = positiveInteger(payload.revision, "版本");
    const order = await tx.prepare("SELECT * FROM orders WHERE id=? AND company_id=? FOR UPDATE").bind(id, companyId).first<Row>();
    if (!order) throw new AuthError("销售订单不存在或不属于当前公司", 404, "sales_order_not_found");
    if (Number(order.revision) !== revision) throw new AuthError("销售订单已被更新，请刷新后重试", 409, "revision_conflict");
    let additional: Row = {};
    if (action === "bind_product") await bindProduct(tx, companyId, actor, order, payload);
    else if (action === "reserve_stock" || action === "release_stock") {
      await requireReservationSchema(tx);
      additional = action === "reserve_stock" ? await reserveSalesStock(tx, companyId, actor, order, mutationPayload) : await releaseSalesStock(tx, companyId, actor, order, mutationPayload);
      await audit(tx, companyId, actor, action, id, { orderNumber: order.order_number, previousRevision: revision, revision: revision + 1, reason: payload.reason, ...additional });
    } else additional = await shipSalesOrder(tx, companyId, actor, order, mutationPayload);
    await tx.prepare("UPDATE orders SET revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(id, companyId).run();
    const result = { order: await getSalesFulfillmentOrder(tx, companyId, id), ...additional, replayed: false };
    await tx.prepare(`INSERT INTO sales_fulfillment_requests (company_id,request_id,request_hash,action,actor_user_id,order_id,response_json)
      VALUES (?,?,?,?,?,?,?::jsonb)`).bind(companyId, requestId, hash, action, actor.id, id, JSON.stringify(result)).run();
    return result;
  });
}

async function bindProduct(tx: Db, companyId: number, actor: Actor, order: Row, payload: Row) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision", "orderItemId", "productId", "reason"]);
  if (order.status === "cancelled") throw new AuthError("已取消订单不能绑定库存商品", 409, "sales_order_cancelled");
  const lineId = positiveInteger(payload.orderItemId, "订单商品行"), productId = positiveInteger(payload.productId, "库存商品");
  const reason = requiredText(payload.reason, "绑定原因", 500);
  if (reason.length < 4) throw new AuthError("绑定原因至少 4 个字符", 400, "reason_too_short");
  const line = await tx.prepare("SELECT * FROM order_items WHERE id=? AND order_id=? AND company_id=? FOR UPDATE").bind(lineId, Number(order.id), companyId).first<Row>();
  if (!line) throw new AuthError("商品行不属于当前订单", 409, "sales_source_invalid");
  if (line.product_id != null) throw new AuthError("该行已有关联商品，不能改绑以改变库存责任", 409, "sales_product_already_bound");
  const product = await productReference(tx, companyId, productId);
  assertSameUnit(line.unit, product.unit);
  await tx.prepare("UPDATE order_items SET product_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND order_id=? AND company_id=? AND product_id IS NULL").bind(productId, lineId, Number(order.id), companyId).run();
  await audit(tx, companyId, actor, "bind_product", Number(order.id), { orderItemId: lineId, productId, previousProductId: null, reason,
    historicalProductCode: line.product_code, historicalProductName: line.product_name, inventoryProductCode: product.code, inventoryProductName: product.name, unit: line.unit });
}

async function shipSalesOrder(tx: Db, companyId: number, actor: Actor, order: Row, payload: Row) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision", "warehouseId", "businessDate", "notes", "lines"]);
  assertLiveOrder(order, "重新发货");
  if (!["stored", "completed"].includes(String(order.status))) throw new AuthError("只有已入库或已完成登记的销售订单可以发货，待审核、异常和已取消订单不可发货", 409, "sales_not_shippable");
  const businessDate = requiredText(payload.businessDate, "发货日期", 10);
  if (!isStrictCalendarDate(businessDate) || businessDate > businessToday()) throw new AuthError("发货日期无效或晚于今天", 400, "invalid_shipment_date");
  if (businessDate < String(order.order_date)) throw new AuthError("发货日期不能早于订单日期", 400, "shipment_before_order");
  const warehouseId = positiveInteger(payload.warehouseId, "发货仓库"), notes = optionalText(payload.notes, "发货备注", 2000);
  const warehouse = await tx.prepare("SELECT id,batch_managed FROM warehouses WHERE id=? AND company_id=? AND status='active' FOR UPDATE").bind(warehouseId, companyId).first<Row>();
  if (!warehouse) throw new AuthError("发货仓库不存在、已停用或不属于当前公司", 409, "sales_warehouse_invalid");
  if (!Array.isArray(payload.lines) || !payload.lines.length || payload.lines.length > 100) throw new AuthError("发货明细必须为 1-100 行", 400, "invalid_shipment_lines");
  const seen = new Set<number>();
  const normalized = [];
  const reservationReady = await reservationSchemaReady(tx);
  for (const [index, entry] of payload.lines.entries()) {
    const input = plainObject(entry, `第 ${index + 1} 行发货明细`); assertOnlyKeys(input, ["orderItemId", "quantity", "batchNumber"]);
    const lineId = positiveInteger(input.orderItemId, "订单商品行");
    if (seen.has(lineId)) throw new AuthError("同一订单行本次只能发一个批次，不同批次请分次发货", 400, "duplicate_shipment_line");
    seen.add(lineId);
    let quantity: string;
    try { quantity = purchaseDecimal(input.quantity, "发货数量", { positive: true }); } catch (error) { throw new AuthError(error instanceof Error ? error.message : "发货数量无效", 400, "invalid_shipment_quantity"); }
    const line = await tx.prepare(`SELECT i.*, (i.quantity-COALESCE((SELECT SUM(s.quantity) FROM sales_shipment_lines s WHERE s.order_item_id=i.id AND s.company_id=i.company_id),0))>=?::numeric AS sufficient_remaining
      FROM order_items i WHERE i.id=? AND i.order_id=? AND i.company_id=? FOR UPDATE`).bind(quantity, lineId, Number(order.id), companyId).first<Row>();
    if (!line) throw new AuthError("发货商品行不属于当前销售订单", 409, "sales_source_invalid");
    if (!line.product_id) throw new AuthError(`第 ${index + 1} 行尚未关联库存商品，请先匹配商品`, 409, "sales_product_unmatched");
    if (!line.sufficient_remaining) throw new AuthError(`第 ${index + 1} 行超过订单剩余可发数量`, 409, "sales_over_shipment");
    const productId = Number(line.product_id), product = await productReference(tx, companyId, productId);
    assertSameUnit(line.unit, product.unit);
    const batchNumber = Number(warehouse.batch_managed) === 1 ? requiredText(input.batchNumber, "发货批次号", 100) : "";
    const latest = await tx.prepare(`SELECT MAX(business_date)::text AS latest_date FROM inventory_movements WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=?`)
      .bind(companyId, warehouseId, productId, batchNumber).first<{ latest_date: string | null }>();
    if (latest?.latest_date && businessDate < latest.latest_date) throw new AuthError(`商品 ${String(product.code)} 已有更晚库存业务，不能倒序发货影响成本`, 409, "shipment_backdate_conflict");
    const reservationPlan = reservationReady ? await planReservationConsumption(tx, companyId, lineId, warehouseId, productId, batchNumber, quantity, businessDate)
      : { events: [], consumedQuantity: "0", unreservedQuantity: quantity };
    const balance = await tx.prepare(`UPDATE inventory_balances SET quantity_on_hand=quantity_on_hand-?::numeric,quantity_reserved=quantity_reserved-?::numeric,revision=revision+1,updated_at=CURRENT_TIMESTAMP
      WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=? AND quantity_on_hand-quantity_reserved+?::numeric>=?::numeric AND quantity_reserved>=?::numeric
      RETURNING average_cost::text AS average_cost`).bind(quantity, reservationPlan.consumedQuantity, companyId, warehouseId, productId, batchNumber, reservationPlan.consumedQuantity, quantity, reservationPlan.consumedQuantity).first<{ average_cost: string }>();
    if (!balance) throw new AuthError(`商品 ${String(product.code)} 当前批次可用库存不足（已扣除预占数量）`, 409, "insufficient_available_stock");
    normalized.push({ lineId, productId, quantity, batchNumber, unitCost: balance.average_cost, reservationPlan });
  }
  const documentNumber = `SOI-${businessToday().replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`;
  const document = await tx.prepare(`INSERT INTO inventory_documents (company_id,document_number,document_type,business_date,warehouse_id,status,reference_entity_type,
    reference_entity_id,reason,created_by_user_id,approved_by_user_id,approved_at)
    VALUES (?,?,'sales_issue',?,?,'posted','order',?,?,?,?,CURRENT_TIMESTAMP) RETURNING id`)
    .bind(companyId, documentNumber, businessDate, warehouseId, String(order.id), notes || "销售订单发货", actor.id, actor.id).first<{ id: number }>();
  if (!document) throw new Error("销售出库单创建失败");
  const shipment = await tx.prepare(`INSERT INTO sales_shipments (company_id,order_id,inventory_document_id,warehouse_id,business_date,notes,created_by_user_id)
    VALUES (?,?,?,?,?,?,?) RETURNING id`).bind(companyId, Number(order.id), document.id, warehouseId, businessDate, notes, actor.id).first<{ id: number }>();
  if (!shipment) throw new Error("销售发货记录创建失败");
  const reservationEvents: Row[] = [];
  for (const [index, line] of normalized.entries()) {
    const inventoryLine = await tx.prepare(`INSERT INTO inventory_document_lines (company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number)
      VALUES (?,?,?,?,?::numeric,?::numeric,?) RETURNING id`).bind(companyId, document.id, line.productId, index + 1, line.quantity, line.unitCost, line.batchNumber).first<{ id: number }>();
    if (!inventoryLine) throw new Error("销售库存明细创建失败");
    const shipmentLine = await tx.prepare(`INSERT INTO sales_shipment_lines (company_id,shipment_id,order_id,order_item_id,inventory_document_id,inventory_document_line_id,product_id,quantity,unit_cost,batch_number)
      VALUES (?,?,?,?,?,?,?,?::numeric,?::numeric,?) RETURNING id`).bind(companyId, shipment.id, Number(order.id), line.lineId, document.id, inventoryLine.id, line.productId, line.quantity, line.unitCost, line.batchNumber).first<{ id: number }>();
    if (!shipmentLine) throw new Error("销售发货明细创建失败");
    await tx.prepare(`INSERT INTO inventory_movements (company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id)
      VALUES (?,?,?,?,?,'sales_out',?,-?::numeric,?::numeric,?,?)`).bind(companyId, document.id, inventoryLine.id, warehouseId, line.productId, businessDate, line.quantity, line.unitCost, line.batchNumber, actor.id).run();
    for (const event of line.reservationPlan.events) reservationEvents.push(await recordReservationEvent(tx, companyId, actor, String(payload.requestId), event.reservationId,
      "consume", event.quantity, "销售发货消费本行现货预占", shipmentLine.id));
  }
  await audit(tx, companyId, actor, "ship", Number(order.id), { shipmentId: shipment.id, inventoryDocumentId: document.id, documentNumber, warehouseId, businessDate,
    previousRevision: order.revision, lines: normalized });
  return { shipment: { id: Number(shipment.id), documentNumber, inventoryDocumentId: Number(document.id), warehouseId, businessDate }, reservationEvents };
}

async function productReference(tx: Db, companyId: number, id: number) {
  const row = await tx.prepare("SELECT id,code,name,unit FROM products WHERE id=? AND company_id=? AND status='active' FOR SHARE").bind(id, companyId).first<Row>();
  if (!row) throw new AuthError("库存商品不存在、已停用或不属于当前公司", 409, "sales_product_invalid");
  return row;
}
function assertSameUnit(historical: unknown, canonical: unknown) {
  const source = String(historical ?? "").trim(), target = String(canonical ?? "").trim();
  if (!source || !target || source !== target) throw new AuthError("历史订单与库存商品计量单位缺失或不一致，需先核实单位换算，不能直接按原数量出库", 409, "sales_unit_mismatch");
}
async function audit(tx: Db, companyId: number, actor: Actor, action: string, orderId: number, detail: unknown) {
  await tx.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,'order',?,?)")
    .bind(companyId, actor.id, actor.displayName, action, String(orderId), safeAuditJson(detail)).run();
}
function pagination(value: string | null, fallback: number, max: number) {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) throw new AuthError("分页参数无效", 400, "invalid_pagination");
  return parsed;
}
