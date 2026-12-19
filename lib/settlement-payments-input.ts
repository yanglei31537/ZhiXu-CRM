import { AuthError } from "./auth";
import { isStrictCalendarDate } from "./business-date";
import type { SettlementPaymentFilters, SettlementPaymentsQuery } from "./settlement-payments-types";

const FILTER_KEYS = ["q", "dateFrom", "dateTo", "direction", "cashDirection", "eventType", "status", "accountId", "billId", "sourceType", "sourceId"];
const invalid = (message: string, code = "settlement_payments_query_invalid"): never => { throw new AuthError(message, 400, code); };
function identifier(value: string | null, label: string): number {
  if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 2_147_483_647) return invalid(`${label}无效`);
  return Number(value);
}
function choice<T extends string>(params: URLSearchParams, key: string, allowed: readonly T[]): T | "" {
  const value = params.get(key);
  if (value == null || value === "") return "";
  if (!allowed.includes(value as T)) return invalid("收付款筛选值无效");
  return value as T;
}
export function parseSettlementPaymentsQuery(params: URLSearchParams, exporting = false): SettlementPaymentsQuery {
  const keys = new Set(["companyId", ...FILTER_KEYS, ...(exporting ? [] : ["id", "page", "pageSize"])]);
  for (const key of params.keys()) if (!keys.has(key) || params.getAll(key).length !== 1) invalid("收付款查询包含不支持或重复的参数");
  const companyId = identifier(params.get("companyId"), "公司");
  const id = params.has("id") ? identifier(params.get("id"), "收付款记录") : null;
  if (id && [...params.keys()].some(key => !["id", "companyId"].includes(key))) invalid("单条收付款详情不能混用列表筛选");
  const rawQ = params.get("q") ?? "", q = rawQ.trim();
  if (rawQ.length > 120 || /[\u0000-\u001f\u007f]/.test(rawQ)) invalid("搜索内容不能超过120字或包含控制字符");
  const dateFrom = params.get("dateFrom") || "", dateTo = params.get("dateTo") || "";
  if ((dateFrom && !isStrictCalendarDate(dateFrom)) || (dateTo && !isStrictCalendarDate(dateTo)) || (dateFrom && dateTo && dateFrom > dateTo)) invalid("业务日期范围无效", "settlement_payments_dates_invalid");
  const filters: SettlementPaymentFilters = {
    q, dateFrom, dateTo, direction: choice(params, "direction", ["receivable", "payable"]),
    cashDirection: choice(params, "cashDirection", ["inflow", "outflow"]),
    eventType: choice(params, "eventType", ["payment", "reversal", "refund", "refund_reversal"]),
    status: choice(params, "status", ["active", "reversed"]),
    accountId: params.has("accountId") ? identifier(params.get("accountId"), "资金账户") : null,
    billId: params.has("billId") ? identifier(params.get("billId"), "往来账单") : null,
    sourceType: choice(params, "sourceType", ["sales_order", "purchase_receipt", "module_record"]),
    sourceId: params.has("sourceId") ? identifier(params.get("sourceId"), "来源单据") : null,
  };
  if (filters.sourceId && !filters.sourceType) invalid("按来源ID筛选时必须选择来源单据类型");
  const page = params.has("page") ? identifier(params.get("page"), "页码") : 1;
  const pageSize = params.has("pageSize") ? identifier(params.get("pageSize"), "每页条数") : 20;
  if (page > 1_000_000 || ![20, 50, 100].includes(pageSize)) invalid("页码或每页条数无效");
  return { companyId, id, page, pageSize, filters };
}
