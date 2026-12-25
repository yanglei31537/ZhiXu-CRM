import { createHash, createHmac, randomBytes } from "node:crypto";
import { ensureDatabase, getRuntimeEnv } from "../db/runtime";
import { isLocalDesktopRuntime } from "./local-desktop-mode";
import type { PostgresDatabase } from "../db/postgres-compat";
import { verifyPassword } from "./passwords";
import { bankAccountForResponse } from "./secrets";
import { parseEmployeeAccessPolicy } from "./employee-access-policy";

export const COMPANY_PERMISSIONS = [
  "company.read", "company.manage", "members.read", "members.manage",
  "email.read", "email.send", "crm.read", "quotations.read", "customers.read", "customers.write", "orders.read", "orders.write", "payments.write", "finance.read", "finance.correct", "warehouse.read", "warehouse.write",
  "products.read", "products.write", "products.import", "suppliers.read", "suppliers.write",
  "departments.read", "departments.write", "employees.read", "employees.write", "employees.import",
  "inventory.read", "inventory.write", "inventory.adjust", "inventory.approve",
  "migrations.read", "migrations.create", "migrations.analyze", "migrations.commit",
  "custom_fields.read", "custom_fields.manage",
  "records.correct",
  "intake.create", "reviews.read", "reviews.approve", "invoices.read",
  "invoices.request", "invoices.issue", "reports.read", "reports.export",
  "settings.read", "settings.write", "services.read", "services.write", "audit.read",
  "maintenance.read", "maintenance.run", "maintenance.execute",
] as const;

export type CompanyPermission = typeof COMPANY_PERMISSIONS[number];
export type CompanyRole = "owner" | "admin" | "maintainer" | "finance" | "warehouse" | "operator" | "auditor" | "viewer";
export type GlobalRole = "user" | "platform_admin";

const ALL = [...COMPANY_PERMISSIONS];
const READ_ONLY: CompanyPermission[] = [
  "company.read", "members.read", "crm.read", "quotations.read", "customers.read", "orders.read", "reviews.read",
  "products.read", "suppliers.read", "departments.read", "inventory.read", "migrations.read", "custom_fields.read",
  "settings.read", "services.read", "audit.read",
];

export const COMPANY_ROLES: ReadonlyArray<{
  key: CompanyRole;
  value: CompanyRole;
  label: string;
  description: string;
  permissions: CompanyPermission[];
}> = [
  { key: "owner", value: "owner", label: "企业所有者", description: "拥有企业全部权限，可管理其他所有者", permissions: ALL },
  { key: "admin", value: "admin", label: "管理员", description: "管理企业资料、账号与全部业务，但不能管理所有者", permissions: ALL },
  { key: "maintainer", value: "maintainer", label: "系统运维员", description: "仅巡检 Windows 主机并确认固定运维动作，不接触账号、角色、客户、订单、开票、服务密钥或业务配置", permissions: ["maintenance.read", "maintenance.run", "maintenance.execute"] },
  { key: "finance", value: "finance", label: "财务", description: "管理应收应付、收付款、开票及财务报表，可核对客户与订单", permissions: ["company.read", "customers.read", "orders.read", "finance.read", "payments.write", "invoices.read", "invoices.request", "invoices.issue", "reports.read", "reports.export", "finance.correct"] },
  { key: "warehouse", value: "warehouse", label: "仓库", description: "通过仓库作业台查询数量、收货及发货，不读取成本、价格、账款或发票", permissions: ["company.read", "warehouse.read", "warehouse.write"] },
  { key: "operator", value: "operator", label: "业务操作员", description: "负责智能采集、客户档案、商品、库存和订单处理", permissions: ["company.read", "members.read", "crm.read", "quotations.read", "customers.read", "customers.write", "orders.read", "orders.write", "products.read", "products.write", "products.import", "suppliers.read", "departments.read", "inventory.read", "inventory.write", "migrations.read", "migrations.create", "migrations.analyze", "custom_fields.read", "intake.create", "reviews.read", "reviews.approve"] },
  { key: "auditor", value: "auditor", label: "审核员", description: "查看业务数据并处理人工审核任务", permissions: [...READ_ONLY, "reviews.approve", "reports.export"] },
  { key: "viewer", value: "viewer", label: "只读成员", description: "仅可查看企业与业务数据", permissions: READ_ONLY },
];

