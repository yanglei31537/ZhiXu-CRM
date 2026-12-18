import { ensureDatabase, jsonError } from "../../../../../../db/runtime";
import { requireCompanyPermission, requireUser } from "../../../../../../lib/auth";
import { loadOrderItemHistory } from "../../../../../../lib/order-item-history";

export async function GET(request: Request, context: { params: Promise<{ id: string; auditId: string }> }) {
  try {
    const raw = await context.params, orderId = Number(raw.id), auditId = Number(raw.auditId);
    if (!/^[1-9]\d*$/.test(raw.id) || !/^[1-9]\d*$/.test(raw.auditId) || !Number.isSafeInteger(orderId) || !Number.isSafeInteger(auditId)) return Response.json({ error: "订单或历史编号无效" }, { status: 400 });
    await requireUser(request);
    const db = await ensureDatabase();
    const order = await db.prepare("SELECT company_id FROM orders WHERE id=?").bind(orderId).first<{ company_id: number }>();
    if (!order) return Response.json({ error: "订单不存在" }, { status: 404 });
    const companyId = Number(order.company_id);
    await requireCompanyPermission(request, companyId, "orders.read");
    await requireCompanyPermission(request, companyId, "audit.read");
    const result = await loadOrderItemHistory(db, companyId, orderId, auditId, new URL(request.url).searchParams);
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return jsonError(error); }
}
