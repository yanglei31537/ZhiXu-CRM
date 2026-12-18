import { ensureDatabase, jsonError } from "../db/runtime";
import { requireCompanyPermission } from "./auth";
import { noStore } from "./enterprise-api-security";
import { parseSettlementBillsQuery } from "./settlement-bills-input";
import { getSettlementBills } from "./settlement-bills-service";

export async function settlementBillsGet(request: Request) {
  try {
    const input = parseSettlementBillsQuery(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, input.companyId, "finance.read");
    return noStore(Response.json(await getSettlementBills(await ensureDatabase(), input, auth.permissions)));
  } catch (error) { return noStore(jsonError(error)); }
}
