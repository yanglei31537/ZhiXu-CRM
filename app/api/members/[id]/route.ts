import { ensureDatabase, jsonError } from "../../../../db/runtime";
import {
  AuthError, isCompanyRole, requireCompanyPermission, requireMutationOrigin,
  permissionsForRole, type CompanyAuthContext, type CompanyRole,
} from "../../../../lib/auth";
import { assertPasswordStrength, hashPassword } from "../../../../lib/passwords";
import { resolveRoleSelection } from "../../../../lib/custom-role-service";

type RouteContext = { params: Promise<{ id: string }> };

export async function PUT(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const memberId = parseMemberId((await context.params).id);
    const payload = await readPayload(request);
    const companyId = parseCompanyId(payload.companyId);
    const actor = await requireCompanyPermission(request, companyId, "members.manage");
    const db = await ensureDatabase();
    const result = await db.transaction(async transaction => {
      await lockCompany(transaction, companyId);
      const currentActor = await currentMemberManager(transaction, actor);
      const target = await targetMember(transaction, memberId, companyId);
      if (!target) throw new AuthError("公司成员不存在", 404, "member_not_found");
      protectOwner(currentActor, target);

      const selection = payload.role === undefined ? { role: String(target.role) as CompanyRole, policy: target.access_policy } : await resolveRoleSelection(transaction, companyId, payload.role);
      const nextRole = selection.role;
      const nextStatus = payload.status === undefined ? String(target.status) : parseStatus(payload.status);
      if (nextRole === "owner" && currentActor.membership.role !== "owner") {
        throw new AuthError("只有企业所有者可以授予所有者角色", 403, "owner_role_required");
      }
      if (String(target.role) === "owner" && String(target.status) === "active" && (nextRole !== "owner" || nextStatus !== "active")) {
        await ensureAnotherOwner(transaction, companyId, memberId);
      }

      const temporaryPassword = payload.temporaryPassword;
      if (payload.role === undefined && payload.status === undefined && temporaryPassword === undefined) {
        throw new AuthError("没有需要更新的成员信息", 400, "no_changes");
      }
      const statements = [
        transaction.prepare("UPDATE company_members SET role=?,status=?,access_policy=?::jsonb,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?")
          .bind(nextRole, nextStatus, JSON.stringify(selection.policy ?? null), memberId, companyId),
      ];
      let passwordReset = false;
      if (temporaryPassword !== undefined) {
        if (typeof temporaryPassword !== "string") throw new AuthError("临时密码格式无效", 400, "invalid_temporary_password");
        await ensureCompanyManagedCredential(transaction, currentActor, target);
        assertPasswordStrength(temporaryPassword, String(target.username));
        const passwordHash = await hashPassword(temporaryPassword);
        statements.push(
          transaction.prepare(`UPDATE users SET password_hash=?,must_change_password=1,temporary_password_expires_at=NULL,password_changed_at=CURRENT_TIMESTAMP,
            failed_login_attempts=0,locked_until=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .bind(passwordHash, Number(target.user_id)),
          transaction.prepare("UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=? AND revoked_at IS NULL")
            .bind(Number(target.user_id)),
        );
        passwordReset = true;
      }
      statements.push(transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, currentActor.user.id, currentActor.user.displayName, "update", "company_member", String(memberId), JSON.stringify({ role: nextRole, policy: selection.policy ?? null, status: nextStatus, passwordReset })));
      await transaction.batch(statements);
      return { ok: true, member: { id: memberId, userId: Number(target.user_id), role: nextRole, status: nextStatus, passwordReset } };
    });
    return Response.json(result);
  } catch (error) {
    return jsonError(error);
  }
}

export const PATCH = PUT;

export async function DELETE(request: Request, context: RouteContext) {
  try {
    requireMutationOrigin(request);
    const memberId = parseMemberId((await context.params).id);
    const companyId = parseCompanyId(new URL(request.url).searchParams.get("companyId"));
    const actor = await requireCompanyPermission(request, companyId, "members.manage");
    const db = await ensureDatabase();
    await db.transaction(async transaction => {
      await lockCompany(transaction, companyId);
      const currentActor = await currentMemberManager(transaction, actor);
      const target = await targetMember(transaction, memberId, companyId);
      if (!target) throw new AuthError("公司成员不存在", 404, "member_not_found");
      if (String(target.status) !== "active") throw new AuthError("该成员已经停用", 409, "member_inactive");
      protectOwner(currentActor, target);
      if (String(target.role) === "owner") await ensureAnotherOwner(transaction, companyId, memberId);
      await transaction.batch([
        transaction.prepare("UPDATE company_members SET status='inactive',updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(memberId, companyId),
        transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
          .bind(companyId, currentActor.user.id, currentActor.user.displayName, "deactivate", "company_member", String(memberId), JSON.stringify({ userId: Number(target.user_id) })),
      ]);
    });
    return Response.json({ ok: true });
  } catch (error) {
    return jsonError(error);
  }
}

async function targetMember(db: Awaited<ReturnType<typeof ensureDatabase>>, memberId: number, companyId: number) {
  return db.prepare(`SELECT m.id,m.user_id,m.role,m.status,m.access_policy,u.username,u.global_role FROM company_members m
    JOIN users u ON u.id=m.user_id WHERE m.id=? AND m.company_id=?`)
    .bind(memberId, companyId).first<Record<string, unknown>>();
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

async function ensureCompanyManagedCredential(
  db: Awaited<ReturnType<typeof ensureDatabase>>,
  actor: CompanyAuthContext,
  target: Record<string, unknown>,
) {
  if (Number(target.user_id) === actor.user.id) {
    throw new AuthError("不能通过成员管理重置自己的密码，请在账号设置中修改", 400, "self_password_reset_denied");
  }
  if (target.global_role === "platform_admin") {
    throw new AuthError("公司管理员不能重置平台管理员密码", 403, "platform_admin_protected");
  }
  const count = await db.prepare("SELECT COUNT(*) AS count FROM company_members WHERE user_id=?")
    .bind(Number(target.user_id)).first<{ count: number }>();
  if (Number(count?.count ?? 0) !== 1) {
    throw new AuthError("该账号关联多个公司，不能由单一公司重置全局登录密码", 409, "cross_company_password_reset_denied");
  }
}

function protectOwner(actor: CompanyAuthContext, target: Record<string, unknown>) {
  if (String(target.role) === "owner" && actor.membership.role !== "owner") {
    throw new AuthError("管理员不能管理企业所有者", 403, "owner_protected");
  }
}

async function ensureAnotherOwner(db: Awaited<ReturnType<typeof ensureDatabase>>, companyId: number, memberId: number) {
  const other = await db.prepare(`SELECT m.id FROM company_members m JOIN users u ON u.id=m.user_id
    WHERE m.company_id=? AND m.id<>? AND m.role='owner' AND m.status='active' AND u.status='active' LIMIT 1`)
    .bind(companyId, memberId).first();
  if (!other) throw new AuthError("公司必须保留至少一名有效所有者", 409, "last_owner");
}

function parseStatus(value: unknown) {
  if (value === "disabled") return "inactive";
  if (value !== "active" && value !== "inactive") throw new AuthError("成员状态无效", 400, "invalid_status");
  return value;
}

function parseMemberId(value: unknown) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new AuthError("成员编号无效", 400, "invalid_member");
  return id;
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
