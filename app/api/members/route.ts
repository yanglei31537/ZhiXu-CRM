import { ensureDatabase, jsonError } from "../../../db/runtime";
import {
  AuthError, COMPANY_ROLES, isCompanyRole, requireCompanyPermission,
  requireMutationOrigin, roleLabel, permissionsForRole, type CompanyAuthContext, type CompanyRole,
} from "../../../lib/auth";
import { assertPasswordStrength, hashPassword } from "../../../lib/passwords";
import { listCustomRoles, resolveRoleSelection, roleSelection } from "../../../lib/custom-role-service";
import { validAccountIdentifier } from "../../../lib/account-identifier";

export async function GET(request: Request) {
  try {
    const companyId = parseCompanyId(new URL(request.url).searchParams.get("companyId"));
    await requireCompanyPermission(request, companyId, "members.read");
    const db = await ensureDatabase();
    const result = await db.prepare(`SELECT m.id,m.user_id,u.username,u.display_name,u.email,u.phone,m.role,m.status,m.access_policy,
        u.must_change_password,u.last_login_at,u.global_role,
        (SELECT COUNT(*) FROM company_members memberships WHERE memberships.user_id=u.id) AS company_count
      FROM company_members m JOIN users u ON u.id=m.user_id
      WHERE m.company_id=? ORDER BY CASE m.status WHEN 'active' THEN 0 ELSE 1 END,m.created_at,m.id`)
      .bind(companyId).all<Record<string, unknown>>();
    const customRoles = await listCustomRoles(db, companyId);
    const response = Response.json({ members: result.results.map(row => ({ ...mapMember(row), roleLabel: customRoles.find(role => role.value === roleSelection(row))?.label ?? roleLabel(row.role as CompanyRole) })), roles: [...publicRoles(), ...customRoles] });
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = await readPayload(request);
    const companyId = parseCompanyId(payload.companyId);
    const actor = await requireCompanyPermission(request, companyId, "members.manage");
    const mode = parseAddMode(payload.mode);
    const newAccount = mode === "create" ? validateNewMember(payload) : null;
    const existingAccount = mode === "existing" ? validateExistingMember(payload) : null;
    const username = newAccount?.username ?? existingAccount!.username;
    const role = newAccount?.role ?? existingAccount!.role;
    ensureCanAssignRole(actor, role);
    const db = await ensureDatabase();
    const result = await db.transaction(async transaction => {
      await lockCompany(transaction, companyId);
      const currentActor = await currentMemberManager(transaction, actor);
      ensureCanAssignRole(currentActor, role);
      const selection = await resolveRoleSelection(transaction, companyId, role);

      let user = await transaction.prepare(`SELECT id,username,status FROM users
        WHERE lower(username)=lower(?) FOR UPDATE`).bind(username).first<Record<string, unknown>>();
      let createdUser = false;
      const existing = user
        ? await transaction.prepare("SELECT id,role,status FROM company_members WHERE company_id=? AND user_id=? FOR UPDATE")
          .bind(companyId, Number(user.id)).first<Record<string, unknown>>()
        : null;

      if (existing?.status === "active") throw new AuthError("该账号已经是公司成员", 409, "member_exists");
      if (mode === "create" && user) {
        const message = existing
          ? "该账号曾加入当前公司，请切换到“加入已有账号”重新启用"
          : "该用户名属于已有账号，请切换到“加入已有账号”模式";
        throw new AuthError(message, 409, existing ? "inactive_member_requires_link" : "existing_account_requires_link");
      }
      if (mode === "existing" && !user) {
        throw new AuthError("未找到该登录用户名对应的已有账号", 404, "existing_account_not_found");
      }
      if (!user && newAccount) {
        if (newAccount.email) {
          const duplicateEmail = await transaction.prepare("SELECT id FROM users WHERE lower(email)=lower(?)")
            .bind(newAccount.email).first();
          if (duplicateEmail) throw new AuthError("邮箱已被其他账号使用", 409, "email_exists");
        }
        if (!newAccount.temporaryPassword) throw new AuthError("新账号必须设置临时密码", 400, "temporary_password_required");
        assertPasswordStrength(newAccount.temporaryPassword, newAccount.username);
        const passwordHash = await hashPassword(newAccount.temporaryPassword);
        try {
          user = await transaction.prepare(`INSERT INTO users
            (username,display_name,email,phone,password_hash,must_change_password,global_role,role,status)
            VALUES (?,?,?,?,?,1,'user','user','active') RETURNING id,username,status`)
            .bind(newAccount.username, newAccount.displayName, newAccount.email || null, newAccount.phone || null, passwordHash)
            .first<Record<string, unknown>>();
        } catch (error) {
          if ((error as { code?: string }).code === "23505") throw new AuthError("用户名或邮箱已被使用", 409, "account_exists");
          throw error;
        }
        if (!user) throw new Error("账号创建失败");
        createdUser = true;
      }
      if (!user) throw new Error("账号解析失败");
      if (String(user.status) !== "active") {
        throw new AuthError("该账号已停用，不能加入公司", 409, "account_disabled");
      }

      if (existing?.role === "owner" && currentActor.membership.role !== "owner") {
        throw new AuthError("管理员不能管理企业所有者", 403, "owner_protected");
      }
      if (existing) {
        await transaction.prepare("UPDATE company_members SET role=?,access_policy=?::jsonb,status='active',updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?")
          .bind(selection.role, JSON.stringify(selection.policy), Number(existing.id), companyId).run();
      } else {
        try {
          await transaction.prepare("INSERT INTO company_members (company_id,user_id,role,status,access_policy) VALUES (?,?,?,'active',?::jsonb)")
            .bind(companyId, Number(user.id), selection.role, JSON.stringify(selection.policy)).run();
        } catch (error) {
          if ((error as { code?: string }).code === "23505") throw new AuthError("该账号已经是公司成员", 409, "member_exists");
          throw error;
        }
      }
      const member = await memberByUser(transaction, companyId, Number(user.id));
      if (!member) throw new Error("成员关系创建失败");
      const action = mode === "existing" ? (existing ? "reactivate_existing" : "link_existing") : "create";
      const detail = mode === "existing"
        ? { userId: Number(user.id), role, accountMode: "existing", globalProfileChanged: false }
        : { companyId, role, accountMode: "create", createdUser };
      await audit(transaction, currentActor, action, String(member.id), detail).run();
      return { member: mapMember(member), createdUser, linkedExisting: mode === "existing" };
    });
    return Response.json(result, { status: 201 });
  } catch (error) {
    return jsonError(error);
  }
}

