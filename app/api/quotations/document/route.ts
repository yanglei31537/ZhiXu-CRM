import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission } from "../../../../lib/auth";
import { noStore } from "../../../../lib/enterprise-api-security";
import { generateQuotationOutput, parseQuotationOutput, QUOTATION_OUTPUT_CSP } from "../../../../lib/quotation-output";

export async function GET(request: Request) {
  try {
    const input = parseQuotationOutput(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, input.companyId, "orders.read");
    await requireCompanyPermission(request, input.companyId, "quotations.read");
    await requireCompanyPermission(request, input.companyId, "reports.export");
    const result = await generateQuotationOutput(await ensureDatabase(), input, auth.user);
    return noStore(new Response(result.body, { headers: {
      "Content-Type": result.contentType,
      "Content-Disposition": `${input.format === "html" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
      "Content-Security-Policy": QUOTATION_OUTPUT_CSP + (input.format === "html" ? "; sandbox allow-modals" : ""),
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin",
      "X-Quotation-Revision": String(input.revision), "X-Export-Row-Count": String(result.rowCount), "X-Snapshot-SHA256": result.snapshotHash,
    } }));
  } catch (error) { return jsonError(error); }
}
