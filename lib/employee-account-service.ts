import { randomBytes, randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, type CompanyAuthContext } from "./auth";
import { resolveRoleSelection } from "./custom-role-service";
import { hashPassword } from "./passwords";
import { decryptSecret, encryptSecret } from "./secrets";
import { sendEmailWithConfig, validateEmailAddress, type EmailOperationResult } from "./email-service";
import { validAccountIdentifier } from "./account-identifier";

type Row = Record<string, string | number | null>;
type Sender = typeof sendEmailWithConfig;
const fail = (message: string, code: string, status = 409): never => { throw new AuthError(message, status, code); };

async function manager(db: PostgresDatabase, actor: CompanyAuthContext) {
  const row = await db.prepare(`SELECT m.role FROM company_members m JOIN users u ON u.id=m.user_id JOIN companies c ON c.id=m.company_id
    WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND c.status='active' AND u.status='active' AND u.must_change_password=0 FOR SHARE OF m,u,c`)
    .bind(actor.membership.companyId, actor.user.id).first<Row>();
  if (!row || !["owner", "admin"].includes(String(row.role))) fail("只有公司所有者和管理员可以分配账号及权限", "account_manager_required", 403);
  return String(row!.role);
}

export async function readEmployeeAccount(db: PostgresDatabase, companyId: number, employeeId: number) {
  const row = await db.prepare(`SELECT e.id,e.name,e.email,e.user_id,u.username,u.must_change_password,
    m.id AS member_id,m.role,m.status AS member_status,m.access_policy,i.status AS invitation_status,i.error_message,i.expires_at
    FROM employees e LEFT JOIN users u ON u.id=e.user_id
    LEFT JOIN company_members m ON m.company_id=e.company_id AND m.user_id=e.user_id
    LEFT JOIN employee_account_invitations i ON i.company_id=e.company_id AND i.employee_id=e.id
    WHERE e.company_id=? AND e.id=?`).bind(companyId, employeeId).first<Row>();
  if (!row) fail("员工档案不存在", "employee_not_found", 404);
  return row!;
}

