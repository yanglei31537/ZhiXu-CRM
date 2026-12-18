import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission } from "../../../lib/auth";
import { noStore } from "../../../lib/enterprise-api-security";
import { parseSettlementPaymentsQuery } from "../../../lib/settlement-payments-input";
import { getSettlementPayments } from "../../../lib/settlement-payments-service";

export async function GET(request: Request) {
  try {
    const input = parseSettlementPaymentsQuery(new URL(request.url).searchParams);
    await requireCompanyPermission(request, input.companyId, "finance.read");
    return noStore(Response.json(await getSettlementPayments(await ensureDatabase(), input)));
  } catch (error) { return noStore(jsonError(error)); }
}
