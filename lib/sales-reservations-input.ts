import { AuthError } from "./auth";
import { SALES_RESERVATION_STATUSES, type SalesReservationStatus, type SalesReservationsQuery } from "./sales-reservations-types";

const filterKeys = ["q", "orderId", "orderItemId", "warehouseId", "productId", "status"];
const invalid = (message: string): never => { throw new AuthError(message, 400, "sales_reservations_query_invalid"); };
function identifier(value: string | null, label: string): number {
  if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 2_147_483_647) return invalid(`${label}无效`);
  return Number(value);
}
export function parseSalesReservationsQuery(params: URLSearchParams): SalesReservationsQuery {
  const allowed = new Set(["companyId", "id", "section", "page", "pageSize", ...filterKeys]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) invalid("预占查询包含不支持或重复的参数");
  const companyId = identifier(params.get("companyId"), "公司"), id = params.has("id") ? identifier(params.get("id"), "预占记录") : null;
  const section = params.has("section") ? params.get("section") : "";
  if (section !== "" && section !== "events") invalid("预占详情区段无效");
  if (params.has("section") && (!id || section !== "events")) invalid("事件分页必须指定预占记录和 events 区段");
  if (id && [...params.keys()].some(key => !["companyId", "id", ...(section === "events" ? ["section", "page", "pageSize"] : [])].includes(key))) invalid("预占详情不能混用列表筛选或分页参数");
  const rawQ = params.get("q") ?? "";
  if (rawQ.length > 120 || /[\u0000-\u001f\u007f]/.test(rawQ)) invalid("搜索内容不能超过120字或包含控制字符");
  const status = params.get("status") ?? "";
  if (status !== "" && !SALES_RESERVATION_STATUSES.includes(status as SalesReservationStatus)) invalid("预占状态筛选无效");
  const page = params.has("page") ? identifier(params.get("page"), "页码") : 1;
  const pageSize = params.has("pageSize") ? identifier(params.get("pageSize"), "每页条数") : 20;
  if (page > 1_000_000 || ![20, 50, 100].includes(pageSize)) invalid("页码或每页条数无效");
  return { companyId, id, section: section as "" | "events", page, pageSize, filters: {
    q: rawQ.trim(), status: status as "" | SalesReservationStatus,
    orderId: params.has("orderId") ? identifier(params.get("orderId"), "销售订单") : null,
    orderItemId: params.has("orderItemId") ? identifier(params.get("orderItemId"), "订单商品行") : null,
    warehouseId: params.has("warehouseId") ? identifier(params.get("warehouseId"), "仓库") : null,
    productId: params.has("productId") ? identifier(params.get("productId"), "商品") : null,
  } };
}
export function salesReservationLike(value: string) { return `%${value.replace(/[\\%_]/g, character => `\\${character}`)}%`; }
