import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { isStrictCalendarDate } from "./business-date";
import { enumValue, jsonRecordForResponse, optionalText } from "./enterprise-api-security";
import { INVENTORY_MOVEMENT_TYPES } from "./inventory-document-types";
import type { InventoryLedgerListing, InventoryLedgerRow } from "./inventory-ledger-types";

function integer(value: string | null, fallback: number, maximum: number, label: string) {
  if (value === null || value === "") return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > maximum) throw new AuthError(`${label}无效`, 400, "invalid_ledger_filter");
  return Number(value);
}
function date(value: string | null) {
  if (!value) return "";
  if (!isStrictCalendarDate(value)) throw new AuthError("请输入有效业务日期", 400, "invalid_ledger_filter");
  return value;
}
export function parseInventoryLedgerQuery(params: URLSearchParams) {
  const allowed = new Set(["companyId", "mode", "page", "pageSize", "warehouseId", "q", "batch", "dateFrom", "dateTo", "type", "stockState"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) throw new AuthError("库存查询包含重复或不支持的参数", 400, "invalid_ledger_filter");
  const mode = enumValue(params.get("mode") || "movements", ["balances", "movements"] as const, "库存查询类型");
  const page = integer(params.get("page"), 1, 1_000_000, "页码"), pageSize = integer(params.get("pageSize"), 20, 100, "每页条数");
  if (![20, 50, 100].includes(pageSize)) throw new AuthError("每页条数须为 20、50 或 100", 400, "invalid_ledger_filter");
  const warehouseId = integer(params.get("warehouseId"), 0, Number.MAX_SAFE_INTEGER, "仓库");
  const q = optionalText(params.get("q"), "查询关键词", 120), batch = optionalText(params.get("batch"), "批次", 100);
  const dateFrom = date(params.get("dateFrom")), dateTo = date(params.get("dateTo"));
  if (dateFrom && dateTo && dateFrom > dateTo) throw new AuthError("开始日期不能晚于结束日期", 400, "invalid_ledger_filter");
  const type = params.get("type") ? enumValue(params.get("type"), Object.keys(INVENTORY_MOVEMENT_TYPES), "流水类型") : "";
  const stockState = enumValue(params.get("stockState") || "all", ["all", "positive", "zero", "negative"] as const, "库存状态");
  if (mode === "balances" && (dateFrom || dateTo || type)) throw new AuthError("当前库存余额不支持历史日期或流水类型筛选，请切换库存流水", 400, "invalid_ledger_filter");
  if (mode === "movements" && stockState !== "all") throw new AuthError("流水查询不支持当前库存状态筛选", 400, "invalid_ledger_filter");
  return { mode, page, pageSize, warehouseId, q, batch, dateFrom, dateTo, type, stockState };
}

/** The count and page share a read-only snapshot. Monetary/quantity values never pass through Number. */
export async function getInventoryLedger(db: PostgresDatabase, companyId: number, params: URLSearchParams, includeDocumentFields = false): Promise<InventoryLedgerListing> {
  const f = parseInventoryLedgerQuery(params), alias = f.mode === "balances" ? "b" : "m";
  const joins = f.mode === "balances"
    ? `FROM inventory_balances b JOIN warehouses w ON w.id=b.warehouse_id AND w.company_id=b.company_id JOIN products p ON p.id=b.product_id AND p.company_id=b.company_id`
    : `FROM inventory_movements m JOIN inventory_documents d ON d.id=m.document_id AND d.company_id=m.company_id JOIN warehouses w ON w.id=m.warehouse_id AND w.company_id=m.company_id JOIN products p ON p.id=m.product_id AND p.company_id=m.company_id JOIN users u ON u.id=m.created_by_user_id`;
  const where = [`${alias}.company_id=?`], values: (string | number)[] = [companyId];
  if (f.warehouseId) { where.push(`${alias}.warehouse_id=?`); values.push(f.warehouseId); }
  // strpos treats %, _ and backslash literally; user text is always bound, never interpolated.
  if (f.batch) { where.push(`strpos(lower(${alias}.batch_number),lower(?))>0`); values.push(f.batch); }
  if (f.q) { where.push(`(strpos(lower(p.code),lower(?))>0 OR strpos(lower(p.name),lower(?))>0${f.mode === "movements" ? " OR strpos(lower(d.document_number),lower(?))>0" : ""})`); values.push(f.q, f.q); if (f.mode === "movements") values.push(f.q); }
  if (f.mode === "balances") {
    if (f.stockState !== "all") where.push(`b.quantity_on_hand${f.stockState === "positive" ? ">" : f.stockState === "negative" ? "<" : "="}0`);
  } else {
    if (f.type) { where.push("m.movement_type=?"); values.push(f.type); }
    if (f.dateFrom) { where.push("m.business_date>=?::date"); values.push(f.dateFrom); }
    if (f.dateTo) { where.push("m.business_date<=?::date"); values.push(f.dateTo); }
  }
  const identity = `${alias}.id,${alias}.warehouse_id,w.code AS warehouse_code,w.name AS warehouse_name,${alias}.product_id,p.code AS product_code,p.name AS product_name,COALESCE(p.unit,'') AS unit,${alias}.batch_number`;
  const select = f.mode === "balances"
    ? `${identity},b.quantity_on_hand::text AS quantity,b.quantity_reserved::text AS reserved,(b.quantity_on_hand-b.quantity_reserved)::text AS available,b.average_cost::text AS average_cost,(b.quantity_on_hand*b.average_cost)::text AS stock_cost,b.revision,b.updated_at`
    : `${identity},m.document_id,d.document_number,${includeDocumentFields ? "d.custom_values," : ""}m.movement_type,m.business_date,m.quantity_delta::text AS quantity_delta,m.unit_cost::text AS unit_cost,(m.quantity_delta*m.unit_cost)::text AS cost_delta,u.display_name AS actor,m.created_at`;
  const order = f.mode === "balances" ? "w.code,p.code,b.batch_number,b.id" : "m.business_date DESC,m.id DESC";
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='15s'").run();
    const count = await tx.prepare(`SELECT COUNT(*)::integer AS total ${joins} WHERE ${where.join(" AND ")}`).bind(...values).first<{ total: number }>();
    const total = Number(count?.total ?? 0), totalPages = Math.max(1, Math.ceil(total / f.pageSize)), page = Math.min(f.page, totalPages);
    const result = await tx.prepare(`SELECT ${select} ${joins} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(...values, f.pageSize, (page - 1) * f.pageSize).all<Record<string, unknown>>();
    const warehouses = await tx.prepare("SELECT id,code,name,status FROM warehouses WHERE company_id=? ORDER BY code,id").bind(companyId).all<Record<string, unknown>>();
    const rows: InventoryLedgerRow[] = await Promise.all(result.results.map(async r => ({
      id: Number(r.id), warehouseId: Number(r.warehouse_id), warehouseCode: String(r.warehouse_code), warehouseName: String(r.warehouse_name), productId: Number(r.product_id), productCode: String(r.product_code), productName: String(r.product_name), unit: String(r.unit), batchNumber: String(r.batch_number ?? ""),
      ...(f.mode === "balances" ? { quantity: String(r.quantity), quantityOnHand: String(r.quantity), quantityReserved: String(r.reserved), availableQuantity: String(r.available), averageCost: String(r.average_cost), stockCost: String(r.stock_cost), revision: Number(r.revision), updatedAt: String(r.updated_at) }
        : { ...(includeDocumentFields ? { customValues: await jsonRecordForResponse(r.custom_values) } : {}), documentId: Number(r.document_id), documentNumber: String(r.document_number), movementType: String(r.movement_type), businessDate: String(r.business_date), quantityDelta: String(r.quantity_delta), unitCost: String(r.unit_cost), costDelta: String(r.cost_delta), actor: String(r.actor), createdAt: String(r.created_at) }),
    })));
    return { mode: f.mode, rows, total, page, pageSize: f.pageSize, totalPages, warehouses: warehouses.results.map(w => ({ id: Number(w.id), code: String(w.code), name: String(w.name), status: String(w.status) })) };
  });
}
