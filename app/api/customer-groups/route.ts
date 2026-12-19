import { jsonRecordForResponse } from "../../../lib/enterprise-api-security";
import { ensureDatabase, jsonError, maskPhone } from "../../../db/runtime";
import { requireCompanyPermission } from "../../../lib/auth";
import { buildOrgUnitPaths, positiveInteger } from "../../../lib/customer-organization";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"));
    const includeFields = params.get("includeFields") === "1";
    const includeArchived = params.get("includeArchived") === "1";
    if (!companyId) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "customers.read");
    const db = await ensureDatabase();
    const archiveFilter = includeArchived ? "" : " AND g.status!='archived'";
    const [groupResult, entityResult, unitResult] = await Promise.all([
      db.prepare(`SELECT g.id,g.company_id,g.code,g.name,g.status,g.revision,g.created_at,g.updated_at,${includeFields ? "g.custom_values," : ""}
          COUNT(DISTINCT o.id) FILTER (WHERE o.status!='cancelled') AS order_count,
          COALESCE(SUM(o.amount_including_tax) FILTER (WHERE o.status!='cancelled'),0) AS total_amount
        FROM customer_groups g LEFT JOIN orders o ON o.customer_group_id=g.id AND o.company_id=g.company_id
        WHERE g.company_id=?${archiveFilter}
        GROUP BY g.id ORDER BY g.created_at DESC,g.id DESC`).bind(companyId).all<Record<string, unknown>>(),
      db.prepare(`SELECT c.id,c.customer_group_id,c.code,c.name,c.tax_number,c.contact_name,c.contact_phone,c.status,c.is_primary
        FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        WHERE c.company_id=?${archiveFilter} ORDER BY c.customer_group_id,c.is_primary DESC,c.id`).bind(companyId).all<Record<string, unknown>>(),
      db.prepare(`SELECT u.id,u.customer_group_id,u.customer_id,u.parent_id,u.code,u.name,u.unit_type,u.status,u.revision,u.sort_order,
          c.name AS customer_name
        FROM customer_org_units u JOIN customers c ON c.id=u.customer_id AND c.customer_group_id=u.customer_group_id AND c.company_id=u.company_id
        JOIN customer_groups g ON g.id=u.customer_group_id AND g.company_id=u.company_id
        WHERE u.company_id=?${archiveFilter} ORDER BY u.customer_group_id,u.customer_id,u.sort_order,u.id`).bind(companyId).all<Record<string, unknown>>(),
    ]);

    const entitiesByGroup = new Map<number, Record<string, unknown>[]>();
    for (const row of entityResult.results) {
      const groupId = Number(row.customer_group_id);
      const entities = entitiesByGroup.get(groupId) ?? [];
      entities.push({
        id: Number(row.id), code: String(row.code), name: String(row.name), taxNumber: String(row.tax_number ?? ""),
        contactName: String(row.contact_name ?? ""), contactPhone: maskPhone(String(row.contact_phone ?? "")),
        status: String(row.status), isPrimary: Number(row.is_primary) === 1,
      });
      entitiesByGroup.set(groupId, entities);
    }

    const unitRows = unitResult.results.map(row => ({
      id: Number(row.id), parent_id: row.parent_id == null ? null : Number(row.parent_id), name: String(row.name),
      customer_id: Number(row.customer_id), customer_name: String(row.customer_name),
    }));
    const paths = buildOrgUnitPaths(unitRows, true);
    const unitsByGroup = new Map<number, Record<string, unknown>[]>();
    for (const row of unitResult.results) {
      const groupId = Number(row.customer_group_id);
      const units = unitsByGroup.get(groupId) ?? [];
      units.push({
        id: Number(row.id), customerId: Number(row.customer_id), parentId: row.parent_id == null ? null : Number(row.parent_id),
        code: String(row.code), name: String(row.name), unitType: String(row.unit_type), status: String(row.status),
        revision: Number(row.revision), sortOrder: Number(row.sort_order), fullPath: paths.get(Number(row.id)) ?? String(row.name),
      });
      unitsByGroup.set(groupId, units);
    }

    const groups = await Promise.all(groupResult.results.map(async row => {
      const id = Number(row.id);
      const entities = entitiesByGroup.get(id) ?? [];
      const units = unitsByGroup.get(id) ?? [];
      return {
        ...(includeFields ? {customValues: await jsonRecordForResponse(row.custom_values)} : {}),
        id, companyId: Number(row.company_id), code: String(row.code), name: String(row.name), status: String(row.status),
        revision: Number(row.revision), primaryCustomerId: Number(entities.find(entity => entity.isPrimary && entity.status !== "archived")?.id ?? 0) || null,
        entityCount: entities.length, unitCount: units.length, orderCount: Number(row.order_count ?? 0),
        totalAmount: Number(row.total_amount ?? 0), entities, units,
        createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      };
    }));
    return Response.json({ groups }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return jsonError(error); }
}
