import { ensureDatabase, jsonError } from "../db/runtime";
import { requireCompanyPermission } from "./auth";
import { noStore } from "./enterprise-api-security";
import { parseCashAccountsQuery } from "./cash-accounts-input";
import { getCashAccounts } from "./cash-accounts-service";

export async function cashAccountsGet(request: Request) {
  try {
    const query = parseCashAccountsQuery(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, query.companyId, "finance.read");
    return noStore(Response.json(await getCashAccounts(await ensureDatabase(), query, auth.permissions)));
  } catch (error) { return noStore(jsonError(error)); }
}
