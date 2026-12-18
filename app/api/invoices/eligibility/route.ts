import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission } from "../../../../lib/auth";
import { getInvoiceBalance } from "../../../../lib/invoice-return-service";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = Number(params.get("companyId")), orderId = Number(params.get("orderId"));
    if (![companyId, orderId].every(value => Number.isSafeInteger(value) && value > 0)) return Response.json({ error: "请选择有效公司和订单" }, { status: 400 });
    await requireCompanyPermission(request, companyId, "invoices.request");
    const balance = await getInvoiceBalance(await ensureDatabase(), companyId, orderId);
    const confirmed = ["stored", "completed"].includes(balance.orderStatus);
    const historical = balance.migrationMode !== "live";
    const canRequest = !historical && balance.invoiceStatus === "pending" && confirmed && balance.amountIncludingTax !== "0.00";
    return Response.json({ balance, canRequest, message: historical ? "历史迁移订单仅保留原开票状态，不允许重复开票；未结余额在期初往来中处理" : !confirmed ? "订单尚未确认入账或已取消，请先完成订单审核" : canRequest ? "按退货后净金额申请；税额沿用原成交减已过账退货税额" : "当前订单无可申请净额，或已有开票/核对任务，请先核对状态" }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return jsonError(error, "可开票金额读取失败"); }
}
