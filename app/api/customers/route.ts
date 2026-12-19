import { jsonRecordForResponse } from "../../../lib/enterprise-api-security";
import { ensureDatabase, jsonError, maskPhone } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../lib/auth";
import { createCustomerRecord } from "../../../lib/customer-create-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const query = params.get("q")?.trim() ?? "";
    const includeFields = params.get("includeFields") === "1";
    const includeArchived = params.get("includeArchived") === "1";
    const companyId = Number(params.get("companyId"));
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "customers.read");
    const db = await ensureDatabase();
    const archiveFilter = includeArchived ? "" : " AND c.status!='archived'";
    const statement = query
      ? db.prepare(`SELECT c.*,g.code AS group_code,g.name AS group_name,g.status AS group_status,
          COUNT(o.id) AS order_count,COALESCE(SUM(o.amount_including_tax),0) AS total_amount
        FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        LEFT JOIN orders o ON o.customer_id=c.id AND o.company_id=c.company_id AND o.status!='cancelled'
        WHERE c.company_id=?${archiveFilter} AND (c.name LIKE ? OR c.code LIKE ? OR c.tax_number LIKE ? OR g.name LIKE ? OR g.code LIKE ?)
        GROUP BY c.id,g.id ORDER BY c.id DESC`).bind(companyId, `%${query}%`, `%${query}%`, `%${query}%`, `%${query}%`, `%${query}%`)
      : db.prepare(`SELECT c.*,g.code AS group_code,g.name AS group_name,g.status AS group_status,
          COUNT(o.id) AS order_count,COALESCE(SUM(o.amount_including_tax),0) AS total_amount
        FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        LEFT JOIN orders o ON o.customer_id=c.id AND o.company_id=c.company_id AND o.status!='cancelled'
        WHERE c.company_id=?${archiveFilter} GROUP BY c.id,g.id ORDER BY c.id DESC`).bind(companyId);
    const result = await statement.all();
    const customers = await Promise.all(result.results.map(async ({ custom_values, ...row }) => ({
      ...row,
      ...(includeFields ? {customValues: await jsonRecordForResponse(custom_values)} : {}),
      tax_number: String(row.tax_number ?? ""),
      contact_phone: maskPhone(String(row.contact_phone ?? "")),
    })));
    return Response.json({ customers }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    const companyId = Number(payload.companyId);
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "customers.write");
    return await createCustomerRecord(await ensureDatabase(), auth.user, payload);
  } catch (error) {
    if (isUniqueViolation(error)) return Response.json({ error: "当前公司已存在相同客户编号或税号" }, { status: 409 });
    return jsonError(error);
  }
}

function isUniqueViolation(error: unknown) { return (error as { code?: unknown })?.code === "23505"; }
