import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { assertOnlyKeys, enumValue, optionalText, positiveInteger } from "./enterprise-api-security";
import { getInventoryLedger } from "./inventory-ledger-service";
import { getSalesFulfillment, mutateSalesFulfillment } from "./sales-fulfillment-service";
import { getPurchaseOrder, mutatePurchasing } from "./purchasing-service";
import { warehouseMovement, warehouseStock, warehouseTask, type WarehouseWorkbenchData } from "./warehouse-workbench-model";

type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
export async function getWarehouseWorkbench(db: PostgresDatabase, companyId: number, params: URLSearchParams): Promise<WarehouseWorkbenchData> {
  const mode = enumValue(params.get("mode") || "balances", ["balances", "movements", "shipping", "receiving"] as const, "仓库视图");
  const page = boundedPage(params.get("page"), 1, 1_000_000), pageSize = boundedPage(params.get("pageSize"), 20, 100);
  const query = optionalText(params.get("q"), "搜索词", 120);
  const warehouseRows = await db.prepare("SELECT id,code,name,batch_managed FROM warehouses WHERE company_id=? AND status='active' ORDER BY code,id").bind(companyId).all<Row>();
  const warehouses = warehouseRows.results.map(w => ({ id: Number(w.id), code: String(w.code), name: String(w.name), batchManaged: Number(w.batch_managed) === 1 }));
  const result: WarehouseWorkbenchData = { rows: [], movements: [], tasks: [], warehouses, total: 0, page, pageSize };
  if (mode === "balances" || mode === "movements") {
    // Do not forward arbitrary filters that could introduce a new data channel.
    const ledger = await getInventoryLedger(db, companyId, new URLSearchParams({ mode, q: query, page: String(page), pageSize: String(pageSize) }));
    return { ...result, total: ledger.total, page: ledger.page, ...(mode === "balances" ? { rows: ledger.rows.map(row => warehouseStock(row as unknown as Row)) } : { movements: ledger.rows.map(row => warehouseMovement(row as unknown as Row)) }) };
  }
  if (mode === "shipping") {
    if (params.has("id")) {
      const data = await getSalesFulfillment(db, companyId, new URLSearchParams({ id: String(positiveInteger(params.get("id"), "销售订单")) }));
      if (!("order" in data) || !data.order) throw new AuthError("发货任务不存在", 404, "warehouse_task_not_found");
      if (data.order.migrationMode !== "live" || !["stored", "completed"].includes(data.order.status)) throw new AuthError("该订单未进入仓库发货阶段", 404, "warehouse_task_not_found");
      return { ...result, task: warehouseTask(data.order, mode) };
    }
    const where = "o.company_id=? AND o.migration_mode='live' AND o.status IN ('stored','completed') AND (COALESCE((SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id),0)>COALESCE((SELECT SUM(l.quantity) FROM sales_shipment_lines l WHERE l.order_id=o.id AND l.company_id=o.company_id),0)) AND (?='' OR o.order_number ILIKE ? OR c.name ILIKE ?)";
    const values = [companyId, query, `%${query}%`, `%${query}%`];
    const count = await db.prepare(`SELECT COUNT(*)::integer AS total FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id WHERE ${where}`).bind(...values).first<{ total: number }>();
    const orders = await db.prepare(`SELECT o.id,o.order_number,o.order_date,o.status,o.revision,c.name AS customer_name,
      (COALESCE((SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id),0)-COALESCE((SELECT SUM(l.quantity) FROM sales_shipment_lines l WHERE l.order_id=o.id AND l.company_id=o.company_id),0))::text AS remaining_quantity
      FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id WHERE ${where} ORDER BY o.order_date DESC,o.id DESC LIMIT ? OFFSET ?`).bind(...values, pageSize, (page - 1) * pageSize).all<Row>();
    return { ...result, total: Number(count?.total ?? 0), tasks: orders.results.map(o => warehouseTask({ id: o.id, orderNumber: o.order_number, orderDate: o.order_date, status: o.status, revision: o.revision, customerName: o.customer_name, remainingQuantity: o.remaining_quantity }, mode)) };
  }
  if (params.has("id")) {
    const order = await getPurchaseOrder(db, companyId, positiveInteger(params.get("id"), "采购订单"), false);
    if (!["approved", "partial_received"].includes(order.status)) throw new AuthError("该采购单未进入仓库收货阶段", 404, "warehouse_task_not_found");
    return { ...result, task: warehouseTask(order, mode) };
  }
  // A warehouse task list deliberately excludes prices, notes, supplier accounts and history snapshots.
  const where = "o.company_id=? AND o.status IN ('approved','partial_received') AND EXISTS(SELECT 1 FROM purchase_order_lines pending WHERE pending.purchase_order_id=o.id AND pending.company_id=o.company_id AND pending.quantity-pending.received_quantity-COALESCE((to_jsonb(pending)->>'closed_quantity')::numeric,0)>0) AND (?='' OR o.order_number ILIKE ? OR s.name ILIKE ?)";
  const values = [companyId, query, `%${query}%`, `%${query}%`];
  const count = await db.prepare(`SELECT COUNT(*)::integer AS total FROM purchase_orders o JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id WHERE ${where}`).bind(...values).first<{ total: number }>();
  const orders = await db.prepare(`SELECT o.id,o.order_number,o.order_date,o.status,o.revision,o.warehouse_id,w.name AS warehouse_name,s.name AS supplier_name,
    COALESCE((SELECT SUM(l.quantity-l.received_quantity-COALESCE((to_jsonb(l)->>'closed_quantity')::numeric,0)) FROM purchase_order_lines l WHERE l.purchase_order_id=o.id AND l.company_id=o.company_id),0)::text AS remaining_quantity
    FROM purchase_orders o JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id JOIN warehouses w ON w.id=o.warehouse_id AND w.company_id=o.company_id
    WHERE ${where} ORDER BY o.order_date DESC,o.id DESC LIMIT ? OFFSET ?`).bind(...values, pageSize, (page - 1) * pageSize).all<Row>();
  return { ...result, total: Number(count?.total ?? 0), tasks: orders.results.map(o => warehouseTask({ id: o.id, orderNumber: o.order_number, orderDate: o.order_date, status: o.status, revision: o.revision, warehouseId: o.warehouse_id, warehouseName: o.warehouse_name, supplierName: o.supplier_name, remainingQuantity: o.remaining_quantity }, mode)) };
}

export async function mutateWarehouseWorkbench(db: PostgresDatabase, companyId: number, actor: Actor, payload: Row) {
  const action = enumValue(payload.action, ["receive", "ship"] as const, "仓库作业");
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision", "businessDate", "warehouseId", "lines"]);
  const input = { ...payload, notes: "仓库作业台登记" };
  // Reuse the original transactional writers: stock locking, revisions, dates and idempotency remain enforced.
  const response = action === "ship" ? await mutateSalesFulfillment(db, companyId, actor, input) : await mutatePurchasing(db, companyId, actor, withoutWarehouseId(input));
  const order = (response as Row).order as Row;
  // Never return a saved idempotency response verbatim; it may contain financial snapshots.
  return { ok: true, replayed: Boolean(response.replayed), task: warehouseTask(order, action === "ship" ? "shipping" : "receiving") };
}
function withoutWarehouseId(input: Row) { const result = { ...input }; delete result.warehouseId; return result; }
function boundedPage(value: string | null, fallback: number, max: number) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) throw new AuthError("分页参数无效", 400, "invalid_pagination");
  return parsed;
}
