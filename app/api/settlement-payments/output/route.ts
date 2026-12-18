import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission } from "../../../../lib/auth";
import { noStore } from "../../../../lib/enterprise-api-security";
import { parseSettlementPaymentsQuery } from "../../../../lib/settlement-payments-input";
import { exportSettlementPayments } from "../../../../lib/settlement-payments-output";
import { settlementPaymentFilterKey } from "../../../../lib/settlement-payments-output-model";

export async function GET(request: Request) {
  try {
    const input = parseSettlementPaymentsQuery(new URL(request.url).searchParams, true);
    const auth = await requireCompanyPermission(request, input.companyId, "finance.read");
    if (!auth.permissions.includes("reports.export")) throw new AuthError("没有导出收付款记录的权限", 403, "permission_denied");
    const result = await exportSettlementPayments(await ensureDatabase(), input, auth.user);
    return noStore(new Response(result.csv, { headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(result.filename),
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
      "X-Output-Company-Id": String(input.companyId),
      "X-Output-Filter-Key": encodeURIComponent(settlementPaymentFilterKey(input.filters)),
      "X-Output-Byte-Count": String(Buffer.byteLength(result.csv)),
      "X-Export-Row-Count": String(result.rowCount),
      "X-Export-Summary-Count": String(result.summaryCount),
    } }));
  } catch (error) { return noStore(jsonError(error)); }
}
