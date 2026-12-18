import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../lib/auth";

export async function GET(request: Request) {
  try {
    const companyId = Number(new URL(request.url).searchParams.get("companyId"));
    if (!Number.isInteger(companyId) || companyId <= 0) return Response.json({ error: "请选择公司" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "settings.read");
    const db = await ensureDatabase();
    const settings = await db.prepare("SELECT * FROM system_settings WHERE company_id=?").bind(companyId).first<Record<string, unknown>>();
    if (!settings) return Response.json({ error: "公司设置不存在" }, { status: 404 });
    return Response.json({ settings: mapSettings(settings) });
  } catch (error) { return jsonError(error); }
}

export async function PUT(request: Request) {
  try {
    requireMutationOrigin(request);
    await requireUser(request);
    const payload = await request.json() as Record<string, unknown>;
    const companyId = Number(payload.companyId);
    const threshold = Number(payload.reviewThreshold ?? .8);
    if (!Number.isInteger(companyId) || companyId <= 0 || threshold < .5 || threshold > 1) return Response.json({ error: "设置参数无效" }, { status: 400 });
    const auth = await requireCompanyPermission(request, companyId, "settings.write");
    const db = await ensureDatabase();
    await db.batch([
      db.prepare(`UPDATE system_settings SET timezone=?,currency=?,review_threshold=?,auto_customer_match=?,duplicate_order_check=?,email_notifications=?,updated_at=CURRENT_TIMESTAMP WHERE company_id=?`).bind(
        String(payload.timezone ?? "Asia/Shanghai"), String(payload.currency ?? "CNY"), threshold, bool(payload.autoCustomerMatch), bool(payload.duplicateOrderCheck), bool(payload.emailNotifications), companyId
      ),
      db.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,'system_settings',?,?)").bind(companyId, auth.user.id, auth.user.displayName, "update", String(companyId), JSON.stringify(payload)),
    ]);
    return Response.json({ ok: true });
  } catch (error) { return jsonError(error); }
}

function bool(value: unknown) { return value ? 1 : 0; }
function mapSettings(row: Record<string, unknown>) { return { companyId: Number(row.company_id), timezone: String(row.timezone), currency: String(row.currency), reviewThreshold: Number(row.review_threshold), autoCustomerMatch: Boolean(row.auto_customer_match), duplicateOrderCheck: Boolean(row.duplicate_order_check), emailNotifications: Boolean(row.email_notifications) }; }
