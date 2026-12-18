import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { assertOnlyKeys, enumValue, noStore, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { readBoundedJsonRequest } from "../../../lib/bounded-json-request";
import { getInventoryTransfers, mutateInventoryTransfer } from "../../../lib/inventory-transfer-service";
import { getInventoryDocuments } from "../../../lib/inventory-documents-service";
import { getInventoryStocktakes, mutateInventoryStocktake } from "../../../lib/inventory-stocktake-service";
import { getWarehouseLocations, parseWarehouseLocationsReadQuery } from "../../../lib/warehouse-locations-read";
import { mutateWarehouseLocations } from "../../../lib/warehouse-locations-mutations";
import { warehouseOperationResponse } from "../../../lib/warehouse-operations-model";
const kinds = ["transfers", "stocktakes", "documents", "locations"] as const;
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, companyId = positiveInteger(params.get("companyId"), "公司"), kind = enumValue(params.get("kind"), kinds, "仓储模块");
    for (const key of params.keys()) if (!["companyId", "kind", "q", "page", "pageSize", "id", "sourceWarehouseId"].includes(key) || params.getAll(key).length !== 1) throw new AuthError("仓储查询参数无效", 400, "invalid_warehouse_query");
    const auth = await requireCompanyPermission(request, companyId, "warehouse.read");
    params.delete("kind"); const db = await ensureDatabase();
    const value = kind === "transfers" ? await getInventoryTransfers(db, companyId, params)
      : kind === "documents" ? await getInventoryDocuments(db, companyId, params, auth.permissions)
      : kind === "stocktakes" ? await db.transaction(async tx => { await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run(); return getInventoryStocktakes(tx, companyId, params); })
      : await getWarehouseLocations(db, parseWarehouseLocationsReadQuery(new URLSearchParams({ ...Object.fromEntries(params), mode: params.has("id") ? "detail" : "list" })), auth.permissions);
    const safe = warehouseOperationResponse(value as Record<string, unknown>, kind);
    if (kind === "locations" && !params.has("id")) {
      const options = await getWarehouseLocations(db, parseWarehouseLocationsReadQuery(new URLSearchParams({ companyId: String(companyId), mode: "warehouses", pageSize: "100", status: "active" })), auth.permissions);
      safe.warehouses = options.mode === "warehouses" ? options.rows.map(row => ({ id: row.id, code: row.code, name: row.name })) : [];
    }
    return noStore(Response.json(safe));
  } catch (error) { return noStore(jsonError(error)); }
}
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const raw = plainObject(await readBoundedJsonRequest(request, 131072)), kind = enumValue(raw.module, kinds, "仓储模块"), companyId = positiveInteger(raw.companyId, "公司");
    await requireCompanyPermission(request, companyId, "warehouse.read");
    const auth = await requireCompanyPermission(request, companyId, "warehouse.write"), p = { ...raw }; delete p.module;
    // Warehouse counts are drafts. Valuation and posting remain an administrator duty.
    const allowed = kind === "transfers" ? ["create", "approve", "cancel"] : kind === "stocktakes" ? ["create", "save", "cancel"] : kind === "locations" ? ["create"] : [];
    if (!allowed.includes(String(p.action))) throw new AuthError("仓库岗位不能执行此操作；盘点审核、成本核定与冲销请由管理员处理", 403, "permission_denied");
    if (kind === "stocktakes" && p.action === "save") {
      assertOnlyKeys(p, ["companyId", "action", "requestId", "id", "revision", "reason", "lines"]);
      if (!Array.isArray(p.lines)) throw new AuthError("请填写盘点明细", 400, "invalid_lines");
      for (const line of p.lines) assertOnlyKeys(plainObject(line), ["id", "productId", "batchNumber", "countedQuantity", "reason"]);
    }
    if (kind === "locations") {
      assertOnlyKeys(p, ["companyId", "action", "requestId", "warehouseId", "kind", "id", "revision", "parentId", "code", "name", "sortOrder", "reason"]);
      p.notes = ""; p.customValues = {};
    }
    const db = await ensureDatabase();
    const value = kind === "transfers" ? await mutateInventoryTransfer(db, companyId, auth.user, p)
      : kind === "stocktakes" ? await mutateInventoryStocktake(db, companyId, auth.user, p, { quantitiesOnly: true })
      : await mutateWarehouseLocations(db, companyId, auth.user, p);
    return noStore(Response.json(warehouseOperationResponse(value as Record<string, unknown>, kind)));
  } catch (error) { return noStore(jsonError(error)); }
}
