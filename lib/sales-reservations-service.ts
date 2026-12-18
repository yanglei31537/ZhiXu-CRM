import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { salesReservationLike } from "./sales-reservations-input";
import { reservationQuantities, reservationQuantityString, reservationQuantityUnits } from "./sales-reservations-model";
import type { SalesReservation, SalesReservationEvent, SalesReservationsQuery, SalesReservationsResponse } from "./sales-reservations-types";

type Row = Record<string, unknown>;
const basis = { snapshotBasis: "current_reservation_events" as const, referenceDataBasis: "reservation_product_snapshot_and_current_references" as const };
const corrupt = (): never => { throw new AuthError("预占来源或累计数量不一致，请联系管理员核对", 409, "sales_reservation_data_inconsistent"); };
const optionalId = (value: unknown) => value == null ? null : Number(value);
function mapReservation(row: Row): SalesReservation {
  let quantities: ReturnType<typeof reservationQuantities>;
  try { quantities = reservationQuantities(String(row.quantity), String(row.released_quantity), String(row.consumed_quantity)); } catch { return corrupt(); }
  if (quantities.status !== row.status) return corrupt();
  return { id: Number(row.id), orderId: Number(row.order_id), orderItemId: Number(row.order_item_id), orderNumber: String(row.order_number), orderLineNumber: Number(row.order_line_number),
    customerId: Number(row.customer_id), customerName: String(row.customer_name), warehouseId: Number(row.warehouse_id), warehouseCode: String(row.warehouse_code), warehouseName: String(row.warehouse_name), warehouseStatus: String(row.warehouse_status),
    productId: Number(row.product_id), balanceId: Number(row.balance_id), batchNumber: String(row.batch_number), productCode: String(row.product_code), productName: String(row.product_name), unit: String(row.unit),
    currentProductCode: String(row.current_product_code), currentProductName: String(row.current_product_name), currentProductUnit: String(row.current_product_unit), currentProductStatus: String(row.current_product_status),
    ...quantities, eventCount: Number(row.event_count), lastEventId: optionalId(row.last_event_id), reason: String(row.reason), requestId: String(row.request_id), createdById: Number(row.actor_user_id), createdBy: String(row.created_by), createdAt: String(row.created_at) };
}
function mapEvent(row: Row): SalesReservationEvent {
  const consumes = row.event_type === "consume";
  if (!["release", "consume"].includes(String(row.event_type)) || (consumes && (!row.shipment_id || !row.shipment_line_id || !row.inventory_document_id || !row.inventory_document_line_id || !row.movement_id || !row.document_number || !row.shipment_business_date || Number(row.movement_count) !== 1))
    || (!consumes && row.shipment_line_id != null)) return corrupt();
  let amounts: ReturnType<typeof reservationQuantities>, quantity: string;
  try {
    amounts = reservationQuantities(String(row.original_quantity), String(row.released_after), String(row.consumed_after));
    const units = reservationQuantityUnits(String(row.quantity));
    if (units <= BigInt(0)) return corrupt();
    quantity = reservationQuantityString(units);
  } catch { return corrupt(); }
  return { id: Number(row.id), reservationId: Number(row.reservation_id), eventType: row.event_type as "release" | "consume", quantity,
    releasedQuantityAfter: amounts.releasedQuantity, consumedQuantityAfter: amounts.consumedQuantity, remainingQuantityAfter: amounts.remainingQuantity,
    reason: String(row.reason), requestId: String(row.request_id), createdById: Number(row.actor_user_id), createdBy: String(row.created_by), createdAt: String(row.created_at),
    shipmentId: optionalId(row.shipment_id), shipmentLineId: optionalId(row.shipment_line_id), inventoryDocumentId: optionalId(row.inventory_document_id), inventoryDocumentLineId: optionalId(row.inventory_document_line_id),
    movementId: optionalId(row.movement_id), documentNumber: row.document_number == null ? null : String(row.document_number), shipmentBusinessDate: row.shipment_business_date == null ? null : String(row.shipment_business_date) };
}

