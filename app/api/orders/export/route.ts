import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { noStore, plainObject } from "../../../../lib/enterprise-api-security";
import { exportOrders, parseOrderExport } from "../../../../lib/order-export-service";

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const input = parseOrderExport(plainObject(await request.json()));
    const auth = await requireCompanyPermission(request, input.companyId, "reports.export");
    await requireCompanyPermission(request, input.companyId, "orders.read");
    const result = await exportOrders(await ensureDatabase(), input.companyId, input.params, auth.user);
    return noStore(new Response(result.csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`, "X-Export-Row-Count": String(result.rowCount) } }));
  } catch (error) { return jsonError(error); }
}
export function GET() { return noStore(Response.json({ error: "请从系统内发起筛选订单导出" }, { status: 405, headers: { Allow: "POST" } })); }
