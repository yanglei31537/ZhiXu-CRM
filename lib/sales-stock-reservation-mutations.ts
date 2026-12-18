import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { assertLiveOrder } from "./order-history-policy";
import { parseReservationMutation, allocateReservationConsumption, reservationUnits } from "./sales-stock-reservation-input";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
export async function reservationSchemaReady(db: Db) {
  const row = await db.prepare("SELECT to_regclass('public.sales_stock_reservations') IS NOT NULL AND to_regclass('public.sales_stock_reservation_events') IS NOT NULL AS ready").first<{ ready: boolean }>();
  return row?.ready === true;
}
export async function requireReservationSchema(db: Db) {
  if (!await reservationSchemaReady(db)) throw new AuthError("现货预占数据库尚未升级，请完成本地更新后重试", 409, "migration_not_ready");
}
const remainingSql = "r.quantity-COALESCE((SELECT SUM(e.quantity) FROM sales_stock_reservation_events e WHERE e.company_id=r.company_id AND e.reservation_id=r.id),0)";

export async function reserveSalesStock(tx: Db, companyId: number, actor: Actor, order: Row, payload: Row) {
  const input = parseReservationMutation(payload, "reserve_stock");
  assertLiveOrder(order, "预占现货");
  if (!["stored", "completed"].includes(String(order.status))) throw new AuthError("只有有效已登记的销售订单可以预占现货", 409, "sales_not_reservable");
  if (String(order.order_date) > businessToday()) throw new AuthError("不能在订单日期前预占现货", 409, "reservation_before_order");
  const warehouseId = input.warehouseId!;
  const warehouse = await tx.prepare("SELECT id,batch_managed FROM warehouses WHERE id=? AND company_id=? AND status='active' FOR SHARE").bind(warehouseId, companyId).first<Row>();
  if (!warehouse) throw new AuthError("仓库不存在、已停用或不属于当前公司", 409, "sales_warehouse_invalid");
  const cutoff = await tx.prepare("SELECT MAX(cutoff_date)::text AS cutoff FROM inventory_openings WHERE company_id=? AND warehouse_id=? AND status IN('approved','reversed')").bind(companyId, warehouseId).first<{ cutoff: string | null }>();
  if (cutoff?.cutoff && businessToday() <= cutoff.cutoff) throw new AuthError("预占操作日必须晚于该仓库期初截止日", 409, "reservation_opening_cutoff");
  const reservations: Row[] = [];
  for (const entry of input.lines) {
    const line = await tx.prepare(`SELECT i.id,i.product_id,i.unit,
      i.quantity-COALESCE((SELECT SUM(s.quantity) FROM sales_shipment_lines s WHERE s.company_id=i.company_id AND s.order_item_id=i.id),0)
      -COALESCE((SELECT SUM(${remainingSql}) FROM sales_stock_reservations r WHERE r.company_id=i.company_id AND r.order_item_id=i.id),0)>=?::numeric AS enough
      FROM order_items i WHERE i.company_id=? AND i.order_id=? AND i.id=? FOR UPDATE`).bind(entry.quantity, companyId, Number(order.id), entry.id).first<Row>();
    if (!line || line.product_id == null) throw new AuthError("订单明细不存在或尚未关联库存商品", 409, "sales_source_invalid");
    if (!line.enough) throw new AuthError("预占数量超过该订单行尚未发货且尚未预占的数量", 409, "reservation_exceeds_order");
    const product = await tx.prepare("SELECT id,code,name,unit FROM products WHERE company_id=? AND id=? AND status='active' FOR SHARE").bind(companyId, Number(line.product_id)).first<Row>();
    if (!product) throw new AuthError("商品不存在或已停用", 409, "sales_product_invalid");
    if (!line.unit || line.unit !== product.unit) throw new AuthError("订单与库存商品单位不一致，不能直接预占", 409, "sales_unit_mismatch");
    if ((Number(warehouse.batch_managed) === 1) !== Boolean(entry.batchNumber)) throw new AuthError("批次仓必须指定批次，普通仓不能填写批次", 400, "reservation_batch_mismatch");
    const balance = await tx.prepare(`SELECT id FROM inventory_balances WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=? FOR UPDATE`)
      .bind(companyId, warehouseId, Number(product.id), entry.batchNumber).first<{ id: number }>();
    if (!balance) throw new AuthError("所选商品和批次尚无现货库存", 409, "reservation_stock_not_found");
    const changed = await tx.prepare(`UPDATE inventory_balances SET quantity_reserved=quantity_reserved+?::numeric,revision=revision+1,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND company_id=? AND quantity_on_hand-quantity_reserved>=?::numeric RETURNING id`).bind(entry.quantity, balance.id, companyId, entry.quantity).first();
    if (!changed) throw new AuthError("当前批次可用现货不足，不能预占其他订单的库存", 409, "insufficient_available_stock");
    const fact = await tx.prepare(`INSERT INTO sales_stock_reservations(company_id,order_id,order_item_id,balance_id,warehouse_id,product_id,batch_number,quantity,unit,product_code,product_name,reason,actor_user_id,request_id)
      VALUES (?,?,?,?,?,?,?,?::numeric,?,?,?,?,?,?) RETURNING id,quantity::text AS quantity,created_at::text AS created_at`)
      .bind(companyId, Number(order.id), entry.id, balance.id, warehouseId, Number(product.id), entry.batchNumber, entry.quantity, String(product.unit), String(product.code), String(product.name), input.reason, actor.id, String(payload.requestId)).first<Row>();
    if (!fact) throw new Error("预占事实创建失败");
    reservations.push({ id: Number(fact.id), orderItemId: entry.id, balanceId: balance.id, warehouseId, productId: Number(product.id), batchNumber: entry.batchNumber,
      quantity: String(fact.quantity), unit: String(product.unit), productCode: String(product.code), productName: String(product.name), reason: input.reason, actorUserId: actor.id,
      requestId: String(payload.requestId), createdAt: String(fact.created_at) });
  }
  return { reservations };
}

