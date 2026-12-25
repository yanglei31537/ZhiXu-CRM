// This module is shared with the client. Keep server storage and AI dependencies out.
export const entities = {
  customer_group: "客户组", customer: "客户", product: "商品", order: "订单头", order_item: "订单明细",
};
export type Entity = keyof typeof entities;
export const phases = { customer_group: "客户组", customer: "客户", product: "商品", orders: "历史订单" };
export type Phase = keyof typeof phases;
export const states = {
  mapping: "核对字段", validating: "分批校验", blocked: "待修正", review: "待审批", approved: "已审批，待写入", complete: "已完成", cancelled: "已终止",
};
export const dates = {
  ymd: "年/月/日（含 ISO、年月日）", dmy: "日/月/年", mdy: "月/日/年", excel: "工作簿日期 / Excel 序号",
};
export const orderStatuses = {
  status: { stored: "已入库", completed: "已完成", pending_review: "待审核", cancelled: "已取消", exception: "异常" },
  invoiceStatus: { pending: "待开票", issued: "已开票", cancelled: "已作废" },
  paymentStatus: { unpaid: "未回款", partial: "部分回款", paid: "已回款" },
};
export type StatusRule = { field: keyof typeof orderStatuses; source: string; target: string };
export const fields: Record<string, string> = {
  code: "编码", name: "名称", groupCode: "客户组编码", taxNumber: "税号", invoiceAddress: "开票地址",
  bankName: "开户行", bankAccount: "银行账号", phone: "电话", status: "状态", categoryCode: "分类编码",
  brandCode: "品牌编码", supplierCode: "供应商编码", specification: "规格", unit: "单位", barcode: "条码",
  taxRate: "税率", externalOrderKey: "来源订单键", orderNumber: "原单号", customerCode: "客户编码",
  departmentCode: "部门编码", customerOrderNumber: "客户订单号", orderDate: "订单日期",
  invoiceStatus: "开票状态", paymentStatus: "回款状态", currency: "币种", priceBasis: "单价口径",
  sourceLineCount: "明细行数", amountExcludingTax: "未税金额", taxAmount: "税额", amountIncludingTax: "含税金额",
  externalLineKey: "来源明细键", lineNumber: "行号", productCode: "商品编码", productName: "商品名称",
  quantity: "数量", unitPrice: "含税单价",
};
const totals = ["amountExcludingTax", "taxAmount", "amountIncludingTax"];
const common = ["externalOrderKey", "orderNumber", "customerCode", "departmentCode", "customerOrderNumber",
  "orderDate", "status", "invoiceStatus", "paymentStatus", "currency", "priceBasis", ...totals];
export const targets: Record<Entity, string[]> = {
  customer_group: ["code", "name", "status"],
  customer: ["code", "name", "groupCode", "taxNumber", "invoiceAddress", "bankName", "bankAccount", "phone", "status"],
  product: ["code", "name", "unit", "categoryCode", "brandCode", "supplierCode", "specification", "barcode", "taxRate", "status"],
  order: [...common, "sourceLineCount"],
  order_item: [...common, "externalLineKey", "lineNumber", "productCode", "productName", "specification", "unit", "quantity", "unitPrice", "taxRate"],
};
export const requiredFields: Record<Entity, string[]> = {
  customer_group: ["code", "name"], customer: ["code", "name", "groupCode"], product: ["code", "name", "unit"],
  order: ["orderDate", ...totals], order_item: ["productName", "unit", "quantity", "unitPrice", "taxRate", ...totals],
};
const aliases: Record<string, string[]> = {
  customer_group: ["客户组", "客户集团", "客户公司"], customer: ["客户", "客户档案", "采购主体"],
  product: ["商品", "产品", "货品"], order: ["订单头", "销售订单头", "主表"], order_item: ["订单明细", "销售明细", "订单行", "明细"],
};
export function suggestEntity(sheet: string, headers: string[]): Entity | "" {
  const byName = (Object.keys(entities) as Entity[]).find(entity => aliases[entity].includes(sheet) || sheet === entity);
  if (byName) return byName;
  if (headers.includes("商品名称") && headers.includes("数量") && headers.includes("含税单价")) return "order_item";
  if (headers.includes("客户名称") && headers.includes("客户组编码")) return "customer";
  if (headers.includes("商品编码") && headers.includes("商品名称") && !headers.includes("数量")) return "product";
  return "";
}
export function suggestField(entity: Entity | "", header: string) {
  if (!entity) return "";
  if (entity === "customer_group" || entity === "customer" || entity === "product") {
    if (header === entities[entity] + "编码") return "code";
    if (header === entities[entity] + "名称") return "name";
  }
  return targets[entity].find(field => header === field || header === fields[field]) || "";
}
export type SheetRule = { key: string; entity: Entity | ""; mapping: Record<string, string>; date: keyof typeof dates | "" };
export type Config = {
  rules: SheetRule[]; statuses: StatusRule[]; relation: "joined" | "flat" | ""; priceBasis: "tax_inclusive" | ""; currency: "CNY" | ""; reuseLinked: boolean;
};
export type SourceSheet = {
  name: string; headers: string[]; count: number; key: string; file: number; excelDateSystem?: "1900" | "1904";
};
export const originalLine = "__zhixu_source_line";
export type CsvKind = Exclude<Entity, "order">;
export type CsvSegment = {
  name: string; part: number; parts: number; rows: number; total: number; entity: CsvKind;
  identity: string; grossField: string; gross: string; groups: number;
};
export type Manifest = {
  sheets: SourceSheet[]; files: { name: string; hash: string; documentId: string; size: number }[]; warnings: string[]; count: number;
  segment?: CsvSegment;
};
export type Report = {
  issues: string[]; issueCount: number; digest?: string; reused?: number; orders?: number; lines?: number; outputs?: number;
  amountIncludingTax?: string; taxAmount?: string; amountExcludingTax?: string; splits?: string[]; ids?: number[];
};
export type Batch = { sequence: number; phase: Phase; rowCount: number; state: "pending" | "ready" | "blocked" | "committed"; report: Report; projectId?: string };
export type Summary = { id: string; provider: string; version: string; revision: number; count: number; phase: Phase | ""; state: keyof typeof states; updated: string; segment?: CsvSegment };
export type Job = Summary & { manifest: Manifest; config: Config; changes: string[][]; previousRevision: number; batches: Batch[]; approvedBy: number | null };
export type Template = { provider: string; version: string; revision: number };
export type MigrationIndex = { templates: Template[]; jobs: Summary[] };
