import { protectDefinedCustomValues } from "../../../../../lib/enterprise-api-security";
import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../../../lib/auth";
import { isCustomerOrgUnitType, loadOrgUnitPath, optionalPositiveInteger, positiveInteger } from "../../../../../lib/customer-organization";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const groupId = positiveInteger((await context.params).id);
    if (!groupId) return Response.json({ error: "客户归属公司编号无效" }, { status: 400 });
    await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    const customerId = positiveInteger(payload.customerId);
    const parentId = optionalPositiveInteger(payload.parentId);
    const name = String(payload.name ?? "").trim();
    const requestedCode = String(payload.code ?? "").trim();
    const unitType = String(payload.unitType ?? "department");
    const sortOrder = Number(payload.sortOrder ?? 0);
    if (!customerId || parentId === false || !name || name.length > 160 || requestedCode.length > 64
      || !isCustomerOrgUnitType(unitType) || !Number.isSafeInteger(sortOrder) || Math.abs(sortOrder) > 1_000_000) {
      return Response.json({ error: "部门名称、类型、上级部门或排序值无效" }, { status: 400 });
    }
    const db = await ensureDatabase();
    const group = await db.prepare("SELECT company_id,status FROM customer_groups WHERE id=?").bind(groupId).first<{ company_id: number; status: string }>();
    if (!group) return Response.json({ error: "客户归属公司不存在" }, { status: 404 });
    const companyId = Number(group.company_id);
    const auth = await requireCompanyPermission(request, companyId, "customers.write");
    const outcome = await db.transaction(async transaction => {
      const lockedGroup = await transaction.prepare("SELECT status FROM customer_groups WHERE id=? AND company_id=? FOR UPDATE")
        .bind(groupId, companyId).first<{ status: string }>();
      if (!lockedGroup || lockedGroup.status === "archived") return { kind: "invalid_group" as const };
      const customer = await transaction.prepare(`SELECT id,status FROM customers
        WHERE id=? AND company_id=? AND customer_group_id=? FOR UPDATE`).bind(customerId, companyId, groupId).first<{ id: number; status: string }>();
      if (!customer || customer.status === "archived") return { kind: "invalid_customer" as const };
      if (parentId) {
        const parent = await transaction.prepare(`SELECT id,status FROM customer_org_units
          WHERE id=? AND company_id=? AND customer_group_id=? AND customer_id=? FOR UPDATE`)
          .bind(parentId, companyId, groupId, customerId).first<{ id: number; status: string }>();
        if (!parent || parent.status === "archived") return { kind: "invalid_parent" as const };
        const depth = await transaction.prepare(`WITH RECURSIVE ancestors AS (
            SELECT id,parent_id,1 AS depth FROM customer_org_units WHERE id=? AND company_id=? AND customer_id=?
            UNION ALL SELECT p.id,p.parent_id,ancestors.depth+1 FROM customer_org_units p
            JOIN ancestors ON ancestors.parent_id=p.id WHERE p.company_id=? AND p.customer_id=? AND ancestors.depth<8
          ) SELECT COALESCE(MAX(depth),0)+1 AS depth FROM ancestors`)
          .bind(parentId, companyId, customerId, companyId, customerId).first<{ depth: number }>();
        if (Number(depth?.depth ?? 1) > 8) return { kind: "too_deep" as const };
      }
      await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-org-unit-code'),?)").bind(customerId).run();
      let code = requestedCode;
      if (!code) {
        const sequence = await transaction.prepare(`SELECT COALESCE(MAX(
          CASE WHEN code ~ '^BM-[0-9]+$' THEN substring(code FROM 4)::bigint END
        ),1000)+1 AS next_code FROM customer_org_units WHERE company_id=? AND customer_id=?`)
          .bind(companyId, customerId).first<{ next_code: number }>();
        code = `BM-${sequence?.next_code ?? 1001}`;
      }
      const duplicate = await transaction.prepare("SELECT id FROM customer_org_units WHERE company_id=? AND customer_id=? AND code=?")
        .bind(companyId, customerId, code).first();
      if (duplicate) return { kind: "duplicate" as const };
      const customValues = await protectDefinedCustomValues(transaction, companyId, "customer_org_unit", payload.customValues);
      const inserted = await transaction.prepare(`INSERT INTO customer_org_units
        (company_id,customer_group_id,customer_id,parent_id,code,name,unit_type,status,sort_order,custom_values)
        VALUES (?,?,?,?,?,?,?,'active',?,?::jsonb) RETURNING id,revision`).bind(
        companyId, groupId, customerId, parentId, code, name, unitType, sortOrder, customValues,
      ).first<{ id: number; revision: number }>();
      if (!inserted) throw new Error("部门创建失败");
      await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, auth.user.id, auth.user.displayName, "create", "customer_org_unit", String(inserted.id), JSON.stringify({ groupId, customerId, parentId, code, name, unitType })).run();
      return { kind: "created" as const, id: Number(inserted.id), revision: Number(inserted.revision), code };
    });
    if (outcome.kind === "invalid_group") return Response.json({ error: "客户归属公司不存在或已归档" }, { status: 409 });
    if (outcome.kind === "invalid_customer") return Response.json({ error: "采购主体不存在、已归档或不属于该客户公司" }, { status: 409 });
    if (outcome.kind === "invalid_parent") return Response.json({ error: "上级部门不存在、已归档或不属于同一采购主体" }, { status: 409 });
    if (outcome.kind === "too_deep") return Response.json({ error: "部门层级最多支持 8 层" }, { status: 409 });
    if (outcome.kind === "duplicate") return Response.json({ error: "该采购主体下已存在相同部门编号" }, { status: 409 });
    return Response.json({ unit: { id: outcome.id, code: outcome.code, groupId, customerId, parentId, name, unitType, sortOrder, revision: outcome.revision, status: "active", fullPath: await loadOrgUnitPath(db, companyId, outcome.id) } }, { status: 201 });
  } catch (error) {
    if ((error as { code?: unknown })?.code === "23505") return Response.json({ error: "该采购主体下已存在相同部门编号" }, { status: 409 });
    return jsonError(error);
  }
}
