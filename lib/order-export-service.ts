import type { ensureDatabase } from "../db/runtime";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { csvCell } from "./csv";
import { assertOnlyKeys, positiveInteger, safeAuditJson } from "./enterprise-api-security";
import { getOrderList, parseOrderListQuery } from "./order-list-service";

const filterKeys = ["q", "status", "pending_invoice", "includeCancelled", "dateFrom", "dateTo", "customerGroupId", "customerId", "orgUnitId"] as const;
export function parseOrderExport(payload: Record<string, unknown>) {
  assertOnlyKeys(payload, ["companyId", ...filterKeys]);
  const companyId = positiveInteger(payload.companyId, "公司"), params = new URLSearchParams({ companyId: String(companyId) });
  for (const key of filterKeys) {
    const value = payload[key];
    if (value == null || value === "") continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") throw new AuthError("导出筛选值无效", 400, "invalid_order_filter");
    params.set(key, typeof value === "boolean" ? value ? "1" : "0" : String(value));
  }
  parseOrderListQuery(params);
  return { companyId, params };
}

export async function exportOrders(db: Awaited<ReturnType<typeof ensureDatabase>>, companyId: number, params: URLSearchParams, actor: { id: number; displayName: string }) {
  const result = await getOrderList(db, companyId, params, { exportAll: true });
  const columns = ["业务日期", "系统订单号", "客户采购单号", "客户集团", "采购主体", "采购部门", "订单状态", "开票状态", "回款状态", "未税金额", "税额", "含税金额"];
  const orderStatuses: Record<string, string> = { pending_review: "待审核", stored: "已确认", completed: "已完成", cancelled: "已取消", exception: "异常" };
  const invoiceStatuses: Record<string, string> = { pending: "待开票", requested: "开票中", issued: "已开票", not_required: "无需开票", red_flushed: "已红冲" };
  const paymentStatuses: Record<string, string> = { unpaid: "未收款", partial: "部分收款", paid: "已收款" };
  const chunks = [`\uFEFF${columns.map(csvCell).join(",")}\r\n`];
  let bytes = Buffer.byteLength(chunks[0], "utf8");
  for (const item of result.orders) {
    const row = item as Record<string, unknown>;
    const cells = [row.order_date, row.order_number, row.customer_order_number, row.group_name, row.entity_name, row.org_unit_path,
      orderStatuses[String(row.status)] ?? row.status, invoiceStatuses[String(row.invoice_status)] ?? row.invoice_status, paymentStatuses[String(row.payment_status)] ?? row.payment_status,
      row.amount_excluding_tax, row.tax_amount, row.amount_including_tax];
    const line = `${cells.map(value => csvCell(String(value ?? ""))).join(",")}\r\n`;
    bytes += Buffer.byteLength(line, "utf8");
    if (bytes > 8 * 1024 * 1024) throw new AuthError("导出内容超过8MB，请缩小筛选范围", 409, "order_export_limit");
    chunks.push(line);
  }
  await db.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'export','order','filtered-list',?)")
    .bind(companyId, actor.id, actor.displayName, safeAuditJson({ filters: Object.fromEntries(params.entries()), orderCount: result.orders.length, format: "csv", rowScope: "one_row_per_order", sort: "order_date_desc,id_desc", byteCount: bytes })).run();
  return { csv: chunks.join(""), filename: `订单筛选结果-${businessToday()}.csv`, rowCount: result.orders.length };
}