export async function releaseSalesStock(tx: Db, companyId: number, actor: Actor, order: Row, payload: Row) {
  const input = parseReservationMutation(payload, "release_stock"), reservationEvents: Row[] = [];
  for (const entry of input.lines) {
    const source = await tx.prepare(`SELECT r.id,r.balance_id,(${remainingSql})>=?::numeric AS enough FROM sales_stock_reservations r
      WHERE r.company_id=? AND r.order_id=? AND r.id=?`).bind(entry.quantity, companyId, Number(order.id), entry.id).first<Row>();
    if (!source) throw new AuthError("预占记录不属于当前公司和订单", 409, "reservation_source_invalid");
    if (!source.enough) throw new AuthError("释放数量超过仍有效的预占数量，已发货消费的数量不能释放", 409, "reservation_over_release");
    const changed = await tx.prepare(`UPDATE inventory_balances SET quantity_reserved=quantity_reserved-?::numeric,revision=revision+1,updated_at=CURRENT_TIMESTAMP
      WHERE company_id=? AND id=? AND quantity_reserved>=?::numeric RETURNING id`).bind(entry.quantity, companyId, Number(source.balance_id), entry.quantity).first();
    if (!changed) throw new AuthError("预占余额异常，请管理员核对，未执行释放", 409, "reservation_cache_conflict");
    reservationEvents.push(await recordReservationEvent(tx, companyId, actor, String(payload.requestId), entry.id, "release", entry.quantity, input.reason, null));
  }
  return { reservationEvents };
}

export async function planReservationConsumption(tx: Db, companyId: number, orderItemId: number, warehouseId: number, productId: number, batchNumber: string, quantity: string, businessDate: string) {
  const rows = await tx.prepare(`SELECT r.id,(${remainingSql})::text AS remaining_quantity,(r.created_at AT TIME ZONE 'Asia/Shanghai')::date::text AS operation_date
    FROM sales_stock_reservations r WHERE r.company_id=? AND r.order_item_id=? AND r.warehouse_id=? AND r.product_id=? AND r.batch_number=? AND (${remainingSql})>0
    ORDER BY r.created_at,r.id`).bind(companyId, orderItemId, warehouseId, productId, batchNumber).all<Row>();
  const plan = allocateReservationConsumption(rows.results.map(row => ({ id: Number(row.id), remainingQuantity: String(row.remaining_quantity) })), quantity);
  const consumedIds = new Set(plan.events.map(event => event.reservationId));
  if (rows.results.some(row => consumedIds.has(Number(row.id)) && businessDate < String(row.operation_date))) throw new AuthError("发货日期不能早于本次消费的预占操作日期", 409, "shipment_before_reservation");
  const capacity = await tx.prepare(`SELECT (i.quantity-COALESCE((SELECT SUM(s.quantity) FROM sales_shipment_lines s WHERE s.company_id=i.company_id AND s.order_item_id=i.id),0)
    -COALESCE((SELECT SUM(${remainingSql}) FROM sales_stock_reservations r WHERE r.company_id=i.company_id AND r.order_item_id=i.id),0)+?::numeric)>=?::numeric AS enough
    FROM order_items i WHERE i.company_id=? AND i.id=?`).bind(plan.consumedQuantity, quantity, companyId, orderItemId).first<{ enough: boolean }>();
  if (!capacity?.enough) throw new AuthError("该订单行其他仓库或批次仍有预占，请先释放对应预占或从指定批次发货", 409, "shipment_reserved_elsewhere");
  // Exact bigint allocator never rounds or converts a reservation balance to Number.
  if (reservationUnits(plan.consumedQuantity) > reservationUnits(quantity)) throw new Error("Invalid reservation allocation");
  return plan;
}

export async function recordReservationEvent(tx: Db, companyId: number, actor: Actor, requestId: string, reservationId: number,
  eventType: "release" | "consume", quantity: string, reason: string, shipmentLineId: number | null) {
  const row = await tx.prepare(`INSERT INTO sales_stock_reservation_events(company_id,reservation_id,event_type,quantity,shipment_line_id,reason,actor_user_id,request_id)
    VALUES (?,?,?,?::numeric,?,?,?,?) RETURNING id,quantity::text AS quantity,created_at::text AS created_at`)
    .bind(companyId, reservationId, eventType, quantity, shipmentLineId, reason, actor.id, requestId).first<Row>();
  if (!row) throw new Error("预占事件创建失败");
  return { id: Number(row.id), reservationId, eventType, quantity: String(row.quantity), shipmentLineId, reason, actorUserId: actor.id, requestId, createdAt: String(row.created_at) };
}
