import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { readBoundedJsonRequest } from "../../../lib/bounded-json-request";
import { noStore } from "../../../lib/enterprise-api-security";
import { parseWarehouseLocationMutation, WarehouseLocationError } from "../../../lib/warehouse-locations-input";
import { mutateWarehouseLocations } from "../../../lib/warehouse-locations-mutations";
import { getWarehouseLocations, parseWarehouseLocationsReadQuery } from "../../../lib/warehouse-locations-read";

export async function GET(request: Request) {
  try {
    const query = parseWarehouseLocationsReadQuery(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, query.companyId, "inventory.read");
    return noStore(Response.json(await getWarehouseLocations(await ensureDatabase(), query, auth.permissions)));
  } catch (error) { return noStore(jsonError(error)); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = await readBoundedJsonRequest(request, 128 * 1024);
    const input = parseWarehouseLocationMutation(payload);
    const auth = await requireCompanyPermission(request, input.companyId, "inventory.read");
    if (!auth.permissions.includes("inventory.write") || ((input.action === "archive" || input.action === "restore") && !auth.permissions.includes("inventory.approve"))) {
      throw new AuthError("没有执行此仓储位置操作的权限", 403, "permission_denied");
    }
    const result = await mutateWarehouseLocations(await ensureDatabase(), input.companyId, auth.user, payload);
    return noStore(Response.json(result, { status: result.action === "create" && !result.replayed ? 201 : 200 }));
  } catch (error) {
    if (error instanceof WarehouseLocationError) return noStore(Response.json({ error: error.message, code: error.code, fieldErrors: error.fieldErrors }, { status: error.status }));
    return noStore(jsonError(error));
  }
}
