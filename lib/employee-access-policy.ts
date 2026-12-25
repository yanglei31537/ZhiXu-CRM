// Department membership never grants permissions; only explicit role assignment does.
export type EmployeeAccessPolicy = { template: "custom"; customRoleId: number; permissions: string[] };
export function parseEmployeeAccessPolicy(value: unknown, allowed: readonly string[]): EmployeeAccessPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("请选择部门和岗位权限");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(key => !["template", "customRoleId", "permissions"].includes(key))) throw new Error("权限配置包含未知字段");
  if (row.template !== "custom" || !Number.isSafeInteger(row.customRoleId) || Number(row.customRoleId) <= 0) throw new Error("自定义权限方案无效");
  if (!Array.isArray(row.permissions) || row.permissions.length > allowed.length || row.permissions.some(p => typeof p !== "string" || !allowed.includes(p))) throw new Error("存在无效的操作权限");
  const permissions = [...new Set(row.permissions as string[])];
  // Control-plane rights remain explicit owner/admin roles, never job levels.
  if (permissions.some(p => ["members.manage", "company.manage", "services.write", "settings.write", "maintenance.execute"].includes(p))) throw new Error("账号、企业和系统配置权限须在公司成员中分配管理员角色，不能通过岗位模板授予");
  if (!permissions.includes("company.read")) throw new Error("请保留公司入口权限");
  return { template: "custom", customRoleId: Number(row.customRoleId), permissions };
}

// These are editable starting points, never implicit grants. Saving still goes
// through the company's department/role editor and assigning a role is separate.
const salesEntry = [
  "company.read", "crm.read", "quotations.read", "customers.read", "products.read",
  "orders.read", "orders.write", "custom_fields.read", "inventory.read", "intake.create",
];
export const SALES_ROLE_STARTERS: readonly { key: string; label: string; permissions: readonly string[] }[] = [
  { key: "starter-sales", label: "销售开单 · 档案只读", permissions: salesEntry },
  { key: "starter-follow", label: "客户跟进 · 可维护客户", permissions: [...salesEntry, "customers.write"] },
];

export const PERMISSION_GROUP_LABELS: Record<string, string> = {
  email: "客户邮件", company: "公司入口", members: "成员", crm: "客户关系", quotations: "报价", customers: "客户档案", orders: "销售订单", payments: "收付款", finance: "财务", warehouse: "仓库作业", products: "商品", suppliers: "供应商", departments: "部门", employees: "员工档案", inventory: "库存", migrations: "数据迁移", custom_fields: "自定义字段", records: "历史更正", intake: "智能采集", reviews: "单据审核", invoices: "开票", reports: "报表", settings: "系统设置", services: "外部服务", audit: "操作审计", maintenance: "运维",
};
export const PERMISSION_ACTION_LABELS: Record<string, string> = { send: "用公司邮箱发送", read: "查看", write: "新增 / 编辑", manage: "管理", correct: "更正", import: "导入", adjust: "调整", approve: "审核", create: "创建", analyze: "AI 分析", commit: "正式入库", request: "申请", issue: "开具", export: "导出", run: "运行检查", execute: "执行维护" };