export async function assignEmployeeAccess(db: PostgresDatabase, actor: CompanyAuthContext, employeeId: number, input: unknown, action: "provision" | "permissions") {
  const companyId = actor.membership.companyId;
  await db.transaction(async tx => {
    // Same company lock order as member administration; prevents role/provision races.
    await tx.prepare("SELECT id FROM companies WHERE id=? FOR UPDATE").bind(companyId).first();
    const managerRole = await manager(tx, actor);
    const selection = await resolveRoleSelection(tx, companyId, input);
    if (selection.role === "owner" && managerRole !== "owner") fail("只有所有者可分配所有者角色", "owner_protected", 403);
    const employee = await tx.prepare("SELECT * FROM employees WHERE company_id=? AND id=? FOR UPDATE").bind(companyId, employeeId).first<Row>();
    if (!employee) fail("员工档案不存在", "employee_not_found", 404);
    if (!["active", "probation"].includes(String(employee!.employment_status))) fail("仅在职或试用员工可以开通账号", "employee_inactive");
    if (employee!.user_id) {
      if (action === "provision") return; // Repeat click never resets credentials or grants again.
      const target = await tx.prepare("SELECT id,role,status FROM company_members WHERE company_id=? AND user_id=? FOR UPDATE").bind(companyId, employee!.user_id).first<Row>();
      if (!target || target.status !== "active") fail("账号成员已停用，请先在公司成员管理中恢复", "member_inactive");
      if (["owner", "admin", "maintainer"].includes(String(target!.role))) fail("此账号属于系统管理角色，请在公司成员中管理", "protected_role", 403);
      if (Number(employee!.user_id) === actor.user.id) fail("不能通过员工档案修改自己的权限", "self_policy_denied", 403);
      await tx.prepare("UPDATE company_members SET role=?,access_policy=?::jsonb,updated_at=now() WHERE id=?").bind(selection.role, JSON.stringify(selection.policy), target!.id).run();
    } else {
      if (action !== "provision") fail("请先开通员工账号", "account_missing");
      const email = String(employee!.email ?? "").trim().toLowerCase();
      const error = validateEmailAddress(email, "员工邮箱");
      if (error) fail(error, "invalid_employee_email", 400);
      if (!validAccountIdentifier(email)) fail("请使用可作为登录账号的标准英文邮箱地址", "invalid_employee_email", 400);
      const existing = await tx.prepare("SELECT id FROM users WHERE lower(username)=? OR lower(email)=?").bind(email, email).first();
      if (existing) fail("该邮箱已有账号。请先在公司成员中核对账号归属，不能覆盖其密码", "email_account_exists");
      const config = await tx.prepare("SELECT enabled FROM email_service_configs WHERE company_id=?").bind(companyId).first<Row>();
      if (!Number(config?.enabled)) fail("请先在系统设置启用企业发件邮箱", "smtp_not_configured", 400);
      const password = `Zx!${randomBytes(18).toString("base64url")}7a`;
      const expires = new Date(Date.now() + 72 * 3600000).toISOString();
      const user = await tx.prepare(`INSERT INTO users(username,display_name,email,password_hash,must_change_password,global_role,role,status,temporary_password_expires_at)
        VALUES (?,?,?,?,1,'user','user','active',?) RETURNING id`).bind(email, employee!.name, email, await hashPassword(password), expires).first<Row>();
      await tx.prepare("INSERT INTO company_members(company_id,user_id,role,status,access_policy) VALUES (?,?,?,'active',?::jsonb)").bind(companyId, user!.id, selection.role, JSON.stringify(selection.policy)).run();
      await tx.prepare("UPDATE employees SET user_id=?,revision=revision+1,updated_at=now() WHERE id=? AND company_id=?").bind(user!.id, employeeId, companyId).run();
      await tx.prepare(`INSERT INTO employee_account_invitations(company_id,employee_id,user_id,recipient,credential_encrypted,expires_at,created_by)
        VALUES (?,?,?,?,?,?,?)`).bind(companyId, employeeId, user!.id, email, await encryptSecret(password), expires, actor.user.id).run();
    }
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
      .bind(companyId, actor.user.id, actor.user.displayName, action === "provision" ? "employee_account_created" : "employee_access_changed", "employee", String(employeeId), JSON.stringify({ role: selection.role, policy: selection.policy })).run();
  });
}

