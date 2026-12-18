import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { noStore, plainObject } from "../../../../lib/enterprise-api-security";
import { exportOperations, operationsExportPermissions, parseOperationsExport } from "../../../../lib/operations-export";

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const input = parseOperationsExport(plainObject(await request.json()));
    const auth = await requireCompanyPermission(request, input.companyId, "reports.export");
    for (const permission of operationsExportPermissions(input.module, input.kind)) await requireCompanyPermission(request, input.companyId, permission);
    const result = await exportOperations(await ensureDatabase(), input, auth.user);
    return noStore(new Response(result.csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`, "X-Export-Row-Count": String(result.rowCount), "X-Export-Document-Count": String(result.documentCount) } }));
  } catch (error) { return jsonError(error); }
}
export function GET() { return noStore(Response.json({ error: "请从系统内发起导出" }, { status: 405, headers: { Allow: "POST" } })); }
