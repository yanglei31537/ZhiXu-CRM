import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, COMPANY_PERMISSIONS, isCompanyRole, type CompanyAuthContext, type CompanyRole } from "./auth";
import { parseEmployeeAccessPolicy } from "./employee-access-policy";

export async function requireRoleManager(db: PostgresDatabase, actor: CompanyAuthContext) {
  const row = await db.prepare(`SELECT m.role FROM company_members m JOIN users u ON u.id=m.user_id JOIN companies c ON c.id=m.company_id
    WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND u.status='active' AND c.status='active' AND u.must_change_password=0 FOR SHARE OF m,u,c`)
    .bind(actor.membership.companyId, actor.user.id).first<{ role: string }>();
  if (!row || !["owner", "admin"].includes(row.role)) throw new AuthError("只有公司所有者和管理员可以分配权限", 403, "role_manager_required");
}

export async function listCustomRoles(db: PostgresDatabase, companyId: number) {
  const rows = await db.prepare(`SELECT r.id,r.department_id,r.job_title,r.permissions_json,r.revision,d.name,d.status,
    (SELECT count(*) FROM company_members m WHERE m.company_id=r.company_id AND m.access_policy->>'customRoleId'=r.id::text) AS assigned_count
    FROM company_custom_roles r JOIN company_departments d ON d.id=r.department_id AND d.company_id=r.company_id
    WHERE r.company_id=? ORDER BY d.name,r.job_title,r.id`).bind(companyId).all<Record<string, unknown>>();
  return rows.results.map(row => ({ id: Number(row.id), value: `custom:${row.id}`, key: `custom:${row.id}`, departmentId: Number(row.department_id),
    label: `${row.name}${row.job_title ? ` · ${row.job_title}` : ""}`, jobTitle: String(row.job_title), departmentStatus: String(row.status),
    permissions: row.permissions_json as string[], revision: Number(row.revision), assignedCount: Number(row.assigned_count) }));
}

export async function resolveRoleSelection(db: PostgresDatabase, companyId: number, value: unknown): Promise<{ role: CompanyRole; policy: ReturnType<typeof parseEmployeeAccessPolicy> | null }> {
  if (isCompanyRole(value)) return { role: value, policy: null };
  if (typeof value !== "string" || !/^custom:[1-9]\d*$/.test(value)) throw new AuthError("请选择有效的预设或自定义角色", 400, "invalid_role");
  const id = Number(value.slice(7));
  if (!Number.isSafeInteger(id) || id > 2147483647) throw new AuthError("自定义角色编号无效", 400, "invalid_role");
  const row = await db.prepare(`SELECT r.permissions_json FROM company_custom_roles r JOIN company_departments d ON d.id=r.department_id AND d.company_id=r.company_id
    WHERE r.id=? AND r.company_id=? AND d.status='active' FOR SHARE OF r,d`).bind(id, companyId).first<{ permissions_json: string[] }>();
  if (!row) throw new AuthError("自定义角色不存在、所属部门已归档或不属于当前公司", 409, "custom_role_unavailable");
  return { role: "viewer", policy: parseEmployeeAccessPolicy({ template: "custom", customRoleId: id, permissions: row.permissions_json }, COMPANY_PERMISSIONS) };
}

export function roleSelection(row: { role?: unknown; access_policy?: unknown }) {
  const policy = typeof row.access_policy === "string" ? JSON.parse(row.access_policy) : row.access_policy as { customRoleId?: number } | null;
  return policy?.customRoleId ? `custom:${policy.customRoleId}` : String(row.role ?? "viewer");
}
