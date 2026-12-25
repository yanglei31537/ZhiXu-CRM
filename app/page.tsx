"use client";
// 智序 CRM 官方免费源码 https://github.com/yanglei31537/ZhiXu-CRM ｜仅限免费自用，原版和改版均禁止销售或变相收费。若你曾付费购买，请保留凭证，核对该仓库的 LICENSE 与举报说明。

import { AccountAvatar, AvatarEditor } from "./components/AccountAvatar";
import {
  Activity,
  AlertCircle,
  ArrowDownLeft,
  ArrowRight,
  ArrowRightLeft,
  ArrowUpRight,
  BarChart3,
  Bell,
  Bot,
  Building2,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  ClipboardList,
  Clock3,
  Database,
  Download,
  Eye,
  EyeOff,
  Factory,
  FileSearch,
  FileText,
  Filter,
  LayoutDashboard,
  Landmark,
  LockKeyhole,
  LogIn,
  LogOut,
  Mail,
  Menu,
  PackageCheck,
  Pencil,
  Plus,
  ReceiptText,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  TrendingUp,
  UploadCloud,
  UserCircle,
  UserPlus,
  Users,
  Wallet,
  X,
  Zap,
} from "lucide-react";
import { createContext, FormEvent, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { businessToday } from "../lib/business-date";
import { canonicalFinanceSection, financeWorkspaceView, recoveredWorkspaceTarget, settlementBillWorkspace, type FinanceWorkspaceSection } from "../lib/finance-workspace-navigation";
import { consumeDesktopHomeCompany, hasDesktopWindowFlag, openDesktopBusinessWindow, readDesktopWindowContext, readDesktopWindowTarget, validateDesktopWindowTarget, type DesktopWindowTarget } from "../lib/desktop-window";
import { createScopedRefresh, readRefreshJson, refreshRows } from "../lib/scoped-refresh";
import { editableOrderItems, inspectEditableOrderItems, orderCorrectionMoney, patchEditableOrderItems, type EditableOrderItem, type EditableOrderItemPatch } from "../lib/order-correction-editor";
import { CUSTOMER_IMPORT_MAX_BYTES, CUSTOMER_IMPORT_MAX_ROWS } from "../lib/customer-import";
import { dashboardGreeting, DEFAULT_BUSINESS_TIME_ZONE, formatDashboardDate } from "../lib/dashboard-time";
import DataMigrationImportModal from "./components/DataMigrationImportModal";
import ReportSettlements from "./components/ReportSettlements";
import type { ReportSettlementsData } from "../lib/report-settlements";
import { CustomModulesPage } from "./components/CustomModules";
import type { BusinessModule, ModuleMode } from "../lib/custom-modules";
import SalesFieldReport from "./components/SalesFieldReport";
import type { FieldReport } from "../lib/report-sales-fields";
import SalesPresetPicker from "./components/SalesPresetPicker";
import type { SalesPreset } from "../lib/sales-field-rules";
import OrderFieldDetail from "./components/OrderFieldDetail";
import { OrderEvidence, ReviewSourceImage } from "./components/OrderEvidence";
import { CompanyChat } from "./components/CompanyChat";
import AuditCalendarExport from "./components/AuditCalendarExport";
import SalesOrderCreateModal from "./components/SalesOrderCreateModal";
import OrderOpeningPanel from "./components/OrderOpeningPanel";
import OrderMigrationTrace from "./components/OrderMigrationTrace";
import OrderItemChangeHistory from "./components/OrderItemChangeHistory";
import type { OrderMigrationProvenance } from "../lib/order-migration-provenance";
import MigrationWorkspace from "./components/MigrationWorkspace";
import PurchasingPage from "./components/PurchasingPage";
import PurchaseReceiptsPage from "./components/PurchaseReceiptsPage";
import SalesFulfillmentPage from "./components/SalesFulfillmentPage";
import SalesReservationsPage from "./components/SalesReservationsPage";
import WarehouseLocationsPage from "./components/WarehouseLocationsPage";
import InboxSettings from "./components/InboxSettings";
import GlobalPendingOperationRecovery from "./components/GlobalPendingOperationRecovery";
import AiAssistant from "./components/AiAssistant";
import GrowthCenter from "./components/GrowthCenter";
import GrowthPulse from "./components/GrowthPulse";
import { canUseTool, growthLink, originalLink } from "../lib/growth-navigation";
import type { GrowthProps, GrowthTarget, GrowthTool } from "../lib/growth-types";
import { AiServiceRoutingPanel, ServiceJsonImport } from "./components/AiServiceSettings";
import type { AiRouting } from "../lib/ai-service-routing";
import type { AiConfigDraft } from "../lib/service-config-input";
import { CrmPage } from "./components/CrmPage";
import SettlementsPage from "./components/SettlementsPage";
import QuotationsPage from "./components/QuotationsPage";
import ReturnsPage from "./components/ReturnsPage";
import { confirmWorkspaceNavigation } from "./components/DesktopWorkspace";
import NativeBusinessWorkspace from "./components/NativeBusinessWorkspace";
import MaintenanceCenter from "./components/MaintenanceCenter";
import ModalLayer from "./components/ModalLayer";
import { validAccountIdentifier } from "../lib/account-identifier";
import CompanyRolePicker from "./components/CompanyRolePicker";
import GuardedModalLayer, { notifyWorkspaceFormSaved } from "./components/GuardedModalLayer";
import ProductionPage from "./components/ProductionPage";
import InventoryTransfersPage from "./components/InventoryTransfersPage";
import InventoryDocumentsPage from "./components/InventoryDocumentsPage";
import InventoryOpeningPage from "./components/InventoryOpeningPage";
import WarehouseWorkbench from "./components/WarehouseWorkbench";
import WarehouseDashboard from "./components/WarehouseDashboard";
import WarehouseOperationsPage from "./components/WarehouseOperationsPage";
import InventoryStocktakesPage from "./components/InventoryStocktakesPage";
import { BusinessFields as CaptureFields, BusinessValues as CaptureValues, businessFieldPayload as capturePayload } from "./components/BusinessFields";
import OrderColumnTable from "./components/ConfigurableDataTable";
import { FieldScope } from "./components/InlineFieldSettings";
import { TablePreferenceScopeProvider } from "./components/ConfigurableDataTable";
import CustomerColumnsTable from "./components/ConfigurableDataTable";
import { FieldSetupButton as CustomerFieldSetup, FieldSetupButton } from "./components/InlineFieldSettings";
import { BusinessFields, BusinessValues, businessFieldPayload } from "./components/BusinessFields";
import CustomerFieldsEditor, { customValuesFromForm as readCustomerFields, withoutCustomInputs as customerBaseInputs, useCustomFieldDefinitions as useCustomerFields, type CustomValueField as CustomerValueField } from "./components/CustomFieldValuesEditor";
import CustomerOverviewPanel from "./components/CustomerOverviewPanel";
import type { CustomerOverviewTarget } from "../lib/customer-overview-types";
import {
  InventoryPage,
  OrganizationPage,
  ProductsPage,
} from "./components/EnterpriseModulePages";

type Section = FinanceWorkspaceSection | "growth" | "dashboard" | "intake" | "review" | "customers" | "crm" | "quotations" | "products" | "suppliers" | "purchasing" | "purchase-receipts" | "sales-fulfillment" | "sales-reservations" | "returns" | "settlements" | "organization" | "hr-departments" | "hr-employees" | "hr-permissions" | "orders" | "inventory" | "warehouse-locations" | "inventory-transfers" | "inventory-documents" | "inventory-opening" | "inventory-stocktakes" | "production" | "tax" | "migrations" | "custom-modules" | "reports" | "maintenance" | "audit" | "system" | "account";
type IconType = typeof LayoutDashboard;
type Company = { id: number; name: string; shortName: string; taxNumber: string; invoiceAddress: string; bankName: string; bankAddress: string; bankAccount: string; bankRoutingNumber: string; phone: string; status: string; revision: number };
type Permission =
  | "company.read" | "company.manage"
  | "members.read" | "members.manage"
  | "email.read" | "email.send" | "crm.read" | "quotations.read"
  | "customers.read" | "customers.write"
  | "products.read" | "products.write"
  | "suppliers.read" | "suppliers.write"
  | "departments.read" | "departments.write"
  | "employees.read" | "employees.write"
  | "orders.read" | "orders.write" | "payments.write" | "finance.read" | "finance.correct" | "warehouse.read" | "warehouse.write"
  | "inventory.read" | "inventory.write" | "inventory.adjust" | "inventory.approve"
  | "migrations.read" | "migrations.create" | "migrations.analyze" | "migrations.commit"
  | "custom_fields.read" | "custom_fields.manage"
  | "records.correct"
  | "intake.create"
  | "reviews.read" | "reviews.approve"
  | "invoices.read" | "invoices.request" | "invoices.issue"
  | "reports.read" | "reports.export"
  | "settings.read" | "settings.write"
  | "services.read" | "services.write"
  | "audit.read"
  | "maintenance.read" | "maintenance.run" | "maintenance.execute";
type AuthUser = { id: number; username: string; displayName: string; email: string; phone: string; globalRole: string; mustChangePassword: boolean };
type MembershipCompany = Company & { role: string; roleName?: string; permissions: Permission[] };
type RoleOption = { id?: number | string; key?: string; role?: string; name?: string; label?: string; description?: string; permissions?: Permission[] };
type AuthSession = { trialAvailable?: boolean; user: AuthUser; companies: MembershipCompany[]; roles: RoleOption[] };
type CompanyDraft = { name: string; shortName: string; taxNumber: string; invoiceAddress: string; bankName: string; bankAddress: string; bankAccount: string; bankRoutingNumber: string; phone: string };
type MemberRow = { id: number; userId?: number; username: string; displayName: string; email: string; phone?: string; role?: string; roleKey?: string; roleName?: string; status: string; mustChangePassword?: boolean; canResetPassword?: boolean };
type AuditLogRow = { id: number; companyId: number; companyName: string; actorUserId: number | null; actor: string; actorUsername: string; action: string; actionLabel: string; entityType: string; entityLabel: string; entityId: string; outcome: "success" | "failed" | "pending" | "cancelled"; summary: string; createdAt: string };
type AccessContextValue = { user: AuthUser; company: MembershipCompany; roles: RoleOption[]; can: (permission: Permission) => boolean; canAny: (...permissions: Permission[]) => boolean; refreshSession: () => Promise<void> };
type NotificationItem = { id: string; kind: string; title: string; detail: string; createdAt: string; section: Extract<Section, "review" | "customers" | "orders" | "tax" | "system">; tone: "red" | "amber" | "blue"; read: boolean };
type GlobalSearchResult = { type: "customer" | "order" | "customer_group" | "customer_entity" | "org_unit"; id: number; customerId?: number; customerGroupId?: number; orgUnitId?: number; title: string; subtitle: string; status: string; date?: string; amount?: number; invoiceStatus?: string };
type EntityDetailTarget = { kind: GlobalSearchResult["type"]; id: number; customerId?: number; customerGroupId?: number; orgUnitId?: number; token: number };
type CustomerImportError = { row: number; field: string; message: string };
type CustomerImportFeedback = { tone: "success" | "error"; message: string; importedCount?: number; rowCount?: number; errorCount?: number; errors?: CustomerImportError[]; errorsTruncated?: boolean };
type ProcurementEntity = { customValues?: Record<string, unknown>; id: number; code: string; name: string; taxNumber: string; isPrimary: boolean; status: string; version?: number; revision?: number; contactName?: string; contactPhone?: string; invoiceAddress?: string; invoicePhone?: string; bankName?: string; bankAccount?: string };
type CustomerOrgUnit = { customValues?: Record<string, unknown>; id: number; customerId: number; parentId: number | null; code: string; name: string; unitType: string; status: string; revision: number; sortOrder?: number; fullPath: string };
type CustomerGroup = { customValues?: Record<string, unknown>; id: number; code: string; name: string; status: string; revision: number; primaryCustomerId: number; entityCount: number; unitCount: number; orderCount: number; totalAmount: number; entities: ProcurementEntity[]; units: CustomerOrgUnit[] };
type StatementRowType = "detail" | "subtotal" | "grand_total";
type StatementExtractionRow = { rowKey: string; rowNumber: number; rowType: StatementRowType | string; customerId?: number | null; orgUnitId?: number | null; customerName?: string; taxNumber?: string; purchasingEntityName?: string; departmentName?: string; productName?: string; quantity?: number; unitPriceIncludingTax?: number; amountIncludingTax?: number; taxRate?: number; [key: string]: unknown };
type ReportBreakdownRow = { key?: string; groupId?: number; customerId?: number; orgUnitId?: number; groupName?: string; entityName?: string; unitName?: string; unitPath?: string; orderCount: number; sales: number; tax: number };
type ReportProductRow = { productCode: string; productName: string; specification: string; unit: string; orderCount: number; lineCount: number; quantity: number; sales: number; tax: number };
type ReportTotals = { orderCount: number; sales: number; tax: number; returnCount: number; returnedSales: number; returnedTax: number; netSales: number };

const emptyCompanyDraft: CompanyDraft = { name: "", shortName: "", taxNumber: "", invoiceAddress: "", bankName: "", bankAddress: "", bankAccount: "", bankRoutingNumber: "", phone: "" };

const AUTH_EXPIRED_EVENT = "zhixu-auth-expired";

async function apiFetch(input: RequestInfo | URL, init?: RequestInit) {
  const response = await fetch(input, { ...init, credentials: "include" });
  const path = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
  if (response.status === 401 && !init?.signal?.aborted && !path.startsWith("/api/auth/")) window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
  return response;
}

async function downloadReportCsv(input: { companyId: number; type: "orders" | "customers" | "products"; dateFrom: string; dateTo: string; customerGroupId?: number; customerId?: number; orgUnitId?: number; groupBy?: "group" | "entity" | "unit" }) {
  const response = await apiFetch("/api/reports/export", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
  await saveCsvResponse(response, `${input.type === "orders" ? "订单明细" : "客户经营汇总"}_${input.dateFrom}_${input.dateTo}.csv`);
}

async function saveCsvResponse(response: Response, fallbackName: string) {
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? "报表导出失败");
  }
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const encodedName = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const filename = encodedName ? decodeURIComponent(encodedName) : fallbackName;
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}

function downloadCustomerImportTemplate() {
  const header = "客户名称,统一社会信用代码,联系人,联系电话,开票地址,开票电话,开户行,银行账号\r\n";
  const objectUrl = URL.createObjectURL(new Blob(["\uFEFF", header], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = "客户档案导入模板.csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}

const AccessContext = createContext<AccessContextValue | null>(null);
function useAccess() {
  const context = useContext(AccessContext);
  if (!context) throw new Error("权限上下文尚未初始化");
  return context;
}

function roleValue(role: RoleOption) { return String(role.role ?? role.key ?? role.id ?? ""); }
function roleLabel(value: string, roles: RoleOption[]) {
  const role = roles.find(item => roleValue(item) === value);
  if (role) return String(role.label ?? role.name ?? value);
  return ({ owner: "公司所有者", admin: "公司管理员", maintainer: "系统运维员", finance: "财税专员", operator: "业务操作员", viewer: "只读成员" } as Record<string, string>)[value] ?? value ?? "公司成员";
}
function usernameProblem(value: string) {
  const username = value.trim();
  if (!username) return "请输入登录用户名";
  if (validAccountIdentifier(username)) return "";
  if (username.includes("@")) return "邮箱账号格式不正确";
  if (username.length < 3 || username.length > 32) return "用户名需为 3–32 位，或填写完整邮箱";
  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) return "用户名只能使用字母、数字和 . _ -";
  return "";
}
function displayNameProblem(value: string) {
  const displayName = value.trim();
  if (!displayName) return "请输入显示名称";
  if (displayName.length > 100) return "显示名称不能超过 100 个字符";
  return "";
}
function emailProblem(value: string, required = false) {
  const email = value.trim();
  if (!email) return required ? "请输入电子邮箱" : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "请输入正确的邮箱格式";
  return "";
}
function phoneProblem(value: string) {
  return value.trim().length > 32 ? "联系电话不能超过 32 个字符" : "";
}
const commonPasswords = new Set([
  "password123!", "password@123", "admin123456!", "admin@123456",
  "qwerty123456!", "1234567890!a", "welcome123!", "changeme123!",
]);
function passwordProblem(value: string, username = "") {
  if (!value) return "请输入密码";
  if (value.length < 12) return "密码至少需要 12 位";
  if (value.length > 128) return "密码不能超过 128 位";
  if (/\s/.test(value)) return "密码不能包含空格或其他空白字符";
  if (!/[a-z]/.test(value)) return "密码需包含小写字母";
  if (!/[A-Z]/.test(value)) return "密码需包含大写字母";
  if (!/\d/.test(value)) return "密码需包含数字";
  if (!/[^\p{L}\p{N}\s]/u.test(value)) return "密码需包含特殊字符";
  if (username.trim().length >= 3 && value.toLocaleLowerCase().includes(username.trim().toLocaleLowerCase())) return "密码不能包含用户名";
  if (commonPasswords.has(value.toLocaleLowerCase())) return "请勿使用常见弱口令";
  if (/(.)\1{3,}/u.test(value)) return "密码不能包含四个连续相同字符";
  return "";
}
type ServiceConfig = {
  id: number;
  revision: number;
  name: string;
  provider: "openai" | "alibaba_bailian" | "volcengine_ark" | "custom";
  protocol: "multipart_json" | "openai_compatible";
  baseUrl: string;
  model: string;
  maskedKey: string;
  hasApiKey: boolean;
  enabled: boolean;
  timeoutSeconds: number;
  maxRetries: number;
  status: string;
  lastTestedAt: string | null;
  lastTestStatus: string | null;
  lastTestMessage: string | null;
};
type ServiceConfigDraft = AiConfigDraft;
type EmailConfig = {
  id: number;
  companyId: number;
  revision: number;
  name: string;
  host: string;
  port: number;
  security: "tls" | "starttls";
  authMode: "none" | "password";
  username: string;
  fromName: string;
  fromEmail: string;
  replyTo: string;
  enabled: boolean;
  timeoutSeconds: number;
  lastTestedAt: string | null;
  lastTestStatus: "not_tested" | "success" | "failed";
  lastTestMessage: string;
  hasPassword: boolean;
  maskedPassword: string;
};
type EmailConfigDraft = {
  name: string;
  host: string;
  port: number;
  security: EmailConfig["security"];
  authMode: EmailConfig["authMode"];
  username: string;
  password: string;
  fromName: string;
  fromEmail: string;
  replyTo: string;
  enabled: boolean;
  timeoutSeconds: number;
};
type MaintenanceRiskLevel = "healthy" | "attention" | "degraded";
type MaintenanceFinding = { code: string; severity: "critical" | "warning" | "info"; title: string; detail: string; recommendation: string };
type MaintenanceServiceState = { id: string; name: string; state: string; detail?: string };
type MaintenancePortState = { id: string; port: number; reachable: boolean; address?: string; detail?: string };
type MaintenanceDnsState = { id: string; status: string; target?: string; detail?: string };
type MaintenanceDependencyState = { id?: string; name: string; status: string; version?: string; expectedVersion?: string; detail?: string };
type MaintenanceBroker = {
  available?: boolean;
  online?: boolean;
  installed?: boolean;
  configured?: boolean;
  code?: string;
  status?: string;
  version?: string;
  policyVersion?: string;
  lastHeartbeatAt?: string | null;
  message?: string;
};
type MaintenanceActionId = "diagnostics.export" | "dns.flush" | "stack.start" | "stack.restart";
type MaintenanceActionDescriptor = { id?: string; action?: string; label?: string; available?: boolean; reason?: string };
type MaintenanceOverview = {
  status: MaintenanceRiskLevel;
  checkedAt: string;
  host?: {
    status?: string;
    platform?: string;
    release?: string;
    architecture?: string;
    nodeVersion?: string;
    uptimeSeconds?: number;
    memory?: { totalMiB?: number; freeMiB?: number; freePercent?: number };
    dependencies?: {
      node?: { version?: string; supported?: boolean };
      powershell?: { available?: boolean; version?: string };
      disk?: { scope?: string; totalGiB?: number; freeGiB?: number; freePercent?: number; status?: string };
    };
    services?: MaintenanceServiceState[];
    ports?: MaintenancePortState[];
    dns?: MaintenanceDnsState[];
    readiness?: { status?: string; httpStatus?: number | null; latencyMs?: number | null };
  };
  runtime?: { application?: string; uptimeSeconds?: number; environment?: string; demoMode?: boolean; managedWindowsInstallation?: boolean };
  application?: { status?: string; version?: string; uptimeSeconds?: number; latencyMs?: number | null; detail?: string };
  database?: { status?: string; latencyMs?: number | null; detail?: string };
  dependencies?: { status?: string; items?: MaintenanceDependencyState[] } | MaintenanceDependencyState[];
  network?: { status?: string; ports?: MaintenancePortState[]; dns?: MaintenanceDnsState[]; detail?: string };
  services?: { status?: string; items?: MaintenanceServiceState[] } | MaintenanceServiceState[];
  broker?: MaintenanceBroker;
  assistant: { available: boolean; provider: string; model: string; policyVersion: string };
  findings: MaintenanceFinding[];
  availableActions?: Array<MaintenanceActionId | MaintenanceActionDescriptor>;
  eligibleActions?: MaintenanceActionId[];
  oneClickAction?: MaintenanceActionId | null;
};
type MaintenanceReport = { answer: string; riskLevel: MaintenanceRiskLevel; recommendations: string[]; requiresAdmin: boolean; aiUsed: false; provider: "rules"; model: string };
type MaintenanceRun = { auditId: number; runId: string; actor: string; action: string; riskLevel: MaintenanceRiskLevel; findingCount: number; aiUsed: boolean; model: string; createdAt: string };
type MaintenancePlanStatus = "prepared" | "queued" | "dispatch_failed" | "completed" | "failed" | "expired";
type MaintenanceActionPlan = {
  id: string;
  action: MaintenanceActionId;
  status: MaintenancePlanStatus;
  confirmationPhrase: string;
  expiresAt: string;
  idempotencyKey: string;
  snapshotHash?: string;
  createdAt?: string;
  updatedAt: string;
  isMine?: boolean;
};
type MaintenanceActionLoadResult = { broker: MaintenanceBroker; plans: MaintenanceActionPlan[] };

const maintenanceActionMeta: Record<MaintenanceActionId, { label: string; summary: string; impact: string; risk: "低风险" | "短时影响"; tone: "blue" | "amber" | "red" }> = {
  "diagnostics.export": { label: "导出脱敏诊断", summary: "收集固定范围的 Windows、端口和智序服务诊断信息。", impact: "只在受限维护目录生成诊断包；不包含数据库、订单附件、生产密钥或账号资料。", risk: "低风险", tone: "blue" },
  "dns.flush": { label: "刷新 DNS 缓存", summary: "清理这台服务器的本地 DNS 解析缓存。", impact: "不会修改 DNS 服务器地址；后续网络请求将重新解析域名。", risk: "低风险", tone: "amber" },
  "stack.start": { label: "启动智序服务", summary: "启动已安装且通过校验的智序应用与 HTTPS 服务。", impact: "仅操作固定的智序服务；发现维护事务、路径或签名异常时会拒绝执行。", risk: "短时影响", tone: "amber" },
  "stack.restart": { label: "重启智序服务", summary: "按固定顺序重启智序应用与 HTTPS 服务。", impact: "员工访问会短暂中断；不会恢复数据库、升级版本或修改任何业务记录。", risk: "短时影响", tone: "red" },
};

type ModuleMenuItem = Pick<BusinessModule,"id"|"name"|"group">;
type NavItem = { moduleId?: number; id: Section; label: string; icon: IconType; badge?: string };
type NavGroup = { id: string; label: string; icon: IconType; items: NavItem[] };

const navGroups: NavGroup[] = [
  { id: "workspace", label: "工作台", icon: LayoutDashboard, items: [
    { id: "dashboard", label: "工作台", icon: LayoutDashboard },
  ] },
  { id: "sales", label: "销售", icon: FileText, items: [
    { id: "growth", label: "经营中心", icon: Activity, badge: "2.1" },
    { id: "crm", label: "客户跟进与商机", icon: Users },
    { id: "quotations", label: "销售报价", icon: FileText },
    { id: "intake", label: "智能采集", icon: Sparkles },
    { id: "review", label: "审核中心", icon: ClipboardCheck },
    { id: "orders", label: "订单管理", icon: FileText },
    { id: "sales-reservations", label: "销售库存预占", icon: ClipboardCheck },
    { id: "sales-fulfillment", label: "销售发货", icon: PackageCheck },
  ] },
  { id: "purchase", label: "采购", icon: PackageCheck, items: [
    { id: "purchasing", label: "采购订单与收货", icon: FileText },
    { id: "purchase-receipts", label: "采购收货", icon: PackageCheck },
    { id: "suppliers", label: "供应商档案", icon: Building2 },
  ] },
  { id: "inventory", label: "仓储", icon: Database, items: [
    { id: "inventory", label: "库存管理", icon: Database },
    { id: "warehouse-locations", label: "仓储位置档案", icon: Building2 },
    { id: "inventory-opening", label: "库存期初", icon: ClipboardCheck },
    { id: "inventory-stocktakes", label: "仓库盘点", icon: ClipboardList },
    { id: "inventory-transfers", label: "仓库调拨", icon: ArrowRightLeft },
    { id: "inventory-documents", label: "库存单据与流水", icon: FileSearch },
    { id: "returns", label: "销售与采购退货", icon: PackageCheck },
  ] },
  { id: "finance", label: "财务", icon: ReceiptText, items: [
    { id: "settlement-receivables", label: "应收账款", icon: ArrowDownLeft },
    { id: "settlement-payables", label: "应付账款", icon: ArrowUpRight },
    { id: "settlement-payments", label: "收付款记录", icon: Wallet },
    { id: "cash-accounts", label: "资金账户", icon: Landmark },
    { id: "cash-ledger", label: "资金流水", icon: FileSearch },
    { id: "tax", label: "税务与开票", icon: ReceiptText },
    { id: "reports", label: "经营报表", icon: BarChart3 },
  ] },
  { id: "production", label: "生产", icon: Factory, items: [
    { id: "production", label: "BOM 与生产工单", icon: Factory },
  ] },
  { id: "master-data", label: "基础资料", icon: Users, items: [
    { id: "customers", label: "客户档案", icon: Users },
    { id: "products", label: "商品资料", icon: PackageCheck },
  ] },
  { id: "hr", label: "人事", icon: Users, items: [
    { id: "hr-departments", label: "部门档案", icon: Building2 },
    { id: "hr-employees", label: "员工档案", icon: Users },
    { id: "hr-permissions", label: "权限待确认", icon: ShieldCheck },
  ] },
  { id: "data", label: "数据中心", icon: BarChart3, items: [
    { id: "migrations", label: "数据迁移", icon: UploadCloud },
    { id: "custom-modules", label: "自定义功能", icon: ClipboardList },
    { id: "audit", label: "操作日记", icon: Activity },
  ] },
  { id: "system", label: "系统", icon: Settings, items: [
    { id: "maintenance", label: "系统维护", icon: PackageCheck },
    { id: "system", label: "系统设置", icon: Settings },
  ] },
];
const navItems = navGroups.flatMap(group => group.items);

function navigationDomainForSection(section: Section) {
  if (section === "account") return "account";
  if (section === "organization") return "hr"; // Existing bookmarks remain valid.
  return navGroups.find(group => group.items.some(item => item.id === section))?.id ?? "workspace";
}

type WorkbenchDomain = string;
type WorkbenchShortcut = { moduleId?: number; id: string; section: Section; label: string; domain: WorkbenchDomain; kind: string; icon: IconType; tone: "blue" | "teal" | "violet" | "amber" };

const workbenchDomainOrder: WorkbenchDomain[] = navGroups.filter(group => group.id !== "workspace").map(group => group.label);
// One registry drives the primary navigation, secondary windows and workbench.
// Adding a real module must not leave a stale, hidden shortcut catalogue behind.
const workbenchShortcutCatalog: WorkbenchShortcut[] = navGroups.filter(group => group.id !== "workspace").flatMap((group, index) =>
  group.items.map(item => ({ id: item.id, section: item.id, label: item.label, domain: group.label,
    kind: "独立工作窗口", icon: item.icon, tone: (["blue", "teal", "violet", "amber"] as const)[index % 4] })));

type CustomerRow = { id: number; code: string; name: string; tax: string; contact: string; phone: string; orders: number; amount: string; amountValue: number; status: string; groupId?: number; groupName?: string };
type OrderRow = { id: number; no: string; customerId: number; customer: string; date: string; amount: string; amountValue: number; tax: string; taxValue: number; progress: string; tone: string; status: string; invoiceStatus: string; migrationMode: string; groupId: number | null; groupName: string; entityName: string; orgUnitId: number | null; orgUnitName: string; orgUnitPath: string };
type ReviewRow = { id: string; documentId: string; name: string; company: string; customerCode: string; risk: number; status: string; time: string; extraction: Record<string, unknown> };
type Overview = { customerCount: number; customerEntityCount: number; newCustomerCount: number; customerRiskCount: number; pendingReviewCount: number; riskyReviewCount: number; monthSales: number; monthTax: number; monthOrderCount: number; monthReturnedSales: number; monthNetSales: number; monthReturnedTax: number; monthNetTax: number; pendingInvoiceAmount: number; pendingInvoiceCount: number };
type BackendContextValue = { companyId: number; customers: CustomerRow[]; orders: OrderRow[]; reviews: ReviewRow[]; overview: Overview; monthly: Array<{ month: string; sales: number; orderCount: number }>; loading: boolean; error: string; refresh: () => Promise<void>; refreshRequired: () => Promise<void> };
type BackendData = Omit<BackendContextValue, "companyId" | "refresh" | "refreshRequired">;
type AuditHistoryRow = { id: number; actorUserId: number | null; actor: string; action: string; createdAt: string; detail: { reason?: string; changedFields?: string[]; before?: Record<string, unknown> | null; after?: Record<string, unknown> | null; requiresInvoiceReconciliation?: boolean; itemChangesAvailable?: boolean; beforeItemCount?: number; afterItemCount?: number; previousRevision?: number; nextRevision?: number } };

const emptyOverview: Overview = { customerCount: 0, customerEntityCount: 0, newCustomerCount: 0, customerRiskCount: 0, pendingReviewCount: 0, riskyReviewCount: 0, monthSales: 0, monthTax: 0, monthOrderCount: 0, monthReturnedSales: 0, monthNetSales: 0, monthReturnedTax: 0, monthNetTax: 0, pendingInvoiceAmount: 0, pendingInvoiceCount: 0 };
const emptyBackendData = (loading = false): BackendData => ({ customers: [], orders: [], reviews: [], overview: emptyOverview, monthly: [], loading, error: "" });
const BackendContext = createContext<BackendContextValue>({ companyId: 0, ...emptyBackendData(), refresh: async () => {}, refreshRequired: async () => { throw new Error("业务数据尚未启用，无法确认刷新结果"); } });

function money(value: number) { return new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY", minimumFractionDigits: 2 }).format(value); }
function orderPresentation(status: string, invoiceStatus: string, migrationMode = "live") {
  if (status === "cancelled") return { progress: "已取消", tone: "gray" };
  if (migrationMode !== "live") return { progress: migrationMode === "opening_outstanding" ? "历史往来承接" : "历史归档", tone: "gray" };
  if (status === "exception") return { progress: "异常", tone: "red" };
  if (invoiceStatus === "reconciliation_required") return { progress: "待发票对账", tone: "red" };
  if (status === "completed") return { progress: "已完成", tone: "green" };
  if (status === "pending_review") return { progress: "待审核", tone: "amber" };
  if (invoiceStatus === "requested") return { progress: "开票中", tone: "amber" };
  if (invoiceStatus === "pending") return { progress: "待开票", tone: "blue" };
  return { progress: "已入库", tone: "green" };
}
function normalizeOrderRow(row: Record<string, unknown>): OrderRow {
  const status = String(row.status ?? "stored");
  const invoiceStatus = String(row.invoiceStatus ?? row.invoice_status ?? "pending");
  const migrationMode = String(row.migrationMode ?? row.migration_mode ?? "live");
  const presentation = orderPresentation(status, invoiceStatus, migrationMode);
  const amount = Number(row.amount ?? row.amountIncludingTax ?? row.amount_including_tax ?? 0);
  const tax = Number(row.tax ?? row.taxAmount ?? row.tax_amount ?? 0);
  return { id: Number(row.id), no: String(row.no ?? row.orderNumber ?? row.order_number ?? ""), customerId: Number(row.customerId ?? row.customer_id), customer: String(row.customer ?? row.customerName ?? row.customer_name ?? ""), date: String(row.date ?? row.orderDate ?? row.order_date ?? ""), amount: money(amount), amountValue: amount, tax: money(tax), taxValue: tax, progress: presentation.progress, tone: presentation.tone, status, invoiceStatus, migrationMode, groupId: row.groupId || row.group_id ? Number(row.groupId ?? row.group_id) : null, groupName: String(row.groupName ?? row.group_name ?? row.customer ?? row.customerName ?? row.customer_name ?? ""), entityName: String(row.entityName ?? row.entity_name ?? row.customer ?? row.customerName ?? row.customer_name ?? ""), orgUnitId: row.orgUnitId || row.org_unit_id ? Number(row.orgUnitId ?? row.org_unit_id) : null, orgUnitName: String(row.orgUnitName ?? row.org_unit_name ?? ""), orgUnitPath: String(row.orgUnitPath ?? row.org_unit_path ?? row.orgUnitName ?? row.org_unit_name ?? "") };
}

function BackendProvider({ companyId, enabled = true, permissions = [], children }: { companyId: number; enabled?: boolean; permissions?: Permission[]; children: React.ReactNode }) {
  const access = useContext(AccessContext);
  const actorId = access?.user.id ?? null;
  const permissionScope = [...new Set(permissions)].sort().join("|");
  const [snapshot, setSnapshot] = useState<{ owner: object | null; value: BackendData }>({ owner: null, value: emptyBackendData() });
  const scope = useMemo(() => {
    const owner = { companyId, actorId, permissionScope };
    const allowed = new Set(permissionScope.split("|"));
    const canReadBootstrap = allowed.has("reports.read"), canReadOrders = allowed.has("orders.read"), canReadReviews = allowed.has("reviews.read");
    const readable = enabled && (canReadBootstrap || canReadOrders || canReadReviews);
    const controller = createScopedRefresh<BackendData>({
      enabled: readable,
      load: async signal => {
      if (canReadBootstrap) {
        const response = await apiFetch(`/api/bootstrap?companyId=${companyId}`, { cache: "no-store", signal });
        const raw = await readRefreshJson(response, "后端数据加载失败");
        const overview = raw.overview as Overview | undefined;
        if (!overview || Object.keys(emptyOverview).some(key => typeof overview[key as keyof Overview] !== "number" || !Number.isFinite(overview[key as keyof Overview]))) throw new Error("刷新返回的经营汇总不完整，请重新加载");
        const monthly = refreshRows((raw.reports as { monthly?: unknown } | undefined)?.monthly).map(row => {
          if (typeof row.month !== "string" || typeof row.sales !== "number" || !Number.isFinite(row.sales) || typeof row.orderCount !== "number" || !Number.isFinite(row.orderCount)) throw new Error("刷新返回的月度汇总不完整，请重新加载");
          return { month: row.month, sales: row.sales, orderCount: row.orderCount };
        });
        const payload = { customers: refreshRows(raw.customers), orders: refreshRows(raw.orders), reviews: refreshRows(raw.reviews) };
        const customers = payload.customers.map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name), tax: String(row.tax), contact: String(row.contact), phone: String(row.phone), orders: Number(row.orders), amount: money(Number(row.amount)), amountValue: Number(row.amount), status: row.status === "needs_update" ? "待更新" : "正常" }));
        const orders = payload.orders.map(normalizeOrderRow);
        const reviews = payload.reviews.map(row => ({ id: String(row.id), documentId: String(row.documentId), name: String(row.name), company: String(row.customer), customerCode: String(row.customerCode), risk: Number(row.risk), status: String(row.status), time: formatRelative(String(row.createdAt)), extraction: row.extraction as Record<string, unknown> }));
        return { customers, orders, reviews, overview, monthly, loading: false, error: "" };
      } else {
        const [orderPayload, reviewPayload] = await Promise.all([
          canReadOrders
            ? apiFetch(`/api/orders?companyId=${companyId}`, { cache: "no-store", signal }).then(async response => {
                const payload = await readRefreshJson(response, "订单数据加载失败");
                return refreshRows(payload.orders);
              })
            : Promise.resolve([] as Array<Record<string, unknown>>),
          canReadReviews
            ? apiFetch(`/api/reviews?companyId=${companyId}`, { cache: "no-store", signal }).then(async response => {
                const payload = await readRefreshJson(response, "审核数据加载失败");
                return refreshRows(payload.reviews);
              })
            : Promise.resolve([] as Array<Record<string, unknown>>),
        ]);
        const orders = orderPayload.map(normalizeOrderRow);
        const reviews = reviewPayload.map(row => ({
          id: String(row.id), documentId: String(row.documentId ?? row.source_document_id ?? ""),
          name: String(row.name ?? row.original_name ?? "订单文件"), company: String(row.customer ?? row.customer_name ?? "待匹配客户"),
          customerCode: String(row.customerCode ?? row.customer_code ?? ""), risk: Number(row.risk ?? row.risk_count ?? 0),
          status: String(row.status ?? "pending"), time: formatRelative(String(row.createdAt ?? row.created_at ?? "")), extraction: row.extraction as Record<string, unknown>,
        }));
        return { customers: [], orders, reviews, overview: emptyOverview, monthly: [], loading: false, error: "" };
      }
      },
      onStart: () => setSnapshot(current => ({ owner, value: { ...(current.owner === owner ? current.value : emptyBackendData()), loading: true, error: "" } })),
      onData: value => setSnapshot({ owner, value }),
      onError: error => setSnapshot(current => ({ owner, value: { ...(current.owner === owner ? current.value : emptyBackendData()), loading: false, error: error instanceof Error ? error.message : "后端连接失败" } })),
    });
    return { owner, readable, ...controller };
  }, [actorId, companyId, enabled, permissionScope]);
  const { refresh, refreshRequired } = scope;
  // Mask old data synchronously; do not remount child mutation windows on scope changes.
  const value = snapshot.owner === scope.owner ? snapshot.value : emptyBackendData(scope.readable);
  useEffect(() => { scope.activate(); void scope.refresh(); return () => scope.dispose(); }, [scope]);
  useEffect(() => {
    const refreshVisibleData = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const timer = window.setInterval(refreshVisibleData, 60_000);
    window.addEventListener("focus", refreshVisibleData);
    document.addEventListener("visibilitychange", refreshVisibleData);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshVisibleData);
      document.removeEventListener("visibilitychange", refreshVisibleData);
    };
  }, [refresh]);
  return <BackendContext.Provider value={{ companyId, ...value, refresh, refreshRequired }}>{children}</BackendContext.Provider>;
}

function useBackend() { return useContext(BackendContext); }
function customerCustomValues(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function CustomerFieldSummary({ fields, values }: { fields: CustomerValueField[]; values?: Record<string, unknown> }) {
  const parts: string[] = [];
  for (const field of fields) {
    const value = values?.[field.fieldKey];
    if (value == null || value === "" || (Array.isArray(value) && !value.length)) continue;
    const text = Array.isArray(value) ? value.join("、") : typeof value === "boolean" ? value ? "是" : "否" : String(value);
    parts.push(field.label + " " + (text.length > 24 ? text.slice(0,24) + "…" : text));
    if (parts.length === 2) break;
  }
  return parts.length ? <small>{parts.join(" · ")}</small> : null;
}
function normalizeCustomerGroup(row: Record<string, unknown>): CustomerGroup {
  const entities = Array.isArray(row.entities) ? row.entities as Array<Record<string, unknown>> : [];
  const units = Array.isArray(row.units) ? row.units as Array<Record<string, unknown>> : [];
  return {
    customValues: customerCustomValues(row.customValues),
    id: Number(row.id), code: String(row.code ?? ""), name: String(row.name ?? ""), status: String(row.status ?? "active"), revision: Number(row.revision ?? 1),
    primaryCustomerId: Number(row.primaryCustomerId ?? row.primary_customer_id ?? 0), entityCount: Number(row.entityCount ?? entities.length), unitCount: Number(row.unitCount ?? units.length), orderCount: Number(row.orderCount ?? 0), totalAmount: Number(row.totalAmount ?? 0),
    entities: entities.map(entity => ({ customValues: customerCustomValues(entity.customValues), id: Number(entity.id), code: String(entity.code ?? ""), name: String(entity.name ?? ""), taxNumber: String(entity.taxNumber ?? entity.tax_number ?? ""), isPrimary: Boolean(entity.isPrimary ?? entity.is_primary), status: String(entity.status ?? "active"), version: Number(entity.version ?? entity.revision ?? 1), revision: Number(entity.revision ?? entity.version ?? 1), contactName: String(entity.contactName ?? ""), contactPhone: String(entity.contactPhone ?? ""), invoiceAddress: String(entity.invoiceAddress ?? ""), invoicePhone: String(entity.invoicePhone ?? ""), bankName: String(entity.bankName ?? ""), bankAccount: String(entity.bankAccount ?? "") })),
    units: units.map(unit => { const rawParentId = unit.parentId ?? unit.parent_id; return { customValues: customerCustomValues(unit.customValues), id: Number(unit.id), customerId: Number(unit.customerId ?? unit.customer_id), parentId: rawParentId === null || rawParentId === undefined ? null : Number(rawParentId), code: String(unit.code ?? ""), name: String(unit.name ?? ""), unitType: String(unit.unitType ?? unit.unit_type ?? "department"), status: String(unit.status ?? "active"), revision: Number(unit.revision ?? 1), sortOrder: Number(unit.sortOrder ?? unit.sort_order ?? 0), fullPath: String(unit.fullPath ?? unit.full_path ?? unit.name ?? "") }; }),
  };
}
async function fetchCustomerGroups(companyId: number, includeArchived = false, includeFields = false) {
  const response = await apiFetch(`/api/customer-groups?companyId=${companyId}${includeArchived ? "&includeArchived=1" : ""}${includeFields ? "&includeFields=1" : ""}`, { cache: "no-store" });
  const payload = await response.json() as { groups?: Array<Record<string, unknown>>; error?: string };
  if (!response.ok || !Array.isArray(payload.groups)) throw new Error(payload.error ?? "客户组织加载失败");
  return payload.groups.map(normalizeCustomerGroup);
}
async function fetchCustomerGroup(id: number) {
  const response = await apiFetch(`/api/customer-groups/${id}`, { cache: "no-store" });
  const payload = await response.json() as { group?: Record<string, unknown>; error?: string };
  if (!response.ok || !payload.group) throw new Error(payload.error ?? "客户组织详情加载失败");
  return normalizeCustomerGroup(payload.group);
}
function useCustomerGroups(companyId: number, includeArchived = false, includeFields = false) {
  const [groups, setGroups] = useState<CustomerGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const reload = useCallback(async () => {
    setLoading(true);
    try { setGroups(await fetchCustomerGroups(companyId, includeArchived, includeFields)); setError(""); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "客户组织加载失败"); }
    finally { setLoading(false); }
  }, [companyId, includeArchived, includeFields]);
  useEffect(() => { const timer = window.setTimeout(() => { void reload(); }, 0); return () => window.clearTimeout(timer); }, [reload]);
  return { groups, loading, error, reload };
}
function normalizeStatementRowType(value: unknown) { return String(value ?? "").trim().toLocaleLowerCase().replaceAll("-", "_"); }
function statementRowTypeLabel(value: string) { const normalized = normalizeStatementRowType(value); return normalized === "detail" ? "明细" : normalized === "subtotal" ? "小计" : normalized === "grand_total" ? "总计" : value; }
function statementRows(value: unknown): StatementExtractionRow[] { return Array.isArray(value) ? value.filter(row => row && typeof row === "object") as StatementExtractionRow[] : []; }
function statementTotals(rows: StatementExtractionRow[]) {
  const detail = rows.filter(row => normalizeStatementRowType(row.rowType) === "detail").reduce((sum, row) => sum + Number(row.amountIncludingTax ?? 0), 0);
  const declared = rows.filter(row => normalizeStatementRowType(row.rowType) === "grand_total").reduce((sum, row) => sum + Number(row.amountIncludingTax ?? 0), 0);
  return { detail, declared: declared || detail, difference: detail - (declared || detail) };
}
function formatRelative(value: string) { const ms = Date.now() - new Date(value.replace(" ", "T") + "Z").getTime(); const minutes = Math.max(0, Math.floor(ms / 60000)); return minutes < 1 ? "刚刚" : minutes < 60 ? `${minutes}分钟前` : `${Math.floor(minutes / 60)}小时前`; }

const extractedRows = [
  { label: "客户名称", value: "演示客户甲（虚构）", confidence: 99 },
  { label: "统一社会信用代码", value: "DEMO00000000000001", confidence: 98 },
  { label: "订单编号", value: "DEMO-001", confidence: 97 },
  { label: "订单日期", value: "2026-01-01", confidence: 99 },
  { label: "含税总额", value: "113.00", confidence: 96 },
  { label: "税率", value: "13%", confidence: 91 },
  { label: "开户行", value: "演示银行", confidence: 72 },
  { label: "银行账号", value: "未填写", confidence: 68 },
];

function Badge({ children, tone = "gray" }: { children: React.ReactNode; tone?: string }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

function OrganizationAssignmentFields({ groups, groupId, customerId, orgUnitId, disabled = false, preservedAssignment, onChange }: { groups: CustomerGroup[]; groupId: number; customerId: number; orgUnitId: number; disabled?: boolean; preservedAssignment?: { groupId: number; customerId: number; orgUnitId: number }; onChange: (next: { groupId: number; customerId: number; orgUnitId: number }) => void }) {
  const group = groups.find(item => item.id === groupId);
  const groupOptions = groups.filter(item => item.status !== "archived" || item.id === preservedAssignment?.groupId);
  const entities = group?.entities.filter(item => item.status !== "archived" || (group.id === preservedAssignment?.groupId && item.id === preservedAssignment?.customerId)) ?? [];
  const units = group?.units.filter(item => (!customerId || item.customerId === customerId) && (item.status !== "archived" || (group.id === preservedAssignment?.groupId && item.customerId === preservedAssignment?.customerId && item.id === preservedAssignment?.orgUnitId))) ?? [];
  return <>
    <label className="wide"><span>客户归属公司 *</span><select name="groupId" required disabled={disabled} value={groupId || ""} onChange={event => { const nextGroup = groups.find(item => item.id === Number(event.target.value)); const nextEntity = nextGroup?.entities.find(item => item.isPrimary && item.status !== "archived") ?? nextGroup?.entities.find(item => item.status !== "archived"); onChange({ groupId: Number(event.target.value), customerId: nextEntity?.id ?? 0, orgUnitId: 0 }); }}><option value="" disabled>请选择客户公司</option>{groupOptions.map(item => <option key={item.id} value={item.id}>{item.name}{item.status === "archived" ? "（已归档，仅可保留）" : ""}</option>)}</select></label>
    <label><span>实际采购主体 *</span><select name="customerId" required disabled={disabled || !groupId} value={customerId || ""} onChange={event => onChange({ groupId, customerId: Number(event.target.value), orgUnitId: 0 })}><option value="" disabled>请选择采购主体</option>{entities.map(entity => <option key={entity.id} value={entity.id}>{entity.name}{entity.taxNumber ? ` · ${entity.taxNumber}` : ""}{entity.status === "archived" ? "（已归档，仅可保留）" : ""}</option>)}</select></label>
    <label><span>采购部门（可选）</span><select name="orgUnitId" disabled={disabled || !customerId} value={orgUnitId || ""} onChange={event => onChange({ groupId, customerId, orgUnitId: Number(event.target.value) })}><option value="">未分配部门</option>{units.map(unit => <option key={unit.id} value={unit.id}>{unit.fullPath || unit.name}{unit.status === "archived" ? "（已归档，仅可保留）" : ""}</option>)}</select></label>
  </>;
}

function StatementRowsTable({ rows, groups = [], editable = false, onPatch }: { rows: StatementExtractionRow[]; groups?: CustomerGroup[]; editable?: boolean; onPatch?: (index: number, patch: Partial<StatementExtractionRow>) => void }) {
  if (!rows.length) return null;
  const totals = statementTotals(rows);
  const allEntities = groups.flatMap(group => group.entities.filter(entity => entity.status !== "archived").map(entity => ({ ...entity, group })));
  return <section className="statement-review">
    <div className="statement-totals"><span><small>可入账明细</small><strong>{money(totals.detail)}</strong></span><span><small>原表总计</small><strong>{money(totals.declared)}</strong></span><span className={Math.abs(totals.difference) > .009 ? "is-difference" : "is-balanced"}><small>差额</small><strong>{money(totals.difference)}</strong></span></div>
    <div className="data-table-wrap"><table className="data-table statement-table"><thead><tr><th>原表行</th><th>类型</th><th>产品/项目</th><th>采购主体</th><th>部门</th><th>含税金额</th></tr></thead><tbody>{rows.map((row, index) => {
      const posting = normalizeStatementRowType(row.rowType) === "detail";
      const entity = allEntities.find(item => item.id === Number(row.customerId));
      const unitOptions = entity?.group.units.filter(unit => unit.status !== "archived" && unit.customerId === entity.id) ?? [];
      return <tr key={row.rowKey || `${row.rowNumber}-${index}`} className={posting ? "statement-detail-row" : "statement-check-row"}><td className="mono-cell">{row.rowNumber || index + 1}</td><td><Badge tone={posting ? "blue" : "gray"}>{statementRowTypeLabel(String(row.rowType))}</Badge>{!posting && <small className="non-posting-note">不入账</small>}</td><td><strong>{row.productName || (posting ? "未识别产品" : "—")}</strong>{posting && Number(row.quantity) > 0 && <small className="block-small">{row.quantity} × {money(Number(row.unitPriceIncludingTax ?? 0))}</small>}</td><td>{editable && posting ? <select aria-label={`第${row.rowNumber}行采购主体`} value={row.customerId || ""} onChange={event => { const next = allEntities.find(item => item.id === Number(event.target.value)); onPatch?.(index, { customerId: Number(event.target.value), orgUnitId: null, customerName: next?.name ?? "", taxNumber: next?.taxNumber ?? "" }); }}><option value="">请选择主体</option>{allEntities.map(item => <option key={item.id} value={item.id}>{item.group.name} / {item.name}</option>)}</select> : row.customerName || row.purchasingEntityName || entity?.name || "—"}</td><td>{editable && posting ? <select aria-label={`第${row.rowNumber}行采购部门`} value={row.orgUnitId || ""} disabled={!row.customerId} onChange={event => { const unit = unitOptions.find(item => item.id === Number(event.target.value)); onPatch?.(index, { orgUnitId: event.target.value ? Number(event.target.value) : null, departmentName: unit?.fullPath ?? unit?.name ?? "" }); }}><option value="">未分配部门</option>{unitOptions.map(unit => <option key={unit.id} value={unit.id}>{unit.fullPath || unit.name}</option>)}</select> : row.departmentName || unitOptions.find(item => item.id === Number(row.orgUnitId))?.fullPath || "—"}</td><td><strong>{money(Number(row.amountIncludingTax ?? 0))}</strong></td></tr>;
    })}</tbody></table></div>
    <div className="statement-accounting-note"><ShieldCheck size={16} /><span>只有“明细”行进入订单和经营报表；小计、总计只用于核对原表金额。</span></div>
  </section>;
}

function CustomerOrganizationTree({ group, selectedUnitId, onSelect, onAddChild, unitFields }: { group: CustomerGroup; unitFields: CustomerValueField[]; selectedUnitId: number; onSelect: (unit: CustomerOrgUnit) => void; onAddChild?: (entityId: number, parentId: number | null) => void }) {
  function renderUnits(customerId: number, parentId: number | null, depth: number): React.ReactNode {
    return group.units.filter(unit => unit.customerId === customerId && unit.parentId === parentId).map(unit => <div key={unit.id} className="org-tree-branch">
      <button type="button" className={`org-tree-node ${selectedUnitId === unit.id ? "is-selected" : ""} ${unit.status === "archived" ? "is-archived" : ""}`} style={{ paddingLeft: `${12 + depth * 18}px` }} onClick={() => onSelect(unit)}><ChevronRight size={13} /><span><strong>{unit.name}</strong><small>{unit.code || unit.fullPath}</small><CustomerFieldSummary fields={unitFields} values={unit.customValues} /></span>{unit.status === "archived" && <Badge tone="gray">已归档</Badge>}</button>
      {renderUnits(customerId, unit.id, depth + 1)}
    </div>);
  }
  return <div className="org-tree">{group.entities.map(entity => <section key={entity.id} className={entity.status === "archived" ? "is-archived" : ""}><header><span><Building2 size={15} /><strong>{entity.name}</strong><small>{entity.taxNumber}</small></span>{onAddChild && entity.status !== "archived" && <button type="button" aria-label={`在${entity.name}下新增部门`} onClick={() => onAddChild(entity.id, null)}><Plus size={14} /></button>}</header>{renderUnits(entity.id, null, 0)}{!group.units.some(unit => unit.customerId === entity.id) && <p>暂无部门</p>}</section>)}</div>;
}

const historyFieldLabels: Record<string, string> = {
  customValues: "自定义字段",
  name: "客户名称", taxNumber: "统一社会信用代码", contactName: "联系人", contactPhone: "联系电话",
  invoiceAddress: "开票地址", invoicePhone: "开票电话", bankName: "开户行", bankAccount: "银行账号",
  groupId: "客户归属公司", customerGroupId: "客户归属公司", customerId: "采购主体", orgUnitId: "采购部门", orgUnitPath: "部门路径", customerOrderNumber: "客户订单号", orderDate: "订单日期",
  amountExcludingTax: "不含税金额", taxAmount: "税额", amountIncludingTax: "含税金额", taxRate: "税率",
  status: "业务状态", paymentStatus: "回款状态", invoiceStatus: "订单开票状态",
  invoiceRecordStatus: "原开票记录状态", invoiceNumber: "发票号码",
};

function ChangeHistory({ rows, orderId, hasMore = false, loadingMore = false, onLoadMore }: { rows: AuditHistoryRow[]; orderId?: number; hasMore?: boolean; loadingMore?: boolean; onLoadMore?: () => void }) {
  const tracked = rows.filter(row => row.detail.before || row.detail.after || row.detail.reason);
  return <section className="change-history"><div className="panel-title"><div><span className="eyebrow">数据可溯源</span><h3>修改历史</h3></div><Badge tone="blue">{tracked.length} 条</Badge></div>{tracked.length === 0 ? <p className="muted">尚无资料校正记录。</p> : <div className="history-list">{tracked.map((row, index) => {
    const fields = row.detail.changedFields ?? [];
    return <article key={row.id || `${row.createdAt}-${index}`}><header><strong>{row.actor}</strong><span>{new Date(row.createdAt).toLocaleString("zh-CN")}</span></header><p>{row.detail.reason || "系统流程操作"}</p>{row.detail.requiresInvoiceReconciliation && <div className="history-warning"><AlertCircle size={14} />该次修改需要完成发票红冲/重开核对</div>}<dl>{fields.filter(field => field !== "items").map(field => <div key={field}><dt>{historyFieldLabels[field] ?? field}</dt><dd><del>{historyValue(row.detail.before?.[field], field)}</del><ArrowRight size={12} /><ins>{historyValue(row.detail.after?.[field], field)}</ins></dd></div>)}</dl>{orderId && row.detail.itemChangesAvailable ? <OrderItemChangeHistory orderId={orderId} auditId={row.id} beforeItemCount={row.detail.beforeItemCount} afterItemCount={row.detail.afterItemCount} /> : fields.includes("items") ? <p>商品明细已修改；这条旧记录未提供完整明细快照，无法展示逐行对比。</p> : null}</article>;
  })}</div>}{hasMore && onLoadMore && <button type="button" className="secondary-btn history-more" disabled={loadingMore} onClick={onLoadMore}>{loadingMore ? "正在加载..." : "加载更早的修改记录"}</button>}</section>;
}

function historyValue(value: unknown, field: string) {
  if (value === null || value === undefined || value === "") return "—";
  if (["amountExcludingTax", "taxAmount", "amountIncludingTax"].includes(field)) return money(Number(value));
  if (field === "taxRate") return `${Number(value) * 100}%`;
  if (["invoiceStatus", "invoiceRecordStatus"].includes(field)) return invoiceStatusLabel(String(value));
  return String(value);
}

function mergeHistoryRows(current: AuditHistoryRow[], incoming: AuditHistoryRow[]) {
  const byId = new Map<number, AuditHistoryRow>();
  for (const row of [...current, ...incoming]) byId.set(row.id, row);
  return [...byId.values()].sort((left, right) => right.id - left.id);
}

function SectionTitle({ eyebrow, title, action }: { eyebrow: string; title: string; description?: string; action?: React.ReactNode }) {
  return (
    <div className="section-heading">
      <div>
        <span className="eyebrow">{eyebrow}</span>
        <h1>{title}</h1>
      </div>
      {action && <div className="section-action">{action}</div>}
    </div>
  );
}

function SearchBox({ placeholder, value, onChange }: { placeholder: string; value: string; onChange: (value: string) => void }) {
  return <label className="search-box"><Search size={16} /><input aria-label={placeholder} placeholder={placeholder} value={value} onChange={event => onChange(event.target.value)} /></label>;
}

function useDashboardClock() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    const update = () => setNow(new Date());
    const updateWhenVisible = () => {
      if (document.visibilityState === "visible") update();
    };
    update();
    const timer = window.setInterval(updateWhenVisible, 60_000);
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", updateWhenVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", updateWhenVisible);
    };
  }, []);
  return now;
}

function Dashboard({ navigate, openOrder, modules = [], onTool, onOpen }: Pick<GrowthProps, "onTool" | "onOpen"> & { modules?: ModuleMenuItem[]; navigate: (section: Section, id?:number) => void; openOrder?: (id: number) => void }) {
  const { overview, reviews, customers, orders, error } = useBackend();
  const { user, company, can, canAny } = useAccess();
  const now = useDashboardClock();
  const dateLabel = now ? formatDashboardDate(now, DEFAULT_BUSINESS_TIME_ZONE) : "正在同步中国标准时间…";
  const greeting = now ? dashboardGreeting(now, DEFAULT_BUSINESS_TIME_ZONE) : "你好";
  const warehouseOnly = can("warehouse.read") && !can("inventory.read");
  const availableShortcuts = workbenchShortcutCatalog.filter(item => isSectionAllowed(item.section, can, canAny)
    && (item.section !== "custom-modules" || can("custom_fields.manage") || modules.length > 0));
  for (const m of modules) availableShortcuts.push({
    id: "custom-modules-" + m.id, section: "custom-modules", moduleId: m.id, label: m.name,
    domain: navGroups.find(group => group.id === m.group)?.label || "数据中心", kind: "自定义功能", icon: ClipboardList, tone: "teal",
  });
  const availableShortcutKey = availableShortcuts.map(item => item.id).join("|");
  const shortcutStorageKey = `zhixu-workbench-shortcuts:${company.id}:${user.id}`;
  const [shortcutIds, setShortcutIds] = useState<string[] | null>(null);
  const [shortcutDraft, setShortcutDraft] = useState<string[]>([]);
  const [showShortcutSettings, setShowShortcutSettings] = useState(false);

  useEffect(() => {
    const availableIds = availableShortcutKey ? availableShortcutKey.split("|") : [];
    let nextIds = availableIds;
    try {
      const stored = JSON.parse(window.localStorage.getItem(shortcutStorageKey) ?? "null") as unknown;
      const expanded = Array.isArray(stored) ? stored.flatMap(id => id === "organization" ? ["hr-departments", "hr-employees", "hr-permissions"] : [id]) : [];
      const permitted = expanded.filter((id): id is string => typeof id === "string" && availableIds.includes(id));
      nextIds = permitted.length > 0 ? permitted : availableIds;
    } catch { /* 使用当前权限下的默认入口 */ }
    const timer = window.setTimeout(() => setShortcutIds(nextIds), 0);
    return () => window.clearTimeout(timer);
  }, [availableShortcutKey, shortcutStorageKey]);

  const selectedShortcutIds = shortcutIds ?? availableShortcuts.map(item => item.id);
  const visibleShortcuts = availableShortcuts.filter(item => selectedShortcutIds.includes(item.id));
  const shortcutGroups = workbenchDomainOrder
    .map(domain => ({ domain, items: visibleShortcuts.filter(item => item.domain === domain) }))
    .filter(group => group.items.length > 0);

  function openShortcutSettings() {
    setShortcutDraft(visibleShortcuts.map(item => item.id));
    setShowShortcutSettings(true);
  }

  function toggleShortcut(id: string) {
    setShortcutDraft(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
  }

  function saveShortcutSettings() {
    const next = availableShortcuts.filter(item => shortcutDraft.includes(item.id)).map(item => item.id);
    if (next.length === 0) return;
    window.localStorage.setItem(shortcutStorageKey, JSON.stringify(next));
    setShortcutIds(next);
    setShowShortcutSettings(false);
  }

  const attentionItems: Array<{ id: string; section: Section; tone: "red" | "amber" | "blue"; kind: "review" | "customer" | "order" | "invoice"; title: string; detail: string }> = [];
  const riskyReview = can("reviews.approve") ? reviews.find(item => item.status === "pending" && item.risk > 0) : undefined;
  const customerRisk = can("records.correct") ? customers.find(item => item.status === "待更新") : undefined;
  const reconciliationOrder = can("records.correct") ? orders.find(item => item.invoiceStatus === "reconciliation_required") : undefined;
  const exceptionOrder = can("records.correct") ? orders.find(item => item.status === "exception" && item.id !== reconciliationOrder?.id) : undefined;
  if (riskyReview) attentionItems.push({ id: `review-${riskyReview.id}`, section: "review", tone: "red", kind: "review", title: "订单风险字段待确认", detail: `${riskyReview.name} · ${riskyReview.risk} 个字段` });
  if (customerRisk) attentionItems.push({ id: `customer-${customerRisk.id}`, section: "customers", tone: "amber", kind: "customer", title: "客户开票资料待更新", detail: `${customerRisk.name} · ${customerRisk.code}` });
  if (reconciliationOrder) attentionItems.push({ id: `reconciliation-${reconciliationOrder.id}`, section: "tax", tone: "blue", kind: "invoice", title: "开票校正待对账", detail: `${reconciliationOrder.no} · ${reconciliationOrder.customer}` });
  if (exceptionOrder) attentionItems.push({ id: `order-${exceptionOrder.id}`, section: "orders", tone: "red", kind: "order", title: "异常订单待处理", detail: `${exceptionOrder.no} · ${exceptionOrder.customer}` });
  const visibleAttentionItems = attentionItems.filter(item => isSectionAllowed(item.section, can, canAny)).slice(0, 4);

  return (
    <div className="page-stack">
      <SectionTitle
        eyebrow={dateLabel}
        title={`${greeting}，${user.displayName || user.username}`}
        action={can("intake.create") ? <button className="primary-btn" onClick={() => navigate("intake")}><Plus size={17} />新建智能采集</button> : undefined}
      />

      {!warehouseOnly && isSectionAllowed("growth", can, canAny) && <GrowthPulse
        key={`${company.id}:${user.id}:${company.permissions.join("-")}`} companyId={company.id} onOpen={onOpen} onTool={onTool} />}
      <article className="panel workbench-shortcuts">
        <div className="panel-title"><div><span className="eyebrow">按业务域进入</span><h2>快捷工作台</h2></div><button type="button" className="text-btn workbench-configure" onClick={openShortcutSettings}><Settings size={15} />配置入口</button></div>
        {shortcutGroups.length > 0 ? <div className="workbench-shortcut-groups">
          {shortcutGroups.map(group => <section className="workbench-domain" key={group.domain} aria-label={group.domain}>
            <header className="workbench-domain-head"><strong>{group.domain}</strong><span>{group.items.length} 项</span></header>
            <div className="workbench-shortcut-grid">{group.items.map(item => { const Icon = item.icon; return <button type="button" className={`workbench-shortcut tone-${item.tone}`} key={item.id} onClick={() => navigate(item.section, item.moduleId)}><span className="workbench-shortcut-icon"><Icon size={20} /></span><span className="workbench-shortcut-main"><strong>{item.label}</strong><small>{item.kind}</small></span><ArrowRight size={15} /></button>; })}</div>
          </section>)}
        </div> : <div className="workbench-empty"><span>当前账号暂无可用快捷入口</span></div>}
      </article>

      {warehouseOnly && <WarehouseDashboard companyId={company.id} navigate={navigate} />}

      {!warehouseOnly && can("reports.read") && <div className="metrics-grid workbench-metrics">
        <article className="metric-card metric-highlight"><div className="metric-top"><span>本月已确认订单额</span><span className="metric-icon"><TrendingUp size={18} /></span></div><strong>{money(overview.monthSales)}</strong><div className="metric-foot neutral">退货 {money(overview.monthReturnedSales)} · 净额 {money(overview.monthNetSales)}</div></article>
        <article className="metric-card"><div className="metric-top"><span>待审核订单</span><span className="metric-icon amber"><ClipboardCheck size={18} /></span></div><strong>{overview.pendingReviewCount}</strong><div className="metric-foot neutral"><span>其中 {overview.riskyReviewCount} 项存在风险</span></div></article>
        <article className="metric-card"><div className="metric-top"><span>本月订单税额</span><span className="metric-icon blue"><ReceiptText size={18} /></span></div><strong>{money(overview.monthTax)}</strong><div className="metric-foot neutral">扣除本月退货后 {money(overview.monthNetTax)}</div></article>
        <article className="metric-card"><div className="metric-top"><span>客户总数</span><span className="metric-icon green"><Users size={18} /></span></div><strong>{overview.customerCount}</strong><div className="metric-foot positive">+ {overview.newCustomerCount} <span>本月新增</span></div></article>
      </div>}

      {!warehouseOnly && <div className="workbench-lower-grid">
        <article className="panel attention-panel">
          <div className="panel-title"><div><span className="eyebrow warning-text">需要处理</span><h2>待办事项</h2></div><div className="panel-title-actions">{can("audit.read") && <button type="button" className="text-btn" onClick={() => navigate("audit")}>最近操作 <ArrowRight size={15} /></button>}<span className="attention-count">{visibleAttentionItems.length}</span></div></div>
          <div className="attention-list">
            {visibleAttentionItems.map(item => {
              const Icon = item.kind === "customer" ? Building2 : item.kind === "invoice" ? ReceiptText : item.kind === "order" ? Clock3 : AlertCircle;
              return <button key={item.id} onClick={() => navigate(item.section)}><span className={`alert-icon ${item.tone}`}><Icon size={18} /></span><div><strong>{item.title}</strong><small>{item.detail}</small></div><ArrowRight size={15} /></button>;
            })}
            {visibleAttentionItems.length === 0 && <div className="attention-empty"><CheckCircle2 size={22} /><div><strong>当前没有待处理风险</strong></div></div>}
          </div>
        </article>
        {can("orders.read") && <article className="panel workbench-recent"><div className="panel-title"><div><span className="eyebrow">最近业务</span><h2>最近订单</h2></div><button type="button" className="text-btn" onClick={() => navigate("orders")}>查看全部 <ArrowRight size={15} /></button></div><OrdersTable compact onSelect={id => openOrder ? openOrder(id) : navigate("orders")} /></article>}
      </div>}

      {!warehouseOnly && error && <div className="success-banner backend-error"><AlertCircle size={20} /><div><strong>后端连接异常</strong><span>{error}</span></div></div>}
      {showShortcutSettings && <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-labelledby="workbench-settings-title"><button type="button" className="modal-backdrop" aria-label="关闭快捷入口配置" onClick={() => setShowShortcutSettings(false)} /><section className="modal-card workbench-settings-modal"><div className="panel-title"><div><span className="eyebrow">当前公司 · 当前账号</span><h2 id="workbench-settings-title">配置快捷入口</h2></div><button type="button" className="icon-btn" aria-label="关闭" onClick={() => setShowShortcutSettings(false)}><X size={18} /></button></div><div className="workbench-setting-list">{availableShortcuts.map(item => { const Icon = item.icon; const checked = shortcutDraft.includes(item.id); return <label key={item.id} className={checked ? "is-selected" : ""}><input type="checkbox" checked={checked} onChange={() => toggleShortcut(item.id)} /><span className={`workbench-setting-icon tone-${item.tone}`}><Icon size={17} /></span><span><strong>{item.label}</strong><small>{item.domain} · {item.kind}</small></span><Check size={16} /></label>; })}</div>{shortcutDraft.length === 0 && <p className="workbench-setting-error">请至少保留一个快捷入口</p>}<div className="review-actions"><button type="button" className="secondary-btn" onClick={() => setShortcutDraft(availableShortcuts.map(item => item.id))}>恢复全部</button><button type="button" className="primary-btn" disabled={shortcutDraft.length === 0} onClick={saveShortcutSettings}>保存配置</button></div></section></ModalLayer>}
    </div>
  );
}
function Intake({ onReviewCreated, onOpenReview }: { onReviewCreated: () => void; onOpenReview: () => void }) {
  const { companyId } = useBackend();
  const fileRef = useRef<HTMLInputElement>(null);
  const captureForm = useRef<HTMLFormElement>(null);
  const [fieldsReady, setFieldsReady] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [status, setStatus] = useState<"idle" | "analyzing" | "ready" | "submitted">("idle");
  const [isDragging, setIsDragging] = useState(false);
  const [resultRows, setResultRows] = useState(extractedRows);
  const [matchedCustomer, setMatchedCustomer] = useState<{ name: string; code: string } | null>(null);
  const [extraction, setExtraction] = useState<Record<string, unknown>>({});
  const [reviewId, setReviewId] = useState("");
  const [uploadError, setUploadError] = useState("");

  async function analyze(nextFile: File) {
    if (status === "analyzing" || !fieldsReady) return;
    setReviewId("");
    setFile(nextFile);
    setStatus("analyzing");
    setUploadError("");
    try {
      const form = new FormData();
      form.append("file", nextFile);
      form.append("companyId", String(companyId));
      const extra = capturePayload(captureForm.current);
      form.append("businessFields",JSON.stringify(extra.businessFields??{}));
      const response = await apiFetch("/api/intake", { method: "POST", body: form });
      const payload = await response.json() as { error?: string; reviewId?: string; customer?: { name: string; code: string } | null; extraction?: Record<string, unknown> };
      if (!response.ok || !payload.extraction) throw new Error(payload.error ?? "订单识别失败");
      setReviewId(payload.reviewId ?? "");
      setMatchedCustomer(payload.customer ?? null);
      setExtraction(payload.extraction);
      setResultRows(rowsFromExtraction(payload.extraction));
      setStatus("ready");
    } catch (error) {
      setStatus("idle");
      setFile(null);
      setUploadError(error instanceof Error ? error.message : "订单识别失败");
    }
  }

  function submitReview() {
    setStatus("submitted");
    onReviewCreated();
    onOpenReview();
  }

  return (
    <div className="page-stack">
      <SectionTitle eyebrow="智能采集" title="智能采集" />
      <div className="intake-layout">
        <article className="panel upload-panel">
          <div className="panel-title"><div><span className="step-number">01</span><h2>上传订单文件</h2></div><span className="muted">支持 JPG、PNG、WebP、PDF · 平台上限 20MB（具体以已启用 AI 服务为准）</span></div>
          <form ref={captureForm} onSubmit={e=>e.preventDefault()}>
            <CaptureFields companyId={companyId} entityType="intake_review" onReadyChange={setFieldsReady}/>
          </form>
          <button
            className={`dropzone ${isDragging ? "dragging" : ""} ${file ? "has-file" : ""}`} disabled={!fieldsReady || status === "analyzing"}
            onClick={() => fileRef.current?.click()}
            onDragOver={(event) => { event.preventDefault(); setIsDragging(true); }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(event) => { event.preventDefault(); setIsDragging(false); const dropped = event.dataTransfer.files[0]; if (dropped) analyze(dropped); }}
          >
            <input ref={fileRef} type="file" disabled={!fieldsReady || status === "analyzing"} accept="image/jpeg,image/png,image/webp,.pdf" onChange={(event) => { const selected = event.target.files?.[0]; event.target.value = ""; if (selected) void analyze(selected); }} />
            {file ? <><span className="upload-icon file-ready"><FileText size={28} /></span><strong>{file.name}</strong><span>{(file.size / 1024 / 1024).toFixed(2)} MB · {status === "analyzing" ? "正在上传和识别" : "已创建审核任务"}</span><small>{status === "analyzing" ? "请稍候" : file.type.startsWith("image/") ? "审核通过后，照片会自动附在订单备注里" : "点击可替换文件"}</small></> : <><span className="upload-icon"><UploadCloud size={28} /></span><strong>{fieldsReady ? "拖拽订单文件到这里" : "正在准备订单字段"}</strong><span>{fieldsReady ? "或点击选择本地文件" : "字段就绪后即可选择订单文件"}</span><small>文件将存入受访问控制的服务器存储，并保留完整审计记录</small></>}
          </button>
          <div className="privacy-note"><ShieldCheck size={17} /><span><strong>数据安全：</strong>文件仅发送至当前公司配置的识别服务；请按所选供应商协议确认数据留存与训练政策。</span></div>
        </article>

        <article className="panel analysis-panel">
          <div className="panel-title"><div><span className="step-number">02</span><h2>智能识别结果</h2></div>{status === "ready" && <Badge tone="green"><Check size={13} /> 已完成</Badge>}</div>
          {status === "idle" && <div className="empty-analysis"><span><FileSearch size={32} /></span><strong>等待订单文件</strong><p>上传后，AI 将自动识别客户、税务和订单明细。</p></div>}
          {status === "analyzing" && <div className="analyzing-state"><div className="ai-orbit"><Sparkles size={27} /></div><strong>正在理解订单内容...</strong><p>版面分析、文字识别、字段校验和客户匹配同步进行</p><div className="scan-progress"><i /></div><div className="analysis-steps"><span className="done"><Check size={13} /> 文件预处理</span><span className="active"><Activity size={13} /> 字段提取</span><span>客户匹配</span></div></div>}
          {(status === "ready" || status === "submitted") && <div className="extraction-result">
            <div className="match-card"><span className="company-mark">{matchedCustomer?.name.slice(0, 1) ?? "新"}</span><div><small>{String(extraction.documentType ?? "") === "summary_table" ? "已识别为多部门总表" : matchedCustomer ? "已匹配客户" : "未匹配，将在审核后建档"}</small><strong>{matchedCustomer?.name ?? String(resultRows[0]?.value ?? "新客户")}</strong><span>{matchedCustomer ? `客户编号 ${matchedCustomer.code}` : "税号未在客户库中找到"}</span></div>{matchedCustomer ? <CheckCircle2 size={22} /> : <AlertCircle size={22} />}</div>
            <div className="field-grid">{resultRows.map((row) => <div key={row.label} className={`extraction-field ${row.confidence < 80 ? "low-confidence" : ""}`}><span>{row.label}{row.confidence < 80 && <AlertCircle size={13} />}</span><output>{row.value || "未识别"}</output><small>{row.confidence < 80 ? "需要到审核中心人工确认" : `置信度 ${row.confidence}%`}</small></div>)}</div>
            <StatementRowsTable rows={statementRows(extraction.rows)} />
            <div className="permission-note extraction-readonly-note"><ShieldCheck size={16} /><span><strong>识别结果为只读预览</strong><br />系统已创建审核任务；字段校正和正式入库请在审核中心完成。</span></div>
            {status === "submitted" ? <div className="success-banner"><CheckCircle2 size={20} /><div><strong>已创建审核任务</strong><span>任务编号 {reviewId}，审核中心可以继续处理。</span></div></div> : <button className="primary-btn full-btn" onClick={submitReview}>前往审核中心校正 <ArrowRight size={17} /></button>}
          </div>}
          {uploadError && <div className="success-banner backend-error"><AlertCircle size={20} /><div><strong>上传或识别失败</strong><span>{uploadError}</span></div></div>}
        </article>
      </div>
    </div>
  );
}

function rowsFromExtraction(extraction: Record<string, unknown>) {
  const fieldConfidence = (extraction.fieldConfidence ?? {}) as Record<string, number>;
  const overall = Math.round(Number(extraction.confidence ?? 0.9) * 100);
  return [
    { label: "客户名称", value: String(extraction.customerName ?? ""), confidence: overall },
    { label: "统一社会信用代码", value: String(extraction.taxNumber ?? ""), confidence: overall },
    { label: "订单编号", value: String(extraction.customerOrderNumber ?? ""), confidence: overall },
    { label: "订单日期", value: String(extraction.orderDate ?? ""), confidence: overall },
    { label: "含税总额", value: Number(extraction.amountIncludingTax ?? 0).toLocaleString("zh-CN", { minimumFractionDigits: 2 }), confidence: overall },
    { label: "税率", value: `${Math.round(Number(extraction.taxRate ?? 0) * 100)}%`, confidence: overall },
    { label: "开户行", value: String(extraction.bankName ?? ""), confidence: Math.round(Number(fieldConfidence.bankName ?? extraction.confidence ?? 0.9) * 100) },
    { label: "银行账号", value: maskBank(String(extraction.bankAccount ?? "")), confidence: Math.round(Number(fieldConfidence.bankAccount ?? extraction.confidence ?? 0.9) * 100) },
  ];
}

function maskBank(value: string) { return value.length > 8 ? `${value.slice(0, 4)} •••• •••• ${value.slice(-4)}` : value; }

function Review() {
  const { companyId, reviews, refresh } = useBackend();
  const { can } = useAccess();
  const canApprove = can("reviews.approve");
  const { groups, error: groupError } = useCustomerGroups(companyId);
  const tasks = useMemo(() => [...reviews].filter(item => item.status === "pending").sort((left, right) => right.risk - left.risk), [reviews]);
  const [approvedOrder, setApprovedOrder] = useState("");
  const [selected, setSelected] = useState("");
  const [editedExtractions, setEditedExtractions] = useState<Record<string, Record<string, unknown>>>({});
  const [actionError, setActionError] = useState("");
  const [saving, setSaving] = useState(false);
  const current = tasks.find(task => task.id === selected) ?? tasks[0];
  const editExtraction = current ? (editedExtractions[current.id] ?? current.extraction) : {};
  const currentStatementRows = statementRows(editExtraction.rows);
  const currentStatementTotals = statementTotals(currentStatementRows);
  const statementAssignmentMissing = currentStatementRows.some(row => normalizeStatementRowType(row.rowType) === "detail" && !Number(row.customerId));
  const statementUnbalanced = currentStatementRows.length > 0 && Math.abs(currentStatementTotals.difference) > .009;

  function patchStatementRow(index: number, patch: Partial<StatementExtractionRow>) {
    if (!current) return;
    const source = statementRows((editedExtractions[current.id] ?? current.extraction).rows);
    const nextRows = source.map((row, rowIndex) => rowIndex === index ? { ...row, ...patch } : row);
    setEditedExtractions(values => ({ ...values, [current.id]: { ...(values[current.id] ?? current.extraction), rows: nextRows } }));
  }

  async function approve() {
    if (!current || !canApprove) return;
    setSaving(true); setActionError("");
    try {
      const response = await apiFetch(`/api/reviews/${encodeURIComponent(current.id)}/approve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(editExtraction) });
      const payload = await response.json() as { error?: string; order?: { orderNumber: string }; orders?: Array<{ orderNumber?: string }>; orderCount?: number };
      if (!response.ok) throw new Error(payload.error ?? "审核入库失败");
      const createdCount = Number(payload.orderCount ?? payload.orders?.length ?? (payload.order ? 1 : 0));
      setApprovedOrder(createdCount > 1 ? `${createdCount} 笔归属订单` : payload.order?.orderNumber ?? payload.orders?.[0]?.orderNumber ?? "新订单");
      setSelected("");
      await refresh();
    } catch (error) { setActionError(error instanceof Error ? error.message : "审核入库失败"); }
    finally { setSaving(false); }
  }

  async function reject() {
    if (!current || !canApprove) return;
    setSaving(true); setActionError("");
    try {
      const response = await apiFetch(`/api/reviews/${encodeURIComponent(current.id)}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "rejected", reason: "人工复核退回" }) });
      if (!response.ok) throw new Error(((await response.json()) as { error?: string }).error ?? "退回失败");
      setSelected(""); await refresh();
    } catch (error) { setActionError(error instanceof Error ? error.message : "退回失败"); }
    finally { setSaving(false); }
  }
  return <div className="page-stack">
    <SectionTitle eyebrow="审核中心" title="订单审核" action={<div className="button-row"><Badge tone="blue"><Filter size={13} /> 已按风险排序</Badge><Badge tone="amber">{tasks.length} 项待处理</Badge></div>} />
    {approvedOrder && <div className="success-banner large"><CheckCircle2 size={22} /><div><strong>订单 {approvedOrder} 已审核入库</strong><span>客户档案、订单台账和税务报表已同步更新。</span></div><button onClick={() => setApprovedOrder("")}><X size={16} /></button></div>}
    {(actionError || groupError) && <div className="success-banner backend-error"><AlertCircle size={20} /><div><strong>操作失败</strong><span>{actionError || groupError}</span></div></div>}
    <div className="review-layout">
      <article className="panel review-queue"><div className="panel-title"><h2>审核队列</h2><span className="muted">按风险排序</span></div>{tasks.map(task => <button key={task.id} className={`review-task ${current?.id === task.id ? "selected" : ""}`} onClick={() => setSelected(task.id)}><span className="file-avatar">PO</span><span><strong>{task.name}</strong><small>{task.company} · {task.time}</small></span>{task.risk > 0 ? <Badge tone="amber">{task.risk} 项风险</Badge> : <Badge tone="green">可通过</Badge>}</button>)}{tasks.length === 0 && <div className="empty-queue"><CheckCircle2 size={28} /><strong>审核队列已清空</strong><span>新上传的订单会自动出现在这里。</span></div>}</article>
      {current ? <article className="panel review-detail">
        <div className="panel-title"><div><span className="eyebrow">{current.id}</span><h2>字段对照审核</h2></div><Badge tone={current.risk ? "amber" : "green"}>{current.risk ? `${current.risk} 项需确认` : "校验通过"}</Badge></div>
        <CaptureValues companyId={companyId} entityType="intake_review" recordId={current.id}/>
        {canApprove && <ReviewSourceImage key={companyId + ":" + current.id} companyId={companyId} taskId={current.id} />}
        <div className="review-summary"><span><strong>{String(editExtraction.customerName ?? current.company)}</strong><small>{current.customerCode ? `已匹配客户 ${current.customerCode}` : "审核通过后自动建档"}</small></span><span><strong>{money(Number(editExtraction.amountIncludingTax ?? 0))}</strong><small>含税总额</small></span><span><strong>{Math.round(Number(editExtraction.taxRate ?? 0) * 100)}%</strong><small>税率</small></span></div>
        <div className="review-fields">{reviewFieldDefinitions.map(field => { const confidence = Math.round(Number(((editExtraction.fieldConfidence ?? {}) as Record<string, number>)[field.key] ?? editExtraction.confidence ?? .9) * 100); return <label key={field.key} className={confidence < 80 ? "needs-review" : ""}><span>{field.label}{confidence < 80 && <Badge tone="amber">需确认</Badge>}</span><input disabled={!canApprove} value={formatField(field.key, editExtraction[field.key])} onChange={event => { const nextValue = parseField(field.key, event.target.value); setEditedExtractions(values => ({ ...values, [current.id]: { ...(values[current.id] ?? current.extraction), [field.key]: nextValue } })); }} /><small>{confidence}%</small></label>; })}</div>
        {currentStatementRows.length > 0 && <StatementRowsTable rows={currentStatementRows} groups={groups} editable={canApprove} onPatch={patchStatementRow} />}
        {(statementAssignmentMissing || statementUnbalanced) && <div className="statement-blocker"><AlertCircle size={16} /><span>{statementAssignmentMissing ? "仍有明细行没有选择采购主体。部门可以暂不分配。" : `明细与原表总计相差 ${money(currentStatementTotals.difference)}，请先核对。`}</span></div>}
        <div className="validation-box"><ShieldCheck size={18} /><div><strong>自动校验已完成</strong><span>税号格式、金额勾稽和重复订单将在入库前再次校验</span></div></div>
        {canApprove ? <div className="review-actions"><button className="secondary-btn" disabled={saving} onClick={reject}>退回重新识别</button><button className="primary-btn" disabled={saving || statementAssignmentMissing || statementUnbalanced} onClick={approve}><Check size={17} />{saving ? "正在入库..." : currentStatementRows.length ? "确认归属并入库" : "确认并入库"}</button></div> : <div className="permission-note"><ShieldCheck size={16} />当前角色可查看审核任务，但不能修改字段或执行入库。</div>}
      </article> : <article className="panel review-detail empty-analysis"><span><ClipboardCheck size={32} /></span><strong>暂无待审核任务</strong><p>上传订单后即可在此确认并入库。</p></article>}
    </div>
  </div>;
}

const reviewFieldDefinitions = [
  { key: "customerName", label: "客户名称" }, { key: "taxNumber", label: "统一社会信用代码" },
  { key: "customerOrderNumber", label: "订单编号" }, { key: "orderDate", label: "订单日期" },
  { key: "amountIncludingTax", label: "含税总额" }, { key: "taxRate", label: "税率" },
  { key: "bankName", label: "开户行" }, { key: "bankAccount", label: "银行账号" },
];
function formatField(key: string, value: unknown) { if (key === "taxRate") return `${Math.round(Number(value ?? 0) * 100)}`; return String(value ?? ""); }
function parseField(key: string, value: string) { if (key === "amountIncludingTax") return Number(value.replaceAll(",", "")); if (key === "taxRate") return Number(value) / 100; return value; }

function CustomersPage({ detailTarget = null, onNavigate }: { detailTarget?: EntityDetailTarget | null; onNavigate?: (target: CustomerOverviewTarget) => void }) {
  const { companyId, customers, overview, refresh } = useBackend();
  const { can } = useAccess();
  const canCreate = can("customers.write");
  const canCorrect = can("records.correct");
  const [showArchived, setShowArchived] = useState(false);
  const { groups, loading: groupsLoading, error: groupsError, reload: reloadGroups } = useCustomerGroups(companyId, showArchived, true);
  const [query, setQuery] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [showMigrationImport, setShowMigrationImport] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [importFeedback, setImportFeedback] = useState<CustomerImportFeedback | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [customerDetail, setCustomerDetail] = useState<Record<string, unknown> | null>(null);
  const [customerAudit, setCustomerAudit] = useState<AuditHistoryRow[]>([]);
  const [customerAuditHasMore, setCustomerAuditHasMore] = useState(false);
  const [customerAuditCursor, setCustomerAuditCursor] = useState<number | null>(null);
  const [customerAuditLoading, setCustomerAuditLoading] = useState(false);
  const [historicalCustomers, setHistoricalCustomers] = useState<CustomerRow[] | null>(null);
  const [groupDetail, setGroupDetail] = useState<CustomerGroup | null>(null);
  const [workspaceTab, setWorkspaceTab] = useState<"overview" | "entities" | "units" | "orders" | "business">("overview");
  const [showEntityForm, setShowEntityForm] = useState(false);
  const [showUnitForm, setShowUnitForm] = useState(false);
  const groupFields = useCustomerFields(companyId, "customer_group", showForm || Boolean(groupDetail && workspaceTab === "overview"));
  const entityFields = useCustomerFields(companyId, "customer", showForm || Boolean(customerDetail || (groupDetail && workspaceTab === "entities")));
  const unitFields = useCustomerFields(companyId, "customer_org_unit", Boolean(groupDetail && workspaceTab === "units"));
  const [selectedEntityId, setSelectedEntityId] = useState(0);
  const [selectedUnitId, setSelectedUnitId] = useState(0);
  const [unitParentId, setUnitParentId] = useState<number | null>(null);
  const [groupOrders, setGroupOrders] = useState<OrderRow[]>([]);
  const [groupOrdersLoading, setGroupOrdersLoading] = useState(false);
  const [groupOrderPage, setGroupOrderPage] = useState(1);
  const [groupOrderPageSize, setGroupOrderPageSize] = useState(20);
  const [groupOrderTotal, setGroupOrderTotal] = useState(0);
  const groupOrdersAbort = useRef<AbortController | null>(null);
  const [groupOrderDetail, setGroupOrderDetail] = useState<Record<string, unknown> | null>(null);
  const [groupOrderAudit, setGroupOrderAudit] = useState<AuditHistoryRow[]>([]);
  const [groupOrderEntityFilter, setGroupOrderEntityFilter] = useState(0);
  const [groupOrderUnitFilter, setGroupOrderUnitFilter] = useState(0);
  const [groupOrderDateFrom, setGroupOrderDateFrom] = useState("");
  const [groupOrderDateTo, setGroupOrderDateTo] = useState("");
  const listedCustomers = showArchived && historicalCustomers ? historicalCustomers : customers;
  const fallbackGroups = useMemo<CustomerGroup[]>(() => listedCustomers.map(customer => ({ id: customer.groupId ?? customer.id, code: customer.code, name: customer.groupName ?? customer.name, status: customer.status === "已归档" ? "archived" : "active", revision: 1, primaryCustomerId: customer.id, entityCount: 1, unitCount: 0, orderCount: customer.orders, totalAmount: customer.amountValue, entities: [{ id: customer.id, code: customer.code, name: customer.name, taxNumber: customer.tax, isPrimary: true, status: customer.status === "已归档" ? "archived" : "active" }], units: [] })), [listedCustomers]);
  const displayedGroups = groups.length || groupsLoading ? groups : fallbackGroups;
  const filteredGroups = useMemo(() => displayedGroups.filter(group => `${group.name}${group.code}${group.entities.map(entity => `${entity.name}${entity.taxNumber}`).join("")}${group.units.map(unit => `${unit.name}${unit.fullPath}`).join("")}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())), [displayedGroups, query]);

  async function createCustomer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!canCreate || !groupFields.ready || !entityFields.ready) return; setSaving(true); setFormError("");
    const form = new FormData(event.currentTarget);
    const body = {
      ...customerBaseInputs(form, "customer_custom_", "group_custom_"), companyId,
      customValues: readCustomerFields(form, entityFields.fields, "customer_custom_"),
      groupCustomValues: readCustomerFields(form, groupFields.fields, "group_custom_"),
    };
    try {
      const response = await apiFetch("/api/customers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(((await response.json()) as { error?: string }).error ?? "客户创建失败");
      await Promise.all([refresh(), reloadGroups()]); setShowForm(false);
    } catch (error) { setFormError(error instanceof Error ? error.message : "客户创建失败"); }
    finally { setSaving(false); }
  }
  function openImportModal() {
    setShowMigrationImport(true);
  }
  function closeImportModal() {
    if (importing) return;
    setShowImport(false);
    setImportFile(null);
    setImportFeedback(null);
  }
  async function importCustomers() {
    if (!canCreate || importing) return;
    if (!importFile) {
      setImportFeedback({ tone: "error", message: "请先选择 CSV 文件" });
      return;
    }
    if (!importFile.name.toLocaleLowerCase().endsWith(".csv")) {
      setImportFeedback({ tone: "error", message: "文件扩展名必须是 .csv" });
      return;
    }
    if (importFile.size > CUSTOMER_IMPORT_MAX_BYTES) {
      setImportFeedback({ tone: "error", message: `CSV 文件不能超过 ${Math.floor(CUSTOMER_IMPORT_MAX_BYTES / 1024)} KiB` });
      return;
    }
    setImporting(true);
    setImportFeedback(null);
    try {
      const response = await apiFetch(`/api/customers/import?companyId=${companyId}`, {
        method: "POST",
        headers: { "Content-Type": "text/csv;charset=utf-8" },
        body: importFile,
      });
      const payload = await response.json() as {
        error?: string;
        rowCount?: number;
        errorCount?: number;
        errors?: CustomerImportError[];
        errorsTruncated?: boolean;
        import?: { id: string; rowCount: number; importedCount: number };
      };
      if (!response.ok || !payload.import) {
        setImportFeedback({
          tone: "error",
          message: payload.error ?? "客户批量导入失败",
          rowCount: payload.rowCount,
          errorCount: payload.errorCount,
          errors: payload.errors,
          errorsTruncated: payload.errorsTruncated,
        });
        return;
      }
      await Promise.all([refresh(), reloadGroups()]);
      if (showArchived) await loadHistoricalCustomers();
      setImportFeedback({ tone: "success", message: `已成功导入 ${payload.import.importedCount} 条客户档案`, importedCount: payload.import.importedCount, rowCount: payload.import.rowCount });
      setImportFile(null);
      if (importInputRef.current) { const importForm = importInputRef.current.form; if (importForm) notifyWorkspaceFormSaved(importForm); importInputRef.current.value = ""; }
    } catch (error) {
      setImportFeedback({ tone: "error", message: error instanceof Error ? error.message : "客户批量导入失败" });
    } finally {
      setImporting(false);
    }
  }
  const loadGroupOrders = useCallback(async (groupId: number, options: { page?: number; pageSize?: number; customerId?: number; orgUnitId?: number; dateFrom?: string; dateTo?: string } = {}) => {
    groupOrdersAbort.current?.abort();
    const controller = new AbortController(); groupOrdersAbort.current = controller;
    setGroupOrdersLoading(true); setFormError("");
    try {
      const params = new URLSearchParams({ companyId: String(companyId), customerGroupId: String(groupId), includeCancelled: "1", page: String(options.page ?? 1), pageSize: String(options.pageSize ?? 20) });
      for (const [key, value] of Object.entries(options)) if (value) params.set(key, String(value));
      const response = await apiFetch(`/api/orders?${params}`, { cache: "no-store", signal: controller.signal });
      const payload = await response.json() as { orders?: Array<Record<string, unknown>>; total?: number; error?: string };
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(payload.error ?? "客户归属订单加载失败");
      setGroupOrders((payload.orders ?? []).map(normalizeOrderRow)); setGroupOrderTotal(payload.total ?? 0);
      const lastPage = Math.max(1, Math.ceil((payload.total ?? 0) / (options.pageSize ?? 20))); if ((options.page ?? 1) > lastPage) setGroupOrderPage(lastPage);
    } catch (reason) { if (!controller.signal.aborted) { setGroupOrders([]); setFormError(reason instanceof Error ? reason.message : "客户归属订单加载失败"); } }
    finally { if (!controller.signal.aborted) setGroupOrdersLoading(false); }
  }, [companyId]);
  const activeGroupId = groupDetail?.id;
  useEffect(() => {
    if (!activeGroupId || workspaceTab !== "orders") return;
    const timer = window.setTimeout(() => void loadGroupOrders(activeGroupId, { page: groupOrderPage, pageSize: groupOrderPageSize, customerId: groupOrderEntityFilter, orgUnitId: groupOrderUnitFilter, dateFrom: groupOrderDateFrom, dateTo: groupOrderDateTo }), 0);
    return () => { clearTimeout(timer); groupOrdersAbort.current?.abort(); };
  }, [activeGroupId, workspaceTab, groupOrderPage, groupOrderPageSize, groupOrderEntityFilter, groupOrderUnitFilter, groupOrderDateFrom, groupOrderDateTo, loadGroupOrders]);
  const openGroup = useCallback(async (
    id: number,
    tab: "overview" | "entities" | "units" | "orders" = "overview",
    targetCustomerId = 0,
    targetOrgUnitId = 0,
  ) => {
    setFormError("");
    try {
      const detail = await fetchCustomerGroup(id);
      const targetUnit = detail.units.find(unit => unit.id === targetOrgUnitId);
      const selectedCustomerId = targetUnit?.customerId
        ?? detail.entities.find(entity => entity.id === targetCustomerId)?.id
        ?? detail.primaryCustomerId
        ?? detail.entities[0]?.id
        ?? 0;
      setGroupDetail(detail); setWorkspaceTab(tab); setSelectedEntityId(selectedCustomerId); setSelectedUnitId(targetUnit?.id ?? 0); setShowEntityForm(false); setShowUnitForm(false); setGroupOrderDetail(null); setGroupOrderEntityFilter(0); setGroupOrderUnitFilter(0); setGroupOrderDateFrom(""); setGroupOrderDateTo("");
      setGroupOrderPage(1); setGroupOrders([]); setGroupOrderTotal(0);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "客户组织详情加载失败"); }
  }, []);
  async function openGroupOrder(id: number) {
    setFormError("");
    try {
      const response = await apiFetch(`/api/orders/${id}`, { cache: "no-store" });
      const payload = await response.json() as { order?: Record<string, unknown>; audit?: AuditHistoryRow[]; error?: string };
      if (!response.ok || !payload.order) throw new Error(payload.error ?? "订单详情加载失败");
      setGroupOrderDetail(payload.order); setGroupOrderAudit(payload.audit ?? []);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "订单详情加载失败"); }
  }
  async function reloadGroupWorkspace(groupId = groupDetail?.id) {
    await Promise.all([refresh(), reloadGroups()]);
    if (groupId) { setGroupDetail(await fetchCustomerGroup(groupId)); if (workspaceTab === "orders") await loadGroupOrders(groupId, { page: groupOrderPage, pageSize: groupOrderPageSize, customerId: groupOrderEntityFilter, orgUnitId: groupOrderUnitFilter, dateFrom: groupOrderDateFrom, dateTo: groupOrderDateTo }); }
  }
  async function updateGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const submittedForm = event.currentTarget; if (!groupDetail || !canCorrect || !groupFields.ready) return;
    setSaving(true); setFormError("");
    const form = new FormData(event.currentTarget);
    try {
      const response = await apiFetch(`/api/customer-groups/${groupDetail.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: form.get("name"), code: form.get("code"), customValues: readCustomerFields(form, groupFields.fields, "group_custom_"), revision: groupDetail.revision, reason: form.get("reason") }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "客户归属公司修改失败");
      notifyWorkspaceFormSaved(submittedForm);
      await reloadGroupWorkspace(groupDetail.id);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "客户归属公司修改失败"); }
    finally { setSaving(false); }
  }
  async function changeGroupStatus(restore = false) {
    if (!groupDetail || !canCorrect) return;
    if (!restore && groupDetail.entities.some(entity => entity.status !== "archived")) {
      setFormError("归档客户公司前，请先归档其下全部采购主体；历史订单和资料仍会保留");
      return;
    }
    const actionLabel = restore ? "恢复" : "归档";
    const reason = window.prompt(`请输入${actionLabel}原因（至少 4 个字，将永久保留在操作历史中）`, restore ? "恢复客户公司继续开展业务" : "客户业务结束，归档并保留全部历史资料");
    if (!reason) return;
    setSaving(true); setFormError("");
    try {
      const response = await apiFetch(`/api/customer-groups/${groupDetail.id}`, {
        method: restore ? "PATCH" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: restore ? "restore" : undefined, reason, revision: groupDetail.revision }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? `客户公司${actionLabel}失败`);
      await reloadGroupWorkspace(groupDetail.id);
    } catch (reasonValue) { setFormError(reasonValue instanceof Error ? reasonValue.message : `客户公司${actionLabel}失败`); }
    finally { setSaving(false); }
  }
  async function createProcurementEntity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const submittedForm = event.currentTarget; if (!groupDetail || !canCreate || !entityFields.ready) return;
    setSaving(true); setFormError("");
    const form = new FormData(event.currentTarget);
    const body = { ...customerBaseInputs(form, "customer_custom_"), companyId, customerGroupId: groupDetail.id,
      customValues: readCustomerFields(form, entityFields.fields, "customer_custom_") };
    try {
      const response = await apiFetch("/api/customers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "采购主体新增失败");
      notifyWorkspaceFormSaved(submittedForm);
      await reloadGroupWorkspace(groupDetail.id); setShowEntityForm(false);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "采购主体新增失败"); }
    finally { setSaving(false); }
  }
  async function updateProcurementEntity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const submittedForm = event.currentTarget; if (!groupDetail || !selectedEntityId || !canCorrect || !entityFields.ready) return;
    const entity = groupDetail.entities.find(item => item.id === selectedEntityId); if (!entity) return;
    setSaving(true); setFormError("");
    const form = new FormData(event.currentTarget);
    const values = customerBaseInputs(form, "customer_custom_");
    if (!String(values.bankAccount ?? "").trim()) delete values.bankAccount;
    try {
      const response = await apiFetch(`/api/customers/${entity.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...values, customValues: readCustomerFields(form, entityFields.fields, "customer_custom_"), version: entity.version ?? entity.revision ?? 1 }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "采购主体修改失败");
      notifyWorkspaceFormSaved(submittedForm);
      await reloadGroupWorkspace(groupDetail.id);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "采购主体修改失败"); }
    finally { setSaving(false); }
  }
  async function archiveProcurementEntity(entity: ProcurementEntity) {
    if (!groupDetail || !canCorrect || !window.confirm(`确认归档采购主体“${entity.name}”吗？历史订单不会删除。`)) return;
    const reason = window.prompt("请输入归档原因（至少 4 个字）", "该采购主体停止使用，保留历史记录"); if (!reason) return;
    setSaving(true); setFormError("");
    try {
      const response = await apiFetch(`/api/customers/${entity.id}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason, version: entity.version ?? entity.revision ?? 1 }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "采购主体归档失败");
      await reloadGroupWorkspace(groupDetail.id);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "采购主体归档失败"); }
    finally { setSaving(false); }
  }
  async function restoreProcurementEntity(entity: ProcurementEntity) {
    if (!groupDetail || !canCorrect) return;
    if (groupDetail.status === "archived") { setFormError("请先在客户概览中恢复客户公司，再恢复采购主体"); return; }
    const reason = window.prompt("请输入恢复原因（至少 4 个字，将永久保留在修改历史中）", "恢复采购主体继续开展业务"); if (!reason) return;
    setSaving(true); setFormError("");
    try {
      const response = await apiFetch(`/api/customers/${entity.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "restore", reason, version: entity.version ?? entity.revision ?? 1 }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "采购主体恢复失败");
      await reloadGroupWorkspace(groupDetail.id);
    } catch (reasonValue) { setFormError(reasonValue instanceof Error ? reasonValue.message : "采购主体恢复失败"); }
    finally { setSaving(false); }
  }
  async function createOrgUnit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const submittedForm = event.currentTarget; if (!groupDetail || !canCreate || !unitFields.ready) return;
    setSaving(true); setFormError("");
    const form = new FormData(event.currentTarget);
    if (!String(form.get("code") ?? "").trim()) { setFormError("请填写部门编码"); setSaving(false); return; }
    try {
      const response = await apiFetch(`/api/customer-groups/${groupDetail.id}/org-units`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ customerId: Number(form.get("customerId")), parentId: form.get("parentId") ? Number(form.get("parentId")) : null, code: form.get("code"), name: form.get("name"), unitType: form.get("unitType") || "department", customValues: readCustomerFields(form, unitFields.fields, "unit_custom_") }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "部门新增失败");
      notifyWorkspaceFormSaved(submittedForm);
      await reloadGroupWorkspace(groupDetail.id); setShowUnitForm(false); setUnitParentId(null);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "部门新增失败"); }
    finally { setSaving(false); }
  }
  async function updateOrgUnit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const submittedForm = event.currentTarget; if (!groupDetail || !selectedUnitId || !canCorrect || !unitFields.ready) return;
    const unit = groupDetail.units.find(item => item.id === selectedUnitId); if (!unit) return;
    setSaving(true); setFormError(""); const form = new FormData(event.currentTarget);
    if (!String(form.get("code") ?? "").trim()) { setFormError("请填写部门编码"); setSaving(false); return; }
    try {
      const response = await apiFetch(`/api/customer-org-units/${unit.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ customerId: unit.customerId, parentId: form.get("parentId") ? Number(form.get("parentId")) : null, code: form.get("code"), name: form.get("name"), unitType: form.get("unitType"), sortOrder: unit.sortOrder ?? 0, customValues: readCustomerFields(form, unitFields.fields, "unit_custom_"), revision: unit.revision, reason: form.get("reason") }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "部门修改失败");
      notifyWorkspaceFormSaved(submittedForm);
      await reloadGroupWorkspace(groupDetail.id);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "部门修改失败"); }
    finally { setSaving(false); }
  }
  async function changeOrgUnitStatus(unit: CustomerOrgUnit, restore = false) {
    if (!groupDetail || !canCorrect) return;
    const reason = window.prompt(`请输入${restore ? "恢复" : "归档"}原因（至少 4 个字）`, restore ? "恢复部门继续使用" : "部门停止使用，保留历史记录"); if (!reason) return;
    setSaving(true); setFormError("");
    try {
      const response = await apiFetch(`/api/customer-org-units/${unit.id}`, { method: restore ? "PATCH" : "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: restore ? "restore" : undefined, reason, revision: unit.revision }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? `部门${restore ? "恢复" : "归档"}失败`);
      await reloadGroupWorkspace(groupDetail.id);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : `部门${restore ? "恢复" : "归档"}失败`); }
    finally { setSaving(false); }
  }
  const openCustomer = useCallback(async (id: number) => {
    setFormError("");
    const response = await apiFetch(`/api/customers/${id}`);
    const payload = await response.json() as { customer?: Record<string, unknown>; audit?: AuditHistoryRow[]; auditHasMore?: boolean; auditNextCursor?: number | null; error?: string };
    if (response.ok && payload.customer) { setCustomerDetail(payload.customer); setCustomerAudit(payload.audit ?? []); setCustomerAuditHasMore(Boolean(payload.auditHasMore)); setCustomerAuditCursor(payload.auditNextCursor ?? null); } else setFormError(payload.error ?? "客户资料加载失败");
  }, []);
  useEffect(() => {
    if (!detailTarget || detailTarget.kind === "order" || groupsLoading) return;
    const directGroupId = Number(detailTarget.customerGroupId ?? (detailTarget.kind === "customer_group" ? detailTarget.id : 0));
    const targetCustomerId = Number(detailTarget.customerId ?? (detailTarget.kind === "customer" || detailTarget.kind === "customer_entity" ? detailTarget.id : 0));
    const targetOrgUnitId = Number(detailTarget.orgUnitId ?? (detailTarget.kind === "org_unit" ? detailTarget.id : 0));
    const matchedGroup = displayedGroups.find(group => group.id === directGroupId || group.entities.some(entity => entity.id === targetCustomerId));
    const targetGroupId = matchedGroup?.id ?? directGroupId;
    const timer = window.setTimeout(() => {
      if (targetGroupId) void openGroup(
        targetGroupId,
        detailTarget.kind === "org_unit" ? "units" : detailTarget.kind === "customer_entity" ? "entities" : "overview",
        targetCustomerId,
        targetOrgUnitId,
      );
      else if (detailTarget.kind === "customer") void openCustomer(detailTarget.id);
      else if (targetCustomerId) void openCustomer(targetCustomerId);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [detailTarget, displayedGroups, groupsLoading, openCustomer, openGroup]);
  async function loadOlderCustomerAudit() {
    if (!customerDetail || !customerAuditCursor || customerAuditLoading) return;
    setCustomerAuditLoading(true); setFormError("");
    try {
      const response = await apiFetch(`/api/customers/${customerDetail.id}?beforeAuditId=${customerAuditCursor}`, { cache: "no-store" });
      const payload = await response.json() as { audit?: AuditHistoryRow[]; auditHasMore?: boolean; auditNextCursor?: number | null; error?: string };
      if (!response.ok || !payload.audit) throw new Error(payload.error ?? "更早的客户修改历史加载失败");
      setCustomerAudit(current => mergeHistoryRows(current, payload.audit!));
      setCustomerAuditHasMore(Boolean(payload.auditHasMore));
      setCustomerAuditCursor(payload.auditNextCursor ?? null);
    } catch (error) { setFormError(error instanceof Error ? error.message : "更早的客户修改历史加载失败"); }
    finally { setCustomerAuditLoading(false); }
  }
  async function updateCustomer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!customerDetail || !canCorrect || !entityFields.ready) return; setSaving(true); setFormError("");
    try {
      const form = new FormData(event.currentTarget);
      const values = customerBaseInputs(form, "customer_custom_");
      if (!String(values.bankAccount ?? "").trim()) delete values.bankAccount;
      const body = { ...values, customValues: readCustomerFields(form, entityFields.fields, "customer_custom_"), version: Number(customerDetail.version) };
      const response = await apiFetch(`/api/customers/${customerDetail.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(((await response.json()) as { error?: string }).error ?? "客户修改失败");
      await Promise.all([refresh(), reloadGroups()]); if (showArchived) await loadHistoricalCustomers(); setCustomerDetail(null);
    } catch (error) { setFormError(error instanceof Error ? error.message : "客户修改失败"); }
    finally { setSaving(false); }
  }
  async function archiveCustomer() {
    if (!customerDetail || !canCorrect || !window.confirm(`确认归档客户“${customerDetail.name}”吗？有未完成订单时系统会阻止归档。`)) return;
    const reason = window.prompt("请输入归档原因（至少 4 个字，将永久保留在修改历史中）", "客户业务结束，归档保留历史数据");
    if (!reason) return;
    setSaving(true); setFormError("");
    try {
      const response = await apiFetch(`/api/customers/${customerDetail.id}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason, version: Number(customerDetail.version) }) });
      if (!response.ok) throw new Error(((await response.json()) as { error?: string }).error ?? "客户归档失败");
      await refresh(); if (showArchived) await loadHistoricalCustomers(); setCustomerDetail(null);
    } catch (error) { setFormError(error instanceof Error ? error.message : "客户归档失败"); }
    finally { setSaving(false); }
  }
  async function restoreCustomer() {
    if (!customerDetail || !canCorrect) return;
    const reason = window.prompt("请输入恢复原因（至少 4 个字，将永久保留在修改历史中）", "恢复客户继续开展业务");
    if (!reason) return;
    setSaving(true); setFormError("");
    try {
      const response = await apiFetch(`/api/customers/${customerDetail.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "restore", reason, version: Number(customerDetail.version) }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "客户恢复失败");
      await refresh(); await loadHistoricalCustomers(); setCustomerDetail(null);
    } catch (error) { setFormError(error instanceof Error ? error.message : "客户恢复失败"); }
    finally { setSaving(false); }
  }
  async function loadHistoricalCustomers() {
    const response = await apiFetch(`/api/customers?companyId=${companyId}&includeArchived=1`, { cache: "no-store" });
    const payload = await response.json() as { customers?: Array<Record<string, unknown>>; error?: string };
    if (!response.ok) throw new Error(payload.error ?? "历史客户加载失败");
    setHistoricalCustomers((payload.customers ?? []).map(row => ({ id: Number(row.id), code: String(row.code), name: String(row.name), tax: String(row.tax_number ?? ""), contact: String(row.contact_name ?? ""), phone: String(row.contact_phone ?? ""), orders: Number(row.order_count), amount: money(Number(row.total_amount)), amountValue: Number(row.total_amount), status: String(row.status) === "archived" ? "已归档" : String(row.status) === "needs_update" ? "待更新" : "正常" })));
  }
  async function toggleArchived() {
    const next = !showArchived;
    setShowArchived(next);
    if (next && !historicalCustomers) try { await loadHistoricalCustomers(); } catch (error) { setFormError(error instanceof Error ? error.message : "历史客户加载失败"); }
  }
  const selectedEntity = groupDetail?.entities.find(entity => entity.id === selectedEntityId) ?? groupDetail?.entities[0];
  const selectedUnit = groupDetail?.units.find(unit => unit.id === selectedUnitId);
  const groupOrderItems = groupOrderDetail ? (Array.isArray(groupOrderDetail.items) ? groupOrderDetail.items : Array.isArray(groupOrderDetail.lines) ? groupOrderDetail.lines : Array.isArray(groupOrderDetail.orderLines) ? groupOrderDetail.orderLines : []) as Array<Record<string, unknown>> : [];
  return <div className="page-stack">
    <SectionTitle eyebrow="客户主数据" title="客户档案" action={canCreate ? <button className="primary-btn" onClick={() => setShowForm(true)}><Plus size={17} />新建客户</button> : undefined} />
    <div className="submetrics"><div><span>客户公司</span><strong>{displayedGroups.length}</strong></div><div><span>采购主体</span><strong>{displayedGroups.reduce((sum, group) => sum + group.entityCount, 0)}</strong></div><div><span>部门节点</span><strong>{displayedGroups.reduce((sum, group) => sum + group.unitCount, 0)}</strong></div><div><span>资料待完善</span><strong>{overview.customerRiskCount}</strong></div></div>
    <article className="panel"><div className="table-toolbar"><label className="search-box"><Search size={16} /><input aria-label="搜索客户" placeholder="搜索客户公司、采购主体、部门或税号" value={query} onChange={e => setQuery(e.target.value)} /></label><div className="button-row">{canCorrect && <button className="icon-text-btn" onClick={() => void toggleArchived()}><Filter size={16} />{showArchived ? "隐藏已归档" : "显示已归档"}</button>}{canCorrect && <button className="icon-text-btn" onClick={openImportModal}><Sparkles size={16} />AI 智能导入</button>}</div></div>
      {(groupsError || formError) && !groupDetail && <p className="form-error">{groupsError || formError}</p>}
      <CustomerColumnsTable<CustomerGroup> tableId="customers.groups" customEntityType="customer_group" tableLabel="客户归属公司"
        rowKey="id" rows={filteredGroups} loading={groupsLoading} columns={[
          { key: "name", label: "客户归属公司", defaultWidth: 240, requiredVisible: true, render: group =>
            <div className="company-cell"><span>{group.name.slice(0, 1)}</span><div><strong>{group.name}</strong><small>{group.code}</small></div></div> },
          { key: "structure", label: "组织结构", defaultWidth: 150, render: group =>
            <><strong>{group.entityCount} 个采购主体</strong><small className="block-small">{group.unitCount} 个部门节点</small></> },
          { key: "primary", label: "主要采购主体", defaultWidth: 235, render: group => {
            const primary = group.entities.find(entity => entity.id === group.primaryCustomerId) ?? group.entities.find(entity => entity.isPrimary) ?? group.entities[0];
            return <><strong>{primary?.name ?? "尚未设置"}</strong><small className="block-small mono-cell">{primary?.taxNumber ?? ""}</small></>;
          } },
          { key: "orders", label: "订单数", defaultWidth: 95, render: group => group.orderCount },
          { key: "total", label: "累计成交", defaultWidth: 146, render: group => <strong>{money(group.totalAmount)}</strong> },
          { key: "status", label: "状态", defaultWidth: 100, render: group =>
            <Badge tone={group.status === "active" ? "green" : "gray"}>{group.status === "active" ? "正常" : "已归档"}</Badge> },
          { key: "action", label: "操作", defaultWidth: 135, requiredVisible: true, render: group =>
            <button className="small-btn" onClick={() => void openGroup(group.id)}>{canCorrect ? <Pencil size={13} /> : <Eye size={13} />}{canCorrect ? "管理组织" : "查看组织"}</button> },
        ]} />
      {groupsLoading && <div className="customer-group-loading"><span className="auth-loader" />正在加载客户组织...</div>}
    </article>
    {showForm && <GuardedModalLayer busy={saving} onClose={() => setShowForm(false)} className="modal-layer" role="dialog" aria-modal="true" aria-label="新建客户"><button data-dialog-dismiss className="modal-backdrop" aria-label="关闭" onClick={() => setShowForm(false)} /><form className="modal-card" onSubmit={createCustomer}><div className="panel-title"><div><span className="eyebrow">客户主数据</span><h2>新建客户档案</h2></div><button disabled={saving} data-dialog-dismiss type="button" className="icon-only" onClick={() => setShowForm(false)}><X size={19} /></button></div><div className="form-grid"><label><span>客户名称 *</span><input disabled={saving} name="name" required placeholder="请输入营业执照全称" /></label><label><span>统一社会信用代码</span><input disabled={saving} name="taxNumber" maxLength={20} placeholder="可暂不填写；补齐前不能开票" /><small className="field-help">未填写时档案会标记为“待更新”。</small></label><label><span>联系人</span><input disabled={saving} name="contactName" placeholder="联系人姓名" /></label><label><span>联系电话</span><input disabled={saving} name="contactPhone" placeholder="手机或座机" /></label><label className="wide"><span>开票地址</span><input disabled={saving} name="invoiceAddress" placeholder="开票资料中的注册地址" /></label><label><span>开户行</span><input disabled={saving} name="bankName" placeholder="开户银行" /></label><label><span>银行账号</span><input disabled={saving} name="bankAccount" placeholder="系统将加密保存" /></label></div>
        <CustomerFieldsEditor {...groupFields} onRetry={groupFields.retry} title="客户公司自定义字段" prefix="group_custom_" />
        <CustomerFieldsEditor {...entityFields} onRetry={entityFields.retry} title="采购主体自定义字段" prefix="customer_custom_" />
        {formError && <p className="form-error">{formError}</p>}<div className="review-actions"><button disabled={saving} data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setShowForm(false)}>取消</button><button className="primary-btn" disabled={saving || !groupFields.ready || !entityFields.ready}>{saving ? "正在保存..." : "保存客户"}</button></div></form></GuardedModalLayer>}
    <DataMigrationImportModal
      open={showMigrationImport}
      companyId={companyId}
      targetType="customers"
      onClose={() => setShowMigrationImport(false)}
      onCompleted={async () => {
        await Promise.all([refresh(), reloadGroups()]);
        if (showArchived) await loadHistoricalCustomers();
      }}
    />
    {showImport && <GuardedModalLayer busy={importing} onClose={closeImportModal} className="modal-layer" role="dialog" aria-modal="true" aria-label="批量导入客户">
      <button data-dialog-dismiss className="modal-backdrop" aria-label="关闭" disabled={importing} onClick={closeImportModal} />
      <form className="modal-card modal-wide customer-import-modal" onSubmit={event => event.preventDefault()}>
        <div className="panel-title"><div><span className="eyebrow">客户主数据</span><h2>CSV 批量导入</h2><p>系统会先完成全文件校验和去重，只有全部通过才会一次性入库。</p></div><button data-dialog-dismiss type="button" className="icon-only" disabled={importing} onClick={closeImportModal}><X size={19} /></button></div>
        <div className="customer-import-rules"><ShieldCheck size={19} /><div><strong>安全导入规则</strong><span>仅导入当前公司；最多 {CUSTOMER_IMPORT_MAX_ROWS} 条、{Math.floor(CUSTOMER_IMPORT_MAX_BYTES / 1024)} KiB；银行账号加密保存；成功或失败都留存操作日记。</span></div></div>
        <div className="customer-import-template"><div><FileText size={18} /><span><strong>先使用标准模板</strong><small>客户名称必填；税号可留空，留空档案会标记为待更新且不能开票。请保存为 UTF-8 CSV。</small></span></div><button type="button" className="icon-text-btn" onClick={downloadCustomerImportTemplate}><Download size={15} />下载模板</button></div>
        <label className={`customer-import-file ${importFile ? "has-file" : ""}`}>
          <input ref={importInputRef} type="file" accept=".csv,text/csv" disabled={importing} onChange={event => { const file = event.target.files?.[0] ?? null; setImportFile(file); setImportFeedback(null); }} />
          <span><UploadCloud size={25} /></span><div><strong>{importFile ? importFile.name : "选择要导入的 CSV 文件"}</strong><small>{importFile ? `${Math.max(1, Math.ceil(importFile.size / 1024))} KiB · 点击可重新选择` : "支持 Excel 另存为的 UTF-8 CSV"}</small></div>
        </label>
        {importFeedback && <div className={`customer-import-feedback is-${importFeedback.tone}`}>
          {importFeedback.tone === "success" ? <CheckCircle2 size={20} /> : <AlertCircle size={20} />}
          <div><strong>{importFeedback.tone === "success" ? "导入完成" : "导入未执行"}</strong><span>{importFeedback.message}</span>{importFeedback.errorCount ? <small>共发现 {importFeedback.errorCount} 个问题，已导入 0 条。</small> : null}</div>
        </div>}
        {importFeedback?.errors?.length ? <div className="customer-import-errors"><header><strong>需要修正的内容</strong><small>行号按 CSV 文件计算</small></header><div>{importFeedback.errors.map((error, index) => <p key={`${error.row}-${error.field}-${index}`}><code>第 {error.row} 行</code><strong>{error.field}</strong><span>{error.message}</span></p>)}</div>{importFeedback.errorsTruncated && <footer>错误较多，此处仅显示前 {importFeedback.errors.length} 项。</footer>}</div> : null}
        <div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" disabled={importing} onClick={closeImportModal}>{importFeedback?.tone === "success" ? "完成" : "取消"}</button><button type="button" className="primary-btn" disabled={importing || !importFile} onClick={() => void importCustomers()}><UploadCloud size={16} />{importing ? "正在校验并导入..." : "开始导入"}</button></div>
      </form>
    </GuardedModalLayer>}
    {groupDetail && <GuardedModalLayer key={groupDetail.id} busy={saving} onClose={() => setGroupDetail(null)} className="modal-layer customer-workspace-layer" role="dialog" aria-modal="true" aria-label="客户组织详情">
      <button data-dialog-dismiss className="modal-backdrop" aria-label="关闭" onClick={() => setGroupDetail(null)} />
      <section className="modal-card customer-workspace">
        <div className="panel-title customer-workspace-head"><div><span className="eyebrow">{groupDetail.code}</span><h2>{groupDetail.name}</h2></div><button data-dialog-dismiss type="button" className="icon-only" onClick={() => setGroupDetail(null)}><X size={19} /></button></div>
        <div className="detail-summary four"><span><small>采购主体</small><strong>{groupDetail.entityCount}</strong></span><span><small>部门节点</small><strong>{groupDetail.unitCount}</strong></span><span><small>累计订单</small><strong>{groupDetail.orderCount}</strong></span><span><small>累计成交</small><strong>{money(groupDetail.totalAmount)}</strong></span></div>
        <nav data-dialog-navigation className="customer-workspace-tabs" aria-label="客户档案二级导航"><button className={workspaceTab === "overview" ? "active" : ""} onClick={() => setWorkspaceTab("overview")}>客户概览</button><button className={workspaceTab === "entities" ? "active" : ""} onClick={() => setWorkspaceTab("entities")}>采购主体 <span>{groupDetail.entityCount}</span></button><button className={workspaceTab === "units" ? "active" : ""} onClick={() => setWorkspaceTab("units")}>部门架构 <span>{groupDetail.unitCount}</span></button><button className={workspaceTab === "orders" ? "active" : ""} onClick={() => setWorkspaceTab("orders")}>归属订单 <span>{groupDetail.orderCount}</span></button><button className={workspaceTab === "business" ? "active" : ""} onClick={() => setWorkspaceTab("business")}>客户业务全览</button></nav>
        {workspaceTab === "business" && <div className="customer-workspace-pane"><label className="form-grid" data-workspace-filter><span>采购主体</span><select aria-label="业务全览采购主体" value={selectedEntity?.id ?? ""} onChange={event => setSelectedEntityId(Number(event.target.value))}>{groupDetail.entities.map(entity => <option key={entity.id} value={entity.id}>{entity.name}</option>)}</select></label>{selectedEntity ? <CustomerOverviewPanel companyId={companyId} customerId={selectedEntity.id} onNavigate={onNavigate ? target => { if (!confirmWorkspaceNavigation("customers")) return; setGroupDetail(null); onNavigate(target); } : undefined} /> : <p>此客户公司尚无采购主体。</p>}</div>}
        {workspaceTab === "overview" && <form key={`${groupDetail.id}:${groupDetail.revision}`} className="customer-workspace-pane" onSubmit={updateGroup}>
          <div className="panel-title"><div><span className="eyebrow">客户归属</span><h3>客户公司资料</h3></div><Badge tone={groupDetail.status === "active" ? "green" : "gray"}>{groupDetail.status === "active" ? "正常" : "已归档"}</Badge></div>
          <fieldset disabled={!canCorrect || groupDetail.status === "archived"} className="settings-fieldset"><div className="form-grid"><label><span>客户公司名称 *</span><input disabled={saving} name="name" required maxLength={200} defaultValue={groupDetail.name} /></label><label><span>客户公司编号 *</span><input disabled={saving} name="code" required maxLength={40} defaultValue={groupDetail.code} /></label>{canCorrect && groupDetail.status !== "archived" && <label className="wide"><span>修改原因 *</span><textarea disabled={saving} name="reason" required minLength={4} maxLength={500} rows={3} placeholder="说明修改依据" /></label>}</div>
            <CustomerFieldsEditor {...groupFields} onRetry={groupFields.retry} values={groupDetail.customValues} title="客户公司自定义字段" prefix="group_custom_" /></fieldset>
          {canCorrect && <div className="review-actions split-actions">{groupDetail.status === "archived" ? <button type="button" className="secondary-btn" disabled={saving} onClick={() => void changeGroupStatus(true)}>恢复客户公司</button> : <button type="button" className="danger-btn" disabled={saving || groupDetail.entities.some(entity => entity.status !== "archived")} title={groupDetail.entities.some(entity => entity.status !== "archived") ? "请先归档全部采购主体" : "归档客户公司并保留历史资料"} onClick={() => void changeGroupStatus()}><Trash2 size={14} />归档客户公司</button>}<span />{groupDetail.status !== "archived" && <button className="primary-btn" disabled={saving || !groupFields.ready}>{saving ? "正在保存..." : "保存客户公司资料"}</button>}</div>}
          {groupDetail.status !== "archived" && groupDetail.entities.some(entity => entity.status !== "archived") && canCorrect && <p className="field-help">归档客户公司前，需要先归档其下全部采购主体；订单、报表和修改历史不会删除。</p>}
        </form>}
        {workspaceTab === "entities" && <div className="customer-entity-layout"><aside data-dialog-navigation><div className="customer-subpane-title"><strong>采购主体</strong><CustomerFieldSetup companyId={companyId} entityType="customer" label="列设置" />{canCreate && groupDetail.status !== "archived" && <button type="button" onClick={() => setShowEntityForm(true)}><Plus size={14} />新增</button>}</div>{groupDetail.entities.map(entity => <button type="button" key={entity.id} className={`${selectedEntity?.id === entity.id ? "is-selected" : ""} ${entity.status === "archived" ? "is-archived" : ""}`} onClick={() => { setSelectedEntityId(entity.id); setShowEntityForm(false); }}><span>{entity.name.slice(0, 1)}</span><div><strong>{entity.name}</strong><small>{entity.taxNumber || entity.code}</small><CustomerFieldSummary fields={entityFields.fields} values={entity.customValues} /></div>{entity.isPrimary && <Badge tone="blue">主主体</Badge>}</button>)}</aside><section className="customer-workspace-pane">
          {showEntityForm ? <form onSubmit={createProcurementEntity}><div className="panel-title"><div><span className="eyebrow">新增采购主体</span><h3>主体与开票资料</h3></div><button disabled={saving} data-dialog-dismiss type="button" className="icon-only" onClick={() => setShowEntityForm(false)}><X size={17} /></button></div><div className="form-grid"><label className="wide"><span>主体全称 *</span><input disabled={saving} name="name" required maxLength={200} /></label><label><span>统一社会信用代码</span><input disabled={saving} name="taxNumber" maxLength={20} placeholder="可暂不填写" /><small className="field-help">补齐有效税号后才能发起开票。</small></label><label><span>联系人</span><input disabled={saving} name="contactName" maxLength={100} /></label><label><span>联系电话</span><input disabled={saving} name="contactPhone" maxLength={50} /></label><label className="wide"><span>开票地址</span><input disabled={saving} name="invoiceAddress" maxLength={500} /></label><label><span>开票电话</span><input disabled={saving} name="invoicePhone" maxLength={50} /></label><label><span>开户行</span><input disabled={saving} name="bankName" maxLength={500} /></label><label className="wide"><span>银行账号</span><input disabled={saving} name="bankAccount" autoComplete="off" /></label></div>
            <CustomerFieldsEditor {...entityFields} onRetry={entityFields.retry} title="采购主体自定义字段" prefix="customer_custom_" />
            <div className="review-actions"><button disabled={saving} data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setShowEntityForm(false)}>取消</button><button className="primary-btn" disabled={saving || !entityFields.ready}>{saving ? "正在保存..." : "新增采购主体"}</button></div></form> : selectedEntity ? <form key={`${selectedEntity.id}-${selectedEntity.revision}`} onSubmit={updateProcurementEntity}><div className="panel-title"><div><span className="eyebrow">{selectedEntity.code}</span><h3>{selectedEntity.name}</h3></div><div className="button-row">{selectedEntity.isPrimary && <Badge tone="blue">主主体</Badge>}<Badge tone={selectedEntity.status === "active" ? "green" : selectedEntity.status === "needs_update" ? "orange" : "gray"}>{selectedEntity.status === "active" ? "正常" : selectedEntity.status === "needs_update" ? "待更新" : "已归档"}</Badge></div></div><fieldset disabled={!canCorrect || selectedEntity.status === "archived" || groupDetail.status === "archived"} className="settings-fieldset"><div className="form-grid"><label className="wide"><span>主体全称 *</span><input disabled={saving} name="name" required defaultValue={selectedEntity.name} /></label><label><span>统一社会信用代码</span><input disabled={saving} name="taxNumber" maxLength={20} defaultValue={selectedEntity.taxNumber} /><small className="field-help">留空会保持“待更新”，且不能发起开票。</small></label><label><span>联系人</span><input disabled={saving} name="contactName" defaultValue={selectedEntity.contactName ?? ""} /></label><label><span>联系电话</span><input disabled={saving} name="contactPhone" defaultValue={selectedEntity.contactPhone ?? ""} /></label><label className="wide"><span>开票地址</span><input disabled={saving} name="invoiceAddress" defaultValue={selectedEntity.invoiceAddress ?? ""} /></label><label><span>开票电话</span><input disabled={saving} name="invoicePhone" defaultValue={selectedEntity.invoicePhone ?? ""} /></label><label><span>开户行</span><input disabled={saving} name="bankName" defaultValue={selectedEntity.bankName ?? ""} /></label><label className="wide"><span>银行账号</span><input disabled={saving} name="bankAccount" defaultValue="" placeholder={selectedEntity.bankAccount ? "已保存，留空不修改" : "请输入银行账号"} autoComplete="off" /></label>{canCorrect && selectedEntity.status !== "archived" && groupDetail.status !== "archived" && <label className="wide"><span>修改原因 *</span><textarea disabled={saving} name="reason" required minLength={4} maxLength={500} rows={3} /></label>}</div>
            <CustomerFieldsEditor {...entityFields} onRetry={entityFields.retry} values={selectedEntity.customValues} title="采购主体自定义字段" prefix="customer_custom_" /></fieldset>{canCorrect && <div className="review-actions split-actions">{selectedEntity.status === "archived" ? <button type="button" className="secondary-btn" disabled={saving || groupDetail.status === "archived"} title={groupDetail.status === "archived" ? "请先恢复客户公司" : "恢复采购主体"} onClick={() => void restoreProcurementEntity(selectedEntity)}>恢复采购主体</button> : <button type="button" className="danger-btn" disabled={saving} onClick={() => void archiveProcurementEntity(selectedEntity)}><Trash2 size={14} />归档主体</button>}<span />{selectedEntity.status !== "archived" && groupDetail.status !== "archived" && <button className="primary-btn" disabled={saving || !entityFields.ready}>{saving ? "正在保存..." : "保存主体资料"}</button>}</div>}</form> : null}
        </section></div>}
        {workspaceTab === "units" && <div className="customer-org-layout"><aside data-dialog-navigation><div className="customer-subpane-title"><strong>组织树</strong><CustomerFieldSetup companyId={companyId} entityType="customer_org_unit" label="列设置" />{canCreate && groupDetail.status !== "archived" && <button type="button" onClick={() => { const entityId = selectedEntityId || groupDetail.primaryCustomerId; setSelectedEntityId(entityId); setUnitParentId(null); setShowUnitForm(true); }}><Plus size={14} />部门</button>}</div><CustomerOrganizationTree group={groupDetail} unitFields={unitFields.fields} selectedUnitId={selectedUnitId} onSelect={unit => { setSelectedUnitId(unit.id); setSelectedEntityId(unit.customerId); setShowUnitForm(false); }} onAddChild={canCreate && groupDetail.status !== "archived" ? (entityId, parentId) => { setSelectedEntityId(entityId); setUnitParentId(parentId); setShowUnitForm(true); } : undefined} /></aside><section className="customer-workspace-pane">
          {showUnitForm ? <form onSubmit={createOrgUnit}><div className="panel-title"><div><span className="eyebrow">新增组织节点</span><h3>{unitParentId ? "新增下级部门" : "新增部门"}</h3></div><button disabled={saving} data-dialog-dismiss type="button" className="icon-only" onClick={() => setShowUnitForm(false)}><X size={17} /></button></div><div className="form-grid"><label><span>所属采购主体 *</span><select disabled={saving} name="customerId" required value={selectedEntityId || ""} onChange={event => setSelectedEntityId(Number(event.target.value))}>{groupDetail.entities.filter(entity => entity.status !== "archived").map(entity => <option key={entity.id} value={entity.id}>{entity.name}</option>)}</select></label><label><span>上级部门</span><select disabled={saving} name="parentId" value={unitParentId ?? ""} onChange={event => setUnitParentId(event.target.value ? Number(event.target.value) : null)}><option value="">无（主体直属）</option>{groupDetail.units.filter(unit => unit.customerId === selectedEntityId && unit.status !== "archived").map(unit => <option key={unit.id} value={unit.id}>{unit.fullPath || unit.name}</option>)}</select></label><label><span>部门名称 *</span><input disabled={saving} name="name" required maxLength={120} /></label><label><span>部门编码 *</span><input disabled={saving} name="code" required maxLength={40} /></label><label><span>节点类型</span><select disabled={saving} name="unitType" defaultValue="department"><option value="division">事业部</option><option value="department">部门</option><option value="team">团队</option><option value="cost_center">成本中心</option></select></label></div>
            <CustomerFieldsEditor {...unitFields} onRetry={unitFields.retry} title="部门自定义字段" prefix="unit_custom_" />
            <div className="review-actions"><button disabled={saving} data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setShowUnitForm(false)}>取消</button><button className="primary-btn" disabled={saving || !unitFields.ready}>{saving ? "正在保存..." : "新增部门"}</button></div></form> : selectedUnit ? <form key={`${selectedUnit.id}-${selectedUnit.revision}`} onSubmit={updateOrgUnit}><div className="panel-title"><div><span className="eyebrow">{selectedUnit.fullPath}</span><h3>{selectedUnit.name}</h3></div><Badge tone={selectedUnit.status === "active" ? "green" : "gray"}>{selectedUnit.status === "active" ? "正常" : "已归档"}</Badge></div><fieldset disabled={!canCorrect || selectedUnit.status === "archived" || groupDetail.status === "archived"} className="settings-fieldset"><div className="form-grid"><label><span>所属采购主体 *</span><select name="customerId" required disabled defaultValue={selectedUnit.customerId} title="部门不能跨采购主体移动">{groupDetail.entities.map(entity => <option key={entity.id} value={entity.id}>{entity.name}</option>)}</select></label><label><span>上级部门</span><select disabled={saving} name="parentId" defaultValue={selectedUnit.parentId ?? ""}><option value="">无（主体直属）</option>{groupDetail.units.filter(unit => unit.customerId === selectedUnit.customerId && unit.id !== selectedUnit.id && unit.status !== "archived").map(unit => <option key={unit.id} value={unit.id}>{unit.fullPath || unit.name}</option>)}</select></label><label><span>部门名称 *</span><input disabled={saving} name="name" required defaultValue={selectedUnit.name} /></label><label><span>部门编码 *</span><input disabled={saving} name="code" required defaultValue={selectedUnit.code} /></label><label><span>节点类型</span><select disabled={saving} name="unitType" defaultValue={selectedUnit.unitType}><option value="division">事业部</option><option value="department">部门</option><option value="team">团队</option><option value="cost_center">成本中心</option></select></label>{canCorrect && selectedUnit.status !== "archived" && groupDetail.status !== "archived" && <label className="wide"><span>修改原因 *</span><textarea disabled={saving} name="reason" required minLength={4} maxLength={500} rows={3} /></label>}</div>
            <CustomerFieldsEditor {...unitFields} onRetry={unitFields.retry} values={selectedUnit.customValues} title="部门自定义字段" prefix="unit_custom_" /></fieldset>{canCorrect && <div className="review-actions split-actions">{selectedUnit.status === "archived" ? <button type="button" className="secondary-btn" disabled={saving || groupDetail.status === "archived"} title={groupDetail.status === "archived" ? "请先恢复客户公司" : "恢复部门"} onClick={() => void changeOrgUnitStatus(selectedUnit, true)}>恢复部门</button> : <button type="button" className="danger-btn" disabled={saving} onClick={() => void changeOrgUnitStatus(selectedUnit)}><Trash2 size={14} />归档部门</button>}<span />{selectedUnit.status !== "archived" && groupDetail.status !== "archived" && <button className="primary-btn" disabled={saving || !unitFields.ready}>{saving ? "正在保存..." : "保存部门"}</button>}</div>}</form> : <div className="customer-org-empty"><Users size={28} /><strong>选择一个部门查看资料</strong><span>可在左侧采购主体下新增部门或多级下级部门。</span></div>}
        </section></div>}
        {workspaceTab === "orders" && <section className="customer-workspace-pane customer-order-workspace"><div className="customer-order-filters" data-workspace-filter><label><span>采购主体</span><select value={groupOrderEntityFilter || ""} onChange={event => { setGroupOrderEntityFilter(Number(event.target.value)); setGroupOrderUnitFilter(0); setGroupOrderPage(1); }}><option value="">全部主体</option>{groupDetail.entities.map(entity => <option key={entity.id} value={entity.id}>{entity.name}</option>)}</select></label><label><span>部门</span><select value={groupOrderUnitFilter || ""} onChange={event => { setGroupOrderUnitFilter(Number(event.target.value)); setGroupOrderPage(1); }}><option value="">全部部门</option>{groupDetail.units.filter(unit => !groupOrderEntityFilter || unit.customerId === groupOrderEntityFilter).map(unit => <option key={unit.id} value={unit.id}>{unit.fullPath || unit.name}</option>)}</select></label><label><span>开始日期</span><input type="date" value={groupOrderDateFrom} onChange={event => { setGroupOrderDateFrom(event.target.value); setGroupOrderPage(1); }} /></label><label><span>结束日期</span><input type="date" value={groupOrderDateTo} onChange={event => { setGroupOrderDateTo(event.target.value); setGroupOrderPage(1); }} /></label><button type="button" className="icon-text-btn" disabled={groupOrdersLoading} onClick={() => void loadGroupOrders(groupDetail.id, { page: groupOrderPage, pageSize: groupOrderPageSize, customerId: groupOrderEntityFilter, orgUnitId: groupOrderUnitFilter, dateFrom: groupOrderDateFrom, dateTo: groupOrderDateTo })}><Activity size={14} />刷新</button></div>
          {groupOrderDetail && <article className="customer-order-detail"><div className="panel-title"><div><span className="eyebrow">订单详情 · V{String(groupOrderDetail.revision ?? 1)}</span><h3>{String(groupOrderDetail.no ?? groupOrderDetail.orderNumber ?? "")}</h3></div><button type="button" className="icon-only" onClick={() => setGroupOrderDetail(null)}><X size={17} /></button></div><div className="order-owner-strip"><span><small>客户公司</small><strong>{String(groupOrderDetail.groupName ?? groupDetail.name)}</strong></span><span><small>采购主体</small><strong>{String(groupOrderDetail.entityName ?? groupOrderDetail.customerName ?? "—")}</strong></span><span><small>部门</small><strong>{String(groupOrderDetail.orgUnitPath ?? groupOrderDetail.orgUnitName ?? "未分配部门")}</strong></span></div><div className="customer-order-source"><Database size={15} /><span><small>来源总表 / 原始文件</small><strong>{String(groupOrderDetail.sourceDocumentName ?? groupOrderDetail.sourceName ?? groupOrderDetail.originalName ?? "手工录入")}</strong><em>{String(groupOrderDetail.sourceDocumentId ?? groupOrderDetail.documentId ?? groupOrderDetail.sourceDocumentId ?? "")}</em></span></div><div className="data-table-wrap"><table className="data-table customer-order-items"><thead><tr><th>商品/项目</th><th>部门归属</th><th>数量</th><th>含税单价</th><th>含税金额</th><th>税率</th><th>税额</th></tr></thead><tbody>{groupOrderItems.map((item, index) => <tr key={String(item.id ?? item.rowKey ?? index)}><td><strong>{String(item.productName ?? item.name ?? item.itemName ?? "未填写商品")}</strong></td><td>{String(item.orgUnitPath ?? item.departmentName ?? groupOrderDetail.orgUnitPath ?? "—")}</td><td>{Number(item.quantity ?? 0).toLocaleString("zh-CN")}</td><td>{money(Number(item.unitPriceIncludingTax ?? item.unitPrice ?? 0))}</td><td><strong>{money(Number(item.amountIncludingTax ?? item.amount ?? 0))}</strong></td><td>{Number(item.taxRate ?? groupOrderDetail.taxRate ?? 0) * 100}%</td><td>{money(Number(item.taxAmount ?? 0))}</td></tr>)}{groupOrderItems.length === 0 && <tr><td colSpan={7}><span className="muted">该订单暂无结构化商品明细，可查看来源文件和修改历史。</span></td></tr>}</tbody></table></div><ChangeHistory rows={groupOrderAudit} orderId={Number(groupOrderDetail.id)} /></article>}
          {groupOrderDetail && <OrderMigrationTrace trace={groupOrderDetail.migrationProvenance as OrderMigrationProvenance | null | undefined} />}
          <div className="panel-title customer-order-list-head"><div><span className="eyebrow">归属订单</span><h3>订单归属信息</h3></div><Badge tone="blue">{groupOrderTotal} 笔</Badge></div>{groupOrdersLoading ? <div className="customer-group-loading"><span className="auth-loader" />正在加载订单...</div> : <OrdersTable rows={groupOrders} onSelect={id => void openGroupOrder(id)} />}<OrderListPager page={groupOrderPage} pageSize={groupOrderPageSize} total={groupOrderTotal} loading={groupOrdersLoading} onPage={setGroupOrderPage} onPageSize={value => { setGroupOrderPageSize(value); setGroupOrderPage(1); }} />
        </section>}
        {formError && <p className="form-error customer-workspace-error">{formError}</p>}
      </section>
    </GuardedModalLayer>}
    {customerDetail && <GuardedModalLayer key={`${customerDetail.id}:${customerDetail.version}`} busy={saving} onClose={() => setCustomerDetail(null)} className="modal-layer" role="dialog" aria-modal="true" aria-label="客户详情">
      <button data-dialog-dismiss className="modal-backdrop" aria-label="关闭" onClick={() => setCustomerDetail(null)} />
      <form className={`modal-card modal-wide ${canCorrect ? "" : "is-readonly"}`} onSubmit={updateCustomer}>
        <div className="panel-title"><div><span className="eyebrow">{String(customerDetail.code)}</span><h2>客户详情与开票资料</h2></div><button disabled={saving} data-dialog-dismiss type="button" className="icon-only" onClick={() => setCustomerDetail(null)}><X size={19} /></button></div>
        {!!customerDetail.mergedIntoId && <div role="status" className="field-help">此档案已归并到 {String(customerDetail.mergedIntoName)}。历史单据仍可查看。
          <button type="button" className="text-btn" onClick={() => { if (confirmWorkspaceNavigation("customers")) void openCustomer(Number(customerDetail.mergedIntoId)); }}>查看主档</button>
        </div>}
        <div className="detail-summary">{can("orders.read") && <><span><small>累计订单</small><strong>{String(customerDetail.orderCount ?? 0)}</strong></span><span><small>累计成交</small><strong>{money(Number(customerDetail.totalAmount ?? 0))}</strong></span></>}<span><small>资料版本</small><strong>V{String(customerDetail.version)}</strong></span></div>
        <fieldset disabled={!canCorrect || !!customerDetail.mergedIntoId} className="settings-fieldset"><div className="form-grid">
          <label><span>客户名称 *</span><input disabled={saving} name="name" required defaultValue={String(customerDetail.name)} /></label><label><span>统一社会信用代码</span><input disabled={saving} name="taxNumber" maxLength={20} defaultValue={String(customerDetail.taxNumber ?? "")} /><small className="field-help">留空时标记为“待更新”，且不能发起开票。</small></label>
          <label><span>联系人</span><input disabled={saving} name="contactName" defaultValue={String(customerDetail.contactName)} /></label><label><span>联系电话</span><input disabled={saving} name="contactPhone" defaultValue={String(customerDetail.contactPhone)} /></label>
          <label className="wide"><span>开票地址</span><input disabled={saving} name="invoiceAddress" defaultValue={String(customerDetail.invoiceAddress)} /></label><label><span>开票电话</span><input disabled={saving} name="invoicePhone" defaultValue={String(customerDetail.invoicePhone)} /></label>
          <label><span>开户行</span><input disabled={saving} name="bankName" defaultValue={String(customerDetail.bankName)} /></label><label className="wide"><span>银行账号</span><input disabled={saving} name="bankAccount" defaultValue={String(customerDetail.bankAccount)} /></label>
          {canCorrect && <label className="wide"><span>修改原因 *</span><textarea disabled={saving} name="reason" required minLength={4} maxLength={500} rows={3} placeholder="说明错误来源和修正依据；原因会永久保留" /></label>}
        </div><CustomerFieldsEditor {...entityFields} onRetry={entityFields.retry} values={customerCustomValues(customerDetail.customValues)} title="采购主体自定义字段" prefix="customer_custom_" /></fieldset>
        <CustomerOverviewPanel companyId={companyId} customerId={Number(customerDetail.id)} onNavigate={onNavigate ? target => { if (!confirmWorkspaceNavigation("customers")) return; setCustomerDetail(null); onNavigate(target); } : undefined} />
        <ChangeHistory rows={customerAudit} hasMore={customerAuditHasMore} loadingMore={customerAuditLoading} onLoadMore={() => void loadOlderCustomerAudit()} />
        {formError && <p className="form-error">{formError}</p>}
        {canCorrect && !customerDetail.mergedIntoId ? <div className="review-actions split-actions">{String(customerDetail.status) === "archived" ? <button type="button" className="secondary-btn" disabled={saving} onClick={() => void restoreCustomer()}>恢复客户</button> : <button type="button" className="danger-btn" disabled={saving} onClick={() => void archiveCustomer()}><Trash2 size={15} />归档客户</button>}<span /><button disabled={saving} data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setCustomerDetail(null)}>取消</button><button className="primary-btn" disabled={saving || !entityFields.ready}>{saving ? "正在保存..." : "保存并记录版本"}</button></div> : <div className="review-actions"><button disabled={saving} data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setCustomerDetail(null)}>关闭</button></div>}
      </form>
    </GuardedModalLayer>}
  </div>;
}

function OrdersTable({ compact = false, onSelect, rows }: { compact?: boolean; onSelect?: (id: number) => void; rows?: OrderRow[] }) {
  const { orders } = useBackend();
  const displayRows = rows ?? orders;
  if (!compact) return <OrderColumnTable<OrderRow> tableId="orders.list" tableLabel="销售订单" customEntityType="order" customDetailEntityType="order_item"
    rows={displayRows} rowKey="id" columns={[
      {key:"number",label:"订单编号",defaultWidth:180,render:order=><button className="order-link button-link" onClick={()=>onSelect?.(order.id)}>{order.no}</button>},
      {key:"group",label:"客户归属",defaultWidth:170,render:order=><strong>{order.groupName||order.customer}</strong>},
      {key:"customer",label:"采购主体 / 部门",defaultWidth:200,render:order=><><strong>{order.entityName||order.customer}</strong><small className="block-small">{order.orgUnitPath||"未分配部门"}</small></>},
      {key:"date",label:"订单日期",defaultWidth:120,render:order=>order.date},
      {key:"amount",label:"含税金额",defaultWidth:135,render:order=><strong>{order.amount}</strong>},
      {key:"tax",label:"税额",defaultWidth:115,render:order=>order.tax},
      {key:"status",label:"状态",defaultWidth:112,render:order=><Badge tone={order.tone}>{order.progress}</Badge>},
      {key:"operation",label:"操作",defaultWidth:115,requiredVisible:true,render:order=>onSelect?<button className="small-btn" onClick={()=>onSelect(order.id)}><Eye size={13}/>查看详情</button>:"—"},
    ]}/>;
  return <div className="data-table-wrap"><table className="data-table orders-table"><thead><tr><th>订单编号</th><th>客户归属</th>{!compact && <th>采购主体 / 部门</th>}<th>订单日期</th><th>含税金额</th>{!compact && <th>税额</th>}<th>状态</th><th>操作</th></tr></thead><tbody>{displayRows.slice(0, compact ? 4 : displayRows.length).map(order => <tr key={order.no}><td><button className="order-link button-link" onClick={() => onSelect?.(order.id)}>{order.no}</button></td><td><strong>{order.groupName || order.customer}</strong></td>{!compact && <td><strong>{order.entityName || order.customer}</strong><small className="block-small">{order.orgUnitPath || "未分配部门"}</small></td>}<td>{order.date}</td><td><strong>{order.amount}</strong></td>{!compact && <td>{order.tax}</td>}<td><Badge tone={order.tone}>{order.progress}</Badge></td><td>{onSelect ? <button className="small-btn" onClick={() => onSelect(order.id)}><Eye size={13} />查看详情</button> : <span className="muted">—</span>}</td></tr>)}</tbody></table></div>;
}

function OrderListPager({ page, pageSize, total, loading, onPage, onPageSize }: { page: number; pageSize: number; total: number; loading: boolean; onPage: (value: number) => void; onPageSize: (value: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return <form className="table-toolbar" data-workspace-filter aria-label="订单分页" onSubmit={event => { event.preventDefault(); const target = Number(new FormData(event.currentTarget).get("page")); if (Number.isInteger(target)) onPage(Math.max(1, Math.min(pages, target))); }}>
    <span>共 {total} 笔 · 第 {page} / {pages} 页</span><div className="button-row">
      <select aria-label="每页订单数" value={pageSize} disabled={loading} onChange={event => onPageSize(Number(event.target.value))}>{[20, 50, 100, 200].map(value => <option key={value} value={value}>{value} 条/页</option>)}</select>
      <button type="button" className="small-btn" disabled={loading || page <= 1} onClick={() => onPage(1)}>首页</button><button type="button" className="small-btn" disabled={loading || page <= 1} onClick={() => onPage(page - 1)}>上一页</button>
      <button type="button" className="small-btn" disabled={loading || page >= pages} onClick={() => onPage(page + 1)}>下一页</button><button type="button" className="small-btn" disabled={loading || page >= pages} onClick={() => onPage(pages)}>末页</button>
      <label>前往 <input key={page} aria-label="跳转订单页码" name="page" type="number" min="1" max={pages} defaultValue={page} style={{ width: 64 }} disabled={loading} /></label><button className="small-btn" disabled={loading}>跳转</button>
    </div>
  </form>;
}

function OrdersPage({ detailTarget = null, customerTarget }: { detailTarget?: EntityDetailTarget | null; customerTarget?: { customerId?: number; requestKey?: number } | null }) {
  const { companyId, orders, refresh } = useBackend();
  const { can, company } = useAccess();
  const { groups, error: groupsError } = useCustomerGroups(companyId, true);
  const canCreate = can("orders.write");
  const canCorrect = can("records.correct");
  const canExport = can("reports.export");
  const [showForm, setShowForm] = useState(false);
  const [showMigrationImport, setShowMigrationImport] = useState(false);
  const [saving, setSaving] = useState(false);
  const [orderDetail, setOrderDetail] = useState<Record<string, unknown> | null>(null);
  const [orderAudit, setOrderAudit] = useState<AuditHistoryRow[]>([]);
  const [orderAuditHasMore, setOrderAuditHasMore] = useState(false);
  const [orderAuditCursor, setOrderAuditCursor] = useState<number | null>(null);
  const [orderAuditLoading, setOrderAuditLoading] = useState(false);
  const [allOrders, setAllOrders] = useState<OrderRow[]>([]);
  const [orderListLoading, setOrderListLoading] = useState(true);
  const [orderExporting, setOrderExporting] = useState(false);
  const [orderPage, setOrderPage] = useState(1);
  const [orderPageSize, setOrderPageSize] = useState(20);
  const [orderTotal, setOrderTotal] = useState(0);
  const [orderCounts, setOrderCounts] = useState<Record<string, number>>({});
  const [orderDateFrom, setOrderDateFrom] = useState("");
  const [orderDateTo, setOrderDateTo] = useState("");
  const [appliedOrderQuery, setAppliedOrderQuery] = useState("");
  const orderListAbort = useRef<AbortController | null>(null);
  const orderDetailAbort = useRef<AbortController | null>(null);
  const orderActive = useRef(true), orderDetailSequence = useRef(0), orderWriteLock = useRef(false), orderSavedVersion = useRef<string | null>(null), orderAuditLock = useRef(false);
  const [orderSuccessNotice, setOrderSuccessNotice] = useState("");
  const [detailError, setDetailError] = useState("");
  const [orderQuery, setOrderQuery] = useState("");
  const [customerFilter, setCustomerFilter] = useState(0);
  const [statusFilter, setStatusFilter] = useState<"all" | "pending_review" | "stored" | "pending_invoice" | "completed" | "exception" | "cancelled">("all");
  useEffect(() => { const timer = window.setTimeout(() => { if (customerTarget) { orderListAbort.current?.abort(); setAllOrders([]); setCustomerFilter(customerTarget.customerId ?? 0); setStatusFilter("all"); setOrderQuery(""); setAppliedOrderQuery(""); setOrderPage(1); setOrderDateFrom(""); setOrderDateTo(""); } }, 0); return () => clearTimeout(timer); }, [customerTarget]);
  useEffect(() => { const timer = window.setTimeout(() => { setAppliedOrderQuery(orderQuery.trim()); setOrderPage(1); }, 250); return () => clearTimeout(timer); }, [orderQuery]);
  useEffect(() => { const sequence = orderDetailSequence; orderActive.current = true; return () => { orderActive.current = false; sequence.current++; orderListAbort.current?.abort(); orderDetailAbort.current?.abort(); }; }, [companyId]);
  const [newAssignment, setNewAssignment] = useState({ groupId: 0, customerId: 0, orgUnitId: 0 });
  const [editAssignment, setEditAssignment] = useState({ groupId: 0, customerId: 0, orgUnitId: 0 });
  const [editOrderItems, setEditOrderItems] = useState<EditableOrderItem[]>([]);
  const [itemPage, setItemPage] = useState(1), [itemPageSize, setItemPageSize] = useState(20), [itemPageJump, setItemPageJump] = useState("1");
  const itemInspection = useMemo(() => inspectEditableOrderItems(editOrderItems), [editOrderItems]);
  const itemTotals = itemInspection.totals, itemPages = Math.max(1, Math.ceil(editOrderItems.length / itemPageSize));
  const itemPageStart = (itemPage - 1) * itemPageSize, displayedOrderItems = editOrderItems.slice(itemPageStart, itemPageStart + itemPageSize);
  function changeItemPage(value: number) { const next = Math.max(1, Math.min(itemPages, Math.trunc(value) || 1)); setItemPage(next); setItemPageJump(String(next)); }
  function closeOrderDetail() { if (orderWriteLock.current) return; orderDetailSequence.current++; orderDetailAbort.current?.abort(); setOrderDetail(null); }
  const loadAllOrders = useCallback(async () => {
    orderListAbort.current?.abort();
    const controller = new AbortController(); orderListAbort.current = controller;
    setOrderListLoading(true); setDetailError("");
    const params = new URLSearchParams({ companyId: String(companyId), includeCancelled: "1", page: String(orderPage), pageSize: String(orderPageSize), status: statusFilter, q: appliedOrderQuery });
    if (customerFilter) params.set("customerId", String(customerFilter));
    if (orderDateFrom) params.set("dateFrom", orderDateFrom);
    if (orderDateTo) params.set("dateTo", orderDateTo);
    try {
      const response = await apiFetch(`/api/orders?${params}`, { cache: "no-store", signal: controller.signal });
      const payload = await response.json() as { orders?: Array<Record<string, unknown>>; total?: number; counts?: Record<string, number>; error?: string };
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(payload.error ?? "历史订单加载失败");
      setAllOrders((payload.orders ?? []).map(normalizeOrderRow)); setOrderTotal(payload.total ?? 0); setOrderCounts(payload.counts ?? {});
      const lastPage = Math.max(1, Math.ceil((payload.total ?? 0) / orderPageSize));
      if (orderPage > lastPage) setOrderPage(lastPage);
    } catch (reason) { if (!controller.signal.aborted) { const message = reason instanceof Error ? reason.message : "历史订单加载失败"; setAllOrders([]); setDetailError(message); return message; } }
    finally { if (!controller.signal.aborted) setOrderListLoading(false); }
  }, [companyId, customerFilter, orderPage, orderPageSize, statusFilter, appliedOrderQuery, orderDateFrom, orderDateTo]);
  useEffect(() => {
    const timer = window.setTimeout(() => { void loadAllOrders().catch(error => setDetailError(error instanceof Error ? error.message : "历史订单加载失败")); }, 0);
    return () => window.clearTimeout(timer);
  }, [loadAllOrders, orders]);
  const openOrder = useCallback(async (id: number, guard = true) => {
    if (orderWriteLock.current || !orderActive.current) return;
    if (guard && !confirmWorkspaceNavigation("orders")) return;
    const sequence = ++orderDetailSequence.current;
    orderDetailAbort.current?.abort();
    const controller = new AbortController(); orderDetailAbort.current = controller;
    setDetailError(""); setOrderDetail(null); setItemPage(1); setItemPageJump("1"); setOrderAuditLoading(false); orderAuditLock.current = false;
    try {
    const response = await apiFetch(`/api/orders/${id}`, { cache: "no-store", signal: controller.signal });
    const payload = await response.json() as { order?: Record<string, unknown>; audit?: AuditHistoryRow[]; auditHasMore?: boolean; auditNextCursor?: number | null; error?: string };
    if (controller.signal.aborted || !orderActive.current || sequence !== orderDetailSequence.current) return;
    if (response.ok && payload.order && Number(payload.order.id) === id) {
      setOrderDetail(payload.order); setOrderAudit(payload.audit ?? []); setOrderAuditHasMore(Boolean(payload.auditHasMore)); setOrderAuditCursor(payload.auditNextCursor ?? null);
      setEditAssignment({ groupId: Number(payload.order.groupId ?? 0), customerId: Number(payload.order.customerId ?? 0), orgUnitId: Number(payload.order.orgUnitId ?? 0) });
      const items = Array.isArray(payload.order.items) ? payload.order.items as Array<Record<string, unknown>> : [];
      setEditOrderItems(editableOrderItems(items));
    } else setDetailError(payload.error ?? "订单详情加载失败");
    } catch (reason) { if (!controller.signal.aborted && orderActive.current && sequence === orderDetailSequence.current) setDetailError(reason instanceof Error ? reason.message : "订单详情加载失败"); }
  }, []);
  useEffect(() => {
    if (detailTarget?.kind !== "order") return;
    const timer = window.setTimeout(() => { void openOrder(detailTarget.id, false); }, 0);
    return () => window.clearTimeout(timer);
  }, [detailTarget, openOrder]);
  async function loadOlderOrderAudit() {
    if (!orderDetail || !orderAuditCursor || orderAuditLock.current) return;
    const sequence = orderDetailSequence.current;
    orderAuditLock.current = true; setOrderAuditLoading(true); setDetailError("");
    try {
      const response = await apiFetch(`/api/orders/${orderDetail.id}?beforeAuditId=${orderAuditCursor}`, { cache: "no-store" });
      const payload = await response.json() as { audit?: AuditHistoryRow[]; auditHasMore?: boolean; auditNextCursor?: number | null; error?: string };
      if (!orderActive.current || sequence !== orderDetailSequence.current) return;
      if (!response.ok || !payload.audit) throw new Error(payload.error ?? "更早的订单修改历史加载失败");
      setOrderAudit(current => mergeHistoryRows(current, payload.audit!));
      setOrderAuditHasMore(Boolean(payload.auditHasMore)); setOrderAuditCursor(payload.auditNextCursor ?? null);
    } catch (error) { if (orderActive.current && sequence === orderDetailSequence.current) setDetailError(error instanceof Error ? error.message : "更早的订单修改历史加载失败"); }
    finally { if (orderActive.current && sequence === orderDetailSequence.current) { orderAuditLock.current = false; setOrderAuditLoading(false); } }
  }
  async function refreshAfterOrderWrite(message: string) {
    const sequence = ++orderDetailSequence.current;
    setOrderDetail(null); setOrderSuccessNotice(message);
    const outcomes = await Promise.allSettled([refresh(), loadAllOrders()]);
    if (!orderActive.current || sequence !== orderDetailSequence.current) return;
    const errors = outcomes.flatMap(outcome => outcome.status === "rejected" ? [outcome.reason instanceof Error ? outcome.reason.message : "刷新失败"] : typeof outcome.value === "string" ? [outcome.value] : []);
    if (errors.length) setOrderSuccessNotice(`${message}但部分显示未刷新：${errors.join("；")}。请刷新核对，不要重复保存。`);
  }
  async function updateOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!orderDetail || !canCorrect || orderWriteLock.current || !orderActive.current || orderSavedVersion.current === `${orderDetail.id}:${orderDetail.revision}`) return;
    if (editOrderItems.length && itemInspection.error) { setDetailError(itemInspection.error); if (itemInspection.firstInvalidIndex >= 0) changeItemPage(Math.floor(itemInspection.firstInvalidIndex / itemPageSize) + 1); return; }
    const formElement = event.currentTarget, form = new FormData(formElement), sequence = orderDetailSequence.current;
    const body: Record<string, unknown> = { ...Object.fromEntries(form.entries()), groupId: Number(form.get("groupId")), customerId: Number(form.get("customerId")), orgUnitId: form.get("orgUnitId") ? Number(form.get("orgUnitId")) : null, revision: Number(orderDetail.revision), confirmInvoiceReconciliation: form.get("confirmInvoiceReconciliation") === "on" };
    if (editOrderItems.length) {
      delete body.amountIncludingTax; delete body.taxRate;
      body.items = editOrderItems.map(item => ({ id: item.id, productCode: item.productCode, productName: item.productName, specification: item.specification, quantity: item.quantity, unit: item.unit, unitPrice: item.unitPrice, amountIncludingTax: item.amountIncludingTax, taxRate: item.taxRate }));
    } else { body.amountIncludingTax = String(form.get("amountIncludingTax") ?? ""); body.taxRate = String(form.get("taxRate") ?? ""); }
    orderWriteLock.current = true; setSaving(true); setDetailError(""); setOrderSuccessNotice("");
    try {
      const response = await apiFetch(`/api/orders/${orderDetail.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json() as { ok?: boolean; revision?: number; error?: string };
      if (!orderActive.current || sequence !== orderDetailSequence.current) return;
      if (!response.ok) throw new Error(payload.error ?? "订单校正失败");
      if (payload.ok !== true || !Number.isSafeInteger(payload.revision) || Number(payload.revision) <= Number(orderDetail.revision)) throw new Error("保存响应不完整，无法确认是否成功。原输入已保留，请重新打开订单核对版本后再修改。");
      orderSavedVersion.current = `${orderDetail.id}:${orderDetail.revision}`; notifyWorkspaceFormSaved(formElement);
      await refreshAfterOrderWrite("订单已保存成功，旧版本与完整商品明细已保留。");
    } catch (error) { if (orderActive.current && sequence === orderDetailSequence.current) setDetailError(error instanceof Error ? error.message : "未能确认保存结果，请保留输入并重新打开订单核对版本"); }
    finally { orderWriteLock.current = false; if (orderActive.current) setSaving(false); }
  }
  function patchOrderItem(index: number, patch: EditableOrderItemPatch) {
    setEditOrderItems(current => patchEditableOrderItems(current, index, patch));
  }
  async function cancelOrder() {
    if (!orderDetail || !canCorrect || orderWriteLock.current || !orderActive.current || orderSavedVersion.current === `${orderDetail.id}:${orderDetail.revision}` || !window.confirm(`确认取消订单 ${orderDetail.no} 吗？原记录不会删除。`)) return;
    const reason = window.prompt("请输入取消原因（至少 4 个字，将永久保留）", "订单录入错误，取消并保留历史记录");
    if (!reason) return;
    const sequence = orderDetailSequence.current;
    orderWriteLock.current = true; setSaving(true); setDetailError(""); setOrderSuccessNotice("");
    try {
      const response = await apiFetch(`/api/orders/${orderDetail.id}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason, revision: Number(orderDetail.revision) }) });
      const payload = await response.json() as { ok?: boolean; revision?: number; error?: string };
      if (!orderActive.current || sequence !== orderDetailSequence.current) return;
      if (!response.ok) throw new Error(payload.error ?? "订单取消失败");
      if (payload.ok !== true || !Number.isSafeInteger(payload.revision) || Number(payload.revision) <= Number(orderDetail.revision)) throw new Error("取消响应不完整，请重新打开订单核对状态，不要重复操作。");
      orderSavedVersion.current = `${orderDetail.id}:${orderDetail.revision}`;
      await refreshAfterOrderWrite("订单已取消成功，原单与修改历史已保留。");
    } catch (error) { if (orderActive.current && sequence === orderDetailSequence.current) setDetailError(error instanceof Error ? error.message : "订单取消结果未确认，请重新打开核对"); }
    finally { orderWriteLock.current = false; if (orderActive.current) setSaving(false); }
  }
  async function exportFilteredOrders() {
    if (orderExporting) return;
    setOrderExporting(true); setDetailError("");
    try {
      const response = await apiFetch("/api/orders/export", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, includeCancelled: true, status: statusFilter, q: appliedOrderQuery, dateFrom: orderDateFrom, dateTo: orderDateTo, customerId: customerFilter || undefined }) });
      await saveCsvResponse(response, `订单筛选结果-${businessToday()}.csv`);
    } catch (reason) { setDetailError(reason instanceof Error ? reason.message : "订单导出失败"); }
    finally { setOrderExporting(false); }
  }
  const [salesPreset,setSalesPreset] = useState<SalesPreset>();
  function openCreateOrder(preset?:SalesPreset) {
    setSalesPreset(preset);
    const group = groups.find(item => item.status !== "archived");
    const entity = group?.entities.find(item => item.isPrimary && item.status !== "archived") ?? group?.entities.find(item => item.status !== "archived");
    const units = group?.units.filter(item => item.customerId === entity?.id && item.status !== "archived") ?? [];
    setNewAssignment({ groupId: group?.id ?? 0, customerId: entity?.id ?? 0, orgUnitId: units.length === 1 ? units[0].id : 0 });
    setShowForm(true);
  }
  return <div className="page-stack">
    <SectionTitle eyebrow="订单全生命周期" title="订单管理" action={canCreate || canCorrect ? <div className="button-row">{canCorrect && <button className="icon-text-btn" onClick={() => setShowMigrationImport(true)}><Sparkles size={16} />AI 批量导入</button>}{canCreate && <SalesPresetPicker companyId={companyId} canBill={can("payments.write")} onChoose={openCreateOrder}/>}
      {canCreate && <button className="primary-btn" onClick={()=>openCreateOrder()}><Plus size={17} />新建订单</button>}</div> : undefined} />
    {orderSuccessNotice && <p className="feedback-banner" role="status">{orderSuccessNotice}</p>}
    {customerFilter > 0 && <div className="feedback-banner">客户筛选：{allOrders.find(order => order.customerId === customerFilter)?.customer || `客户 #${customerFilter}`}<button type="button" className="button-link" onClick={() => { setCustomerFilter(0); setOrderPage(1); }}>清除客户筛选</button></div>}
    <div className="status-tabs">{([{ key: "all", label: "全部" }, { key: "pending_review", label: "待审核" }, { key: "stored", label: "已入库" }, { key: "pending_invoice", label: "待开票" }, { key: "completed", label: "已完成" }, { key: "exception", label: "异常" }, { key: "cancelled", label: "已取消" }] as const).map(item => <button key={item.key} className={statusFilter === item.key ? "active" : ""} onClick={() => { setStatusFilter(item.key); setOrderPage(1); }}>{item.label} <span>{orderCounts[item.key] ?? 0}</span></button>)}</div>
    <article className="panel"><div className="table-toolbar" data-workspace-filter><SearchBox placeholder="搜索订单、客户、部门或商品" value={orderQuery} onChange={setOrderQuery} /><div className="button-row"><label>从 <input type="date" aria-label="订单开始日期" value={orderDateFrom} onChange={event => { setOrderDateFrom(event.target.value); setOrderPage(1); }} /></label><label>至 <input type="date" aria-label="订单结束日期" value={orderDateTo} onChange={event => { setOrderDateTo(event.target.value); setOrderPage(1); }} /></label><button type="button" className="icon-text-btn" onClick={() => void loadAllOrders()}>刷新</button>{canExport && <button className="icon-text-btn action-link" disabled={orderExporting || orderListLoading || orderQuery.trim() !== appliedOrderQuery} onClick={() => void exportFilteredOrders()}><Download size={16} />{orderExporting ? "正在导出..." : "导出筛选订单"}</button>}</div></div>{(detailError || groupsError) && <p className="form-error" role="alert">{detailError || groupsError}</p>}{orderListLoading ? <p className="empty-queue" role="status">正在加载订单...</p> : <OrdersTable rows={allOrders} onSelect={id => void openOrder(id)} />}<OrderListPager page={orderPage} pageSize={orderPageSize} total={orderTotal} loading={orderListLoading} onPage={setOrderPage} onPageSize={value => { setOrderPageSize(value); setOrderPage(1); }} /></article>
    {showForm && <SalesOrderCreateModal permissions={company?.permissions} customerId={newAssignment.customerId} preset={salesPreset} companyId={companyId} canBill={can("payments.write")} assignmentFields={<OrganizationAssignmentFields groups={groups} groupId={newAssignment.groupId} customerId={newAssignment.customerId} orgUnitId={newAssignment.orgUnitId} onChange={setNewAssignment} />} onClose={() => setShowForm(false)} onCreated={async () => { await refresh(); await loadAllOrders(); }} />}
    <DataMigrationImportModal
      open={showMigrationImport}
      companyId={companyId}
      targetType="orders"
      onClose={() => setShowMigrationImport(false)}
      onCompleted={async () => {
        await refresh();
        await loadAllOrders();
      }}
    />
    {orderDetail && <GuardedModalLayer key={`${orderDetail.id}:${orderDetail.revision}`} busy={saving} onClose={closeOrderDetail} className="modal-layer" role="dialog" aria-modal="true" aria-label="订单详情"><button className="modal-backdrop" aria-label="关闭" data-dialog-dismiss disabled={saving} onClick={closeOrderDetail} /><form className="modal-card modal-wide" onSubmit={updateOrder}>
      <div className="panel-title"><div><span className="eyebrow">订单详情 · V{String(orderDetail.revision)}</span><h2>{String(orderDetail.no)}</h2></div><button type="button" className="icon-only" aria-label="关闭订单详情" data-dialog-dismiss disabled={saving} onClick={closeOrderDetail}><X size={19} /></button></div>
      <OrderOpeningPanel companyId={companyId} orderId={Number(orderDetail.id)} orderDate={String(orderDetail.orderDate)} migrationMode={String(orderDetail.migrationMode ?? "live")} canRead={can("finance.read")} canWrite={canCorrect && can("payments.write")} onChanged={async () => { await refresh(); await loadAllOrders(); setOrderDetail(null); }} />
      <OrderMigrationTrace trace={orderDetail.migrationProvenance as OrderMigrationProvenance | null | undefined} />
      <OrderFieldDetail companyId={companyId} orderId={Number(orderDetail.id)} />
      <OrderEvidence key={companyId + ":" + orderDetail.id} companyId={companyId} orderId={Number(orderDetail.id)} />
      <div className="detail-summary four"><span><small>含税金额</small><strong>{orderCorrectionMoney(editOrderItems.length ? itemTotals?.amountIncludingTax : orderDetail.amountIncludingTax)}</strong></span><span><small>不含税金额</small><strong>{orderCorrectionMoney(editOrderItems.length ? itemTotals?.amountExcludingTax : orderDetail.amountExcludingTax)}</strong></span><span><small>税额</small><strong>{orderCorrectionMoney(editOrderItems.length ? itemTotals?.taxAmount : orderDetail.taxAmount)}</strong></span><span><small>开票状态</small><strong>{invoiceStatusLabel(String(orderDetail.invoiceStatus))}</strong></span></div>
      <div className="order-owner-strip"><span><small>客户归属公司</small><strong>{String(orderDetail.groupName ?? orderDetail.customerName ?? "—")}</strong></span><span><small>实际采购主体</small><strong>{String(orderDetail.entityName ?? orderDetail.customerName ?? "—")}</strong></span><span><small>采购部门</small><strong>{String(orderDetail.orgUnitPath ?? orderDetail.orgUnitName ?? "未分配部门")}</strong></span></div>
      <fieldset disabled={saving || !canCorrect || Boolean(orderDetail.correctionBlockedReason)} className="settings-fieldset"><div className="form-grid">
        <OrganizationAssignmentFields groups={groups} groupId={editAssignment.groupId} customerId={editAssignment.customerId} orgUnitId={editAssignment.orgUnitId} disabled={!canCorrect || Boolean(orderDetail.correctionBlockedReason)} preservedAssignment={{ groupId: Number(orderDetail.groupId ?? 0), customerId: Number(orderDetail.customerId ?? 0), orgUnitId: Number(orderDetail.orgUnitId ?? 0) }} onChange={setEditAssignment} />
        <label><span>客户订单号</span><input name="customerOrderNumber" maxLength={120} defaultValue={String(orderDetail.customerOrderNumber)} /></label><label><span>订单日期 *</span><input name="orderDate" type="date" required defaultValue={String(orderDetail.orderDate)} /></label>
        {editOrderItems.length ? <><label><span>含税金额（明细汇总）</span><input value={itemTotals?.amountIncludingTax ?? "待核对"} readOnly /></label><label><span>税率（由明细控制）</span><input value={itemTotals?.taxRate ?? "待核对"} readOnly /></label></> : <><label><span>含税金额 *</span><input name="amountIncludingTax" type="number" min="0" step="0.01" required defaultValue={String(orderDetail.amountIncludingTax ?? "")} /></label><label><span>税率（0.13 = 13%）*</span><input name="taxRate" type="number" min="0" max="1" step="0.000001" required defaultValue={String(orderDetail.taxRate ?? "")} /></label></>}
        <label><span>订单状态 *</span><select name="status" defaultValue={String(orderDetail.status)}><option value="pending_review">待审核</option><option value="stored">已入库</option><option value="completed">已完成</option><option value="exception">异常</option><option value="cancelled">已取消</option></select></label><label><span>{orderDetail.migrationMode !== "live" ? "来源回款状态（历史快照）" : "回款状态（由收款记录计算）"}</span><input readOnly value={String(orderDetail.paymentStatus) === "paid" ? "已回款" : String(orderDetail.paymentStatus) === "partial" ? "部分回款" : "未回款"} /></label>
        {orderDetail.migrationMode === "live" && String(orderDetail.invoiceStatus) === "issued" && <label className="wide reconciliation-check"><input name="confirmInvoiceReconciliation" type="checkbox" /><span>我已知悉：修改采购主体、订单日期/编号、金额、税率或业务状态可能触发开票对账；票面资料变化时必须先红冲原票，再重新发起开票。</span></label>}
        {canCorrect && <label className="wide"><span>修改原因 *</span><textarea name="reason" required minLength={4} maxLength={500} rows={3} placeholder="说明错误来源、修改依据及票据处理安排" /></label>}
      </div>{editOrderItems.length > 0 && <div className="order-item-editor"><div className="order-item-editor-heading"><div><strong>商品明细</strong><span>逐行修改后，订单金额和税额会自动重新汇总；只改文字时保留原账税额。修改税率会同步全单，为保证来源可追溯，不能增加或删除原始行。</span></div><Badge tone="blue">{editOrderItems.length} 行</Badge></div><div className="data-table-wrap"><table className="data-table"><thead><tr><th>行</th><th>商品编码 / 名称</th><th>规格</th><th>数量 / 单位</th><th>含税单价</th><th>含税金额</th><th>税率</th></tr></thead><tbody>{displayedOrderItems.map((item, pageIndex) => <tr key={item.id}><td><strong>{item.lineNumber}</strong>{item.sourceRow != null && <small className="block-small">源表{item.sourceSheet ? `“${item.sourceSheet}”` : ""}第 {item.sourceRow} 行</small>}{itemInspection.errors[itemPageStart + pageIndex] && <p className="form-error" role="alert">{itemInspection.errors[itemPageStart + pageIndex]}</p>}</td><td><input aria-label={`第${item.lineNumber}行商品编码`} maxLength={100} value={item.productCode} onChange={event => patchOrderItem(itemPageStart + pageIndex, { productCode: event.target.value })} placeholder="商品编码" /><input aria-label={`第${item.lineNumber}行商品名称`} required maxLength={200} value={item.productName} onChange={event => patchOrderItem(itemPageStart + pageIndex, { productName: event.target.value })} placeholder="商品名称" /></td><td><input aria-label={`第${item.lineNumber}行规格`} maxLength={200} value={item.specification} onChange={event => patchOrderItem(itemPageStart + pageIndex, { specification: event.target.value })} /></td><td><div className="compact-input-pair"><input aria-label={`第${item.lineNumber}行数量`} required type="number" min="0.0001" step="0.0001" value={item.quantity} onChange={event => patchOrderItem(itemPageStart + pageIndex, { quantity: event.target.value })} /><input aria-label={`第${item.lineNumber}行单位`} maxLength={32} value={item.unit} onChange={event => patchOrderItem(itemPageStart + pageIndex, { unit: event.target.value })} /></div></td><td><input aria-label={`第${item.lineNumber}行含税单价`} required type="number" min="0" step="0.0001" value={item.unitPrice} onChange={event => patchOrderItem(itemPageStart + pageIndex, { unitPrice: event.target.value })} /></td><td><input aria-label={`第${item.lineNumber}行含税金额`} required type="number" min="0" step="0.01" value={item.amountIncludingTax} onChange={event => patchOrderItem(itemPageStart + pageIndex, { amountIncludingTax: event.target.value })} /></td><td><input aria-label={`第${item.lineNumber}行税率`} required type="number" min="0" max="1" step="0.000001" value={item.taxRate} onChange={event => patchOrderItem(itemPageStart + pageIndex, { taxRate: event.target.value })} /></td></tr>)}</tbody></table></div></div>}</fieldset>
      {editOrderItems.length > 0 && <div className="table-toolbar" data-workspace-filter aria-label="订单商品明细分页"><span>共 {editOrderItems.length} 行 · 第 {itemPage} / {itemPages} 页（保存完整原单，不仅当前页）</span><div className="button-row"><select aria-label="每页商品明细数" value={itemPageSize} disabled={saving} onChange={event => { setItemPageSize(Number(event.target.value)); setItemPage(1); setItemPageJump("1"); }}>{[20, 50, 100].map(value => <option key={value} value={value}>{value} 行/页</option>)}</select><button type="button" className="small-btn" disabled={saving || itemPage <= 1} onClick={() => changeItemPage(1)}>首页</button><button type="button" className="small-btn" disabled={saving || itemPage <= 1} onClick={() => changeItemPage(itemPage - 1)}>上一页</button><button type="button" className="small-btn" disabled={saving || itemPage >= itemPages} onClick={() => changeItemPage(itemPage + 1)}>下一页</button><button type="button" className="small-btn" disabled={saving || itemPage >= itemPages} onClick={() => changeItemPage(itemPages)}>末页</button><label>前往 <input aria-label="跳转商品明细页码" inputMode="numeric" value={itemPageJump} style={{ width: 64 }} disabled={saving} onChange={event => setItemPageJump(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); changeItemPage(Number(itemPageJump)); } }} /></label><button type="button" className="small-btn" disabled={saving} onClick={() => changeItemPage(Number(itemPageJump))}>跳转</button></div></div>}
      {editOrderItems.length > 0 && itemInspection.error && <p className="form-error" role="alert">{itemInspection.error}；请修正后再保存。</p>}
      <div className="validation-box"><Database size={17} /><div><strong>{orderDetail.correctionBlockedReason ? "来源单据已过账" : "报表将从订单重新计算"}</strong><span>{String(orderDetail.correctionBlockedReason || "保存后，相关日、月、年报表会反映新版本；旧版本保留在下方历史中。")}</span></div></div>
      <ChangeHistory rows={orderAudit} orderId={Number(orderDetail.id)} hasMore={orderAuditHasMore} loadingMore={orderAuditLoading} onLoadMore={() => void loadOlderOrderAudit()} />
      {detailError && <p className="form-error">{detailError}</p>}
      {canCorrect && !orderDetail.correctionBlockedReason ? <div className="review-actions split-actions">{String(orderDetail.status) !== "cancelled" && (String(orderDetail.invoiceStatus) === "pending" || orderDetail.migrationMode === "archive_only") ? <button type="button" className="danger-btn" disabled={saving} onClick={() => void cancelOrder()}><Trash2 size={15} />取消订单</button> : <span />}<span /><button type="button" className="secondary-btn" data-dialog-dismiss disabled={saving} onClick={closeOrderDetail}>关闭</button><button className="primary-btn" disabled={saving}>{saving ? "正在保存..." : "保存并重算报表"}</button></div> : <div className="review-actions"><button type="button" className="secondary-btn" data-dialog-dismiss disabled={saving} onClick={closeOrderDetail}>关闭</button></div>}
    </form></GuardedModalLayer>}
  </div>;
}

type InvoiceDeliveryRow = { status: string; provider: string; providerRequestId: string; attemptCount: number; lastError: string; lastSyncedAt: string; updatedAt: string; canRetry: boolean };
type InvoiceRequestRow = { id: number; requestNumber: string; orderId: number; orderNumber: string; customerName: string; buyerName: string; currentCustomerName: string; invoiceType: string; amountIncludingTax: number; taxAmount: number; status: string; invoiceNumber: string; requestedAt: string; delivery: InvoiceDeliveryRow | null };
type InvoiceReconciliationRow = { id: string; orderId: number; orderNumber: string; customerName: string; originalBuyerName: string; originalRequestNumber: string; correctionReason: string; correctionActor: string; correctionAt: string; changedFields: string[]; canConfirmNoInvoiceChange: boolean; oldInvoiceNumber: string; status: string; resolutionType: "red_only" | "no_invoice_change" | null; resolutionNote: string | null; resolvedBy: string | null; resolvedAt: string | null };
type InvoiceProviderConfig = { id: number; revision: number; name: string; provider: "manual" | "mock" | "generic_http"; baseUrl: string; submitPath: string; statusPathTemplate: string; testPath: string; authType: "none" | "bearer" | "api_key_header" | "basic"; authHeaderName: string; enabled: boolean; timeoutSeconds: number; hasCredential: boolean; maskedCredential: string; hasSigningSecret: boolean; maskedSigningSecret: string; lastTestedAt: string | null; lastTestStatus: string; lastTestMessage: string };
type InvoiceProviderDraft = { name: string; provider: InvoiceProviderConfig["provider"]; baseUrl: string; submitPath: string; statusPathTemplate: string; testPath: string; authType: InvoiceProviderConfig["authType"]; authHeaderName: string; credential: string; signingSecret: string; enabled: boolean; timeoutSeconds: number };
type InvoiceItemDraft = { name: string; taxClassificationCode: string; unit: string; quantity: string; unitPriceIncludingTax: string; amountIncludingTax: string; taxRatePercent: string };

const emptyInvoiceProviderDraft: InvoiceProviderDraft = { name: "人工开票", provider: "manual", baseUrl: "", submitPath: "/api/invoices", statusPathTemplate: "/api/invoices/{externalRequestId}", testPath: "/health", authType: "none", authHeaderName: "X-API-Key", credential: "", signingSecret: "", enabled: true, timeoutSeconds: 30 };

async function fetchInvoiceRequests(companyId: number) {
  const response = await apiFetch(`/api/invoices?companyId=${companyId}`, { cache: "no-store" });
  const payload = await response.json() as { invoices?: InvoiceRequestRow[]; error?: string };
  if (!response.ok) throw new Error(payload.error ?? "开票申请加载失败");
  return payload.invoices ?? [];
}

async function fetchInvoiceProvider(companyId: number) {
  const response = await apiFetch(`/api/invoice-providers?companyId=${companyId}`, { cache: "no-store" });
  const payload = await response.json() as { config?: InvoiceProviderConfig | null; error?: string };
  if (!response.ok) throw new Error(payload.error ?? "开票平台配置加载失败");
  return payload.config ?? null;
}

async function fetchInvoiceReconciliations(companyId: number) {
  const response = await apiFetch(`/api/invoice-reconciliations?companyId=${companyId}&status=all&limit=200`, { cache: "no-store" });
  const payload = await response.json() as { reconciliations?: InvoiceReconciliationRow[]; error?: string };
  if (!response.ok) throw new Error(payload.error ?? "开票校正对账任务加载失败");
  return payload.reconciliations ?? [];
}

function TaxPage() {
  type InvoiceEligibility = { canRequest: boolean; message: string; balance: { orderId: number; orderNumber: string; invoiceStatus: string; orderStatus: string; originalAmountIncludingTax: string; originalTaxAmount: string; returnedAmountIncludingTax: string; returnedTaxAmount: string; amountIncludingTax: string; taxAmount: string; amountExcludingTax: string; returnCount: number } };
  const { companyId, orders, overview, refresh } = useBackend();
  const { can } = useAccess();
  const canRequest = can("invoices.request");
  const canIssue = can("invoices.issue");
  const canConfigure = can("services.write");
  const canCorrect = can("records.correct");
  const [pendingCandidates, setPendingCandidates] = useState<OrderRow[]>([]);
  const [retainedCandidate, setRetainedCandidate] = useState<OrderRow | null>(null);
  const [candidateQuery, setCandidateQuery] = useState("");
  const [candidatePage, setCandidatePage] = useState(1), [candidateTotal, setCandidateTotal] = useState(0);
  const [candidateLoading, setCandidateLoading] = useState(false), [candidateError, setCandidateError] = useState("");
  const pendingOrders = retainedCandidate && !pendingCandidates.some(x => x.id === retainedCandidate.id) ? [retainedCandidate, ...pendingCandidates] : pendingCandidates;
  const [invoices, setInvoices] = useState<InvoiceRequestRow[]>([]);
  const [invoiceDetailId, setInvoiceDetailId] = useState<number | null>(null);
  const invoiceDetail = invoiceDetailId === null ? undefined : invoices.find(row => row.id === invoiceDetailId);
  const [showRequest, setShowRequest] = useState(false);
  useEffect(() => {
    if (!showRequest) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setCandidateLoading(true); setCandidateError("");
      const params = new URLSearchParams({ companyId: String(companyId), pending_invoice: "1", page: String(candidatePage), pageSize: "50", q: candidateQuery });
      void apiFetch(`/api/orders?${params}`, { cache: "no-store", signal: controller.signal }).then(async response => {
        const payload = await response.json(); if (!response.ok) throw new Error(payload.error || "待开票订单读取失败");
        if (!controller.signal.aborted) { setPendingCandidates((payload.orders ?? []).map(normalizeOrderRow)); setCandidateTotal(payload.total ?? 0); }
      }).catch(error => { if (!controller.signal.aborted) { setPendingCandidates([]); setCandidateError(error instanceof Error ? error.message : "读取失败"); } })
        .finally(() => { if (!controller.signal.aborted) setCandidateLoading(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [companyId, showRequest, candidateQuery, candidatePage]);
  const [selectedOrderId, setSelectedOrderId] = useState(0);
  const [buyerProfile, setBuyerProfile] = useState<Record<string, unknown> | null>(null);
  const [invoiceEligibility, setInvoiceEligibility] = useState<InvoiceEligibility | null>(null);
  const [eligibilityLoading, setEligibilityLoading] = useState(false);
  const [invoiceItems, setInvoiceItems] = useState<InvoiceItemDraft[]>([]);
  const [sendAfterSave, setSendAfterSave] = useState(false);
  const [providerConfig, setProviderConfig] = useState<InvoiceProviderConfig | null>(null);
  const [reconciliations, setReconciliations] = useState<InvoiceReconciliationRow[]>([]);
  const [providerDraft, setProviderDraft] = useState<InvoiceProviderDraft>(emptyInvoiceProviderDraft);
  const [showProvider, setShowProvider] = useState(false);
  const [providerBusy, setProviderBusy] = useState(false);
  const [invoiceError, setInvoiceError] = useState("");
  const [invoiceMessage, setInvoiceMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [emailInvoice, setEmailInvoice] = useState<InvoiceRequestRow | null>(null);
  const [emailRecipient, setEmailRecipient] = useState("");
  const [emailSubject, setEmailSubject] = useState("");
  const [emailNote, setEmailNote] = useState("");
  const [emailIdempotencyKey, setEmailIdempotencyKey] = useState("");
  const [emailBusy, setEmailBusy] = useState(false);
  const orderSelectionRequest = useRef(0);
  const orderSelectionAbort = useRef<AbortController | null>(null);
  const requestBusy = useRef(false);
  const requestErrorElement = useRef<HTMLParagraphElement | null>(null);
  const selectedOrder = pendingOrders.find(order => order.id === selectedOrderId);
  const completeCustomerEntities = Math.max(0, overview.customerEntityCount - overview.customerRiskCount);
  const completeness = overview.customerEntityCount ? Math.round((completeCustomerEntities / overview.customerEntityCount) * 1000) / 10 : 100;
  const requestedCount = invoices.filter(invoice => invoice.status === "requested").length;
  const pendingReconciliations = reconciliations.filter(item => item.status === "pending");
  const resolvedReconciliations = reconciliations.filter(item => item.status === "resolved");

  async function loadInvoices() {
    try {
      setInvoices(await fetchInvoiceRequests(companyId));
      setInvoiceError("");
    } catch (reason) {
      setInvoiceError(reason instanceof Error ? reason.message : "开票申请加载失败");
    }
  }
  async function loadProvider() {
    const config = await fetchInvoiceProvider(companyId);
    setProviderConfig(config);
    return config;
  }
  async function loadReconciliations() {
    if (!canCorrect) { setReconciliations([]); return []; }
    const rows = await fetchInvoiceReconciliations(companyId);
    setReconciliations(rows);
    return rows;
  }
  useEffect(() => {
    let cancelled = false;
    void Promise.all([fetchInvoiceRequests(companyId), fetchInvoiceProvider(companyId), canCorrect ? fetchInvoiceReconciliations(companyId) : Promise.resolve([])]).then(
      ([rows, config, reconciliationRows]) => { if (!cancelled) { setInvoices(rows); setProviderConfig(config); setReconciliations(reconciliationRows); } },
      reason => { if (!cancelled) setInvoiceError(reason instanceof Error ? reason.message : "开票申请加载失败"); },
    );
    return () => { cancelled = true; };
  }, [canCorrect, companyId]);
  useEffect(() => () => {
    orderSelectionRequest.current += 1;
    orderSelectionAbort.current?.abort();
  }, [companyId]);

  async function chooseOrder(orderId: number) {
    if (requestBusy.current) return;
    orderSelectionAbort.current?.abort();
    const controller = new AbortController();
    orderSelectionAbort.current = controller;
    const requestNumber = ++orderSelectionRequest.current;
    setSelectedOrderId(orderId); setBuyerProfile(null); setInvoiceItems([]); setInvoiceEligibility(null); setInvoiceError(""); setEligibilityLoading(false);
    const order = pendingOrders.find(item => item.id === orderId);
    if (!order) return;
    setRetainedCandidate(order);
    setEligibilityLoading(true);
    try {
      const [orderResponse, balanceResponse] = await Promise.all([
        apiFetch(`/api/orders/${order.id}`, { signal: controller.signal, cache: "no-store" }),
        apiFetch(`/api/invoices/eligibility?companyId=${companyId}&orderId=${order.id}`, { signal: controller.signal, cache: "no-store" }),
      ]);
      const orderPayload = await orderResponse.json() as { order?: Record<string, unknown>; error?: string };
      const balancePayload = await balanceResponse.json() as Partial<InvoiceEligibility> & { error?: string };
      if (controller.signal.aborted || requestNumber !== orderSelectionRequest.current) return;
      if (!orderResponse.ok || !orderPayload.order) throw new Error(orderPayload.error ?? "开票资料加载失败");
      if (!balanceResponse.ok || !balancePayload.balance || balancePayload.balance.orderId !== orderId || typeof balancePayload.canRequest !== "boolean") throw new Error(balancePayload.error ?? "退货后可开票金额加载失败，请重新加载");
      const eligibility = balancePayload as InvoiceEligibility;
      setInvoiceEligibility(eligibility);
      const detail = orderPayload.order;
      const embeddedProfile = detail.procurementEntity && typeof detail.procurementEntity === "object" ? detail.procurementEntity as Record<string, unknown> : detail.buyerProfile && typeof detail.buyerProfile === "object" ? detail.buyerProfile as Record<string, unknown> : null;
      setBuyerProfile(embeddedProfile ?? { name: detail.entityName ?? detail.customerName, taxNumber: detail.entityTaxNumber ?? detail.customerTaxNumber, invoiceAddress: detail.entityInvoiceAddress ?? detail.invoiceAddress, invoicePhone: detail.entityInvoicePhone ?? detail.invoicePhone ?? detail.contactPhone, bankName: detail.entityBankName ?? detail.bankName, bankAccount: detail.entityBankAccount ?? detail.bankAccount, groupName: detail.groupName, orgUnitPath: detail.orgUnitPath });
      if (eligibility.canRequest) setInvoiceItems([{ name: "", taxClassificationCode: "", unit: "项", quantity: "1", unitPriceIncludingTax: eligibility.balance.amountIncludingTax, amountIncludingTax: eligibility.balance.amountIncludingTax, taxRatePercent: String(Number(detail.taxRate ?? 0) * 100) }]);
    } catch (reason) {
      if (!controller.signal.aborted && requestNumber === orderSelectionRequest.current) setInvoiceError(reason instanceof Error ? reason.message : "开票资料加载失败");
    } finally {
      if (!controller.signal.aborted && requestNumber === orderSelectionRequest.current) setEligibilityLoading(false);
    }
  }
  function closeRequest() {
    if (requestBusy.current) return;
    orderSelectionRequest.current += 1; orderSelectionAbort.current?.abort();
    setShowRequest(false); setEligibilityLoading(false); setInvoiceEligibility(null);
  }
  function invoiceCents(value: string): bigint | null {
    if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
    const [whole, fraction = ""] = value.split(".");
    return BigInt(whole) * BigInt(100) + BigInt(fraction.padEnd(2, "0"));
  }
  const invoiceLineAmounts = invoiceItems.map(item => invoiceCents(item.amountIncludingTax));
  const invoiceGrossCents = invoiceLineAmounts.every(value => value !== null) ? invoiceLineAmounts.reduce<bigint>((sum, value) => sum + value!, BigInt(0)) : null;
  const invoiceTaxEstimate = invoiceItems.reduce((sum, item) => {
    const gross = Number(item.amountIncludingTax), rate = Number(item.taxRatePercent) / 100;
    return sum + (Number.isFinite(gross) && Number.isFinite(rate) && rate >= 0 ? gross * rate / (1 + rate) : 0);
  }, 0);
  const invoiceNetMismatch = invoiceEligibility && invoiceGrossCents !== null && invoiceGrossCents !== invoiceCents(invoiceEligibility.balance.amountIncludingTax);
  function openRequest() {
    if (!canRequest) return;
    setInvoiceMessage(""); setInvoiceError(""); setSendAfterSave(Boolean(canIssue && providerConfig?.enabled && providerConfig.provider !== "manual")); setShowRequest(true);
    setCandidateQuery(""); setCandidatePage(1); setPendingCandidates([]); setCandidateTotal(0); setRetainedCandidate(null); setCandidateLoading(true); setCandidateError("");
    void chooseOrder(0);
  }
  async function submitInvoice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (requestBusy.current) return;
    if (!selectedOrder || !canRequest || eligibilityLoading || !invoiceEligibility?.canRequest || invoiceEligibility.balance.orderId !== selectedOrder.id) {
      setInvoiceError("请先加载当前订单的退货后可开票净额，确认可申请后再提交"); return;
    }
    if (invoiceGrossCents === null || invoiceNetMismatch) {
      setInvoiceError(`每行含税金额最多两位小数，合计必须等于退货后净额 ￥${invoiceEligibility.balance.amountIncludingTax}`);
      window.setTimeout(() => requestErrorElement.current?.focus(), 0); return;
    }
    if (Math.abs(Math.round(invoiceTaxEstimate * 100) - Math.round(Number(invoiceEligibility.balance.taxAmount) * 100)) > 2) {
      setInvoiceError(`请核对各行税率：按明细估算税额为 ${invoiceTaxEstimate.toFixed(2)}，应与退货后税额 ${invoiceEligibility.balance.taxAmount} 一致`);
      window.setTimeout(() => requestErrorElement.current?.focus(), 0); return;
    }
    requestBusy.current = true; setSaving(true); setInvoiceError("");
    const form = new FormData(event.currentTarget);
    try {
      const normalizedItems = invoiceItems.map(item => ({ name: item.name, taxClassificationCode: item.taxClassificationCode, unit: item.unit, quantity: Number(item.quantity), unitPriceIncludingTax: Number(item.unitPriceIncludingTax), amountIncludingTax: Number(item.amountIncludingTax), taxRate: Number(item.taxRatePercent) / 100 }));
      const response = await apiFetch("/api/invoices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, orderId: selectedOrder.id, invoiceType: form.get("invoiceType"), notes: form.get("notes"), invoiceItems: normalizedItems, ...businessFieldPayload(event.currentTarget) }) });
      const payload = await response.json() as { invoice?: { id: number; requestNumber: string }; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "开票申请提交失败");
      let message = `开票申请 ${payload.invoice?.requestNumber ?? ""} 已提交`;
      if (sendAfterSave && payload.invoice?.id) {
        const dispatchResponse = await apiFetch(`/api/invoices/${payload.invoice.id}/dispatch`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "submit" }) });
        const dispatchPayload = await dispatchResponse.json() as { message?: string; error?: string };
        if (!dispatchResponse.ok) message += `；平台发送未完成：${dispatchPayload.error ?? dispatchPayload.message ?? "请在申请记录中重试"}`; else message += `；${dispatchPayload.message ?? "已发送第三方平台"}`;
      }
      setShowRequest(false); setInvoiceMessage(message);
      await Promise.all([loadInvoices(), loadReconciliations(), refresh()]);
    } catch (error) { setInvoiceError(error instanceof Error ? error.message : "开票申请提交失败"); window.setTimeout(() => requestErrorElement.current?.focus(), 0); }
    finally { requestBusy.current = false; setSaving(false); }
  }
  function updateInvoiceItem(index: number, key: keyof InvoiceItemDraft, value: string) { setInvoiceItems(rows => rows.map((row, rowIndex) => rowIndex === index ? { ...row, [key]: value } : row)); }
  function addInvoiceItem() { setInvoiceItems(rows => [...rows, { name: "", taxClassificationCode: "", unit: "项", quantity: "1", unitPriceIncludingTax: "0.00", amountIncludingTax: "0.00", taxRatePercent: rows[0]?.taxRatePercent ?? "13" }]); }
  function removeInvoiceItem(index: number) { setInvoiceItems(rows => rows.filter((_, rowIndex) => rowIndex !== index)); }

  function openProviderConfig() {
    if (!canConfigure) return;
    const config = providerConfig;
    setProviderDraft(config ? { name: config.name, provider: config.provider, baseUrl: config.baseUrl, submitPath: config.submitPath || "/api/invoices", statusPathTemplate: config.statusPathTemplate || "/api/invoices/{externalRequestId}", testPath: config.testPath || "/health", authType: config.authType, authHeaderName: config.authHeaderName, credential: "", signingSecret: "", enabled: config.enabled, timeoutSeconds: config.timeoutSeconds } : emptyInvoiceProviderDraft);
    setInvoiceError(""); setShowProvider(true);
  }
  async function saveProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setProviderBusy(true); setInvoiceError("");
    try {
      const response = await apiFetch("/api/invoice-providers", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, revision: providerConfig?.revision, ...providerDraft }) });
      const payload = await response.json() as { config?: InvoiceProviderConfig; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "开票平台配置保存失败");
      setProviderConfig(payload.config ?? null); setShowProvider(false); setInvoiceMessage("开票平台配置已保存");
    } catch (reason) { setInvoiceError(reason instanceof Error ? reason.message : "开票平台配置保存失败"); }
    finally { setProviderBusy(false); }
  }
  async function testProvider() {
    if (!canConfigure || !providerConfig) return; setProviderBusy(true); setInvoiceError("");
    try {
      const response = await apiFetch("/api/invoice-providers/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId }) });
      const payload = await response.json() as { success?: boolean; config?: InvoiceProviderConfig; message?: string; error?: string };
      if (payload.config) setProviderConfig(payload.config);
      if (!response.ok || payload.success === false) throw new Error(payload.error ?? payload.message ?? "连接测试失败");
      setProviderConfig(payload.config ?? await loadProvider()); setInvoiceMessage(payload.message ?? "连接测试完成");
    } catch (reason) { setInvoiceError(reason instanceof Error ? reason.message : "连接测试失败"); }
    finally { setProviderBusy(false); }
  }
  async function dispatchInvoice(invoice: InvoiceRequestRow, action: "submit" | "retry" | "sync") {
    if (!canIssue) return; setInvoiceError(""); setSaving(true);
    try {
      const response = await apiFetch(`/api/invoices/${invoice.id}/dispatch`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
      const payload = await response.json() as { message?: string; error?: string };
      await Promise.all([loadInvoices(), loadReconciliations(), refresh()]);
      if (!response.ok) throw new Error(payload.error ?? payload.message ?? "平台操作失败");
      setInvoiceMessage(payload.message ?? "平台操作完成");
    } catch (reason) { setInvoiceError(reason instanceof Error ? reason.message : "平台操作失败"); }
    finally { setSaving(false); }
  }
  async function closeInvoiceRequest(invoice: InvoiceRequestRow, status: "rejected" | "cancelled") {
    if (!canIssue) return;
    const actionLabel = status === "rejected" ? "驳回" : "取消";
    const reason = window.prompt(`请输入${actionLabel}原因（至少 4 个字，将永久保留）`, status === "rejected" ? "开票资料有误，退回修正" : "开票申请有误，取消后重新提交");
    if (!reason) return;
    setInvoiceError(""); setSaving(true);
    try {
      const response = await apiFetch(`/api/invoices/${invoice.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status, reason }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? `${actionLabel}开票申请失败`);
      setInvoiceMessage(`开票申请 ${invoice.requestNumber} 已${actionLabel}，关联订单已恢复为待开票`);
      await Promise.all([loadInvoices(), loadReconciliations(), refresh()]);
    } catch (reason) { setInvoiceError(reason instanceof Error ? reason.message : `${actionLabel}开票申请失败`); }
    finally { setSaving(false); }
  }
  async function reconcileAmbiguousDelivery(invoice: InvoiceRequestRow, outcome: "issued" | "not_accepted") {
    if (!canIssue || saving) return;
    const outcomeLabel = outcome === "issued" ? "确认第三方已经开票" : "确认第三方明确未受理";
    const reason = window.prompt(`请输入“${outcomeLabel}”的核对依据（至少 4 个字，将永久留痕）`, "已登录第三方平台并按申请编号核对实际结果");
    if (reason === null) return;
    let invoiceNumber = "";
    if (outcome === "issued") {
      const value = window.prompt("请输入第三方平台显示的真实发票号码", invoice.invoiceNumber || "");
      if (value === null) return;
      invoiceNumber = value.trim();
    }
    if (!window.confirm(`${outcomeLabel}？系统将同步申请、订单和交付状态，并永久记录操作人。`)) return;
    setSaving(true); setInvoiceError(""); setInvoiceMessage("");
    try {
      const response = await apiFetch(`/api/invoices/${invoice.id}/reconcile`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ outcome, reason, invoiceNumber }) });
      const payload = await response.json() as { message?: string; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "第三方开票人工核对失败");
      setInvoiceMessage(payload.message ?? `${outcomeLabel}并完成状态同步`);
      await Promise.all([loadInvoices(), loadReconciliations(), refresh()]);
    } catch (error) { setInvoiceError(error instanceof Error ? error.message : "第三方开票人工核对失败"); }
    finally { setSaving(false); }
  }
  function manualCloseActions(invoice: InvoiceRequestRow) {
    return <><button className="small-btn" disabled={saving} onClick={() => void closeInvoiceRequest(invoice, "rejected")}>驳回</button><button className="small-btn invoice-cancel-btn" disabled={saving} onClick={() => void closeInvoiceRequest(invoice, "cancelled")}>取消</button></>;
  }
  function openInvoiceEmail(invoice: InvoiceRequestRow) {
    setEmailInvoice(invoice); setEmailRecipient(""); setEmailSubject(""); setEmailNote("");
    setEmailIdempotencyKey(`invoice-email:${crypto.randomUUID()}`); setInvoiceError(""); setInvoiceMessage("");
  }
  async function sendInvoiceEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!emailInvoice || !canIssue || !emailIdempotencyKey) return;
    setEmailBusy(true); setInvoiceError(""); setInvoiceMessage("");
    try {
      const response = await apiFetch(`/api/invoices/${emailInvoice.id}/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": emailIdempotencyKey },
        body: JSON.stringify({ companyId, recipient: emailRecipient.trim(), subject: emailSubject.trim() || undefined, message: emailNote.trim() }),
      });
      const payload = await response.json() as { success?: boolean; message?: string; error?: string; canRetry?: boolean; deliveryStatus?: string };
      if (!response.ok || payload.success === false) {
        if (payload.canRetry) setEmailIdempotencyKey(`invoice-email:${crypto.randomUUID()}`);
        throw new Error(payload.message ?? payload.error ?? "发票通知邮件发送失败");
      }
      setEmailInvoice(null);
      setInvoiceMessage(payload.message ?? `发票 ${emailInvoice.invoiceNumber} 的通知邮件已发送`);
    } catch (reason) { setInvoiceError(reason instanceof Error ? reason.message : "发票通知邮件发送失败"); }
    finally { setEmailBusy(false); }
  }
  function invoiceAction(invoice: InvoiceRequestRow) {
    const requiresReview = orders.some(order => order.id === invoice.orderId && order.invoiceStatus === "reconciliation_required") || pendingReconciliations.some(task => task.originalRequestNumber === invoice.requestNumber);
    if (invoice.status === "issued" && requiresReview) return <div className="invoice-reconciliation-state"><Badge tone="red">原票已开 · 待红字核对</Badge><small>原票保留，退货差额尚需核对；未自动红冲或重开。</small></div>;
    if (invoice.status === "issued") return <div className="invoice-row-actions"><Badge tone="green">已开票</Badge>{canIssue && <button className="small-btn" disabled={emailBusy} onClick={() => openInvoiceEmail(invoice)}><Mail size={14} />发送邮件</button>}</div>;
    if (invoice.status !== "requested" || !canIssue) return <Badge tone="gray">{invoiceStatusLabel(invoice.status)}</Badge>;
    if (!invoice.delivery) {
      return <div className="invoice-row-actions">{providerConfig?.enabled && providerConfig.provider !== "manual" ? <button className="small-btn" disabled={saving} onClick={() => void dispatchInvoice(invoice, "submit")}>发送平台</button> : <button className="small-btn" disabled={saving} onClick={() => void confirmIssued(invoice)}>确认已开票</button>}{manualCloseActions(invoice)}</div>;
    }
    if (invoice.delivery.status === "reconciliation_required") return <div className="invoice-reconciliation-state invoice-manual-reconcile"><Badge tone="red">需要人工对账</Badge><small>请按申请编号登录第三方平台核对实际结果，禁止直接重发。</small><div><button className="small-btn" disabled={saving} onClick={() => void reconcileAmbiguousDelivery(invoice, "issued")}>核对为已开票</button><button className="small-btn" disabled={saving} onClick={() => void reconcileAmbiguousDelivery(invoice, "not_accepted")}>确认未受理</button></div></div>;
    if (invoice.delivery.status === "failed" || invoice.delivery.canRetry) return <div className="invoice-row-actions"><button className="small-btn" disabled={saving} title={invoice.delivery.lastError || "平台明确未受理，可复用原幂等键重试"} onClick={() => void dispatchInvoice(invoice, "retry")}>重试发送</button>{manualCloseActions(invoice)}</div>;
    if (invoice.delivery.status === "cancelled") return <div className="invoice-row-actions">{manualCloseActions(invoice)}</div>;
    if (invoice.delivery.status === "sending") return <div className="invoice-reconciliation-state"><button className="small-btn" disabled={saving} onClick={() => void dispatchInvoice(invoice, "sync")}>检查发送状态</button><small>仅核对状态，不会重复提交；超时中断将转人工对账。</small></div>;
    if (["submitted", "processing"].includes(invoice.delivery.status)) return <button className="small-btn" disabled={saving} onClick={() => void dispatchInvoice(invoice, "sync")}>同步状态</button>;
    return <Badge tone={invoice.delivery.status === "issued" ? "green" : invoice.delivery.status === "reconciliation_required" ? "red" : "amber"}>{deliveryStatusLabel(invoice.delivery.status)}</Badge>;
  }
  async function confirmIssued(invoice: InvoiceRequestRow) {
    if (!canIssue || saving) return;
    const invoiceNumber = window.prompt("请输入已开具的发票号码", invoice.invoiceNumber || "");
    if (invoiceNumber === null || !invoiceNumber.trim()) return;
    setInvoiceError(""); setSaving(true);
    try {
      const response = await apiFetch(`/api/invoices/${invoice.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "issued", invoiceNumber: invoiceNumber.trim() }) });
      const payload = await response.json() as { error?: string };
      await Promise.all([loadInvoices(), loadReconciliations(), refresh()]);
      if (!response.ok) throw new Error(payload.error ?? "确认开票失败");
      setInvoiceMessage(`订单 ${invoice.orderNumber} 已确认开票`);
    } catch (error) { setInvoiceError(error instanceof Error ? error.message : "确认开票失败"); }
    finally { setSaving(false); }
  }
  async function resolveReconciliation(task: InvoiceReconciliationRow, resolutionType: "red_only" | "no_invoice_change") {
    if (!canCorrect || saving) return;
    const labels = { red_only: "已红冲，转为重新开票", no_invoice_change: "核对后确认无需变票" } as const;
    const resolutionNote = window.prompt(`请填写“${labels[resolutionType]}”的处理依据（至少 4 个字，将永久留痕）`, "已与第三方平台及财务凭证核对完成");
    if (resolutionNote === null) return;
    if (!window.confirm(`确认完成订单 ${task.orderNumber} 的开票校正对账吗？此操作会永久记录处理人和依据。`)) return;
    setSaving(true); setInvoiceError(""); setInvoiceMessage("");
    try {
      const response = await apiFetch(`/api/invoice-reconciliations/${encodeURIComponent(task.id)}/resolve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, resolutionType, resolutionNote }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "开票校正对账处理失败");
      setInvoiceMessage(resolutionType === "red_only" ? `订单 ${task.orderNumber} 的原票已标记红冲；请从校正后的订单重新发起开票，新申请会保存独立票面快照。` : `订单 ${task.orderNumber}：${labels[resolutionType]}`);
      await Promise.all([loadReconciliations(), loadInvoices(), refresh()]);
    } catch (error) { setInvoiceError(error instanceof Error ? error.message : "开票校正对账处理失败"); }
    finally { setSaving(false); }
  }
  return <div className="page-stack"><SectionTitle eyebrow="税务中心" title="税务与开票管理" description="创建开票申请、校验购方资料并跟踪发票开具状态。" action={canRequest ? <button className="primary-btn" onClick={openRequest} disabled={!can("orders.read")}><ReceiptText size={17} />发起开票</button> : undefined} />
    {invoiceMessage && <div className="success-banner large"><CheckCircle2 size={20} /><div><strong>操作成功</strong><span>{invoiceMessage}</span></div></div>}{invoiceError && <p className="form-error">{invoiceError}</p>}
    <div className="metrics-grid three"><article className="metric-card"><div className="metric-top"><span>本月订单税额</span><span className="metric-icon blue"><ReceiptText size={18} /></span></div><strong>{money(overview.monthTax)}</strong><div className="metric-foot neutral">对应含税销售额 {money(overview.monthSales)}</div></article><article className="metric-card"><div className="metric-top"><span>可申请开票</span><span className="metric-icon amber"><Clock3 size={18} /></span></div><strong>{money(overview.pendingInvoiceAmount)}</strong><div className="metric-foot neutral">{overview.pendingInvoiceCount} 笔订单可发起 · {requestedCount} 笔处理中</div></article><article className="metric-card"><div className="metric-top"><span>资料完整率</span><span className="metric-icon green"><ShieldCheck size={18} /></span></div><strong>{completeness}%</strong><div className="metric-foot positive">实时校验 <span>客户主档</span></div></article></div>
    <article className="panel invoice-provider-panel"><div className="panel-title"><div><span className="eyebrow">第三方开票平台</span><h2>{providerConfig?.name ?? "尚未配置"}</h2><p>{providerConfig ? `${invoiceProviderLabel(providerConfig.provider)} · ${providerConfig.enabled ? "已启用" : "未启用"}` : "默认采用人工开票，不会向外部发送客户数据。"}</p></div><div className="provider-actions">{providerConfig && canConfigure && <button className="secondary-btn" disabled={providerBusy} onClick={() => void testProvider()}><Activity size={15} />测试连接</button>}{canConfigure && <button className="secondary-btn" onClick={openProviderConfig}><Settings size={15} />配置平台</button>}</div></div><div className={`provider-state provider-state-${providerConfig?.lastTestStatus ?? "not_tested"}`}><ShieldCheck size={17} /><span><strong>{providerConfig?.lastTestStatus === "success" ? "最近连接测试通过" : providerConfig?.lastTestStatus === "failed" ? "最近连接测试失败" : "连接尚未测试"}</strong><small>{providerConfig?.lastTestMessage || "通用 HTTP 平台启用前必须先测试；正式环境还必须配置域名白名单。"}</small></span></div><p className="provider-contract-note">当前提供人工模式、开发模拟模式和“智序通用 HTTP 网关协议”。诺诺、百望等具体平台仍需按其官方文档实现签名、字段映射及商品编码规则，不能直接套用通用协议。</p></article>
    {canCorrect && pendingReconciliations.length > 0 && <article className="panel reconciliation-panel"><div className="panel-title"><div><span className="eyebrow warning-text">票账一致性</span><h2>待处理开票校正对账</h2><p>请先核对平台是否需要整票红冲或其他红字处理。本系统仅记录已经人工确认的整票红冲，不自动开红票；处理后按净额重新申请。</p></div><Badge tone="red">{pendingReconciliations.length} 项</Badge></div><div className="reconciliation-list">{pendingReconciliations.map(task => <article key={task.id}><div><strong>{task.orderNumber} · 原票购方 {task.originalBuyerName}</strong><span>原发票 {task.oldInvoiceNumber} · 原申请 {task.originalRequestNumber}{task.customerName !== task.originalBuyerName ? ` · 当前订单客户 ${task.customerName}` : ""}</span><small>{task.correctionActor} 于 {new Date(task.correctionAt).toLocaleString("zh-CN")} 校正：{task.correctionReason}</small></div><div className="reconciliation-actions"><button className="small-btn" disabled={saving} onClick={() => void resolveReconciliation(task, "red_only")}>记录已确认整票红冲</button>{task.canConfirmNoInvoiceChange && <button className="small-btn" disabled={saving} onClick={() => void resolveReconciliation(task, "no_invoice_change")}>核对后无需变票</button>}</div></article>)}</div></article>}
    {canCorrect && resolvedReconciliations.length > 0 && <article className="panel reconciliation-history-panel"><div className="panel-title"><div><span className="eyebrow">处理留痕</span><h2>最近开票校正对账</h2><p>完整记录同时保存在对应订单的修改历史和公司操作日记中。</p></div><Badge tone="blue">{resolvedReconciliations.length} 条</Badge></div><div className="reconciliation-history-list">{resolvedReconciliations.slice(0, 12).map(task => <article key={task.id}><div><strong>{task.orderNumber} · 原票购方 {task.originalBuyerName}</strong><span>原票 {task.oldInvoiceNumber} · {task.resolutionType === "red_only" ? "已红冲，等待/完成新申请" : "核对后无需变票"}{task.customerName !== task.originalBuyerName ? ` · 当前客户 ${task.customerName}` : ""}</span></div><small>{task.resolvedBy ?? "管理员"} · {task.resolvedAt ? new Date(task.resolvedAt).toLocaleString("zh-CN") : ""} · {task.resolutionNote}</small></article>)}</div></article>}
    <div className="tax-layout"><article className="panel"><div className="panel-title"><div><span className="eyebrow">开票申请</span><h2>申请记录</h2></div><FieldSetupButton companyId={companyId} entityType="invoice_request" /><Badge tone={requestedCount ? "amber" : "green"}>{requestedCount} 笔处理中</Badge></div><div className="invoice-list invoice-list-scroll">{invoices.map(invoice => <div key={invoice.id}><span className="invoice-icon"><ReceiptText size={19} /></span><div><strong>{invoice.buyerName}</strong><small>{invoice.requestNumber} · {invoice.orderNumber} · {invoiceTypeLabel(invoice.invoiceType)}{invoice.currentCustomerName !== invoice.buyerName ? ` · 当前订单客户 ${invoice.currentCustomerName}` : ""}{invoice.delivery ? ` · ${invoiceProviderLabel(invoice.delivery.provider)} ${deliveryStatusLabel(invoice.delivery.status)}` : ""}</small><button type="button" className="button-link" aria-label={`查看申请 ${invoice.requestNumber}`} onClick={() => setInvoiceDetailId(invoice.id)}>申请详情</button></div><span><strong>{money(invoice.amountIncludingTax)}</strong><small>{invoice.status === "issued" || invoice.status === "red_flushed" ? `${invoice.status === "red_flushed" ? "已红冲原票" : "发票号"} ${invoice.invoiceNumber}` : `税额 ${money(invoice.taxAmount)}`}</small></span>{invoiceAction(invoice)}</div>)}{invoices.length === 0 && <div className="empty-queue"><ReceiptText size={28} /><strong>尚未提交开票申请</strong><span>{canRequest ? "点击“发起开票”从待开票订单创建申请。" : "当前没有可查看的开票申请记录。"}</span></div>}</div></article><article className="panel"><div className="panel-title"><div><span className="eyebrow warning-text">资料监控</span><h2>税务信息校验</h2></div></div>{overview.customerRiskCount > 0 ? <div className="tax-alert-card"><AlertCircle size={21} /><div><strong>{overview.customerRiskCount} 个采购主体资料需要复核</strong><span>开票地址或银行信息存在待确认项目</span><small>开票前请先完善客户档案</small></div></div> : <div className="validation-box"><CheckCircle2 size={18} /><div><strong>税务资料状态正常</strong><span>未发现需要人工处理的异常</span></div></div>}<div className="tax-check-list"><span><CheckCircle2 />税号格式校验<strong>{overview.customerEntityCount} / {overview.customerEntityCount}</strong></span><span><CheckCircle2 />采购主体资料完整<strong>{completeCustomerEntities} / {overview.customerEntityCount}</strong></span><span><AlertCircle />开票资料待确认<strong>{overview.customerRiskCount} 项</strong></span></div></article></div>
    {invoiceDetail && <GuardedModalLayer key={invoiceDetail.id} onClose={() => setInvoiceDetailId(null)} className="modal-layer" role="dialog" aria-modal="true" aria-label="开票申请详情">
      <button data-dialog-dismiss type="button" className="modal-backdrop" aria-label="关闭" onClick={() => setInvoiceDetailId(null)} />
      <article className="modal-card">
        <div className="panel-title"><div><span className="eyebrow">开票申请详情</span><h2>{invoiceDetail.requestNumber}</h2></div>
          <button data-dialog-dismiss type="button" className="icon-only" aria-label="关闭开票申请详情" onClick={() => setInvoiceDetailId(null)}><X size={19} /></button></div>
        <div className="invoice-profile">
          <div><span>购方名称</span><strong>{invoiceDetail.buyerName}</strong></div>
          <div><span>订单号</span><strong>{invoiceDetail.orderNumber}</strong></div>
          <div><span>发票类型</span><strong>{invoiceTypeLabel(invoiceDetail.invoiceType)}</strong></div>
          <div><span>申请状态</span><strong>{invoiceStatusLabel(invoiceDetail.status)}</strong></div>
          <div><span>含税金额</span><strong>{money(invoiceDetail.amountIncludingTax)}</strong></div>
          <div><span>税额</span><strong>{money(invoiceDetail.taxAmount)}</strong></div>
        </div>
        <BusinessValues companyId={companyId} entityType="invoice_request" recordId={invoiceDetail.id} />
      </article>
    </GuardedModalLayer>}
    {showRequest && <GuardedModalLayer busy={saving} onClose={closeRequest} className="modal-layer" role="dialog" aria-modal="true" aria-label="发起开票">
      <button data-dialog-dismiss className="modal-backdrop" aria-label="关闭" disabled={saving} onClick={closeRequest} />
      <form className="modal-card modal-wide invoice-request-modal" onSubmit={submitInvoice} aria-busy={saving || eligibilityLoading}>
        <div className="panel-title"><div><span className="eyebrow">开票申请</span><h2>发起开票</h2><p>按退货后净额申请；原订单和已过账退货记录保留不变。</p></div><button data-dialog-dismiss type="button" className="icon-only" aria-label="关闭开票申请" disabled={saving} onClick={closeRequest}><X size={19} /></button></div>
        <div className="form-grid">
          <label className="wide" data-workspace-filter><span>搜索待开票订单</span><input type="search" disabled={saving} maxLength={120} value={candidateQuery} placeholder="订单号 / 客户 / 商品" onChange={event => { setCandidateQuery(event.target.value); setCandidatePage(1); }} /></label>
          <label className="wide"><span>选择待开票订单 *</span><select required disabled={saving || candidateLoading} value={selectedOrderId || ""} onChange={event => void chooseOrder(Number(event.target.value))}><option value="" disabled>{candidateLoading ? "正在读取…" : "请选择订单"}</option>{pendingOrders.map(order => <option key={order.id} value={order.id}>{order.no} · {order.entityName || order.customer}{order.orgUnitPath ? " / " + order.orgUnitPath : ""}</option>)}</select><small>仅显示已确认、仍有可开票净额的当前业务订单；历史归档不重复开票。</small></label>
          <div className="wide button-row" data-workspace-filter><span>{candidateError || `匹配 ${candidateTotal} 笔 · 第 ${candidatePage} 页`}</span><button type="button" className="small-btn" disabled={saving || candidateLoading || candidatePage <= 1} onClick={() => setCandidatePage(page => page - 1)}>上一页</button><button type="button" className="small-btn" disabled={saving || candidateLoading || candidatePage * 50 >= candidateTotal} onClick={() => setCandidatePage(page => page + 1)}>下一页</button></div>
          {eligibilityLoading && <p className="wide permission-note" role="status">正在加载购方资料及退货后可开票金额…</p>}
          {invoiceError && <p className="form-error wide" role="alert" tabIndex={-1} ref={requestErrorElement}>{invoiceError}</p>}
          {!eligibilityLoading && selectedOrderId > 0 && <div className="wide"><button type="button" className="small-btn" disabled={saving} onClick={() => void chooseOrder(selectedOrderId)}>重新加载当前订单金额</button></div>}
          {invoiceEligibility && <div className="invoice-profile wide" aria-label="退货后开票金额预览">
            <div><span>原订单含税金额</span><strong>{"￥" + invoiceEligibility.balance.originalAmountIncludingTax}</strong></div>
            <div><span>累计退货含税金额</span><strong>{"￥" + invoiceEligibility.balance.returnedAmountIncludingTax}</strong></div>
            <div><span>可申请含税净额</span><strong>{"￥" + invoiceEligibility.balance.amountIncludingTax}</strong></div>
            <div><span>原订单税额</span><strong>{"￥" + invoiceEligibility.balance.originalTaxAmount}</strong></div>
            <div><span>累计退货税额</span><strong>{"￥" + invoiceEligibility.balance.returnedTaxAmount}</strong></div>
            <div><span>本次申请税额</span><strong>{"￥" + invoiceEligibility.balance.taxAmount}</strong></div>
          </div>}
          {invoiceEligibility && !invoiceEligibility.canRequest && <p className="form-error wide" role="alert">{invoiceEligibility.message}（{invoiceEligibility.balance.amountIncludingTax === "0.00" ? "已无剩余开票金额" : invoiceStatusLabel(invoiceEligibility.balance.invoiceStatus)}）</p>}
        </div>
        <fieldset disabled={saving || eligibilityLoading || !invoiceEligibility?.canRequest} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          <div className="form-grid">
            <label><span>发票类型 *</span><select disabled={saving} name="invoiceType" defaultValue="vat_special"><option value="vat_special">增值税专用发票</option><option value="vat_ordinary">增值税普通发票</option><option value="electronic_ordinary">电子普通发票</option></select></label>
            <label><span>本次含税开票净额</span><input disabled={saving} value={invoiceEligibility ? "￥" + invoiceEligibility.balance.amountIncludingTax : ""} readOnly /></label>
            {buyerProfile && <div className="invoice-profile wide"><div><span>客户归属公司</span><strong>{String(buyerProfile.groupName || selectedOrder?.groupName || "—")}</strong></div><div><span>采购部门</span><strong>{String(buyerProfile.orgUnitPath || selectedOrder?.orgUnitPath || "未分配部门")}</strong></div><div><span>实际购方名称</span><strong>{String(buyerProfile.name || "—")}</strong></div><div><span>购方税号</span><strong>{String(buyerProfile.taxNumber || "—")}</strong></div><div><span>地址及电话</span><strong>{String(buyerProfile.invoiceAddress || "—")} · {String(buyerProfile.invoicePhone || buyerProfile.contactPhone || "—")}</strong></div><div><span>开户行及账号</span><strong>{String(buyerProfile.bankName || "—")} · {maskBank(String(buyerProfile.bankAccount || ""))}</strong></div></div>}
            <div className="invoice-items-editor wide">
              <div className="invoice-items-head"><div><strong>货物或服务明细 *</strong><small>填写本次剩余商品明细，含税合计应等于退货后净额；税额沿用原成交减已过账退货税额。</small></div><button data-dirty-action type="button" className="secondary-btn" disabled={invoiceItems.length >= 100} onClick={addInvoiceItem}><Plus size={14} />增加一行</button></div>
              {invoiceItems.map((item, index) => <div className="invoice-item-row" key={index}>
                <label><span>名称 *</span><input disabled={saving} required value={item.name} maxLength={200} onChange={event => updateInvoiceItem(index, "name", event.target.value)} /></label>
                <label><span>税收分类编码 *</span><input disabled={saving} required value={item.taxClassificationCode} maxLength={32} onChange={event => updateInvoiceItem(index, "taxClassificationCode", event.target.value)} /></label>
                <label><span>单位 *</span><input disabled={saving} required value={item.unit} maxLength={20} onChange={event => updateInvoiceItem(index, "unit", event.target.value)} /></label>
                <label><span>数量 *</span><input disabled={saving} required type="number" min="0.000001" step="0.000001" value={item.quantity} onChange={event => updateInvoiceItem(index, "quantity", event.target.value)} /></label>
                <label><span>含税单价 *</span><input disabled={saving} required type="number" min="0.000001" step="0.000001" value={item.unitPriceIncludingTax} onChange={event => updateInvoiceItem(index, "unitPriceIncludingTax", event.target.value)} /></label>
                <label><span>含税金额 *</span><input disabled={saving} required type="number" min="0.01" step="0.01" value={item.amountIncludingTax} onChange={event => updateInvoiceItem(index, "amountIncludingTax", event.target.value)} /></label>
                <label><span>税率(%) *</span><input disabled={saving} required type="number" min="0" max="100" step="0.0001" value={item.taxRatePercent} onChange={event => updateInvoiceItem(index, "taxRatePercent", event.target.value)} /></label>
                <button data-dirty-action type="button" className="icon-only invoice-item-remove" aria-label="删除明细" disabled={invoiceItems.length === 1} onClick={() => removeInvoiceItem(index)}><Trash2 size={15} /></button>
              </div>)}
              <div className="invoice-items-total"><span>明细含税合计</span><strong>{invoiceGrossCents === null ? "金额格式待修正" : "￥" + String(invoiceGrossCents / BigInt(100)) + "." + String(invoiceGrossCents % BigInt(100)).padStart(2, "0")}</strong></div>
              <div className="invoice-items-total"><span>按明细税率估算税额</span><strong>{money(invoiceTaxEstimate)}</strong></div>
              {invoiceNetMismatch && <p className="form-error" role="alert">明细含税合计与退货后可申请净额不一致，请调整明细。</p>}
            </div>
            <div className="wide"><BusinessFields companyId={companyId} entityType="invoice_request" />
              <small className="muted">自定义字段仅供内部查看，不会发送给开票平台或客户。</small></div>
            <label className="wide"><span>开票备注</span><textarea disabled={saving} name="notes" rows={3} maxLength={2000} placeholder="可填写项目名称、开票要求或接收信息" /></label>
            {providerConfig?.enabled && providerConfig.provider !== "manual" && canIssue && <label className="wide provider-send-choice"><input disabled={saving} type="checkbox" checked={sendAfterSave} onChange={event => setSendAfterSave(event.target.checked)} /><span><strong>保存后发送至 {providerConfig.name}</strong><small>{providerConfig.provider === "mock" ? "模拟模式不会开具真实发票" : "发送前系统会再次核对退货净额；处理中不擅自重发或取消"}</small></span></label>}
          </div>
        </fieldset>
        <div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" disabled={saving} onClick={closeRequest}>取消</button><button className="primary-btn" disabled={saving || eligibilityLoading || !invoiceEligibility?.canRequest || invoiceEligibility.balance.orderId !== selectedOrderId || !selectedOrder || !buyerProfile || invoiceItems.length === 0 || invoiceGrossCents === null || Boolean(invoiceNetMismatch)}>{saving ? "正在提交..." : eligibilityLoading ? "正在核对金额..." : sendAfterSave ? "保存并发送" : "提交开票申请"}</button></div>
      </form>
    </GuardedModalLayer>}
    {emailInvoice && <GuardedModalLayer busy={emailBusy} onClose={() => setEmailInvoice(null)} className="modal-layer" role="dialog" aria-modal="true" aria-label="发送发票通知邮件"><button data-dialog-dismiss className="modal-backdrop" aria-label="关闭" onClick={() => !emailBusy && setEmailInvoice(null)} /><form className="modal-card invoice-email-modal" onSubmit={sendInvoiceEmail}><div className="panel-title"><div><span className="eyebrow">客户通知</span><h2>发送开票结果邮件</h2><p>{emailInvoice.buyerName} · 发票号 {emailInvoice.invoiceNumber}</p></div><button data-dialog-dismiss type="button" className="icon-only" disabled={emailBusy} onClick={() => setEmailInvoice(null)}><X size={19} /></button></div><div className="form-grid"><label className="wide"><span>收件邮箱 *</span><input disabled={emailBusy} required type="email" maxLength={254} autoFocus value={emailRecipient} onChange={event => setEmailRecipient(event.target.value)} placeholder="customer@example.com" /></label><label className="wide"><span>邮件主题</span><input disabled={emailBusy} maxLength={200} value={emailSubject} onChange={event => setEmailSubject(event.target.value)} placeholder={`发票通知｜${emailInvoice.invoiceNumber}`} /></label><label className="wide"><span>附言</span><textarea disabled={emailBusy} rows={4} maxLength={2000} value={emailNote} onChange={event => setEmailNote(event.target.value)} placeholder="可填写项目说明或联系信息；发票号、订单号和金额会由系统自动生成。" /></label></div><div className="service-modal-security"><ShieldCheck size={16} /><span>当前发送的是“开票结果通知”，不包含法定电子发票 PDF。实际收件地址、发送结果和操作人将永久留痕。</span></div>{invoiceError && <p className="form-error">{invoiceError}</p>}<div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" disabled={emailBusy} onClick={() => setEmailInvoice(null)}>取消</button><button className="primary-btn" disabled={emailBusy || !emailRecipient.trim()}><Send size={15} />{emailBusy ? "正在发送..." : "确认发送"}</button></div></form></GuardedModalLayer>}
    {showProvider && <GuardedModalLayer busy={providerBusy} onClose={() => setShowProvider(false)} className="modal-layer" role="dialog" aria-modal="true" aria-label="配置开票平台"><button data-dialog-dismiss className="modal-backdrop" aria-label="关闭" onClick={() => !providerBusy && setShowProvider(false)} /><form className="modal-card modal-wide" onSubmit={saveProvider}><div className="panel-title"><div><span className="eyebrow">公司级服务配置</span><h2>第三方开票平台</h2><p>凭据和签名密钥仅在服务端加密保存，页面不会回显原文。</p></div><button data-dialog-dismiss type="button" className="icon-only" disabled={providerBusy} onClick={() => setShowProvider(false)}><X size={19} /></button></div><div className="form-grid"><label><span>配置名称 *</span><input disabled={providerBusy} required value={providerDraft.name} maxLength={100} onChange={event => setProviderDraft(value => ({ ...value, name: event.target.value }))} /></label><label><span>平台适配器 *</span><select disabled={providerBusy} value={providerDraft.provider} onChange={event => setProviderDraft(value => ({ ...value, provider: event.target.value as InvoiceProviderDraft["provider"], enabled: false }))}><option value="manual">人工开票</option><option value="generic_http">通用 HTTP 网关</option><option value="mock">开发模拟（正式环境禁用）</option></select></label>{providerDraft.provider === "generic_http" && <><label className="wide"><span>HTTPS 基础地址 *</span><input disabled={providerBusy} required type="url" placeholder="https://invoice-gateway.example.com" value={providerDraft.baseUrl} onChange={event => setProviderDraft(value => ({ ...value, baseUrl: event.target.value }))} /></label><label><span>提交路径 *</span><input disabled={providerBusy} required value={providerDraft.submitPath} onChange={event => setProviderDraft(value => ({ ...value, submitPath: event.target.value }))} /></label><label><span>状态查询路径 *</span><input disabled={providerBusy} required value={providerDraft.statusPathTemplate} onChange={event => setProviderDraft(value => ({ ...value, statusPathTemplate: event.target.value }))} /></label><label><span>测试路径 *</span><input disabled={providerBusy} required value={providerDraft.testPath} onChange={event => setProviderDraft(value => ({ ...value, testPath: event.target.value }))} /></label><label><span>鉴权方式 *</span><select disabled={providerBusy} value={providerDraft.authType} onChange={event => setProviderDraft(value => ({ ...value, authType: event.target.value as InvoiceProviderDraft["authType"] }))}><option value="none">无鉴权</option><option value="bearer">Bearer Token</option><option value="api_key_header">自定义 API Key 请求头</option><option value="basic">Basic（用户名:密码）</option></select></label><label><span>鉴权请求头名称</span><input value={providerDraft.authHeaderName} disabled={providerBusy || (providerDraft.authType !== "api_key_header")} onChange={event => setProviderDraft(value => ({ ...value, authHeaderName: event.target.value }))} /></label><label><span>平台凭据</span><input disabled={providerBusy} type="password" autoComplete="new-password" placeholder={providerConfig?.hasCredential ? "留空保留原凭据" : "请输入 Token、API Key 或 用户名:密码"} value={providerDraft.credential} onChange={event => setProviderDraft(value => ({ ...value, credential: event.target.value }))} /></label><label><span>通用协议 HMAC 密钥（可选）</span><input disabled={providerBusy} type="password" autoComplete="new-password" placeholder={providerConfig?.hasSigningSecret ? "留空保留原密钥" : "仅适用于智序通用网关协议"} value={providerDraft.signingSecret} onChange={event => setProviderDraft(value => ({ ...value, signingSecret: event.target.value }))} /></label></>}<label><span>超时秒数 *</span><input disabled={providerBusy} required type="number" min={5} max={120} value={providerDraft.timeoutSeconds} onChange={event => setProviderDraft(value => ({ ...value, timeoutSeconds: Number(event.target.value) }))} /></label><label className="service-enabled-field"><input disabled={providerBusy} type="checkbox" checked={providerDraft.enabled} onChange={event => setProviderDraft(value => ({ ...value, enabled: event.target.checked }))} /><span><strong>启用该配置</strong><small>{providerDraft.provider === "generic_http" ? "首次请先停用保存、测试通过，再重新启用。" : "人工模式不会发送外部请求。"}</small></span></label></div><div className="service-modal-security"><ShieldCheck size={16} /><span><strong>X-Zhixu-Timestamp / X-Zhixu-Signature-SHA256</strong> 是本系统自定义的通用网关 HMAC 约定，不代表诺诺、百望或其他平台的原生签名协议。</span></div>{invoiceError && <p className="form-error">{invoiceError}</p>}<div className="review-actions"><button disabled={providerBusy} data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setShowProvider(false)}>取消</button><button className="primary-btn" disabled={providerBusy}>{providerBusy ? "正在保存..." : "保存配置"}</button></div></form></GuardedModalLayer>}
  </div>;
}

function invoiceTypeLabel(value: string) { return value === "vat_special" ? "增值税专票" : value === "electronic_ordinary" ? "电子普票" : "增值税普票"; }
function invoiceStatusLabel(value: string) { return value === "issued" ? "已开票" : value === "red_flushed" ? "已红冲" : value === "reconciliation_required" ? "待发票对账" : value === "pending" ? "待开票" : value === "rejected" ? "已驳回" : value === "cancelled" ? "已取消" : "处理中"; }
function invoiceProviderLabel(value: string) { return value === "generic_http" ? "通用 HTTP 网关" : value === "mock" ? "开发模拟平台" : "人工开票"; }
function deliveryStatusLabel(value: string) { return ({ pending: "待发送", sending: "发送中", submitted: "已受理", processing: "平台处理中", issued: "平台已开票", failed: "发送失败", cancelled: "已取消", reconciliation_required: "需要人工对账" } as Record<string, string>)[value] ?? value; }

function ReportsPage() {
  const { companyId } = useBackend();
  const { can } = useAccess();
  const { groups, error: groupsError } = useCustomerGroups(companyId);
  const canExport = can("reports.export");
  const canCorrect = can("records.correct");
  const today = businessToday();
  const [dateFrom, setDateFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [dateTo, setDateTo] = useState(today);
  const [granularity, setGranularity] = useState<"day" | "month" | "year">("month");
  const [customerGroupId, setCustomerGroupId] = useState(0);
  const [customerId, setCustomerId] = useState(0);
  const [orgUnitId, setOrgUnitId] = useState(0);
  const [groupBy, setGroupBy] = useState<"group" | "entity" | "unit">("group");
  const [report, setReport] = useState<{ moduleTotals?: Array<{moduleId:number;name:string;mode:ModuleMode;count:number;amount:string;revision:number}>; settlements?:ReportSettlementsData|null;fieldReport?:FieldReport|null;totals: ReportTotals; buckets: Array<{ period: string; orderCount: number; sales: number; tax: number; returnedSales:number; netSales:number }>; customers: Array<{ id: number; code: string; name: string; orderCount: number; sales: number }>; breakdown: ReportBreakdownRow[]; products: ReportProductRow[]; recalculatedAt: string } | null>(null);
  const [reportError, setReportError] = useState("");
  const [reportLoading, setReportLoading] = useState(false);
  const reportRequest = useRef(0);
  const loadReport = useCallback(async () => {
    const requestId = ++reportRequest.current;
    setReportLoading(true); setReportError("");
    try {
      const params = new URLSearchParams({ companyId: String(companyId), granularity, dateFrom, dateTo, groupBy });
      if (customerGroupId) params.set("customerGroupId", String(customerGroupId));
      if (customerId) params.set("customerId", String(customerId));
      if (orgUnitId) params.set("orgUnitId", String(orgUnitId));
      const response = await apiFetch(`/api/reports?${params}`, { cache: "no-store" });
      const payload = await response.json() as { settlements?:ReportSettlementsData|null;fieldReport?:FieldReport|null;totals?: ReportTotals; buckets?: Array<{ period: string; orderCount: number; sales: number; tax: number; returnedSales:number; netSales:number }>; customers?: Array<{ id: number; code: string; name: string; orderCount: number; sales: number }>; dimensions?: Array<{ id: number | null; code: string; name: string; path: string; orderCount: number; sales: number; tax: number }> | { groups?: Array<Record<string, unknown>>; entities?: ProcurementEntity[]; units?: CustomerOrgUnit[] }; breakdown?: ReportBreakdownRow[]; products?: ReportProductRow[]; recalculatedAt?: string; error?: string };
      if (!response.ok || !payload.totals) throw new Error(payload.error ?? "报表加载失败");
      const dimensionRows = Array.isArray(payload.dimensions) ? payload.dimensions.map(row => ({ key: `${groupBy}-${row.id ?? "none"}`, groupId: groupBy === "group" && row.id ? row.id : undefined, customerId: groupBy === "entity" && row.id ? row.id : undefined, orgUnitId: groupBy === "unit" && row.id ? row.id : undefined, groupName: groupBy === "group" ? row.name : undefined, entityName: groupBy === "entity" ? row.name : undefined, unitName: groupBy === "unit" ? row.name : undefined, unitPath: groupBy === "unit" ? row.path : undefined, orderCount: row.orderCount, sales: row.sales, tax: row.tax })) : [];
      if (requestId === reportRequest.current) setReport({ settlements:payload.settlements,fieldReport:payload.fieldReport,totals: payload.totals, buckets: payload.buckets ?? [], customers: payload.customers ?? [], breakdown: payload.breakdown ?? dimensionRows, products: payload.products ?? [], recalculatedAt: payload.recalculatedAt ?? new Date().toISOString() });
    } catch (error) { if (requestId === reportRequest.current) { setReport(null); setReportError(error instanceof Error ? error.message : "报表加载失败"); } }
    finally { if (requestId === reportRequest.current) setReportLoading(false); }
  }, [companyId, customerGroupId, customerId, dateFrom, dateTo, granularity, groupBy, orgUnitId]);
  useEffect(() => {
    const timer = window.setTimeout(() => { void loadReport(); }, 0);
    return () => window.clearTimeout(timer);
  }, [loadReport]);
  const totals = report?.totals ?? { orderCount: 0, sales: 0, tax: 0, returnCount: 0, returnedSales: 0, returnedTax: 0, netSales: 0 };
  const maximum = Math.max(...(report?.buckets ?? []).map(item => item.sales), 1);
  const chartData = (report?.buckets ?? []).slice(-24).map(item => ({ period: item.period, height: item.sales / maximum * 100, label: money(item.sales) }));
  const maximumCustomerSales = Math.max(...(report?.customers ?? []).map(item => item.sales), 1);
  const exportSelected = (type: "orders" | "customers" | "products") => void downloadReportCsv({ companyId, type, dateFrom, dateTo, customerGroupId: customerGroupId || undefined, customerId: customerId || undefined, orgUnitId: orgUnitId || undefined, groupBy }).catch(error => setReportError(error instanceof Error ? error.message : "报表导出失败"));
  const selectedGroup = groups.find(group => group.id === customerGroupId);
  const reportEntities = selectedGroup?.entities ?? groups.flatMap(group => group.entities);
  const reportUnits = (selectedGroup?.units ?? groups.flatMap(group => group.units)).filter(unit => !customerId || unit.customerId === customerId);
  return <div className="page-stack"><SectionTitle eyebrow="经营分析" title="日 / 月 / 年经营报表" action={canExport ? <div className="button-row"><button className="primary-btn action-link" onClick={() => exportSelected("orders")}><Download size={16} />导出所选订单</button><button className="icon-text-btn action-link" onClick={() => exportSelected("customers")}>导出维度汇总</button></div> : undefined} />
    <form className="panel report-filter organization-report-filter" onSubmit={event => { event.preventDefault(); void loadReport(); }}><label><span>统计粒度</span><select value={granularity} onChange={event => setGranularity(event.target.value as "day" | "month" | "year")}><option value="day">日报</option><option value="month">月报</option><option value="year">年报</option></select></label><label><span>开始日期</span><input type="date" required value={dateFrom} onChange={event => setDateFrom(event.target.value)} /></label><label><span>结束日期</span><input type="date" required value={dateTo} onChange={event => setDateTo(event.target.value)} /></label><label><span>客户公司</span><select value={customerGroupId || ""} onChange={event => { setCustomerGroupId(Number(event.target.value)); setCustomerId(0); setOrgUnitId(0); }}><option value="">全部客户公司</option>{groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label><label><span>采购主体</span><select value={customerId || ""} onChange={event => { setCustomerId(Number(event.target.value)); setOrgUnitId(0); }}><option value="">全部采购主体</option>{reportEntities.map(entity => <option key={entity.id} value={entity.id}>{entity.name}</option>)}</select></label><label><span>部门</span><select value={orgUnitId || ""} onChange={event => setOrgUnitId(Number(event.target.value))}><option value="">全部部门</option>{reportUnits.map(unit => <option key={unit.id} value={unit.id}>{unit.fullPath || unit.name}</option>)}</select></label><label><span>汇总维度</span><select value={groupBy} onChange={event => setGroupBy(event.target.value as "group" | "entity" | "unit")}><option value="group">按客户公司</option><option value="entity">按采购主体</option><option value="unit">按部门</option></select></label><button className="primary-btn" disabled={reportLoading}>{reportLoading ? "正在重算..." : "查询并重算"}</button></form>
    <div className="permission-note report-source-note"><Database size={17} /><div><strong>统计口径：已确认订单金额</strong><span>仅统计已入库登记和已完成订单，不包括待审核、异常及取消订单；订单金额不代表实际收款或财务确认收入。{canCorrect && "未过账订单可在订单详情更正；已有库存或账款的订单须通过后续更正单据处理，历史不会覆盖。"}</span></div></div>
    {(reportError || groupsError) && <p className="form-error">{reportError || groupsError}</p>}
    <div className="metrics-grid">
      <article className="metric-card"><div className="metric-top"><span>含税订单金额</span><TrendingUp size={18} /></div><strong>{money(totals.sales)}</strong><div className="metric-foot neutral">已确认订单实时汇总</div></article>
      <article className="metric-card"><div className="metric-top"><span>订单数</span><FileText size={18} /></div><strong>{totals.orderCount}</strong><div className="metric-foot neutral">按订单日期统计</div></article>
      <article className="metric-card"><div className="metric-top"><span>平均订单金额</span><PackageCheck size={18} /></div><strong>{money(totals.orderCount ? totals.sales / totals.orderCount : 0)}</strong><div className="metric-foot neutral">含税金额 ÷ 订单数</div></article>
      <article className="metric-card"><div className="metric-top"><span>订单税额</span><ReceiptText size={18} /></div><strong>{money(totals.tax)}</strong><div className="metric-foot neutral">不是已开票或应申报税额</div></article>
      <article className="metric-card"><div className="metric-top"><span>本期销售退货</span><PackageCheck size={18} /></div><strong>{money(totals.returnedSales)}</strong><div className="metric-foot neutral">{totals.returnCount} 笔 · 按退货业务日期</div></article>
      <article className="metric-card"><div className="metric-top"><span>本期订单减退货</span><TrendingUp size={18} /></div><strong>{money(totals.netSales)}</strong><div className="metric-foot neutral">本期订单额 − 本期退货额（含跨期退货）</div></article>
    </div>
    {report?.settlements && !customerGroupId && !customerId && !orgUnitId && <ReportSettlements data={report.settlements}/>}
    {report?.fieldReport && <SalesFieldReport data={report.fieldReport}/>}
    {!!report?.moduleTotals?.length && <article className="panel">
      <div className="panel-title"><h2>自定义功能汇总</h2><span className="muted">按业务日期和版本统计，待审核及作废记录已排除</span></div>
      <div className="data-table-wrap"><table className="data-table">
        <thead><tr><th>功能</th><th>版本</th><th>用途</th><th>记录数</th><th>合计</th></tr></thead>
        <tbody>{report.moduleTotals.map(row => <tr key={row.moduleId+"-"+row.revision}><td>{row.name}</td><td>V{row.revision}</td>
          <td>{{record:"只登记",stat:"统计",receivable:"应收",payable:"应付"}[row.mode]}</td><td>{row.count}</td>
          <td>{row.mode==="record" ? "—" : row.mode==="stat" ? row.amount : money(Number(row.amount))}</td></tr>)}</tbody>
      </table></div>
    </article>}
    <div className="report-layout"><article className="panel chart-panel"><div className="panel-title"><div><span className="eyebrow">{granularity === "day" ? "日报" : granularity === "month" ? "月报" : "年报"}</span><h2>订单金额趋势</h2></div><div className="chart-legend"><i />最近 {chartData.length} 个有订单期间</div></div><div className="bar-chart">{chartData.map(item => <div className="bar-column" key={item.period}><span className="bar-tooltip">{item.label}</span><i style={{ height: `${item.height}%` }} /><small>{item.period}</small></div>)}</div></article><article className="panel customer-rank"><div className="panel-title"><div><span className="eyebrow">所选期间 · 前 6 名</span><h2>客户订单金额排名</h2></div></div>{(report?.customers ?? []).slice(0, 6).map((customer, index) => <div className="rank-row" key={customer.id}><span className={`rank rank-${index + 1}`}>{index + 1}</span><div><strong>{customer.name}</strong><span><i style={{ width: `${customer.sales / maximumCustomerSales * 100}%` }} /></span></div><strong>{money(customer.sales)}</strong></div>)}</article></div>
    {(report?.breakdown?.length ?? 0) > 0 && <article className="panel"><div className="panel-title"><div><span className="eyebrow">组织维度</span><h2>{groupBy === "group" ? "客户公司汇总" : groupBy === "entity" ? "采购主体汇总" : "部门汇总"}</h2></div></div><div className="data-table-wrap"><table className="data-table"><thead><tr><th>客户公司</th><th>采购主体</th><th>部门</th><th>订单数</th><th>含税销售额</th><th>税额</th></tr></thead><tbody>{report!.breakdown.map((item, index) => <tr key={item.key ?? `${item.groupId}-${item.customerId}-${item.orgUnitId}-${index}`}><td><strong>{item.groupName || "—"}</strong></td><td>{item.entityName || "—"}</td><td>{item.unitPath || item.unitName || "—"}</td><td>{item.orderCount}</td><td><strong>{money(item.sales)}</strong></td><td>{money(item.tax)}</td></tr>)}</tbody></table></div></article>}
    {(report?.products?.length ?? 0) > 0 && <article className="panel"><div className="panel-title"><div><span className="eyebrow">商品维度 · 金额前 50 项</span><h2>商品与项目汇总</h2></div>{canExport && <button className="icon-text-btn" onClick={() => exportSelected("products")}><Download size={15} />导出全部商品汇总</button>}</div><div className="data-table-wrap"><table className="data-table"><thead><tr><th>商品编码</th><th>商品/项目</th><th>订单数</th><th>明细行</th><th>数量 / 单位</th><th>含税订单金额</th><th>订单税额</th></tr></thead><tbody>{report!.products.map(item => <tr key={`${item.productCode}-${item.productName}-${item.specification}-${item.unit}`}><td className="mono-cell">{item.productCode}</td><td><strong>{item.productName}</strong><small className="block-small">{item.specification}</small></td><td>{item.orderCount}</td><td>{item.lineCount}</td><td>{item.quantity.toLocaleString("zh-CN")} {item.unit || "（单位未填）"}</td><td><strong>{money(item.sales)}</strong></td><td>{money(item.tax)}</td></tr>)}</tbody></table></div></article>}
    <article className="panel"><div className="panel-title"><div><span className="eyebrow">完整期间明细</span><h2>汇总结果</h2></div>{report?.recalculatedAt && <span className="muted">重算于 {new Date(report.recalculatedAt).toLocaleString("zh-CN")}</span>}</div><div className="data-table-wrap"><table className="data-table"><thead><tr><th>期间</th><th>订单数</th><th>含税销售额</th><th>销售税额</th><th>退货额</th><th>净销售额</th></tr></thead><tbody>{(report?.buckets ?? []).map(item => <tr key={item.period}><td className="mono-cell">{item.period}</td><td>{item.orderCount}</td><td><strong>{money(item.sales)}</strong></td><td>{money(item.tax)}</td><td>{money(item.returnedSales)}</td><td>{money(item.netSales)}</td></tr>)}</tbody></table></div></article>
  </div>;
}

const serviceProviderLabels: Record<ServiceConfig["provider"], string> = {
  openai: "OpenAI",
  alibaba_bailian: "阿里百炼",
  volcengine_ark: "火山方舟",
  custom: "自定义服务",
};
const serviceProtocolLabels: Record<ServiceConfig["protocol"], string> = {
  openai_compatible: "OpenAI 兼容接口",
  multipart_json: "文件识别接口（返回 JSON）",
};
const servicePresets: Record<ServiceConfig["provider"], Pick<ServiceConfigDraft, "name" | "protocol" | "baseUrl" | "model">> = {
  openai: { name: "OpenAI", protocol: "openai_compatible", baseUrl: "https://api.openai.com/v1", model: "gpt-5.4-mini" },
  alibaba_bailian: { name: "阿里百炼", protocol: "openai_compatible", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen4-max" },
  volcengine_ark: { name: "火山方舟", protocol: "openai_compatible", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "" },
  custom: { name: "自定义 AI 服务", protocol: "multipart_json", baseUrl: "", model: "" },
};
const emptyServiceDraft: ServiceConfigDraft = { ...servicePresets.openai, provider: "openai", apiKey: "", timeoutSeconds: 60, maxRetries: 1, enabled: false };
const emptyEmailDraft: EmailConfigDraft = {
  name: "公司邮件服务",
  host: "",
  port: 465,
  security: "tls",
  authMode: "password",
  username: "",
  password: "",
  fromName: "",
  fromEmail: "",
  replyTo: "",
  enabled: false,
  timeoutSeconds: 30,
};

function hasSuccessfulServiceTest(config: ServiceConfig) {
  return (config.lastTestStatus || "").toLowerCase() === "success";
}

function serviceConnectionState(config: ServiceConfig) {
  if (!config.enabled) return { label: "已停用", tone: "gray" };
  const value = (config.lastTestStatus || config.status || "").toLowerCase();
  if (["success", "succeeded", "online", "ok", "connected"].includes(value)) return { label: "地址可访问", tone: "green" };
  if (["failed", "failure", "error", "offline"].includes(value)) return { label: "地址或鉴权失败", tone: "red" };
  return { label: "等待测试", tone: "amber" };
}

function formatServiceTestTime(value: string | null) {
  if (!value) return "尚未测试";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}

async function fetchServiceConfigs(companyId: number) {
  const response = await apiFetch(`/api/service-configs?companyId=${companyId}`, { cache: "no-store" });
  const payload = await response.json() as { configs?: ServiceConfig[]; routing?: AiRouting; error?: string };
  if (!response.ok || !payload.routing) throw new Error(payload.error ?? "AI 服务配置加载失败");
  return { configs: payload.configs ?? [], routing: payload.routing };
}

function ServiceConfigSection({ companyId, canManage }: { companyId: number; canManage: boolean }) {
  const [configs, setConfigs] = useState<ServiceConfig[]>([]);
  const [routing, setRouting] = useState<AiRouting | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<number | null>(null);
  const [actionId, setActionId] = useState<number | null>(null);
  const [editing, setEditing] = useState<ServiceConfig | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [draft, setDraft] = useState<ServiceConfigDraft>(emptyServiceDraft);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function loadConfigs() {
    setLoading(true);
    try {
      const next = await fetchServiceConfigs(companyId);
      setConfigs(next.configs);
      setRouting(next.routing);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "AI 服务配置加载失败");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    void fetchServiceConfigs(companyId).then(
      next => { if (!cancelled) { setConfigs(next.configs); setRouting(next.routing); setError(""); setLoading(false); } },
      reason => { if (!cancelled) { setError(reason instanceof Error ? reason.message : "AI 服务配置加载失败"); setLoading(false); } },
    );
    return () => { cancelled = true; };
  }, [companyId]);

  async function saveRouting(next: AiRouting) {
    if (!canManage || saving) return;
    setSaving(true); setError(""); setMessage("");
    try {
      const serviceRevisions = Object.fromEntries(configs.map(config => [config.id, config.revision]));
      const response = await apiFetch("/api/service-configs/routing", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId, ...next, serviceRevisions }),
      });
      if (!response.ok) {
        const payload = await response.json() as { error?: string };
        if (response.status === 409) await loadConfigs();
        throw new Error(payload.error ?? "AI 服务分流保存失败");
      }
      setMessage("公司 AI 服务分流已更新");
      await loadConfigs();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "AI 服务分流保存失败");
    } finally {
      setSaving(false);
    }
  }

  function closeServiceForm() {
    setShowForm(false);
    setDraft({ ...emptyServiceDraft });
    setEditing(null);
    setError("");
  }

  function openCreate() {
    if (!canManage) return;
    setEditing(null);
    setDraft({ ...emptyServiceDraft });
    setError("");
    setShowForm(true);
  }

  function openEdit(config: ServiceConfig) {
    if (!canManage) return;
    setEditing(config);
    setDraft({ name: config.name, provider: config.provider, protocol: config.protocol, baseUrl: config.baseUrl, model: config.model, apiKey: "", timeoutSeconds: config.timeoutSeconds, maxRetries: config.maxRetries, enabled: config.enabled });
    setError("");
    setShowForm(true);
  }

  function chooseProvider(provider: ServiceConfig["provider"]) {
    const preset = servicePresets[provider];
    setDraft(current => ({ ...current, provider, ...preset, apiKey: "" }));
  }

  const endpointChanged = editing && (editing.baseUrl !== draft.baseUrl.trim() || editing.provider !== draft.provider || editing.protocol !== draft.protocol);
  const connectionChanged = editing && (endpointChanged || Boolean(draft.apiKey.trim()) || editing.model !== draft.model.trim()
    || editing.timeoutSeconds !== draft.timeoutSeconds || editing.maxRetries !== draft.maxRetries);
  const saveAsNew = Boolean(editing?.enabled && connectionChanged);
  const keepKey = editing?.hasApiKey && !endpointChanged && !saveAsNew;

  async function saveService(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    setSaving(true); setError(""); setMessage("");
    const body: Record<string, unknown> = { companyId, name: draft.name.trim(), provider: draft.provider, protocol: draft.protocol, baseUrl: draft.baseUrl.trim(), model: draft.model.trim(), timeoutSeconds: Number(draft.timeoutSeconds), maxRetries: Number(draft.maxRetries), enabled: !connectionChanged && draft.enabled };
    const updating = editing && !saveAsNew;
    if (updating) body.revision = editing.revision;
    if (draft.apiKey.trim()) body.apiKey = draft.apiKey.trim();
    try {
      const response = await apiFetch(updating ? `/api/service-configs/${editing.id}` : "/api/service-configs", { method: updating ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "AI 服务配置保存失败");
      closeServiceForm();
      setMessage(updating && !connectionChanged ? "AI 服务配置已更新" : "已保存为停用状态，请测试地址与鉴权，启用后在服务分流中选择");
      await loadConfigs();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "AI 服务配置保存失败");
    } finally {
      setSaving(false);
    }
  }

  async function testService(config: ServiceConfig) {
    if (!canManage) return;
    setTestingId(config.id); setError(""); setMessage("");
    try {
      const response = await apiFetch(`/api/service-configs/${config.id}/test`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, revision: config.revision }) });
      const payload = await response.json() as { success?: boolean; ok?: boolean; message?: string; error?: string; lastTestMessage?: string };
      if (!response.ok || payload.success === false || payload.ok === false) throw new Error(payload.error ?? payload.message ?? payload.lastTestMessage ?? "地址或鉴权测试失败");
      setMessage(`${config.name}：${payload.message ?? payload.lastTestMessage ?? "地址与鉴权测试通过（未执行模型识别）"}`);
      await loadConfigs();
    } catch (reason) {
      await loadConfigs();
      setError(`${config.name}：${reason instanceof Error ? reason.message : "地址或鉴权测试失败"}`);
    } finally {
      setTestingId(null);
    }
  }

  async function toggleService(config: ServiceConfig) {
    if (!canManage) return;
    if (!config.enabled && !hasSuccessfulServiceTest(config)) {
      setError(`${config.name}：请先完成“测试地址与鉴权”，测试成功后才能启用`);
      return;
    }
    setActionId(config.id); setError(""); setMessage("");
    try {
      const response = await apiFetch(`/api/service-configs/${config.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, revision: config.revision, enabled: !config.enabled }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "服务状态更新失败");
      setMessage(`${config.name}已${config.enabled ? "停用" : config.protocol === "multipart_json" ? "启用，请在分流中确认仅用于智能采集" : "启用，请在分流中确认用途"}`);
      await loadConfigs();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "服务状态更新失败");
    } finally {
      setActionId(null);
    }
  }

  async function deleteService(config: ServiceConfig) {
    if (!canManage) return;
    if (!window.confirm(`确定删除“${config.name}”吗？删除后需要重新配置才能使用。`)) return;
    setActionId(config.id); setError(""); setMessage("");
    try {
      const response = await apiFetch(`/api/service-configs/${config.id}?companyId=${companyId}&revision=${config.revision}`, { method: "DELETE" });
      if (!response.ok) { const payload = await response.json() as { error?: string }; throw new Error(payload.error ?? "AI 服务删除失败"); }
      setMessage(`${config.name}已删除`);
      await loadConfigs();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "AI 服务删除失败");
    } finally {
      setActionId(null);
    }
  }

  return <>
    <section className={`panel settings-panel service-config-panel ${canManage ? "" : "read-only-service"}`}>
      <div className="panel-title service-panel-title"><div><span className="eyebrow">服务配置</span><h2>AI 服务</h2><p>统一管理本公司的模型和密钥，也可为智能采集和 AI 助手分别选择服务。</p></div>{canManage && <button className="primary-btn" disabled={saving} onClick={openCreate}><Plus size={16} />添加 AI 服务</button>}</div>
      <div className="service-security-note"><ShieldCheck size={19} /><div><strong>密钥由服务端加密保存</strong><span>API Key 仅在提交时传输，保存后页面只显示掩码，不会再次返回明文。</span></div></div>
      {!canManage && <div className="permission-note"><ShieldCheck size={16} /><span>当前角色仅可查看 AI 服务连接状态及服务分配。</span></div>}
      <div className="service-behavior-notes"><div><Activity size={16} /><span><strong>连接测试</strong> 只探测服务地址与鉴权，模型对话和图片识别能力需另行验证。</span></div><div><FileText size={16} /><span><strong>配置导入</strong> 在添加或编辑 AI 服务时，可下载模板并导入 JSON 配置。</span></div></div>
      {message && <div className="success-banner service-feedback"><CheckCircle2 size={19} /><div><strong>操作成功</strong><span>{message}</span></div></div>}
      {error && <div className="success-banner backend-error service-feedback"><AlertCircle size={19} /><div><strong>服务配置异常</strong><span>{error}</span></div></div>}
      {!loading && routing && <AiServiceRoutingPanel key={routing.revision} routing={routing} configs={configs}
        canManage={canManage} busy={saving || testingId !== null || actionId !== null} onSave={saveRouting} />}
      {loading ? <div className="service-empty"><span className="ai-orbit"><Sparkles size={25} /></span><strong>正在加载服务配置...</strong></div> : configs.length === 0 ? <div className="service-empty"><span><Sparkles size={28} /></span><strong>还没有配置 AI 服务</strong><p>{canManage ? "可添加通用对话、多模态模型或专用于智能采集的文件识别服务。" : "当前公司尚未配置 AI 服务。"}</p>{canManage && <button className="secondary-btn" onClick={openCreate}><Plus size={15} />添加第一个服务</button>}</div> : <div className="service-config-list">{configs.map(config => {
        const connection = serviceConnectionState(config);
        const canEnable = hasSuccessfulServiceTest(config);
        return <article className={`service-config-card ${config.enabled ? "" : "is-disabled"}`} key={config.id}>
          <div className="service-card-head"><span className="service-provider-mark"><Sparkles size={20} /></span><div><div className="service-name-line"><h3>{config.name}</h3><Badge tone={connection.tone}>{connection.label}</Badge>{config.enabled && <Badge tone="blue">已启用</Badge>}</div><p>{serviceProviderLabels[config.provider] ?? config.provider} · {serviceProtocolLabels[config.protocol] ?? config.protocol}</p></div></div>
          <div className="service-endpoint"><span>接口地址</span><code title={config.baseUrl}>{config.baseUrl}</code><span>模型</span><strong>{config.model || "由服务端决定"}</strong></div>
          <div className="service-meta"><span><small>API Key</small><strong>{config.hasApiKey ? (config.maskedKey || "••••••••") : "未配置"}</strong></span><span><small>请求策略</small><strong>{config.timeoutSeconds} 秒 · 重试 {config.maxRetries} 次</strong></span><span><small>最近测试</small><strong>{formatServiceTestTime(config.lastTestedAt)}</strong></span></div>
          <div className={`service-test-result service-test-${connection.tone}`}><Activity size={15} /><span>{config.lastTestMessage || (config.lastTestedAt ? connection.label : "保存后请先测试地址与鉴权；该测试不会执行模型识别。")}</span></div>
          {!config.enabled && !canEnable && <div className="service-enable-hint"><AlertCircle size={14} />地址与鉴权测试成功后才可启用</div>}
          {canManage && <div className="service-card-actions"><button className="icon-text-btn" disabled={testingId === config.id || actionId === config.id} onClick={() => void testService(config)}><Activity size={15} />{testingId === config.id ? "测试中..." : "测试地址与鉴权"}</button><button className="icon-text-btn" disabled={actionId === config.id} onClick={() => openEdit(config)}><Pencil size={15} />编辑</button><button className="icon-text-btn" title={!config.enabled && !canEnable ? "请先测试地址与鉴权" : undefined} disabled={actionId === config.id || (!config.enabled && !canEnable)} onClick={() => void toggleService(config)}>{config.enabled ? <X size={15} /> : <Check size={15} />}{config.enabled ? "停用" : "启用"}</button><button className="icon-text-btn service-delete-btn" disabled={actionId === config.id} onClick={() => void deleteService(config)}><Trash2 size={15} />删除</button></div>}
        </article>;
      })}</div>}
    </section>
    {showForm && <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label={editing ? "编辑 AI 服务" : "添加 AI 服务"}><button className="modal-backdrop" aria-label="关闭" onClick={() => !saving && closeServiceForm()} /><form className="modal-card modal-wide service-config-modal" onSubmit={saveService}><div className="panel-title"><div><span className="eyebrow">公司 AI 服务</span><h2>{editing ? "编辑 AI 服务" : "添加 AI 服务"}</h2><p>{editing ? "更换服务商、协议或地址须重填密钥。已启用服务的连接变更将另存为新服务。" : "选择服务商并填写凭证，保存后请先测试地址与鉴权。"}</p></div><button type="button" className="icon-only" disabled={saving} onClick={closeServiceForm}><X size={19} /></button></div>
      <ServiceJsonImport disabled={saving} onImport={imported => {
        setError("");
        setDraft({ ...imported, enabled: editing?.enabled ?? false });
      }} />
      <div className="form-grid">
        <label className="wide"><span>服务名称 *</span><input required value={draft.name} onChange={event => setDraft(current => ({ ...current, name: event.target.value }))} placeholder="例如 公司多模态助手" /></label>
        <label><span>服务商 *</span><select required value={draft.provider} onChange={event => chooseProvider(event.target.value as ServiceConfig["provider"])}><option value="openai">OpenAI</option><option value="alibaba_bailian">阿里百炼</option><option value="volcengine_ark">火山方舟</option><option value="custom">自定义</option></select></label>
        <label><span>接口协议 *</span><select required value={draft.protocol} onChange={event => setDraft(current => ({ ...current, protocol: event.target.value as ServiceConfig["protocol"], apiKey: "" }))}><option value="openai_compatible">OpenAI 兼容接口</option><option value="multipart_json">文件识别接口（返回 JSON）</option></select></label>
        <div className={`wide service-protocol-note ${draft.protocol === "openai_compatible" && draft.provider !== "openai" ? "is-warning" : ""}`}><FileText size={16} /><span>{draft.protocol === "openai_compatible" ? draft.provider === "openai" ? "可用于通用分析、AI 助手和智能采集。采集可通过 Responses API 处理图片和 PDF。" : "用于助手或智能采集时，请确认模型支持图像输入。采集 PDF 可使用文件识别接口。" : "仅供智能采集。将图片或 PDF 发送至接口，由服务端返回 JSON 识别结果。"}</span></div>
        <label className="wide"><span>接口地址 *</span><input type="url" required value={draft.baseUrl} onChange={event => setDraft(current => ({ ...current, baseUrl: event.target.value, apiKey: "" }))} placeholder="https://api.example.com/v1" /></label>
        <label><span>模型 / 接入点 {draft.protocol === "openai_compatible" && "*"}</span><input required={draft.protocol === "openai_compatible"} value={draft.model} onChange={event => setDraft(current => ({ ...current, model: event.target.value }))} placeholder="模型名称或接入点 ID" /></label>
        <label><span>API Key {keepKey ? "" : "*"}</span><input type="password" autoComplete="new-password" required={!keepKey} value={draft.apiKey} onChange={event => setDraft(current => ({ ...current, apiKey: event.target.value }))} placeholder={keepKey && editing ? `留空保留 ${editing.maskedKey || "现有密钥"}` : "请输入服务密钥"} /></label>
        <label><span>超时时间（秒）*</span><input type="number" min="5" max="300" required value={draft.timeoutSeconds} onChange={event => setDraft(current => ({ ...current, timeoutSeconds: Number(event.target.value) }))} /></label>
        <label><span>失败重试次数 *</span><input type="number" min="0" max="3" required value={draft.maxRetries} onChange={event => setDraft(current => ({ ...current, maxRetries: Number(event.target.value) }))} /></label>
        {editing && !connectionChanged ? <label className="wide service-enabled-field"><input type="checkbox" checked={draft.enabled} disabled={!draft.enabled && !hasSuccessfulServiceTest(editing)} onChange={event => setDraft(current => ({ ...current, enabled: event.target.checked }))} /><span><strong>启用此服务</strong><small>{hasSuccessfulServiceTest(editing) ? "最近一次地址与鉴权测试已通过，可以启用；这不代表模型识别已实测。" : draft.enabled ? "当前服务可以停用；再次启用前必须先通过地址与鉴权测试。" : "测试状态未通过，请保存后在列表完成测试，成功后才能启用。"}</small></span></label> : <div className="wide service-pending-activation"><Clock3 size={17} /><span><strong>{saveAsNew ? "原服务继续运行，连接变更将另存为新服务" : "新服务将以停用状态保存"}</strong><small>{saveAsNew ? "请填写新服务密钥。测试并启用后，手动切换服务分流。" : "保存后先执行“测试地址与鉴权”，测试成功才可以从列表启用。"}</small></span></div>}
      </div><div className="service-modal-security"><ShieldCheck size={17} /><span>API Key 交由服务端加密保存，接口不返回明文。请妥善保管本地配置文件。</span></div>{error && <p className="form-error">{error}</p>}<div className="review-actions"><button type="button" className="secondary-btn" disabled={saving} onClick={closeServiceForm}>取消</button><button className="primary-btn" disabled={saving}>{saving ? "正在保存..." : saveAsNew ? "另存为新服务" : editing ? "保存修改" : "添加服务"}</button></div></form></ModalLayer>}
  </>;
}

async function fetchEmailConfig(companyId: number) {
  const response = await apiFetch(`/api/email-config?companyId=${companyId}`, { cache: "no-store" });
  const payload = await response.json() as { config?: EmailConfig | null; error?: string };
  if (!response.ok) throw new Error(payload.error ?? "邮件服务配置加载失败");
  return payload.config ?? null;
}

function EmailConfigSection({ companyId, canManage }: { companyId: number; canManage: boolean }) {
  const { user } = useAccess();
  const [config, setConfig] = useState<EmailConfig | null>(null);
  const [draft, setDraft] = useState<EmailConfigDraft>(emptyEmailDraft);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [showTestForm, setShowTestForm] = useState(false);
  const [testRecipient, setTestRecipient] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try { setConfig(await fetchEmailConfig(companyId)); setError(""); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "邮件服务配置加载失败"); }
    finally { setLoading(false); }
  }, [companyId]);

  useEffect(() => {
    let cancelled = false;
    void fetchEmailConfig(companyId).then(
      next => { if (!cancelled) { setConfig(next); setError(""); setLoading(false); } },
      reason => { if (!cancelled) { setError(reason instanceof Error ? reason.message : "邮件服务配置加载失败"); setLoading(false); } },
    );
    return () => { cancelled = true; };
  }, [companyId]);

  function openEditor() {
    if (!canManage) return;
    setDraft(config ? {
      name: config.name,
      host: config.host,
      port: config.port,
      security: config.security,
      authMode: config.authMode,
      username: config.username,
      password: "",
      fromName: config.fromName,
      fromEmail: config.fromEmail,
      replyTo: config.replyTo,
      enabled: config.enabled,
      timeoutSeconds: config.timeoutSeconds,
    } : { ...emptyEmailDraft });
    setError(""); setMessage(""); setShowForm(true);
  }

  async function saveEmailConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!canManage) return;
    setBusy(true); setError(""); setMessage("");
    const body: Record<string, unknown> = { companyId, ...(config ? { revision: config.revision } : {}), ...draft };
    if (!draft.password) delete body.password;
    try {
      const response = await apiFetch("/api/email-config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json() as { config?: EmailConfig; requiresRetest?: boolean; error?: string };
      if (!response.ok || !payload.config) throw new Error(payload.error ?? "邮件服务配置保存失败");
      setConfig(payload.config); setShowForm(false);
      setMessage(payload.requiresRetest ? "邮件连接参数已保存；请先完成连接测试，再启用发送服务。" : "邮件服务配置已保存。");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "邮件服务配置保存失败"); }
    finally { setBusy(false); }
  }

  function openEmailTest() {
    if (!canManage || !config) return;
    setTestRecipient(user.email || config.fromEmail || "");
    setError(""); setMessage(""); setShowTestForm(true);
  }

  async function testEmailConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || !config) return;
    const recipient = testRecipient.trim();
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await apiFetch("/api/email-config/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, revision: config.revision, recipient }) });
      const payload = await response.json() as { config?: EmailConfig; message?: string; error?: string; success?: boolean };
      if (payload.config) setConfig(payload.config);
      if (!response.ok || payload.success === false) throw new Error(payload.error ?? payload.message ?? "SMTP 测试失败");
      setMessage(payload.message ?? (recipient ? "测试邮件已发送" : "SMTP 连接与鉴权验证成功"));
      setShowTestForm(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "SMTP 测试失败"); await loadConfig(); }
    finally { setBusy(false); }
  }

  async function toggleEmailConfig() {
    if (!canManage || !config) return;
    if (!config.enabled && config.lastTestStatus !== "success") { setError("启用邮件服务前必须先完成 SMTP 测试并取得成功结果"); return; }
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await apiFetch("/api/email-config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, revision: config.revision, enabled: !config.enabled }) });
      const payload = await response.json() as { config?: EmailConfig; error?: string };
      if (!response.ok || !payload.config) throw new Error(payload.error ?? "邮件服务状态更新失败");
      setConfig(payload.config); setMessage(`邮件发送服务已${payload.config.enabled ? "启用" : "停用"}。`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "邮件服务状态更新失败"); }
    finally { setBusy(false); }
  }

  const stateTone = config?.lastTestStatus === "success" ? "green" : config?.lastTestStatus === "failed" ? "red" : "gray";
  const stateLabel = config?.lastTestStatus === "success" ? "测试通过" : config?.lastTestStatus === "failed" ? "测试失败" : "尚未测试";
  return <>
    <section className={`panel settings-panel service-config-panel email-config-panel ${canManage ? "" : "read-only-service"}`}>
      <div className="panel-title service-panel-title"><div><span className="eyebrow">消息服务</span><h2>公司邮件发送</h2><p>配置企业 SMTP 服务，用于发送测试邮件和已开票结果通知。</p></div>{canManage && <button className="primary-btn" onClick={openEditor}><Mail size={16} />{config ? "编辑邮件服务" : "配置邮件服务"}</button>}</div>
      <div className="service-security-note"><ShieldCheck size={19} /><div><strong>密码加密、全程 TLS</strong><span>SMTP 密码或授权码只在服务端加密保存；发送使用 TLS 直连或强制 STARTTLS，不允许明文邮件连接。</span></div></div>
      {message && <div className="success-banner service-feedback"><CheckCircle2 size={19} /><div><strong>操作成功</strong><span>{message}</span></div></div>}
      {error && <div className="success-banner backend-error service-feedback"><AlertCircle size={19} /><div><strong>邮件服务异常</strong><span>{error}</span></div></div>}
      {loading ? <div className="service-empty"><span><Mail size={27} /></span><strong>正在加载邮件服务...</strong></div> : !config ? <div className="service-empty"><span><Mail size={28} /></span><strong>尚未配置邮件发送服务</strong><p>{canManage ? "请准备企业邮箱 SMTP 主机、端口、账号和授权码。" : "当前公司尚未配置邮件服务。"}</p>{canManage && <button className="secondary-btn" onClick={openEditor}><Mail size={15} />开始配置</button>}</div> : <article className={`service-config-card email-config-card ${config.enabled ? "" : "is-disabled"}`}>
        <div className="service-card-head"><span className="service-provider-mark"><Mail size={20} /></span><div><div className="service-name-line"><h3>{config.name}</h3><Badge tone={stateTone}>{stateLabel}</Badge>{config.enabled && <Badge tone="blue">已启用</Badge>}</div><p>{config.fromName || "企业发件人"} · {config.fromEmail}</p></div></div>
        <div className="service-endpoint"><span>SMTP 服务</span><code>{config.host}:{config.port}</code><span>传输加密</span><strong>{config.security === "tls" ? "TLS 直连" : "强制 STARTTLS"}</strong></div>
        <div className="service-meta"><span><small>鉴权账号</small><strong>{config.authMode === "none" ? "无需鉴权" : config.username || "未配置"}</strong></span><span><small>密码 / 授权码</small><strong>{config.authMode === "none" ? "不使用" : config.hasPassword ? (config.maskedPassword || "••••••••") : "未配置"}</strong></span><span><small>最近测试</small><strong>{formatServiceTestTime(config.lastTestedAt)}</strong></span></div>
        <div className={`service-test-result service-test-${stateTone}`}><Activity size={15} /><span>{config.lastTestMessage || "保存后请先测试 SMTP 连接与鉴权。"}</span></div>
        <div className="service-card-actions">{canManage && <><button className="icon-text-btn" disabled={busy} onClick={openEmailTest}><Send size={15} />{busy ? "处理中..." : "测试连接 / 发信"}</button><button className="icon-text-btn" disabled={busy} onClick={openEditor}><Pencil size={15} />编辑</button><button className="icon-text-btn" disabled={busy || (!config.enabled && config.lastTestStatus !== "success")} onClick={() => void toggleEmailConfig()}>{config.enabled ? <X size={15} /> : <Check size={15} />}{config.enabled ? "停用" : "启用"}</button></>}</div>
      </article>}
    </section>
    {showTestForm && config && <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label="测试公司邮件服务"><button className="modal-backdrop" aria-label="关闭" onClick={() => !busy && setShowTestForm(false)} /><form className="modal-card service-config-modal" onSubmit={testEmailConfig}><div className="panel-title"><div><span className="eyebrow">SMTP 验证</span><h2>测试邮件发送服务</h2><p>填写收件邮箱会实际发送一封测试邮件；留空则只验证服务器连接与账号鉴权。</p></div><button type="button" className="icon-only" disabled={busy} aria-label="关闭测试窗口" onClick={() => setShowTestForm(false)}><X size={19} /></button></div><div className="form-grid">
      <label className="wide"><span>测试收件邮箱（可选）</span><input type="email" maxLength={254} value={testRecipient} onChange={event => setTestRecipient(event.target.value)} placeholder="留空则只测试连接" /></label>
    </div><div className="service-modal-security"><ShieldCheck size={17} /><span>{testRecipient.trim() ? `系统将从 ${config.fromEmail} 向该地址发送一封测试邮件。` : "本次不会发送邮件，只验证 SMTP 连接与鉴权。"}</span></div>{error && <p className="form-error">{error}</p>}<div className="review-actions"><button type="button" className="secondary-btn" disabled={busy} onClick={() => setShowTestForm(false)}>取消</button><button className="primary-btn" disabled={busy}>{busy ? "正在测试..." : testRecipient.trim() ? "发送测试邮件" : "仅测试连接"}</button></div></form></ModalLayer>}
    {showForm && <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label="配置公司邮件服务"><button className="modal-backdrop" aria-label="关闭" onClick={() => !busy && setShowForm(false)} /><form className="modal-card modal-wide service-config-modal" onSubmit={saveEmailConfig}><div className="panel-title"><div><span className="eyebrow">公司级消息服务</span><h2>{config ? "编辑邮件发送配置" : "配置邮件发送服务"}</h2><p>建议使用企业邮箱生成的 SMTP 专用授权码，不要填写邮箱网页登录密码。</p></div><button type="button" className="icon-only" disabled={busy} onClick={() => setShowForm(false)}><X size={19} /></button></div><div className="form-grid">
      <label className="wide"><span>配置名称 *</span><input required maxLength={100} value={draft.name} onChange={event => setDraft(current => ({ ...current, name: event.target.value }))} /></label>
      <label className="wide"><span>SMTP 主机 *</span><input required maxLength={253} placeholder="smtp.example.com" value={draft.host} onChange={event => setDraft(current => ({ ...current, host: event.target.value }))} /></label>
      <label><span>加密方式 *</span><select value={draft.security} onChange={event => { const security = event.target.value as EmailConfig["security"]; setDraft(current => ({ ...current, security, port: security === "tls" ? 465 : 587 })); }}><option value="tls">TLS 直连（通常 465）</option><option value="starttls">强制 STARTTLS（通常 587）</option></select></label>
      <label><span>SMTP 端口 *</span><input required type="number" min={1} max={65535} value={draft.port} onChange={event => setDraft(current => ({ ...current, port: Number(event.target.value) }))} /></label>
      <label><span>鉴权方式 *</span><select value={draft.authMode} onChange={event => setDraft(current => ({ ...current, authMode: event.target.value as EmailConfig["authMode"] }))}><option value="password">账号 + 密码/授权码</option><option value="none">无需鉴权（受信任中继）</option></select></label>
      <label><span>超时时间（秒）*</span><input required type="number" min={5} max={60} value={draft.timeoutSeconds} onChange={event => setDraft(current => ({ ...current, timeoutSeconds: Number(event.target.value) }))} /></label>
      {draft.authMode === "password" && <><label><span>SMTP 用户名 *</span><input required maxLength={320} autoComplete="username" value={draft.username} onChange={event => setDraft(current => ({ ...current, username: event.target.value }))} /></label><label><span>密码 / 授权码 {config?.hasPassword ? "" : "*"}</span><input required={!config?.hasPassword} type="password" autoComplete="new-password" value={draft.password} onChange={event => setDraft(current => ({ ...current, password: event.target.value }))} placeholder={config?.hasPassword ? `留空保留 ${config.maskedPassword || "现有授权码"}` : "请输入 SMTP 授权码"} /></label></>}
      <label><span>发件人名称</span><input maxLength={100} value={draft.fromName} onChange={event => setDraft(current => ({ ...current, fromName: event.target.value }))} placeholder="例如：演示企业财务部" /></label>
      <label><span>发件邮箱 *</span><input required type="email" maxLength={254} value={draft.fromEmail} onChange={event => setDraft(current => ({ ...current, fromEmail: event.target.value }))} /></label>
      <label className="wide"><span>回复邮箱</span><input type="email" maxLength={254} value={draft.replyTo} onChange={event => setDraft(current => ({ ...current, replyTo: event.target.value }))} placeholder="留空则回复发件邮箱" /></label>
    </div><div className="service-modal-security"><ShieldCheck size={17} /><span>修改主机、端口、账号、授权码或发件邮箱后，系统会自动停用该配置，必须重新测试成功才能启用。</span></div>{error && <p className="form-error">{error}</p>}<div className="review-actions"><button type="button" className="secondary-btn" disabled={busy} onClick={() => setShowForm(false)}>取消</button><button className="primary-btn" disabled={busy}>{busy ? "正在保存..." : "保存邮件配置"}</button></div></form></ModalLayer>}
  </>;
}

function AuditLogPage({exportUserId}:{exportUserId?:number}) {
  const { companyId } = useBackend();
  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState("");
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [lastUpdated, setLastUpdated] = useState("");
  const [query, setQuery] = useState("");
  const [entityFilter, setEntityFilter] = useState("all");
  const [dateFilter, setDateFilter] = useState("7d");
  const refreshing = useRef(false);

  const loadLatest = useCallback(async (initial = false) => {
    if (!companyId || refreshing.current) return;
    refreshing.current = true;
    if (initial) setLoading(true);
    try {
      const response = await apiFetch(`/api/audit-logs?companyId=${companyId}&limit=50`, { cache: "no-store" });
      const payload = await response.json() as { logs?: AuditLogRow[]; hasMore?: boolean; nextCursor?: number | null; refreshedAt?: string; error?: string };
      if (!response.ok || !payload.logs) throw new Error(payload.error ?? "操作日志加载失败");
      setLogs(current => initial ? payload.logs! : mergeAuditLogs(payload.logs!, current));
      if (initial) {
        setHasMore(Boolean(payload.hasMore));
        setNextCursor(payload.nextCursor ?? null);
      }
      setLastUpdated(payload.refreshedAt ?? new Date().toISOString());
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "操作日志加载失败");
    } finally {
      refreshing.current = false;
      if (initial) setLoading(false);
    }
  }, [companyId]);

  const loadOlder = useCallback(async () => {
    if (!companyId || !nextCursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const response = await apiFetch(`/api/audit-logs?companyId=${companyId}&limit=50&beforeId=${nextCursor}`, { cache: "no-store" });
      const payload = await response.json() as { logs?: AuditLogRow[]; hasMore?: boolean; nextCursor?: number | null; error?: string };
      if (!response.ok || !payload.logs) throw new Error(payload.error ?? "更早的操作日志加载失败");
      setLogs(current => mergeAuditLogs(current, payload.logs!));
      setHasMore(Boolean(payload.hasMore));
      setNextCursor(payload.nextCursor ?? null);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "更早的操作日志加载失败");
    } finally {
      setLoadingOlder(false);
    }
  }, [companyId, loadingOlder, nextCursor]);

  useEffect(() => {
    const startup = window.setTimeout(() => { void loadLatest(true); }, 0);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadLatest(false);
    }, 5_000);
    const refreshOnFocus = () => { if (document.visibilityState === "visible") void loadLatest(false); };
    window.addEventListener("focus", refreshOnFocus);
    return () => { window.clearTimeout(startup); window.clearInterval(timer); window.removeEventListener("focus", refreshOnFocus); };
  }, [loadLatest]);

  const visibleLogs = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    const reference = lastUpdated ? new Date(lastUpdated) : null;
    const cutoff = !reference ? 0 : dateFilter === "today"
      ? new Date(businessToday(reference)+"T00:00:00+08:00").getTime()
      : dateFilter === "7d" ? reference.getTime() - 7 * 86_400_000 : 0;
    return logs.filter(log => {
      if (entityFilter !== "all" && log.entityType !== entityFilter) return false;
      if (cutoff && new Date(log.createdAt).getTime() < cutoff) return false;
      if (!normalizedQuery) return true;
      return `${log.actor} ${log.actorUsername} ${log.summary} ${log.entityId}`.toLocaleLowerCase().includes(normalizedQuery);
    });
  }, [dateFilter, entityFilter, lastUpdated, logs, query]);

  return <div className="page-stack audit-page">
    <SectionTitle eyebrow="责任追溯" title="实时操作日记" description="记录当前公司内谁在什么时间对哪一条业务数据执行了什么操作。页面每 5 秒自动同步。" action={<span className="audit-live"><i />近实时更新</span>} />
    <div className="audit-assurance"><ShieldCheck size={18} /><div><strong>日志按公司隔离并长期保留</strong><span>页面只展示必要的业务标识，不返回密钥、银行账号、联系方式、原始文件地址等敏感内容。</span></div>{lastUpdated && <small>最近同步 {formatAuditTime(lastUpdated, true)}</small>}</div>
    <article className="panel audit-panel">
      <div className="audit-toolbar"><label className="audit-search"><Search size={16} /><input aria-label="搜索操作日志" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索员工、动作或对象编号" /></label><select aria-label="对象类型" value={entityFilter} onChange={event => setEntityFilter(event.target.value)}><option value="all">全部对象</option><option value="ai_task">AI 助手任务</option><option value="customer_import">客户导入</option><option value="customer">客户档案</option><option value="order">订单</option><option value="review">审核任务</option><option value="invoice_request">开票申请</option><option value="invoice_provider_config">开票平台配置</option><option value="email_service_config">邮件服务配置</option><option value="maintenance_agent">系统维护</option><option value="report">经营报表</option><option value="company_member">公司成员</option><option value="system_settings">系统设置</option><option value="service_config">AI 服务</option><option value="document">订单文件</option></select><select aria-label="时间范围" value={dateFilter} onChange={event => setDateFilter(event.target.value)}><option value="today">今天</option><option value="7d">最近 7 天</option><option value="all">全部时间</option></select><button className="icon-text-btn" disabled={loading} onClick={() => void loadLatest(false)}><Activity size={15} />立即刷新</button></div>
      {exportUserId && <AuditCalendarExport key={exportUserId} companyId={companyId} userId={exportUserId} query={query} entityFilter={entityFilter} />}
      {error && <div className="success-banner backend-error audit-error"><AlertCircle size={18} /><div><strong>日志同步异常</strong><span>{error}</span></div></div>}
      {loading ? <div className="audit-empty"><span className="ai-orbit"><Activity size={25} /></span><strong>正在载入操作记录...</strong></div> : visibleLogs.length ? <div className="audit-timeline">{visibleLogs.map(log => <article className="audit-entry" key={log.id}><span className={`audit-entry-icon ${log.outcome === "failed" ? "is-failed" : ""}`}>{log.outcome === "failed" ? <AlertCircle size={17} /> : log.outcome === "success" ? <Check size={17} /> : <Clock3 size={17} />}</span><div className="audit-entry-main"><div><strong>{log.summary}</strong><Badge tone={log.outcome === "failed" ? "red" : log.outcome === "success" ? "green" : "gray"}>{{ success:"已完成", failed:"未成功", pending:"待处理", cancelled:"已取消" }[log.outcome]}</Badge></div><p><span>{log.entityLabel}</span><code>{log.entityId || "—"}</code><span>员工编号 {log.actorUserId ?? "系统"}</span>{log.actorUsername && <span>@{log.actorUsername}</span>}</p></div><time dateTime={log.createdAt}><Clock3 size={13} />{formatAuditTime(log.createdAt)}</time></article>)}</div> : <div className="audit-empty"><span><Activity size={28} /></span><strong>当前条件下没有操作记录</strong><p>调整筛选条件，或等待新的业务操作写入。</p></div>}
      {!loading && hasMore && <div className="audit-more"><button className="secondary-btn" disabled={loadingOlder} onClick={() => void loadOlder()}>{loadingOlder ? "正在加载..." : "加载更早的记录"}</button></div>}
    </article>
  </div>;
}

function mergeAuditLogs(first: AuditLogRow[], second: AuditLogRow[]) {
  const byId = new Map<number, AuditLogRow>();
  for (const log of [...first, ...second]) byId.set(log.id, log);
  return [...byId.values()].sort((left, right) => right.id - left.id);
}

function formatAuditTime(value: string, timeOnly = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return new Intl.DateTimeFormat("zh-CN", timeOnly
    ? { timeZone:"Asia/Shanghai",hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }
    : { timeZone:"Asia/Shanghai",year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }
  ).format(date);
}

function maintenanceCollection<T>(value: { items?: T[] } | T[] | undefined, fallback: T[] | undefined = []) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.items) ? value.items : fallback ?? [];
}

function maintenanceStatusOk(value: string | undefined) {
  return ["ok", "healthy", "running", "ready", "online", "connected", "reachable", "success", "passed"].includes(String(value ?? "").toLowerCase());
}

function maintenanceStatusText(value: string | undefined, healthyText = "正常") {
  if (!value) return "等待检查";
  return maintenanceStatusOk(value) ? healthyText : value === "unknown" ? "状态未知" : "需要检查";
}

function maintenanceBrokerOnline(value: MaintenanceBroker | null | undefined) {
  if (!value) return false;
  if (value.available === true || value.online === true) return true;
  return ["online", "ready", "healthy", "connected"].includes(String(value.status ?? "").toLowerCase());
}

function maintenanceBrokerLabel(value: MaintenanceBroker | null | undefined, serviceError = "") {
  if (serviceError) return "维护动作服务异常";
  if (maintenanceBrokerOnline(value)) return "本机维护代理在线";
  return ({
    not_configured: "本机维护代理未配置",
    invalid_configuration: "维护代理配置无效",
    queue_unavailable: "维护代理队列不可用",
    heartbeat_missing: "未检测到代理心跳",
    heartbeat_invalid: "代理心跳校验失败",
    heartbeat_expired: "代理心跳已过期",
  } as Record<string, string>)[String(value?.code ?? "")] ?? "本机维护代理不可用";
}

function isMaintenanceActionId(value: string): value is MaintenanceActionId {
  return Object.prototype.hasOwnProperty.call(maintenanceActionMeta, value);
}

function maintenanceAvailableActionIds(overview: MaintenanceOverview | null) {
  const entries = overview?.availableActions ?? overview?.eligibleActions ?? [];
  return entries.flatMap(entry => {
    if (typeof entry === "string") return isMaintenanceActionId(entry) ? [entry] : [];
    const candidate = String(entry.id ?? entry.action ?? "");
    return entry.available !== false && isMaintenanceActionId(candidate) ? [candidate] : [];
  });
}

function maintenanceOneClickAction(overview: MaintenanceOverview | null): MaintenanceActionId | null {
  const action = overview?.oneClickAction;
  return action && action !== "diagnostics.export" && maintenanceAvailableActionIds(overview).includes(action) ? action : null;
}

function maintenanceActionLabel(action: string) {
  return isMaintenanceActionId(action) ? maintenanceActionMeta[action].label : action;
}

const maintenancePlanStatuses = new Set<MaintenancePlanStatus>(["prepared", "queued", "dispatch_failed", "completed", "failed", "expired"]);

function isMaintenanceActionPlan(value: unknown, confirmable = false): value is MaintenanceActionPlan {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const plan = value as Record<string, unknown>;
  if (typeof plan.id !== "string" || !/^[0-9a-f-]{36}$/i.test(plan.id)) return false;
  if (typeof plan.action !== "string" || !isMaintenanceActionId(plan.action)) return false;
  if (typeof plan.status !== "string" || !maintenancePlanStatuses.has(plan.status as MaintenancePlanStatus)) return false;
  if (typeof plan.expiresAt !== "string" || !Number.isFinite(Date.parse(plan.expiresAt))) return false;
  if (typeof plan.updatedAt !== "string" || !Number.isFinite(Date.parse(plan.updatedAt))) return false;
  if (typeof plan.confirmationPhrase !== "string" || typeof plan.idempotencyKey !== "string") return false;
  return !confirmable || (plan.confirmationPhrase.length > 0 && /^[0-9a-f-]{36}$/i.test(plan.idempotencyKey));
}

function maintenancePlanRank(status: MaintenancePlanStatus) {
  if (["completed", "failed", "expired"].includes(status)) return 3;
  if (status === "queued") return 2;
  if (status === "dispatch_failed") return 1;
  return 0;
}

function mergeMaintenancePlans(current: MaintenanceActionPlan[], incoming: MaintenanceActionPlan[]) {
  const merged = new Map(current.map(plan => [plan.id, plan]));
  for (const plan of incoming) {
    const existing = merged.get(plan.id);
    const incomingTime = Date.parse(plan.updatedAt);
    const existingTime = existing ? Date.parse(existing.updatedAt) : Number.NEGATIVE_INFINITY;
    if (!existing || incomingTime > existingTime || (incomingTime === existingTime && maintenancePlanRank(plan.status) >= maintenancePlanRank(existing.status))) merged.set(plan.id, plan);
  }
  const order = [...incoming.map(plan => plan.id), ...current.map(plan => plan.id)];
  return [...new Set(order)].flatMap(id => {
    const plan = merged.get(id);
    return plan ? [plan] : [];
  }).slice(0, 30);
}

function maintenancePlanState(status: string) {
  const value = status.toLowerCase();
  if (value === "completed" || value === "success") return { label: "已完成", tone: "green" as const };
  if (value === "failed" || value === "dispatch_failed") return { label: value === "dispatch_failed" ? "派发失败" : "未成功", tone: "red" as const };
  if (value === "queued" || value === "running" || value === "executing") return { label: value === "queued" ? "已排队" : "执行中", tone: "blue" as const };
  if (value === "expired" || value === "cancelled") return { label: value === "expired" ? "已过期" : "已取消", tone: "gray" as const };
  return { label: "待确认", tone: "amber" as const };
}

function maintenanceOneClickPlanMessage(plan: MaintenanceActionPlan | undefined) {
  if (!plan) return "";
  const label = maintenanceActionLabel(plan.action);
  if (plan.status === "queued") return `“${label}”已提交给本机维护代理，正在等待执行结果…`;
  if (plan.status === "completed") return `一键处理完成：“${label}”已成功执行，系统已触发最新巡检。`;
  if (["failed", "dispatch_failed"].includes(plan.status)) return `“${label}”未能安全完成，未继续执行其他动作；请查看维护审计并转交服务器管理员。`;
  if (plan.status === "expired") return `“${label}”计划已过期且未执行，请重新点击一键处理。`;
  return "";
}

function MaintenanceAgentPage() {
  const { company, can } = useAccess();
  const [overview, setOverview] = useState<MaintenanceOverview | null>(null);
  const [broker, setBroker] = useState<MaintenanceBroker | null>(null);
  const [actionPlans, setActionPlans] = useState<MaintenanceActionPlan[]>([]);
  const [recentRuns, setRecentRuns] = useState<MaintenanceRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [oneClickRunning, setOneClickRunning] = useState(false);
  const [oneClickMessage, setOneClickMessage] = useState("");
  const [oneClickPlanId, setOneClickPlanId] = useState<string | null>(null);
  const [oneClickTimedOutPlanId, setOneClickTimedOutPlanId] = useState<string | null>(null);
  const [preparedPlan, setPreparedPlan] = useState<MaintenanceActionPlan | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [preparingAction, setPreparingAction] = useState<MaintenanceActionId | null>(null);
  const [executing, setExecuting] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [actionServiceError, setActionServiceError] = useState("");
  const [error, setError] = useState("");
  const actionRequestRef = useRef<Promise<MaintenanceActionLoadResult | null> | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);
  const queuedPlanFirstSeenRef = useRef(new Map<string, number>());
  const executingRef = useRef(false);

  const loadMaintenanceActions = useCallback(async () => {
    if (actionRequestRef.current) return actionRequestRef.current;
    const controller = new AbortController();
    actionAbortRef.current = controller;
    const request = (async (): Promise<MaintenanceActionLoadResult | null> => {
      try {
        const response = await apiFetch(`/api/maintenance/actions?companyId=${company.id}`, { cache: "no-store", signal: controller.signal });
        const payload = await response.json().catch(() => ({})) as { broker?: MaintenanceBroker; plans?: unknown[]; error?: string; code?: string };
        if (!response.ok) {
          const suffix = payload.code ? `（${payload.code}）` : `（HTTP ${response.status}）`;
          throw new Error(`${payload.error ?? "维护动作服务请求失败"}${suffix}`);
        }
        if (!payload.broker || !Array.isArray(payload.plans) || !payload.plans.every(plan => isMaintenanceActionPlan(plan))) throw new Error("维护动作服务返回的数据不完整");
        const plans = payload.plans as MaintenanceActionPlan[];
        setBroker(payload.broker);
        setActionPlans(current => mergeMaintenancePlans(current, plans));
        setActionServiceError("");
        return { broker: payload.broker, plans };
      } catch (reason) {
        if (reason instanceof DOMException && reason.name === "AbortError") return null;
        setActionServiceError(reason instanceof Error ? reason.message : "维护动作服务异常");
        return null;
      }
    })();
    actionRequestRef.current = request;
    try {
      return await request;
    } finally {
      if (actionRequestRef.current === request) actionRequestRef.current = null;
      if (actionAbortRef.current === controller) actionAbortRef.current = null;
    }
  }, [company.id]);

  const loadOverview = useCallback(async () => {
    await Promise.resolve();
    setLoading(true);
    try {
      const [response] = await Promise.all([
        apiFetch(`/api/maintenance?companyId=${company.id}`, { cache: "no-store" }),
        loadMaintenanceActions(),
      ]);
      const payload = await response.json().catch(() => ({})) as { overview?: MaintenanceOverview; recentRuns?: MaintenanceRun[]; error?: string };
      if (!response.ok || !payload.overview) throw new Error(payload.error ?? "主机维护状态加载失败");
      setOverview(payload.overview);
      setRecentRuns(Array.isArray(payload.recentRuns) ? payload.recentRuns : []);
      if (payload.overview.broker) setBroker(current => current ?? payload.overview!.broker!);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "主机维护状态加载失败");
    } finally {
      setLoading(false);
    }
  }, [company.id, loadMaintenanceActions]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadOverview(); }, 0);
    return () => window.clearTimeout(timer);
  }, [loadOverview]);

  useEffect(() => () => {
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
    actionRequestRef.current = null;
    queuedPlanFirstSeenRef.current.clear();
  }, [company.id]);

  useEffect(() => {
    if (!preparedPlan) return;
    const delay = Math.max(0, Math.min(Date.parse(preparedPlan.expiresAt) - Date.now(), 2_147_483_647));
    const timer = window.setTimeout(() => {
      if (executingRef.current) return;
      setActionError("维护计划已过期且未执行，请重新巡检后生成新计划。");
      if (preparedPlan.id === oneClickPlanId) setOneClickMessage(`“${maintenanceActionLabel(preparedPlan.action)}”计划已过期且未执行，请重新点击一键处理。`);
      setPreparedPlan(null);
      setConfirmation("");
      void loadMaintenanceActions();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [loadMaintenanceActions, oneClickPlanId, preparedPlan]);

  const queuedPlanKey = actionPlans.filter(plan => plan.status === "queued").map(plan => plan.id).sort().join(",");
  useEffect(() => {
    const queuedIds = queuedPlanKey ? queuedPlanKey.split(",") : [];
    const queuedSet = new Set(queuedIds);
    for (const id of queuedPlanFirstSeenRef.current.keys()) {
      if (!queuedSet.has(id)) queuedPlanFirstSeenRef.current.delete(id);
    }
    const now = Date.now();
    for (const id of queuedIds) {
      if (!queuedPlanFirstSeenRef.current.has(id)) queuedPlanFirstSeenRef.current.set(id, now);
    }
    if (!queuedIds.length) return;

    let cancelled = false;
    let timer: number | null = null;
    const hasPollablePlan = () => queuedIds.some(id => Date.now() - (queuedPlanFirstSeenRef.current.get(id) ?? Date.now()) < 5 * 60_000);
    const clearTimer = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };
    const schedule = (delay = 2_000) => {
      clearTimer();
      if (cancelled || document.visibilityState !== "visible" || !hasPollablePlan()) return;
      timer = window.setTimeout(() => { void poll(); }, delay);
    };
    const poll = async () => {
      timer = null;
      if (cancelled || document.visibilityState !== "visible") return;
      if (oneClickPlanId && queuedIds.includes(oneClickPlanId)) {
        const firstSeen = queuedPlanFirstSeenRef.current.get(oneClickPlanId) ?? Date.now();
        if (Date.now() - firstSeen >= 5 * 60_000) {
          setOneClickTimedOutPlanId(oneClickPlanId);
          setOneClickMessage("本机维护代理仍未返回最终结果；系统不会继续执行其他动作，请刷新维护记录或交由服务器管理员检查。");
        }
      }
      if (!hasPollablePlan()) return;
      const result = await loadMaintenanceActions();
      const trackedPlan = oneClickPlanId ? result?.plans.find(plan => plan.id === oneClickPlanId) : undefined;
      if (trackedPlan && ["completed", "failed", "dispatch_failed", "expired"].includes(trackedPlan.status)) {
        setOneClickTimedOutPlanId(null);
        setActionNotice("");
        if (trackedPlan.status === "completed") await loadOverview();
        return;
      }
      schedule();
    };
    const visibilityChanged = () => {
      if (document.visibilityState === "visible") schedule();
      else clearTimer();
    };

    document.addEventListener("visibilitychange", visibilityChanged);
    schedule();
    return () => {
      cancelled = true;
      clearTimer();
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [loadMaintenanceActions, loadOverview, oneClickPlanId, queuedPlanKey]);

  async function runLocalMaintenanceScan(): Promise<{ overview: MaintenanceOverview; report: MaintenanceReport } | null> {
    if (!can("maintenance.run")) return null;
    setError("");
    try {
      const response = await apiFetch("/api/maintenance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId: company.id }),
      });
      const payload = await response.json().catch(() => ({})) as { overview?: MaintenanceOverview; report?: MaintenanceReport; error?: string };
      if (!response.ok || !payload.overview || !payload.report) throw new Error(payload.error ?? "系统运维巡检失败");
      setOverview(payload.overview);
      setBroker(current => payload.overview?.broker ?? current);
      window.setTimeout(() => { void loadOverview(); }, 0);
      return { overview: payload.overview, report: payload.report };
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "系统运维巡检失败");
      return null;
    }
  }

  async function prepareMaintenanceAction(action: MaintenanceActionId): Promise<MaintenanceActionPlan | null> {
    if (!can("maintenance.execute") || !maintenanceBrokerOnline(broker ?? overview?.broker) || oneClickRunning || preparedPlan || actionPlans.some(plan => plan.status === "queued") || preparingAction || executing) return null;
    setPreparingAction(action); setActionError(""); setActionNotice("");
    try {
      const response = await apiFetch("/api/maintenance/actions/prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId: company.id, action }),
      });
      const payload = await response.json().catch(() => ({})) as { plan?: unknown; broker?: MaintenanceBroker; error?: string };
      if (!response.ok || !isMaintenanceActionPlan(payload.plan, true)) throw new Error(payload.error ?? "无法生成受控维护计划");
      if (payload.plan.action !== action) throw new Error("维护计划校验失败，请重新巡检后再试");
      const plan = payload.plan;
      if (payload.broker) setBroker(payload.broker);
      setPreparedPlan(plan);
      setActionPlans(current => mergeMaintenancePlans(current, [plan]));
      setConfirmation("");
      return plan;
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "无法生成受控维护计划");
      return null;
    } finally {
      setPreparingAction(null);
    }
  }

  async function prepareOneClickMaintenanceAction(): Promise<MaintenanceActionPlan | null> {
    setActionError(""); setActionNotice("");
    try {
      const response = await apiFetch("/api/maintenance/actions/one-click/prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId: company.id }),
      });
      const payload = await response.json().catch(() => ({})) as { plan?: unknown; broker?: MaintenanceBroker; error?: string };
      if (!response.ok || !isMaintenanceActionPlan(payload.plan, true) || payload.plan.action === "diagnostics.export") {
        throw new Error(payload.error ?? "服务器复核后未能生成安全的一键维护计划");
      }
      const plan = payload.plan;
      if (payload.broker) setBroker(payload.broker);
      setPreparedPlan(plan);
      setActionPlans(current => mergeMaintenancePlans(current, [plan]));
      setConfirmation("");
      return plan;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "服务器复核后未能生成安全的一键维护计划";
      setActionError(message);
      setOneClickMessage(`${message}；未执行任何系统动作。`);
      return null;
    }
  }

  async function handleOneClickMaintenance() {
    if (!can("maintenance.run") || oneClickRunning || preparedPlan || actionPlans.some(plan => plan.status === "queued") || preparingAction || executing) return;
    setOneClickRunning(true);
    setOneClickPlanId(null);
    setOneClickTimedOutPlanId(null);
    setOneClickMessage("正在巡检环境、网络、端口和固定服务，并匹配安全处理动作…");
    setActionError("");
    try {
      const result = await runLocalMaintenanceScan();
      if (!result) {
        setOneClickMessage("一键处理未完成，请根据上方错误提示重试。");
        return;
      }
      const action = maintenanceOneClickAction(result.overview);
      if (!action) {
        setOneClickMessage(result.overview.status === "healthy"
          ? "巡检完成：当前没有需要自动修复的问题。"
          : "巡检完成：当前问题超出自动修复白名单，未执行任何系统动作；请按诊断建议转交服务器管理员处理。");
        return;
      }
      const actionLabel = maintenanceActionMeta[action].label;
      if (!can("maintenance.execute")) {
        setOneClickMessage(`已定位可处理项“${actionLabel}”，但当前账号只有诊断权限；请由系统运维员、管理员或所有者确认执行。`);
        return;
      }
      const plan = await prepareOneClickMaintenanceAction();
      if (!plan) return;
      setOneClickPlanId(plan?.id ?? null);
      setOneClickMessage(`服务器已复核并匹配“${maintenanceActionLabel(plan.action)}”，请在确认窗口完成最后授权。`);
    } finally {
      setOneClickRunning(false);
    }
  }

  function closePreparedMaintenancePlan() {
    if (executing) return;
    if (preparedPlan?.id && preparedPlan.id === oneClickPlanId) {
      setOneClickMessage(`已关闭“${maintenanceActionLabel(preparedPlan.action)}”确认，计划未执行并将在有效期后自动失效。`);
      setOneClickPlanId(null);
      setOneClickTimedOutPlanId(null);
    }
    setPreparedPlan(null);
    setConfirmation("");
    setActionError("");
  }

  async function executeMaintenanceAction() {
    if (!preparedPlan || executing || confirmation.trim() !== preparedPlan.confirmationPhrase || !can("maintenance.execute")) return;
    if (Date.parse(preparedPlan.expiresAt) <= Date.now()) {
      setActionError("维护计划已过期且未执行，请重新巡检后生成新计划。");
      if (preparedPlan.id === oneClickPlanId) setOneClickMessage(`“${maintenanceActionLabel(preparedPlan.action)}”计划已过期且未执行，请重新点击一键处理。`);
      setPreparedPlan(null);
      setConfirmation("");
      void loadMaintenanceActions();
      return;
    }
    executingRef.current = true;
    setExecuting(true); setActionError("");
    let staleOrExpired = false;
    try {
      const response = await apiFetch("/api/maintenance/actions/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId: company.id, planId: preparedPlan.id, confirmation: confirmation.trim(), idempotencyKey: preparedPlan.idempotencyKey }),
      });
      const payload = await response.json().catch(() => ({})) as { plan?: unknown; broker?: MaintenanceBroker; queued?: boolean; idempotent?: boolean; error?: string; code?: string };
      if (!response.ok) {
        staleOrExpired = ["maintenance_plan_expired", "maintenance_plan_stale", "maintenance_action_not_eligible"].includes(String(payload.code ?? ""));
        if (staleOrExpired) {
          setPreparedPlan(null);
          setConfirmation("");
        }
        throw new Error(payload.error ?? (response.status === 503 ? "本机维护代理不可用" : "受控维护动作提交失败"));
      }
      if (!isMaintenanceActionPlan(payload.plan, true) || payload.plan.id !== preparedPlan.id || payload.plan.action !== preparedPlan.action || payload.plan.status !== "queued") {
        throw new Error("维护动作服务返回的计划与已确认计划不一致，未继续处理");
      }
      const plan = payload.plan;
      if (payload.broker) setBroker(payload.broker);
      setActionPlans(current => mergeMaintenancePlans(current, [plan]));
      if (preparedPlan.id === oneClickPlanId) setOneClickMessage(`“${maintenanceActionLabel(preparedPlan.action)}”已提交给本机维护代理，正在等待执行结果…`);
      setActionNotice(`${maintenanceActionMeta[preparedPlan.action].label}已${payload.idempotent ? "确认在处理队列中" : "提交给本机维护代理"}，执行结果将写入维护审计。`);
      setPreparedPlan(null);
      setConfirmation("");
      window.setTimeout(() => { void loadOverview(); }, 1200);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "受控维护动作提交失败";
      setActionError(message);
      if (preparedPlan.id === oneClickPlanId) setOneClickMessage(staleOrExpired
        ? `${message}；原计划未执行，请重新点击一键处理。`
        : `“${maintenanceActionLabel(preparedPlan.action)}”提交未成功，计划尚未执行；请核对错误后重试或取消。`);
      void loadMaintenanceActions();
    } finally {
      executingRef.current = false;
      setExecuting(false);
    }
  }

  const issueCount = overview?.findings.filter(item => item.severity !== "info").length ?? 0;
  const state = overview ? maintenanceState(overview.status) : maintenanceState("attention");
  const currentBroker = broker ?? overview?.broker ?? null;
  const developmentLocalMode = overview?.runtime?.managedWindowsInstallation === false;
  const brokerOnline = !developmentLocalMode && !actionServiceError && maintenanceBrokerOnline(currentBroker);
  const brokerLabel = developmentLocalMode ? "开发模式 · 本地只读巡检" : maintenanceBrokerLabel(currentBroker, actionServiceError);
  const brokerMessage = developmentLocalMode
    ? "当前自动巡检完全在本机运行且不调用云端 AI；正式 Windows 服务、HTTPS 和修复代理只在交付安装后启用。"
    : actionServiceError || currentBroker?.message || (brokerOnline
      ? "每个动作都要先准备计划，再输入确认词执行。"
      : "请在 Windows 服务器检查本机维护代理安装、配置和运行状态；当前所有修复按钮已禁用。");
  const availableActionIds = maintenanceAvailableActionIds(overview);
  const hasQueuedMaintenancePlan = actionPlans.some(plan => plan.status === "queued");
  const hasActiveMaintenancePlan = Boolean(preparedPlan) || hasQueuedMaintenancePlan;
  const trackedOneClickPlan = oneClickPlanId ? actionPlans.find(item => item.id === oneClickPlanId) : undefined;
  const trackedOneClickTerminal = trackedOneClickPlan && ["completed", "failed", "dispatch_failed", "expired"].includes(trackedOneClickPlan.status);
  const visibleOneClickMessage = trackedOneClickTerminal
    ? maintenanceOneClickPlanMessage(trackedOneClickPlan)
    : oneClickTimedOutPlanId === oneClickPlanId
      ? oneClickMessage
      : maintenanceOneClickPlanMessage(trackedOneClickPlan) || oneClickMessage;
  const host = overview?.host;
  const applicationStatus = overview?.application?.status ?? host?.readiness?.status;
  const applicationUptime = overview?.runtime?.uptimeSeconds ?? overview?.application?.uptimeSeconds ?? 0;
  const services = maintenanceCollection(overview?.services, host?.services);
  const overviewDependencies = maintenanceCollection(overview?.dependencies);
  const dependencies: MaintenanceDependencyState[] = overviewDependencies.length ? overviewDependencies : [
    ...(host?.dependencies?.node ? [{ id: "node", name: "Node.js", status: host.dependencies.node.supported === false ? "warning" : "ok", version: host.dependencies.node.version, detail: "随系统运行时" }] : []),
    ...(host?.dependencies?.powershell ? [{ id: "powershell", name: "Windows PowerShell", status: host.dependencies.powershell.available ? "ok" : "warning", version: host.dependencies.powershell.version, detail: host.dependencies.powershell.available ? "可用" : "不可用" }] : []),
    ...(host?.dependencies?.disk ? [{ id: "disk", name: "系统盘空间", status: host.dependencies.disk.status || ((host.dependencies.disk.freePercent ?? 0) >= 15 ? "ok" : "warning"), detail: `剩余 ${host.dependencies.disk.freeGiB ?? "—"} GiB / ${host.dependencies.disk.totalGiB ?? "—"} GiB` }] : []),
  ];
  const ports = overview?.network?.ports ?? host?.ports ?? [];
  const dns = overview?.network?.dns ?? host?.dns ?? [];
  return <div className="page-stack maintenance-page">
    <SectionTitle eyebrow="Windows 主机受控运维" title="系统维护中心" description="自动检查服务器或电脑的环境依赖、DNS/网络、端口和智序服务；所有修复都受固定白名单和人工确认约束。" action={<span className={`maintenance-live tone-${brokerOnline ? "green" : actionServiceError ? "red" : state.tone}`}><i />{brokerOnline ? "本机代理在线 · 受控维护" : brokerLabel}</span>} />
    <div className={`maintenance-one-click ${oneClickRunning ? "is-running" : ""}`} role="status" aria-live="polite"><span className="maintenance-one-click-icon"><Sparkles size={21} /></span><div><strong>一键处理系统问题</strong><span>本机程序巡检 → 服务端确定性匹配单个固定修复 → 人工确认后执行；不调用云端 AI，也不会触碰账号、角色或业务数据。</span>{visibleOneClickMessage && <small>{visibleOneClickMessage}</small>}</div><button className="primary-btn" aria-busy={oneClickRunning} disabled={!can("maintenance.run") || oneClickRunning || hasActiveMaintenancePlan || Boolean(preparingAction) || executing} onClick={() => void handleOneClickMaintenance()}><Zap size={16} />{oneClickRunning ? "正在处理…" : hasQueuedMaintenancePlan ? "等待当前处理" : "一键处理"}</button></div>
    <div className="maintenance-assurance"><ShieldCheck size={20} /><div><strong>权限给到维护动作，不给到管理系统</strong><span>状态检查由本机固定程序完成；修复只能从四个固定动作中选择，必须先生成计划并再次输入确认词。系统没有任意命令、SQL、下载依赖或业务 API。</span></div><code>{overview?.assistant.policyVersion || "maintenance-controlled-v1"}</code></div>
    {error && <div className="success-banner backend-error"><AlertCircle size={19} /><div><strong>系统维护异常</strong><span>{error}</span></div></div>}
    {actionNotice && <div className="success-banner large"><CheckCircle2 size={19} /><div><strong>受控动作已受理</strong><span>{actionNotice}</span></div><button aria-label="关闭提示" onClick={() => setActionNotice("")}><X size={16} /></button></div>}

    <div className="metrics-grid maintenance-metrics">
      <article className="metric-card"><div className="metric-top"><span>Windows 主机</span><span className="metric-icon blue"><PackageCheck size={18} /></span></div><strong>{loading ? "检查中" : [host?.platform, host?.release].filter(Boolean).join(" ") || "等待本机代理"}</strong><div className="metric-foot neutral">{host?.architecture || "架构未知"} · 内存可用 <span>{host?.memory?.freePercent == null ? "—" : `${host.memory.freePercent}%`}</span></div></article>
      <article className="metric-card"><div className="metric-top"><span>智序应用</span><span className={`metric-icon ${maintenanceStatusOk(applicationStatus) ? "green" : "amber"}`}><Activity size={18} /></span></div><strong>{loading ? "检查中" : maintenanceStatusText(applicationStatus, "运行正常")}</strong><div className="metric-foot neutral">运行时长 <span>{formatUptime(applicationUptime)}</span></div></article>
      <article className="metric-card"><div className="metric-top"><span>PostgreSQL</span><span className={`metric-icon ${maintenanceStatusOk(overview?.database?.status) ? "green" : "amber"}`}><Database size={18} /></span></div><strong>{loading ? "检查中" : maintenanceStatusText(overview?.database?.status, "连接正常")}</strong><div className="metric-foot neutral">本机探测延迟 <span>{overview?.database?.latencyMs == null ? "—" : `${overview.database.latencyMs} ms`}</span></div></article>
      <article className="metric-card"><div className="metric-top"><span>本机维护代理</span><span className={`metric-icon ${brokerOnline ? "green" : "amber"}`}><Bot size={18} /></span></div><strong>{loading ? "检查中" : brokerLabel}</strong><div className="metric-foot neutral">{currentBroker?.version || currentBroker?.policyVersion ? `策略 ${currentBroker.version || currentBroker.policyVersion}` : currentBroker?.code || "固定动作执行通道"} <span>{issueCount} 项关注</span></div></article>
    </div>

    <div className="maintenance-runtime-grid">
      <article className="panel maintenance-runtime-card"><div className="panel-title"><div><span className="eyebrow">环境依赖</span><h2>运行基线</h2></div><PackageCheck size={20} /></div><div className="maintenance-check-list">{dependencies.length ? dependencies.map((item, index) => <div key={item.id ?? `${item.name}-${index}`}><span className={maintenanceStatusOk(item.status) ? "is-ok" : "is-warning"}>{maintenanceStatusOk(item.status) ? <Check size={14} /> : <AlertCircle size={14} />}</span><div><strong>{item.name}</strong><small>{item.version || item.detail || "已完成状态探测"}{item.expectedVersion ? ` · 要求 ${item.expectedVersion}` : ""}</small></div><Badge tone={maintenanceStatusOk(item.status) ? "green" : "amber"}>{maintenanceStatusText(item.status)}</Badge></div>) : <div className="maintenance-mini-empty">{host?.nodeVersion ? <><span className="is-ok"><Check size={14} /></span><div><strong>Node.js {host.nodeVersion}</strong><small>等待本机代理返回其余依赖校验</small></div></> : <><Clock3 size={16} /><span>等待依赖清单</span></>}</div>}</div></article>
      <article className="panel maintenance-runtime-card"><div className="panel-title"><div><span className="eyebrow">DNS / 网络 / 端口</span><h2>连通性</h2></div><Zap size={20} /></div><div className="maintenance-probe-grid">{ports.map(item => <div key={`port-${item.id}`} className={item.reachable ? "is-ok" : "is-failed"}><strong>{item.port}</strong><small>{item.id}</small><span>{item.reachable ? "可达" : "不可达"}</span></div>)}{dns.map(item => <div key={`dns-${item.id}`} className={maintenanceStatusOk(item.status) ? "is-ok" : "is-failed"}><strong>DNS</strong><small>{item.target || item.id}</small><span>{maintenanceStatusText(item.status)}</span></div>)}{!ports.length && !dns.length && <div className="maintenance-mini-empty"><Clock3 size={16} /><span>等待网络与端口探测</span></div>}</div></article>
      <article className="panel maintenance-runtime-card"><div className="panel-title"><div><span className="eyebrow">Windows 服务</span><h2>智序服务栈</h2></div><Activity size={20} /></div><div className="maintenance-check-list">{services.length ? services.map(item => { const serviceOk = developmentLocalMode || maintenanceStatusOk(item.state); return <div key={item.id}><span className={serviceOk ? "is-ok" : "is-warning"}>{serviceOk ? <Check size={14} /> : <AlertCircle size={14} />}</span><div><strong>{item.name}</strong><small>{developmentLocalMode ? "正式交付安装后由 Windows 服务托管" : item.detail || item.id}</small></div><Badge tone={serviceOk ? "green" : "amber"}>{developmentLocalMode ? "开发模式不适用" : maintenanceStatusText(item.state, "运行中")}</Badge></div>; }) : <div className="maintenance-mini-empty"><Clock3 size={16} /><span>等待服务状态</span></div>}</div></article>
    </div>

    <div className="maintenance-control-grid">
        <article className="panel maintenance-action-panel">
          <div className="panel-title"><div><span className="eyebrow">人工确认后执行</span><h2>固定修复动作</h2></div><ShieldCheck size={21} /></div>
          <div className={`maintenance-broker-state ${brokerOnline ? "is-online" : "is-offline"}`}>{brokerOnline ? <CheckCircle2 size={17} /> : <AlertCircle size={17} />}<div><strong>{brokerLabel}</strong><span>{brokerMessage}</span></div></div>
          {actionError && <div className="maintenance-action-error"><AlertCircle size={15} />{actionError}</div>}
          <div className="maintenance-action-list">{(Object.keys(maintenanceActionMeta) as MaintenanceActionId[]).map(action => { const meta = maintenanceActionMeta[action]; const eligible = availableActionIds.includes(action); const disabled = !can("maintenance.execute") || !brokerOnline || !eligible || oneClickRunning || hasActiveMaintenancePlan || Boolean(preparingAction) || executing; return <button key={action} disabled={disabled} onClick={() => void prepareMaintenanceAction(action)}><span className={`tone-${meta.tone}`}>{action === "diagnostics.export" ? <FileSearch size={17} /> : action === "dns.flush" ? <Zap size={17} /> : <Activity size={17} />}</span><div><strong>{meta.label}</strong><small>{meta.summary}</small><em>{actionServiceError ? "动作服务异常" : !brokerOnline ? "代理不可用" : !can("maintenance.execute") ? "没有 maintenance.execute 权限" : hasQueuedMaintenancePlan ? "已有动作正在处理" : !eligible ? "当前状态不允许" : preparingAction === action ? "正在准备执行计划..." : "准备计划"}</em></div><Badge tone={meta.tone}>{meta.risk}</Badge></button>; })}</div>
          {actionPlans.length > 0 && <div className="maintenance-plan-status-list"><strong>最近动作状态</strong>{actionPlans.slice(0, 3).map(plan => { const planState = maintenancePlanState(plan.status); return <div key={plan.id}><span>{maintenanceActionLabel(plan.action)}</span><code>{plan.id}</code><Badge tone={planState.tone}>{planState.label}</Badge></div>; })}</div>}
          {!can("maintenance.execute") && <div className="maintenance-permission-note"><LockKeyhole size={15} /><span>当前账号可以查看主机状态，但没有固定修复权限。该权限只能由人工分配，系统不能自行提升。</span></div>}
        </article>

        <article className="panel maintenance-boundary"><div className="panel-title"><div><span className="eyebrow">代码级能力白名单</span><h2>明确的权限边界</h2></div><ShieldCheck size={21} /></div><div className="maintenance-policy allowed"><strong>允许</strong><ul><li>固定环境、依赖、DNS、网络、端口与服务诊断</li><li>人工确认后执行四个固定修复动作</li><li>输出脱敏结论并记录完整维护审计</li></ul></div><div className="maintenance-policy denied"><strong>永久禁止</strong><ul><li>管理系统账号、用户名/密码、角色等级和公司成员</li><li>读取或修改客户、订单、报表及开票数据</li><li>执行任意命令、任意 SQL、任意文件/网址操作</li><li>下载依赖、联网脚本、升级、恢复、回退或卸载</li></ul></div></article>

        <article className="panel maintenance-history"><div className="panel-title"><div><span className="eyebrow">维护审计</span><h2>最近巡检与动作</h2></div><button className="icon-only" aria-label="刷新维护记录" disabled={loading} onClick={() => void loadOverview()}><Activity size={16} /></button></div>{recentRuns.length ? <div>{recentRuns.map(run => { const runState = maintenanceState(run.riskLevel); return <article key={run.auditId}><span className={`tone-${runState.tone}`}><Activity size={15} /></span><div><strong>{maintenanceActionLabel(run.action)}</strong><small>{run.actor} · {new Date(run.createdAt).toLocaleString("zh-CN")}</small><em>{run.aiUsed ? run.model : "本机固定规则"} · {run.findingCount} 项</em></div><Badge tone={runState.tone}>{runState.label}</Badge></article>; })}</div> : <div className="maintenance-empty"><Clock3 size={23} /><strong>尚无维护记录</strong><span>首次巡检或受控动作后会显示脱敏审计。</span></div>}</article>
    </div>

    <article className="panel maintenance-findings"><div className="panel-title"><div><span className="eyebrow">主机自动巡检</span><h2>当前系统发现</h2><p>只包含 Windows 环境、依赖、网络、端口和智序服务状态，不读取任何业务记录。</p></div><Badge tone={state.tone}>{overview?.findings.length ?? 0} 项</Badge></div>{loading ? <div className="maintenance-empty"><span className="auth-loader" />正在检查主机状态...</div> : overview?.findings.length ? <div className="maintenance-finding-list">{overview.findings.map(item => <article key={item.code} className={`severity-${item.severity}`}><span>{item.severity === "critical" ? <AlertCircle size={17} /> : item.severity === "warning" ? <Clock3 size={17} /> : <CheckCircle2 size={17} />}</span><div><strong>{item.title}</strong><p>{item.detail}</p><small>{item.recommendation}</small></div><Badge tone={item.severity === "critical" ? "red" : item.severity === "warning" ? "amber" : "blue"}>{item.severity === "critical" ? "重要" : item.severity === "warning" ? "关注" : "提示"}</Badge></article>)}</div> : <div className="maintenance-empty"><CheckCircle2 size={25} /><strong>当前没有主机告警</strong><span>环境依赖、网络端口和智序服务未发现需要处理的问题。</span></div>}</article>

    {preparedPlan && <ModalLayer className="modal-layer maintenance-confirm-layer" role="dialog" aria-modal="true" aria-label="确认受控维护动作"><button className="modal-backdrop" aria-label="取消维护动作" onClick={closePreparedMaintenancePlan} /><form className="modal-card maintenance-confirm-card" onSubmit={event => { event.preventDefault(); void executeMaintenanceAction(); }}><div className="panel-title"><div><span className="eyebrow">第二阶段确认</span><h2>{maintenanceActionMeta[preparedPlan.action].label}</h2><p>计划已由服务端固定，任何页面请求都不能更换动作或追加参数。</p></div><button type="button" className="icon-only" aria-label="关闭确认" disabled={executing} onClick={closePreparedMaintenancePlan}><X size={19} /></button></div><div className={`maintenance-plan-risk tone-${maintenanceActionMeta[preparedPlan.action].tone}`}><AlertCircle size={18} /><div><strong>{maintenanceActionMeta[preparedPlan.action].risk}</strong><span>{maintenanceActionMeta[preparedPlan.action].impact}</span></div></div><dl className="maintenance-plan-details"><div><dt>固定动作</dt><dd><code>{preparedPlan.action}</code></dd></div><div><dt>计划编号</dt><dd><code>{preparedPlan.id}</code></dd></div><div><dt>有效期至</dt><dd>{new Date(preparedPlan.expiresAt).toLocaleString("zh-CN")}</dd></div><div><dt>审计</dt><dd>执行前后状态与操作者将被记录</dd></div></dl><label className="maintenance-confirm-input"><span>请输入确认词 <strong>{preparedPlan.confirmationPhrase}</strong></span><input autoFocus autoComplete="off" value={confirmation} onChange={event => setConfirmation(event.target.value)} placeholder={preparedPlan.confirmationPhrase} /></label>{actionError && <p className="form-error" role="alert">{actionError}</p>}<div className="maintenance-confirm-warning"><LockKeyhole size={15} /><span>确认仅授权这一条计划；不会授予系统账号、角色、业务数据或任意系统命令权限。</span></div><div className="review-actions"><button type="button" className="secondary-btn" disabled={executing} onClick={closePreparedMaintenancePlan}>取消</button><button className="primary-btn" disabled={executing || confirmation.trim() !== preparedPlan.confirmationPhrase}>{executing ? "正在提交..." : "确认并执行固定动作"}</button></div></form></ModalLayer>}
  </div>;
}

function maintenanceState(value: MaintenanceRiskLevel) {
  if (value === "degraded") return { label: "需要处理", tone: "red" };
  if (value === "attention") return { label: "需要关注", tone: "amber" };
  return { label: "运行正常", tone: "green" };
}

function formatUptime(value: number) {
  if (!Number.isFinite(value) || value < 0) return "未知";
  const days = Math.floor(value / 86_400);
  const hours = Math.floor((value % 86_400) / 3_600);
  const minutes = Math.floor((value % 3_600) / 60);
  return days ? `${days} 天 ${hours} 小时` : hours ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`;
}

function SystemSettingsPage({ company, onCompanyUpdated }: { company: Company; onCompanyUpdated: () => Promise<void> }) {
  const { can } = useAccess();
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [companyFormRevision, setCompanyFormRevision] = useState(company.revision);
  const [companyFormKey, setCompanyFormKey] = useState(0);
  const companyFormStale = companyFormRevision !== company.revision;
  useEffect(() => { void apiFetch(`/api/settings?companyId=${company.id}`).then(response => response.json() as Promise<{ settings?: Record<string, unknown> }>).then(payload => setSettings(payload.settings ?? null)); }, [company.id]);
  async function saveCompany(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setError(""); setMessage("");
    try {
      const body = Object.fromEntries(new FormData(event.currentTarget).entries());
      if (!String(body.bankAccount ?? "").trim()) delete body.bankAccount;
      body.revision = String(companyFormRevision);
      const response = await apiFetch(`/api/companies/${company.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json() as { error?: string; revision?: number };
      if (!response.ok) throw new Error(payload.error ?? "公司资料保存失败");
      setCompanyFormRevision(Number(payload.revision ?? companyFormRevision + 1));
      await onCompanyUpdated(); setMessage("公司与开票资料已保存");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "公司资料保存失败"); }
    finally { setSaving(false); }
  }
  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!settings) return; setSaving(true); setError(""); setMessage("");
    const form = new FormData(event.currentTarget);
    const body = { companyId: company.id, timezone: form.get("timezone"), currency: form.get("currency"), reviewThreshold: Number(form.get("reviewThreshold")) / 100, autoCustomerMatch: form.get("autoCustomerMatch") === "on", duplicateOrderCheck: form.get("duplicateOrderCheck") === "on", emailNotifications: form.get("emailNotifications") === "on" };
    try {
      const response = await apiFetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(((await response.json()) as { error?: string }).error ?? "系统设置保存失败");
      setMessage("系统设置已保存");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "系统设置保存失败"); }
    finally { setSaving(false); }
  }
  return <div className="page-stack"><SectionTitle eyebrow="系统配置" title="系统设置" description={`当前配置范围：${company.name}`} />
    {message && <div className="success-banner large"><CheckCircle2 size={20} /><div><strong>保存成功</strong><span>{message}</span></div></div>}{error && <p className="form-error">{error}</p>}
    {can("services.read") && <ServiceConfigSection key={company.id} companyId={company.id} canManage={can("services.write")} />}
    {companyFormStale && <div className="permission-note"><AlertCircle size={16} />公司资料已被其他管理员更新。<button type="button" className="small-btn" onClick={() => { setCompanyFormRevision(company.revision); setCompanyFormKey(value => value + 1); setError(""); }}>重新载入最新资料</button></div>}
    <form key={`${company.id}-${companyFormKey}`} className="panel settings-panel" onSubmit={saveCompany}><div className="panel-title"><div><span className="eyebrow">主体与开票资料</span><h2>我的公司</h2></div><Badge tone="green">已启用</Badge></div><div className="form-grid"><label className="wide"><span>公司全称 *</span><input name="name" required defaultValue={company.name} /></label><label><span>公司简称</span><input name="shortName" defaultValue={company.shortName} /></label><label><span>税号 *</span><input name="taxNumber" required defaultValue={company.taxNumber} /></label><label className="wide"><span>开票地址</span><input name="invoiceAddress" defaultValue={company.invoiceAddress} /></label><label className="wide"><span>开户行</span><input name="bankName" defaultValue={company.bankName} /></label><label className="wide"><span>银行地址</span><input name="bankAddress" defaultValue={company.bankAddress} /></label><label><span>银行账号</span><input name="bankAccount" defaultValue="" placeholder={company.bankAccount ? "已保存，留空不修改" : "请输入银行账号"} autoComplete="off" /></label><label><span>银行行号</span><input name="bankRoutingNumber" defaultValue={company.bankRoutingNumber} /></label><label><span>开票电话</span><input name="phone" defaultValue={company.phone} /></label></div><div className="review-actions"><button className="primary-btn" disabled={saving || companyFormStale}>{saving ? "正在保存..." : "保存公司资料"}</button></div></form>
    {settings && <form className="panel settings-panel" onSubmit={saveSettings}><div className="panel-title"><div><span className="eyebrow">业务规则</span><h2>订单与审核设置</h2></div></div><div className="form-grid"><label><span>时区</span><select name="timezone" defaultValue={String(settings.timezone)}><option value="Asia/Shanghai">中国标准时间</option></select></label><label><span>本位币</span><select name="currency" defaultValue={String(settings.currency)}><option value="CNY">人民币 CNY</option></select></label><label><span>自动审核阈值</span><select name="reviewThreshold" defaultValue={String(Math.round(Number(settings.reviewThreshold) * 100))}><option value="95">95% 严格</option><option value="80">80% 标准</option><option value="70">70% 宽松</option></select></label></div><div className="setting-switches"><label><input type="checkbox" name="autoCustomerMatch" defaultChecked={Boolean(settings.autoCustomerMatch)} /><span><strong>自动匹配客户</strong><small>按税号和客户名称查找客户档案</small></span></label><label><input type="checkbox" name="duplicateOrderCheck" defaultChecked={Boolean(settings.duplicateOrderCheck)} /><span><strong>重复订单检查</strong><small>阻止相同客户订单号重复入库</small></span></label><label><input type="checkbox" name="emailNotifications" defaultChecked={Boolean(settings.emailNotifications)} /><span><strong>审核超时邮件提醒</strong><small>预留自动提醒规则；不影响财务手动发送开票通知</small></span></label></div><div className="review-actions"><button className="primary-btn" disabled={saving}>{saving ? "正在保存..." : "保存系统设置"}</button></div></form>}
  </div>;
}

function AccountPage() {
  const [account, setAccount] = useState<Record<string, unknown> | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => { void apiFetch("/api/account").then(response => response.json() as Promise<{ account?: Record<string, unknown> }>).then(payload => setAccount(payload.account ?? null)); }, []);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setError(""); setMessage("");
    const body = Object.fromEntries(new FormData(event.currentTarget).entries());
    try {
      const response = await apiFetch("/api/account", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(((await response.json()) as { error?: string }).error ?? "账号资料保存失败");
      setAccount(current => ({ ...current, ...body })); setMessage("账号资料已更新");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "账号资料保存失败"); }
    finally { setSaving(false); }
  }
  return <div className="page-stack"><SectionTitle eyebrow="个人中心" title="账号设置" description="维护登录用户名、显示名称和联系方式。" />{message && <div className="success-banner large"><CheckCircle2 size={20} /><div><strong>{message}</strong><span>后续操作日志将使用新的显示名称。</span></div></div>}{error && <p className="form-error">{error}</p>}{account ? <form className="panel account-panel" onSubmit={save}><div className="account-hero"><span>{String(account.displayName).slice(0,1)}</span><div><strong>{String(account.displayName)}</strong><small>{String(account.role) === "admin" ? "系统管理员" : "普通用户"} · 账号状态正常</small></div></div><div className="form-grid"><label><span>用户名 *</span><input name="username" required defaultValue={String(account.username)} /></label><label><span>显示名称 *</span><input name="displayName" required defaultValue={String(account.displayName)} /></label><label><span>电子邮箱</span><input name="email" type="email" defaultValue={String(account.email)} placeholder="user@example.com" /></label><label><span>联系电话</span><input name="phone" defaultValue={String(account.phone)} placeholder="手机或座机" /></label><label><span>账号角色</span><input value={String(account.role) === "admin" ? "系统管理员" : "普通用户"} disabled /></label><label><span>账号状态</span><input value="正常" disabled /></label></div><div className="review-actions"><button className="primary-btn" disabled={saving}>{saving ? "正在保存..." : "保存账号资料"}</button></div></form> : <article className="panel empty-analysis"><span><UserCircle size={32} /></span><strong>正在加载账号...</strong></article>}</div>;
}

function CompanySelector({ companies, onSelect }: { companies: Company[]; onSelect: (company: Company) => void }) {
  return <div className="company-gate"><div className="gate-brand"><span><Sparkles size={24} /></span><div><strong>智序</strong><small>企业生产管理平台</small></div></div><main><span className="eyebrow">选择工作空间</span><h1>进入哪一家公司？</h1><p>客户、订单、税务和报表将按公司独立管理。</p><div className="company-choice-grid">{companies.map(company => <article className="company-choice" key={company.id}><div className="company-choice-head"><span>{company.shortName.slice(0,1)}</span><Badge tone="green">正常</Badge></div><h2>{company.name}</h2><dl><div><dt>税号</dt><dd>{company.taxNumber}</dd></div><div><dt>开户行</dt><dd>{company.bankName}</dd></div><div><dt>账号</dt><dd>{company.bankAccount ? `${company.bankAccount.slice(0,4)} **** ${company.bankAccount.slice(-4)}` : "未设置"}</dd></div></dl><button className="primary-btn full-btn" onClick={() => onSelect(company)}>进入公司 <ArrowRight size={17} /></button></article>)}</div></main><small className="gate-foot">本次选择仅保存在当前浏览器会话中</small></div>;
}

function Application({ company, onSwitchCompany, onCompanyUpdated }: { company: Company; onSwitchCompany: () => void; onCompanyUpdated: () => Promise<void> }) {
  const { overview, refresh, loading, error } = useBackend();
  const [section, setSection] = useState<Section>("dashboard");
  const [mobileNav, setMobileNav] = useState(false);
  const activeLabel = navItems.find(item => item.id === section)?.label ?? "工作台";

  function navigate(next: Section) { setSection(next); setMobileNav(false); window.scrollTo({ top: 0, behavior: "smooth" }); }

  return (
    <div className="app-shell">
      <aside className={`sidebar ${mobileNav ? "mobile-open" : ""}`}>
        <div className="brand"><span><Sparkles size={21} /></span><div><strong>智序</strong><small>企业管理平台</small></div><button className="mobile-close" onClick={() => setMobileNav(false)}><X size={20} /></button></div>
        <nav aria-label="主导航">{navItems.map(item => { const Icon = item.icon; const badge = item.id === "review" ? overview.pendingReviewCount : item.badge; return <button data-testid={`nav-${item.id}`} key={item.id} className={section === item.id ? "active" : ""} onClick={() => navigate(item.id)}><Icon size={18} /><span>{item.label}</span>{Boolean(badge) && <em>{badge}</em>}</button>; })}</nav>
        <div className="sidebar-bottom"><div className="security-chip"><ShieldCheck size={17} /><div><strong>数据安全运行中</strong><small>{company.shortName} · 独立账套</small></div></div><button onClick={() => navigate("system")}><Settings size={18} />系统设置</button><button className="profile" onClick={() => navigate("account")}><span>杨</span><div><strong>杨经理</strong><small>系统管理员</small></div><ChevronDown size={16} /></button></div>
      </aside>
      {mobileNav && <button className="nav-overlay" aria-label="关闭导航" onClick={() => setMobileNav(false)} />}
      <main className="main-area">
        <header className="topbar"><div className="topbar-left"><button className="menu-btn" onClick={() => setMobileNav(true)}><Menu size={21} /></button><div><small>企业生产管理</small><strong>{activeLabel}</strong></div></div><div className="topbar-right"><button className="company-switch" onClick={onSwitchCompany}><Building2 size={16} /><span>{company.shortName}</span><ChevronDown size={14} /></button><label className="global-search"><Search size={16} /><input aria-label="全局搜索" placeholder="搜索客户、订单、税号..." /></label><button className="top-icon"><Bell size={19} /><i /></button><span className={`system-status ${error ? "is-error" : ""}`}><i />{loading ? "正在连接数据" : error ? "后端连接异常" : "系统运行正常"}</span></div></header>
        <div className="page-content">
          {section === "dashboard" && <Dashboard navigate={navigate} />}
          {section === "intake" && <Intake onReviewCreated={() => { void refresh(); }} onOpenReview={() => navigate("review")} />}
          {section === "review" && <Review />}
          {section === "customers" && <CustomersPage />}
          {section === "orders" && <OrdersPage />}
          {section === "tax" && <TaxPage />}
          {section === "reports" && <ReportsPage />}
          {section === "audit" && <AuditLogPage key={company.id} />}
          {section === "system" && <SystemSettingsPage key={company.id} company={company} onCompanyUpdated={onCompanyUpdated} />}
          {section === "account" && <AccountPage />}
        </div>
      </main>
    </div>
  );
}

async function fetchCompanies() {
  const response = await fetch("/api/companies", { cache: "no-store" });
  const payload = await response.json() as { companies?: Company[]; error?: string };
  if (!response.ok || !payload.companies) throw new Error(payload.error ?? "公司资料加载失败");
  return payload.companies;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function LegacyHome() {
  const [companies, setCompanies] = useState<Company[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<Company | null>(null);
  const [companyError, setCompanyError] = useState("");
  async function loadCompanies() {
    try {
      const nextCompanies = await fetchCompanies();
      setCompanies(nextCompanies);
      const savedId = Number(sessionStorage.getItem("zhixu-company-id"));
      const currentId = selectedCompany?.id ?? savedId;
      if (currentId) setSelectedCompany(nextCompanies.find(company => company.id === currentId) ?? null);
      setCompanyError("");
    } catch (error) { setCompanyError(error instanceof Error ? error.message : "公司资料加载失败"); }
  }
  useEffect(() => {
    let cancelled = false;
    void fetchCompanies().then(
      nextCompanies => {
        if (cancelled) return;
        setCompanies(nextCompanies);
        const savedId = Number(sessionStorage.getItem("zhixu-company-id"));
        if (savedId) setSelectedCompany(nextCompanies.find(company => company.id === savedId) ?? null);
        setCompanyError("");
      },
      reason => { if (!cancelled) setCompanyError(reason instanceof Error ? reason.message : "公司资料加载失败"); },
    );
    return () => { cancelled = true; };
  }, []);
  function selectCompany(company: Company) { sessionStorage.setItem("zhixu-company-id", String(company.id)); setSelectedCompany(company); }
  function switchCompany() { sessionStorage.removeItem("zhixu-company-id"); setSelectedCompany(null); }
  if (companyError) return <div className="company-gate"><main><AlertCircle size={36} /><h1>公司资料加载失败</h1><p>{companyError}</p><button className="primary-btn" onClick={() => void loadCompanies()}>重新加载</button></main></div>;
  if (!companies.length) return <div className="company-gate"><main><div className="ai-orbit"><Sparkles size={27} /></div><h1>正在准备公司资料...</h1></main></div>;
  if (!selectedCompany) return <CompanySelector companies={companies} onSelect={selectCompany} />;
  return <BackendProvider companyId={selectedCompany.id}><Application company={selectedCompany} onSwitchCompany={switchCompany} onCompanyUpdated={loadCompanies} /></BackendProvider>;
}

function normalizeMember(row: Record<string, unknown>): MemberRow {
  return {
    id: Number(row.id),
    userId: row.userId == null ? undefined : Number(row.userId),
    username: String(row.username ?? ""),
    displayName: String(row.displayName ?? row.username ?? "未命名成员"),
    email: String(row.email ?? ""),
    phone: String(row.phone ?? ""),
    role: String(row.role ?? row.roleKey ?? "viewer"),
    roleKey: String(row.roleKey ?? row.role ?? "viewer"),
    roleName: String(row.roleName ?? row.roleLabel ?? ""),
    status: String(row.status ?? "active"),
    mustChangePassword: Boolean(row.mustChangePassword),
    canResetPassword: row.canResetPassword !== false,
  };
}

function MembersSection({ companyId, roles }: { companyId: number; roles: RoleOption[] }) {
  const { can, user, company } = useAccess();
  const canManage = can("members.manage");
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [roleDrafts, setRoleDrafts] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [memberAddMode, setMemberAddMode] = useState<"create" | "existing">("create");
  type MemberDraftField = "username" | "displayName" | "email" | "phone" | "temporaryPassword";
  const [memberDraft, setMemberDraft] = useState<Record<MemberDraftField, string>>({ username: "", displayName: "", email: "", phone: "", temporaryPassword: "" });
  const [memberTouched, setMemberTouched] = useState<Partial<Record<MemberDraftField, boolean>>>({});
  const [memberServerErrors, setMemberServerErrors] = useState<Partial<Record<MemberDraftField, string>>>({});
  const [memberSubmitAttempted, setMemberSubmitAttempted] = useState(false);
  const [memberFormError, setMemberFormError] = useState("");
  const [resetMember, setResetMember] = useState<MemberRow | null>(null);
  const [resetPasswordDraft, setResetPasswordDraft] = useState("");
  const [resetPasswordTouched, setResetPasswordTouched] = useState(false);
  const [resetPasswordError, setResetPasswordError] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const memberDraftProblems: Record<MemberDraftField, string> = {
    username: usernameProblem(memberDraft.username),
    displayName: displayNameProblem(memberDraft.displayName),
    email: emailProblem(memberDraft.email, true),
    phone: phoneProblem(memberDraft.phone),
    temporaryPassword: passwordProblem(memberDraft.temporaryPassword, memberDraft.username),
  };
  function memberFieldError(field: MemberDraftField) {
    return memberServerErrors[field] || (memberTouched[field] || memberSubmitAttempted ? memberDraftProblems[field] : "");
  }
  function updateMemberDraft(field: MemberDraftField, value: string) {
    setMemberDraft(current => ({ ...current, [field]: value }));
    if (value.length > 0) setMemberTouched(current => current[field] ? current : { ...current, [field]: true });
    setMemberServerErrors(current => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
    if (memberFormError) setMemberFormError("");
  }
  function touchMemberField(field: MemberDraftField) {
    setMemberTouched(current => current[field] ? current : { ...current, [field]: true });
  }
  function openMemberCreate(mode: "create" | "existing" = "create") {
    setError("");
    setMessage("");
    setMemberFormError("");
    setMemberSubmitAttempted(false);
    setMemberTouched({});
    setMemberServerErrors({});
    setMemberDraft({ username: "", displayName: "", email: "", phone: "", temporaryPassword: "" });
    setMemberAddMode(mode);
    setShowCreate(true);
  }
  function changeMemberAddMode(mode: "create" | "existing") {
    setMemberAddMode(mode);
    setMemberFormError("");
    setMemberSubmitAttempted(false);
    setMemberTouched(memberDraft.username ? { username: true } : {});
    setMemberServerErrors({});
  }
  function openPasswordReset(member: MemberRow) {
    setError("");
    setMessage("");
    setResetPasswordDraft("");
    setResetPasswordTouched(false);
    setResetPasswordError("");
    setResetMember(member);
  }
  function closePasswordReset() {
    setResetMember(null);
    setResetPasswordDraft("");
    setResetPasswordTouched(false);
    setResetPasswordError("");
  }
  function memberErrorField(code?: string): MemberDraftField | null {
    if (["invalid_username", "existing_account_requires_link", "inactive_member_requires_link", "existing_account_not_found", "member_exists", "account_disabled", "account_exists"].includes(code ?? "")) return "username";
    if (code === "invalid_display_name") return "displayName";
    if (["invalid_email", "email_exists"].includes(code ?? "")) return "email";
    if (code === "invalid_phone") return "phone";
    if (["weak_password", "temporary_password_required", "invalid_temporary_password"].includes(code ?? "")) return "temporaryPassword";
    return null;
  }

  const loadMembers = useCallback(async () => {
    setLoading(true);
    try {
      const response = await apiFetch(`/api/members?companyId=${companyId}`, { cache: "no-store" });
      const payload = await response.json() as { members?: Array<Record<string, unknown>>; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "成员列表加载失败");
      const next = (payload.members ?? []).map(normalizeMember);
      setMembers(next);
      setRoleDrafts(Object.fromEntries(next.map(member => [member.id, member.role ?? member.roleKey ?? "viewer"])));
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "成员列表加载失败");
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadMembers(); }, 0);
    return () => window.clearTimeout(timer);
  }, [loadMembers]);

  async function createMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    const form = new FormData(event.currentTarget);
    setMemberSubmitAttempted(true);
    const username = memberDraft.username.trim();
    const role = String(form.get("role") ?? "viewer");
    let body: Record<string, unknown>;
    if (memberAddMode === "existing") {
      if (memberDraftProblems.username) { setMemberFormError(""); return; }
      body = { companyId, mode: "existing", username, role };
    } else {
      const invalidField = (Object.keys(memberDraftProblems) as MemberDraftField[]).find(field => Boolean(memberDraftProblems[field]));
      if (invalidField) { setMemberFormError(""); return; }
      body = {
        companyId,
        mode: "create",
        username,
        displayName: memberDraft.displayName.trim(),
        email: memberDraft.email.trim(),
        phone: memberDraft.phone.trim(),
        temporaryPassword: memberDraft.temporaryPassword,
        role,
      };
    }
    setBusyId(0); setError(""); setMessage(""); setMemberFormError("");
    try {
      const response = await apiFetch("/api/members", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json() as { error?: string; code?: string };
      if (!response.ok) {
        const serverError = payload.error ?? "成员添加失败";
        const field = memberErrorField(payload.code);
        if (field) {
          setMemberTouched(current => ({ ...current, [field]: true }));
          setMemberServerErrors({ [field]: serverError });
          return;
        }
        throw new Error(serverError);
      }
      setShowCreate(false);
      setMessage(memberAddMode === "existing"
        ? "已有账号已加入当前公司；其原密码、姓名和联系方式均未修改。"
        : "新账号已创建并加入公司；临时密码仅用于首次登录，系统会强制该成员修改密码。");
      await loadMembers();
    } catch (reason) {
      setMemberFormError(reason instanceof Error ? reason.message : "成员添加失败");
    } finally {
      setBusyId(null);
    }
  }

  async function updateMember(member: MemberRow, changes: Record<string, unknown>, success: string) {
    if (!canManage) return;
    setBusyId(member.id); setError(""); setMessage("");
    try {
      const response = await apiFetch(`/api/members/${member.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId, ...changes }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "成员更新失败");
      setMessage(success);
      await loadMembers();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "成员更新失败");
    } finally {
      setBusyId(null);
    }
  }

  async function removeMember(member: MemberRow) {
    if (!canManage || member.userId === user.id || !window.confirm(`确认将“${member.displayName}”从当前公司移除吗？`)) return;
    setBusyId(member.id); setError(""); setMessage("");
    try {
      const response = await apiFetch(`/api/members/${member.id}?companyId=${companyId}`, { method: "DELETE" });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "成员移除失败");
      setMessage(`${member.displayName} 已从当前公司移除`);
      await loadMembers();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "成员移除失败");
    } finally {
      setBusyId(null);
    }
  }

  async function resetPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!resetMember || !canManage) return;
    const problem = passwordProblem(resetPasswordDraft, resetMember.username);
    setResetPasswordTouched(true);
    if (problem) { setResetPasswordError(""); return; }
    setBusyId(resetMember.id); setError(""); setMessage(""); setResetPasswordError("");
    try {
      const response = await apiFetch(`/api/members/${resetMember.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId, temporaryPassword: resetPasswordDraft }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "密码重置失败");
      setMessage(`${resetMember.displayName} 的临时密码已重置；下次登录将强制修改密码。`);
      closePasswordReset();
      await loadMembers();
    } catch (reason) {
      setResetPasswordError(reason instanceof Error ? reason.message : "密码重置失败");
    } finally {
      setBusyId(null);
    }
  }

  const availableRoles = company.role === "owner" ? roles : roles.filter(role => roleValue(role) !== "owner");
  const defaultRole = roleValue(availableRoles.find(role => roleValue(role) === "viewer") ?? availableRoles[0] ?? { role: "viewer" }) || "viewer";
  const memberErrors = {
    username: memberFieldError("username"),
    displayName: memberFieldError("displayName"),
    email: memberFieldError("email"),
    phone: memberFieldError("phone"),
    temporaryPassword: memberFieldError("temporaryPassword"),
  };

  return <section className="panel settings-panel members-panel">
    <div className="panel-title service-panel-title">
      <div><h2>公司成员</h2></div>
      {canManage && <button className="primary-btn" onClick={() => openMemberCreate()}><UserPlus size={16} />添加成员</button>}
    </div>
    {message && <div className="success-banner service-feedback"><CheckCircle2 size={18} /><div><strong>操作成功</strong><span>{message}</span></div></div>}
    {error && <div className="success-banner backend-error service-feedback"><AlertCircle size={18} /><div><strong>成员操作失败</strong><span>{error}</span></div></div>}
    {!canManage && <div className="permission-note"><ShieldCheck size={16} />当前角色拥有成员查看权限；角色调整、停用和密码重置仅限公司管理员。</div>}
    {loading ? <div className="members-empty"><span className="ai-orbit"><Users size={24} /></span><strong>正在加载公司成员...</strong></div> : members.length === 0 ? <div className="members-empty"><Users size={28} /><strong>当前公司还没有成员</strong><span>{canManage ? "添加第一位成员并分配角色。" : "请联系公司管理员添加成员。"}</span></div> :
      <div className="members-table-wrap"><table className="data-table members-table"><thead><tr><th>成员</th><th>联系方式</th><th>公司角色</th><th>状态</th>{canManage && <th>操作</th>}</tr></thead><tbody>{members.map(member => {
        const memberRole = member.role ?? member.roleKey ?? "viewer";
        const active = !["disabled", "inactive", "suspended"].includes(member.status);
        const isSelf = member.userId === user.id;
        return <tr key={member.id}><td><div className="company-cell">{isSelf ? <AccountAvatar key={user.id} userId={user.id} name={member.displayName} /> : <span>{member.displayName.slice(0, 1)}</span>}<div><strong>{member.displayName}{isSelf && <small className="self-mark">本人</small>}</strong><small>@{member.username}{member.mustChangePassword ? " · 待修改密码" : ""}</small></div></div></td><td><strong>{member.email || "—"}</strong><small className="block-small">{member.phone || "未填写电话"}</small></td><td>{canManage ? <div className="member-role-editor"><CompanyRolePicker companyId={companyId} value={roleDrafts[member.id] ?? memberRole} disabled={busyId === member.id || isSelf} allowOwner={company.role === "owner"} onChange={value => setRoleDrafts(current => ({ ...current, [member.id]: value }))} />{roleDrafts[member.id] !== memberRole && <button className="small-btn" disabled={busyId === member.id} onClick={() => void updateMember(member, { role: roleDrafts[member.id] }, `${member.displayName} 的角色已更新`)}>保存</button>}</div> : <Badge tone="blue">{member.roleName || roleLabel(memberRole, roles)}</Badge>}</td><td><Badge tone={active ? "green" : "gray"}>{active ? "正常" : "已停用"}</Badge></td>{canManage && <td><div className="member-actions"><button className="small-btn" disabled={busyId === member.id || isSelf || member.canResetPassword === false} title={isSelf ? "请在账号设置中修改自己的密码" : member.canResetPassword === false ? "平台账号或跨公司账号不能由单一公司重置密码" : undefined} onClick={() => openPasswordReset(member)}><LockKeyhole size={13} />重置密码</button><button className="small-btn" disabled={busyId === member.id || isSelf} onClick={() => void updateMember(member, { status: active ? "inactive" : "active" }, `${member.displayName} 已${active ? "停用" : "启用"}`)}>{active ? "停用" : "启用"}</button><button className="small-btn member-remove" disabled={busyId === member.id || isSelf} onClick={() => void removeMember(member)}><Trash2 size={13} />移除</button></div></td>}</tr>;
      })}</tbody></table></div>}

    {showCreate && <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label="添加公司成员">
      <button className="modal-backdrop" aria-label="关闭" onClick={() => setShowCreate(false)} />
      <form className="modal-card" noValidate onSubmit={createMember}>
        <div className="panel-title"><div><h2>添加成员</h2></div><button type="button" className="icon-only" onClick={() => setShowCreate(false)}><X size={19} /></button></div>
        <div className="status-tabs member-add-modes" role="tablist" aria-label="选择添加成员方式">
          <button type="button" role="tab" aria-selected={memberAddMode === "create"} className={memberAddMode === "create" ? "active" : ""} disabled={busyId === 0} onClick={() => changeMemberAddMode("create")}>创建新账号</button>
          <button type="button" role="tab" aria-selected={memberAddMode === "existing"} className={memberAddMode === "existing" ? "active" : ""} disabled={busyId === 0} onClick={() => changeMemberAddMode("existing")}>加入已有账号</button>
        </div>
        {memberAddMode === "create" ? <>
          <div className="form-grid">
            <label className={memberErrors.username ? "has-field-error" : undefined}><span>登录用户名 *</span><input name="username" required minLength={3} maxLength={254} autoComplete="off" autoFocus placeholder="邮箱地址或用户名" value={memberDraft.username} onChange={event => updateMemberDraft("username", event.target.value)} onBlur={() => touchMemberField("username")} aria-invalid={Boolean(memberErrors.username)} aria-describedby={memberErrors.username ? "member-username-error" : undefined} />{memberErrors.username && <small id="member-username-error" className="field-error" role="alert">{memberErrors.username}</small>}</label>
            <label className={memberErrors.displayName ? "has-field-error" : undefined}><span>显示名称 *</span><input name="displayName" required maxLength={100} placeholder="成员姓名" value={memberDraft.displayName} onChange={event => updateMemberDraft("displayName", event.target.value)} onBlur={() => touchMemberField("displayName")} aria-invalid={Boolean(memberErrors.displayName)} aria-describedby={memberErrors.displayName ? "member-display-name-error" : undefined} />{memberErrors.displayName && <small id="member-display-name-error" className="field-error" role="alert">{memberErrors.displayName}</small>}</label>
            <label className={memberErrors.email ? "has-field-error" : undefined}><span>电子邮箱 *</span><input name="email" type="email" required maxLength={254} placeholder="user@example.com" value={memberDraft.email} onChange={event => updateMemberDraft("email", event.target.value)} onBlur={() => touchMemberField("email")} aria-invalid={Boolean(memberErrors.email)} aria-describedby={memberErrors.email ? "member-email-error" : undefined} />{memberErrors.email && <small id="member-email-error" className="field-error" role="alert">{memberErrors.email}</small>}</label>
            <label className={memberErrors.phone ? "has-field-error" : undefined}><span>联系电话</span><input name="phone" maxLength={32} placeholder="手机或座机" value={memberDraft.phone} onChange={event => updateMemberDraft("phone", event.target.value)} onBlur={() => touchMemberField("phone")} aria-invalid={Boolean(memberErrors.phone)} aria-describedby={memberErrors.phone ? "member-phone-error" : undefined} />{memberErrors.phone && <small id="member-phone-error" className="field-error" role="alert">{memberErrors.phone}</small>}</label>
            <label><span>公司角色 *</span><CompanyRolePicker companyId={companyId} name="role" defaultValue={defaultRole} allowOwner={company.role === "owner"} /></label>
            <label className={memberErrors.temporaryPassword ? "has-field-error" : undefined}><span>临时密码 *</span><input name="temporaryPassword" type="password" required maxLength={128} autoComplete="new-password" placeholder="至少12位强密码" value={memberDraft.temporaryPassword} onChange={event => updateMemberDraft("temporaryPassword", event.target.value)} onBlur={() => touchMemberField("temporaryPassword")} aria-invalid={Boolean(memberErrors.temporaryPassword)} aria-describedby={memberErrors.temporaryPassword ? "member-temporary-password-error" : undefined} />{memberErrors.temporaryPassword && <small id="member-temporary-password-error" className="field-error" role="alert">{memberErrors.temporaryPassword}</small>}</label>
          </div>
          <div className="password-rules"><ShieldCheck size={15} /><span>密码至少 12 位，需含大小写字母、数字和特殊字符。</span></div>
        </> : <>
          <div className="form-grid">
            <label className={memberErrors.username ? "has-field-error" : undefined}><span>现有登录用户名 *</span><input name="username" required minLength={3} maxLength={254} autoComplete="off" autoFocus placeholder="邮箱地址或用户名" value={memberDraft.username} onChange={event => updateMemberDraft("username", event.target.value)} onBlur={() => touchMemberField("username")} aria-invalid={Boolean(memberErrors.username)} aria-describedby={memberErrors.username ? "existing-member-username-error" : undefined} />{memberErrors.username && <small id="existing-member-username-error" className="field-error" role="alert">{memberErrors.username}</small>}</label>
            <label><span>当前公司角色 *</span><CompanyRolePicker companyId={companyId} name="role" defaultValue={defaultRole} allowOwner={company.role === "owner"} /></label>
          </div>
        </>}
        {memberFormError && <p className="form-error" role="alert">{memberFormError}</p>}
        <div className="review-actions"><button type="button" className="secondary-btn" onClick={() => setShowCreate(false)}>取消</button><button className="primary-btn" disabled={busyId === 0}>{busyId === 0 ? "正在添加..." : memberAddMode === "existing" ? "加入当前公司" : "创建并加入"}</button></div>
      </form>
    </ModalLayer>}

    {resetMember && <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label="重置成员密码"><button className="modal-backdrop" aria-label="关闭" onClick={closePasswordReset} /><form className="modal-card member-reset-modal" noValidate onSubmit={resetPassword}><div className="panel-title"><div><h2>重置 {resetMember.displayName} 的密码</h2></div><button type="button" className="icon-only" onClick={closePasswordReset}><X size={19} /></button></div><p>设置一次性临时密码。成员下次登录后，必须先修改密码才能进入业务系统。</p><div className="form-grid"><label className={`wide ${resetPasswordTouched && passwordProblem(resetPasswordDraft, resetMember.username) ? "has-field-error" : ""}`}><span>新临时密码 *</span><input name="temporaryPassword" type="password" required maxLength={128} autoComplete="new-password" autoFocus placeholder="至少12位强密码" value={resetPasswordDraft} onChange={event => { setResetPasswordDraft(event.target.value); if (event.target.value.length > 0) setResetPasswordTouched(true); if (resetPasswordError) setResetPasswordError(""); }} onBlur={() => setResetPasswordTouched(true)} aria-invalid={Boolean(resetPasswordTouched && passwordProblem(resetPasswordDraft, resetMember.username))} aria-describedby={resetPasswordTouched && passwordProblem(resetPasswordDraft, resetMember.username) ? "reset-member-password-error" : undefined} />{resetPasswordTouched && passwordProblem(resetPasswordDraft, resetMember.username) && <small id="reset-member-password-error" className="field-error" role="alert">{passwordProblem(resetPasswordDraft, resetMember.username)}</small>}</label></div><div className="password-rules"><ShieldCheck size={15} /><span>至少 12 位，需含大小写字母、数字和特殊字符。</span></div>{resetPasswordError && <p className="form-error" role="alert">{resetPasswordError}</p>}<div className="review-actions"><button type="button" className="secondary-btn" onClick={closePasswordReset}>取消</button><button className="primary-btn" disabled={busyId === resetMember.id}>{busyId === resetMember.id ? "正在重置..." : "确认重置"}</button></div></form></ModalLayer>}
  </section>;
}

function SecureSystemSettingsPage({ company, roles, onCompanyUpdated }: { company: MembershipCompany; roles: RoleOption[]; onCompanyUpdated: () => Promise<void> }) {
  const { can, canAny } = useAccess();
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [companyFormRevision, setCompanyFormRevision] = useState(company.revision);
  const [companyFormKey, setCompanyFormKey] = useState(0);
  const companyFormStale = companyFormRevision !== company.revision;
  const canReadCompany = can("company.read");
  const canManageCompany = can("company.manage");
  const canReadSettings = can("settings.read");
  const canWriteSettings = can("settings.write");

  useEffect(() => {
    if (!canReadSettings) return;
    let cancelled = false;
    void apiFetch(`/api/settings?companyId=${company.id}`, { cache: "no-store" })
      .then(async response => {
        const payload = await response.json() as { settings?: Record<string, unknown>; error?: string };
        if (!response.ok) throw new Error(payload.error ?? "系统设置加载失败");
        if (!cancelled) setSettings(payload.settings ?? null);
      })
      .catch(reason => { if (!cancelled) setError(reason instanceof Error ? reason.message : "系统设置加载失败"); });
    return () => { cancelled = true; };
  }, [canReadSettings, company.id]);

  async function saveCompany(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!canManageCompany) return;
    setSaving(true); setError(""); setMessage("");
    try {
      const body = Object.fromEntries(new FormData(event.currentTarget).entries());
      if (!String(body.bankAccount ?? "").trim()) delete body.bankAccount;
      body.revision = String(companyFormRevision);
      const response = await apiFetch(`/api/companies/${company.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json() as { error?: string; revision?: number };
      if (!response.ok) throw new Error(payload.error ?? "公司资料保存失败");
      setCompanyFormRevision(Number(payload.revision ?? companyFormRevision + 1));
      await onCompanyUpdated(); setMessage("公司与开票资料已保存");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "公司资料保存失败"); }
    finally { setSaving(false); }
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!settings || !canWriteSettings) return;
    setSaving(true); setError(""); setMessage("");
    const form = new FormData(event.currentTarget);
    const body = { companyId: company.id, timezone: form.get("timezone"), currency: form.get("currency"), reviewThreshold: Number(form.get("reviewThreshold")) / 100, autoCustomerMatch: form.get("autoCustomerMatch") === "on", duplicateOrderCheck: form.get("duplicateOrderCheck") === "on", emailNotifications: form.get("emailNotifications") === "on" };
    try {
      const response = await apiFetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "系统设置保存失败");
      setMessage("订单与审核设置已保存");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "系统设置保存失败"); }
    finally { setSaving(false); }
  }

  return <div className="page-stack"><SectionTitle eyebrow="系统配置" title="系统设置" description={`当前配置范围：${company.name}`} />
    {message && <div className="success-banner large"><CheckCircle2 size={20} /><div><strong>保存成功</strong><span>{message}</span></div></div>}
    {error && <p className="form-error">{error}</p>}
    {can("members.read") && <MembersSection companyId={company.id} roles={roles} />}
    {can("services.read") && <ServiceConfigSection key={`ai-service:${company.id}`} companyId={company.id} canManage={can("services.write")} />}
    {can("services.read") && <EmailConfigSection companyId={company.id} canManage={can("services.write")} />}
    {can("services.write") && <InboxSettings key={`inbox:${company.id}`} companyId={company.id} />}
    {canReadCompany && <form key={`${company.id}-${companyFormKey}`} className={`panel settings-panel ${canManageCompany ? "" : "settings-readonly"}`} onSubmit={saveCompany}>
      <div className="panel-title"><div><span className="eyebrow">主体与开票资料</span><h2>我的公司</h2></div><div className="button-row"><Badge tone="green">已启用</Badge><Badge tone="blue">{roleLabel(company.role, roles)}</Badge></div></div>
      {!canManageCompany && <div className="permission-note"><ShieldCheck size={16} />当前角色仅可查看公司及开票资料。</div>}
      {canManageCompany && companyFormStale && <div className="permission-note"><AlertCircle size={16} />公司资料已被其他工作人员更新。<button type="button" className="text-btn" onClick={() => { setCompanyFormRevision(company.revision); setCompanyFormKey(current => current + 1); setError(""); }}>载入最新资料</button></div>}
      <fieldset disabled={!canManageCompany} className="settings-fieldset"><div className="form-grid"><label className="wide"><span>公司全称 *</span><input name="name" required defaultValue={company.name} /></label><label><span>公司简称</span><input name="shortName" defaultValue={company.shortName} /></label><label><span>税号 *</span><input name="taxNumber" required defaultValue={company.taxNumber} /></label><label className="wide"><span>开票地址</span><input name="invoiceAddress" defaultValue={company.invoiceAddress} /></label><label className="wide"><span>开户行</span><input name="bankName" defaultValue={company.bankName} /></label><label className="wide"><span>银行地址</span><input name="bankAddress" defaultValue={company.bankAddress} /></label><label><span>银行账号</span><input name="bankAccount" defaultValue="" placeholder={company.bankAccount ? "已保存，留空不修改" : "请输入银行账号"} autoComplete="off" /></label><label><span>银行行号</span><input name="bankRoutingNumber" defaultValue={company.bankRoutingNumber} /></label><label><span>开票电话</span><input name="phone" defaultValue={company.phone} /></label></div></fieldset>
      {canManageCompany && <div className="review-actions"><button className="primary-btn" disabled={saving || companyFormStale}>{saving ? "正在保存..." : "保存公司资料"}</button></div>}
    </form>}
    {canReadSettings && settings && <form className={`panel settings-panel ${canWriteSettings ? "" : "settings-readonly"}`} onSubmit={saveSettings}>
      <div className="panel-title"><div><span className="eyebrow">业务规则</span><h2>订单与审核设置</h2></div></div>
      {!canWriteSettings && <div className="permission-note"><ShieldCheck size={16} />当前角色仅可查看业务规则。</div>}
      <fieldset disabled={!canWriteSettings} className="settings-fieldset"><div className="form-grid"><label><span>时区</span><select name="timezone" defaultValue={String(settings.timezone)}><option value="Asia/Shanghai">中国标准时间</option></select></label><label><span>本位币</span><select name="currency" defaultValue={String(settings.currency)}><option value="CNY">人民币 CNY</option></select></label><label><span>自动审核阈值</span><select name="reviewThreshold" defaultValue={String(Math.round(Number(settings.reviewThreshold) * 100))}><option value="95">95% 严格</option><option value="80">80% 标准</option><option value="70">70% 宽松</option></select></label></div><div className="setting-switches"><label><input type="checkbox" name="autoCustomerMatch" defaultChecked={Boolean(settings.autoCustomerMatch)} /><span><strong>自动匹配客户</strong><small>按税号和客户名称查找客户档案</small></span></label><label><input type="checkbox" name="duplicateOrderCheck" defaultChecked={Boolean(settings.duplicateOrderCheck)} /><span><strong>重复订单检查</strong><small>阻止相同客户订单号重复入库</small></span></label><label><input type="checkbox" name="emailNotifications" defaultChecked={Boolean(settings.emailNotifications)} /><span><strong>审核超时邮件提醒</strong><small>预留自动提醒规则；不影响财务手动发送开票通知</small></span></label></div></fieldset>
      {canWriteSettings && <div className="review-actions"><button className="primary-btn" disabled={saving}>{saving ? "正在保存..." : "保存系统设置"}</button></div>}
    </form>}
    {!canAny("members.read", "services.read", "company.read", "settings.read") && <article className="panel no-access-panel"><ShieldCheck size={30} /><strong>当前角色没有系统设置查看权限</strong><span>如需访问，请联系公司管理员调整角色。</span></article>}
  </div>;
}

function SecureAccountPage() {
  const { user, company, roles, refreshSession } = useAccess();
  const [account, setAccount] = useState<AuthUser>(user);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);

  async function saveAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setError(""); setMessage("");
    const body = Object.fromEntries(new FormData(event.currentTarget).entries());
    try {
      const response = await apiFetch("/api/account", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json() as { account?: Partial<AuthUser>; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "账号资料保存失败");
      setAccount(current => ({ ...current, ...body, ...(payload.account ?? {}) } as AuthUser));
      await refreshSession();
      setMessage("账号资料已更新");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "账号资料保存失败"); }
    finally { setSaving(false); }
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setChangingPassword(true); setError(""); setMessage("");
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const currentPassword = String(form.get("currentPassword") ?? "");
    const newPassword = String(form.get("newPassword") ?? "");
    const confirmation = String(form.get("confirmation") ?? "");
    const problem = passwordProblem(newPassword);
    if (problem || newPassword !== confirmation) { setError(problem || "两次输入的新密码不一致"); setChangingPassword(false); return; }
    try {
      const response = await apiFetch("/api/auth/password", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword, newPassword }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "密码修改失败");
      formElement.reset();
      await refreshSession();
      setMessage("登录密码已修改，其他已登录设备的会话将按安全策略失效。");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "密码修改失败"); }
    finally { setChangingPassword(false); }
  }

  const companyRole = company.roleName || roleLabel(company.role, roles);
  return <div className="page-stack"><SectionTitle eyebrow="个人中心" title="账号设置" description="维护头像、登录用户名、显示名称、联系方式和登录密码。" />
    {message && <div className="success-banner large"><CheckCircle2 size={20} /><div><strong>操作成功</strong><span>{message}</span></div></div>}
    {error && <p className="form-error">{error}</p>}
    <form className="panel account-panel" onSubmit={saveAccount}><AvatarEditor key={user.id} userId={user.id} name={account.displayName || account.username} detail={companyRole + " · " + company.shortName + " · 账号状态正常"} /><div className="form-grid"><label><span>用户名 *</span><input name="username" required minLength={3} defaultValue={account.username} /></label><label><span>显示名称 *</span><input name="displayName" required defaultValue={account.displayName} /></label><label><span>电子邮箱</span><input name="email" type="email" defaultValue={account.email} placeholder="user@example.com" /></label><label><span>联系电话</span><input name="phone" defaultValue={account.phone} placeholder="手机或座机" /></label><label><span>公司角色</span><input value={companyRole} disabled /></label><label><span>平台身份</span><input value={account.globalRole === "platform_admin" ? "平台管理员" : "普通账号"} disabled /></label></div><div className="review-actions"><button className="primary-btn" disabled={saving}>{saving ? "正在保存..." : "保存账号资料"}</button></div></form>
    <form className="panel account-panel password-panel" onSubmit={changePassword}><div className="panel-title"><div><span className="eyebrow">登录安全</span><h2>修改密码</h2></div><span className="security-indicator"><ShieldCheck size={15} />密码策略已启用</span></div><div className="form-grid"><label className="wide"><span>当前密码 *</span><input name="currentPassword" type="password" required autoComplete="current-password" /></label><label><span>新密码 *</span><input name="newPassword" type="password" required autoComplete="new-password" placeholder="至少12位强密码" /></label><label><span>确认新密码 *</span><input name="confirmation" type="password" required autoComplete="new-password" /></label></div><div className="password-rules"><ShieldCheck size={15} /><span>至少 12 位，并同时包含大小写字母、数字和特殊字符；不能与当前密码相同。</span></div><div className="review-actions"><button className="primary-btn" disabled={changingPassword}>{changingPassword ? "正在修改..." : "更新登录密码"}</button></div></form>
  </div>;
}

function LoginPage({ onAuthenticated, notice }: { onAuthenticated: () => Promise<void>; notice?: string }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setLoading(true); setError("");
    const form = new FormData(event.currentTarget);
    try {
      const response = await apiFetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: String(form.get("identifier") ?? "").trim(), password: String(form.get("password") ?? ""), remember: form.get("remember") === "on" }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "用户名或密码错误");
      await onAuthenticated();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "登录失败，请稍后重试");
    } finally {
      setLoading(false);
    }
  }

  return <div className="login-page">
    <section className="login-story"><div className="login-brand"><span><Sparkles size={25} /></span><div><strong>智序</strong><small>企业生产管理平台</small></div></div><div className="login-story-content"><span className="login-kicker"><ShieldCheck size={15} />企业级数据隔离与访问控制</span><h1>让订单、客户与税务数据<br />在同一条安全链路中流转</h1><p>从图片智能采集到审核入库、开票与经营分析，每一次操作都绑定账号、公司和权限。</p><div className="login-capabilities"><div><span><FileSearch size={18} /></span><strong>智能采集</strong><small>订单图片自动识别</small></div><div><span><Building2 size={18} /></span><strong>公司隔离</strong><small>多主体独立账套</small></div><div><span><ShieldCheck size={18} /></span><strong>权限可控</strong><small>公司级角色授权</small></div></div></div><small className="login-compliance">会话采用安全 Cookie 保存 · 敏感操作由服务端再次鉴权</small></section>
    <main className="login-main"><form className="login-card" onSubmit={login}><div className="login-mobile-brand"><span><Sparkles size={22} /></span><strong>智序</strong></div><span className="eyebrow">欢迎回来</span><h2>登录企业管理系统</h2><p>使用管理员分配的用户名或邮箱登录。</p>{notice && <div className="login-notice"><AlertCircle size={16} />{notice}</div>}{error && <div className="login-error" role="alert"><AlertCircle size={16} />{error}</div>}<label className="login-field"><span>用户名或邮箱</span><div><UserCircle size={18} /><input name="identifier" required autoFocus autoComplete="username" placeholder="请输入用户名或邮箱" /></div></label><label className="login-field"><span>登录密码</span><div><LockKeyhole size={18} /><input name="password" required type={showPassword ? "text" : "password"} autoComplete="current-password" placeholder="请输入登录密码" /><button type="button" aria-label={showPassword ? "隐藏密码" : "显示密码"} onClick={() => setShowPassword(value => !value)}>{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button></div></label><div className="login-options"><label><input type="checkbox" name="remember" />在这台设备上保持登录</label><span>忘记密码请联系公司管理员</span></div><button className="login-submit" disabled={loading}><LogIn size={18} />{loading ? "正在验证..." : "安全登录"}</button><div className="login-security"><ShieldCheck size={17} /><span><strong>安全提示</strong> 系统不会通过邮件或电话索要你的登录密码。</span></div></form></main>
  </div>;
}

function ForcedPasswordChange({ user, onChanged, onLogout }: { user: AuthUser; onChanged: () => Promise<void>; onLogout: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setError("");
    const form = new FormData(event.currentTarget);
    const currentPassword = String(form.get("currentPassword") ?? "");
    const newPassword = String(form.get("newPassword") ?? "");
    const confirmation = String(form.get("confirmation") ?? "");
    const problem = passwordProblem(newPassword);
    if (problem || newPassword !== confirmation) { setError(problem || "两次输入的新密码不一致"); setSaving(false); return; }
    try {
      const response = await apiFetch("/api/auth/password", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword, newPassword }) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "密码修改失败");
      await onChanged();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "密码修改失败"); }
    finally { setSaving(false); }
  }

  return <div className="password-gate"><div className="gate-brand"><span><Sparkles size={24} /></span><div><strong>智序</strong><small>企业生产管理平台</small></div></div><form className="password-gate-card" onSubmit={submit}><span className="password-gate-icon"><LockKeyhole size={27} /></span><span className="eyebrow">首次登录安全设置</span><h1>{user.displayName || user.username}，请先修改密码</h1><p>当前使用的是管理员分配的临时密码。完成修改后，才能选择公司并进入业务系统。</p>{error && <div className="login-error" role="alert"><AlertCircle size={16} />{error}</div>}<label className="login-field"><span>当前临时密码</span><div><LockKeyhole size={18} /><input name="currentPassword" type="password" required autoFocus autoComplete="current-password" /></div></label><div className="password-gate-grid"><label className="login-field"><span>设置新密码</span><div><ShieldCheck size={18} /><input name="newPassword" type="password" required autoComplete="new-password" placeholder="至少12位强密码" /></div></label><label className="login-field"><span>再次输入新密码</span><div><ShieldCheck size={18} /><input name="confirmation" type="password" required autoComplete="new-password" /></div></label></div><div className="password-rules"><ShieldCheck size={15} /><span>至少 12 位，并包含大小写字母、数字和特殊字符。</span></div><button className="login-submit" disabled={saving}>{saving ? "正在更新密码..." : "修改密码并继续"}<ArrowRight size={18} /></button><button className="password-logout" type="button" onClick={() => void onLogout()}><LogOut size={15} />退出当前账号</button></form><small className="gate-foot">此安全步骤无法跳过</small></div>;
}

function CreateCompanyDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (companyId: number) => Promise<void> }) {
  const [draft, setDraft] = useState<CompanyDraft>({ ...emptyCompanyDraft });
  const [saving, setSaving] = useState(false);
  const [createdCompanyId, setCreatedCompanyId] = useState(0);
  const [error, setError] = useState("");

  function update<K extends keyof CompanyDraft>(key: K, value: CompanyDraft[K]) {
    setDraft(current => ({ ...current, [key]: value }));
    if (error) setError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true); setError("");
    try {
      let companyId = createdCompanyId;
      if (!companyId) {
        const response = await apiFetch("/api/companies", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...draft, name: draft.name.trim(), shortName: draft.shortName.trim(), taxNumber: draft.taxNumber.trim().toUpperCase() }) });
        const payload = await response.json().catch(() => ({})) as { company?: { id?: number }; error?: string };
        companyId = Number(payload.company?.id);
        if (!response.ok || !Number.isInteger(companyId) || companyId <= 0) throw new Error(payload.error ?? "公司创建失败");
        setCreatedCompanyId(companyId);
      }
      try {
        await onCreated(companyId);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : "公司已创建，但列表刷新失败。请点击“刷新并进入”重试。");
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "公司创建失败");
    } finally {
      setSaving(false);
    }
  }

  return <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label="新增公司"><button className="modal-backdrop" aria-label="关闭" onClick={() => !saving && onClose()} /><form className="modal-card modal-wide company-create-modal" onSubmit={submit}><div className="panel-title"><div><span className="eyebrow">新建独立账套</span><h2>新增公司</h2><p>创建后，你将成为该公司的所有者。客户、订单、税务和权限均与其他公司隔离。</p></div><button type="button" className="icon-only" aria-label="关闭新增公司" disabled={saving} onClick={onClose}><X size={19} /></button></div><fieldset disabled={Boolean(createdCompanyId)} className="settings-fieldset"><div className="form-grid">
    <label className="wide"><span>公司全称 *</span><input required maxLength={200} value={draft.name} onChange={event => update("name", event.target.value)} placeholder="请输入营业执照上的完整名称" /></label>
    <label><span>公司简称</span><input maxLength={100} value={draft.shortName} onChange={event => update("shortName", event.target.value)} placeholder="用于系统内显示" /></label>
    <label><span>统一社会信用代码 / 税号 *</span><input required minLength={15} maxLength={20} value={draft.taxNumber} onChange={event => update("taxNumber", event.target.value.toUpperCase())} placeholder="15–20 位数字或大写字母" /></label>
    <label className="wide"><span>开票地址</span><input maxLength={500} value={draft.invoiceAddress} onChange={event => update("invoiceAddress", event.target.value)} /></label>
    <label className="wide"><span>开户行</span><input maxLength={500} value={draft.bankName} onChange={event => update("bankName", event.target.value)} /></label>
    <label className="wide"><span>银行地址</span><input maxLength={500} value={draft.bankAddress} onChange={event => update("bankAddress", event.target.value)} /></label>
    <label><span>银行账号</span><input maxLength={128} autoComplete="off" value={draft.bankAccount} onChange={event => update("bankAccount", event.target.value)} /></label>
    <label><span>银行行号</span><input maxLength={64} value={draft.bankRoutingNumber} onChange={event => update("bankRoutingNumber", event.target.value)} /></label>
    <label className="wide"><span>开票电话</span><input maxLength={64} value={draft.phone} onChange={event => update("phone", event.target.value)} /></label>
  </div></fieldset><div className="service-modal-security"><ShieldCheck size={17} /><span>{createdCompanyId ? "公司已创建，系统只会重新加载公司列表，不会重复提交资料。" : "银行账号将由服务端加密保存；新增公司操作会记录到操作日记。"}</span></div>{error && <p className="form-error" role="alert">{error}</p>}<div className="review-actions"><button type="button" className="secondary-btn" disabled={saving} onClick={onClose}>取消</button><button className="primary-btn" disabled={saving}>{saving ? createdCompanyId ? "正在刷新..." : "正在创建..." : createdCompanyId ? "刷新并进入" : "创建并进入"}</button></div></form></ModalLayer>;
}

function SecureCompanySelector({ session, onSelect, onLogout, onCreate }: { session: AuthSession; onSelect: (company: MembershipCompany) => void; onLogout: () => Promise<void>; onCreate: () => void }) {
  const canCreate = session.user.globalRole === "platform_admin";
  return <div className="company-gate secure-company-gate"><div className="gate-top"><div className="gate-brand"><span><Sparkles size={24} /></span><div><strong>智序</strong></div></div><div className="gate-user"><AccountAvatar key={session.user.id} userId={session.user.id} name={session.user.displayName || session.user.username} /><div><strong>{session.user.displayName || session.user.username}</strong><small>@{session.user.username}</small></div><button onClick={() => void onLogout()}><LogOut size={15} />退出</button></div></div><main><div className="company-gate-heading"><div><span className="eyebrow">选择工作空间</span><h1>进入哪一家公司？</h1><p>这里只显示你已加入的公司。客户、订单、税务和权限均按公司独立管理。</p></div>{canCreate && <button className="company-create-button" onClick={onCreate}><Plus size={17} />新增公司</button>}</div><div className="company-choice-grid">{session.companies.map(company => <article className="company-choice" key={company.id}><div className="company-choice-head"><span>{(company.shortName || company.name).slice(0, 1)}</span><Badge tone="blue">{company.roleName || roleLabel(company.role, session.roles)}</Badge></div><h2>{company.name}</h2><dl><div><dt>税号</dt><dd>{company.taxNumber || "未设置"}</dd></div><div><dt>开户行</dt><dd>{company.bankName || "未设置"}</dd></div></dl><button className="primary-btn full-btn" onClick={() => onSelect(company)}>进入公司 <ArrowRight size={17} /></button></article>)}</div></main></div>;
}

function NoCompanyState({ user, onLogout, onCreate, onExample }: { onExample?: (id:number) => Promise<void>; user: AuthUser; onLogout: () => Promise<void>; onCreate: () => void }) {
  const canCreate = user.globalRole === "platform_admin";
  const [loadingTrial, setLoadingTrial] = useState(false);
  const [trialError, setTrialError] = useState("");
  const [readyTrial, setReadyTrial] = useState<number>();
  async function example() {
    if (!onExample || loadingTrial) return;
    setLoadingTrial(true); setTrialError("");
    try {
      let id = readyTrial;
      if (!id) {
        const response = await apiFetch("/api/growth/example", { method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify({confirm:true}) });
        const body = await response.json();
        if (!response.ok || !Number.isSafeInteger(body.companyId)) throw new Error(body.error || "暂时无法创建示例公司。");
        id = Number(body.companyId);
        setReadyTrial(id);
      }
      await onExample(id);
    } catch (err) {
      setTrialError(err instanceof Error ? err.message : "请刷新并重试。");
    } finally { setLoadingTrial(false); }
  }
  if (canCreate && onExample) return <div className="company-gate no-company-gate">
    <div className="gate-brand"><span><Building2 size={24}/></span><strong>智序 CRM · 2.1 体验版</strong></div>
    <main><span className="eyebrow">独立体验空间</span>
      <h1>先用一家公司试试接单</h1>
      <p>示例公司包含虚构客户、报价、库存和跟进记录。可以直接试算、转单和查看操作日记。数据只保存在这台电脑的体验版目录。</p>
      {trialError && <p role="alert">{trialError}</p>}
      <div className="no-company-actions">
        <button type="button" className="primary-btn" disabled={loadingTrial} onClick={() => void example()}>
          {loadingTrial ? "正在准备…" : readyTrial ? "刷新并进入" : "创建示例公司"}</button>
        <button type="button" className="secondary-btn" onClick={onCreate} disabled={loadingTrial || !!readyTrial}>创建空白公司</button>
        <button type="button" className="secondary-btn no-company-logout" disabled={loadingTrial} onClick={() => void onLogout()}>退出登录</button>
      </div></main><small className="gate-foot">体验版与原版分开运行，请使用虚构资料。</small>
  </div>;
  return <div className="company-gate no-company-gate"><div className="gate-brand"><span><Sparkles size={24} /></span><div><strong>智序</strong><small>企业生产管理平台</small></div></div><main><span className="no-company-icon"><Building2 size={30} /></span><span className="eyebrow">尚未分配工作空间</span><h1>{user.displayName || user.username}，你还没有加入任何公司</h1><p>{canCreate ? "当前账号拥有平台管理身份，可以直接创建第一家公司并成为公司所有者。" : "请联系公司管理员，将你的账号添加到公司并分配角色。完成后重新登录即可看到公司。"}</p><div className="no-company-actions">{canCreate && <button className="primary-btn" onClick={onCreate}><Plus size={16} />创建第一家公司</button>}<button className="secondary-btn no-company-logout" onClick={() => void onLogout()}><LogOut size={16} />退出登录</button></div></main><small className="gate-foot">公司数据默认相互隔离，未授权账号无法访问</small></div>;
}

function isSectionAllowed(section: Section, can: (permission: Permission) => boolean, canAny: (...permissions: Permission[]) => boolean) {
  if (section === "account") return true;
  if (section === "dashboard") return canAny("warehouse.read", "reports.read", "orders.read", "intake.create", "reviews.read", "customers.read", "products.read", "suppliers.read", "departments.read", "employees.read", "inventory.read", "migrations.read", "audit.read");
  if (section === "intake") return can("intake.create");
  if (section === "review") return can("reviews.read");
  if (section === "customers") return can("customers.read");
  if (section === "growth") return can("company.read") && (canAny("orders.read","finance.read") || (can("customers.read") && can("crm.read")));
  if (section === "crm") return can("customers.read") && can("crm.read");
  if (section === "quotations") return can("orders.read") && can("quotations.read");
  if (section === "returns") return can("inventory.read") && (can("orders.read") || can("suppliers.read"));
  if (section === "settlements" || financeWorkspaceView(section)) return can("finance.read");
  if (section === "products") return can("products.read");
  if (section === "suppliers") return can("suppliers.read");
  if (section === "purchasing") return can("suppliers.read");
  if (section === "purchase-receipts") return can("warehouse.read") || (can("suppliers.read") && can("inventory.read"));
  if (section === "sales-fulfillment") return can("warehouse.read") || (can("orders.read") && can("inventory.read"));
  if (section === "sales-reservations") return can("orders.read") && can("inventory.read");
  if (section === "organization") return canAny("departments.read", "employees.read");
  if (section === "hr-departments") return can("departments.read");
  if (section === "hr-employees" || section === "hr-permissions") return can("employees.read");
  if (section === "orders") return can("orders.read");
  if (section === "inventory") return canAny("inventory.read", "warehouse.read");
  if (section === "warehouse-locations") return canAny("inventory.read", "warehouse.read");
  if (section === "production") return can("inventory.read") && can("products.read");
  if (section === "inventory-transfers") return canAny("inventory.read", "warehouse.read");
  if (section === "inventory-documents") return canAny("inventory.read", "warehouse.read");
  if (section === "inventory-opening") return can("inventory.read");
  if (section === "inventory-stocktakes") return canAny("inventory.read", "warehouse.read");
  if (section === "tax") return can("invoices.read");
  if (section === "migrations") return can("migrations.read");
  if (section === "custom-modules") return can("company.read") && canAny("custom_fields.manage","custom_fields.read","orders.read","suppliers.read","inventory.read","finance.read","products.read","employees.read");
  if (section === "reports") return can("reports.read");
  if (section === "maintenance") return can("maintenance.read");
  if (section === "audit") return can("audit.read");
  if (section === "system") return canAny("company.manage", "members.read", "settings.read", "services.read");
  return false;
}

function firstAllowedSection(can: (permission: Permission) => boolean, canAny: (...permissions: Permission[]) => boolean): Section {
  for (const group of navGroups) {
    const first = group.items.find(item => isSectionAllowed(item.id, can, canAny));
    if (first) return first.id;
  }
  return "account";
}

function notificationTime(value: string) {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return "时间未知";
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(timestamp));
}

function GlobalSearch({ onSelect }: { onSelect: (result: GlobalSearchResult) => void }) {
  const { company } = useAccess();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<GlobalSearchResult[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const [active, setActive] = useState(0);
  const [composing, setComposing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [queryCompany,setQueryCompany] = useState(company.id);
  const expanded = open && queryCompany === company.id;
  useEffect(() => {
    if (!expanded || !results.length) return;
    containerRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:"nearest"});
  }, [active, expanded, results]);

  useEffect(() => {
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    const focusSearch = (event: KeyboardEvent) => {
      const input = inputRef.current;
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "k" || event.altKey || event.shiftKey || event.isComposing ||
          !input?.getClientRects().length || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault(); input.focus(); input.select();
    };
    document.addEventListener("keydown", focusSearch);
    return () => {
      document.removeEventListener("keydown", focusSearch);
      document.removeEventListener("pointerdown", closeOnOutsideClick);
    };
  }, []);

  useEffect(() => {
    const term = query.trim();
    const requestGeneration = ++generation.current;
    if (!expanded || composing) return;
    if (!term) {
      const resetTimer = window.setTimeout(() => {
        setResults([]);
        setLoading(false);
        setError("");
      }, 0);
      return () => window.clearTimeout(resetTimer);
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const response = await apiFetch(`/api/search?companyId=${company.id}&q=${encodeURIComponent(term)}`, { cache: "no-store", signal: controller.signal });
        const payload = await response.json().catch(() => ({})) as { results?: GlobalSearchResult[]; error?: string };
        if (!response.ok) throw new Error(payload.error ?? "搜索失败");
        if (controller.signal.aborted || requestGeneration !== generation.current) return;
        setActive(0);
        setResults(Array.isArray(payload.results) ? payload.results : []);
        setError("");
      } catch (reason) {
        if ((reason as { name?: string })?.name === "AbortError" || requestGeneration !== generation.current) return;
        setResults([]);
        setError(reason instanceof Error ? reason.message : "搜索失败");
      } finally {
        if (requestGeneration === generation.current) setLoading(false);
      }
    }, 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [company.id, query, composing, expanded]);

  function choose(result: GlobalSearchResult) {
    setOpen(false);
    setQuery("");
    setResults([]);
    setLoading(false);
    setError("");
    onSelect(result);
  }

  const term = query.trim();
  return <div className="global-search-wrap" ref={containerRef}>
    <label className={`global-search ${open ? "is-open" : ""}`}><Search size={16} /><input ref={inputRef} role="combobox" aria-keyshortcuts="Control+k Meta+k" aria-activedescendant={expanded && results[active] ? "global-hit-"+active : undefined} onCompositionStart={()=>setComposing(true)} onCompositionEnd={()=>setComposing(false)} aria-autocomplete="list" aria-label="全局搜索" aria-expanded={expanded} aria-controls="global-search-results" autoComplete="off" maxLength={80} placeholder="搜客户、部门、订单  Ctrl+K" value={queryCompany===company.id ? query : ""} onFocus={() => { if (term) setOpen(true); }} onChange={event => {
      const next = event.target.value;
      setQueryCompany(company.id);
      setQuery(next);
      setResults([]);
      setError("");
      setLoading(Boolean(next.trim()));
      setOpen(Boolean(next.trim()));
    }} onKeyDown={event => {
      if (event.nativeEvent.isComposing || composing) return;
      if (event.key === "Escape") { event.preventDefault(); setOpen(false); return; }
      if (!expanded) {
        if (term && queryCompany===company.id && (event.key === "Enter" || event.key === "ArrowDown")) {event.preventDefault(); setOpen(true);}
        return;
      }
      if (!results.length || loading) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActive(i => (i + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
      }
      if (event.key === "Enter" && results[active]) { event.preventDefault(); choose(results[active]); }
    }} />{queryCompany===company.id && query && <button type="button" aria-label="清空搜索" onClick={() => { setQuery(""); setResults([]); setLoading(false); setError(""); setOpen(false); }}><X size={14} /></button>}</label>
    {expanded && <section className="global-search-results" aria-label="全局搜索结果">
      <header><div><span className="eyebrow">当前公司</span><strong>全局搜索</strong></div><small>{company.shortName}</small></header>
      {loading ? <div className="global-search-state"><span className="auth-loader" />正在查询完整业务库...</div>
        : error ? <div className="global-search-state is-error"><AlertCircle size={20} /><strong>搜索失败</strong><small>{error}</small></div>
        : results.length === 0 ? <div className="global-search-state"><FileSearch size={22} /><strong>没有找到匹配记录</strong><small>可尝试客户名称、编号、税号、联系人或订单编号。</small></div>
        : <div className="global-search-list" role="listbox" id="global-search-results" aria-label="搜索结果">{results.map((result,index) => {
          const isOrder = result.type === "order";
          const isUnit = result.type === "org_unit";
          const presentation = isOrder ? orderPresentation(result.status, result.invoiceStatus ?? "pending") : null;
          const status = isOrder ? presentation!.progress : result.status === "archived" ? "已归档" : result.status === "needs_update" ? "待更新" : "正常";
          const kind = result.type === "customer_group" ? "客户公司" : result.type === "customer_entity" ? "采购主体" : isUnit ? "部门" : isOrder ? "订单" : "客户";
          return <button role="option" aria-selected={active===index} id={"global-hit-"+index} key={`${result.type}-${result.id}`} onClick={() => choose(result)}><span className={`global-search-icon ${isOrder ? "order" : isUnit ? "unit" : "customer"}`}>{isOrder ? <FileText size={17} /> : isUnit ? <Users size={17} /> : <Building2 size={17} />}</span><span className="global-search-main"><strong>{result.title}</strong><small>{result.subtitle}</small>{isOrder && <em>{result.date} · {money(Number(result.amount ?? 0))}</em>}</span><span className="global-search-kind">{kind}<small>{status}</small></span><ArrowRight size={15} /></button>;
        })}</div>}
      <footer><ShieldCheck size={13} />当前公司 · 按权限显示　↑↓ 选择　Enter 打开　Esc 收起</footer>
    </section>}
  </div>;
}

function NotificationCenter({ navigate }: { navigate: (section: Section) => void }) {
  const { company } = useAccess();
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [marking, setMarking] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [error, setError] = useState("");
  const refreshing = useRef(false);
  const generation = useRef(0);

  const loadNotifications = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    const requestGeneration = ++generation.current;
    try {
      const response = await apiFetch(`/api/notifications?companyId=${company.id}`, { cache: "no-store" });
      const payload = await response.json().catch(() => ({})) as { notifications?: NotificationItem[]; unreadCount?: number; hasMore?: boolean; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "提醒加载失败");
      if (requestGeneration !== generation.current) return;
      setItems(Array.isArray(payload.notifications) ? payload.notifications : []);
      setUnreadCount(Number.isSafeInteger(payload.unreadCount) && Number(payload.unreadCount) >= 0 ? Number(payload.unreadCount) : 0);
      setHasMore(Boolean(payload.hasMore));
      setError("");
    } catch (reason) {
      if (requestGeneration === generation.current) setError(reason instanceof Error ? reason.message : "提醒加载失败");
    } finally {
      if (requestGeneration === generation.current) setLoading(false);
      refreshing.current = false;
    }
  }, [company.id]);

  useEffect(() => {
    generation.current += 1;
    const initial = window.setTimeout(() => { void loadNotifications(); }, 0);
    const refreshVisible = () => { if (document.visibilityState === "visible") void loadNotifications(); };
    const timer = window.setInterval(refreshVisible, 60_000);
    window.addEventListener("focus", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      generation.current += 1;
      refreshing.current = false;
      window.clearTimeout(initial);
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [loadNotifications]);

  async function markRead(keys: string[]) {
    if (keys.length === 0 || marking) return;
    setMarking(true);
    try {
      const response = await apiFetch("/api/notifications", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId: company.id, keys }) });
      const payload = await response.json().catch(() => ({})) as { readKeys?: string[]; staleKeys?: string[]; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "通知状态更新失败");
      const readKeys = new Set(payload.readKeys ?? keys);
      const staleKeys = new Set(payload.staleKeys ?? []);
      setItems(current => current.filter(item => !staleKeys.has(item.id)).map(item => readKeys.has(item.id) ? { ...item, read: true } : item));
      setUnreadCount(current => Math.max(0, current - readKeys.size));
      setError("");
      if (hasMore) window.setTimeout(() => { void loadNotifications(); }, 0);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "通知状态更新失败");
    } finally {
      setMarking(false);
    }
  }

  const unread = items.filter(item => !item.read);
  const badgeCount = unreadCount > 99 ? "99+" : String(unreadCount);
  const hasUnread = unreadCount > 0;

  function openItem(item: NotificationItem) {
    setOpen(false);
    if (!item.read) void markRead([item.id]);
    navigate(item.section);
  }

  return <div className="notification-center">{open && <button className="notification-backdrop" aria-label="关闭提醒中心" onClick={() => setOpen(false)} />}<button className={`top-icon ${hasUnread ? "has-notifications" : ""}`} aria-label={hasUnread ? `通知，${unreadCount} 条未读` : "通知"} aria-expanded={open} aria-controls="notification-panel" onClick={() => { const next = !open; setOpen(next); if (next) void loadNotifications(); }}><Bell size={19} />{hasUnread && <span className="notification-count">{badgeCount}</span>}</button>{open && <section className="notification-panel" id="notification-panel" aria-label="提醒中心"><header><div><span className="eyebrow">实时提醒</span><h2>通知中心</h2></div>{unread.length > 0 && <button disabled={marking} onClick={() => void markRead(unread.map(item => item.id))}><CheckCheck size={15} />{hasMore ? "当前提醒全部已读" : "全部已读"}</button>}</header>{loading ? <div className="notification-empty"><span className="auth-loader" />正在加载提醒...</div> : error && items.length === 0 ? <div className="notification-empty is-error"><AlertCircle size={24} /><strong>提醒加载失败</strong><span>{error}</span><button onClick={() => void loadNotifications()}>重新加载</button></div> : items.length === 0 ? <div className="notification-empty"><CheckCircle2 size={27} /><strong>目前没有待办提醒</strong><span>订单、客户和开票状态发生变化后会显示在这里。</span></div> : <div className="notification-list">{error && <div className="notification-inline-error"><AlertCircle size={14} />{error}</div>}{items.map(item => {
    const Icon = item.kind === "review" ? ClipboardCheck : item.kind === "customer" ? Building2 : item.kind === "order" ? FileText : ReceiptText;
    return <button className={item.read ? "is-read" : ""} key={item.id} onClick={() => openItem(item)}><span className={`notification-icon tone-${item.tone}`}><Icon size={17} /></span><span className="notification-main"><strong>{item.title}</strong><small>{item.detail}</small><time>{notificationTime(item.createdAt)}</time></span>{!item.read && <i aria-label="未读" />}</button>;
  })}</div>}<footer><span>{hasMore ? `优先显示未读提醒 · 共 ${unreadCount} 条未读` : unreadCount ? `${unreadCount} 条未读提醒` : "所有提醒均已读"}</span><button onClick={() => void loadNotifications()}>刷新</button></footer></section>}</div>;
}

function SecureApplication({ onSwitchCompany, onLogout, standalone = false }: { onSwitchCompany: () => void; onLogout: () => Promise<void>; standalone?: boolean }) {
  const guardedSwitchCompany = () => { if (confirmWorkspaceNavigation()) onSwitchCompany(); };
  const guardedLogout = async () => { if (confirmWorkspaceNavigation()) await onLogout(); };
  const { user, company, roles, can, canAny, refreshSession } = useAccess();
  const { overview, refresh, refreshRequired, loading, error } = useBackend();
  const nativeDesktop = typeof window !== "undefined" && Boolean((window as Window & { zhixuDesktop?: unknown }).zhixuDesktop);
  const initialSection = () => { if (can("warehouse.read") && !can("inventory.read")) return "dashboard"; const candidate = canonicalFinanceSection(typeof window === "undefined" ? "" : window.location.hash.replace(/^#\/?/, "")) as Section; return nativeDesktop && !standalone && isSectionAllowed("dashboard", can, canAny) ? "dashboard" : candidate && isSectionAllowed(candidate, can, canAny) ? candidate : firstAllowedSection(can, canAny); };
  const [section, setSection] = useState<Section>(initialSection);
  const [navigationSection, setNavigationSection] = useState<Section>(initialSection);
  const [navigationDomain, setNavigationDomain] = useState(() => navigationDomainForSection(initialSection()));
  const [standaloneModule] = useState(() => typeof window === "undefined" ? "" : canonicalFinanceSection(window.location.hash.replace(/^#\/?/, "")));
  const [standaloneCustomId] = useState(() => standalone && standaloneModule === "custom-modules" && typeof window !== "undefined"
    ? readDesktopWindowTarget(window.location.search,window.location.hash)?.id : undefined);
  const [windowNotice, setWindowNotice] = useState("");
  const [failedWindowTarget, setFailedWindowTarget] = useState<DesktopWindowTarget | null>(null);
  const [mobileNav, setMobileNav] = useState(false);
  const [moduleNavCollapsed, setModuleNavCollapsed] = useState(false);
  const [detailTarget, setDetailTarget] = useState<EntityDetailTarget | null>(null);
  const [businessTargets, setBusinessTargets] = useState<Partial<Record<Section, { tool?: GrowthTool; poolView?: "pending" | "overdue"; inboxId?: number; id?: number; warehouseId?: number; customerId?: number; orderId?: number; accountId?: number; paymentId?: number; sourceType?: "sales_order" | "purchase_receipt"; sourceId?: number; entity?: "contact" | "opportunity" | "activity"; requestKey: number }>>>({});
  const detailSequence = useRef(0);
  const windowOpenSequence = useRef(0);
  const liveWindow = useRef(false);
  const firstLocation = useRef(true);
  const lastAppliedTarget = useRef<DesktopWindowTarget>({ module: initialSection() });
  const [modules,setModules] = useState<ModuleMenuItem[]>([]);
  const [selectedModule,setSelectedModule] = useState<number>();
  const menuChannel = "zhixu-modules-" + company.id + "-" + user.id;
  const canUseModules = isSectionAllowed("custom-modules", can, canAny);
  useEffect(() => {
    if (!canUseModules || (standalone && standaloneModule !== "custom-modules")) return;
    let controller: AbortController | undefined;
    const reload = () => {
      controller?.abort();
      const {signal} = controller = new AbortController();
      void apiFetch("/api/custom-modules?menu=1&companyId=" + company.id,{cache:"no-store",signal})
        .then(response => response.ok ? response.json() : { modules: [] })
        .then(data => { if (!signal.aborted && Array.isArray(data.modules)) setModules(data.modules); })
        .catch(() => { /* Keep the last menu during a temporary connection loss. */ });
    };
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(menuChannel) : null;
    if (channel) channel.onmessage = reload;
    const timer = window.setTimeout(reload,0);
    window.addEventListener("focus",reload);
    window.addEventListener("zhixu:modules-changed",reload);
    return () => {
      window.clearTimeout(timer); controller?.abort(); channel?.close();
      window.removeEventListener("focus",reload); window.removeEventListener("zhixu:modules-changed",reload);
    };
  },[canUseModules,company.id,menuChannel,standalone,standaloneModule]);
  function modulesChanged() {
    window.dispatchEvent(new Event("zhixu:modules-changed"));
    if (typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel(menuChannel);
      channel.postMessage("reload"); channel.close();
    }
  }
  const currentModule = section === "custom-modules" ? modules.find(m => m.id===businessTargets["custom-modules"]?.id) : undefined;
  const allowedNavGroups = navGroups
    .map(group => {
      const items = group.items.filter(item => isSectionAllowed(item.id, can, canAny)
        && (item.id !== "custom-modules" || can("custom_fields.manage") || modules.length > 0));
      if (canUseModules) for (const m of modules) if (m.group === group.id) {
        items.push({id:"custom-modules",moduleId:m.id,label:m.name,icon: ClipboardList,badge:"自定义"});
      }
      return {...group,items};
    })
    .filter(group => group.items.length > 0);
  const activeNavGroup = allowedNavGroups.find(group => group.id === navigationDomain) ?? allowedNavGroups.find(group => group.id === navigationDomainForSection(section)) ?? allowedNavGroups[0];
  const activeLabel = section === "account" ? "我的账号" : section === "organization" ? "组织人事" : currentModule?.name ?? navItems.find(item => item.id===section)?.label ?? "工作台";
  const activeDomainLabel = navigationDomain === "account" ? "个人中心" : activeNavGroup?.label ?? "工作台";
  const activePageDomainLabel = section === "account" ? "个人中心" : navGroups.find(group => group.id === (currentModule?.group ?? navigationDomainForSection(section)))?.label ?? "工作台";
  const companyRole = company.roleName || roleLabel(company.role, roles);

  useEffect(() => {
    liveWindow.current = true;
    return () => { liveWindow.current = false; windowOpenSequence.current += 1; };
  }, []);

  useEffect(() => {
    document.title = `${activeLabel} · ${company.shortName} - 智序企业管理系统`;
  }, [activeLabel, company.shortName]);

  useEffect(() => {
    if (!standalone && !isSectionAllowed(section, can, canAny)) {
      const fallback = firstAllowedSection(can, canAny);
      const timer = window.setTimeout(() => {
        setSection(fallback);
        setNavigationSection(fallback);
        setNavigationDomain(navigationDomainForSection(fallback));
        window.history.replaceState(null, "", `#/${fallback}`);
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [can, canAny, section, standalone]);

  function writeLocation(target: DesktopWindowTarget, replace = false) {
    const url = new URL(window.location.href);
    url.hash = `/${target.module}`;
    if (Object.keys(target).some(key => key !== "module")) url.searchParams.set("target", JSON.stringify(target));
    else url.searchParams.delete("target");
    window.history[replace ? "replaceState" : "pushState"](null, "", `${url.pathname}${url.search}${url.hash}`);
    lastAppliedTarget.current = target;
  }

  function applyDesktopTarget(input: DesktopWindowTarget, checkDirty = true, replace = false) {
    const target = validateDesktopWindowTarget({ ...input, module: canonicalFinanceSection(input.module) });
    if (!target) return false;
    const next = target.module as Section;
    if (!isSectionAllowed(next, can, canAny) || (standalone && next !== standaloneModule)) return false;
    if (standalone && next === "custom-modules" && target.id !== standaloneCustomId) return false;
    if (checkDirty && !confirmWorkspaceNavigation(section)) return false;
    detailSequence.current += 1;
    setBusinessTargets(current => ({ ...current, [next]: { tool: target.tool, poolView: target.poolView, inboxId: target.inboxId, id: target.id, warehouseId: target.warehouseId, customerId: target.customerId, orderId: target.orderId, accountId: target.accountId, paymentId: target.paymentId, sourceType: target.sourceType, sourceId: target.sourceId, entity: target.entity, requestKey: detailSequence.current } }));
    setDetailTarget(target.searchDetail ? { ...target.searchDetail, token: detailSequence.current } : next === "orders" && target.id ? { kind: "order", id: target.id, token: detailSequence.current } : null);
    setSelectedModule(next === "custom-modules" ? target.id : undefined);
    setSection(next); setNavigationSection(next); setNavigationDomain((next === "custom-modules" && modules.find(m=>m.id===target.id)?.group) || navigationDomainForSection(next)); setMobileNav(false);
    setWindowNotice(""); setFailedWindowTarget(null);
    writeLocation(target, replace);
    return true;
  }

  function requestBusinessWindow(input: DesktopWindowTarget) {
    const target = validateDesktopWindowTarget({ ...input, module: canonicalFinanceSection(input.module) });
    if (!target || !isSectionAllowed(target.module as Section, can, canAny)) return false;
    const sequence = ++windowOpenSequence.current;
    setWindowNotice(""); setFailedWindowTarget(null);
    // Invoke immediately in the click handler; awaiting other work first loses browser user activation.
    void openDesktopBusinessWindow({ companyId: company.id, userId: user.id, target }).then(result => {
      if (!liveWindow.current || sequence !== windowOpenSequence.current) return;
      if (!result.opened) { setWindowNotice(result.reason || "独立窗口未能打开。可以重试，或在当前页打开。"); setFailedWindowTarget(target); }
    }).catch(reason => {
      if (!liveWindow.current || sequence !== windowOpenSequence.current) return;
      setWindowNotice(reason instanceof Error ? reason.message : "独立窗口未能打开，请重试。"); setFailedWindowTarget(target);
    });
    // Cross-window navigation intentionally keeps the original detail open. Acceptance is asynchronous.
    return false;
  }

  const restoreLocation = useRef<() => void>(() => undefined);
  useLayoutEffect(() => { restoreLocation.current = () => {
      if (firstLocation.current && nativeDesktop && !standalone) {
        firstLocation.current = false;
        applyDesktopTarget({ module: initialSection() }, false, true);
        return;
      }
      firstLocation.current = false;
      const candidate = canonicalFinanceSection(window.location.hash.replace(/^#\/?/, "")) as Section;
      if (standalone && candidate !== standaloneModule) {
        setWindowNotice("这个窗口绑定固定业务模块，请通过关联入口打开另一个独立窗口。");
        writeLocation(lastAppliedTarget.current, true);
        return;
      }
      if (candidate && isSectionAllowed(candidate, can, canAny)) {
        const target = readDesktopWindowTarget(window.location.search, window.location.hash);
        if (!target || !applyDesktopTarget(target, true, true)) { setWindowNotice("当前目标无效，或存在尚未保存的内容。原页面已保留。"); writeLocation(lastAppliedTarget.current, true); }
      } else if (!standalone) {
        const fallback = firstAllowedSection(can, canAny);
        window.history.replaceState(null, "", `#/${fallback}`);
        setDetailTarget(null);
        setSection(fallback);
        setNavigationSection(fallback);
        setNavigationDomain(navigationDomainForSection(fallback));
        setMobileNav(false);
      }
  }; });
  useEffect(() => {
    const restoreSectionFromLocation = () => restoreLocation.current();
    restoreSectionFromLocation();
    window.addEventListener("popstate", restoreSectionFromLocation);
    window.addEventListener("hashchange", restoreSectionFromLocation);
    return () => {
      window.removeEventListener("popstate", restoreSectionFromLocation);
      window.removeEventListener("hashchange", restoreSectionFromLocation);
    };
  }, []);

  const targetHandler = useRef<(detail: unknown) => void>(() => undefined);
  useLayoutEffect(() => { targetHandler.current = detail => {
    if (!detail || typeof detail !== "object") return;
    const message = detail as { companyId?: unknown; userId?: unknown; target?: unknown };
    if (message.companyId !== company.id || message.userId !== user.id) return;
    const target = validateDesktopWindowTarget(message.target);
    if (!standalone && target?.module === "dashboard" && Object.keys(target).length === 1) { returnHome(); return; }
    if (!target || canonicalFinanceSection(target.module) !== section) return;
    if (!applyDesktopTarget(target)) setWindowNotice("当前窗口有未保存内容或正在提交，目标未切换。处理完成后请重新打开该记录。");
  }; });
  useEffect(() => {
    const nativeTarget = (event: Event) => targetHandler.current(event.type === 'zhixu:desktop-home' ? { companyId: company.id, userId: user.id, target: { module: 'dashboard' } } : (event as CustomEvent).detail);
    const webTarget = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.data?.type !== "zhixu:desktop-target") return;
      targetHandler.current(event.data);
    };
    window.addEventListener("zhixu:desktop-target", nativeTarget);
    window.addEventListener("zhixu:desktop-home", nativeTarget);
    window.addEventListener("message", webTarget);
    window.dispatchEvent(new Event("zhixu:desktop-ready"));
    return () => { window.removeEventListener("zhixu:desktop-target", nativeTarget); window.removeEventListener("zhixu:desktop-home", nativeTarget); window.removeEventListener("message", webTarget); };
  }, [company.id, user.id]);

  function returnHome() {
    const home = isSectionAllowed("dashboard", can, canAny) ? "dashboard" : firstAllowedSection(can, canAny);
    if (applyDesktopTarget({ module: home })) setModuleNavCollapsed(false);
  }

  function navigate(next: Section, moduleId?:number) {
    next = canonicalFinanceSection(next) as Section;
    if (next==="custom-modules" && canUseModules) {
      const target = moduleId ? {module:next,id:moduleId} : {module:next};
      if (nativeDesktop || standalone) {
        setNavigationSection(next); setSelectedModule(moduleId);
        setNavigationDomain(modules.find(m=>m.id===moduleId)?.group || "data"); setMobileNav(false);
        requestBusinessWindow(target);
      } else applyDesktopTarget(target);
      return;
    }
    if (!isSectionAllowed(next, can, canAny)) return;
    setNavigationSection(next); setNavigationDomain(navigationDomainForSection(next)); setMobileNav(false);
    if ((standalone && next !== section) || (nativeDesktop && !standalone && next !== "dashboard")) { requestBusinessWindow({ module: next }); return; }
    applyDesktopTarget({ module: next });
  }

  function openDomain(group: NavGroup) {
    if (!group.items.length) return;
    setModuleNavCollapsed(false);
    setNavigationDomain(group.id);
    // A category only reveals its functions. Never open/focus its first or last
    // business window until the user explicitly selects a function.
    if (group.id === "workspace") navigate("dashboard");
  }

  function openSearchResult(result: GlobalSearchResult) {
    const next = result.type === "order" ? "orders" : "customers";
    if (!isSectionAllowed(next, can, canAny)) return;
    const target: DesktopWindowTarget = { module: next, searchDetail: { kind: result.type, id: result.id, customerId: result.customerId, customerGroupId: result.customerGroupId, orgUnitId: result.orgUnitId } };
    if ((standalone || nativeDesktop) && next !== section) { requestBusinessWindow(target); return; }
    applyDesktopTarget(target);
  }

  function openBusinessTarget(target: { module: CustomerOverviewTarget["module"] | FinanceWorkspaceSection | "inventory" | "warehouse-locations" | "inventory-documents" | "inventory-opening" | "inventory-stocktakes" | "purchasing" | "purchase-receipts" | "sales-fulfillment" | "sales-reservations" | "production" | "inventory-transfers"; warehouseId?: number; customerId?: number; orderId?: number; id?: number; accountId?: number; paymentId?: number; sourceType?: "sales_order" | "purchase_receipt"; sourceId?: number; entity?: CustomerOverviewTarget["entity"] }) {
    const next = canonicalFinanceSection(target.module === "sales" ? "sales-fulfillment" : target.module) as Section;
    if (!isSectionAllowed(next, can, canAny)) return false;
    if ((standalone || nativeDesktop) && next !== section) return requestBusinessWindow({ ...target, module: next });
    return applyDesktopTarget({ ...target, module: next });
  }

  function openLinkedTarget(target: DesktopWindowTarget) {
    if (!isSectionAllowed(target.module as Section, can, canAny)) {
      setWindowNotice("此单据需要相应的业务查看权限。");
      return;
    }
    if ((standalone || nativeDesktop) && target.module !== section) requestBusinessWindow(target);
    else applyDesktopTarget(target);
  }
  function openGrowth(tool: GrowthTool, id?: number) { openLinkedTarget(growthLink(tool, id)); }
  function openOriginal(target: GrowthTarget, id: number) { openLinkedTarget(originalLink(target, id)); }

  function renderBusinessPage(section: Section) {
    const financeView = financeWorkspaceView(section);
    const organizationView = section === "hr-departments" ? "departments" : section === "hr-employees" ? "employees" : section === "hr-permissions" ? "permissions" : undefined;
    return <TablePreferenceScopeProvider scope={{ companyId: company.id, userId: user.id }}><FieldScope companyId={company.id} canManage={can("custom_fields.manage")}>
        {section === "dashboard" && isSectionAllowed("dashboard", can, canAny) && <Dashboard navigate={navigate} modules={modules} onOpen={openOriginal} onTool={openGrowth} openOrder={id => openSearchResult({ type: "order", id, title: "", subtitle: "", status: "" })} />}
        {section === "growth" && isSectionAllowed("growth", can, canAny) &&
          <GrowthCenter key={`${company.id}:${user.id}:${company.permissions.join("-")}:${businessTargets.growth?.requestKey}`}
            companyId={company.id} currentUserId={user.id} permissions={company.permissions} role={company.role}
            tool={businessTargets.growth?.tool} targetId={businessTargets.growth?.inboxId ? -businessTargets.growth.inboxId
              : businessTargets.growth?.poolView === "pending" ? -1 : businessTargets.growth?.poolView === "overdue" ? -2 : businessTargets.growth?.id}
            onOpen={openOriginal} onTool={openGrowth} onChanged={() => refresh()} />}
        {section === "intake" && can("intake.create") && <Intake onReviewCreated={() => { void refresh(); }} onOpenReview={() => navigate("review")} />}
        {section === "review" && can("reviews.read") && <Review />}
        {section === "customers" && can("customers.read") && <CustomersPage detailTarget={detailTarget && detailTarget.kind !== "order" ? detailTarget : null} onNavigate={openBusinessTarget} />}
        {section === "crm" && can("customers.read") && can("crm.read") && <CrmPage onCase={messageId => openGrowth("cases", -messageId)} companyId={company.id} currentUserId={user.id} permissions={company.permissions} detailTarget={businessTargets.crm} onOpenQuotation={id => openBusinessTarget({ module: "quotations", id })} onOpenOrder={id => openBusinessTarget({ module: "orders", id })} onChanged={() => refresh()} key={company.id} />}
        {section === "quotations" && can("orders.read") && can("quotations.read") && <QuotationsPage companyId={company.id} currentUserId={user.id} permissions={company.permissions} detailTarget={businessTargets.quotations} onDecision={canUseTool("decision",company.permissions,company.role) ? id => openGrowth("decision",id) : undefined} onOpenOpportunity={id => openBusinessTarget({ module: "crm", id, entity: "opportunity" })} onChanged={() => refresh()} onOpenOrder={id => openBusinessTarget({ module: "orders", id })} key={company.id} />}
        {section === "returns" && isSectionAllowed("returns", can, canAny) && <ReturnsPage companyId={company.id} permissions={company.permissions} detailTarget={businessTargets.returns} onOpenInventoryDocument={id => openBusinessTarget({ module: "inventory-documents", id })} onOpenSettlementBill={id => openBusinessTarget({ module: "settlements", id })} onChanged={() => refresh()} key={company.id} />}
        {financeView && can("finance.read") && <SettlementsPage view={financeView} onOpenSource={target => openBusinessTarget(target)} onOpenBill={(id, direction) => openBusinessTarget({ module: settlementBillWorkspace(direction), id })} onOpenAccountLedger={accountId => openBusinessTarget({ module: "cash-ledger", accountId })} currentUserId={user.id} companyId={company.id} permissions={company.permissions} detailTarget={businessTargets[section]} onChanged={() => refreshRequired()} key={`${company.id}:${section}`} />}
        {section === "products" && can("products.read") && <ProductsPage companyId={company.id} canReadProducts={can("products.read")} canWriteProducts={can("products.write")} canReadSuppliers={can("suppliers.read")} canWriteSuppliers={can("suppliers.write")} view="products" />}
        {section === "suppliers" && can("suppliers.read") && <ProductsPage companyId={company.id} canReadProducts={can("products.read")} canWriteProducts={can("products.write")} canReadSuppliers={can("suppliers.read")} canWriteSuppliers={can("suppliers.write")} view="suppliers" />}
        {(section === "organization" || organizationView) && isSectionAllowed(section, can, canAny) && <OrganizationPage view={organizationView} companyId={company.id} canReadDepartments={can("departments.read")} canWriteDepartments={can("departments.write")} canReadEmployees={can("employees.read")} canWriteEmployees={can("employees.write")} canManageCustomFields={can("custom_fields.manage")} onManageMembers={can("members.manage") ? () => navigate("system") : undefined} canAssignOwner={company.role === "owner"} preferenceOwnerKey={String(user.id)} key={`${company.id}:${user.id}:${section}`} />}
        {section === "orders" && can("orders.read") && <OrdersPage detailTarget={detailTarget?.kind === "order" ? detailTarget : null} customerTarget={businessTargets.orders} />}
        {section === "purchasing" && can("suppliers.read") && <PurchasingPage targetId={businessTargets.purchasing?.id} targetRequestKey={businessTargets.purchasing?.requestKey} onOpenInventoryDocument={id => openBusinessTarget({ module: "inventory-documents", id })} onOpenReceipt={id => openBusinessTarget({ module: "purchase-receipts", id })} companyId={company.id} permissions={company.permissions} onChanged={() => refresh()} key={company.id} />}
        {section === "purchase-receipts" && can("suppliers.read") && can("inventory.read") && <PurchaseReceiptsPage companyId={company.id} permissions={company.permissions} targetId={businessTargets["purchase-receipts"]?.id} targetRequestKey={businessTargets["purchase-receipts"]?.requestKey} onOpenPurchasing={() => openBusinessTarget({ module: "purchasing" })} onOpenPurchaseOrder={id => openBusinessTarget({ module: "purchasing", id })} onOpenInventoryDocument={id => openBusinessTarget({ module: "inventory-documents", id })} onOpenReturn={id => openBusinessTarget({ module: "returns", id })} onOpenSettlementBill={id => openBusinessTarget({ module: "settlement-payables", id })} key={company.id} />}
        {section === "sales-reservations" && can("orders.read") && can("inventory.read") && <SalesReservationsPage companyId={company.id} currentUserId={user.id} permissions={company.permissions} selectedReservationId={businessTargets["sales-reservations"]?.id} selectedOrderId={businessTargets["sales-reservations"]?.orderId} targetRequestKey={businessTargets["sales-reservations"]?.requestKey} onChanged={() => refreshRequired()} onOpenSource={target => openBusinessTarget(target)} key={company.id} />}
        {section === "sales-fulfillment" && can("orders.read") && can("inventory.read") && <SalesFulfillmentPage currentUserId={user.id} onOpenInventoryDocument={id => openBusinessTarget({ module: "inventory-documents", id })} onOpenReservations={({ orderId }) => openBusinessTarget({ module: "sales-reservations", orderId })} onOpenReceivables={({ orderId }) => openBusinessTarget({ module: "settlement-receivables", sourceType: "sales_order", sourceId: orderId })} companyId={company.id} permissions={company.permissions} detailTarget={businessTargets["sales-fulfillment"]} onChanged={() => refreshRequired()} key={company.id} />}
        {can("warehouse.read") && (
          (section === "purchase-receipts" && !(can("suppliers.read") && can("inventory.read"))) ||
          (section === "sales-fulfillment" && !(can("orders.read") && can("inventory.read")))
        ) && <WarehouseWorkbench key={`${company.id}:${user.id}:${section}`} initialMode={section === "purchase-receipts" ? "receiving" : "shipping"} userId={user.id} companyId={company.id} permissions={company.permissions} />}
        {can("warehouse.read") && !can("inventory.read") && ["warehouse-locations", "inventory-transfers", "inventory-documents", "inventory-stocktakes"].includes(section) && <WarehouseOperationsPage key={`${company.id}:${user.id}:${section}`} kind={section === "warehouse-locations" ? "locations" : section === "inventory-transfers" ? "transfers" : section === "inventory-stocktakes" ? "stocktakes" : "documents"} userId={user.id} companyId={company.id} permissions={company.permissions} />}
        {section === "inventory" && can("warehouse.read") && !can("inventory.read") && <WarehouseWorkbench key={`${company.id}:${user.id}:${company.permissions.join("|")}`} initialMode="balances" userId={user.id} companyId={company.id} permissions={company.permissions} />}
        {section === "inventory" && can("inventory.read") && <InventoryPage companyId={company.id} targetWarehouseId={businessTargets.inventory?.warehouseId} targetRequestKey={businessTargets.inventory?.requestKey} canCreateWarehouse={can("inventory.write")} canPostAdjustment={can("inventory.adjust") && can("inventory.approve")} onOpenInventoryDocument={id => openBusinessTarget({ module: "inventory-documents", id })} />}
        {section === "warehouse-locations" && can("inventory.read") && <WarehouseLocationsPage companyId={company.id} currentUserId={user.id} permissions={company.permissions} targetId={businessTargets["warehouse-locations"]?.id} targetRequestKey={businessTargets["warehouse-locations"]?.requestKey} onChanged={() => refreshRequired()} onOpenWarehouseInventory={({ warehouseId }) => openBusinessTarget({ module: "inventory", warehouseId })} key={company.id} />}
        {section === "production" && isSectionAllowed("production", can, canAny) && <ProductionPage targetId={businessTargets.production?.id} targetRequestKey={businessTargets.production?.requestKey} companyId={company.id} permissions={company.permissions} onOpenInventoryDocument={id => openBusinessTarget({ module: "inventory-documents", id })} onChanged={() => refresh()} />}
        {section === "inventory-transfers" && can("inventory.read") && <InventoryTransfersPage targetId={businessTargets["inventory-transfers"]?.id} targetRequestKey={businessTargets["inventory-transfers"]?.requestKey} companyId={company.id} permissions={company.permissions} onOpenInventoryDocument={id => openBusinessTarget({ module: "inventory-documents", id })} onChanged={() => { void refresh(); }} />}
        {section === "inventory-documents" && can("inventory.read") && <InventoryDocumentsPage companyId={company.id} permissions={company.permissions} targetId={businessTargets["inventory-documents"]?.id} targetRequestKey={businessTargets["inventory-documents"]?.requestKey} onOpenSource={target => openBusinessTarget(target)} onOpenOpening={id => openBusinessTarget({ module: "inventory-opening", id })} />}
        {section === "inventory-opening" && can("inventory.read") && <InventoryOpeningPage companyId={company.id} permissions={company.permissions} targetId={businessTargets["inventory-opening"]?.id} targetRequestKey={businessTargets["inventory-opening"]?.requestKey} onOpenInventoryDocument={id => openBusinessTarget({ module: "inventory-documents", id })} onChanged={() => refresh()} />}
        {section === "inventory-stocktakes" && can("inventory.read") && <InventoryStocktakesPage companyId={company.id} permissions={company.permissions} targetId={businessTargets["inventory-stocktakes"]?.id} targetRequestKey={businessTargets["inventory-stocktakes"]?.requestKey} onOpenInventoryDocument={id => openBusinessTarget({ module: "inventory-documents", id })} onChanged={() => refresh()} />}
        {section === "tax" && can("invoices.read") && <TaxPage />}
        {section === "migrations" && can("migrations.read") && <MigrationWorkspace companyId={company.id} permissions={company.permissions} onOpenInventoryOpening={() => openBusinessTarget({ module: "inventory-opening" })} onOpenOrder={id => openBusinessTarget({ module: "orders", id })} />}
        {section === "custom-modules" && canUseModules && <CustomModulesPage companyId={company.id} moduleId={businessTargets["custom-modules"]?.id ?? standaloneCustomId} onOpen={id => navigate("custom-modules",id)} onChanged={modulesChanged} />}
        {section === "reports" && can("reports.read") && <ReportsPage />}
        {section === "maintenance" && can("maintenance.read") && <MaintenanceCenter key={company.id} companyId={company.id} request={apiFetch} onNavigate={navigate}><MaintenanceAgentPage /></MaintenanceCenter>}
        {section === "audit" && can("audit.read") && <AuditLogPage key={company.id} exportUserId={can("reports.export") ? user.id : undefined} />}
        {section === "system" && isSectionAllowed("system", can, canAny) && <SecureSystemSettingsPage key={company.id} company={company} roles={roles} onCompanyUpdated={refreshSession} />}
        {section === "account" && <SecureAccountPage />}
    </FieldScope></TablePreferenceScopeProvider>;
  }

  const chatEntry = <CompanyChat key={company.id + ":" + user.id} companyId={company.id} userId={user.id} userName={user.displayName} />;
  const assistantEntry = <AiAssistant role={company.role} currentUserId={user.id} companyId={company.id} companyName={company.shortName || company.name} permissions={company.permissions} module={section} moduleLabel={activeLabel} isSystemAdmin={user.globalRole === "platform_admin"} onOpenReview={() => navigate("review")} />;
  const recoveryEntry = <GlobalPendingOperationRecovery currentUserId={user.id} companyId={company.id} permissions={company.permissions} onOpenTarget={target => { const destination = recoveredWorkspaceTarget(target); return destination ? openBusinessTarget(destination) : false; }} />;
  const workspace = <NativeBusinessWorkspace tools={<>{standalone && chatEntry}{standalone && assistantEntry}{standalone && recoveryEntry}</>} label={activeLabel} moduleId={section} companyName={company.name} standalone={standalone} notice={windowNotice} onOpenWindow={!standalone && !nativeDesktop ? () => { requestBusinessWindow(section === "custom-modules" && businessTargets["custom-modules"]?.id
    ? {module:section,id:businessTargets["custom-modules"]?.id} : section === "growth" ? lastAppliedTarget.current : {module:section}); } : undefined} onRetry={failedWindowTarget ? () => { requestBusinessWindow(failedWindowTarget); } : undefined} onOpenInline={!standalone && failedWindowTarget ? () => { applyDesktopTarget(failedWindowTarget); } : undefined}>
    {standalone && !isSectionAllowed(standaloneModule as Section, can, canAny) ? <div className="panel" role="alert">当前账号没有此模块的访问权限。请在主窗口重新确认权限。</div> : renderBusinessPage(section)}
  </NativeBusinessWorkspace>;
  if (standalone) return workspace;

  return <div className={`app-shell enterprise-shell has-native-workspace ${moduleNavCollapsed ? "is-module-collapsed" : ""}`}>
    <div className={`navigation-shell ${mobileNav ? "mobile-open" : ""}`}>
      <aside className="domain-rail" aria-label="一级业务域">
        <button className="domain-brand" type="button" title="智序工作台" onClick={returnHome}><span><Sparkles size={21} /></span><strong>智序</strong></button>
        <nav>{allowedNavGroups.map(group => { const Icon = group.icon; const active = activeNavGroup?.id === group.id && navigationDomain !== "account"; return <button type="button" data-testid={`domain-${group.id}`} key={group.id} className={active ? "active" : ""} aria-expanded={active && !moduleNavCollapsed} aria-controls="workspace-module-navigation" title={group.label} onClick={() => openDomain(group)}><Icon size={20} /><span>{group.label}</span></button>; })}</nav>
        <button className={`domain-account ${navigationDomain === "account" ? "active" : ""}`} type="button" title="我的账号" onClick={() => { setModuleNavCollapsed(false); navigate("account"); }}><UserCircle size={20} /><span>我的</span></button>
      </aside>
      <aside className="module-sidebar" aria-label={`${activeDomainLabel}二级导航`}>
        <header className="module-sidebar-head"><div><small>当前业务域</small><strong>{activeDomainLabel}</strong></div><button className="mobile-close" aria-label="关闭导航" onClick={() => setMobileNav(false)}><X size={20} /></button><button className="module-collapse" type="button" aria-label="收起二级导航" title="收起二级导航" onClick={() => setModuleNavCollapsed(true)}><ChevronRight size={17} /></button></header>
        <nav className="module-nav" aria-label="二级模块导航" id="workspace-module-navigation">{navigationDomain === "account" ? <button data-testid="nav-account" className="active" onClick={() => navigate("account")}><UserCircle size={18} /><span>账号设置</span></button> : activeNavGroup?.items.map(item => { const Icon = item.icon; const badge = item.id === "review" ? overview.pendingReviewCount : item.badge; const key = item.moduleId ? item.id + "-" + item.moduleId : item.id; const active = navigationSection === item.id && (item.id !== "custom-modules" || selectedModule === item.moduleId); return <button data-testid={`nav-${key}`} key={key} title={item.label} className={active ? "active" : ""} aria-current={active ? "page" : undefined} onClick={() => navigate(item.id,item.moduleId)}><Icon size={18} /><span>{item.label}</span>{Boolean(badge) && <em>{badge}</em>}<ChevronRight className="module-nav-arrow" size={14} /></button>; })}</nav>
        <div className="sidebar-bottom module-sidebar-bottom"><button className="profile" aria-label="我的账号" onClick={() => navigate("account")}><AccountAvatar key={user.id} userId={user.id} name={user.displayName || user.username} /><div><strong>{user.displayName || user.username}</strong><small>{companyRole}</small></div><ChevronRight size={15} /></button><button className="sidebar-logout" onClick={() => void guardedLogout()}><LogOut size={17} />退出登录</button></div>
      </aside>
    </div>
    {mobileNav && <button className="nav-overlay" aria-label="关闭导航" onClick={() => setMobileNav(false)} />}
    <main className="main-area">
      <header className="topbar"><div className="topbar-left"><button className="menu-btn" aria-label="打开导航" onClick={() => setMobileNav(true)}><Menu size={21} /></button><button className="module-toggle" type="button" aria-label={moduleNavCollapsed ? "展开二级导航" : "收起二级导航"} title={moduleNavCollapsed ? "展开二级导航" : "收起二级导航"} onClick={() => setModuleNavCollapsed(value => !value)}><Menu size={18} /></button><div className="module-breadcrumb" aria-label="当前位置">{activePageDomainLabel !== activeLabel && <><span>{activePageDomainLabel}</span><ChevronRight size={13} /></>}<strong>{activeLabel}</strong></div></div><div className="topbar-right">
        <button className="company-switch" onClick={guardedSwitchCompany}><Building2 size={16} /><span>{company.shortName}</span><ChevronDown size={14} /></button>
        {canAny("customers.read", "orders.read") && <GlobalSearch onSelect={openSearchResult} />}{can("company.read") && <NotificationCenter navigate={navigate} />}{chatEntry}{assistantEntry}{recoveryEntry}
        <span className={`system-status ${error ? "is-error" : ""}`}><i />{loading ? "正在连接数据" : error ? "后端连接异常" : "系统运行正常"}</span><button className="top-logout" aria-label="退出登录" title="退出登录" onClick={() => void guardedLogout()}><LogOut size={17} /></button>
      </div></header>
      {workspace}
    </main>
  </div>;
}

function normalizeSession(payload: { trialAvailable?: boolean; user?: Partial<AuthUser>; companies?: Array<Record<string, unknown>>; roles?: RoleOption[] }): AuthSession {
  if (!payload.user?.id || !payload.user.username) throw new Error("登录会话数据不完整");
  const user: AuthUser = {
    id: Number(payload.user.id), username: String(payload.user.username), displayName: String(payload.user.displayName ?? payload.user.username), email: String(payload.user.email ?? ""), phone: String(payload.user.phone ?? ""), globalRole: String(payload.user.globalRole ?? "user"), mustChangePassword: Boolean(payload.user.mustChangePassword),
  };
  const companies: MembershipCompany[] = (payload.companies ?? []).map(row => {
    const rawPermissions = row.permissions;
    const permissions = (Array.isArray(rawPermissions) ? rawPermissions : typeof rawPermissions === "string" ? rawPermissions.split(",") : []).map(String) as Permission[];
    return {
      id: Number(row.id), name: String(row.name ?? "未命名公司"), shortName: String(row.shortName ?? row.name ?? "公司"), taxNumber: String(row.taxNumber ?? ""), invoiceAddress: String(row.invoiceAddress ?? ""), bankName: String(row.bankName ?? ""), bankAddress: String(row.bankAddress ?? ""), bankAccount: String(row.bankAccount ?? ""), bankRoutingNumber: String(row.bankRoutingNumber ?? ""), phone: String(row.phone ?? ""), status: String(row.status ?? "active"), revision: Number(row.revision ?? 1), role: String(row.role ?? row.roleKey ?? "viewer"), roleName: String(row.roleName ?? ""), permissions,
    };
  });
  return { user, companies, roles: payload.roles ?? [], trialAvailable: payload.trialAvailable === true };
}

function ChatDocument() {
  const { company, user } = useAccess();
  const name = company.shortName || company.name;
  useEffect(() => {
    document.title = "内部聊天 · " + name + " · 智序";
    window.dispatchEvent(new Event("zhixu:desktop-ready"));
  }, [name]);
  return <CompanyChat companyId={company.id} userId={user.id} userName={user.displayName} standalone={true} />;
}

function AssistantDocument({ initialTarget }: { initialTarget: DesktopWindowTarget }) {
  const { user, company, can, canAny } = useAccess();
  const [target, setTarget] = useState(initialTarget);
  useEffect(() => {
    const receive = (data: { companyId?: number; userId?: number; target?: unknown } | null) => {
      if (data?.companyId !== company.id || data.userId !== user.id) return;
      const next = validateDesktopWindowTarget(data.target);
      if (next?.module !== "assistant") return;
      setTarget(next);
      // The existing assistant keeps its in-progress conversation and unsent
      // content. Only an explicit inbox action can request another thread.
      if (next.conversationId) window.dispatchEvent(new CustomEvent("zhixu-inbox-reply", {
        detail: { companyId: company.id, conversationId: next.conversationId },
      }));
    };
    const native = (event: Event) => receive((event as CustomEvent).detail);
    const web = (event: MessageEvent) => {
      if (event.origin === window.location.origin && event.data?.type === "zhixu:desktop-target") receive(event.data);
    };
    window.addEventListener("zhixu:desktop-target", native);
    window.addEventListener("message", web);
    window.dispatchEvent(new Event("zhixu:desktop-ready"));
    return () => {
      window.removeEventListener("zhixu:desktop-target", native);
      window.removeEventListener("message", web);
    };
  }, [company.id, user.id]);
  const name = company.shortName || company.name;
  useEffect(() => { document.title = "AI 助手 · " + name + " · 智序"; }, [name]);
  if (!can("company.read")) return <div className="panel" role="alert">当前账号没有使用 AI 助手的权限。</div>;
  const requested = target.sourceModule as Section | undefined;
  const source = requested && isSectionAllowed(requested, can, canAny) ? requested : firstAllowedSection(can, canAny);
  const label = source === "account" ? "我的账号" : source === "organization" ? "组织人事"
    : navGroups.flatMap(group => group.items).find(item => item.id === source)?.label || "工作台";
  async function review() {
    if (!isSectionAllowed("review", can, canAny)) { window.alert("当前账号没有查看审核中心的权限。"); return; }
    const result = await openDesktopBusinessWindow({ companyId: company.id, userId: user.id, target: { module: "review" } });
    if (!result.opened) window.alert(result.reason || "请从主窗口打开审核中心。");
  }
  return <AiAssistant role={company.role} standalone initialConversationId={target.conversationId} currentUserId={user.id}
    companyId={company.id} companyName={name} permissions={company.permissions}
    module={source} moduleLabel={label} isSystemAdmin={user.globalRole === "platform_admin"} onOpenReview={review} />;
}

function desktopSessionProblem(search: string, hash: string, session: AuthSession | null) {
  if (!hasDesktopWindowFlag(search)) return "";
  const scope = readDesktopWindowContext(search);
  if (!scope || !readDesktopWindowTarget(search, hash)) return "独立窗口地址不完整或已失效，请从主窗口重新打开功能。";
  if (!session) return "";
  if (session.user.id !== scope.userId) return "登录账号已变化。这个窗口绑定原账号，请关闭后从主窗口重新打开。";
  if (!session.companies.some(company => company.id === scope.companyId && company.status === "active")) return "当前账号已无权访问这个窗口绑定的公司，请在主窗口确认公司权限。";
  return "";
}

const DESKTOP_SESSION_CHANNEL = "zhixu-desktop-session";
const DESKTOP_SESSION_SIGNAL = "zhixu:desktop-session-signal";

function notifyDesktopSessionChanged() {
  const bridge = (window as Window & { zhixuDesktop?: { notifySessionChanged?: () => void } }).zhixuDesktop;
  try { bridge?.notifySessionChanged?.(); } catch { /* Web channels remain available when the native shell is closing. */ }
  try { const channel = new BroadcastChannel(DESKTOP_SESSION_CHANNEL); channel.postMessage({ type: "session-changed" }); channel.close(); } catch { /* Storage/focus fallback below. */ }
  try { localStorage.setItem(DESKTOP_SESSION_SIGNAL, `${Date.now()}:${Math.random()}`); } catch { /* No credentials or session bodies are stored. Focus revalidates as a fallback. */ }
}

export default function Home() {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [selectedCompanyId, setSelectedCompanyId] = useState(0);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("");
  const [showCompanyCreate, setShowCompanyCreate] = useState(false);
  const sessionRequest = useRef(0);
  const sessionAbort = useRef<AbortController | null>(null);
  const sessionMounted = useRef(false);
  const desktopSearch = typeof window === "undefined" ? "" : window.location.search;
  const standalone = hasDesktopWindowFlag(desktopSearch);
  const childTarget = standalone ? readDesktopWindowTarget(desktopSearch, window.location.hash) : null;
  const assistantWindow = childTarget?.module === "assistant";
  const chatWindow = childTarget?.module === "chat";

  useEffect(() => {
    if ((assistantWindow || chatWindow) && !loading && !session) window.close();
  }, [assistantWindow, chatWindow, loading, session]);

  const loadSession = useCallback(async () => {
    const sequence = ++sessionRequest.current;
    sessionAbort.current?.abort();
    const controller = new AbortController(); sessionAbort.current = controller;
    const current = () => sessionMounted.current && sequence === sessionRequest.current && !controller.signal.aborted;
    const response = await apiFetch("/api/auth/me", { cache: "no-store", signal: controller.signal });
    const payload = await response.json().catch(() => ({})) as { user?: Partial<AuthUser>; companies?: Array<Record<string, unknown>>; roles?: RoleOption[]; error?: string };
    if (!current()) return null;
    if (response.status === 401) { setSession(null); setSelectedCompanyId(0); setLoading(false); return null; }
    if (!response.ok) throw new Error(payload.error ?? "登录状态校验失败");
    const next = normalizeSession(payload);
    const homeCompany = consumeDesktopHomeCompany(next);
    setSession(next);
    setSelectedCompanyId(current => {
      if (hasDesktopWindowFlag(window.location.search)) {
        const scope = readDesktopWindowContext(window.location.search);
        return scope && !desktopSessionProblem(window.location.search, window.location.hash, next) ? scope.companyId : 0;
      }
      let saved = 0;
      try { saved = Number(sessionStorage.getItem("zhixu-company-id")); } catch { /* The explicit selector still works without storage. */ }
      const candidate = current || homeCompany || saved;
      return next.companies.some(company => company.id === candidate) ? candidate : 0;
    });
    setNotice("");
    setLoading(false);
    return next;
  }, []);

  const refreshSession = useCallback(async () => { await loadSession(); }, [loadSession]);

  useEffect(() => {
    sessionMounted.current = true;
    let timer: number | undefined;
    const invalidate = () => {
      sessionRequest.current += 1; sessionAbort.current?.abort();
      setSession(null); setSelectedCompanyId(0); setShowCompanyCreate(false);
    };
    const check = (clear = false) => {
      if (clear) { invalidate(); setLoading(true); }
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const expected = sessionRequest.current + 1;
        void loadSession().catch(reason => {
          if (!sessionMounted.current || expected !== sessionRequest.current || sessionAbort.current?.signal.aborted) return;
          setSession(null); setSelectedCompanyId(0); setLoading(false);
          setNotice(reason instanceof Error ? reason.message : "系统服务暂时不可用");
        });
      }, 0);
    };
    const expired = () => {
      try { sessionStorage.removeItem("zhixu-company-id"); } catch { /* Session is still cleared below. */ }
      invalidate(); setLoading(false); setNotice("登录状态已失效，请重新登录。未保存的页面内容可能需要重新填写。");
    };
    const changed = () => check(true);
    const focus = () => check();
    const visible = () => { if (document.visibilityState === "visible") check(); };
    const storage = (event: StorageEvent) => { if (event.key === DESKTOP_SESSION_SIGNAL) changed(); };
    let channel: BroadcastChannel | null = null;
    try { channel = new BroadcastChannel(DESKTOP_SESSION_CHANNEL); channel.onmessage = event => { if (event.data?.type === "session-changed") changed(); }; } catch { /* Focus and storage remain available. */ }
    window.addEventListener(AUTH_EXPIRED_EVENT, expired);
    window.addEventListener("zhixu:desktop-session-changed", changed);
    window.addEventListener("storage", storage);
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", visible);
    check();
    return () => {
      sessionMounted.current = false; sessionRequest.current += 1; sessionAbort.current?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      channel?.close();
      window.removeEventListener(AUTH_EXPIRED_EVENT, expired); window.removeEventListener("zhixu:desktop-session-changed", changed);
      window.removeEventListener("storage", storage); window.removeEventListener("focus", focus); document.removeEventListener("visibilitychange", visible);
    };
  }, [loadSession]);

  async function logout() {
    try { await apiFetch("/api/auth/logout", { method: "POST" }); } catch { /* 本地仍然结束会话 */ }
    sessionStorage.removeItem("zhixu-company-id");
    setSession(null); setSelectedCompanyId(0); setShowCompanyCreate(false); setNotice("你已安全退出登录。");
    sessionRequest.current += 1; sessionAbort.current?.abort();
    notifyDesktopSessionChanged();
  }

  function selectCompany(company: MembershipCompany) {
    if (standalone) return;
    sessionStorage.setItem("zhixu-company-id", String(company.id));
    setSelectedCompanyId(company.id);
  }

  function switchCompany() {
    if (standalone) return;
    sessionStorage.removeItem("zhixu-company-id");
    setSelectedCompanyId(0);
  }

  async function companyCreated(companyId: number) {
    const next = await loadSession();
    if (!next?.companies.some(company => company.id === companyId)) throw new Error("公司已创建，但列表刷新失败。请点击“刷新并进入”重试。");
    sessionStorage.setItem("zhixu-company-id", String(companyId));
    setSelectedCompanyId(companyId);
    setShowCompanyCreate(false);
  }

  const boundCompanyId = standalone ? readDesktopWindowContext(desktopSearch)?.companyId : selectedCompanyId;
  const selectedCompany = session?.companies.find(company => company.id === boundCompanyId) ?? null;
  const accessValue = useMemo<AccessContextValue | null>(() => {
    if (!session || !selectedCompany) return null;
    const permissionSet = new Set(selectedCompany.permissions);
    return { user: session.user, company: selectedCompany, roles: session.roles, can: permission => permissionSet.has(permission), canAny: (...permissions) => permissions.some(permission => permissionSet.has(permission)), refreshSession };
  }, [refreshSession, selectedCompany, session]);
  const canReadBackend = Boolean(selectedCompany?.permissions.some(permission => ["reports.read", "customers.read", "orders.read", "reviews.read", "invoices.read"].includes(permission)));

  if (loading) return <div className="auth-loading"><div className="login-brand"><span><Sparkles size={25} /></span><div><strong>智序</strong><small>正在安全连接...</small></div></div><span className="auth-loader" /></div>;
  const bindingProblem = desktopSessionProblem(desktopSearch, typeof window === "undefined" ? "" : window.location.hash, session);
  if (bindingProblem) return <div className="auth-loading" role="alert"><AlertCircle size={30} /><h2>此独立窗口暂不可用</h2><p>{bindingProblem}</p><button className="primary-button" onClick={() => void refreshSession().catch(reason => setNotice(reason instanceof Error ? reason.message : "校验失败"))}>重新校验</button>{notice && <p>{notice}</p>}</div>;
  if (!session && chatWindow) return <div className="auth-loading" role="alert">登录已失效，请从主窗口重新打开内部聊天。</div>;
  if (!session && assistantWindow) return <div className="auth-loading" role="alert">登录已失效，请从主窗口重新打开 AI 助手。</div>;
  if (!session) return <LoginPage notice={notice} onAuthenticated={async () => { await refreshSession(); notifyDesktopSessionChanged(); }} />;
  if (session.user.mustChangePassword) return <ForcedPasswordChange user={session.user} onChanged={refreshSession} onLogout={logout} />;
  const createDialog = showCompanyCreate && session.user.globalRole === "platform_admin" ? <CreateCompanyDialog onClose={() => setShowCompanyCreate(false)} onCreated={companyCreated} /> : null;
  if (session.companies.length === 0) return <><NoCompanyState onExample={session.trialAvailable ? companyCreated : undefined} user={session.user} onLogout={logout} onCreate={() => setShowCompanyCreate(true)} />{createDialog}</>;
  if (!selectedCompany) return <><SecureCompanySelector session={session} onSelect={selectCompany} onLogout={logout} onCreate={() => setShowCompanyCreate(true)} />{createDialog}</>;
  if (chatWindow) return <AccessContext.Provider key={selectedCompany.id + ":" + session.user.id} value={accessValue}><ChatDocument /></AccessContext.Provider>;
  if (assistantWindow) return <AccessContext.Provider key={`${session.user.id}:${selectedCompany.id}`} value={accessValue}><AssistantDocument initialTarget={childTarget} /></AccessContext.Provider>;
  return <AccessContext.Provider key={`${session.user.id}:${selectedCompany.id}`} value={accessValue}><BackendProvider companyId={selectedCompany.id} permissions={selectedCompany.permissions} enabled={canReadBackend}><SecureApplication onSwitchCompany={switchCompany} onLogout={logout} standalone={standalone} /></BackendProvider></AccessContext.Provider>;
}
