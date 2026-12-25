import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission } from "../../../../lib/auth";
import { noStore, positiveInteger } from "../../../../lib/enterprise-api-security";
import { listAutomationSuggestions } from "../../../../lib/growth-automation";
import { getPoolReminders } from "../../../../lib/lead-pool-read";
import { canUseTool } from "../../../../lib/growth-navigation";

export async function GET(request: Request) {
  try {
    const companyId = positiveInteger(new URL(request.url).searchParams.get("companyId"), "公司");
    const auth = await requireCompanyPermission(request, companyId, "company.read");
    if (!canUseTool("automation", auth.permissions)) throw new AuthError("当前岗位无权查看经营提醒", 403, "permission_denied");
    const db = await ensureDatabase();
    const showTrial = process.env.ZHIXU_LOCAL_TRIAL === "1" && auth.user.globalRole === "platform_admin" &&
      auth.membership.role === "owner" && ["crm.read","customers.read","quotations.read","orders.read"].every(k => (auth.permissions as readonly string[]).includes(k));
    const decisions=canUseTool("decision",auth.permissions);
    const [items, pool, trial, review] = await Promise.all([
      listAutomationSuggestions(db, companyId, auth.permissions, 4, auth.user.id),
      canUseTool("pool", auth.permissions) && ["owner", "admin"].includes(auth.membership.role)
        ? getPoolReminders(db, companyId, auth.user.id) : null,
      showTrial ? import("../../../../lib/growth-demo").then(v => v.trialWalkthrough(db, companyId, auth.user.id)) : null,
      decisions ? db.prepare(`SELECT COUNT(*)::int AS count,MIN(quote_id)::int AS id FROM decision_watches
        WHERE company_id=? AND user_id=? AND state='attention'`).bind(companyId,auth.user.id).first() : null,
    ]);
    // Send only what is needed for the compact workbench, never raw SQL rows.
    return noStore(Response.json({
      items: items.slice(0, 3).map(({ title, reason, action, target, id }) => ({ title, reason, action, target, id })),
      more: items.length > 3, pool, ...(decisions ? { review } : {}), ...(trial ? { trial } : {}),
    }));
  } catch (error) { return jsonError(error); }
}
