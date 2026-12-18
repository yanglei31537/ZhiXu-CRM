import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, COMPANY_PERMISSIONS, COMPANY_ROLES, requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { parseEmployeeAccessPolicy } from "../../../lib/employee-access-policy";
import { listCustomRoles, requireRoleManager } from "../../../lib/custom-role-service";
import { assertOnlyKeys, noStore, plainObject, positiveInteger } from "../../../lib/enterprise-api-security";
import { readBoundedJsonRequest } from "../../../lib/bounded-json-request";

export async function GET(request: Request) {
  try {
    const companyId = positiveInteger(new URL(request.url).searchParams.get("companyId"), "公司");
    const actor = await requireCompanyPermission(request, companyId, "members.manage"), db = await ensureDatabase();
    await requireRoleManager(db, actor);
    const departments = await db.prepare("SELECT id,parent_id,name,status FROM company_departments WHERE company_id=? ORDER BY sort_order,id").bind(companyId).all();
    const positions = await db.prepare("SELECT DISTINCT department_id,job_title FROM employees WHERE company_id=? AND department_id IS NOT NULL AND COALESCE(job_title,'')<>'' AND employment_status IN ('active','probation') ORDER BY job_title").bind(companyId).all();
    return noStore(Response.json({ roles: COMPANY_ROLES, customRoles: await listCustomRoles(db, companyId), departments: departments.results, positions: positions.results, permissions: COMPANY_PERMISSIONS }));
  } catch (error) { return noStore(jsonError(error)); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const body = plainObject(await readBoundedJsonRequest(request, 16 * 1024));
    assertOnlyKeys(body, ["companyId", "id", "revision", "departmentId", "jobTitle", "permissions"]);
    const companyId = positiveInteger(body.companyId, "公司"), departmentId = positiveInteger(body.departmentId, "部门");
    const actor = await requireCompanyPermission(request, companyId, "members.manage"), db = await ensureDatabase();
    const id = body.id == null ? null : positiveInteger(body.id, "权限方案");
    let permissions: string[];
    try { permissions = parseEmployeeAccessPolicy({ template: "custom", customRoleId: id ?? 1, permissions: body.permissions }, COMPANY_PERMISSIONS).permissions; }
    catch (error) { throw new AuthError((error as Error).message, 400, "invalid_permissions"); }
    const title = String(body.jobTitle ?? "").trim();
    if (title.length > 100) throw new AuthError("岗位名称过长", 400, "invalid_job_title");
    const result = await db.transaction(async tx => {
      await tx.prepare("SELECT id FROM companies WHERE id=? FOR UPDATE").bind(companyId).first();
      await requireRoleManager(tx, actor);
      const department = await tx.prepare("SELECT id FROM company_departments WHERE id=? AND company_id=? AND status='active' FOR SHARE").bind(departmentId, companyId).first();
      if (!department) throw new AuthError("请从当前公司选择有效部门", 400, "invalid_department");
      if (title && !await tx.prepare("SELECT id FROM employees WHERE company_id=? AND department_id=? AND job_title=? LIMIT 1").bind(companyId, departmentId, title).first()) throw new AuthError("请选择该部门已有员工的岗位名称", 400, "invalid_position");
      let roleId = id;
      let previous: unknown = null;
      if (id) {
        const row = await tx.prepare("SELECT * FROM company_custom_roles WHERE id=? AND company_id=? FOR UPDATE").bind(id, companyId).first<Record<string, unknown>>();
        if (!row || Number(row.revision) !== Number(body.revision)) throw new AuthError("权限方案已变化，请刷新后重试", 409, "revision_conflict");
        previous = row.permissions_json;
        await tx.prepare("UPDATE company_custom_roles SET department_id=?,job_title=?,permissions_json=?::jsonb,revision=revision+1,updated_at=now() WHERE id=? AND company_id=?")
          .bind(departmentId, title, JSON.stringify(permissions), id, companyId).run();
        const policy = JSON.stringify({ template: "custom", customRoleId: id, permissions });
        // Atomically refresh every explicitly assigned member. Department peers are never enrolled automatically.
        await tx.prepare("UPDATE company_members SET access_policy=?::jsonb,updated_at=now() WHERE company_id=? AND access_policy->>'customRoleId'=?")
          .bind(policy, companyId, String(id)).run();
      } else {
        const inserted = await tx.prepare("INSERT INTO company_custom_roles(company_id,department_id,job_title,permissions_json) VALUES (?,?,?,?::jsonb) RETURNING id")
          .bind(companyId, departmentId, title, JSON.stringify(permissions)).first<{ id: number }>();
        roleId = Number(inserted!.id);
      }
      await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, actor.user.id, actor.user.displayName, id ? "custom_role_update" : "custom_role_create", "custom_role", String(roleId), JSON.stringify({ departmentId, jobTitle: title, before: previous, after: permissions })).run();
      return { id: roleId };
    });
    return noStore(Response.json(result));
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return noStore(Response.json({ error: "这个部门和岗位已有权限方案，请修改现有方案" }, { status: 409 }));
    return noStore(jsonError(error));
  }
}