const ROLE_MAP = new Map(COMPANY_ROLES.map(role => [role.key, role]));
const DUMMY_PASSWORD_HASH = "scrypt-v1$N=32768,r=8,p=3$c3lzdGVtLW1hbmFnZXItZHVtbXk$iA3O5j8vTTcykiAnnB0SPk41JDWYSRo6VtkrRNH-QDKefF97zxYDRZjbaEm2d3Z0H9lO5pb3n1f_dPRvY7rLFw";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const LOGIN_RATE_WINDOW_MS = 5 * 60_000;
const LOGIN_RATE_BLOCK_MS = 10 * 60_000;
const LOGIN_RATE_MAX_ATTEMPTS = 20;
const MAX_ACTIVE_LOGINS = 8;
const MAX_RATE_ENTRIES = 10_000;
const loginRateStore = globalThis as typeof globalThis & {
  __systemManagementLoginRates?: Map<string, { count: number; windowStartedAt: number }>;
  __systemManagementLoginCooldowns?: Map<string, number>;
  __systemManagementActiveLogins?: number;
};
loginRateStore.__systemManagementLoginRates ??= new Map();
loginRateStore.__systemManagementLoginCooldowns ??= new Map();
loginRateStore.__systemManagementActiveLogins ??= 0;

export class AuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

export type AuthUser = {
  id: number;
  username: string;
  displayName: string;
  email: string;
  phone: string;
  globalRole: GlobalRole;
  mustChangePassword: boolean;
  status: string;
};

export type AuthContext = {
  user: AuthUser;
  session: { tokenHash: string; expiresAt: string };
};

export type CompanyMembership = {
  id: number;
  companyId: number;
  userId: number;
  role: CompanyRole;
  status: string;
};

export type CompanyAuthContext = AuthContext & {
  membership: CompanyMembership;
  permissions: CompanyPermission[];
  isPlatformOverride: boolean;
};

export function isCompanyRole(value: unknown): value is CompanyRole {
  return typeof value === "string" && ROLE_MAP.has(value as CompanyRole);
}

export function permissionsForRole(role: CompanyRole) {
  return [...(ROLE_MAP.get(role)?.permissions ?? [])];
}

export function permissionsForMembership(role: CompanyRole, policy?: unknown): CompanyPermission[] {
  if (role === "owner" || role === "admin" || policy == null) return permissionsForRole(role);
  try {
    const value = typeof policy === "string" ? JSON.parse(policy) : policy;
    return parseEmployeeAccessPolicy(value, COMPANY_PERMISSIONS).permissions as CompanyPermission[];
  } catch { return []; } // Invalid stored policy fails closed, never falls back to a broader role.
}

export function roleLabel(role: CompanyRole) {
  return ROLE_MAP.get(role)?.label ?? role;
}

export function getSessionCookieName() {
  if (isLocalDesktopRuntime()) return "zhixu_local_session";
  return getRuntimeEnv().APP_ENV === "production" ? "__Host-zhixu-session" : "zhixu_session";
}

export function sessionCookieHeader(token: string, expiresAt: Date, remember: boolean) {
  const parts = [
    `${getSessionCookieName()}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Priority=High",
  ];
  if (cookieSecure()) parts.push("Secure");
  if (remember) {
    parts.push(`Expires=${expiresAt.toUTCString()}`);
    parts.push(`Max-Age=${Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000))}`);
  }
  return parts.join("; ");
}

export function clearSessionCookieHeader() {
  const parts = [`${getSessionCookieName()}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Expires=Thu, 01 Jan 1970 00:00:00 GMT", "Max-Age=0"];
  parts.push("Priority=High");
  if (cookieSecure()) parts.push("Secure");
  return parts.join("; ");
}

export function requireMutationOrigin(request: Request) {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return;
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (!origin) {
    if (getRuntimeEnv().APP_ENV !== "production" && (!fetchSite || fetchSite === "same-origin" || fetchSite === "none")) return;
    throw new AuthError("请求来源无法验证，请刷新页面后重试", 403, "invalid_origin");
  }

  let normalizedOrigin: string;
  try {
    normalizedOrigin = new URL(origin).origin;
  } catch {
    throw new AuthError("请求来源无效", 403, "invalid_origin");
  }
  if (!trustedOrigins(request).has(normalizedOrigin)) {
    throw new AuthError("已阻止跨站请求", 403, "invalid_origin");
  }
}

