import { AuthError } from "./auth";
import type { CashAccountFilters } from "./cash-accounts-types";

export type CashAccountsQuery = CashAccountFilters & { companyId: number; id: number | null; page: number; pageSize: number };
const keys = new Set(["companyId", "id", "page", "pageSize", "q", "accountType", "status"]);
function invalid(message: string): never { throw new AuthError(message, 400, "cash_accounts_query_invalid"); }
function integer(value: string | null, label: string, max = 2_147_483_647): number {
  if (value === null || !/^[1-9]\d*$/.test(value)) invalid(`${label}必须是正整数`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result > max) invalid(`${label}超出允许范围`);
  return result;
}
export function cashAccountLike(value: string) { return `%${value.replace(/[\\%_]/g, "\\$&")}%`; }
export function parseCashAccountsQuery(params: URLSearchParams): CashAccountsQuery {
  for (const key of params.keys()) if (!keys.has(key) || params.getAll(key).length !== 1) invalid("资金账户包含不支持或重复的查询参数");
  const companyId = integer(params.get("companyId"), "公司");
  const id = params.has("id") ? integer(params.get("id"), "资金账户") : null;
  if (id && ["page", "pageSize", "q", "accountType", "status"].some(key => params.has(key))) invalid("账户详情不能混用列表筛选或分页参数");
  const page = params.has("page") ? integer(params.get("page"), "页码", 1_000_000) : 1;
  const pageSize = params.has("pageSize") ? integer(params.get("pageSize"), "每页条数", 100) : 20;
  const rawQ = params.get("q") ?? "", q = rawQ.trim();
  if (rawQ.length > 120 || /[\u0000-\u001f\u007f]/.test(rawQ)) invalid("搜索词过长或包含无效字符");
  const accountType = params.get("accountType") ?? "", status = params.get("status") ?? "";
  if (params.has("accountType") && !["cash", "bank"].includes(accountType)) invalid("账户类型无效");
  if (params.has("status") && !["active", "archived"].includes(status)) invalid("账户状态无效");
  return { companyId, id, page, pageSize, q, accountType: accountType as CashAccountFilters["accountType"], status: status as CashAccountFilters["status"] };
}
