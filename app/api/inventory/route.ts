import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { InventoryAdjustmentError, postInventoryAdjustment } from "../../../lib/inventory-adjustment-service";
import { getInventoryLedger } from "../../../lib/inventory-ledger-service";
import {
  assertOnlyKeys, enumValue, jsonRecordForResponse, noStore, optionalText, plainObject, positiveInteger,
  protectDefinedCustomValues, requiredText, safeAuditJson,
} from "../../../lib/enterprise-api-security";

const ACTIONS = ["create_warehouse", "adjust"] as const;
const WAREHOUSE_TYPES = ["shipping", "returns", "defective", "reserve", "general"] as const;

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"), "\u516c\u53f8");
    const productQuery = optionalText(params.get("productQuery"), "\u5546\u54c1\u641c\u7d22\u5173\u952e\u8bcd", 120);
    const productOptionsOnly = params.get("productOptionsOnly") === "1";
    await requireCompanyPermission(request, companyId, "inventory.read");
    const db = await ensureDatabase();
    if (productOptionsOnly) {
      const products = await findInventoryProducts(db, companyId, productQuery);
      return noStore(Response.json({ products }));
    }
    const metadataOnly = params.get("metadataOnly") === "1";
    const ledgerQuery = (mode: "balances" | "movements") => new URLSearchParams({ mode, page: params.get("page") || "1", pageSize: params.get("pageSize") || "20" });
    const [warehouseResult, balances, movements, products] = await Promise.all([
      db.prepare(`SELECT id,code,name,warehouse_group,warehouse_type,batch_managed,address,shipping_warehouse,returns_warehouse,
          allow_negative_stock,allow_over_shipment,manager_name,shipping_priority,returns_priority,status,revision,custom_values,updated_at
        FROM warehouses WHERE company_id=? AND status!='archived' ORDER BY code,id`).bind(companyId).all<Record<string, unknown>>(),
      metadataOnly ? null : getInventoryLedger(db, companyId, ledgerQuery("balances")),
      metadataOnly ? null : getInventoryLedger(db, companyId, ledgerQuery("movements")),
      findInventoryProducts(db, companyId, productQuery),
    ]);
    return noStore(Response.json({
      warehouses: await Promise.all(warehouseResult.results.map(async row => ({
        id: Number(row.id), code: String(row.code), name: String(row.name), warehouseGroup: String(row.warehouse_group ?? ""),
        warehouseType: String(row.warehouse_type), batchManaged: Number(row.batch_managed) === 1, address: String(row.address ?? ""),
        shippingWarehouse: Number(row.shipping_warehouse) === 1, returnsWarehouse: Number(row.returns_warehouse) === 1,
        allowNegativeStock: Number(row.allow_negative_stock) === 1, allowOverShipment: Number(row.allow_over_shipment) === 1,
        managerName: String(row.manager_name ?? ""), shippingPriority: Number(row.shipping_priority), returnsPriority: Number(row.returns_priority),
        status: String(row.status), revision: Number(row.revision), customValues: await jsonRecordForResponse(row.custom_values), updatedAt: String(row.updated_at),
      }))),
      balances: balances?.rows ?? [], movements: movements?.rows ?? [],
      pagination: metadataOnly ? null : {
        balances: balances && { total: balances.total, page: balances.page, pageSize: balances.pageSize, totalPages: balances.totalPages },
        movements: movements && { total: movements.total, page: movements.page, pageSize: movements.pageSize, totalPages: movements.totalPages },
      },
      products,
    }));
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await request.json());
    const companyId = positiveInteger(payload.companyId, "\u516c\u53f8");
    const action = enumValue(payload.action, ACTIONS, "\u5e93\u5b58\u64cd\u4f5c");
    if (action === "create_warehouse") return await createWarehouse(request, payload, companyId);
    return await postAdjustment(request, payload, companyId);
  } catch (error) {
    if (error instanceof InventoryAdjustmentError) return noStore(Response.json({ error: error.message, code: error.code, fieldErrors: error.fieldErrors }, { status: error.status }));
    if ((error as { code?: string }).code === "23505") return Response.json({ error: "\u4ed3\u5e93\u7f16\u7801\u6216\u5e93\u5b58\u5355\u636e\u53f7\u5df2\u5b58\u5728" }, { status: 409 });
    return jsonError(error);
  }
}