export async function requireUser(request: Request): Promise<AuthContext> {
  const token = sessionTokenFromRequest(request);
  if (!token) throw new AuthError("请先登录", 401, "authentication_required");
  const tokenHash = digestToken(token);
  const db = await ensureDatabase();
  const row = await db.prepare(`SELECT s.token_hash,s.expires_at,s.last_seen_at,s.revoked_at,
      u.id,u.username,u.display_name,u.email,u.phone,u.global_role,u.must_change_password,u.status
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`).bind(tokenHash).first<Record<string, unknown>>();
  if (!row || row.revoked_at || new Date(String(row.expires_at)).getTime() <= Date.now()) {
    throw new AuthError("登录已过期，请重新登录", 401, "session_expired");
  }
  if (String(row.status) !== "active") throw new AuthError("账号已停用，请联系管理员", 403, "account_disabled");

  const lastSeen = new Date(String(row.last_seen_at)).getTime();
  if (!Number.isFinite(lastSeen) || Date.now() - lastSeen > 5 * 60_000) {
    await db.prepare("UPDATE sessions SET last_seen_at=CURRENT_TIMESTAMP WHERE token_hash=? AND revoked_at IS NULL")
      .bind(tokenHash).run();
  }
  return {
    user: mapUser(row),
    session: { tokenHash, expiresAt: String(row.expires_at) },
  };
}

export async function requireCompanyPermission(
  request: Request,
  companyId: number,
  permission: CompanyPermission,
): Promise<CompanyAuthContext> {
  if (!Number.isInteger(companyId) || companyId <= 0) throw new AuthError("请选择有效的公司", 400, "invalid_company");
  if (!COMPANY_PERMISSIONS.includes(permission)) throw new AuthError("权限标识无效", 500, "invalid_permission");
  const context = await requireUser(request);
  if (context.user.mustChangePassword) {
    throw new AuthError("首次登录必须先修改密码", 403, "password_change_required");
  }
  const db = await ensureDatabase();

  const membership = await db.prepare(`SELECT m.id,m.company_id,m.user_id,m.role,m.status,m.access_policy
    FROM company_members m JOIN companies c ON c.id=m.company_id
    WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND c.status='active'`)
    .bind(companyId, context.user.id).first<Record<string, unknown>>();
  if (!membership || !isCompanyRole(membership.role)) {
    throw new AuthError("你不是该公司的有效成员", 403, "company_access_denied");
  }
  const permissions = permissionsForMembership(membership.role, membership.access_policy);
  if (!permissions.includes(permission)) throw new AuthError("当前角色没有执行此操作的权限", 403, "permission_denied");
  return {
    ...context,
    membership: {
      id: Number(membership.id),
      companyId: Number(membership.company_id),
      userId: Number(membership.user_id),
      role: membership.role,
      status: String(membership.status),
    },
    permissions,
    isPlatformOverride: false,
  };
}

export async function requirePlatformAdmin(request: Request) {
  const context = await requireUser(request);
  if (context.user.mustChangePassword) throw new AuthError("首次登录必须先修改密码", 403, "password_change_required");
  if (context.user.globalRole !== "platform_admin") throw new AuthError("需要平台管理员权限", 403, "platform_admin_required");
  return context;
}

export async function authenticateCredentials(request: Request, identifier: string, password: string, remember: boolean) {
  const normalized = identifier.trim().toLocaleLowerCase();
  if (!normalized || normalized.length > 254 || !password || password.length > 256) {
    throw new AuthError("用户名或密码错误", 401, "invalid_credentials");
  }
  // Bound concurrent database and password work without retaining a waiting queue.
  const active = loginRateStore.__systemManagementActiveLogins ?? 0;
  if (active >= MAX_ACTIVE_LOGINS) {
    throw new AuthError("登录服务繁忙，请稍后再试", 429, "login_busy", 2);
  }
  reserveLoginAttempt(request);
  loginRateStore.__systemManagementActiveLogins = active + 1;
  try {
    return await completeLogin(request, normalized, password, remember);
  } finally {
    loginRateStore.__systemManagementActiveLogins -= 1;
  }
}

