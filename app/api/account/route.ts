import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireMutationOrigin, requireUser } from "../../../lib/auth";
import { validAccountIdentifier } from "../../../lib/account-identifier";

export async function GET(request: Request) {
  try {
    const auth = await requireUser(request);
    const db = await ensureDatabase();
    const user = await db.prepare("SELECT * FROM users WHERE id=?").bind(auth.user.id).first<Record<string, unknown>>();
    if (!user) return Response.json({ error: "账号不存在" }, { status: 404 });
    return Response.json({ account: mapUser(user), identity: "password" });
  } catch (error) { return jsonError(error); }
}

export async function PUT(request: Request) {
  try {
    requireMutationOrigin(request);
    const auth = await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    const username = String(payload.username ?? "").trim().toLocaleLowerCase();
    const displayName = String(payload.displayName ?? "").trim();
    const email = String(payload.email ?? "").trim().toLocaleLowerCase();
    const phone = String(payload.phone ?? "").trim();
    if (!validAccountIdentifier(username) || !displayName || displayName.length > 100) return Response.json({ error: "用户名需为有效邮箱或3-32位字母、数字、._-，姓名不能为空且不超过100个字符" }, { status: 400 });
    if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return Response.json({ error: "邮箱格式不正确" }, { status: 400 });
    if (phone.length > 32) return Response.json({ error: "联系电话不能超过32个字符" }, { status: 400 });
    const db = await ensureDatabase();
    const duplicate = await db.prepare(`SELECT id FROM users
      WHERE id!=? AND (lower(username)=lower(?) OR (?<>'' AND lower(COALESCE(email,''))=lower(?))) LIMIT 1`)
      .bind(auth.user.id, username, email, email).first();
    if (duplicate) return Response.json({ error: "用户名或邮箱已经被使用" }, { status: 409 });
    try {
      await db.batch([
        db.prepare("UPDATE users SET username=?,display_name=?,email=?,phone=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(username, displayName, email || null, phone || null, auth.user.id),
        db.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (NULL,?,?,?,?,?,?)").bind(auth.user.id, auth.user.displayName, "update", "account", String(auth.user.id), JSON.stringify({ username, email })),
      ]);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return Response.json({ error: "用户名或邮箱已经被使用" }, { status: 409 });
      throw error;
    }
    return Response.json({ ok: true, account: { id: auth.user.id, username, displayName, email, phone, globalRole: auth.user.globalRole } });
  } catch (error) { return jsonError(error); }
}

function mapUser(row: Record<string, unknown>) { return { id: Number(row.id), username: String(row.username), displayName: String(row.display_name), email: String(row.email ?? ""), phone: String(row.phone ?? ""), role: String(row.role), status: String(row.status), lastLoginAt: String(row.last_login_at ?? "") }; }
