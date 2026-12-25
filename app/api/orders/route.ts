import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin, requireUser } from "../../../lib/auth";
import { getOrderList } from "../../../lib/order-list-service";
import { readBoundedJsonRequest } from "../../../lib/bounded-json-request";
import { prepareEvidence, saveEvidence } from "../../../lib/order-evidence";
import { noStore } from "../../../lib/enterprise-api-security";
import { commitPreparedSalesOrder, OrderCreateError, prepareSalesOrder } from "../../../lib/order-create";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = Number(params.get("companyId"));
    if (!/^[1-9]\d*$/.test(params.get("companyId") ?? "") || !Number.isSafeInteger(companyId)) return Response.json({ error: "请选择有效的公司" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "orders.read");
    return noStore(Response.json(await getOrderList(await ensureDatabase(), companyId, params)));
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const caller = await requireUser(request);
    const payload = await readBoundedJsonRequest(request, 20 * 1024 * 1024) as Record<string, unknown>;
    const order = prepareSalesOrder(payload, caller.user.id);
    const { companyId } = order;
    const auth = await requireCompanyPermission(request, companyId, "orders.write");
    if (auth.user.id !== caller.user.id) throw new AuthError("当前账号已变化，请重新登录", 403, "account_changed");
    const db = await ensureDatabase();
    const evidence = await prepareEvidence(payload.evidence);
    const result = await db.transaction(async transaction => {
      const receipt = await commitPreparedSalesOrder(transaction, order);
      if (!receipt.replayed && evidence.length) await saveEvidence(transaction, companyId, receipt.order.id, evidence);
      return receipt;
    });
    return noStore(Response.json(result, { status: result.replayed ? 200 : 201 }));
  } catch (error) {
    if (error instanceof OrderCreateError) return Response.json({ error: error.message }, { status: error.status });
    if (error instanceof RangeError) return Response.json({ error: error.message }, { status: 400 });
    if (isUniqueViolation(error)) return Response.json({ error: "相同客户订单号、部门、日期和税率的订单已存在，或系统订单编号重复" }, { status: 409 });
    return jsonError(error);
  }
}

function isUniqueViolation(error: unknown) { return (error as { code?: unknown })?.code === "23505"; }
