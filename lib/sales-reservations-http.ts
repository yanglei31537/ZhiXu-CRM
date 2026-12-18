import { ensureDatabase, jsonError } from "../db/runtime";
import { AuthError, requireCompanyPermission } from "./auth";
import { noStore } from "./enterprise-api-security";
import { parseSalesReservationsQuery } from "./sales-reservations-input";
import { getSalesReservations } from "./sales-reservations-service";

export async function salesReservationsGet(request: Request) {
  try {
    const query = parseSalesReservationsQuery(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, query.companyId, "orders.read");
    if (!auth.permissions.includes("inventory.read")) throw new AuthError("查看销售预占还需要库存查看权限", 403, "permission_denied");
    return noStore(Response.json(await getSalesReservations(await ensureDatabase(), query, auth.permissions)));
  } catch (error) { return noStore(jsonError(error)); }
}
