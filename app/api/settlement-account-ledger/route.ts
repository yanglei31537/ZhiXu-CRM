import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { noStore } from "../../../lib/enterprise-api-security";
import { exportAccountLedger, getAccountLedger, parseAccountLedgerInput } from "../../../lib/settlement-account-ledger";

export async function GET(request: Request) {
  try {
    const input = parseAccountLedgerInput(new URL(request.url).searchParams);
    await requireCompanyPermission(request, input.companyId, "finance.read");
    return noStore(Response.json(await getAccountLedger(await ensureDatabase(), input)));
  } catch (error) { return noStore(jsonError(error)); }
}

/** Query-only input: export the exact date range, never accept an unbounded request body. */
export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const input = parseAccountLedgerInput(new URL(request.url).searchParams, true);
    const auth = await requireCompanyPermission(request, input.companyId, "finance.read");
    await requireCompanyPermission(request, input.companyId, "reports.export");
    const result = await exportAccountLedger(await ensureDatabase(), input, auth.user);
    return noStore(new Response(result.csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`, "X-Export-Row-Count": String(result.rowCount) } }));
  } catch (error) { return noStore(jsonError(error)); }
}