function parseAddMode(value: unknown): "create" | "existing" {
  if (value === undefined || value === "create") return "create";
  if (value === "existing") return "existing";
  throw new AuthError("请选择有效的成员添加方式", 400, "invalid_member_add_mode");
}

function validateExistingMember(payload: Record<string, unknown>) {
  for (const field of ["displayName", "email", "phone", "temporaryPassword"]) {
    if (Object.hasOwn(payload, field)) {
      throw new AuthError("加入已有账号时不能修改其密码或全局资料", 400, "existing_account_global_fields_forbidden");
    }
  }
  const username = String(payload.username ?? "").trim().toLocaleLowerCase();
  if (!validAccountIdentifier(username)) throw new AuthError("请输入有效邮箱，或 3–32 位字母、数字、._- 用户名", 400, "invalid_username");
  if (!isCompanyRole(payload.role) && !/^custom:[1-9]\d*$/.test(String(payload.role))) throw new AuthError("请选择有效的公司角色", 400, "invalid_role");
  return { username, role: String(payload.role) };
}

function validateNewMember(payload: Record<string, unknown>) {
  const username = String(payload.username ?? "").trim().toLocaleLowerCase();
  const displayName = String(payload.displayName ?? "").trim();
  const email = String(payload.email ?? "").trim().toLocaleLowerCase();
  const phone = String(payload.phone ?? "").trim();
  const temporaryPassword = typeof payload.temporaryPassword === "string" ? payload.temporaryPassword : "";
  if (!validAccountIdentifier(username)) throw new AuthError("请输入有效邮箱，或 3–32 位字母、数字、._- 用户名", 400, "invalid_username");
  if (!displayName || displayName.length > 100) throw new AuthError("姓名不能为空且不能超过 100 个字符", 400, "invalid_display_name");
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new AuthError("邮箱格式不正确", 400, "invalid_email");
  if (phone.length > 32) throw new AuthError("手机号不能超过 32 个字符", 400, "invalid_phone");
  if (!isCompanyRole(payload.role) && !/^custom:[1-9]\d*$/.test(String(payload.role))) throw new AuthError("请选择有效的公司角色", 400, "invalid_role");
  return { username, displayName, email, phone, temporaryPassword, role: String(payload.role) };
}

