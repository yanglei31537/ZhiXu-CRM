import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requirePlatformAdmin } from "../../../../lib/auth";
import { noStore, positiveInteger } from "../../../../lib/enterprise-api-security";
import { listAiDiagnostics } from "../../../../lib/ai-assistant-diagnostics";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request);
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "company.read");
    const page = positiveInteger(params.get("page") ?? 1, "页码");
    if (page > 100000) return noStore(Response.json({ error: "页码超出范围" }, { status: 400 }));
    const data = await listAiDiagnostics(await ensureDatabase(), companyId, page);
    // Reauthorize after the query so a stale frontend grant cannot expose diagnostics.
    await requirePlatformAdmin(request);
    await requireCompanyPermission(request, companyId, "company.read");
    return noStore(Response.json(data));
  } catch (error) { return noStore(jsonError(error)); }
}
