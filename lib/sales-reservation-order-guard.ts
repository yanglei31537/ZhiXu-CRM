import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";

type CorrectedLine = { id: number; productId: number | null; unit: string };

/** Must be called under inventory-company advisory lock followed by the source order row lock. */
export async function assertOrderReservationEditable(db: PostgresDatabase, companyId: number, orderId: number, lines?: readonly CorrectedLine[]) {
  const schema = await db.prepare(`SELECT to_regclass('public.sales_stock_reservations') IS NOT NULL AS reservations,
    to_regclass('public.sales_stock_reservation_events') IS NOT NULL AS events`).first<{ reservations: boolean; events: boolean }>();
  if (!schema?.reservations && !schema?.events) return; // Existing installations before migration 0060.
  if (!schema?.reservations || !schema?.events) throw new AuthError("库存预占结构尚未升级完整，请先完成数据库升级", 409, "sales_reservations_upgrade_required");
  const active = await db.prepare(`SELECT r.id FROM sales_stock_reservations r
    WHERE r.company_id=? AND r.order_id=? AND r.quantity > COALESCE((SELECT SUM(e.quantity)
      FROM sales_stock_reservation_events e WHERE e.company_id=r.company_id AND e.reservation_id=r.id),0) LIMIT 1`)
    .bind(companyId, orderId).first();
  if (active) throw new AuthError("订单仍有未释放的库存预占，请先在销售库存预占中释放，再修改或取消订单；历史记录会保留", 409, "sales_reservation_active");
  if (!lines) return;
  const referenced = await db.prepare(`SELECT DISTINCT r.order_item_id,r.product_id,r.unit FROM sales_stock_reservations r
    WHERE r.company_id=? AND r.order_id=?`).bind(companyId, orderId).all<{ order_item_id: number; product_id: number; unit: string }>();
  const proposed = new Map(lines.map(line => [line.id, line]));
  for (const row of referenced.results) {
    const next = proposed.get(Number(row.order_item_id));
    if (!next || next.productId !== Number(row.product_id) || next.unit !== row.unit) {
      throw new AuthError("该商品行已有库存预占历史，不能替换商品或计量单位；请保留原行的商品身份，通过新订单处理不同商品", 409, "sales_reservation_source_locked");
    }
  }
}
