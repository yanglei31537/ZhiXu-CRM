import { AuthError } from "./auth";
import { isStrictCalendarDate } from "./business-date";
import type { PurchaseReceiptReturnState } from "./purchase-receipts-types";

export type PurchaseReceiptsQuery = {
  companyId: number; id: number | null; section: "detail" | "returns" | "bills";
  page: number; pageSize: number; q: string; dateFrom: string; dateTo: string;
  supplierId: number | null; warehouseId: number | null; purchaseOrderId: number | null;
  returnState: PurchaseReceiptReturnState | ""; supplierQuery: string; warehouseQuery: string; optionsOnly: boolean;
};
const keys = new Set(["companyId", "id", "section", "page", "pageSize", "q", "dateFrom", "dateTo", "supplierId", "warehouseId", "purchaseOrderId", "returnState", "supplierQuery", "warehouseQuery", "optionsOnly"]);
function bad(message: string): never { throw new AuthError(message, 400, "invalid_purchase_receipt_query"); }
function integer(value: string | null, name: string, max = 2_147_483_647) {
  if (value === null || !/^[1-9]\d*$/.test(value)) bad(`${name}必须是正整数`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result > max) bad(`${name}超出允许范围`);
  return result;
}
function text(params: URLSearchParams, name: string) {
  const value = (params.get(name) ?? "").trim();
  if (value.length > 120 || /[\u0000-\u001f\u007f]/.test(value)) bad(`${name}搜索词过长或含无效字符`);
  return value;
}
export function purchaseReceiptLike(value: string) { return `%${value.replace(/[\\%_]/g, "\\$&")}%`; }
export function parsePurchaseReceiptsQuery(params: URLSearchParams): PurchaseReceiptsQuery {
  for (const key of params.keys()) {
    if (!keys.has(key)) bad(`不支持查询参数：${key}`);
    if (params.getAll(key).length !== 1) bad(`查询参数不可重复：${key}`);
  }
  const companyId = integer(params.get("companyId"), "公司");
  const id = params.has("id") ? integer(params.get("id"), "收货单") : null;
  const page = params.has("page") ? integer(params.get("page"), "页码", 1_000_000) : 1;
  const pageSize = params.has("pageSize") ? integer(params.get("pageSize"), "每页条数", 100) : 20;
  const section = params.get("section") ?? "detail";
  if (!["detail", "returns", "bills"].includes(section) || (params.has("section") && !id)) bad("关联区段必须指定收货单");
  const dateFrom = params.get("dateFrom") ?? "", dateTo = params.get("dateTo") ?? "";
  for (const [key, value] of [["dateFrom", dateFrom], ["dateTo", dateTo]]) if (params.has(key) && !isStrictCalendarDate(value)) bad("收货日期必须为有效的 YYYY-MM-DD 日期");
  if (dateFrom && dateTo && dateFrom > dateTo) bad("开始日期不能晚于结束日期");
  const returnState = params.get("returnState") ?? "";
  if (params.has("returnState") && !["none", "partial", "full"].includes(returnState)) bad("退货状态无效");
  const optionsOnly = params.get("optionsOnly") === "1";
  if (params.has("optionsOnly") && !optionsOnly) bad("optionsOnly仅接受1");
  if (id && ["q", "dateFrom", "dateTo", "supplierId", "warehouseId", "purchaseOrderId", "returnState", "supplierQuery", "warehouseQuery", "optionsOnly"].some(key => params.has(key))) bad("收货详情不能同时使用列表筛选条件");
  if (id && section === "detail" && (params.has("page") || params.has("pageSize"))) bad("明细详情不接受关联区段分页参数");
  if (optionsOnly && ["page", "pageSize", "q", "dateFrom", "dateTo", "purchaseOrderId", "returnState", "section"].some(key => params.has(key))) bad("选项搜索不能同时使用收货列表筛选");
  return { companyId, id, section: section as PurchaseReceiptsQuery["section"], page, pageSize,
    q: text(params, "q"), dateFrom, dateTo,
    supplierId: params.has("supplierId") ? integer(params.get("supplierId"), "供应商") : null,
    warehouseId: params.has("warehouseId") ? integer(params.get("warehouseId"), "仓库") : null,
    purchaseOrderId: params.has("purchaseOrderId") ? integer(params.get("purchaseOrderId"), "采购单") : null,
    returnState: returnState as PurchaseReceiptsQuery["returnState"], supplierQuery: text(params, "supplierQuery"), warehouseQuery: text(params, "warehouseQuery"), optionsOnly };
}