/** Totals use ALL events before status filtering or page selection. No financial columns are read. */
function readScope(query: SalesReservationsQuery) {
  const { filters: f } = query, where = ["r.company_id=?"], values: Array<string | number> = [query.companyId];
  for (const [column, value] of [["r.id", query.id], ["r.order_id", f.orderId], ["r.order_item_id", f.orderItemId], ["r.warehouse_id", f.warehouseId], ["r.product_id", f.productId]] as const) {
    if (value != null) { where.push(`${column}=?`); values.push(value); }
  }
  if (f.q) {
    const columns = ["o.order_number", "c.name", "r.product_code", "r.product_name", "p.code", "p.name", "w.code", "w.name", "r.batch_number", "r.reason"];
    where.push(`(${columns.map(column => `${column} ILIKE ? ESCAPE E'\\\\'`).join(" OR ")})`);
    values.push(...columns.map(() => salesReservationLike(f.q)));
  }
  const sql = `WITH source AS MATERIALIZED (
    SELECT r.id,r.company_id,r.order_id,r.order_item_id,r.balance_id,r.warehouse_id,r.product_id,r.batch_number,
      r.quantity,r.unit,r.product_code,r.product_name,r.reason,r.actor_user_id,r.request_id,r.created_at,
      o.order_number,i.line_number AS order_line_number,c.id AS customer_id,c.name AS customer_name,
      w.code AS warehouse_code,w.name AS warehouse_name,w.status AS warehouse_status,
      p.code AS current_product_code,p.name AS current_product_name,p.unit AS current_product_unit,p.status AS current_product_status,u.display_name AS created_by,
      totals.released_quantity,totals.consumed_quantity,totals.event_count,totals.last_event_id
    FROM sales_stock_reservations r
    JOIN orders o ON o.id=r.order_id AND o.company_id=r.company_id
    JOIN order_items i ON i.id=r.order_item_id AND i.order_id=r.order_id AND i.company_id=r.company_id
    JOIN customers c ON c.id=o.customer_id AND c.company_id=r.company_id
    JOIN warehouses w ON w.id=r.warehouse_id AND w.company_id=r.company_id
    JOIN products p ON p.id=r.product_id AND p.company_id=r.company_id
    JOIN users u ON u.id=r.actor_user_id
    JOIN LATERAL (SELECT COALESCE(SUM(e.quantity) FILTER(WHERE e.event_type='release'),0) AS released_quantity,
      COALESCE(SUM(e.quantity) FILTER(WHERE e.event_type='consume'),0) AS consumed_quantity,
      COUNT(*)::integer AS event_count,MAX(e.id) AS last_event_id
      FROM sales_stock_reservation_events e WHERE e.company_id=r.company_id AND e.reservation_id=r.id) totals ON true
    WHERE ${where.join(" AND ")}
  ), states AS (
    SELECT source.*,CASE WHEN quantity-released_quantity-consumed_quantity>0 THEN
      CASE WHEN released_quantity+consumed_quantity=0 THEN 'active' ELSE 'partial' END
      WHEN consumed_quantity=0 THEN 'released' WHEN released_quantity=0 THEN 'consumed' ELSE 'closed' END AS status FROM source
  ), filtered AS (SELECT * FROM states${f.status ? " WHERE status=?" : ""})`;
  if (f.status) values.push(f.status);
  return { sql, values };
}
const rowProjection = `SELECT id,company_id,order_id,order_item_id,balance_id,warehouse_id,product_id,batch_number,
  quantity::numeric(38,6)::text AS quantity,released_quantity::numeric(38,6)::text AS released_quantity,consumed_quantity::numeric(38,6)::text AS consumed_quantity,
  unit,product_code,product_name,reason,actor_user_id,request_id,created_at::text AS created_at,
  order_number,order_line_number,customer_id,customer_name,warehouse_code,warehouse_name,warehouse_status,
  current_product_code,current_product_name,current_product_unit,current_product_status,created_by,event_count,last_event_id,status FROM filtered`;