async function createWarehouse(request: Request, payload: Record<string, unknown>, companyId: number) {
  assertOnlyKeys(payload, ["companyId", "action", "code", "name", "warehouseGroup", "warehouseType", "batchManaged", "address", "shippingWarehouse", "returnsWarehouse", "allowNegativeStock", "allowOverShipment", "managerName", "shippingPriority", "returnsPriority", "status", "customValues"]);
  const auth = await requireCompanyPermission(request, companyId, "inventory.write");
  const code = normalizedCode(payload.code, "\u4ed3\u5e93\u7f16\u7801");
  const name = requiredText(payload.name, "\u4ed3\u5e93\u540d\u79f0", 150);
  const warehouseGroup = optionalText(payload.warehouseGroup, "\u4ed3\u5e93\u5206\u7ec4", 100);
  const warehouseType = enumValue(payload.warehouseType || "general", WAREHOUSE_TYPES, "\u4ed3\u5e93\u7c7b\u578b");
  const batchManaged = booleanInput(payload.batchManaged, false, "\u6279\u6b21\u7ba1\u7406");
  const address = optionalText(payload.address, "\u4ed3\u5e93\u5730\u5740", 500);
  const shippingWarehouse = booleanInput(payload.shippingWarehouse, warehouseType === "shipping", "\u53d1\u8d27\u4ed3\u6807\u8bb0");
  const returnsWarehouse = booleanInput(payload.returnsWarehouse, warehouseType === "returns", "\u9000\u8d27\u4ed3\u6807\u8bb0");
  const allowNegativeStock = booleanInput(payload.allowNegativeStock, false, "\u8d1f\u5e93\u5b58\u6807\u8bb0");
  const allowOverShipment = booleanInput(payload.allowOverShipment, false, "\u8d85\u91cf\u53d1\u8d27\u6807\u8bb0");
  const managerName = optionalText(payload.managerName, "\u4ed3\u5e93\u8d1f\u8d23\u4eba", 100);
  const shippingPriority = integerInput(payload.shippingPriority, 0, "\u53d1\u8d27\u4f18\u5148\u7ea7");
  const returnsPriority = integerInput(payload.returnsPriority, 0, "\u9000\u8d27\u4f18\u5148\u7ea7");
  const status = payload.status == null || payload.status === "" ? "active" : enumValue(payload.status, ["active", "archived"] as const, "\u72b6\u6001");
  const db = await ensureDatabase();
  const row = await db.transaction(async transaction => {
    await lockCompany(transaction, companyId);
    const customValues = await protectDefinedCustomValues(transaction, companyId, "warehouse", payload.customValues);
    const inserted = await transaction.prepare(`INSERT INTO warehouses
      (company_id,code,name,warehouse_group,warehouse_type,batch_managed,address,shipping_warehouse,returns_warehouse,
       allow_negative_stock,allow_over_shipment,manager_name,shipping_priority,returns_priority,status,custom_values)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?::jsonb) RETURNING id,revision`).bind(
      companyId, code, name, warehouseGroup, warehouseType, batchManaged ? 1 : 0, address, shippingWarehouse ? 1 : 0,
      returnsWarehouse ? 1 : 0, allowNegativeStock ? 1 : 0, allowOverShipment ? 1 : 0, managerName,
      shippingPriority, returnsPriority, status, customValues,
    ).first<{ id: number; revision: number }>();
    if (!inserted) throw new Error("\u4ed3\u5e93\u521b\u5efa\u5931\u8d25");
    await audit(transaction, companyId, auth.user.id, auth.user.displayName, "create", "warehouse", inserted.id, {
      code, name, warehouseType, batchManaged, allowNegativeStock, customValues: payload.customValues,
    });
    return inserted;
  });
  return Response.json({ warehouse: { id: Number(row.id), code, name, warehouseGroup, warehouseType, batchManaged, address, shippingWarehouse, returnsWarehouse, allowNegativeStock, allowOverShipment, managerName, shippingPriority, returnsPriority, status, revision: Number(row.revision) } }, { status: 201 });
}

async function postAdjustment(request: Request, payload: Record<string, unknown>, companyId: number) {
  const auth = await requireCompanyPermission(request, companyId, "inventory.adjust");
  await requireCompanyPermission(request, companyId, "inventory.approve");
  const result = await postInventoryAdjustment(await ensureDatabase(), companyId, auth.user, payload);
  return noStore(Response.json(result, { status: result.replayed ? 200 : 201 }));
}

type Db = Awaited<ReturnType<typeof ensureDatabase>>;

async function findInventoryProducts(db: Db, companyId: number, productQuery: string) {
  if (!productQuery) return [];
  const pattern = `%${productQuery}%`;
  const result = await db.prepare(`SELECT id,code,name,unit FROM products
    WHERE company_id=? AND status='active' AND
      (code ILIKE ? OR name ILIKE ? OR COALESCE(specification,'') ILIKE ? OR COALESCE(barcode,'') ILIKE ?)
    ORDER BY CASE WHEN UPPER(code)=UPPER(?) THEN 0 WHEN code ILIKE ? THEN 1 ELSE 2 END,code,id LIMIT 100`)
    .bind(companyId, pattern, pattern, pattern, pattern, productQuery, `${productQuery}%`).all<Record<string, unknown>>();
  return result.results.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name), unit: String(row.unit ?? "") }));
}

async function lockCompany(db: Db, companyId: number) {
  const row = await db.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
  if (!row) throw new AuthError("\u516c\u53f8\u4e0d\u5b58\u5728\u6216\u5df2\u505c\u7528", 404, "company_not_found");
}
async function audit(db: Db, companyId: number, userId: number, actor: string, action: string, entityType: string, entityId: number, detail: unknown) {
  await db.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?,?,?,?)`).bind(companyId, userId, actor, action, entityType, String(entityId), safeAuditJson(detail)).run();
}
function normalizedCode(value: unknown, label: string) {
  const code = requiredText(value, label, 100).toLocaleUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._\/-]*$/.test(code)) throw new AuthError(`${label}\u53ea\u80fd\u4f7f\u7528\u5b57\u6bcd\u3001\u6570\u5b57\u53ca . _ / -`, 400, "invalid_code");
  return code;
}
function booleanInput(value: unknown, fallback: boolean, label: string) {
  if (value == null || value === "") return fallback;
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  if (value === false || value === "false" || value === 0 || value === "0") return false;
  throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_boolean");
}
function integerInput(value: unknown, fallback: number, label: string) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 1_000_000) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_integer");
  return parsed;
}