function ensureCanAssignRole(actor: CompanyAuthContext, role: string) {
  if (role === "owner" && actor.membership.role !== "owner") {
    throw new AuthError("只有企业所有者可以添加其他所有者", 403, "owner_role_required");
  }
}

function audit(db: Awaited<ReturnType<typeof ensureDatabase>>, actor: CompanyAuthContext, action: string, entityId: string, detail: unknown) {
  return db.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
    .bind(actor.membership.companyId, actor.user.id, actor.user.displayName, action, "company_member", entityId, JSON.stringify(detail));
}

async function memberByUser(db: Awaited<ReturnType<typeof ensureDatabase>>, companyId: number, userId: number) {
  return db.prepare(`SELECT m.id,m.user_id,u.username,u.display_name,u.email,u.phone,m.role,m.status,m.access_policy,
      u.must_change_password,u.last_login_at,u.global_role,
      (SELECT COUNT(*) FROM company_members memberships WHERE memberships.user_id=u.id) AS company_count
      FROM company_members m JOIN users u ON u.id=m.user_id
    WHERE m.company_id=? AND m.user_id=?`).bind(companyId, userId).first<Record<string, unknown>>();
}

async function lockCompany(db: Awaited<ReturnType<typeof ensureDatabase>>, companyId: number) {
  const company = await db.prepare("SELECT id FROM companies WHERE id=? FOR UPDATE").bind(companyId).first();
  if (!company) throw new AuthError("公司不存在", 404, "company_not_found");
}

async function currentMemberManager(db: Awaited<ReturnType<typeof ensureDatabase>>, actor: CompanyAuthContext) {
  const membership = await db.prepare(`SELECT role,status FROM company_members
    WHERE id=? AND company_id=? AND user_id=? FOR UPDATE`)
    .bind(actor.membership.id, actor.membership.companyId, actor.user.id).first<Record<string, unknown>>();
  if (!membership || membership.status !== "active" || !isCompanyRole(membership.role)) {
    throw new AuthError("你的公司成员权限已发生变化，请刷新后重试", 403, "membership_changed");
  }
  const permissions = permissionsForRole(membership.role);
  if (!permissions.includes("members.manage")) throw new AuthError("当前角色不能管理成员", 403, "permission_denied");
  return { ...actor, membership: { ...actor.membership, role: membership.role }, permissions };
}

function mapMember(row: Record<string, unknown>) {
  const role = isCompanyRole(row.role) ? row.role : "viewer";
  return {
    id: Number(row.id), userId: Number(row.user_id), username: String(row.username),
    displayName: String(row.display_name), email: String(row.email ?? ""), phone: String(row.phone ?? ""),
    role: roleSelection(row), roleLabel: roleLabel(role), status: String(row.status),
    mustChangePassword: Boolean(Number(row.must_change_password)), lastLoginAt: String(row.last_login_at ?? ""),
    canResetPassword: row.global_role !== "platform_admin" && Number(row.company_count ?? 0) === 1,
  };
}

function publicRoles() {
  return COMPANY_ROLES.map(role => ({ key: role.key, value: role.value, label: role.label, description: role.description, permissions: [...role.permissions] }));
}

function parseCompanyId(value: unknown) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new AuthError("请选择有效的公司", 400, "invalid_company");
  return id;
}

async function readPayload(request: Request) {
  try {
    return await request.json() as Record<string, unknown>;
  } catch {
    throw new AuthError("请求内容不是有效的 JSON", 400, "invalid_request");
  }
}
