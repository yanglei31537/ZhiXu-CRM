import { AuthError } from "./auth";
import { isStrictCalendarDate } from "./business-date";
import type { SettlementBillAgingBucket, SettlementBillsFilters } from "./settlement-bills-types";

export const SETTLEMENT_AGING_BUCKETS: readonly SettlementBillAgingBucket[] = ["not_due", "overdue_1_30", "overdue_31_60", "overdue_61_90", "overdue_91_plus", "no_due_date"];
export type SettlementBillsQuery = { companyId: number; id: number | null; section: "" | "credits"; page: number; pageSize: number; filters: SettlementBillsFilters };
const filterKeys = ["q", "direction", "status", "customerId", "supplierId", "sourceType", "sourceId", "dateFrom", "dateTo", "agingBucket"];
const allowed = new Set(["companyId", "id", "section", "page", "pageSize", ...filterKeys]);
function invalid(message: string): never { throw new AuthError(message, 400, "settlement_bills_query_invalid"); }
function integer(raw: string | null, label: string, max = 2_147_483_647) {
  if (raw === null || !/^[1-9]\d*$/.test(raw)) invalid(`${label}必须是正整数`);
  const result = Number(raw);
  if (!Number.isSafeInteger(result) || result > max) invalid(`${label}超出允许范围`);
  return result;
}
function enumeration<T extends string>(params: URLSearchParams, key: string, values: readonly T[]): T | "" {
  if (!params.has(key)) return "";
  const value = params.get(key)!;
  if (!values.includes(value as T)) invalid(`${key}筛选值无效`);
  return value as T;
}
export function settlementBillLike(value: string) { return `%${value.replace(/[\\%_]/g, "\\$&")}%`; }
export function parseSettlementBillsQuery(params: URLSearchParams): SettlementBillsQuery {
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) invalid("账单查询包含不支持或重复的参数");
  const companyId = integer(params.get("companyId"), "公司");
  const id = params.has("id") ? integer(params.get("id"), "账单") : null;
  const section = enumeration(params, "section", ["credits"] as const);
  if (section && !id) invalid("退货抵扣分页必须指定账单");
  if (id && filterKeys.some(key => params.has(key))) invalid("账单详情不能混用列表筛选");
  if (id && !section && (params.has("page") || params.has("pageSize"))) invalid("账单单头没有分页，请指定抵扣记录分页或使用收付款记录接口");
  const page = params.has("page") ? integer(params.get("page"), "页码", 1_000_000) : 1;
  const pageSize = params.has("pageSize") ? integer(params.get("pageSize"), "每页条数", 100) : 20;
  const rawQ = params.get("q") ?? "";
  if (rawQ.length > 120 || /[\u0000-\u001f\u007f]/.test(rawQ)) invalid("搜索词过长或含无效字符");
  let direction = enumeration(params, "direction", ["receivable", "payable"] as const);
  const status = enumeration(params, "status", ["open", "partial", "settled", "refund_due", "cancelled"] as const);
  const sourceType = enumeration(params, "sourceType", ["sales_order", "purchase_receipt", "module_record"] as const);
  const customerId = params.has("customerId") ? integer(params.get("customerId"), "客户") : null;
  const supplierId = params.has("supplierId") ? integer(params.get("supplierId"), "供应商") : null;
  const sourceId = params.has("sourceId") ? integer(params.get("sourceId"), "来源单据") : null;
  if (sourceId && !sourceType) invalid("来源单据编号必须同时指定来源类型");
  if (sourceType === "module_record" && (customerId || supplierId)) invalid("自定义功能的往来记录没有绑定客户或供应商编号");
  if (customerId && supplierId) invalid("不能同时筛选客户和供应商");
  if (customerId && (direction === "payable" || sourceType === "purchase_receipt")) invalid("客户筛选仅适用于销售应收");
  if (supplierId && (direction === "receivable" || sourceType === "sales_order")) invalid("供应商筛选仅适用于采购应付");
  if ((direction === "payable" && sourceType === "sales_order") || (direction === "receivable" && sourceType === "purchase_receipt")) invalid("往来方向与来源类型不一致");
  if (customerId) direction = "receivable";
  if (supplierId) direction = "payable";
  const dateFrom = params.get("dateFrom") ?? "", dateTo = params.get("dateTo") ?? "";
  for (const key of ["dateFrom", "dateTo"]) if (params.has(key) && !isStrictCalendarDate(params.get(key))) invalid("账单确认日期必须为有效的YYYY-MM-DD日期");
  if (dateFrom && dateTo && dateFrom > dateTo) invalid("开始日期不能晚于结束日期");
  const agingBucket = enumeration(params, "agingBucket", SETTLEMENT_AGING_BUCKETS);
  if (agingBucket && ["settled", "refund_due", "cancelled"].includes(status)) invalid("账龄只适用于有正数未结金额的账单");
  return { companyId, id, section, page, pageSize, filters: { q: rawQ.trim(), direction, status, customerId, supplierId, sourceType, sourceId, dateFrom, dateTo, agingBucket } };
}