async function checkScope(db: PostgresDatabase, query: SalesReservationsQuery) {
  for (const [table, id] of [["orders", query.filters.orderId], ["order_items", query.filters.orderItemId], ["warehouses", query.filters.warehouseId], ["products", query.filters.productId]] as const) {
    if (id != null && !await db.prepare(`SELECT id FROM ${table} WHERE company_id=? AND id=?`).bind(query.companyId, id).first()) throw new AuthError("筛选对象不存在或不属于当前公司", 404, "sales_reservation_reference_not_found");
  }
}
function assertPage(total: number, query: SalesReservationsQuery) {
  if (query.page > Math.max(1, Math.ceil(total / query.pageSize))) throw new AuthError("页码超过当前查询范围，请返回有效页", 400, "sales_reservations_page_out_of_range");
}
async function readEvents(db: PostgresDatabase, query: SalesReservationsQuery, reservation: SalesReservation): Promise<SalesReservationsResponse> {
  assertPage(reservation.eventCount, query);
  const rows = await db.prepare(`WITH all_events AS MATERIALIZED (
    SELECT e.id,e.company_id,e.reservation_id,e.event_type,e.quantity,e.shipment_line_id,e.reason,e.actor_user_id,e.request_id,e.created_at,
      SUM(CASE WHEN e.event_type='release' THEN e.quantity ELSE 0 END) OVER(ORDER BY e.created_at,e.id ROWS UNBOUNDED PRECEDING) AS released_after,
      SUM(CASE WHEN e.event_type='consume' THEN e.quantity ELSE 0 END) OVER(ORDER BY e.created_at,e.id ROWS UNBOUNDED PRECEDING) AS consumed_after
    FROM sales_stock_reservation_events e WHERE e.company_id=? AND e.reservation_id=?
  ), selected AS MATERIALIZED (SELECT * FROM all_events ORDER BY created_at,id LIMIT ? OFFSET ?)
    SELECT e.id,e.reservation_id,e.event_type,e.quantity::numeric(38,6)::text AS quantity,e.reason,e.actor_user_id,e.request_id,e.created_at::text AS created_at,
      e.released_after::numeric(38,6)::text AS released_after,e.consumed_after::numeric(38,6)::text AS consumed_after,r.quantity::numeric(38,6)::text AS original_quantity,
      u.display_name AS created_by,e.shipment_line_id,sl.shipment_id,sl.inventory_document_id,sl.inventory_document_line_id,
      d.document_number,s.business_date::text AS shipment_business_date,m.movement_id,m.movement_count
    FROM selected e JOIN sales_stock_reservations r ON r.id=e.reservation_id AND r.company_id=e.company_id
    JOIN users u ON u.id=e.actor_user_id
    LEFT JOIN sales_shipment_lines sl ON sl.id=e.shipment_line_id AND sl.company_id=e.company_id AND sl.order_id=r.order_id AND sl.order_item_id=r.order_item_id AND sl.product_id=r.product_id AND sl.batch_number=r.batch_number
    LEFT JOIN sales_shipments s ON s.id=sl.shipment_id AND s.company_id=e.company_id AND s.order_id=r.order_id AND s.warehouse_id=r.warehouse_id
    LEFT JOIN inventory_documents d ON d.id=s.inventory_document_id AND d.company_id=e.company_id AND d.id=sl.inventory_document_id
    LEFT JOIN LATERAL (SELECT MIN(m.id) AS movement_id,COUNT(*)::integer AS movement_count FROM inventory_movements m
      WHERE m.company_id=e.company_id AND m.document_id=sl.inventory_document_id AND m.document_line_id=sl.inventory_document_line_id
        AND m.product_id=r.product_id AND m.warehouse_id=r.warehouse_id AND m.batch_number=r.batch_number AND m.movement_type='sales_out' AND m.reversal_of_id IS NULL) m ON true
    ORDER BY e.created_at,e.id`).bind(query.companyId, reservation.id, query.pageSize, (query.page - 1) * query.pageSize).all<Row>();
  return { companyId: query.companyId, ...basis, reservationId: reservation.id, lastEventId: reservation.lastEventId, total: reservation.eventCount, page: query.page, pageSize: query.pageSize, events: rows.results.map(mapEvent) };
}

export async function getSalesReservations(db: PostgresDatabase, query: SalesReservationsQuery, permissions: readonly string[]): Promise<SalesReservationsResponse> {
  if (!permissions.includes("orders.read") || !permissions.includes("inventory.read")) throw new AuthError("查看销售预占需要订单和库存查看权限", 403, "permission_denied");
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='30s'").run();
    const ready = await tx.prepare("SELECT to_regclass('public.sales_stock_reservations') IS NOT NULL AND to_regclass('public.sales_stock_reservation_events') IS NOT NULL AS ready").first<{ ready: boolean }>();
    if (!ready?.ready) throw new AuthError("销售预占数据结构尚未升级，请先完成系统升级", 409, "sales_reservation_upgrade_required");
    await checkScope(tx, query);
    const scope = readScope(query);
    if (query.id != null) {
      const row = await tx.prepare(`${scope.sql} ${rowProjection}`).bind(...scope.values).first<Row>();
      if (!row) throw new AuthError("销售预占记录不存在或不属于当前公司", 404, "sales_reservation_not_found");
      const reservation = mapReservation(row);
      if (query.section === "events") return readEvents(tx, query, reservation);
      return { companyId: query.companyId, ...basis, reservation };
    }
    const count = await tx.prepare(`${scope.sql} SELECT COUNT(*)::integer AS total FROM filtered`).bind(...scope.values).first<{ total: number }>();
    const total = Number(count?.total ?? 0); assertPage(total, query);
    const rows = await tx.prepare(`${scope.sql} ${rowProjection} ORDER BY filtered.created_at DESC,filtered.id DESC LIMIT ? OFFSET ?`).bind(...scope.values, query.pageSize, (query.page - 1) * query.pageSize).all<Row>();
    return { companyId: query.companyId, ...basis, rows: rows.results.map(mapReservation), total, page: query.page, pageSize: query.pageSize, filters: query.filters };
  });
}
