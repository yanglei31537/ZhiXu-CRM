import { ensureDatabase, jsonError } from "../db/runtime";
import { requireCompanyPermission } from "./auth";
import { noStore } from "./enterprise-api-security";
import { parsePurchaseReceiptsQuery } from "./purchase-receipts-input";
import { getPurchaseReceipts } from "./purchase-receipts-service";

export async function purchaseReceiptsGet(request: Request) {
  try {
    const query = parsePurchaseReceiptsQuery(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, query.companyId, "suppliers.read");
    await requireCompanyPermission(request, query.companyId, "inventory.read");
    if (query.section === "bills") await requireCompanyPermission(request, query.companyId, "finance.read");
    return noStore(Response.json(await getPurchaseReceipts(await ensureDatabase(), query, auth.permissions)));
  } catch (error) { return noStore(jsonError(error)); }
}