async function completeLogin(request: Request, normalized: string, password: string, remember: boolean) {
  const db = await ensureDatabase();
  const row = await db.prepare(`SELECT id,username,display_name,email,phone,password_hash,must_change_password,
      failed_login_attempts,locked_until,global_role,status,temporary_password_expires_at
    FROM users WHERE lower(username)=? OR lower(COALESCE(email,''))=? ORDER BY id LIMIT 1`)
    .bind(normalized, normalized).first<Record<string, unknown>>();
  if (!row) {
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    throw new AuthError("用户名或密码错误", 401, "invalid_credentials");
  }

  const lockedUntil = row.locked_until ? new Date(String(row.locked_until)).getTime() : 0;
  if (lockedUntil > Date.now()) {
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    throw new AuthError("用户名或密码错误", 401, "invalid_credentials");
  }

  const verifiedHash = String(row.password_hash ?? "");
  const valid = await verifyPassword(password, verifiedHash || DUMMY_PASSWORD_HASH);
  if (!valid || !row.password_hash) {
    const failed = await recordFailedLogin(db, Number(row.id));
    await recordLoginAudit(db, row, "login_failed", request, { locked: failed.locked });
    throw new AuthError("用户名或密码错误", 401, "invalid_credentials");
  }
  if (String(row.status) !== "active") throw new AuthError("账号已停用，请联系管理员", 403, "account_disabled");

  const authenticated = await db.transaction(async transaction => {
    const current = await transaction.prepare(`SELECT id,username,display_name,email,phone,password_hash,
        must_change_password,locked_until,global_role,status,temporary_password_expires_at
      FROM users WHERE id=? FOR UPDATE`).bind(Number(row.id)).first<Record<string, unknown>>();
    const currentLockedUntil = current?.locked_until ? new Date(String(current.locked_until)).getTime() : 0;
    if (!current || String(current.password_hash ?? "") !== verifiedHash || currentLockedUntil > Date.now()) {
      throw new AuthError("用户名或密码错误", 401, "invalid_credentials");
    }
    if (String(current.status) !== "active") throw new AuthError("账号已停用，请联系管理员", 403, "account_disabled");
    if (Number(current.must_change_password) && current.temporary_password_expires_at && new Date(String(current.temporary_password_expires_at)).getTime() <= Date.now()) {
      throw new AuthError("临时密码已过期，请联系管理员重新发送开通邮件", 403, "temporary_password_expired");
    }
    await transaction.prepare(`UPDATE users SET failed_login_attempts=0,locked_until=NULL,
      last_login_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(Number(current.id)).run();
    const session = await createSession(transaction, request, Number(current.id), remember);
    await recordLoginAudit(transaction, current, "login_succeeded", request, { remember });
    return { user: mapUser(current), session };
  });
  await pruneSessions(db);
  return authenticated;
}

export async function createSession(db: PostgresDatabase, request: Request, userId: number, remember: boolean) {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = digestToken(token);
  const expiresAt = new Date(Date.now() + sessionTtlMilliseconds(remember));
  await db.prepare(`INSERT INTO sessions
    (token_hash,user_id,expires_at,ip_hash,user_agent) VALUES (?,?,?,?,?)`)
    .bind(tokenHash, userId, expiresAt.toISOString(), clientIpHash(request), request.headers.get("user-agent")?.slice(0, 512) ?? null).run();
  return { token, tokenHash, expiresAt, remember };
}

export async function revokeCurrentSession(request: Request) {
  const token = sessionTokenFromRequest(request);
  if (!token) return;
  const db = await ensureDatabase();
  await db.prepare("UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE token_hash=? AND revoked_at IS NULL")
    .bind(digestToken(token)).run();
}

export async function authPayload(user: AuthUser) {
  const userPayload = {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    email: user.email,
    phone: user.phone,
    globalRole: user.globalRole,
    mustChangePassword: user.mustChangePassword,
  };
  const roles = COMPANY_ROLES.map(role => ({
    key: role.key, value: role.value, label: role.label,
    description: role.description, permissions: [...role.permissions],
  }));

  // A temporary password is only a bootstrap credential. Do not disclose
  // tenant metadata or invoice/banking details until it has been replaced.
  if (user.mustChangePassword) return { user: userPayload, companies: [], roles };

  const db = await ensureDatabase();
  const result = await db.prepare(`SELECT c.id,c.name,c.short_name,c.tax_number,c.invoice_address,c.bank_name,
      c.bank_address,c.bank_account_encrypted,c.bank_routing_number,c.phone,c.status,c.revision,m.role,m.access_policy,
      (SELECT d.name || CASE WHEN r.job_title<>'' THEN ' · '||r.job_title ELSE '' END FROM company_custom_roles r
       JOIN company_departments d ON d.id=r.department_id AND d.company_id=r.company_id
       WHERE r.company_id=m.company_id AND r.id::text=m.access_policy->>'customRoleId') AS custom_role_name
    FROM company_members m JOIN companies c ON c.id=m.company_id
    WHERE m.user_id=? AND m.status='active' AND c.status='active' ORDER BY c.id`).bind(user.id).all<Record<string, unknown>>();
  const companies = await Promise.all(result.results.filter(row => isCompanyRole(row.role)).map(async row => {
    const role = row.role as CompanyRole;
    const permissions = permissionsForMembership(role, row.access_policy);
    if (role === "maintainer" || role === "warehouse") {
      return {
        id: Number(row.id), name: String(row.name), shortName: String(row.short_name ?? ""),
        taxNumber: "", invoiceAddress: "", bankName: "", bankAddress: "", bankAccount: "",
        bankRoutingNumber: "", phone: "", status: String(row.status), revision: Number(row.revision ?? 1),
        role, permissions,
      };
    }
    const bankAccount = await bankAccountForResponse(
      String(row.bank_account_encrypted ?? ""),
      permissions.includes("company.manage") || permissions.includes("invoices.issue"),
    );
    return {
      id: Number(row.id), name: String(row.name), shortName: String(row.short_name ?? ""),
      taxNumber: String(row.tax_number), invoiceAddress: String(row.invoice_address ?? ""),
      bankName: String(row.bank_name ?? ""), bankAddress: String(row.bank_address ?? ""),
      bankAccount,
      bankRoutingNumber: String(row.bank_routing_number ?? ""), phone: String(row.phone ?? ""),
      status: String(row.status), revision: Number(row.revision ?? 1), role, roleName: row.custom_role_name ? String(row.custom_role_name) : roleLabel(role), permissions,
    };
  }));
  return {
    user: userPayload,
    companies,
    roles,
    ...(user.globalRole === "platform_admin" && !companies.length && isLocalDesktopRuntime()
      && process.env.ZHIXU_LOCAL_TRIAL === "1" ? { trialAvailable: true } : {}),
  };
}

function mapUser(row: Record<string, unknown>): AuthUser {
  return {
    id: Number(row.id), username: String(row.username), displayName: String(row.display_name),
    email: String(row.email ?? ""), phone: String(row.phone ?? ""),
    globalRole: row.global_role === "platform_admin" ? "platform_admin" : "user",
    mustChangePassword: Boolean(Number(row.must_change_password)), status: String(row.status),
  };
}

async function recordFailedLogin(db: PostgresDatabase, userId: number) {
  const result = await db.prepare(`UPDATE users SET
      failed_login_attempts=failed_login_attempts+1,
      locked_until=CASE WHEN failed_login_attempts+1>=5 THEN CURRENT_TIMESTAMP+INTERVAL '15 minutes' ELSE NULL END,
      updated_at=CURRENT_TIMESTAMP
    WHERE id=? RETURNING failed_login_attempts,locked_until`).bind(userId).first<Record<string, unknown>>();
  const lockedUntil = result?.locked_until ? new Date(String(result.locked_until)).getTime() : 0;
  return { locked: lockedUntil > Date.now(), retryAfter: Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000)) };
}

async function recordLoginAudit(
  db: PostgresDatabase,
  user: Record<string, unknown>,
  action: "login_failed" | "login_succeeded",
  request: Request,
  detail: Record<string, unknown>,
) {
  await db.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (NULL,?,?,?,?,?,?)")
    .bind(
      Number(user.id),
      action === "login_succeeded" ? String(user.display_name ?? user.username) : "登录验证",
      action,
      "user",
      String(user.id),
      JSON.stringify({ ...detail, ipHash: clientIpHash(request), userAgent: request.headers.get("user-agent")?.slice(0, 160) ?? "" }),
    ).run();
}

function sessionTokenFromRequest(request: Request) {
  const cookie = request.headers.get("cookie") ?? "";
  const expected = getSessionCookieName();
  for (const part of cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== expected) continue;
    const token = part.slice(separator + 1).trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  }
  return null;
}

function digestToken(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function clientIpHash(request: Request) {
  const ip = (request.headers.get("x-forwarded-for")?.split(",")[0] || request.headers.get("x-real-ip") || "").trim();
  if (!ip) return null;
  const env = getRuntimeEnv();
  const key = env.AUTH_IP_HASH_KEY?.trim() || (env.APP_ENV === "production" ? "" : env.DATA_ENCRYPTION_KEY?.trim());
  if (!key) {
    if (env.APP_ENV === "production") throw new AuthError("登录安全参数未配置", 500, "auth_configuration_error");
    return null;
  }
  return createHmac("sha256", key).update(ip, "utf8").digest("hex");
}

function reserveLoginAttempt(request: Request) {
  const key = clientIpHash(request) ?? "no-forwarded-client-ip";
  const rates = loginRateStore.__systemManagementLoginRates!;
  const cooldowns = loginRateStore.__systemManagementLoginCooldowns!;
  const now = Date.now();
  // Fixed-duration cooldowns expire in insertion order. Retire at most one
  // stale entry per attempt, without scanning the entire store under load.
  const oldest = cooldowns.entries().next().value;
  if (oldest && oldest[1] <= now) cooldowns.delete(oldest[0]);
  const until = cooldowns.get(key);
  if (until !== undefined) {
    if (until > now) {
      throw new AuthError("登录请求过于频繁，请稍后再试", 429, "login_rate_limited", Math.ceil((until - now) / 1000));
    }
    cooldowns.delete(key);
  }
  let entry = rates.get(key);
  if (!entry || now - entry.windowStartedAt >= LOGIN_RATE_WINDOW_MS) {
    if (entry) rates.delete(key);
    entry = { count: 0, windowStartedAt: now };
    if (rates.size + cooldowns.size >= MAX_RATE_ENTRIES) {
      const evict = rates.keys().next().value;
      if (evict === undefined) throw new AuthError("登录服务繁忙，请稍后再试", 429, "login_busy", 2);
      rates.delete(evict);
    }
    rates.set(key, entry);
  }
  entry.count += 1;
  if (entry.count > LOGIN_RATE_MAX_ATTEMPTS) {
    rates.delete(key);
    cooldowns.set(key, now + LOGIN_RATE_BLOCK_MS);
    throw new AuthError("登录请求过于频繁，请稍后再试", 429, "login_rate_limited", LOGIN_RATE_BLOCK_MS / 1000);
  }
}

function trustedOrigins(request: Request) {
  const origins = new Set<string>();
  const url = new URL(request.url);
  origins.add(url.origin);
  // Forwarded host/protocol headers are not an authorization boundary: a
  // misconfigured proxy may pass attacker-supplied values through. Production
  // proxy origins should be listed explicitly in AUTH_TRUSTED_ORIGINS.
  for (const configured of (getRuntimeEnv().AUTH_TRUSTED_ORIGINS ?? "").split(",")) {
    try {
      if (configured.trim()) origins.add(new URL(configured.trim()).origin);
    } catch {
      // Invalid configured entries are ignored; an origin must still match a valid entry.
    }
  }
  return origins;
}

function cookieSecure() {
  if (isLocalDesktopRuntime()) return false;
  if (getRuntimeEnv().APP_ENV === "production") return true;
  const override = getRuntimeEnv().AUTH_COOKIE_SECURE?.trim().toLocaleLowerCase();
  if (override === "true" || override === "1") return true;
  if (override === "false" || override === "0") return false;
  return false;
}

function sessionTtlMilliseconds(remember: boolean) {
  const env = getRuntimeEnv();
  const value = remember
    ? boundedNumber(env.AUTH_REMEMBER_TTL_DAYS, 7, 1, 30) * 24
    : boundedNumber(env.AUTH_SESSION_TTL_HOURS, 12, 1, 72);
  return value * 60 * 60 * 1000;
}

function boundedNumber(value: string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

async function pruneSessions(db: PostgresDatabase) {
  await db.prepare(`DELETE FROM sessions WHERE expires_at<CURRENT_TIMESTAMP-INTERVAL '7 days'
    OR revoked_at<CURRENT_TIMESTAMP-INTERVAL '7 days'`).run();
}
