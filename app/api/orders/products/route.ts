import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission } from "../../../../lib/auth";
import { noStore, positiveInteger } from "../../../../lib/enterprise-api-security";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "orders.write");
    const q = (params.get("q") ?? "").trim().slice(0, 120);
    const db = await ensureDatabase();
    const result = await db.prepare(`SELECT id,code,name,specification,unit FROM products
      WHERE company_id=? AND status='active' AND (code ILIKE ? OR name ILIKE ?)
      ORDER BY code,id LIMIT 100`).bind(companyId, `%${q}%`, `%${q}%`).all<Record<string, unknown>>();
    return noStore(Response.json({ products: result.results }));
  } catch (error) { return jsonError(error); }
}