export async function deliverEmployeeInvitation(db: PostgresDatabase, actor: CompanyAuthContext, employeeId: number, resend = false, send: Sender = sendEmailWithConfig) {
  const companyId = actor.membership.companyId;
  const claim = await db.transaction(async tx => {
    await tx.prepare("SELECT id FROM companies WHERE id=? FOR UPDATE").bind(companyId).first();
    await manager(tx, actor);
    const row = await tx.prepare(`SELECT i.*,u.must_change_password,u.username,u.global_role,u.status AS user_status,m.status AS member_status,e.email,e.employment_status,c.name AS company_name
      FROM employee_account_invitations i JOIN users u ON u.id=i.user_id JOIN employees e ON e.id=i.employee_id
      JOIN company_members m ON m.company_id=i.company_id AND m.user_id=i.user_id JOIN companies c ON c.id=i.company_id
      WHERE i.company_id=? AND i.employee_id=? FOR UPDATE OF i,u,m,e`)
      .bind(companyId, employeeId).first<Row>();
    if (!row) return null;
    if (!Number(row.must_change_password)) fail("员工已设置正式密码，无需重发开通邮件", "password_already_changed");
    if (row.global_role === "platform_admin") fail("系统管理员凭据不能通过员工开通邮件重发", "platform_account_protected", 403);
    if (row.user_status !== "active" || row.member_status !== "active" || !["active", "probation"].includes(String(row.employment_status))) fail("员工或账号已停用，不能发送", "account_inactive");
    if (String(row.email).trim().toLowerCase() !== row.recipient) fail("员工邮箱已修改，请在公司成员管理中核对原账号，不能将原账号密码发送至新邮箱", "email_changed");
    const age = row.attempted_at ? Date.now() - new Date(String(row.attempted_at)).getTime() : Infinity;
    if (row.status === "sending" && age < 120000) return null;
    if (row.status === "sent" && !resend) return null;
    if (["failed", "unknown", "sending"].includes(String(row.status)) && !resend) return null;
    if (resend && age < 60000) fail("请一分钟后再重发，避免重复邮件", "email_rate_limited", 429);
    // A completed/uncertain send does not retain a recoverable password. Explicit resend rotates it.
    let encrypted = String(row.credential_encrypted);
    if (resend || !encrypted || new Date(String(row.expires_at)).getTime() <= Date.now()) {
      const count = await tx.prepare("SELECT count(*) AS n FROM company_members WHERE user_id=?").bind(row.user_id).first<{ n: number }>();
      if (Number(count?.n) !== 1) fail("账号已关联多个公司，不能在此重置临时密码", "cross_company_password_reset_denied");
      const password = `Zx!${randomBytes(18).toString("base64url")}7a`;
      encrypted = await encryptSecret(password);
      row.expires_at = new Date(Date.now() + 72 * 3600000).toISOString();
      await tx.prepare("UPDATE users SET password_hash=?,temporary_password_expires_at=?,failed_login_attempts=0,locked_until=NULL WHERE id=?").bind(await hashPassword(password), row.expires_at, row.user_id).run();
      await tx.prepare("UPDATE sessions SET revoked_at=now() WHERE user_id=? AND revoked_at IS NULL").bind(row.user_id).run();
    }
    const attempt = randomUUID();
    await tx.prepare("UPDATE employee_account_invitations SET status='sending',credential_encrypted=?,expires_at=?,attempted_at=now(),attempt_token=?,error_message=NULL WHERE id=?").bind(encrypted, row.expires_at, attempt, row.id).run();
    return { ...row, credential_encrypted: encrypted, attempt_token: attempt } as Row;
  });
  if (!claim) return readEmployeeAccount(db, companyId, employeeId);
  let result: EmailOperationResult;
  try {
    const config = await db.prepare("SELECT * FROM email_service_configs WHERE company_id=?").bind(companyId).first<Row>();
    if (!config || !Number(config.enabled)) throw new Error("smtp_disabled");
    const temporary = await decryptSecret(String(claim.credential_encrypted));
    result = await send(config, await decryptSecret(String(config.password_encrypted ?? "")), {
      recipient: String(claim.recipient), subject: `${claim.company_name} · 智序账号开通`,
      text: `您的智序账号已开通。\n公司：${claim.company_name}\n登录账号：${claim.username}\n临时密码：${temporary}\n有效期：72 小时。\n请使用公司提供的智序地址或员工端登录。首次登录必须设置自己的密码，设置完成后原临时密码立即失效。\n请勿转发本邮件。若未申请账号，请联系公司管理员。`,
    });
  } catch { result = { ok: false, messageId: "", errorCode: "email_failed", errorMessageSafe: "发送未完成，请检查企业发件邮箱设置后重发" }; }
  await db.transaction(async tx => {
    await tx.prepare("UPDATE employee_account_invitations SET status=?,credential_encrypted='',message_id=?,error_message=? WHERE id=? AND status='sending' AND attempt_token=?")
      .bind(result.ok ? "sent" : "failed", result.messageId, result.ok ? null : result.errorMessageSafe, claim.id, claim.attempt_token).run();
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
      .bind(companyId, actor.user.id, actor.user.displayName, "employee_account_email", "employee", String(employeeId), JSON.stringify({ acceptedBySmtp: result.ok, errorCode: result.errorCode })).run();
  });
  return readEmployeeAccount(db, companyId, employeeId);
}
