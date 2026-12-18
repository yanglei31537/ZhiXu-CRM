import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission } from "../../../lib/auth";
import { noStore } from "../../../lib/enterprise-api-security";
import { getSettlementSources, parseSettlementSourcesQuery } from "../../../lib/settlement-sources";

export async function GET(request: Request) {
  try {
    const query = parseSettlementSourcesQuery(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, query.companyId, "finance.read");
    return noStore(Response.json(await getSettlementSources(await ensureDatabase(), query, auth.permissions)));
  } catch (error) { return noStore(jsonError(error)); }
}
