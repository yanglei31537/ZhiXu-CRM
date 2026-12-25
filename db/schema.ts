import { sql } from "drizzle-orm";
import {
  boolean,
  bigint,
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  type PgTableExtraConfigValue,
} from "drizzle-orm/pg-core";

const createdAt = () => timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow();

// Assistant state is company/user scoped. Business drafts and approvals belong to
// their domain tables; a conversation never grants authority to execute them.
export const aiConversations = pgTable("ai_conversations", {
  id: text("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  userId: integer("user_id").notNull().references(() => users.id),
  title: text("title").notNull(),
  pendingJson: jsonb("pending_json"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  uniqueIndex("ai_conversations_scope_uidx").on(table.id, table.companyId, table.userId),
  index("ai_conversations_list_idx").on(table.companyId, table.userId, table.updatedAt.desc()),
  foreignKey({ name: "ai_conversations_member_fk", columns: [table.companyId, table.userId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  check("ai_conversations_title_check", sql`char_length(${table.title}) BETWEEN 1 AND 80`),
  check("ai_conversations_pending_check", sql`${table.pendingJson} IS NULL OR jsonb_typeof(${table.pendingJson}) = 'object'`),
]);

export const aiTasks = pgTable("ai_tasks", {
  id: text("id").primaryKey(),
  conversationId: text("conversation_id").notNull(),
  companyId: integer("company_id").notNull(),
  userId: integer("user_id").notNull(),
  requestId: text("request_id").notNull(),
  fingerprint: text("fingerprint").notNull(),
  input: text("input").notNull(),
  module: text("module").notNull().default(""),
  status: text("status").notNull().default("running"),
  resultJson: jsonb("result_json"),
  diagnosticJson: jsonb("diagnostic_json"),
  leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "string" }).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, table => [
  foreignKey({ name: "ai_tasks_conversation_scope_fk", columns: [table.conversationId, table.companyId, table.userId], foreignColumns: [aiConversations.id, aiConversations.companyId, aiConversations.userId] }),
  uniqueIndex("ai_tasks_request_uidx").on(table.conversationId, table.requestId),
  uniqueIndex("ai_tasks_one_running_uidx").on(table.conversationId).where(sql`${table.status} = 'running'`),
  index("ai_tasks_history_idx").on(table.conversationId, table.createdAt, table.id),
  check("ai_tasks_status_check", sql`${table.status} IN ('running','completed','needs_input','unsupported','failed')`),
  check("ai_tasks_input_check", sql`char_length(${table.input}) <= 2000 AND char_length(${table.module}) <= 80`),
  check("ai_tasks_result_check", sql`(${table.status} = 'running' AND ${table.resultJson} IS NULL) OR (${table.status} <> 'running' AND jsonb_typeof(${table.resultJson}) = 'object' AND ${table.resultJson} IS NOT NULL)`),
]);

export const companies = pgTable("companies", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  shortName: text("short_name"),
  taxNumber: text("tax_number").notNull().unique(),
  invoiceAddress: text("invoice_address"),
  bankName: text("bank_name"),
  bankAddress: text("bank_address"),
  bankAccountEncrypted: text("bank_account_encrypted"),
  bankRoutingNumber: text("bank_routing_number"),
  phone: text("phone"),
  status: text("status").notNull().default("active"),
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  check("companies_tax_number_canonical_check", sql`${table.taxNumber} = upper(btrim(${table.taxNumber}))`),
  check("companies_tax_number_format_check", sql`${table.taxNumber} ~ '^[0-9A-Z]{15,20}$'`),
]);

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  username: text("username").notNull().unique(),
  displayName: text("display_name").notNull(),
  email: text("email"),
  phone: text("phone"),
  passwordHash: text("password_hash"),
  mustChangePassword: integer("must_change_password").notNull().default(1),
  temporaryPasswordExpiresAt: timestamp("temporary_password_expires_at", { withTimezone: true, mode: "string" }),
  failedLoginAttempts: integer("failed_login_attempts").notNull().default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true, mode: "string" }),
  passwordChangedAt: timestamp("password_changed_at", { withTimezone: true, mode: "string" }),
  globalRole: text("global_role").notNull().default("user"),
  role: text("role").notNull().default("admin"),
  status: text("status").notNull().default("active"),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true, mode: "string" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("users_username_lower_uidx").on(sql`lower(${table.username})`),
  uniqueIndex("users_email_uidx").on(table.email).where(sql`${table.email} IS NOT NULL AND ${table.email} <> ''`),
  check("users_must_change_password_check", sql`${table.mustChangePassword} IN (0, 1)`),
  check("users_failed_login_attempts_check", sql`${table.failedLoginAttempts} >= 0`),
  check("users_global_role_check", sql`${table.globalRole} IN ('user','platform_admin')`),
]);

const jpegBytes = customType<{ data: Buffer }>({ dataType: () => "bytea" });
export const accountAvatars = pgTable("account_avatars", {
  userId: integer("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  jpeg: jpegBytes("jpeg").notNull(),
  updatedAt: updatedAt(),
}, table => [
  check("account_avatars_size_check", sql`octet_length(${table.jpeg}) BETWEEN 1 AND 262144`),
]);

export const companyMembers = pgTable("company_members", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  userId: integer("user_id").notNull().references(() => users.id),
  role: text("role").notNull().default("admin"),
  accessPolicy: jsonb("access_policy"),
  status: text("status").notNull().default("active"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("company_members_company_user_uidx").on(table.companyId, table.userId),
  index("company_members_user_status_idx").on(table.userId, table.status),
  check("company_members_role_check", sql`${table.role} IN ('owner','admin','maintainer','finance','warehouse','operator','auditor','viewer')`),
  check("company_members_status_check", sql`${table.status} IN ('active','inactive')`),
]);

export const sessions = pgTable("sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
  createdAt: createdAt(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
  ipHash: text("ip_hash"),
  userAgent: text("user_agent"),
}, (table) => [
  index("sessions_user_idx").on(table.userId),
  index("sessions_expires_idx").on(table.expiresAt),
]);

export const systemSettings = pgTable("system_settings", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().unique().references(() => companies.id),
  timezone: text("timezone").notNull().default("Asia/Shanghai"),
  currency: text("currency").notNull().default("CNY"),
  reviewThreshold: doublePrecision("review_threshold").notNull().default(.8),
  // Keep the D1-era 0/1 representation while APIs are migrated incrementally.
  autoCustomerMatch: integer("auto_customer_match").notNull().default(1),
  duplicateOrderCheck: integer("duplicate_order_check").notNull().default(1),
  emailNotifications: integer("email_notifications").notNull().default(0),
  updatedAt: updatedAt(),
}, (table) => [
  check("system_settings_auto_match_check", sql`${table.autoCustomerMatch} IN (0, 1)`),
  check("system_settings_duplicate_check", sql`${table.duplicateOrderCheck} IN (0, 1)`),
  check("system_settings_email_check", sql`${table.emailNotifications} IN (0, 1)`),
]);

export const serviceConfigs = pgTable("service_configs", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  serviceType: text("service_type").notNull().default("vision_ai"),
  name: text("name").notNull(),
  provider: text("provider").notNull().default("custom"),
  protocol: text("protocol").notNull(),
  baseUrl: text("base_url").notNull(),
  model: text("model").notNull().default(""),
  apiKeyEncrypted: text("api_key_encrypted").notNull().default(""),
  enabled: integer("enabled").notNull().default(0),
  timeoutSeconds: integer("timeout_seconds").notNull().default(60),
  maxRetries: integer("max_retries").notNull().default(1),
  status: text("status").notNull().default("inactive"),
  lastTestedAt: timestamp("last_tested_at", { withTimezone: true, mode: "string" }),
  lastTestStatus: text("last_test_status").notNull().default("not_tested"),
  lastTestMessage: text("last_test_message").notNull().default(""),
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  index("service_configs_company_type_idx").on(table.companyId, table.serviceType),
  uniqueIndex("service_configs_company_identity_uidx").on(table.companyId, table.id),
  check("service_configs_type_check", sql`${table.serviceType} IN ('vision_ai')`),
  check("service_configs_provider_check", sql`${table.provider} IN ('openai','alibaba_bailian','volcengine_ark','custom')`),
  check("service_configs_protocol_check", sql`${table.protocol} IN ('multipart_json','openai_compatible')`),
  check("service_configs_enabled_check", sql`${table.enabled} IN (0, 1)`),
]);

export const aiServiceRoutes = pgTable("ai_service_routes", {
  companyId: integer("company_id").primaryKey().references(() => companies.id),
  defaultId: integer("default_id"),
  intakeId: integer("intake_id"),
  assistantId: integer("assistant_id"),
  revision: integer("revision").notNull().default(1),
  updatedAt: updatedAt(),
}, (table) => [
  foreignKey({ name: "ai_routes_default_fk", columns: [table.companyId, table.defaultId], foreignColumns: [serviceConfigs.companyId, serviceConfigs.id] }),
  foreignKey({ name: "ai_routes_intake_fk", columns: [table.companyId, table.intakeId], foreignColumns: [serviceConfigs.companyId, serviceConfigs.id] }),
  foreignKey({ name: "ai_routes_assistant_fk", columns: [table.companyId, table.assistantId], foreignColumns: [serviceConfigs.companyId, serviceConfigs.id] }),
]);

export const businessFieldValues = pgTable("business_field_values", {
  companyId: integer("company_id").notNull().references(() => companies.id),
  entityType: text("entity_type").notNull(),
  recordId: text("record_id").notNull(),
  valuesJson: jsonb("values_json").notNull(),
  updatedAt: updatedAt(),
}, t => [primaryKey({columns:[t.companyId,t.entityType,t.recordId]})]);

export const customFieldDefinitions = pgTable("custom_field_definitions", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  entityType: text("entity_type").notNull(),
  fieldKey: text("field_key").notNull(),
  label: text("label").notNull(),
  dataType: text("data_type").notNull().default("text"),
  required: integer("required").notNull().default(0),
  searchable: integer("searchable").notNull().default(0),
  aiAliasesJson: jsonb("ai_aliases_json").notNull().default(sql`'[]'::jsonb`),
  optionsJson: jsonb("options_json").notNull().default(sql`'[]'::jsonb`),
  validationJson: jsonb("validation_json").notNull().default(sql`'{}'::jsonb`),
  status: text("status").notNull().default("active"),
  sortOrder: integer("sort_order").notNull().default(0),
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("custom_field_definitions_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("custom_field_definitions_company_entity_key_uidx").on(table.companyId, table.entityType, table.fieldKey),
  index("custom_field_definitions_company_entity_status_idx").on(table.companyId, table.entityType, table.status),
  check("custom_field_definitions_entity_type_check", sql`${table.entityType} IN ('customer_group','customer','customer_org_unit','order','order_item','product_category','product_brand','supplier','product','company_department','employee','warehouse','inventory_document','inventory_document_line','warehouse_location','quotation','quotation_item','contact','opportunity','activity','purchase_order','purchase_receipt','production_bom','production_work','transfer','opening','cash_account','settlement_bill','settlement_payment','shipment','reservation','sales_return','purchase_return','invoice_request','migration_project','intake_review')`),
  check("custom_field_definitions_key_check", sql`${table.fieldKey} ~ '^[a-z][a-z0-9_]{0,63}$'`),
  check("custom_field_definitions_data_type_check", sql`${table.dataType} IN ('text','number','date','datetime','boolean','select','multi_select')`),
  check("custom_field_definitions_required_check", sql`${table.required} IN (0, 1)`),
  check("custom_field_definitions_searchable_check", sql`${table.searchable} IN (0, 1)`),
  check("custom_field_definitions_status_check", sql`${table.status} IN ('active','archived')`),
  check("custom_field_definitions_ai_aliases_check", sql`jsonb_typeof(${table.aiAliasesJson}) = 'array'`),
  check("custom_field_definitions_options_check", sql`jsonb_typeof(${table.optionsJson}) = 'array'`),
  check("custom_field_definitions_validation_check", sql`jsonb_typeof(${table.validationJson}) = 'object'`),
  check("custom_field_definitions_revision_check", sql`${table.revision} > 0`),
]);

export const productCategories = pgTable("product_categories", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  parentId: integer("parent_id"),
  code: text("code").notNull(),
  name: text("name").notNull(),
  status: text("status").notNull().default("active"),
  sortOrder: integer("sort_order").notNull().default(0),
  revision: integer("revision").notNull().default(1),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("product_categories_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("product_categories_company_code_uidx").on(table.companyId, sql`upper(btrim(${table.code}))`),
  index("product_categories_parent_idx").on(table.companyId, table.parentId),
  foreignKey({
    name: "product_categories_parent_company_fk",
    columns: [table.parentId, table.companyId],
    foreignColumns: [table.id, table.companyId],
  }),
  check("product_categories_parent_self_check", sql`${table.parentId} IS NULL OR ${table.parentId} <> ${table.id}`),
  check("product_categories_status_check", sql`${table.status} IN ('active','archived')`),
  check("product_categories_revision_check", sql`${table.revision} > 0`),
  check("product_categories_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const productBrands = pgTable("product_brands", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  code: text("code").notNull(),
  name: text("name").notNull(),
  status: text("status").notNull().default("active"),
  revision: integer("revision").notNull().default(1),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("product_brands_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("product_brands_company_code_uidx").on(table.companyId, sql`upper(btrim(${table.code}))`),
  check("product_brands_status_check", sql`${table.status} IN ('active','archived')`),
  check("product_brands_revision_check", sql`${table.revision} > 0`),
  check("product_brands_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const suppliers = pgTable("suppliers", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  code: text("code").notNull(),
  name: text("name").notNull(),
  shortName: text("short_name").notNull().default(""),
  taxNumber: text("tax_number"),
  contactName: text("contact_name"),
  contactPhone: text("contact_phone"),
  address: text("address").notNull().default(""),
  bankName: text("bank_name").notNull().default(""),
  bankAccountEncrypted: text("bank_account_encrypted").notNull().default(""),
  purchasingDepartment: text("purchasing_department").notNull().default(""),
  purchaserName: text("purchaser_name").notNull().default(""),
  settlementMethod: text("settlement_method").notNull().default(""),
  status: text("status").notNull().default("active"),
  revision: integer("revision").notNull().default(1),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("suppliers_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("suppliers_company_code_uidx").on(table.companyId, sql`upper(btrim(${table.code}))`),
  uniqueIndex("suppliers_company_tax_number_uidx").on(table.companyId, table.taxNumber)
    .where(sql`${table.taxNumber} IS NOT NULL AND btrim(${table.taxNumber}) <> ''`),
  check("suppliers_tax_number_check", sql`${table.taxNumber} IS NULL OR btrim(${table.taxNumber}) = '' OR upper(btrim(${table.taxNumber})) ~ '^[0-9A-Z]{15,20}$'`),
  check("suppliers_status_check", sql`${table.status} IN ('active','archived')`),
  check("suppliers_revision_check", sql`${table.revision} > 0`),
  check("suppliers_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const products = pgTable("products", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  categoryId: integer("category_id").references(() => productCategories.id),
  brandId: integer("brand_id").references(() => productBrands.id),
  primarySupplierId: integer("primary_supplier_id").references(() => suppliers.id),
  code: text("code").notNull(),
  name: text("name").notNull(),
  specification: text("specification"),
  model: text("model"),
  barcode: text("barcode"),
  unit: text("unit"),
  taxRate: numeric("tax_rate", { precision: 9, scale: 6, mode: "number" }),
  status: text("status").notNull().default("active"),
  revision: integer("revision").notNull().default(1),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("products_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("products_company_code_uidx").on(table.companyId, sql`upper(btrim(${table.code}))`),
  index("products_company_category_idx").on(table.companyId, table.categoryId),
  index("products_company_brand_idx").on(table.companyId, table.brandId),
  foreignKey({ name: "products_category_company_fk", columns: [table.categoryId, table.companyId], foreignColumns: [productCategories.id, productCategories.companyId] }),
  foreignKey({ name: "products_brand_company_fk", columns: [table.brandId, table.companyId], foreignColumns: [productBrands.id, productBrands.companyId] }),
  foreignKey({ name: "products_supplier_company_fk", columns: [table.primarySupplierId, table.companyId], foreignColumns: [suppliers.id, suppliers.companyId] }),
  check("products_tax_rate_check", sql`${table.taxRate} IS NULL OR (${table.taxRate} >= 0 AND ${table.taxRate} <= 1)`),
  check("products_status_check", sql`${table.status} IN ('active','archived')`),
  check("products_revision_check", sql`${table.revision} > 0`),
  check("products_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const productExternalCodes = pgTable("product_external_codes", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  productId: integer("product_id").notNull().references(() => products.id),
  sourceSystem: text("source_system").notNull(),
  externalCode: text("external_code").notNull(),
  createdAt: createdAt(),
}, (table) => [
  uniqueIndex("product_external_codes_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("product_external_codes_source_code_uidx").on(table.companyId, sql`lower(btrim(${table.sourceSystem}))`, sql`upper(btrim(${table.externalCode}))`),
  index("product_external_codes_product_idx").on(table.companyId, table.productId),
  foreignKey({ name: "product_external_codes_product_company_fk", columns: [table.productId, table.companyId], foreignColumns: [products.id, products.companyId] }),
]);

export const companyDepartments = pgTable("company_departments", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  parentId: integer("parent_id"),
  code: text("code").notNull(),
  name: text("name").notNull(),
  status: text("status").notNull().default("active"),
  sortOrder: integer("sort_order").notNull().default(0),
  revision: integer("revision").notNull().default(1),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("company_departments_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("company_departments_company_code_uidx").on(table.companyId, sql`upper(btrim(${table.code}))`),
  index("company_departments_parent_idx").on(table.companyId, table.parentId),
  foreignKey({
    name: "company_departments_parent_company_fk",
    columns: [table.parentId, table.companyId],
    foreignColumns: [table.id, table.companyId],
  }),
  check("company_departments_parent_self_check", sql`${table.parentId} IS NULL OR ${table.parentId} <> ${table.id}`),
  check("company_departments_status_check", sql`${table.status} IN ('active','archived')`),
  check("company_departments_revision_check", sql`${table.revision} > 0`),
  check("company_departments_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const employees = pgTable("employees", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  userId: integer("user_id").references(() => users.id),
  departmentId: integer("department_id").references(() => companyDepartments.id),
  managerId: integer("manager_id"),
  employeeCode: text("employee_code").notNull(),
  name: text("name").notNull(),
  jobTitle: text("job_title"),
  email: text("email"),
  phone: text("phone"),
  employmentStatus: text("employment_status").notNull().default("active"),
  hireDate: date("hire_date", { mode: "string" }),
  leaveDate: date("leave_date", { mode: "string" }),
  revision: integer("revision").notNull().default(1),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("employees_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("employees_company_code_uidx").on(table.companyId, sql`upper(btrim(${table.employeeCode}))`),
  uniqueIndex("employees_company_user_uidx").on(table.companyId, table.userId).where(sql`${table.userId} IS NOT NULL`),
  index("employees_company_department_idx").on(table.companyId, table.departmentId),
  foreignKey({
    name: "employees_membership_company_fk",
    columns: [table.companyId, table.userId],
    foreignColumns: [companyMembers.companyId, companyMembers.userId],
  }),
  foreignKey({
    name: "employees_department_company_fk",
    columns: [table.departmentId, table.companyId],
    foreignColumns: [companyDepartments.id, companyDepartments.companyId],
  }),
  foreignKey({
    name: "employees_manager_company_fk",
    columns: [table.managerId, table.companyId],
    foreignColumns: [table.id, table.companyId],
  }),
  check("employees_manager_self_check", sql`${table.managerId} IS NULL OR ${table.managerId} <> ${table.id}`),
  check("employees_status_check", sql`${table.employmentStatus} IN ('active','probation','leave','terminated')`),
  check("employees_dates_check", sql`${table.leaveDate} IS NULL OR ${table.hireDate} IS NULL OR ${table.leaveDate} >= ${table.hireDate}`),
  check("employees_revision_check", sql`${table.revision} > 0`),
  check("employees_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const companyCustomRoles = pgTable("company_custom_roles", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  departmentId: integer("department_id").notNull().references(() => companyDepartments.id),
  jobTitle: text("job_title").notNull().default(""),
  permissionsJson: jsonb("permissions_json").notNull(),
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, table => [uniqueIndex("company_custom_roles_company_id_department_id_job_title_key").on(table.companyId, table.departmentId, table.jobTitle),
  foreignKey({ name: "company_custom_roles_department_company_fk", columns: [table.departmentId, table.companyId], foreignColumns: [companyDepartments.id, companyDepartments.companyId] }),
  check("company_custom_roles_values_check", sql`${table.revision}>0 AND char_length(${table.jobTitle})<=100 AND jsonb_typeof(${table.permissionsJson})='array'`)]);

export const employeeAccountInvitations = pgTable("employee_account_invitations", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  employeeId: integer("employee_id").notNull().references(() => employees.id), userId: integer("user_id").notNull().references(() => users.id),
  recipient: text("recipient").notNull(), credentialEncrypted: text("credential_encrypted").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(), status: text("status").notNull().default("pending"),
  messageId: text("message_id"), errorMessage: text("error_message"), createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: createdAt(), attemptedAt: timestamp("attempted_at", { withTimezone: true, mode: "string" }), attemptToken: text("attempt_token"),
}, table => [uniqueIndex("employee_account_invitations_company_id_employee_id_key").on(table.companyId, table.employeeId),
  foreignKey({ name: "employee_account_invitations_employee_company_fk", columns: [table.employeeId, table.companyId], foreignColumns: [employees.id, employees.companyId] }),
  foreignKey({ name: "employee_account_invitations_member_fk", columns: [table.companyId, table.userId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  check("employee_account_invitations_status_check", sql`${table.status} IN ('pending','sending','sent','failed','unknown','expired')`)]);

export const employeePermissionProposals = pgTable("employee_permission_proposals", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  employeeId: integer("employee_id").notNull().references(() => employees.id),
  sourceSystem: text("source_system").notNull().default(""),
  sourceRoleName: text("source_role_name").notNull(),
  proposedRole: text("proposed_role"),
  proposedPermissionsJson: jsonb("proposed_permissions_json").notNull().default(sql`'[]'::jsonb`),
  status: text("status").notNull().default("pending"),
  decisionReason: text("decision_reason"),
  decidedByUserId: integer("decided_by_user_id").references(() => users.id),
  decidedAt: timestamp("decided_at", { withTimezone: true, mode: "string" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("employee_permission_proposals_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("employee_permission_proposals_pending_uidx")
    .on(table.companyId, table.employeeId, sql`lower(btrim(${table.sourceSystem}))`, sql`lower(btrim(${table.sourceRoleName}))`)
    .where(sql`${table.status} = 'pending'`),
  index("employee_permission_proposals_company_status_idx").on(table.companyId, table.status, table.createdAt),
  foreignKey({ name: "employee_permission_proposals_employee_company_fk", columns: [table.employeeId, table.companyId], foreignColumns: [employees.id, employees.companyId] }),
  check("employee_permission_proposals_role_check", sql`${table.proposedRole} IS NULL OR ${table.proposedRole} IN ('finance','warehouse','operator','auditor','viewer')`),
  check("employee_permission_proposals_permissions_check", sql`jsonb_typeof(${table.proposedPermissionsJson}) = 'array'`),
  check("employee_permission_proposals_status_check", sql`${table.status} IN ('pending','approved','rejected')`),
  check("employee_permission_proposals_decision_state_check", sql`(
    ${table.status} = 'pending' AND ${table.decisionReason} IS NULL AND ${table.decidedByUserId} IS NULL AND ${table.decidedAt} IS NULL
  ) OR (
    ${table.status} IN ('approved','rejected') AND char_length(btrim(${table.decisionReason})) BETWEEN 4 AND 500
      AND ${table.decidedByUserId} IS NOT NULL AND ${table.decidedAt} IS NOT NULL
  )`),
]);

export const warehouses = pgTable("warehouses", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  code: text("code").notNull(),
  name: text("name").notNull(),
  warehouseGroup: text("warehouse_group").notNull().default(""),
  warehouseType: text("warehouse_type").notNull().default("general"),
  batchManaged: integer("batch_managed").notNull().default(0),
  address: text("address"),
  shippingWarehouse: integer("shipping_warehouse").notNull().default(0),
  returnsWarehouse: integer("returns_warehouse").notNull().default(0),
  allowNegativeStock: integer("allow_negative_stock").notNull().default(0),
  allowOverShipment: integer("allow_over_shipment").notNull().default(0),
  managerName: text("manager_name").notNull().default(""),
  shippingPriority: integer("shipping_priority").notNull().default(0),
  returnsPriority: integer("returns_priority").notNull().default(0),
  status: text("status").notNull().default("active"),
  revision: integer("revision").notNull().default(1),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("warehouses_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("warehouses_company_code_uidx").on(table.companyId, sql`upper(btrim(${table.code}))`),
  check("warehouses_type_check", sql`${table.warehouseType} IN ('shipping','returns','defective','reserve','general')`),
  check("warehouses_batch_managed_check", sql`${table.batchManaged} IN (0, 1)`),
  check("warehouses_shipping_warehouse_check", sql`${table.shippingWarehouse} IN (0, 1)`),
  check("warehouses_returns_warehouse_check", sql`${table.returnsWarehouse} IN (0, 1)`),
  check("warehouses_allow_negative_stock_check", sql`${table.allowNegativeStock} IN (0, 1)`),
  check("warehouses_allow_over_shipment_check", sql`${table.allowOverShipment} IN (0, 1)`),
  check("warehouses_shipping_priority_check", sql`${table.shippingPriority} >= 0`),
  check("warehouses_returns_priority_check", sql`${table.returnsPriority} >= 0`),
  check("warehouses_status_check", sql`${table.status} IN ('active','archived')`),
  check("warehouses_revision_check", sql`${table.revision} > 0`),
  check("warehouses_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

// Physical position master data. Inventory balances remain warehouse/product/batch facts.
export const warehouseLocations = pgTable("warehouse_locations", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull(), warehouseId: integer("warehouse_id").notNull(), parentId: integer("parent_id"),
  kind: text("kind").notNull(), code: text("code").notNull(), name: text("name").notNull(), status: text("status").notNull().default("active"),
  notes: text("notes").notNull().default(""), sortOrder: integer("sort_order").notNull().default(0), customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  revision: integer("revision").notNull().default(1), createdByUserId: integer("created_by_user_id").notNull(), updatedByUserId: integer("updated_by_user_id").notNull(), createdAt: createdAt(), updatedAt: updatedAt(),
}, table => [
  uniqueIndex("warehouse_locations_id_company_uidx").on(table.id, table.companyId),
  uniqueIndex("warehouse_locations_id_warehouse_company_uidx").on(table.id, table.warehouseId, table.companyId),
  uniqueIndex("warehouse_locations_code_uidx").on(table.companyId, table.warehouseId, sql`upper(btrim(${table.code}))`),
  index("warehouse_locations_list_idx").on(table.companyId, table.warehouseId, table.sortOrder, table.code, table.id),
  index("warehouse_locations_parent_idx").on(table.companyId, table.warehouseId, table.parentId, table.status, table.id),
  foreignKey({ name: "warehouse_locations_company_id_fkey", columns: [table.companyId], foreignColumns: [companies.id] }),
  foreignKey({ name: "warehouse_locations_created_by_user_id_fkey", columns: [table.createdByUserId], foreignColumns: [users.id] }),
  foreignKey({ name: "warehouse_locations_updated_by_user_id_fkey", columns: [table.updatedByUserId], foreignColumns: [users.id] }),
  foreignKey({ name: "warehouse_locations_warehouse_fk", columns: [table.warehouseId, table.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
  foreignKey({ name: "warehouse_locations_created_member_fk", columns: [table.companyId, table.createdByUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  foreignKey({ name: "warehouse_locations_updated_member_fk", columns: [table.companyId, table.updatedByUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  foreignKey({ name: "warehouse_locations_parent_fk", columns: [table.parentId, table.warehouseId, table.companyId], foreignColumns: [table.id, table.warehouseId, table.companyId] }),
  check("warehouse_locations_kind_check", sql`${table.kind} IN('zone','rack','bin')`),
  check("warehouse_locations_status_check", sql`${table.status} IN('active','archived')`),
  check("warehouse_locations_values_check", sql`${table.revision}>0 AND ${table.sortOrder} BETWEEN 0 AND 1000000 AND ${table.code}~'^[A-Z0-9][A-Z0-9._-]{0,59}$'
    AND char_length(btrim(${table.name})) BETWEEN 1 AND 120 AND ${table.name}=btrim(${table.name}) AND ${table.name}!~'[[:cntrl:]]' AND char_length(${table.notes})<=1000 AND jsonb_typeof(${table.customValues})='object'`),
  check("warehouse_locations_parent_shape_check", sql`(${table.kind}='zone' AND ${table.parentId} IS NULL) OR(${table.kind}='rack' AND ${table.parentId} IS NOT NULL) OR ${table.kind}='bin'`),
]);

export const warehouseLocationVersions = pgTable("warehouse_location_versions", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull(), locationId: integer("location_id").notNull(), revision: integer("revision").notNull(),
  action: text("action").notNull(), reason: text("reason").notNull(), actorUserId: integer("actor_user_id").notNull(), requestId: text("request_id").notNull(), snapshotJson: jsonb("snapshot_json").notNull(),
  createdAt: createdAt(), creationTransactionId: bigint("creation_transaction_id", { mode: "bigint" }).notNull().default(sql`txid_current()`),
}, (table): PgTableExtraConfigValue[] => [
  uniqueIndex("warehouse_location_versions_revision_uidx").on(table.locationId, table.companyId, table.revision),
  uniqueIndex("warehouse_location_versions_request_uidx").on(table.companyId, table.requestId),
  foreignKey({ name: "warehouse_location_versions_company_id_fkey", columns: [table.companyId], foreignColumns: [companies.id] }),
  foreignKey({ name: "warehouse_location_versions_actor_user_id_fkey", columns: [table.actorUserId], foreignColumns: [users.id] }),
  foreignKey({ name: "warehouse_location_versions_location_fk", columns: [table.locationId, table.companyId], foreignColumns: [warehouseLocations.id, warehouseLocations.companyId] }),
  foreignKey({ name: "warehouse_location_versions_member_fk", columns: [table.companyId, table.actorUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  // Circular receipt/version references are DEFERRABLE in reviewed migration SQL.
  foreignKey({ name: "warehouse_location_versions_request_fk", columns: [table.companyId, table.requestId], foreignColumns: [warehouseLocationRequests.companyId, warehouseLocationRequests.requestId] }),
  check("warehouse_location_versions_values_check", sql`(${table.revision}>0 AND ${table.action} IN('create','update','archive','restore') AND char_length(btrim(${table.reason})) BETWEEN 4 AND 500
    AND ${table.requestId}~'^[A-Za-z0-9_-]{8,100}$' AND jsonb_typeof(${table.snapshotJson})='object' AND ${table.snapshotJson}->>'id'=${table.locationId}::text
    AND ${table.snapshotJson}->>'companyId'=${table.companyId}::text AND ${table.snapshotJson}->>'revision'=${table.revision}::text) IS TRUE`),
]);

export const warehouseLocationRequests = pgTable("warehouse_location_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull(), actorUserId: integer("actor_user_id").notNull(), requestId: text("request_id").notNull(),
  requestHash: text("request_hash").notNull(), action: text("action").notNull(), locationId: integer("location_id").notNull(), revision: integer("revision").notNull(), responseJson: jsonb("response_json").notNull(),
  createdAt: createdAt(), creationTransactionId: bigint("creation_transaction_id", { mode: "bigint" }).notNull().default(sql`txid_current()`),
}, (table): PgTableExtraConfigValue[] => [
  uniqueIndex("warehouse_location_requests_scope_uidx").on(table.companyId, table.requestId),
  foreignKey({ name: "warehouse_location_requests_company_id_fkey", columns: [table.companyId], foreignColumns: [companies.id] }),
  foreignKey({ name: "warehouse_location_requests_actor_user_id_fkey", columns: [table.actorUserId], foreignColumns: [users.id] }),
  foreignKey({ name: "warehouse_location_requests_location_fk", columns: [table.locationId, table.companyId], foreignColumns: [warehouseLocations.id, warehouseLocations.companyId] }),
  foreignKey({ name: "warehouse_location_requests_member_fk", columns: [table.companyId, table.actorUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  foreignKey({ name: "warehouse_location_requests_version_fk", columns: [table.locationId, table.companyId, table.revision], foreignColumns: [warehouseLocationVersions.locationId, warehouseLocationVersions.companyId, warehouseLocationVersions.revision] }),
  check("warehouse_location_requests_values_check", sql`(${table.revision}>0 AND ${table.action} IN('create','update','archive','restore') AND ${table.requestId}~'^[A-Za-z0-9_-]{8,100}$'
    AND ${table.requestHash}~'^[a-f0-9]{64}$' AND jsonb_typeof(${table.responseJson})='object' AND ${table.responseJson}->>'companyId'=${table.companyId}::text
    AND ${table.responseJson}->>'actorUserId'=${table.actorUserId}::text AND ${table.responseJson}->>'requestId'=${table.requestId} AND ${table.responseJson}->>'action'=${table.action}
    AND ${table.responseJson}->'replayed'='false'::jsonb AND ${table.responseJson}->'location'->>'id'=${table.locationId}::text AND ${table.responseJson}->'location'->>'revision'=${table.revision}::text) IS TRUE`),
]);

export const inventoryDocuments = pgTable("inventory_documents", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  documentNumber: text("document_number").notNull(),
  documentType: text("document_type").notNull(),
  businessDate: date("business_date", { mode: "string" }).notNull(),
  warehouseId: integer("warehouse_id").notNull().references(() => warehouses.id),
  targetWarehouseId: integer("target_warehouse_id").references(() => warehouses.id),
  status: text("status").notNull().default("draft"),
  referenceEntityType: text("reference_entity_type"),
  referenceEntityId: text("reference_entity_id"),
  reason: text("reason"),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id),
  approvedByUserId: integer("approved_by_user_id").references(() => users.id),
  approvedAt: timestamp("approved_at", { withTimezone: true, mode: "string" }),
  revision: integer("revision").notNull().default(1),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("inventory_documents_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("inventory_documents_company_number_uidx").on(table.companyId, table.documentNumber),
  index("inventory_documents_company_date_status_idx").on(table.companyId, table.businessDate, table.status),
  foreignKey({ name: "inventory_documents_warehouse_company_fk", columns: [table.warehouseId, table.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
  foreignKey({ name: "inventory_documents_target_warehouse_company_fk", columns: [table.targetWarehouseId, table.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
  check("inventory_documents_type_check", sql`${table.documentType} IN ('opening','purchase_receipt','sales_issue','purchase_return','sales_return','transfer','adjustment','reversal','production_issue','production_receipt','production_material_return')`),
  check("inventory_documents_status_check", sql`${table.status} IN ('draft','posted','cancelled')`),
  check("inventory_documents_transfer_check", sql`(
    ${table.documentType} = 'transfer' AND ${table.targetWarehouseId} IS NOT NULL AND ${table.targetWarehouseId} <> ${table.warehouseId}
  ) OR (
    ${table.documentType} <> 'transfer' AND ${table.targetWarehouseId} IS NULL
  )`),
  check("inventory_documents_approval_state_check", sql`(
    ${table.status} = 'posted' AND ${table.approvedByUserId} IS NOT NULL AND ${table.approvedAt} IS NOT NULL
  ) OR (
    ${table.status} <> 'posted'
  )`),
  check("inventory_documents_revision_check", sql`${table.revision} > 0`),
  check("inventory_documents_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const inventoryAdjustmentRequests = pgTable("inventory_adjustment_requests", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  requestId: text("request_id").notNull(),
  requestHash: text("request_hash").notNull(),
  documentId: integer("document_id").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id),
  responseJson: jsonb("response_json").notNull(),
  createdAt: createdAt(),
}, t => [
  uniqueIndex("inventory_adjustment_requests_scope_uidx").on(t.companyId, t.requestId),
  uniqueIndex("inventory_adjustment_requests_document_uidx").on(t.documentId),
  foreignKey({ name: "inventory_adjustment_requests_document_company_fk", columns: [t.documentId, t.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }),
  check("inventory_adjustment_requests_key_check", sql`${t.requestId} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$'`),
  check("inventory_adjustment_requests_hash_check", sql`${t.requestHash} ~ '^[a-f0-9]{64}$'`),
  check("inventory_adjustment_requests_response_check", sql`jsonb_typeof(${t.responseJson})='object'`),
]);

export const inventoryDocumentLines = pgTable("inventory_document_lines", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  documentId: integer("document_id").notNull().references(() => inventoryDocuments.id),
  productId: integer("product_id").notNull().references(() => products.id),
  lineNumber: integer("line_number").notNull(),
  quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(),
  unitCost: numeric("unit_cost", { precision: 20, scale: 6 }).notNull().default("0"),
  batchNumber: text("batch_number"),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("inventory_document_lines_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("inventory_document_lines_identity_document_company_uidx").on(table.id, table.documentId, table.companyId),
  uniqueIndex("inventory_document_lines_source_product_uidx").on(table.id, table.documentId, table.companyId, table.productId),
  uniqueIndex("inventory_document_lines_document_line_uidx").on(table.documentId, table.lineNumber),
  index("inventory_document_lines_company_product_idx").on(table.companyId, table.productId),
  foreignKey({ name: "inventory_document_lines_document_company_fk", columns: [table.documentId, table.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }),
  foreignKey({ name: "inventory_document_lines_product_company_fk", columns: [table.productId, table.companyId], foreignColumns: [products.id, products.companyId] }),
  check("inventory_document_lines_line_number_check", sql`${table.lineNumber} > 0`),
  check("inventory_document_lines_quantity_check", sql`${table.quantity} > 0`),
  check("inventory_document_lines_unit_cost_check", sql`${table.unitCost} >= 0`),
  check("inventory_document_lines_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const inventoryMovements = pgTable("inventory_movements", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  documentId: integer("document_id").notNull().references(() => inventoryDocuments.id),
  documentLineId: integer("document_line_id").notNull().references(() => inventoryDocumentLines.id),
  warehouseId: integer("warehouse_id").notNull().references(() => warehouses.id),
  productId: integer("product_id").notNull().references(() => products.id),
  movementType: text("movement_type").notNull(),
  businessDate: date("business_date", { mode: "string" }).notNull(),
  quantityDelta: numeric("quantity_delta", { precision: 20, scale: 6 }).notNull(),
  unitCost: numeric("unit_cost", { precision: 20, scale: 6 }).notNull().default("0"),
  batchNumber: text("batch_number").notNull().default(""),
  reversalOfId: integer("reversal_of_id"),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id),
  createdAt: createdAt(),
}, (table) => [
  uniqueIndex("inventory_movements_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("inventory_movements_reversal_uidx").on(table.reversalOfId).where(sql`${table.reversalOfId} IS NOT NULL`),
  index("inventory_movements_balance_idx").on(table.companyId, table.warehouseId, table.productId, table.batchNumber, table.businessDate),
  index("inventory_movements_document_idx").on(table.companyId, table.documentId, table.documentLineId),
  foreignKey({ name: "inventory_movements_document_company_fk", columns: [table.documentId, table.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }),
  foreignKey({ name: "inventory_movements_line_document_company_fk", columns: [table.documentLineId, table.documentId, table.companyId], foreignColumns: [inventoryDocumentLines.id, inventoryDocumentLines.documentId, inventoryDocumentLines.companyId] }),
  foreignKey({ name: "inventory_movements_warehouse_company_fk", columns: [table.warehouseId, table.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
  foreignKey({ name: "inventory_movements_product_company_fk", columns: [table.productId, table.companyId], foreignColumns: [products.id, products.companyId] }),
  foreignKey({ name: "inventory_movements_reversal_company_fk", columns: [table.reversalOfId, table.companyId], foreignColumns: [table.id, table.companyId] }),
  check("inventory_movements_type_check", sql`${table.movementType} IN ('opening','purchase_in','sales_out','purchase_return','sales_return','transfer_in','transfer_out','adjustment','reversal','production_out','production_in','production_material_return')`),
  check("inventory_movements_quantity_check", sql`${table.quantityDelta} <> 0`),
  check("inventory_movements_direction_check", sql`(
    ${table.movementType} IN ('opening','purchase_in','sales_return','transfer_in','production_in','production_material_return') AND ${table.quantityDelta} > 0
  ) OR (
    ${table.movementType} IN ('sales_out','purchase_return','transfer_out','production_out') AND ${table.quantityDelta} < 0
  ) OR (
    ${table.movementType} IN ('adjustment','reversal') AND ${table.quantityDelta} <> 0
  )`),
  check("inventory_movements_unit_cost_check", sql`${table.unitCost} >= 0`),
  check("inventory_movements_reversal_self_check", sql`${table.reversalOfId} IS NULL OR ${table.reversalOfId} <> ${table.id}`),
]);

export const inventoryBalances = pgTable("inventory_balances", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  warehouseId: integer("warehouse_id").notNull().references(() => warehouses.id),
  productId: integer("product_id").notNull().references(() => products.id),
  batchNumber: text("batch_number").notNull().default(""),
  quantityOnHand: numeric("quantity_on_hand", { precision: 20, scale: 6 }).notNull().default("0"),
  quantityReserved: numeric("quantity_reserved", { precision: 20, scale: 6 }).notNull().default("0"),
  averageCost: numeric("average_cost", { precision: 20, scale: 6 }).notNull().default("0"),
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("inventory_balances_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("inventory_balances_scope_uidx").on(table.companyId, table.warehouseId, table.productId, table.batchNumber),
  foreignKey({ name: "inventory_balances_warehouse_company_fk", columns: [table.warehouseId, table.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
  foreignKey({ name: "inventory_balances_product_company_fk", columns: [table.productId, table.companyId], foreignColumns: [products.id, products.companyId] }),
  check("inventory_balances_reserved_check", sql`${table.quantityReserved} >= 0`),
  check("inventory_balances_average_cost_check", sql`${table.averageCost} >= 0`),
  check("inventory_balances_revision_check", sql`${table.revision} > 0`),
]);

export const inventoryOpenings = pgTable("inventory_openings", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), openingNumber: text("opening_number").notNull(),
  warehouseId: integer("warehouse_id").notNull(), warehouseCode: text("warehouse_code").notNull(), warehouseName: text("warehouse_name").notNull(), batchManaged: integer("batch_managed").notNull(),
  cutoffDate: date("cutoff_date", { mode: "string" }).notNull(), costBasis: text("cost_basis").notNull(), reason: text("reason").notNull(), status: text("status").notNull().default("draft"), revision: integer("revision").notNull().default(1),
  sourceProjectId: text("source_project_id"), sourceProjectRevision: integer("source_project_revision"), correctsOpeningId: integer("corrects_opening_id"), documentId: integer("document_id"), reversalDocumentId: integer("reversal_document_id"),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(), approvedByUserId: integer("approved_by_user_id").references(() => users.id), approvedAt: timestamp("approved_at", { withTimezone: true, mode: "string" }),
  cancelReason: text("cancel_reason"), reverseReason: text("reverse_reason"), reversedByUserId: integer("reversed_by_user_id").references(() => users.id), reversedAt: timestamp("reversed_at", { withTimezone: true, mode: "string" }), updatedAt: updatedAt(),
}, t => [
  uniqueIndex("inventory_openings_id_company_id_key").on(t.id, t.companyId), uniqueIndex("inventory_openings_company_id_opening_number_key").on(t.companyId, t.openingNumber), uniqueIndex("inventory_openings_document_id_key").on(t.documentId), uniqueIndex("inventory_openings_reversal_document_id_key").on(t.reversalDocumentId),
  uniqueIndex("inventory_openings_active_warehouse_uidx").on(t.companyId, t.warehouseId).where(sql`${t.status}='approved'`), uniqueIndex("inventory_openings_active_correction_uidx").on(t.correctsOpeningId).where(sql`${t.correctsOpeningId} IS NOT NULL AND ${t.status}<>'cancelled'`),
  index("inventory_openings_company_date_idx").on(t.companyId, t.cutoffDate.desc(), t.id.desc()), index("inventory_openings_warehouse_cutoff_idx").on(t.companyId, t.warehouseId, t.cutoffDate).where(sql`${t.status} IN('approved','reversed')`),
  foreignKey({ columns: [t.warehouseId, t.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }), foreignKey({ columns: [t.sourceProjectId, t.companyId], foreignColumns: [migrationProjects.id, migrationProjects.companyId] }),
  foreignKey({ columns: [t.correctsOpeningId, t.companyId], foreignColumns: [t.id, t.companyId] }), foreignKey({ columns: [t.documentId, t.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }), foreignKey({ columns: [t.reversalDocumentId, t.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }),
  check("inventory_openings_batch_managed_check", sql`${t.batchManaged} IN(0,1)`), check("inventory_openings_cost_basis_check", sql`${t.costBasis}='book_cost'`), check("inventory_openings_reason_check", sql`char_length(btrim(${t.reason})) BETWEEN 4 AND 500`), check("inventory_openings_status_check", sql`${t.status} IN('draft','approved','cancelled','reversed')`), check("inventory_openings_revision_check", sql`${t.revision}>0`),
  check("inventory_openings_source_check", sql`(${t.sourceProjectId} IS NULL AND ${t.sourceProjectRevision} IS NULL) OR (${t.sourceProjectId} IS NOT NULL AND ${t.sourceProjectRevision}>0)`), check("inventory_openings_correction_check", sql`${t.correctsOpeningId} IS NULL OR ${t.correctsOpeningId}<>${t.id}`),
  check("inventory_openings_approval_check", sql`(${t.status} IN('draft','cancelled') AND ${t.documentId} IS NULL AND ${t.approvedAt} IS NULL AND ${t.approvedByUserId} IS NULL) OR (${t.status} IN('approved','reversed') AND ${t.documentId} IS NOT NULL AND ${t.approvedAt} IS NOT NULL AND ${t.approvedByUserId} IS NOT NULL)`),
  check("inventory_openings_reverse_check", sql`(${t.status}='reversed' AND ${t.reversalDocumentId} IS NOT NULL AND ${t.reversedByUserId} IS NOT NULL AND ${t.reversedAt} IS NOT NULL AND char_length(btrim(${t.reverseReason}))>=4) OR (${t.status}<>'reversed' AND ${t.reversalDocumentId} IS NULL AND ${t.reversedByUserId} IS NULL AND ${t.reversedAt} IS NULL AND ${t.reverseReason} IS NULL)`),
  check("inventory_openings_cancel_check", sql`(${t.status}='cancelled' AND char_length(btrim(${t.cancelReason}))>=4) OR (${t.status}<>'cancelled' AND ${t.cancelReason} IS NULL)`),
]);
export const inventoryOpeningLines = pgTable("inventory_opening_lines", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), openingId: integer("opening_id").notNull(), lineNumber: integer("line_number").notNull(),
  productId: integer("product_id").notNull(), productCode: text("product_code").notNull(), productName: text("product_name").notNull(), unit: text("unit").notNull(),
  quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(), unitCost: numeric("unit_cost", { precision: 20, scale: 6 }).notNull(), sourceAmount: numeric("source_amount", { precision: 30, scale: 2 }).notNull(),
  batchNumber: text("batch_number").notNull().default(""), zeroCostReason: text("zero_cost_reason").notNull().default(""), sourceProjectId: text("source_project_id"), sourceRecordId: integer("source_record_id"), sourceRecordRevision: integer("source_record_revision"), sourceSnapshotHash: text("source_snapshot_hash"), documentLineId: integer("document_line_id"), createdAt: createdAt(),
}, t => [
  uniqueIndex("inventory_opening_lines_id_company_id_key").on(t.id, t.companyId), uniqueIndex("inventory_opening_lines_opening_id_line_number_key").on(t.openingId, t.lineNumber), uniqueIndex("inventory_opening_lines_opening_id_product_id_batch_number_key").on(t.openingId, t.productId, t.batchNumber), uniqueIndex("inventory_opening_lines_document_line_id_key").on(t.documentLineId), index("inventory_opening_lines_source_idx").on(t.companyId, t.sourceRecordId),
  foreignKey({ columns: [t.openingId, t.companyId], foreignColumns: [inventoryOpenings.id, inventoryOpenings.companyId] }), foreignKey({ columns: [t.productId, t.companyId], foreignColumns: [products.id, products.companyId] }), foreignKey({ columns: [t.sourceRecordId, t.sourceProjectId, t.companyId], foreignColumns: [migrationRecords.id, migrationRecords.projectId, migrationRecords.companyId] }), foreignKey({ columns: [t.documentLineId, t.companyId], foreignColumns: [inventoryDocumentLines.id, inventoryDocumentLines.companyId] }),
  check("inventory_opening_lines_line_number_check", sql`${t.lineNumber}>0`), check("inventory_opening_lines_unit_check", sql`char_length(btrim(${t.unit}))>0`), check("inventory_opening_lines_quantity_check", sql`${t.quantity}>=0`), check("inventory_opening_lines_unit_cost_check", sql`${t.unitCost}>=0`), check("inventory_opening_lines_source_amount_check", sql`${t.sourceAmount}>=0`),
  check("inventory_opening_lines_amount_check", sql`${t.sourceAmount}=round(${t.quantity}*${t.unitCost},2)`), check("inventory_opening_lines_zero_cost_check", sql`${t.quantity}=0 OR ${t.unitCost}>0 OR char_length(btrim(${t.zeroCostReason}))>=4`),
  check("inventory_opening_lines_source_check", sql`(${t.sourceRecordId} IS NULL AND ${t.sourceProjectId} IS NULL AND ${t.sourceRecordRevision} IS NULL AND ${t.sourceSnapshotHash} IS NULL) OR (${t.sourceRecordId} IS NOT NULL AND ${t.sourceProjectId} IS NOT NULL AND ${t.sourceRecordRevision}>0 AND ${t.sourceSnapshotHash} ~ '^[0-9a-f]{64}$')`),
]);
export const inventoryOpeningRequests = pgTable("inventory_opening_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(), action: text("action").notNull(), openingId: integer("opening_id").notNull(), actorUserId: integer("actor_user_id").notNull().references(() => users.id), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("inventory_opening_requests_company_id_request_id_key").on(t.companyId, t.requestId), foreignKey({ columns: [t.openingId, t.companyId], foreignColumns: [inventoryOpenings.id, inventoryOpenings.companyId] }),
  check("inventory_opening_requests_request_id_check", sql`char_length(${t.requestId}) BETWEEN 8 AND 120`), check("inventory_opening_requests_request_hash_check", sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`), check("inventory_opening_requests_action_check", sql`${t.action} IN('create','create_from_migration','approve','cancel','reverse')`), check("inventory_opening_requests_response_json_check", sql`jsonb_typeof(${t.responseJson})='object'`),
]);

export const inventoryTransfers = pgTable("inventory_transfers", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  documentId: integer("document_id").notNull(), reversalDocumentId: integer("reversal_document_id"),
  reversalReason: text("reversal_reason"), cancelReason: text("cancel_reason"), createdAt: createdAt(),
}, t => [
  uniqueIndex("inventory_transfers_identity_company_uidx").on(t.id, t.companyId),
  uniqueIndex("inventory_transfers_document_uidx").on(t.documentId),
  uniqueIndex("inventory_transfers_reversal_uidx").on(t.reversalDocumentId),
  foreignKey({ name: "inventory_transfers_document_fk", columns: [t.documentId, t.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }),
  foreignKey({ name: "inventory_transfers_reversal_fk", columns: [t.reversalDocumentId, t.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }),
  check("inventory_transfers_reversal_check", sql`(${t.reversalDocumentId} IS NULL AND ${t.reversalReason} IS NULL) OR (${t.reversalDocumentId} IS NOT NULL AND char_length(${t.reversalReason})>=4)`),
]);
export const inventoryTransferLines = pgTable("inventory_transfer_lines", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), transferId: integer("transfer_id").notNull(),
  documentLineId: integer("document_line_id").notNull(), productId: integer("product_id").notNull(), productCode: text("product_code").notNull(), productName: text("product_name").notNull(), unit: text("unit").notNull(),
  sourceBatchNumber: text("source_batch_number").notNull().default(""), targetBatchNumber: text("target_batch_number").notNull().default(""),
  sourceMovementId: integer("source_movement_id"), targetMovementId: integer("target_movement_id"),
  sourceQuantityBefore: numeric("source_quantity_before", { precision: 20, scale: 6 }), targetQuantityBefore: numeric("target_quantity_before", { precision: 20, scale: 6 }),
  sourceCostBefore: numeric("source_cost_before", { precision: 20, scale: 6 }), targetCostBefore: numeric("target_cost_before", { precision: 20, scale: 6 }),
  targetCostAfter: numeric("target_cost_after", { precision: 20, scale: 6 }), valuationRoundingDifference: numeric("valuation_rounding_difference", { precision: 42, scale: 12 }),
  createdAt: createdAt(),
}, t => [
  uniqueIndex("inventory_transfer_lines_document_uidx").on(t.documentLineId),
  uniqueIndex("inventory_transfer_lines_source_movement_uidx").on(t.sourceMovementId), uniqueIndex("inventory_transfer_lines_target_movement_uidx").on(t.targetMovementId),
  foreignKey({ name: "inventory_transfer_lines_parent_fk", columns: [t.transferId,t.companyId], foreignColumns: [inventoryTransfers.id,inventoryTransfers.companyId] }),
  foreignKey({ name: "inventory_transfer_lines_document_fk", columns: [t.documentLineId,t.companyId], foreignColumns: [inventoryDocumentLines.id,inventoryDocumentLines.companyId] }),
  foreignKey({ name: "inventory_transfer_lines_product_fk", columns: [t.productId,t.companyId], foreignColumns: [products.id,products.companyId] }),
  foreignKey({ name: "inventory_transfer_lines_out_fk", columns: [t.sourceMovementId,t.companyId], foreignColumns: [inventoryMovements.id,inventoryMovements.companyId] }),
  foreignKey({ name: "inventory_transfer_lines_in_fk", columns: [t.targetMovementId,t.companyId], foreignColumns: [inventoryMovements.id,inventoryMovements.companyId] }),
  check("inventory_transfer_lines_unit_check", sql`char_length(btrim(${t.unit}))>0`),
]);
export const inventoryTransferRequests = pgTable("inventory_transfer_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), requestId: text("request_id").notNull(),
  requestHash: text("request_hash").notNull(), actorUserId: integer("actor_user_id").notNull().references(() => users.id), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, t => [uniqueIndex("inventory_transfer_requests_company_uidx").on(t.companyId,t.requestId)]);

// Purchase amounts describe procurement statistics, not an accounts-payable ledger.
export const purchaseOrders = pgTable("purchase_orders", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  orderNumber: text("order_number").notNull(),
  supplierId: integer("supplier_id").notNull(),
  warehouseId: integer("warehouse_id").notNull(),
  orderDate: date("order_date", { mode: "string" }).notNull(),
  expectedDate: date("expected_date", { mode: "string" }),
  status: text("status").notNull().default("draft"),
  notes: text("notes").notNull().default(""),
  cancelReason: text("cancel_reason"),
  revision: integer("revision").notNull().default(1),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id),
  approvedByUserId: integer("approved_by_user_id").references(() => users.id),
  approvedAt: timestamp("approved_at", { withTimezone: true, mode: "string" }),
  closeReason: text("close_reason"), closedByUserId: integer("closed_by_user_id").references(() => users.id),
  closedAt: timestamp("closed_at", { withTimezone: true, mode: "string" }),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, table => [
  uniqueIndex("purchase_orders_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("purchase_orders_company_number_uidx").on(table.companyId, table.orderNumber),
  index("purchase_orders_company_date_status_idx").on(table.companyId, table.orderDate, table.status),
  foreignKey({ name: "purchase_orders_supplier_company_fk", columns: [table.supplierId, table.companyId], foreignColumns: [suppliers.id, suppliers.companyId] }),
  foreignKey({ name: "purchase_orders_warehouse_company_fk", columns: [table.warehouseId, table.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
  check("purchase_orders_status_check", sql`${table.status} IN ('draft','approved','partial_received','received','cancelled','closed')`),
  check("purchase_orders_close_check", sql`(${table.status}='closed' AND ${table.closedByUserId} IS NOT NULL AND ${table.closedAt} IS NOT NULL AND ${table.closeReason} IS NOT NULL AND char_length(btrim(${table.closeReason})) BETWEEN 4 AND 500 AND ${table.approvedByUserId} IS NOT NULL AND ${table.approvedAt} IS NOT NULL) OR (${table.status}<>'closed' AND ${table.closedByUserId} IS NULL AND ${table.closedAt} IS NULL AND ${table.closeReason} IS NULL)`),
  check("purchase_orders_revision_check", sql`${table.revision}>0`),
  check("purchase_orders_expected_date_check", sql`${table.expectedDate} IS NULL OR ${table.expectedDate}>=${table.orderDate}`),
  check("purchase_orders_approval_check", sql`${table.status} NOT IN ('approved','partial_received','received') OR (${table.approvedByUserId} IS NOT NULL AND ${table.approvedAt} IS NOT NULL)`),
  check("purchase_orders_cancel_check", sql`${table.status}<>'cancelled' OR (${table.cancelReason} IS NOT NULL AND char_length(btrim(${table.cancelReason})) BETWEEN 4 AND 500)`),
]);

export const purchaseOrderLines = pgTable("purchase_order_lines", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  purchaseOrderId: integer("purchase_order_id").notNull(), productId: integer("product_id").notNull(),
  lineNumber: integer("line_number").notNull(), productCode: text("product_code").notNull(), productName: text("product_name").notNull(),
  unit: text("unit").notNull().default(""),
  quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(),
  receivedQuantity: numeric("received_quantity", { precision: 20, scale: 6 }).notNull().default("0"),
  closedQuantity: numeric("closed_quantity", { precision: 20, scale: 6 }).notNull().default("0"),
  unitPrice: numeric("unit_price", { precision: 20, scale: 6 }).notNull(),
  taxRate: numeric("tax_rate", { precision: 9, scale: 6 }).notNull(),
  amountExcludingTax: numeric("amount_excluding_tax", { precision: 30, scale: 2 }).notNull(),
  taxAmount: numeric("tax_amount", { precision: 30, scale: 2 }).notNull(),
  amountIncludingTax: numeric("amount_including_tax", { precision: 30, scale: 2 }).notNull(),
  notes: text("notes").notNull().default(""), createdAt: createdAt(), updatedAt: updatedAt(),
}, table => [
  uniqueIndex("purchase_order_lines_source_uidx").on(table.id, table.purchaseOrderId, table.companyId, table.productId),
  uniqueIndex("purchase_order_lines_order_number_uidx").on(table.purchaseOrderId, table.lineNumber),
  index("purchase_order_lines_company_product_idx").on(table.companyId, table.productId),
  foreignKey({ name: "purchase_order_lines_order_company_fk", columns: [table.purchaseOrderId, table.companyId], foreignColumns: [purchaseOrders.id, purchaseOrders.companyId] }),
  foreignKey({ name: "purchase_order_lines_product_company_fk", columns: [table.productId, table.companyId], foreignColumns: [products.id, products.companyId] }),
  check("purchase_order_lines_number_check", sql`${table.lineNumber}>0`),
  check("purchase_order_lines_quantity_check", sql`${table.quantity}>0 AND ${table.receivedQuantity}>=0 AND ${table.receivedQuantity}<=${table.quantity}`),
  check("purchase_order_lines_closed_quantity_check", sql`${table.closedQuantity}>=0 AND ${table.receivedQuantity}+${table.closedQuantity}<=${table.quantity}`),
  check("purchase_order_lines_price_check", sql`${table.unitPrice}>=0 AND ${table.taxRate}>=0 AND ${table.taxRate}<=1`),
  check("purchase_order_lines_amount_check", sql`${table.amountExcludingTax}=round(${table.quantity}*${table.unitPrice},2) AND ${table.taxAmount}=round(${table.amountExcludingTax}*${table.taxRate},2) AND ${table.amountIncludingTax}=${table.amountExcludingTax}+${table.taxAmount}`),
]);

export const purchaseReceipts = pgTable("purchase_receipts", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  purchaseOrderId: integer("purchase_order_id").notNull(), inventoryDocumentId: integer("inventory_document_id").notNull(),
  businessDate: date("business_date", { mode: "string" }).notNull(), notes: text("notes").notNull().default(""),
  creationTransactionId: bigint("creation_transaction_id", { mode: "bigint" }).notNull().default(sql`txid_current()`),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, table => [
  uniqueIndex("purchase_receipts_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("purchase_receipts_order_company_uidx").on(table.id, table.purchaseOrderId, table.companyId),
  uniqueIndex("purchase_receipts_document_uidx").on(table.inventoryDocumentId),
  uniqueIndex("purchase_receipts_source_uidx").on(table.id, table.purchaseOrderId, table.inventoryDocumentId, table.companyId),
  index("purchase_receipts_order_idx").on(table.companyId, table.purchaseOrderId, table.businessDate),
  foreignKey({ name: "purchase_receipts_order_company_fk", columns: [table.purchaseOrderId, table.companyId], foreignColumns: [purchaseOrders.id, purchaseOrders.companyId] }),
  foreignKey({ name: "purchase_receipts_inventory_company_fk", columns: [table.inventoryDocumentId, table.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }),
]);

export const purchaseReceiptLines = pgTable("purchase_receipt_lines", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  receiptId: integer("receipt_id").notNull(), purchaseOrderId: integer("purchase_order_id").notNull(), purchaseOrderLineId: integer("purchase_order_line_id").notNull(),
  inventoryDocumentId: integer("inventory_document_id").notNull(), inventoryDocumentLineId: integer("inventory_document_line_id").notNull(), productId: integer("product_id").notNull(),
  quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(), unitPrice: numeric("unit_price", { precision: 20, scale: 6 }).notNull(),
  quantityBefore: numeric("quantity_before", { precision: 20, scale: 6 }).notNull(),
  taxRate: numeric("tax_rate", { precision: 9, scale: 6 }).notNull(),
  amountExcludingTax: numeric("amount_excluding_tax", { precision: 30, scale: 2 }).notNull(),
  taxAmount: numeric("tax_amount", { precision: 30, scale: 2 }).notNull(), amountIncludingTax: numeric("amount_including_tax", { precision: 30, scale: 2 }).notNull(),
  batchNumber: text("batch_number").notNull().default(""), createdAt: createdAt(),
}, table => [
  uniqueIndex("purchase_receipt_lines_receipt_order_line_uidx").on(table.receiptId, table.purchaseOrderLineId),
  uniqueIndex("purchase_receipt_lines_inventory_line_uidx").on(table.inventoryDocumentLineId),
  uniqueIndex("purchase_receipt_lines_return_source_uidx").on(table.id, table.receiptId, table.companyId, table.productId),
  index("purchase_receipt_lines_order_idx").on(table.companyId, table.purchaseOrderId, table.purchaseOrderLineId),
  foreignKey({ name: "purchase_receipt_lines_receipt_source_fk", columns: [table.receiptId, table.purchaseOrderId, table.inventoryDocumentId, table.companyId], foreignColumns: [purchaseReceipts.id, purchaseReceipts.purchaseOrderId, purchaseReceipts.inventoryDocumentId, purchaseReceipts.companyId] }),
  foreignKey({ name: "purchase_receipt_lines_order_source_fk", columns: [table.purchaseOrderLineId, table.purchaseOrderId, table.companyId, table.productId], foreignColumns: [purchaseOrderLines.id, purchaseOrderLines.purchaseOrderId, purchaseOrderLines.companyId, purchaseOrderLines.productId] }),
  foreignKey({ name: "purchase_receipt_lines_inventory_source_fk", columns: [table.inventoryDocumentLineId, table.inventoryDocumentId, table.companyId, table.productId], foreignColumns: [inventoryDocumentLines.id, inventoryDocumentLines.documentId, inventoryDocumentLines.companyId, inventoryDocumentLines.productId] }),
  check("purchase_receipt_lines_quantity_check", sql`${table.quantity}>0 AND ${table.quantityBefore}>=0`),
  check("purchase_receipt_lines_price_check", sql`${table.unitPrice}>=0 AND ${table.taxRate}>=0 AND ${table.taxRate}<=1`),
  check("purchase_receipt_lines_amount_check", sql`${table.amountExcludingTax}=round((${table.quantityBefore}+${table.quantity})*${table.unitPrice},2)-round(${table.quantityBefore}*${table.unitPrice},2) AND ${table.taxAmount}=round(round((${table.quantityBefore}+${table.quantity})*${table.unitPrice},2)*${table.taxRate},2)-round(round(${table.quantityBefore}*${table.unitPrice},2)*${table.taxRate},2) AND ${table.amountIncludingTax}=${table.amountExcludingTax}+${table.taxAmount}`),
]);

export const purchaseRequests = pgTable("purchase_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(), action: text("action").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), purchaseOrderId: integer("purchase_order_id").notNull(),
  responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, table => [
  uniqueIndex("purchase_requests_scope_uidx").on(table.companyId, table.requestId),
  foreignKey({ name: "purchase_requests_order_company_fk", columns: [table.purchaseOrderId, table.companyId], foreignColumns: [purchaseOrders.id, purchaseOrders.companyId] }),
  check("purchase_requests_action_check", sql`${table.action} IN ('create','approve','receive','cancel','update_draft','copy','close_remaining')`),
  check("purchase_requests_response_check", sql`jsonb_typeof(${table.responseJson})='object'`),
]);

// Full immutable snapshots: operational audit summaries are intentionally not the revision archive.
export const purchaseOrderVersions = pgTable("purchase_order_versions", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  purchaseOrderId: integer("purchase_order_id").notNull(), revision: integer("revision").notNull(), action: text("action").notNull(), reason: text("reason").notNull().default(""),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), requestId: text("request_id").notNull(), snapshotJson: jsonb("snapshot_json").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("purchase_order_versions_revision_uidx").on(t.purchaseOrderId,t.companyId,t.revision),
  index("purchase_order_versions_company_idx").on(t.companyId,t.purchaseOrderId),
  foreignKey({ name: "purchase_order_versions_order_company_fk", columns: [t.purchaseOrderId,t.companyId], foreignColumns: [purchaseOrders.id,purchaseOrders.companyId] }),
  check("purchase_order_versions_revision_check", sql`${t.revision}>0`),
  check("purchase_order_versions_action_check", sql`${t.action} IN ('baseline','create','approve','receive','cancel','update_draft','copy','close_remaining')`),
  check("purchase_order_versions_snapshot_check", sql`jsonb_typeof(${t.snapshotJson})='object' AND (${t.snapshotJson}->>'id') IS NOT DISTINCT FROM ${t.purchaseOrderId}::text AND (${t.snapshotJson}->>'revision') IS NOT DISTINCT FROM ${t.revision}::text AND jsonb_typeof(${t.snapshotJson}->'lines') IS NOT DISTINCT FROM 'array' AND jsonb_array_length(${t.snapshotJson}->'lines') BETWEEN 1 AND 100`),
]);

export const purchaseOrderCopies = pgTable("purchase_order_copies", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), purchaseOrderId: integer("purchase_order_id").notNull(),
  sourceOrderId: integer("source_order_id").notNull(), sourceRevision: integer("source_revision").notNull(), reason: text("reason").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), requestId: text("request_id").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("purchase_order_copies_target_uidx").on(t.purchaseOrderId,t.companyId), index("purchase_order_copies_source_idx").on(t.sourceOrderId,t.companyId,t.sourceRevision),
  foreignKey({ name: "purchase_order_copies_order_company_fk", columns: [t.purchaseOrderId,t.companyId], foreignColumns: [purchaseOrders.id,purchaseOrders.companyId] }),
  foreignKey({ name: "purchase_order_copies_source_version_fk", columns: [t.sourceOrderId,t.companyId,t.sourceRevision], foreignColumns: [purchaseOrderVersions.purchaseOrderId,purchaseOrderVersions.companyId,purchaseOrderVersions.revision] }),
  check("purchase_order_copies_source_check", sql`${t.purchaseOrderId}<>${t.sourceOrderId} AND ${t.sourceRevision}>0`),
  check("purchase_order_copies_reason_check", sql`char_length(btrim(${t.reason})) BETWEEN 4 AND 500`),
]);

export const purchaseOrderClosures = pgTable("purchase_order_closures", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), purchaseOrderId: integer("purchase_order_id").notNull(),
  sourceRevision: integer("source_revision").notNull(), closedRevision: integer("closed_revision").notNull(), reason: text("reason").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), requestId: text("request_id").notNull(), snapshotJson: jsonb("snapshot_json").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("purchase_order_closures_order_uidx").on(t.purchaseOrderId,t.companyId), uniqueIndex("purchase_order_closures_request_uidx").on(t.companyId,t.requestId),
  foreignKey({ name: "purchase_order_closures_order_company_fk", columns: [t.purchaseOrderId,t.companyId], foreignColumns: [purchaseOrders.id,purchaseOrders.companyId] }),
  foreignKey({ name: "purchase_order_closures_source_version_fk", columns: [t.purchaseOrderId,t.companyId,t.sourceRevision], foreignColumns: [purchaseOrderVersions.purchaseOrderId,purchaseOrderVersions.companyId,purchaseOrderVersions.revision] }),
  foreignKey({ name: "purchase_order_closures_closed_version_fk", columns: [t.purchaseOrderId,t.companyId,t.closedRevision], foreignColumns: [purchaseOrderVersions.purchaseOrderId,purchaseOrderVersions.companyId,purchaseOrderVersions.revision] }),
  check("purchase_order_closures_revision_check", sql`${t.sourceRevision}>0 AND ${t.closedRevision}=${t.sourceRevision}+1`),
  check("purchase_order_closures_reason_check", sql`char_length(btrim(${t.reason})) BETWEEN 4 AND 500`),
  check("purchase_order_closures_request_check", sql`${t.requestId} ~ '^[A-Za-z0-9_-]{8,100}$'`),
  check("purchase_order_closures_snapshot_check", sql`jsonb_typeof(${t.snapshotJson}) IS NOT DISTINCT FROM 'object' AND ${t.snapshotJson}->>'id' IS NOT DISTINCT FROM ${t.purchaseOrderId}::text AND ${t.snapshotJson}->>'revision' IS NOT DISTINCT FROM ${t.closedRevision}::text AND ${t.snapshotJson}->>'status' IS NOT DISTINCT FROM 'closed' AND jsonb_typeof(${t.snapshotJson}->'lines') IS NOT DISTINCT FROM 'array' AND jsonb_array_length(${t.snapshotJson}->'lines') BETWEEN 1 AND 100`),
]);

export const customerGroups = pgTable("customer_groups", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  code: text("code").notNull(),
  name: text("name").notNull(),
  status: text("status").notNull().default("active"),
  revision: integer("revision").notNull().default(1),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("customer_groups_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("customer_groups_company_code_uidx").on(table.companyId, table.code),
  index("customer_groups_company_status_idx").on(table.companyId, table.status),
  check("customer_groups_status_check", sql`${table.status} IN ('active','archived')`),
  check("customer_groups_revision_check", sql`${table.revision} > 0`),
  check("customer_groups_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const customers = pgTable("customers", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  customerGroupId: integer("customer_group_id").notNull().references(() => customerGroups.id),
  isPrimary: integer("is_primary").notNull().default(0),
  code: text("code").notNull(),
  name: text("name").notNull(),
  taxNumber: text("tax_number"),
  contactName: text("contact_name"),
  contactPhone: text("contact_phone"),
  status: text("status").notNull().default("active"),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  index("customers_company_idx").on(table.companyId),
  index("customers_group_status_idx").on(table.customerGroupId, table.status),
  uniqueIndex("customers_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("customers_identity_group_company_uidx").on(table.id, table.customerGroupId, table.companyId),
  uniqueIndex("customers_company_code_uidx").on(table.companyId, table.code),
  uniqueIndex("customers_company_tax_number_uidx").on(table.companyId, table.taxNumber)
    .where(sql`${table.taxNumber} IS NOT NULL`),
  uniqueIndex("customers_one_primary_group_uidx").on(table.customerGroupId).where(sql`${table.isPrimary} = 1 AND ${table.status} <> 'archived'`),
  foreignKey({
    name: "customers_group_company_fk",
    columns: [table.customerGroupId, table.companyId],
    foreignColumns: [customerGroups.id, customerGroups.companyId],
  }),
  check("customers_is_primary_check", sql`${table.isPrimary} IN (0, 1)`),
  check("customers_tax_number_canonical_check", sql`${table.taxNumber} IS NULL OR ${table.taxNumber} = upper(btrim(${table.taxNumber}))`),
  check("customers_tax_number_format_check", sql`${table.taxNumber} IS NULL OR ${table.taxNumber} ~ '^[0-9A-Z]{15,20}$'`),
  check("customers_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const customerTaxProfiles = pgTable("customer_tax_profiles", {
  id: serial("id").primaryKey(),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  invoiceAddress: text("invoice_address"),
  invoicePhone: text("invoice_phone"),
  bankName: text("bank_name"),
  bankAccountEncrypted: text("bank_account_encrypted"),
  version: integer("version").notNull().default(1),
  approvedAt: timestamp("approved_at", { withTimezone: true, mode: "string" }),
}, (table) => [uniqueIndex("customer_tax_profiles_customer_uidx").on(table.customerId)]);

export const customerOrgUnits = pgTable("customer_org_units", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  customerGroupId: integer("customer_group_id").notNull().references(() => customerGroups.id),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  parentId: integer("parent_id"),
  code: text("code").notNull(),
  name: text("name").notNull(),
  unitType: text("unit_type").notNull().default("department"),
  status: text("status").notNull().default("active"),
  revision: integer("revision").notNull().default(1),
  sortOrder: integer("sort_order").notNull().default(0),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("customer_org_units_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("customer_org_units_identity_scope_uidx").on(table.id, table.customerId, table.customerGroupId, table.companyId),
  uniqueIndex("customer_org_units_subject_code_uidx").on(table.companyId, table.customerId, table.code),
  index("customer_org_units_parent_idx").on(table.companyId, table.customerId, table.parentId),
  index("customer_org_units_group_status_idx").on(table.companyId, table.customerGroupId, table.status),
  foreignKey({
    name: "customer_org_units_group_company_fk",
    columns: [table.customerGroupId, table.companyId],
    foreignColumns: [customerGroups.id, customerGroups.companyId],
  }),
  foreignKey({
    name: "customer_org_units_customer_group_company_fk",
    columns: [table.customerId, table.customerGroupId, table.companyId],
    foreignColumns: [customers.id, customers.customerGroupId, customers.companyId],
  }),
  foreignKey({
    name: "customer_org_units_parent_scope_fk",
    columns: [table.parentId, table.customerId, table.customerGroupId, table.companyId],
    foreignColumns: [table.id, table.customerId, table.customerGroupId, table.companyId],
  }),
  check("customer_org_units_parent_self_check", sql`${table.parentId} IS NULL OR ${table.parentId} <> ${table.id}`),
  check("customer_org_units_type_check", sql`${table.unitType} IN ('division','department','team','cost_center')`),
  check("customer_org_units_status_check", sql`${table.status} IN ('active','archived')`),
  check("customer_org_units_revision_check", sql`${table.revision} > 0`),
  check("customer_org_units_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const sourceDocuments = pgTable("source_documents", {
  id: text("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  objectKey: text("object_key").notNull(),
  originalName: text("original_name").notNull(),
  contentType: text("content_type").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  status: text("status").notNull().default("uploaded"),
  extractionJson: text("extraction_json"),
  createdAt: createdAt(),
}, (table) => [
  index("documents_company_idx").on(table.companyId),
  uniqueIndex("source_documents_identity_company_uidx").on(table.id, table.companyId),
]);

export const captureImages = pgTable("capture_images", {
  companyId: integer("company_id").notNull(), documentId: text("document_id").notNull(),
  actorId: integer("actor_id").notNull().references(()=>users.id), origin: text("origin").notNull(),
  previewEncrypted: text("preview_encrypted").notNull(),
}, t => [
  primaryKey({columns:[t.companyId,t.documentId]}),
  foreignKey({name:"capture_image_document_fk",columns:[t.documentId,t.companyId],foreignColumns:[sourceDocuments.id,sourceDocuments.companyId]}).onDelete("cascade"),
  check("capture_images_origin_check",sql`${t.origin} IN ('intake','ai_assistant')`),
  check("capture_images_preview_encrypted_check",sql`left(${t.previewEncrypted},3)='v1:'`),
]);

export const migrationProjects = pgTable("migration_projects", {
  id: text("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  name: text("name").notNull(),
  sourceProvider: text("source_provider").notNull().default(""),
  status: text("status").notNull().default("draft"),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id),
  mappingSchemaVersion: integer("mapping_schema_version").notNull().default(1),
  summaryJson: jsonb("summary_json").notNull().default(sql`'{}'::jsonb`),
  revision: integer("revision").notNull().default(1),
  committedAt: timestamp("committed_at", { withTimezone: true, mode: "string" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("migration_projects_identity_company_uidx").on(table.id, table.companyId),
  index("migration_projects_company_status_created_idx").on(table.companyId, table.status, table.createdAt),
  check("migration_projects_status_check", sql`${table.status} IN ('draft','uploading','analyzing','ready','committing','committed','failed','cancelled')`),
  check("migration_projects_schema_version_check", sql`${table.mappingSchemaVersion} > 0`),
  check("migration_projects_summary_check", sql`jsonb_typeof(${table.summaryJson}) = 'object'`),
  check("migration_projects_revision_check", sql`${table.revision} > 0`),
  check("migration_projects_committed_state_check", sql`(
    ${table.status} = 'committed' AND ${table.committedAt} IS NOT NULL
  ) OR (
    ${table.status} <> 'committed' AND ${table.committedAt} IS NULL
  )`),
]);

export const migrationFiles = pgTable("migration_files", {
  id: text("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  projectId: text("project_id").notNull().references(() => migrationProjects.id),
  sourceDocumentId: text("source_document_id").notNull().references(() => sourceDocuments.id),
  module: text("module").notNull(),
  fileFormat: text("file_format").notNull(),
  fileHash: text("file_hash").notNull(),
  status: text("status").notNull().default("uploaded"),
  sortOrder: integer("sort_order").notNull().default(0),
  mappingJson: jsonb("mapping_json").notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("migration_files_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("migration_files_identity_project_company_uidx").on(table.id, table.projectId, table.companyId),
  uniqueIndex("migration_files_project_document_module_uidx").on(table.companyId, table.projectId, table.sourceDocumentId, table.module),
  index("migration_files_project_status_idx").on(table.projectId, table.status),
  foreignKey({ name: "migration_files_project_company_fk", columns: [table.projectId, table.companyId], foreignColumns: [migrationProjects.id, migrationProjects.companyId] }),
  foreignKey({ name: "migration_files_document_company_fk", columns: [table.sourceDocumentId, table.companyId], foreignColumns: [sourceDocuments.id, sourceDocuments.companyId] }),
  check("migration_files_module_check", sql`${table.module} IN ('company_departments','employees','product_categories','product_brands','suppliers','products','warehouses','inventory_opening','inventory_documents','customer_groups','customers','customer_org_units','orders')`),
  check("migration_files_format_check", sql`${table.fileFormat} IN ('csv','xlsx','json','ndjson')`),
  check("migration_files_hash_check", sql`${table.fileHash} ~ '^[0-9a-f]{64}$'`),
  check("migration_files_status_check", sql`${table.status} IN ('uploaded','analyzing','ready','blocked','committed','failed','cancelled')`),
  check("migration_files_mapping_check", sql`jsonb_typeof(${table.mappingJson}) = 'object'`),
]);

export const migrationRecords = pgTable("migration_records", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  projectId: text("project_id").notNull().references(() => migrationProjects.id),
  fileId: text("file_id").notNull().references(() => migrationFiles.id),
  sourceSheet: text("source_sheet").notNull().default(""),
  sourceRowNumber: integer("source_row_number").notNull(),
  entityType: text("entity_type").notNull(),
  externalKey: text("external_key"),
  rawEncrypted: text("raw_encrypted").notNull(),
  normalizedJson: jsonb("normalized_json").notNull().default(sql`'{}'::jsonb`),
  customValuesJson: jsonb("custom_values_json").notNull().default(sql`'{}'::jsonb`),
  proposedJson: jsonb("proposed_json").notNull().default(sql`'{}'::jsonb`),
  confidence: doublePrecision("confidence").notNull().default(0),
  status: text("status").notNull().default("pending"),
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("migration_records_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("migration_records_identity_project_company_uidx").on(table.id, table.projectId, table.companyId),
  uniqueIndex("migration_records_file_source_uidx").on(table.companyId, table.fileId, table.sourceSheet, table.sourceRowNumber),
  index("migration_records_project_status_idx").on(table.projectId, table.status, table.id),
  index("migration_records_project_entity_idx").on(table.projectId, table.entityType, table.id),
  foreignKey({ name: "migration_records_project_company_fk", columns: [table.projectId, table.companyId], foreignColumns: [migrationProjects.id, migrationProjects.companyId] }),
  foreignKey({ name: "migration_records_file_project_company_fk", columns: [table.fileId, table.projectId, table.companyId], foreignColumns: [migrationFiles.id, migrationFiles.projectId, migrationFiles.companyId] }),
  check("migration_records_source_row_check", sql`${table.sourceRowNumber} > 0`),
  check("migration_records_entity_type_check", sql`${table.entityType} IN ('company_department','employee','product_category','product_brand','supplier','product','warehouse','inventory_opening','inventory_document','customer_group','customer','customer_org_unit','order','order_item')`),
  check("migration_records_confidence_check", sql`${table.confidence} >= 0 AND ${table.confidence} <= 1`),
  check("migration_records_status_check", sql`${table.status} IN ('pending','ready','blocked','committed','skipped')`),
  check("migration_records_normalized_check", sql`jsonb_typeof(${table.normalizedJson}) = 'object'`),
  check("migration_records_custom_values_check", sql`jsonb_typeof(${table.customValuesJson}) = 'object'`),
  check("migration_records_proposed_check", sql`jsonb_typeof(${table.proposedJson}) = 'object'`),
  check("migration_records_revision_check", sql`${table.revision} > 0`),
]);

export const migrationIssues = pgTable("migration_issues", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  projectId: text("project_id").notNull().references(() => migrationProjects.id),
  recordId: integer("record_id").references(() => migrationRecords.id),
  severity: text("severity").notNull().default("warning"),
  code: text("code").notNull(),
  field: text("field"),
  message: text("message").notNull(),
  status: text("status").notNull().default("open"),
  resolutionJson: jsonb("resolution_json").notNull().default(sql`'{}'::jsonb`),
  resolvedByUserId: integer("resolved_by_user_id").references(() => users.id),
  resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "string" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("migration_issues_identity_company_uidx").on(table.id, table.companyId),
  index("migration_issues_project_status_idx").on(table.projectId, table.status, table.severity, table.id),
  foreignKey({ name: "migration_issues_project_company_fk", columns: [table.projectId, table.companyId], foreignColumns: [migrationProjects.id, migrationProjects.companyId] }),
  foreignKey({ name: "migration_issues_record_project_company_fk", columns: [table.recordId, table.projectId, table.companyId], foreignColumns: [migrationRecords.id, migrationRecords.projectId, migrationRecords.companyId] }),
  check("migration_issues_severity_check", sql`${table.severity} IN ('info','warning','error','blocking')`),
  check("migration_issues_status_check", sql`${table.status} IN ('open','resolved','ignored')`),
  check("migration_issues_code_check", sql`${table.code} ~ '^[a-z0-9_]{2,100}$'`),
  check("migration_issues_message_check", sql`char_length(btrim(${table.message})) BETWEEN 1 AND 1000`),
  check("migration_issues_resolution_check", sql`jsonb_typeof(${table.resolutionJson}) = 'object'`),
  check("migration_issues_resolution_state_check", sql`(
    ${table.status} = 'open' AND ${table.resolvedByUserId} IS NULL AND ${table.resolvedAt} IS NULL
  ) OR (
    ${table.status} IN ('resolved','ignored') AND ${table.resolvedByUserId} IS NOT NULL AND ${table.resolvedAt} IS NOT NULL
  )`),
]);

export const migrationResults = pgTable("migration_results", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  projectId: text("project_id").notNull().references(() => migrationProjects.id),
  recordId: integer("record_id").notNull().references(() => migrationRecords.id),
  localEntityType: text("local_entity_type").notNull(),
  localEntityId: text("local_entity_id"),
  action: text("action").notNull(),
  createdAt: createdAt(),
}, (table) => [
  uniqueIndex("migration_results_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("migration_results_record_entity_uidx").on(table.companyId, table.recordId, table.localEntityType),
  index("migration_results_project_entity_idx").on(table.projectId, table.localEntityType, table.id),
  foreignKey({ name: "migration_results_project_company_fk", columns: [table.projectId, table.companyId], foreignColumns: [migrationProjects.id, migrationProjects.companyId] }),
  foreignKey({ name: "migration_results_record_project_company_fk", columns: [table.recordId, table.projectId, table.companyId], foreignColumns: [migrationRecords.id, migrationRecords.projectId, migrationRecords.companyId] }),
  check("migration_results_entity_type_check", sql`${table.localEntityType} IN ('company_department','employee','product_category','product_brand','supplier','product','warehouse','inventory_document','inventory_movement','customer_group','customer','customer_org_unit','order','order_item','historical_order_group')`),
  check("migration_results_action_check", sql`${table.action} IN ('create','reuse','update','skip')`),
  check("migration_results_entity_id_check", sql`${table.action} = 'skip' OR (${table.localEntityId} IS NOT NULL AND char_length(btrim(${table.localEntityId})) BETWEEN 1 AND 100)`),
]);

export const migrationWorkspaceRequests = pgTable("migration_workspace_requests", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  projectId: text("project_id").notNull(), requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(),
  responseJson: jsonb("response_json").notNull(), createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, (t) => [
  uniqueIndex("migration_workspace_requests_company_id_request_id_key").on(t.companyId, t.requestId),
  foreignKey({ columns: [t.projectId, t.companyId], foreignColumns: [migrationProjects.id, migrationProjects.companyId] }),
  check("migration_workspace_requests_request_id_check", sql`char_length(${t.requestId}) BETWEEN 8 AND 100`),
  check("migration_workspace_requests_request_hash_check", sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`),
  check("migration_workspace_requests_response_json_check", sql`jsonb_typeof(${t.responseJson})='object'`),
]);

export const migrationRecordVersions = pgTable("migration_record_versions", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  projectId: text("project_id").notNull(), recordId: integer("record_id").notNull(), revision: integer("revision").notNull(),
  snapshotEncrypted: text("snapshot_encrypted").notNull(), reason: text("reason").notNull(),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, (t) => [
  uniqueIndex("migration_record_versions_company_id_record_id_revision_key").on(t.companyId, t.recordId, t.revision),
  foreignKey({ columns: [t.recordId, t.projectId, t.companyId], foreignColumns: [migrationRecords.id, migrationRecords.projectId, migrationRecords.companyId] }),
  check("migration_record_versions_revision_check", sql`${t.revision}>0`),
  check("migration_record_versions_reason_check", sql`char_length(btrim(${t.reason})) BETWEEN 2 AND 500`),
]);

export const migrationEntityLinks = pgTable("migration_entity_links", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  sourceProvider: text("source_provider").notNull(), entityType: text("entity_type").notNull(), externalKey: text("external_key").notNull(),
  localEntityId: integer("local_entity_id").notNull(), recordId: integer("record_id").notNull(), createdAt: createdAt(),
}, (t) => [
  uniqueIndex("migration_entity_links_source_key_uidx").on(t.companyId, sql`lower(btrim(${t.sourceProvider}))`, t.entityType, sql`upper(btrim(${t.externalKey}))`),
  index("migration_entity_links_local_idx").on(t.companyId, t.entityType, t.localEntityId),
  foreignKey({ columns: [t.recordId, t.companyId], foreignColumns: [migrationRecords.id, migrationRecords.companyId] }),
  check("migration_entity_links_source_provider_check", sql`char_length(btrim(${t.sourceProvider})) BETWEEN 1 AND 150`),
  check("migration_entity_links_entity_type_check", sql`${t.entityType} IN ('company_department','employee','product_category','product_brand','supplier','product','warehouse','customer_group','customer','customer_org_unit')`),
  check("migration_entity_links_external_key_check", sql`char_length(btrim(${t.externalKey})) BETWEEN 1 AND 200`),
  check("migration_entity_links_local_entity_id_check", sql`${t.localEntityId}>0`),
]);

export const orders = pgTable("orders", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  orderNumber: text("order_number").notNull(),
  customerGroupId: integer("customer_group_id").notNull().references(() => customerGroups.id),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  orgUnitId: integer("org_unit_id").references(() => customerOrgUnits.id),
  sourceDocumentId: text("source_document_id").references(() => sourceDocuments.id),
  customerOrderNumber: text("customer_order_number"),
  orderDate: date("order_date", { mode: "string" }).notNull(),
  amountExcludingTax: numeric("amount_excluding_tax", { precision: 18, scale: 2, mode: "number" }).notNull(),
  taxAmount: numeric("tax_amount", { precision: 18, scale: 2, mode: "number" }).notNull(),
  amountIncludingTax: numeric("amount_including_tax", { precision: 18, scale: 2, mode: "number" }).notNull(),
  taxRate: numeric("tax_rate", { precision: 9, scale: 6, mode: "number" }).notNull(),
  status: text("status").notNull().default("pending_review"),
  invoiceStatus: text("invoice_status").notNull().default("pending"),
  paymentStatus: text("payment_status").notNull().default("unpaid"),
  migrationMode: text("migration_mode").notNull().default("live"),
  revision: integer("revision").notNull().default(1),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  salesFieldRules: jsonb("sales_field_rules").notNull().default(sql`'[]'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  index("orders_customer_idx").on(table.customerId),
  index("orders_group_idx").on(table.customerGroupId),
  index("orders_org_unit_idx").on(table.orgUnitId),
  index("orders_date_idx").on(table.orderDate),
  index("orders_company_idx").on(table.companyId),
  index("orders_company_date_id_idx").on(table.companyId, table.orderDate.desc(), table.id.desc()),
  index("orders_company_customer_date_id_idx").on(table.companyId, table.customerId, table.orderDate.desc(), table.id.desc()),
  index("orders_company_status_date_id_idx").on(table.companyId, table.status, table.orderDate.desc(), table.id.desc()),
  uniqueIndex("orders_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("orders_company_order_number_uidx").on(table.companyId, table.orderNumber),
  uniqueIndex("orders_company_customer_order_number_uidx")
    .on(
      table.companyId,
      table.customerId,
      table.customerOrderNumber,
      sql`coalesce(${table.orgUnitId}, 0)`,
      table.orderDate,
      table.taxRate,
    )
    .where(sql`${table.customerOrderNumber} IS NOT NULL AND btrim(${table.customerOrderNumber}) <> ''`),
  foreignKey({
    name: "orders_customer_company_fk",
    columns: [table.customerId, table.companyId],
    foreignColumns: [customers.id, customers.companyId],
  }),
  foreignKey({
    name: "orders_customer_group_company_fk",
    columns: [table.customerGroupId, table.companyId],
    foreignColumns: [customerGroups.id, customerGroups.companyId],
  }),
  foreignKey({
    name: "orders_customer_group_entity_company_fk",
    columns: [table.customerId, table.customerGroupId, table.companyId],
    foreignColumns: [customers.id, customers.customerGroupId, customers.companyId],
  }),
  foreignKey({
    name: "orders_org_unit_scope_fk",
    columns: [table.orgUnitId, table.customerId, table.customerGroupId, table.companyId],
    foreignColumns: [customerOrgUnits.id, customerOrgUnits.customerId, customerOrgUnits.customerGroupId, customerOrgUnits.companyId],
  }),
  foreignKey({
    name: "orders_source_document_company_fk",
    columns: [table.sourceDocumentId, table.companyId],
    foreignColumns: [sourceDocuments.id, sourceDocuments.companyId],
  }),
  check("orders_customer_order_number_canonical_check", sql`${table.customerOrderNumber} IS NULL OR ${table.customerOrderNumber} = btrim(${table.customerOrderNumber})`),
  check("orders_amounts_check", sql`${table.amountExcludingTax} >= 0 AND ${table.taxAmount} >= 0 AND ${table.amountIncludingTax} >= 0`),
  check("orders_tax_rate_check", sql`${table.taxRate} >= 0 AND ${table.taxRate} <= 1`),
  check("orders_migration_mode_check", sql`${table.migrationMode} IN ('live','archive_only','opening_outstanding')`),
  check("orders_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const dataImportBatches = pgTable("data_import_batches", {
  id: text("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  sourceDocumentId: text("source_document_id").notNull().references(() => sourceDocuments.id),
  targetType: text("target_type").notNull(),
  sourceProvider: text("source_provider").notNull().default(""),
  fileHash: text("file_hash").notNull(),
  fileFormat: text("file_format").notNull(),
  status: text("status").notNull().default("analyzing"),
  aiProvider: text("ai_provider").notNull().default(""),
  aiModel: text("ai_model").notNull().default(""),
  mappingJson: text("mapping_json").notNull().default("{}"),
  summaryJson: text("summary_json").notNull().default("{}"),
  errorMessage: text("error_message"),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id),
  createdByName: text("created_by_name").notNull(),
  revision: integer("revision").notNull().default(1),
  committedAt: timestamp("committed_at", { withTimezone: true, mode: "string" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("data_import_batches_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("data_import_batches_identity_target_company_uidx").on(table.id, table.targetType, table.companyId),
  index("data_import_batches_company_status_created_idx").on(table.companyId, table.status, table.createdAt),
  index("data_import_batches_company_file_hash_idx").on(table.companyId, table.fileHash),
  uniqueIndex("data_import_batches_active_file_uidx").on(table.companyId, table.targetType, table.fileHash)
    .where(sql`${table.status} IN ('ready','committing','committed')`),
  foreignKey({
    name: "data_import_batches_document_company_fk",
    columns: [table.sourceDocumentId, table.companyId],
    foreignColumns: [sourceDocuments.id, sourceDocuments.companyId],
  }),
  check("data_import_batches_target_type_check", sql`${table.targetType} IN ('customers','orders')`),
  check("data_import_batches_file_hash_check", sql`${table.fileHash} ~ '^[0-9a-f]{64}$'`),
  check("data_import_batches_file_format_check", sql`${table.fileFormat} IN ('csv','xlsx','json')`),
  check("data_import_batches_status_check", sql`${table.status} IN ('analyzing','ready','committing','committed','failed','cancelled')`),
  check("data_import_batches_revision_check", sql`${table.revision} > 0`),
  check("data_import_batches_committed_state_check", sql`(
    ${table.status} = 'committed' AND ${table.committedAt} IS NOT NULL
  ) OR (
    ${table.status} <> 'committed' AND ${table.committedAt} IS NULL
  )`),
]);

export const dataImportRows = pgTable("data_import_rows", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  batchId: text("batch_id").notNull().references(() => dataImportBatches.id),
  sourceSheet: text("source_sheet").notNull().default(""),
  sourceRowNumber: integer("source_row_number").notNull(),
  rowKey: text("row_key").notNull(),
  targetType: text("target_type").notNull(),
  rawEncrypted: text("raw_encrypted").notNull(),
  normalizedJson: text("normalized_json").notNull().default("{}"),
  proposedJson: text("proposed_json").notNull().default("{}"),
  warningsJson: text("warnings_json").notNull().default("[]"),
  customerGroupId: integer("customer_group_id").references(() => customerGroups.id),
  customerId: integer("customer_id").references(() => customers.id),
  orgUnitId: integer("org_unit_id").references(() => customerOrgUnits.id),
  confidence: doublePrecision("confidence").notNull().default(0),
  status: text("status").notNull().default("pending"),
  importedCustomerId: integer("imported_customer_id").references(() => customers.id),
  importedOrderId: integer("imported_order_id").references(() => orders.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("data_import_rows_company_batch_key_uidx").on(table.companyId, table.batchId, table.rowKey),
  index("data_import_rows_batch_status_idx").on(table.batchId, table.status),
  foreignKey({
    name: "data_import_rows_batch_target_company_fk",
    columns: [table.batchId, table.targetType, table.companyId],
    foreignColumns: [dataImportBatches.id, dataImportBatches.targetType, dataImportBatches.companyId],
  }),
  foreignKey({
    name: "data_import_rows_group_company_fk",
    columns: [table.customerGroupId, table.companyId],
    foreignColumns: [customerGroups.id, customerGroups.companyId],
  }),
  foreignKey({
    name: "data_import_rows_customer_scope_fk",
    columns: [table.customerId, table.customerGroupId, table.companyId],
    foreignColumns: [customers.id, customers.customerGroupId, customers.companyId],
  }),
  foreignKey({
    name: "data_import_rows_org_unit_scope_fk",
    columns: [table.orgUnitId, table.customerId, table.customerGroupId, table.companyId],
    foreignColumns: [customerOrgUnits.id, customerOrgUnits.customerId, customerOrgUnits.customerGroupId, customerOrgUnits.companyId],
  }),
  foreignKey({
    name: "data_import_rows_imported_customer_company_fk",
    columns: [table.importedCustomerId, table.companyId],
    foreignColumns: [customers.id, customers.companyId],
  }),
  foreignKey({
    name: "data_import_rows_imported_order_company_fk",
    columns: [table.importedOrderId, table.companyId],
    foreignColumns: [orders.id, orders.companyId],
  }),
  check("data_import_rows_target_type_check", sql`${table.targetType} IN ('customers','orders')`),
  check("data_import_rows_status_check", sql`${table.status} IN ('pending','ready','blocked','committed','skipped')`),
  check("data_import_rows_source_number_check", sql`${table.sourceRowNumber} > 0`),
  check("data_import_rows_confidence_check", sql`${table.confidence} >= 0 AND ${table.confidence} <= 1`),
  check("data_import_rows_customer_scope_check", sql`${table.customerId} IS NULL OR ${table.customerGroupId} IS NOT NULL`),
  check("data_import_rows_org_unit_scope_check", sql`${table.orgUnitId} IS NULL OR (${table.customerId} IS NOT NULL AND ${table.customerGroupId} IS NOT NULL)`),
  check("data_import_rows_result_state_check", sql`(
    ${table.status} = 'committed' AND (
      (${table.targetType} = 'customers' AND ${table.importedCustomerId} IS NOT NULL AND ${table.importedOrderId} IS NULL)
      OR (${table.targetType} = 'orders' AND ${table.importedOrderId} IS NOT NULL AND ${table.importedCustomerId} IS NULL)
    )
  ) OR (
    ${table.status} <> 'committed' AND ${table.importedCustomerId} IS NULL AND ${table.importedOrderId} IS NULL
  )`),
]);

export const documentExtractionRows = pgTable("document_extraction_rows", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  sourceDocumentId: text("source_document_id").notNull().references(() => sourceDocuments.id),
  sourceRowNumber: integer("source_row_number").notNull(),
  rowKey: text("row_key").notNull(),
  rowType: text("row_type").notNull(),
  customerGroupId: integer("customer_group_id").references(() => customerGroups.id),
  customerId: integer("customer_id").references(() => customers.id),
  orgUnitId: integer("org_unit_id").references(() => customerOrgUnits.id),
  customerOrderNumber: text("customer_order_number"),
  orderDate: date("order_date", { mode: "string" }),
  productCode: text("product_code"),
  productName: text("product_name"),
  specification: text("specification"),
  quantity: numeric("quantity", { precision: 18, scale: 4, mode: "number" }),
  unit: text("unit"),
  unitPrice: numeric("unit_price", { precision: 18, scale: 4, mode: "number" }),
  amountExcludingTax: numeric("amount_excluding_tax", { precision: 18, scale: 2, mode: "number" }),
  taxAmount: numeric("tax_amount", { precision: 18, scale: 2, mode: "number" }),
  amountIncludingTax: numeric("amount_including_tax", { precision: 18, scale: 2, mode: "number" }),
  taxRate: numeric("tax_rate", { precision: 9, scale: 6, mode: "number" }),
  rawJson: text("raw_json").notNull().default("{}"),
  confidence: doublePrecision("confidence"),
  riskCount: integer("risk_count").notNull().default(0),
  status: text("status").notNull().default("pending"),
  postedOrderId: integer("posted_order_id").references(() => orders.id),
  // The reverse composite FK to order_items is intentionally installed by 0023_legal_diamondback.sql.
  // Declaring it here would create a circular Drizzle table initializer; tests guard the hand-written constraint and its creation order.
  postedOrderItemId: integer("posted_order_item_id"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("document_extraction_rows_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("document_extraction_rows_source_key_uidx").on(table.companyId, table.sourceDocumentId, table.rowKey),
  uniqueIndex("document_extraction_rows_source_number_uidx").on(table.companyId, table.sourceDocumentId, table.sourceRowNumber),
  uniqueIndex("document_extraction_rows_posted_item_uidx").on(table.postedOrderItemId).where(sql`${table.postedOrderItemId} IS NOT NULL`),
  index("document_extraction_rows_document_status_idx").on(table.companyId, table.sourceDocumentId, table.status),
  foreignKey({
    name: "document_extraction_rows_document_company_fk",
    columns: [table.sourceDocumentId, table.companyId],
    foreignColumns: [sourceDocuments.id, sourceDocuments.companyId],
  }),
  foreignKey({
    name: "document_extraction_rows_group_company_fk",
    columns: [table.customerGroupId, table.companyId],
    foreignColumns: [customerGroups.id, customerGroups.companyId],
  }),
  foreignKey({
    name: "document_extraction_rows_customer_scope_fk",
    columns: [table.customerId, table.customerGroupId, table.companyId],
    foreignColumns: [customers.id, customers.customerGroupId, customers.companyId],
  }),
  foreignKey({
    name: "document_extraction_rows_org_unit_scope_fk",
    columns: [table.orgUnitId, table.customerId, table.customerGroupId, table.companyId],
    foreignColumns: [customerOrgUnits.id, customerOrgUnits.customerId, customerOrgUnits.customerGroupId, customerOrgUnits.companyId],
  }),
  foreignKey({
    name: "document_extraction_rows_posted_order_company_fk",
    columns: [table.postedOrderId, table.companyId],
    foreignColumns: [orders.id, orders.companyId],
  }),
  check("document_extraction_rows_source_number_check", sql`${table.sourceRowNumber} > 0`),
  check("document_extraction_rows_type_check", sql`${table.rowType} IN ('detail','subtotal','grand_total')`),
  check("document_extraction_rows_status_check", sql`${table.status} IN ('pending','reviewed','posted','rejected')`),
  check("document_extraction_rows_risk_count_check", sql`${table.riskCount} >= 0`),
  check("document_extraction_rows_customer_scope_check", sql`${table.customerId} IS NULL OR ${table.customerGroupId} IS NOT NULL`),
  check("document_extraction_rows_org_unit_scope_check", sql`${table.orgUnitId} IS NULL OR (${table.customerId} IS NOT NULL AND ${table.customerGroupId} IS NOT NULL)`),
  check("document_extraction_rows_posted_link_check", sql`${table.postedOrderItemId} IS NULL OR ${table.postedOrderId} IS NOT NULL`),
]);

export const orderItems = pgTable("order_items", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  orderId: integer("order_id").notNull().references(() => orders.id),
  extractionRowId: integer("extraction_row_id").references(() => documentExtractionRows.id),
  productId: integer("product_id").references(() => products.id),
  lineNumber: integer("line_number").notNull(),
  productCode: text("product_code"),
  productName: text("product_name").notNull(),
  specification: text("specification"),
  quantity: numeric("quantity", { precision: 18, scale: 4, mode: "number" }).notNull(),
  unit: text("unit"),
  unitPrice: numeric("unit_price", { precision: 18, scale: 4, mode: "number" }).notNull(),
  amountExcludingTax: numeric("amount_excluding_tax", { precision: 18, scale: 2, mode: "number" }).notNull(),
  taxAmount: numeric("tax_amount", { precision: 18, scale: 2, mode: "number" }).notNull(),
  amountIncludingTax: numeric("amount_including_tax", { precision: 18, scale: 2, mode: "number" }).notNull(),
  taxRate: numeric("tax_rate", { precision: 9, scale: 6, mode: "number" }).notNull(),
  sourceDocumentId: text("source_document_id").references(() => sourceDocuments.id),
  sourceRowNumber: integer("source_row_number"),
  customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`),
  salesFieldRules: jsonb("sales_field_rules").notNull().default(sql`'[]'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("order_items_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("order_items_identity_order_company_uidx").on(table.id, table.orderId, table.companyId),
  uniqueIndex("order_items_source_product_uidx").on(table.id, table.orderId, table.companyId, table.productId),
  uniqueIndex("order_items_order_line_uidx").on(table.orderId, table.lineNumber),
  uniqueIndex("order_items_extraction_row_uidx").on(table.extractionRowId).where(sql`${table.extractionRowId} IS NOT NULL`),
  uniqueIndex("order_items_source_row_uidx").on(table.companyId, table.sourceDocumentId, table.sourceRowNumber)
    .where(sql`${table.sourceDocumentId} IS NOT NULL AND ${table.sourceRowNumber} IS NOT NULL`),
  index("order_items_company_product_idx").on(table.companyId, table.productCode),
  foreignKey({
    name: "order_items_order_company_fk",
    columns: [table.orderId, table.companyId],
    foreignColumns: [orders.id, orders.companyId],
  }),
  foreignKey({
    name: "order_items_extraction_row_company_fk",
    columns: [table.extractionRowId, table.companyId],
    foreignColumns: [documentExtractionRows.id, documentExtractionRows.companyId],
  }),
  foreignKey({
    name: "order_items_product_company_fk",
    columns: [table.productId, table.companyId],
    foreignColumns: [products.id, products.companyId],
  }),
  foreignKey({
    name: "order_items_source_document_company_fk",
    columns: [table.sourceDocumentId, table.companyId],
    foreignColumns: [sourceDocuments.id, sourceDocuments.companyId],
  }),
  check("order_items_line_number_check", sql`${table.lineNumber} > 0`),
  check("order_items_quantity_check", sql`${table.quantity} > 0`),
  check("order_items_amounts_check", sql`${table.amountExcludingTax} >= 0 AND ${table.taxAmount} >= 0 AND ${table.amountIncludingTax} >= 0`),
  check("order_items_tax_rate_check", sql`${table.taxRate} >= 0 AND ${table.taxRate} <= 1`),
  check("order_items_source_row_check", sql`(${table.sourceDocumentId} IS NULL AND ${table.sourceRowNumber} IS NULL) OR (${table.sourceDocumentId} IS NOT NULL AND ${table.sourceRowNumber} IS NOT NULL)`),
  check("order_items_extraction_source_check", sql`${table.extractionRowId} IS NULL OR ${table.sourceDocumentId} IS NOT NULL`),
  check("order_items_custom_values_check", sql`jsonb_typeof(${table.customValues}) = 'object'`),
]);

export const salesQuotations = pgTable("sales_quotations", {
  customValuesJson: jsonb("custom_values_json").notNull().default(sql`'{}'::jsonb`),
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), quoteNumber: text("quote_number").notNull(),
  customerGroupId: integer("customer_group_id").notNull(), customerId: integer("customer_id").notNull(), orgUnitId: integer("org_unit_id"), opportunityId: integer("opportunity_id"),
  quoteDate: date("quote_date", { mode: "string" }).notNull(), validUntil: date("valid_until", { mode: "string" }).notNull(), taxRate: numeric("tax_rate", { precision: 9, scale: 6 }).notNull(),
  status: text("status").notNull().default("draft"), revision: integer("revision").notNull().default(1), notes: text("notes").notNull().default(""),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), approvedByUserId: integer("approved_by_user_id").references(() => users.id),
  approvedAt: timestamp("approved_at", { withTimezone: true, mode: "string" }), convertedOrderId: integer("converted_order_id"), createdAt: createdAt(), updatedAt: updatedAt(),
}, table => [
  uniqueIndex("sales_quotations_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("sales_quotations_identity_tax_uidx").on(table.id, table.companyId, table.taxRate),
  uniqueIndex("sales_quotations_company_number_uidx").on(table.companyId, table.quoteNumber),
  uniqueIndex("sales_quotations_converted_order_uidx").on(table.companyId, table.convertedOrderId).where(sql`${table.convertedOrderId} IS NOT NULL`),
  index("sales_quotations_company_status_date_idx").on(table.companyId, table.status, table.quoteDate),
  foreignKey({ name: "sales_quotations_customer_scope_fk", columns: [table.customerId, table.customerGroupId, table.companyId], foreignColumns: [customers.id, customers.customerGroupId, customers.companyId] }),
  foreignKey({ name: "sales_quotations_org_scope_fk", columns: [table.orgUnitId, table.customerId, table.customerGroupId, table.companyId], foreignColumns: [customerOrgUnits.id, customerOrgUnits.customerId, customerOrgUnits.customerGroupId, customerOrgUnits.companyId] }),
  foreignKey({ name: "sales_quotations_opportunity_company_fk", columns: [table.opportunityId, table.companyId], foreignColumns: [crmOpportunities.id, crmOpportunities.companyId] }),
  foreignKey({ name: "sales_quotations_order_company_fk", columns: [table.convertedOrderId, table.companyId], foreignColumns: [orders.id, orders.companyId] }),
  check("sales_quotations_dates_check", sql`${table.quoteDate}>='1900-01-01' AND ${table.validUntil}>=${table.quoteDate}`),
  check("sales_quotations_status_check", sql`${table.status} IN ('draft','submitted','approved','converted','cancelled')`),
  check("sales_quotations_revision_check", sql`${table.revision}>0`), check("sales_quotations_tax_rate_check", sql`${table.taxRate}>=0 AND ${table.taxRate}<=1`),
  check("sales_quotations_conversion_check", sql`(${table.status}='converted')=(${table.convertedOrderId} IS NOT NULL)`),
  check("sales_quotations_approval_check", sql`(${table.approvedByUserId} IS NULL)=(${table.approvedAt} IS NULL) AND (${table.status} NOT IN ('approved','converted') OR ${table.approvedAt} IS NOT NULL)`),
]);
export const salesQuotationLines = pgTable("sales_quotation_lines", {
  customValuesJson: jsonb("custom_values_json").notNull().default(sql`'{}'::jsonb`),
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), quotationId: integer("quotation_id").notNull(),
  lineNumber: integer("line_number").notNull(), productId: integer("product_id").notNull(), productCode: text("product_code").notNull(), productName: text("product_name").notNull(),
  specification: text("specification").notNull().default(""), unit: text("unit").notNull(), quantity: numeric("quantity", { precision: 18, scale: 4 }).notNull(),
  unitPrice: numeric("unit_price", { precision: 18, scale: 4 }).notNull(), taxRate: numeric("tax_rate", { precision: 9, scale: 6 }).notNull(),
  amountExcludingTax: numeric("amount_excluding_tax", { precision: 18, scale: 2 }).notNull(), taxAmount: numeric("tax_amount", { precision: 18, scale: 2 }).notNull(), amountIncludingTax: numeric("amount_including_tax", { precision: 18, scale: 2 }).notNull(), notes: text("notes").notNull().default(""),
}, table => [
  uniqueIndex("sales_quotation_lines_quote_line_uidx").on(table.quotationId, table.lineNumber), index("sales_quotation_lines_company_product_idx").on(table.companyId, table.productId),
  foreignKey({ name: "sales_quotation_lines_quote_tax_fk", columns: [table.quotationId, table.companyId, table.taxRate], foreignColumns: [salesQuotations.id, salesQuotations.companyId, salesQuotations.taxRate] }),
  foreignKey({ name: "sales_quotation_lines_product_company_fk", columns: [table.productId, table.companyId], foreignColumns: [products.id, products.companyId] }),
  check("sales_quotation_lines_number_check", sql`${table.lineNumber}>0`), check("sales_quotation_lines_quantity_check", sql`${table.quantity}>0 AND ${table.unitPrice}>=0`),
  check("sales_quotation_lines_amount_check", sql`${table.amountIncludingTax}>0 AND ${table.amountIncludingTax}=round(${table.quantity}*${table.unitPrice},2) AND ${table.amountExcludingTax}=round(${table.amountIncludingTax}/(1+${table.taxRate}),2) AND ${table.taxAmount}=${table.amountIncludingTax}-${table.amountExcludingTax}`),
]);
export const salesQuotationVersions = pgTable("sales_quotation_versions", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), quotationId: integer("quotation_id").notNull(),
  revision: integer("revision").notNull(), action: text("action").notNull(), reason: text("reason").notNull(), snapshotJson: jsonb("snapshot_json").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, table => [
  uniqueIndex("sales_quotation_versions_revision_uidx").on(table.companyId, table.quotationId, table.revision),
  foreignKey({ name: "sales_quotation_versions_quote_company_fk", columns: [table.quotationId, table.companyId], foreignColumns: [salesQuotations.id, salesQuotations.companyId] }),
  check("sales_quotation_versions_snapshot_check", sql`jsonb_typeof(${table.snapshotJson})='object'`),
]);
export const salesQuotationRequests = pgTable("sales_quotation_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), requestId: text("request_id").notNull(),
  requestHash: text("request_hash").notNull(), actorUserId: integer("actor_user_id").notNull().references(() => users.id), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, table => [uniqueIndex("sales_quotation_requests_request_uidx").on(table.companyId, table.requestId), check("sales_quotation_requests_response_check", sql`jsonb_typeof(${table.responseJson})='object'`)]);

export const salesShipments = pgTable("sales_shipments", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  orderId: integer("order_id").notNull(), inventoryDocumentId: integer("inventory_document_id").notNull(), warehouseId: integer("warehouse_id").notNull(),
  businessDate: date("business_date", { mode: "string" }).notNull(), notes: text("notes").notNull().default(""),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
  creationTransactionId: bigint("creation_transaction_id", { mode: "bigint" }).notNull().default(sql`txid_current()`),
}, table => [
  uniqueIndex("sales_shipments_document_uidx").on(table.inventoryDocumentId),
  uniqueIndex("sales_shipments_order_company_uidx").on(table.id, table.orderId, table.companyId),
  uniqueIndex("sales_shipments_source_uidx").on(table.id, table.orderId, table.inventoryDocumentId, table.companyId),
  index("sales_shipments_company_order_idx").on(table.companyId, table.orderId, table.businessDate),
  foreignKey({ name: "sales_shipments_order_company_fk", columns: [table.orderId, table.companyId], foreignColumns: [orders.id, orders.companyId] }),
  foreignKey({ name: "sales_shipments_inventory_company_fk", columns: [table.inventoryDocumentId, table.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }),
  foreignKey({ name: "sales_shipments_warehouse_company_fk", columns: [table.warehouseId, table.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
]);

export const salesShipmentLines = pgTable("sales_shipment_lines", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  shipmentId: integer("shipment_id").notNull(), orderId: integer("order_id").notNull(), orderItemId: integer("order_item_id").notNull(),
  inventoryDocumentId: integer("inventory_document_id").notNull(), inventoryDocumentLineId: integer("inventory_document_line_id").notNull(), productId: integer("product_id").notNull(),
  quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(), unitCost: numeric("unit_cost", { precision: 20, scale: 6 }).notNull(),
  batchNumber: text("batch_number").notNull().default(""), createdAt: createdAt(),
}, table => [
  uniqueIndex("sales_shipment_lines_shipment_order_line_uidx").on(table.shipmentId, table.orderItemId),
  uniqueIndex("sales_shipment_lines_inventory_line_uidx").on(table.inventoryDocumentLineId),
  uniqueIndex("sales_shipment_lines_return_source_uidx").on(table.id, table.shipmentId, table.companyId, table.productId),
  uniqueIndex("sales_shipment_lines_reservation_source_uidx").on(table.id, table.companyId),
  index("sales_shipment_lines_company_order_idx").on(table.companyId, table.orderId, table.orderItemId),
  foreignKey({ name: "sales_shipment_lines_shipment_source_fk", columns: [table.shipmentId, table.orderId, table.inventoryDocumentId, table.companyId], foreignColumns: [salesShipments.id, salesShipments.orderId, salesShipments.inventoryDocumentId, salesShipments.companyId] }),
  foreignKey({ name: "sales_shipment_lines_order_source_fk", columns: [table.orderItemId, table.orderId, table.companyId, table.productId], foreignColumns: [orderItems.id, orderItems.orderId, orderItems.companyId, orderItems.productId] }),
  foreignKey({ name: "sales_shipment_lines_inventory_source_fk", columns: [table.inventoryDocumentLineId, table.inventoryDocumentId, table.companyId, table.productId], foreignColumns: [inventoryDocumentLines.id, inventoryDocumentLines.documentId, inventoryDocumentLines.companyId, inventoryDocumentLines.productId] }),
  check("sales_shipment_lines_quantity_check", sql`${table.quantity}>0`),
  check("sales_shipment_lines_cost_check", sql`${table.unitCost}>=0`),
]);

export const salesFulfillmentRequests = pgTable("sales_fulfillment_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(), action: text("action").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), orderId: integer("order_id").notNull(), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
  creationTransactionId: bigint("creation_transaction_id", { mode: "bigint" }).notNull().default(sql`txid_current()`),
}, table => [
  uniqueIndex("sales_fulfillment_requests_scope_uidx").on(table.companyId, table.requestId),
  foreignKey({ name: "sales_fulfillment_requests_order_company_fk", columns: [table.orderId, table.companyId], foreignColumns: [orders.id, orders.companyId] }),
  check("sales_fulfillment_requests_action_check", sql`${table.action} IN ('bind_product','ship','reserve_stock','release_stock')`),
  check("sales_fulfillment_requests_response_check", sql`jsonb_typeof(${table.responseJson})='object'`),
]);

// Immutable order-owned reservations and release/consumption facts. Deferred
// request/shipment FKs and event/cache guards are implemented by migration 0060;
// this Drizzle version cannot express DEFERRABLE INITIALLY DEFERRED.
export const salesStockReservations = pgTable("sales_stock_reservations", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull(), orderId: integer("order_id").notNull(),
  orderItemId: integer("order_item_id").notNull(), balanceId: integer("balance_id").notNull(), warehouseId: integer("warehouse_id").notNull(), productId: integer("product_id").notNull(),
  batchNumber: text("batch_number").notNull().default(""), quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(),
  unit: text("unit").notNull(), productCode: text("product_code").notNull(), productName: text("product_name").notNull(), reason: text("reason").notNull(),
  actorUserId: integer("actor_user_id").notNull(), requestId: text("request_id").notNull(), createdAt: createdAt(),
  creationTransactionId: bigint("creation_transaction_id", { mode: "bigint" }).notNull().default(sql`txid_current()`),
}, table => [
  uniqueIndex("sales_stock_reservations_id_company_uidx").on(table.id, table.companyId),
  uniqueIndex("sales_stock_reservations_request_line_uidx").on(table.companyId, table.requestId, table.orderItemId, table.balanceId),
  index("sales_stock_reservations_balance_idx").on(table.companyId, table.balanceId, table.id),
  index("sales_stock_reservations_order_idx").on(table.companyId, table.orderId, table.orderItemId, table.id),
  index("sales_stock_reservations_created_idx").on(table.companyId, table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst()),
  foreignKey({ name: "sales_stock_reservations_company_id_fkey", columns: [table.companyId], foreignColumns: [companies.id] }),
  foreignKey({ name: "sales_stock_reservations_actor_user_id_fkey", columns: [table.actorUserId], foreignColumns: [users.id] }),
  foreignKey({ name: "sales_stock_reservations_order_fk", columns: [table.orderId, table.companyId], foreignColumns: [orders.id, orders.companyId] }),
  foreignKey({ name: "sales_stock_reservations_line_fk", columns: [table.orderItemId, table.orderId, table.companyId, table.productId], foreignColumns: [orderItems.id, orderItems.orderId, orderItems.companyId, orderItems.productId] }),
  foreignKey({ name: "sales_stock_reservations_balance_fk", columns: [table.balanceId, table.companyId], foreignColumns: [inventoryBalances.id, inventoryBalances.companyId] }),
  foreignKey({ name: "sales_stock_reservations_warehouse_fk", columns: [table.warehouseId, table.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
  foreignKey({ name: "sales_stock_reservations_product_fk", columns: [table.productId, table.companyId], foreignColumns: [products.id, products.companyId] }),
  foreignKey({ name: "sales_stock_reservations_member_fk", columns: [table.companyId, table.actorUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  foreignKey({ name: "sales_stock_reservations_request_fk", columns: [table.companyId, table.requestId], foreignColumns: [salesFulfillmentRequests.companyId, salesFulfillmentRequests.requestId] }),
  check("sales_stock_reservations_values_check", sql`${table.quantity}>0 AND ${table.quantity}<100000000000000 AND char_length(btrim(${table.unit})) BETWEEN 1 AND 50
    AND char_length(btrim(${table.productCode})) BETWEEN 1 AND 100 AND char_length(btrim(${table.productName})) BETWEEN 1 AND 500
    AND char_length(btrim(${table.reason})) BETWEEN 4 AND 500 AND ${table.requestId}~'^[A-Za-z0-9_-]{8,100}$' AND char_length(${table.batchNumber})<=100`),
]);

export const salesStockReservationEvents = pgTable("sales_stock_reservation_events", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull(), reservationId: integer("reservation_id").notNull(),
  eventType: text("event_type").notNull(), quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(), shipmentLineId: integer("shipment_line_id"),
  reason: text("reason").notNull(), actorUserId: integer("actor_user_id").notNull(), requestId: text("request_id").notNull(), createdAt: createdAt(),
  creationTransactionId: bigint("creation_transaction_id", { mode: "bigint" }).notNull().default(sql`txid_current()`),
}, table => [
  uniqueIndex("sales_stock_reservation_events_request_uidx").on(table.companyId, table.requestId, table.reservationId),
  index("sales_stock_reservation_events_source_idx").on(table.companyId, table.reservationId, table.id),
  index("sales_stock_reservation_events_shipment_idx").on(table.companyId, table.shipmentLineId).where(sql`${table.shipmentLineId} IS NOT NULL`),
  foreignKey({ name: "sales_stock_reservation_events_company_id_fkey", columns: [table.companyId], foreignColumns: [companies.id] }),
  foreignKey({ name: "sales_stock_reservation_events_actor_user_id_fkey", columns: [table.actorUserId], foreignColumns: [users.id] }),
  foreignKey({ name: "sales_stock_reservation_events_source_fk", columns: [table.reservationId, table.companyId], foreignColumns: [salesStockReservations.id, salesStockReservations.companyId] }),
  foreignKey({ name: "sales_stock_reservation_events_shipment_fk", columns: [table.shipmentLineId, table.companyId], foreignColumns: [salesShipmentLines.id, salesShipmentLines.companyId] }),
  foreignKey({ name: "sales_stock_reservation_events_member_fk", columns: [table.companyId, table.actorUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  foreignKey({ name: "sales_stock_reservation_events_request_fk", columns: [table.companyId, table.requestId], foreignColumns: [salesFulfillmentRequests.companyId, salesFulfillmentRequests.requestId] }),
  check("sales_stock_reservation_events_values_check", sql`${table.quantity}>0 AND ${table.quantity}<100000000000000 AND char_length(btrim(${table.reason})) BETWEEN 4 AND 500
    AND ${table.requestId}~'^[A-Za-z0-9_-]{8,100}$' AND ((${table.eventType}='release' AND ${table.shipmentLineId} IS NULL) OR (${table.eventType}='consume' AND ${table.shipmentLineId} IS NOT NULL))`),
]);

export const inventoryReturns = pgTable("inventory_returns", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  returnNumber: text("return_number").notNull(), kind: text("kind").notNull(), sourceType: text("source_type").notNull(),
  salesShipmentId: integer("sales_shipment_id"), purchaseReceiptId: integer("purchase_receipt_id"), orderId: integer("order_id"), purchaseOrderId: integer("purchase_order_id"),
  inventoryDocumentId: integer("inventory_document_id").notNull(), warehouseId: integer("warehouse_id").notNull(), sourceNumber: text("source_number").notNull(), partyName: text("party_name").notNull(),
  businessDate: date("business_date", { mode: "string" }).notNull(), reason: text("reason").notNull(),
  amountExcludingTax: numeric("amount_excluding_tax", { precision: 30, scale: 2 }).notNull().default("0"), taxAmount: numeric("tax_amount", { precision: 30, scale: 2 }).notNull().default("0"),
  amountIncludingTax: numeric("amount_including_tax", { precision: 30, scale: 2 }).notNull().default("0"), stockCostAmount: numeric("stock_cost_amount", { precision: 30, scale: 2 }).notNull().default("0"),
  financialStatus: text("financial_status").notNull().default("pending_financial_processing"), createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, table => [
  uniqueIndex("inventory_returns_identity_company_uidx").on(table.id, table.companyId), uniqueIndex("inventory_returns_company_number_uidx").on(table.companyId, table.returnNumber),
  uniqueIndex("inventory_returns_document_uidx").on(table.inventoryDocumentId), uniqueIndex("inventory_returns_sales_source_uidx").on(table.id, table.salesShipmentId, table.companyId),
  uniqueIndex("inventory_returns_purchase_source_uidx").on(table.id, table.purchaseReceiptId, table.companyId), uniqueIndex("inventory_returns_inventory_source_uidx").on(table.id, table.inventoryDocumentId, table.companyId),
  index("inventory_returns_company_date_idx").on(table.companyId, table.kind, table.businessDate), index("inventory_returns_order_idx").on(table.companyId, table.orderId), index("inventory_returns_receipt_idx").on(table.companyId, table.purchaseReceiptId),
  foreignKey({ name: "inventory_returns_sales_source_fk", columns: [table.salesShipmentId, table.orderId, table.companyId], foreignColumns: [salesShipments.id, salesShipments.orderId, salesShipments.companyId] }),
  foreignKey({ name: "inventory_returns_purchase_source_fk", columns: [table.purchaseReceiptId, table.purchaseOrderId, table.companyId], foreignColumns: [purchaseReceipts.id, purchaseReceipts.purchaseOrderId, purchaseReceipts.companyId] }),
  foreignKey({ name: "inventory_returns_document_company_fk", columns: [table.inventoryDocumentId, table.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }),
  foreignKey({ name: "inventory_returns_warehouse_company_fk", columns: [table.warehouseId, table.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
  check("inventory_returns_source_check", sql`(${table.kind}='sales_return' AND ${table.sourceType}='sales_shipment' AND ${table.salesShipmentId} IS NOT NULL AND ${table.orderId} IS NOT NULL AND ${table.purchaseReceiptId} IS NULL AND ${table.purchaseOrderId} IS NULL) OR (${table.kind}='purchase_return' AND ${table.sourceType}='purchase_receipt' AND ${table.purchaseReceiptId} IS NOT NULL AND ${table.purchaseOrderId} IS NOT NULL AND ${table.salesShipmentId} IS NULL AND ${table.orderId} IS NULL)`),
  check("inventory_returns_reason_check", sql`char_length(btrim(${table.reason})) BETWEEN 4 AND 500`),
  check("inventory_returns_amount_check", sql`${table.amountExcludingTax}>=0 AND ${table.taxAmount}>=0 AND ${table.amountIncludingTax}=${table.amountExcludingTax}+${table.taxAmount} AND ${table.stockCostAmount}>=0`),
  check("inventory_returns_financial_check", sql`${table.financialStatus} IN ('pending_financial_processing','processed')`),
]);

export const inventoryReturnLines = pgTable("inventory_return_lines", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), returnId: integer("return_id").notNull(), kind: text("kind").notNull(),
  salesShipmentId: integer("sales_shipment_id"), purchaseReceiptId: integer("purchase_receipt_id"), salesShipmentLineId: integer("sales_shipment_line_id"), purchaseReceiptLineId: integer("purchase_receipt_line_id"),
  inventoryDocumentId: integer("inventory_document_id").notNull(), inventoryDocumentLineId: integer("inventory_document_line_id").notNull(), productId: integer("product_id").notNull(),
  productCode: text("product_code").notNull(), productName: text("product_name").notNull(), unit: text("unit").notNull(), batchNumber: text("batch_number").notNull(),
  quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(), sourceQuantity: numeric("source_quantity", { precision: 20, scale: 6 }).notNull(), returnedQuantityBefore: numeric("returned_quantity_before", { precision: 20, scale: 6 }).notNull(),
  sourceAmountExcludingTax: numeric("source_amount_excluding_tax", { precision: 30, scale: 2 }).notNull(), sourceTaxAmount: numeric("source_tax_amount", { precision: 30, scale: 2 }).notNull(),
  unitCost: numeric("unit_cost", { precision: 20, scale: 6 }).notNull(), originalUnitCost: numeric("original_unit_cost", { precision: 20, scale: 6 }).notNull(),
  amountExcludingTax: numeric("amount_excluding_tax", { precision: 30, scale: 2 }).notNull(), taxAmount: numeric("tax_amount", { precision: 30, scale: 2 }).notNull(), amountIncludingTax: numeric("amount_including_tax", { precision: 30, scale: 2 }).notNull(),
  stockCostAmount: numeric("stock_cost_amount", { precision: 30, scale: 2 }).notNull(), createdAt: createdAt(),
}, table => [
  uniqueIndex("inventory_return_lines_inventory_line_uidx").on(table.inventoryDocumentLineId),
  uniqueIndex("inventory_return_lines_sales_line_uidx").on(table.returnId, table.salesShipmentLineId).where(sql`${table.salesShipmentLineId} IS NOT NULL`),
  uniqueIndex("inventory_return_lines_purchase_line_uidx").on(table.returnId, table.purchaseReceiptLineId).where(sql`${table.purchaseReceiptLineId} IS NOT NULL`),
  index("inventory_return_lines_sales_source_idx").on(table.companyId, table.salesShipmentLineId), index("inventory_return_lines_purchase_source_idx").on(table.companyId, table.purchaseReceiptLineId),
  foreignKey({ name: "inventory_return_lines_header_company_fk", columns: [table.returnId, table.companyId], foreignColumns: [inventoryReturns.id, inventoryReturns.companyId] }),
  foreignKey({ name: "inventory_return_lines_sales_header_fk", columns: [table.returnId, table.salesShipmentId, table.companyId], foreignColumns: [inventoryReturns.id, inventoryReturns.salesShipmentId, inventoryReturns.companyId] }),
  foreignKey({ name: "inventory_return_lines_purchase_header_fk", columns: [table.returnId, table.purchaseReceiptId, table.companyId], foreignColumns: [inventoryReturns.id, inventoryReturns.purchaseReceiptId, inventoryReturns.companyId] }),
  foreignKey({ name: "inventory_return_lines_sales_source_fk", columns: [table.salesShipmentLineId, table.salesShipmentId, table.companyId, table.productId], foreignColumns: [salesShipmentLines.id, salesShipmentLines.shipmentId, salesShipmentLines.companyId, salesShipmentLines.productId] }),
  foreignKey({ name: "inventory_return_lines_purchase_source_fk", columns: [table.purchaseReceiptLineId, table.purchaseReceiptId, table.companyId, table.productId], foreignColumns: [purchaseReceiptLines.id, purchaseReceiptLines.receiptId, purchaseReceiptLines.companyId, purchaseReceiptLines.productId] }),
  foreignKey({ name: "inventory_return_lines_inventory_header_fk", columns: [table.returnId, table.inventoryDocumentId, table.companyId], foreignColumns: [inventoryReturns.id, inventoryReturns.inventoryDocumentId, inventoryReturns.companyId] }),
  foreignKey({ name: "inventory_return_lines_inventory_source_fk", columns: [table.inventoryDocumentLineId, table.inventoryDocumentId, table.companyId, table.productId], foreignColumns: [inventoryDocumentLines.id, inventoryDocumentLines.documentId, inventoryDocumentLines.companyId, inventoryDocumentLines.productId] }),
  check("inventory_return_lines_kind_check", sql`(${table.kind}='sales_return' AND ${table.salesShipmentId} IS NOT NULL AND ${table.salesShipmentLineId} IS NOT NULL AND ${table.purchaseReceiptId} IS NULL AND ${table.purchaseReceiptLineId} IS NULL) OR (${table.kind}='purchase_return' AND ${table.purchaseReceiptId} IS NOT NULL AND ${table.purchaseReceiptLineId} IS NOT NULL AND ${table.salesShipmentId} IS NULL AND ${table.salesShipmentLineId} IS NULL)`),
  check("inventory_return_lines_quantity_check", sql`${table.quantity}>0 AND ${table.sourceQuantity}>0 AND ${table.returnedQuantityBefore}>=0 AND ${table.returnedQuantityBefore}+${table.quantity}<=${table.sourceQuantity}`),
  check("inventory_return_lines_cost_check", sql`${table.unitCost}>=0 AND ${table.originalUnitCost}>=0 AND ${table.stockCostAmount}=ROUND(${table.quantity}*${table.unitCost},2)`),
  check("inventory_return_lines_amount_check", sql`${table.sourceAmountExcludingTax}>=0 AND ${table.sourceTaxAmount}>=0 AND ${table.amountExcludingTax}=ROUND((${table.returnedQuantityBefore}+${table.quantity})/${table.sourceQuantity}*${table.sourceAmountExcludingTax},2)-ROUND(${table.returnedQuantityBefore}/${table.sourceQuantity}*${table.sourceAmountExcludingTax},2) AND ${table.taxAmount}=ROUND((${table.returnedQuantityBefore}+${table.quantity})/${table.sourceQuantity}*${table.sourceTaxAmount},2)-ROUND(${table.returnedQuantityBefore}/${table.sourceQuantity}*${table.sourceTaxAmount},2) AND ${table.amountIncludingTax}=${table.amountExcludingTax}+${table.taxAmount}`),
]);

export const inventoryReturnRequests = pgTable("inventory_return_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), returnId: integer("return_id").notNull(), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, table => [
  uniqueIndex("inventory_return_requests_scope_uidx").on(table.companyId, table.requestId),
  foreignKey({ name: "inventory_return_requests_return_company_fk", columns: [table.returnId, table.companyId], foreignColumns: [inventoryReturns.id, inventoryReturns.companyId] }),
  check("inventory_return_requests_response_check", sql`jsonb_typeof(${table.responseJson})='object'`),
]);

// Operational settlement ledger; records facts only and never initiates bank transfers.
export const cashAccounts = pgTable("cash_accounts", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  code: text("code").notNull(), name: text("name").notNull(), accountType: text("account_type").notNull(),
  currency: text("currency").notNull().default("CNY"), status: text("status").notNull().default("active"),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, table => [
  uniqueIndex("cash_accounts_identity_company_uidx").on(table.id, table.companyId), uniqueIndex("cash_accounts_company_code_uidx").on(table.companyId, table.code),
  check("cash_accounts_type_check", sql`${table.accountType} IN ('cash','bank')`), check("cash_accounts_currency_check", sql`${table.currency}='CNY'`),
  check("cash_accounts_status_check", sql`${table.status} IN ('active','archived')`),
]);

export const customModules = pgTable("custom_modules", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  name: text("name").notNull(), definition: jsonb("definition").notNull(),
  status: text("status").notNull().default("active"), revision: integer("revision").notNull().default(1),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [
  uniqueIndex("custom_modules_identity").on(t.id, t.companyId),
  uniqueIndex("custom_modules_name").on(t.companyId, sql`lower(${t.name})`),
  check("custom_modules_status_check",sql`${t.status} IN ('active','archived')`),
]);

export const customModuleRecords = pgTable("custom_module_records", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  moduleId: integer("module_id").notNull(), revision: integer("revision").notNull(),
  definition: jsonb("definition").notNull(), valuesJson: jsonb("values_json").notNull(),
  requestId: text("request_id").notNull(), mode: text("mode").notNull(), status: text("status").notNull(),
  businessDate: date("business_date", { mode: "string" }).notNull(), dueDate: date("due_date", { mode: "string" }),
  partyName: text("party_name").notNull().default(""), amount: numeric("amount",{precision:18,scale:4}),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id),
  approvedByUserId: integer("approved_by_user_id").references(() => users.id),
  createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [
  foreignKey({name:"custom_module_records_tenant", columns:[t.moduleId,t.companyId], foreignColumns:[customModules.id,customModules.companyId]}),
  uniqueIndex("custom_module_records_identity").on(t.id,t.companyId),
  uniqueIndex("custom_module_records_request").on(t.companyId,t.moduleId,t.requestId),
  index("custom_module_records_dates").on(t.companyId,t.moduleId,t.businessDate.desc(),t.id.desc()),
  check("custom_module_records_mode_check",sql`${t.mode} IN ('record','stat','receivable','payable')`),
  check("custom_module_records_state",sql`(${t.mode} IN ('record','stat') AND ${t.status} IN ('recorded','void') AND (${t.mode}='record')=(${t.amount} IS NULL))
    OR (${t.mode} IN ('receivable','payable') AND ${t.status} IN ('pending','posted','void') AND ${t.partyName}<>''
      AND ${t.dueDate} IS NOT NULL AND ${t.dueDate}>=${t.businessDate} AND ${t.amount} IS NOT NULL AND ${t.amount}>0 AND ${t.amount}=round(${t.amount},2))`),
]);

export const settlementBills = pgTable("settlement_bills", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  billNumber: text("bill_number").notNull(), direction: text("direction").notNull(), sourceType: text("source_type").notNull(),
  orderId: integer("order_id"), purchaseReceiptId: integer("purchase_receipt_id"), moduleRecordId: integer("module_record_id"), sourceNumber: text("source_number").notNull(), partyName: text("party_name").notNull(),
  businessDate: date("business_date", { mode: "string" }).notNull(), dueDate: date("due_date", { mode: "string" }),
  amount: numeric("amount", { precision: 20, scale: 2 }).notNull(), status: text("status").notNull().default("open"),
  notes: text("notes").notNull().default(""), cancelReason: text("cancel_reason"), revision: integer("revision").notNull().default(1),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(), updatedAt: updatedAt(),
}, table => [
  uniqueIndex("settlement_bills_identity_company_uidx").on(table.id, table.companyId), uniqueIndex("settlement_bills_company_number_uidx").on(table.companyId, table.billNumber),
  index("settlement_bills_order_idx").on(table.companyId, table.orderId, table.status), index("settlement_bills_receipt_idx").on(table.companyId, table.purchaseReceiptId, table.status),
  index("settlement_bills_date_idx").on(table.companyId, table.direction, table.businessDate),
  foreignKey({ name: "settlement_bills_order_company_fk", columns: [table.orderId, table.companyId], foreignColumns: [orders.id, orders.companyId] }),
  foreignKey({ name: "settlement_bills_receipt_company_fk", columns: [table.purchaseReceiptId, table.companyId], foreignColumns: [purchaseReceipts.id, purchaseReceipts.companyId] }),
  foreignKey({ name: "settlement_bills_module_company_fk", columns: [table.moduleRecordId, table.companyId], foreignColumns: [customModuleRecords.id, customModuleRecords.companyId] }),
  uniqueIndex("settlement_bills_module_company_uidx").on(table.companyId,table.moduleRecordId).where(sql`${table.moduleRecordId} IS NOT NULL`),
  check("settlement_bills_source_check", sql`(${table.direction}='receivable' AND ${table.sourceType}='sales_order' AND ${table.orderId} IS NOT NULL AND ${table.purchaseReceiptId} IS NULL AND ${table.moduleRecordId} IS NULL)
    OR (${table.direction}='payable' AND ${table.sourceType}='purchase_receipt' AND ${table.orderId} IS NULL AND ${table.purchaseReceiptId} IS NOT NULL AND ${table.moduleRecordId} IS NULL)
    OR (${table.direction} IN ('receivable','payable') AND ${table.sourceType}='module_record' AND ${table.orderId} IS NULL AND ${table.purchaseReceiptId} IS NULL AND ${table.moduleRecordId} IS NOT NULL)`),
  check("settlement_bills_amount_check", sql`${table.amount}>0`), check("settlement_bills_status_check", sql`${table.status} IN ('open','cancelled')`),
  check("settlement_bills_revision_check", sql`${table.revision}>0`), check("settlement_bills_due_date_check", sql`${table.dueDate} IS NULL OR ${table.dueDate}>=${table.businessDate}`),
  check("settlement_bills_cancel_check", sql`${table.status}<>'cancelled' OR (${table.cancelReason} IS NOT NULL AND char_length(btrim(${table.cancelReason})) BETWEEN 4 AND 500)`),
]);

export const orderOpeningBalances = pgTable("order_opening_balances", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  orderId: integer("order_id").notNull(), billId: integer("bill_id").notNull(), cutoffDate: date("cutoff_date", { mode: "string" }).notNull(),
  outstandingAmount: numeric("outstanding_amount", { precision: 20, scale: 2 }).notNull(), originalPaymentStatus: text("original_payment_status").notNull(),
  sourceReference: text("source_reference").notNull(), reason: text("reason").notNull(), status: text("status").notNull().default("active"),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
  voidedByUserId: integer("voided_by_user_id").references(() => users.id), voidedAt: timestamp("voided_at", { withTimezone: true, mode: "string" }), voidReason: text("void_reason"),
}, table => [
  foreignKey({ name: "order_opening_order_company_fk", columns: [table.orderId, table.companyId], foreignColumns: [orders.id, orders.companyId] }),
  foreignKey({ name: "order_opening_bill_company_fk", columns: [table.billId, table.companyId], foreignColumns: [settlementBills.id, settlementBills.companyId] }),
  uniqueIndex("order_opening_active_order_uidx").on(table.companyId, table.orderId).where(sql`${table.status}='active'`),
  uniqueIndex("order_opening_bill_uidx").on(table.companyId, table.billId), index("order_opening_history_idx").on(table.companyId, table.orderId, table.id),
  check("order_opening_balances_outstanding_amount_check", sql`${table.outstandingAmount}>0`),
  check("order_opening_balances_source_reference_check", sql`char_length(btrim(${table.sourceReference})) BETWEEN 1 AND 200`),
  check("order_opening_balances_reason_check", sql`char_length(btrim(${table.reason})) BETWEEN 4 AND 500`),
  check("order_opening_balances_status_check", sql`${table.status} IN ('active','void')`),
  check("order_opening_void_check", sql`(${table.status}='active' AND ${table.voidedAt} IS NULL AND ${table.voidedByUserId} IS NULL AND ${table.voidReason} IS NULL) OR (${table.status}='void' AND ${table.voidedAt} IS NOT NULL AND ${table.voidedByUserId} IS NOT NULL AND char_length(btrim(${table.voidReason})) BETWEEN 4 AND 500)`),
]);

export const orderOpeningRequests = pgTable("order_opening_requests", {
  companyId: integer("company_id").notNull().references(() => companies.id), requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, table => [primaryKey({ name: "order_opening_requests_pkey", columns: [table.companyId, table.requestId] })]);

export const settlementPayments = pgTable("settlement_payments", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  billId: integer("bill_id").notNull(), accountId: integer("account_id").notNull(), eventType: text("event_type").notNull(), amount: numeric("amount", { precision: 20, scale: 2 }).notNull(),
  businessDate: date("business_date", { mode: "string" }).notNull(), reference: text("reference").notNull().default(""), notes: text("notes").notNull().default(""),
  reason: text("reason"), reversalOfId: integer("reversal_of_id"), createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, table => [
  uniqueIndex("settlement_payments_reversal_uidx").on(table.reversalOfId).where(sql`${table.reversalOfId} IS NOT NULL`),
  uniqueIndex("settlement_payments_identity_amount_uidx").on(table.id, table.billId, table.accountId, table.companyId, table.amount),
  index("settlement_payments_bill_idx").on(table.companyId, table.billId, table.businessDate), index("settlement_payments_account_idx").on(table.companyId, table.accountId, table.businessDate),
  foreignKey({ name: "settlement_payments_bill_company_fk", columns: [table.billId, table.companyId], foreignColumns: [settlementBills.id, settlementBills.companyId] }),
  foreignKey({ name: "settlement_payments_account_company_fk", columns: [table.accountId, table.companyId], foreignColumns: [cashAccounts.id, cashAccounts.companyId] }),
  foreignKey({ name: "settlement_payments_reversal_source_fk", columns: [table.reversalOfId, table.billId, table.accountId, table.companyId, table.amount], foreignColumns: [table.id, table.billId, table.accountId, table.companyId, table.amount] }),
  check("settlement_payments_amount_check", sql`${table.amount}>0`),
  check("settlement_payments_event_check", sql`(${table.eventType}='payment' AND ${table.reversalOfId} IS NULL) OR (${table.eventType}='refund' AND ${table.reversalOfId} IS NULL AND ${table.reason} IS NOT NULL AND char_length(btrim(${table.reason})) BETWEEN 4 AND 500) OR (${table.eventType} IN ('reversal','refund_reversal') AND ${table.reversalOfId} IS NOT NULL AND ${table.reversalOfId}<>${table.id} AND ${table.reason} IS NOT NULL AND char_length(btrim(${table.reason})) BETWEEN 4 AND 500)`),
]);

export const settlementRequests = pgTable("settlement_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(), action: text("action").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, table => [
  uniqueIndex("settlement_requests_scope_uidx").on(table.companyId, table.requestId),
  check("settlement_requests_action_check", sql`${table.action} IN ('create_account','create_bill','pay','reverse_payment','refund','reverse_refund','cancel_bill')`),
  check("settlement_requests_response_check", sql`jsonb_typeof(${table.responseJson})='object'`),
]);

export const operationRequestFences = pgTable("operation_request_fences", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  module: text("module").notNull(), actorUserId: integer("actor_user_id").notNull().references(() => users.id),
  requestId: text("request_id").notNull(), createdAt: createdAt(),
}, table => [
  uniqueIndex("operation_request_fences_scope_uidx").on(table.companyId, table.module, table.actorUserId, table.requestId),
  check("operation_request_fences_identity_check", sql`${table.requestId}~'^[A-Za-z0-9_-]{8,100}$'`),
  check("operation_request_fences_module_check", sql`${table.module} IN('sales_fulfillment','settlements','warehouse_locations')`),
]);

export const settlementReturnCredits = pgTable("settlement_return_credits", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  creditNumber: text("credit_number").notNull(), returnId: integer("return_id").notNull(), kind: text("kind").notNull(),
  orderId: integer("order_id"), purchaseReceiptId: integer("purchase_receipt_id"), businessDate: date("business_date", { mode: "string" }).notNull(),
  amount: numeric("amount", { precision: 30, scale: 2 }).notNull(), reason: text("reason").notNull(),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, table => [
  uniqueIndex("settlement_return_credits_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("settlement_return_credits_number_uidx").on(table.companyId, table.creditNumber),
  uniqueIndex("settlement_return_credits_return_uidx").on(table.returnId),
  index("settlement_return_credits_order_idx").on(table.companyId, table.orderId),
  index("settlement_return_credits_receipt_idx").on(table.companyId, table.purchaseReceiptId),
  foreignKey({ name: "settlement_return_credits_return_fk", columns: [table.returnId, table.companyId], foreignColumns: [inventoryReturns.id, inventoryReturns.companyId] }),
  foreignKey({ name: "settlement_return_credits_order_fk", columns: [table.orderId, table.companyId], foreignColumns: [orders.id, orders.companyId] }),
  foreignKey({ name: "settlement_return_credits_receipt_fk", columns: [table.purchaseReceiptId, table.companyId], foreignColumns: [purchaseReceipts.id, purchaseReceipts.companyId] }),
  check("settlement_return_credits_source_check", sql`(${table.kind}='sales_return' AND ${table.orderId} IS NOT NULL AND ${table.purchaseReceiptId} IS NULL) OR (${table.kind}='purchase_return' AND ${table.orderId} IS NULL AND ${table.purchaseReceiptId} IS NOT NULL)`),
  check("settlement_return_credits_amount_check", sql`${table.amount}>=0`),
  check("settlement_return_credits_reason_check", sql`char_length(btrim(${table.reason})) BETWEEN 4 AND 500`),
]);

export const settlementCreditAllocations = pgTable("settlement_credit_allocations", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  creditId: integer("credit_id").notNull(), billId: integer("bill_id").notNull(), amount: numeric("amount", { precision: 20, scale: 2 }).notNull(), createdAt: createdAt(),
}, table => [
  uniqueIndex("settlement_credit_allocations_bill_credit_uidx").on(table.creditId, table.billId),
  index("settlement_credit_allocations_bill_idx").on(table.companyId, table.billId),
  foreignKey({ name: "settlement_credit_allocations_credit_fk", columns: [table.creditId, table.companyId], foreignColumns: [settlementReturnCredits.id, settlementReturnCredits.companyId] }),
  foreignKey({ name: "settlement_credit_allocations_bill_fk", columns: [table.billId, table.companyId], foreignColumns: [settlementBills.id, settlementBills.companyId] }),
  check("settlement_credit_allocations_amount_check", sql`${table.amount}>0`),
]);

export const invoiceRequests = pgTable("invoice_requests", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  orderId: integer("order_id").notNull().references(() => orders.id),
  requestNumber: text("request_number").notNull().unique(),
  invoiceType: text("invoice_type").notNull(),
  buyerName: text("buyer_name").notNull(),
  buyerTaxNumber: text("buyer_tax_number").notNull(),
  buyerAddressPhone: text("buyer_address_phone").notNull(),
  buyerBankName: text("buyer_bank_name").notNull(),
  buyerBankAccount: text("buyer_bank_account").notNull(),
  amountIncludingTax: numeric("amount_including_tax", { precision: 18, scale: 2, mode: "number" }).notNull(),
  taxAmount: numeric("tax_amount", { precision: 18, scale: 2, mode: "number" }).notNull(),
  itemsJson: text("items_json").notNull().default("[]"),
  notes: text("notes"),
  status: text("status").notNull().default("requested"),
  invoiceNumber: text("invoice_number"),
  requestedBy: text("requested_by").notNull(),
  requestedAt: timestamp("requested_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  issuedAt: timestamp("issued_at", { withTimezone: true, mode: "string" }),
}, (table) => [
  index("invoice_requests_company_status_idx").on(table.companyId, table.status),
  index("invoice_requests_order_idx").on(table.orderId),
  uniqueIndex("invoice_requests_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("invoice_requests_identity_order_company_uidx").on(table.id, table.orderId, table.companyId),
  uniqueIndex("invoice_requests_invoice_number_uidx").on(table.companyId, table.invoiceNumber).where(sql`${table.invoiceNumber} IS NOT NULL`),
  uniqueIndex("invoice_requests_active_order_uidx").on(table.orderId).where(sql`${table.status} IN ('requested','issued')`),
  foreignKey({
    name: "invoice_requests_order_company_fk",
    columns: [table.orderId, table.companyId],
    foreignColumns: [orders.id, orders.companyId],
  }),
  check("invoice_requests_status_check", sql`${table.status} IN ('requested','issued','rejected','cancelled','red_flushed')`),
  check("invoice_requests_amounts_check", sql`${table.amountIncludingTax} >= 0 AND ${table.taxAmount} >= 0`),
]);

export const invoiceProviderConfigs = pgTable("invoice_provider_configs", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().unique().references(() => companies.id),
  name: text("name").notNull().default("人工开票"),
  provider: text("provider").notNull().default("manual"),
  baseUrl: text("base_url").notNull().default(""),
  submitPath: text("submit_path").notNull().default("/api/invoices"),
  statusPathTemplate: text("status_path_template").notNull().default("/api/invoices/{externalRequestId}"),
  testPath: text("test_path").notNull().default("/health"),
  authType: text("auth_type").notNull().default("none"),
  authHeaderName: text("auth_header_name").notNull().default("X-API-Key"),
  credentialEncrypted: text("credential_encrypted").notNull().default(""),
  signingSecretEncrypted: text("signing_secret_encrypted").notNull().default(""),
  enabled: integer("enabled").notNull().default(0),
  timeoutSeconds: integer("timeout_seconds").notNull().default(30),
  lastTestedAt: timestamp("last_tested_at", { withTimezone: true, mode: "string" }),
  lastTestStatus: text("last_test_status").notNull().default("not_tested"),
  lastTestMessage: text("last_test_message").notNull().default(""),
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("invoice_provider_configs_identity_company_uidx").on(table.id, table.companyId),
  check("invoice_provider_configs_provider_check", sql`${table.provider} IN ('manual','mock','generic_http')`),
  check("invoice_provider_configs_auth_type_check", sql`${table.authType} IN ('none','bearer','api_key_header','basic')`),
  check("invoice_provider_configs_enabled_check", sql`${table.enabled} IN (0, 1)`),
  check("invoice_provider_configs_test_status_check", sql`${table.lastTestStatus} IN ('not_tested','success','failed')`),
  check("invoice_provider_configs_timeout_check", sql`${table.timeoutSeconds} BETWEEN 5 AND 120`),
]);

export const emailServiceConfigs = pgTable("email_service_configs", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().unique().references(() => companies.id),
  name: text("name").notNull().default("公司邮件服务"),
  host: text("host").notNull(),
  port: integer("port").notNull().default(587),
  security: text("security").notNull().default("starttls"),
  authMode: text("auth_mode").notNull().default("password"),
  username: text("username").notNull().default(""),
  passwordEncrypted: text("password_encrypted").notNull().default(""),
  fromName: text("from_name").notNull(),
  fromEmail: text("from_email").notNull(),
  replyTo: text("reply_to").notNull().default(""),
  enabled: integer("enabled").notNull().default(0),
  timeoutSeconds: integer("timeout_seconds").notNull().default(30),
  lastTestedAt: timestamp("last_tested_at", { withTimezone: true, mode: "string" }),
  lastTestStatus: text("last_test_status").notNull().default("not_tested"),
  lastTestMessage: text("last_test_message").notNull().default(""),
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("email_service_configs_identity_company_uidx").on(table.id, table.companyId),
  check("email_service_configs_security_check", sql`${table.security} IN ('tls','starttls')`),
  check("email_service_configs_auth_mode_check", sql`${table.authMode} IN ('none','password')`),
  check("email_service_configs_enabled_check", sql`${table.enabled} IN (0, 1)`),
  check("email_service_configs_port_check", sql`${table.port} BETWEEN 1 AND 65535`),
  check("email_service_configs_timeout_check", sql`${table.timeoutSeconds} BETWEEN 5 AND 60`),
  check("email_service_configs_test_status_check", sql`${table.lastTestStatus} IN ('not_tested','success','failed')`),
]);

export const emailDeliveryLogs = pgTable("email_delivery_logs", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  emailConfigId: integer("email_config_id").notNull().references(() => emailServiceConfigs.id),
  invoiceRequestId: integer("invoice_request_id").references(() => invoiceRequests.id),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id),
  purpose: text("purpose").notNull(),
  recipientEmail: text("recipient_email").notNull(),
  subject: text("subject").notNull(),
  contentHash: text("content_hash").notNull().default(""),
  idempotencyKey: text("idempotency_key").notNull(),
  configRevision: integer("config_revision").notNull(),
  status: text("status").notNull().default("sending"),
  messageId: text("message_id"),
  errorCode: text("error_code"),
  errorMessageSafe: text("error_message_safe"),
  sentAt: timestamp("sent_at", { withTimezone: true, mode: "string" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  index("email_delivery_logs_company_created_idx").on(table.companyId, table.createdAt),
  index("email_delivery_logs_invoice_created_idx").on(table.invoiceRequestId, table.createdAt),
  uniqueIndex("email_delivery_logs_company_idempotency_uidx").on(table.companyId, table.idempotencyKey),
  foreignKey({
    name: "email_delivery_logs_config_company_fk",
    columns: [table.emailConfigId, table.companyId],
    foreignColumns: [emailServiceConfigs.id, emailServiceConfigs.companyId],
  }),
  foreignKey({
    name: "email_delivery_logs_invoice_company_fk",
    columns: [table.invoiceRequestId, table.companyId],
    foreignColumns: [invoiceRequests.id, invoiceRequests.companyId],
  }),
  check("email_delivery_logs_purpose_check", sql`${table.purpose} IN ('test','invoice')`),
  check("email_delivery_logs_purpose_invoice_check", sql`(${table.purpose} = 'test' AND ${table.invoiceRequestId} IS NULL) OR (${table.purpose} = 'invoice' AND ${table.invoiceRequestId} IS NOT NULL)`),
  check("email_delivery_logs_status_check", sql`${table.status} IN ('sending','sent','failed','unknown')`),
  check("email_delivery_logs_content_hash_check", sql`${table.contentHash} = '' OR ${table.contentHash} ~ '^[0-9a-f]{64}$'`),
]);

export const invoiceDeliveries = pgTable("invoice_deliveries", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  invoiceRequestId: integer("invoice_request_id").notNull().unique().references(() => invoiceRequests.id),
  providerConfigId: integer("provider_config_id").notNull().references(() => invoiceProviderConfigs.id),
  provider: text("provider").notNull(),
  configRevision: integer("config_revision").notNull(),
  baseUrl: text("base_url").notNull().default(""),
  submitPath: text("submit_path").notNull().default(""),
  statusPathTemplate: text("status_path_template").notNull().default(""),
  authType: text("auth_type").notNull().default("none"),
  authHeaderName: text("auth_header_name").notNull().default("X-API-Key"),
  timeoutSeconds: integer("timeout_seconds").notNull().default(30),
  credentialEncrypted: text("credential_encrypted").notNull().default(""),
  signingSecretEncrypted: text("signing_secret_encrypted").notNull().default(""),
  payloadSnapshotEncrypted: text("payload_snapshot_encrypted").notNull().default(""),
  payloadHash: text("payload_hash").notNull().default(""),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  providerRequestId: text("provider_request_id"),
  providerInvoiceNumber: text("provider_invoice_number"),
  status: text("status").notNull().default("pending"),
  attemptCount: integer("attempt_count").notNull().default(0),
  lastHttpStatus: integer("last_http_status"),
  lastErrorSafe: text("last_error_safe").notNull().default(""),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true, mode: "string" }),
  lastSyncedAt: timestamp("last_synced_at", { withTimezone: true, mode: "string" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  index("invoice_deliveries_company_status_idx").on(table.companyId, table.status),
  uniqueIndex("invoice_deliveries_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("invoice_deliveries_identity_request_company_uidx").on(table.id, table.invoiceRequestId, table.companyId),
  foreignKey({
    name: "invoice_deliveries_request_company_fk",
    columns: [table.invoiceRequestId, table.companyId],
    foreignColumns: [invoiceRequests.id, invoiceRequests.companyId],
  }),
  foreignKey({
    name: "invoice_deliveries_config_company_fk",
    columns: [table.providerConfigId, table.companyId],
    foreignColumns: [invoiceProviderConfigs.id, invoiceProviderConfigs.companyId],
  }),
  check("invoice_deliveries_provider_check", sql`${table.provider} IN ('mock','generic_http')`),
  check("invoice_deliveries_status_check", sql`${table.status} IN ('pending','sending','submitted','processing','issued','failed','cancelled','reconciliation_required')`),
  check("invoice_deliveries_attempt_count_check", sql`${table.attemptCount} >= 0`),
  check("invoice_deliveries_payload_hash_check", sql`${table.payloadHash} = '' OR ${table.payloadHash} ~ '^[0-9a-f]{64}$'`),
]);

export const invoiceDeliveryAttempts = pgTable("invoice_delivery_attempts", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  deliveryId: integer("delivery_id").notNull().references(() => invoiceDeliveries.id),
  invoiceRequestId: integer("invoice_request_id").notNull().references(() => invoiceRequests.id),
  operation: text("operation").notNull(),
  attemptNumber: integer("attempt_number").notNull(),
  outcome: text("outcome").notNull(),
  httpStatus: integer("http_status"),
  providerRequestId: text("provider_request_id"),
  providerStatus: text("provider_status"),
  payloadHash: text("payload_hash").notNull().default(""),
  errorCode: text("error_code"),
  errorMessageSafe: text("error_message_safe"),
  createdAt: createdAt(),
}, (table) => [
  index("invoice_delivery_attempts_delivery_idx").on(table.deliveryId, table.createdAt),
  index("invoice_delivery_attempts_company_created_idx").on(table.companyId, table.createdAt),
  foreignKey({
    name: "invoice_delivery_attempts_delivery_company_fk",
    columns: [table.deliveryId, table.companyId],
    foreignColumns: [invoiceDeliveries.id, invoiceDeliveries.companyId],
  }),
  foreignKey({
    name: "invoice_delivery_attempts_request_company_fk",
    columns: [table.invoiceRequestId, table.companyId],
    foreignColumns: [invoiceRequests.id, invoiceRequests.companyId],
  }),
  foreignKey({
    name: "invoice_delivery_attempts_delivery_request_company_fk",
    columns: [table.deliveryId, table.invoiceRequestId, table.companyId],
    foreignColumns: [invoiceDeliveries.id, invoiceDeliveries.invoiceRequestId, invoiceDeliveries.companyId],
  }),
  uniqueIndex("invoice_delivery_attempts_delivery_number_uidx").on(table.deliveryId, table.attemptNumber),
  check("invoice_delivery_attempts_operation_check", sql`${table.operation} IN ('submit','retry','sync')`),
  check("invoice_delivery_attempts_outcome_check", sql`${table.outcome} IN ('success','failed')`),
  check("invoice_delivery_attempts_attempt_number_check", sql`${table.attemptNumber} > 0`),
  check("invoice_delivery_attempts_payload_hash_check", sql`${table.payloadHash} = '' OR ${table.payloadHash} ~ '^[0-9a-f]{64}$'`),
]);

export const reviewTasks = pgTable("review_tasks", {
  id: text("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  sourceDocumentId: text("source_document_id").notNull().references(() => sourceDocuments.id),
  customerId: integer("customer_id").references(() => customers.id),
  riskCount: integer("risk_count").notNull().default(0),
  status: text("status").notNull().default("pending"),
  assignee: text("assignee"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true, mode: "string" }),
  createdAt: createdAt(),
}, (table) => [
  index("review_status_idx").on(table.status),
  foreignKey({
    name: "review_tasks_source_document_company_fk",
    columns: [table.sourceDocumentId, table.companyId],
    foreignColumns: [sourceDocuments.id, sourceDocuments.companyId],
  }),
  foreignKey({
    name: "review_tasks_customer_company_fk",
    columns: [table.customerId, table.companyId],
    foreignColumns: [customers.id, customers.companyId],
  }),
]);

export const auditLogs = pgTable("audit_logs", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").references(() => companies.id),
  actorUserId: integer("actor_user_id").references(() => users.id),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id").notNull(),
  detailJson: text("detail_json"),
  createdAt: createdAt(),
}, (table) => [
  index("audit_entity_idx").on(table.entityType, table.entityId),
  index("audit_company_created_idx").on(table.companyId, table.createdAt),
  index("audit_actor_user_idx").on(table.actorUserId),
  uniqueIndex("audit_logs_identity_company_uidx").on(table.id, table.companyId),
]);

export const maintenanceActionPlans = pgTable("maintenance_action_plans", {
  id: text("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id),
  action: text("action").notNull(),
  status: text("status").notNull().default("prepared"),
  idempotencyKey: text("idempotency_key").notNull(),
  snapshotHash: text("snapshot_hash").notNull(),
  findingCodesJson: text("finding_codes_json").notNull().default("[]"),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
  brokerJobId: text("broker_job_id"),
  resultCode: text("result_code").notNull().default(""),
  queuedAt: timestamp("queued_at", { withTimezone: true, mode: "string" }),
  completedAt: timestamp("completed_at", { withTimezone: true, mode: "string" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  uniqueIndex("maintenance_action_plans_actor_idempotency_uidx").on(table.companyId, table.actorUserId, table.idempotencyKey),
  index("maintenance_action_plans_company_status_idx").on(table.companyId, table.status, table.createdAt),
  index("maintenance_action_plans_global_restart_idx").on(table.action, table.status, table.queuedAt),
  check("maintenance_action_plans_id_check", sql`${table.id} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`),
  check("maintenance_action_plans_action_check", sql`${table.action} IN ('diagnostics.export','dns.flush','stack.start','stack.restart')`),
  check("maintenance_action_plans_status_check", sql`${table.status} IN ('prepared','queued','dispatch_failed','completed','failed','expired')`),
  check("maintenance_action_plans_idempotency_check", sql`${table.idempotencyKey} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`),
  check("maintenance_action_plans_snapshot_hash_check", sql`${table.snapshotHash} ~ '^[0-9a-f]{64}$'`),
  check("maintenance_action_plans_job_id_check", sql`${table.brokerJobId} IS NULL OR ${table.brokerJobId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`),
  check("maintenance_action_plans_result_code_check", sql`${table.resultCode} = '' OR ${table.resultCode} ~ '^[a-z0-9_]{1,64}$'`),
  check("maintenance_action_plans_finding_codes_check", sql`char_length(${table.findingCodesJson}) BETWEEN 2 AND 4000`),
  check("maintenance_action_plans_expiry_check", sql`${table.expiresAt} > ${table.createdAt}`),
  check("maintenance_action_plans_state_check", sql`(
    ${table.status} IN ('prepared','expired')
    AND ${table.brokerJobId} IS NULL
    AND ${table.queuedAt} IS NULL
    AND ${table.completedAt} IS NULL
    AND ${table.resultCode} = ''
  ) OR (
    ${table.status} = 'queued'
    AND ${table.brokerJobId} IS NOT NULL
    AND ${table.queuedAt} IS NOT NULL
    AND ${table.completedAt} IS NULL
    AND ${table.resultCode} = ''
  ) OR (
    ${table.status} = 'dispatch_failed'
    AND ${table.brokerJobId} IS NOT NULL
    AND ${table.queuedAt} IS NOT NULL
    AND ${table.completedAt} IS NULL
    AND ${table.resultCode} <> ''
  ) OR (
    ${table.status} IN ('completed','failed')
    AND ${table.brokerJobId} IS NOT NULL
    AND ${table.queuedAt} IS NOT NULL
    AND ${table.completedAt} IS NOT NULL
    AND ${table.resultCode} <> ''
  )`),
]);

export const notificationReceipts = pgTable("notification_receipts", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  userId: integer("user_id").notNull().references(() => users.id),
  notificationKey: text("notification_key").notNull(),
  readAt: timestamp("read_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  createdAt: createdAt(),
}, (table) => [
  uniqueIndex("notification_receipts_company_user_key_uidx").on(table.companyId, table.userId, table.notificationKey),
  index("notification_receipts_company_user_idx").on(table.companyId, table.userId, table.readAt),
  check("notification_receipts_key_length_check", sql`char_length(${table.notificationKey}) BETWEEN 3 AND 160`),
]);

const crmBaseColumns = () => ({
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), ownerUserId: integer("owner_user_id").notNull(),
  status: text("status").notNull().default("active"), revision: integer("revision").notNull().default(1), createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(), updatedAt: updatedAt(),
});
export const crmContacts = pgTable("crm_contacts", {
  customValuesJson: jsonb("custom_values_json").notNull().default(sql`'{}'::jsonb`),
  ...crmBaseColumns(), customerId: integer("customer_id").notNull(), name: text("name").notNull(), jobTitle: text("job_title").notNull().default(""),
  phone: text("phone").notNull().default(""), email: text("email").notNull().default(""), notes: text("notes").notNull().default(""),
}, table => [
  uniqueIndex("crm_contacts_identity_company_uidx").on(table.id, table.companyId), uniqueIndex("crm_contacts_customer_identity_uidx").on(table.id, table.customerId, table.companyId),
  index("crm_contacts_customer_status_idx").on(table.companyId, table.customerId, table.status),
  index("crm_contacts_active_email_idx").on(table.companyId, sql`lower(btrim(${table.email}))`).where(sql`${table.status}='active' AND ${table.email}<>''`),
  foreignKey({ name: "crm_contacts_customer_company_fk", columns: [table.customerId, table.companyId], foreignColumns: [customers.id, customers.companyId] }),
  foreignKey({ name: "crm_contacts_owner_company_fk", columns: [table.companyId, table.ownerUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  check("crm_contacts_status_check", sql`${table.status} IN ('active','archived')`), check("crm_contacts_revision_check", sql`${table.revision}>0`),
]);
export const crmOpportunities = pgTable("crm_opportunities", {
  customValuesJson: jsonb("custom_values_json").notNull().default(sql`'{}'::jsonb`),
  ...crmBaseColumns(), customerId: integer("customer_id"), contactId: integer("contact_id"), title: text("title").notNull(),
  prospectName: text("prospect_name").notNull().default(""), source: text("source").notNull().default(""), expectedAmount: numeric("expected_amount", { precision: 20, scale: 2 }).notNull().default("0"),
  expectedCloseDate: date("expected_close_date", { mode: "string" }), nextFollowUpDate: date("next_follow_up_date", { mode: "string" }),
  stage: text("stage").notNull().default("new"), stageReason: text("stage_reason").notNull().default(""), notes: text("notes").notNull().default(""), closedAt: timestamp("closed_at", { withTimezone: true, mode: "string" }),
}, table => [
  uniqueIndex("crm_opportunities_identity_company_uidx").on(table.id, table.companyId), index("crm_opportunities_pipeline_idx").on(table.companyId, table.status, table.stage, table.ownerUserId),
  index("crm_opportunities_follow_up_idx").on(table.companyId, table.nextFollowUpDate).where(sql`${table.status}='active' AND ${table.stage} NOT IN ('won','lost')`),
  foreignKey({ name: "crm_opportunities_customer_company_fk", columns: [table.customerId, table.companyId], foreignColumns: [customers.id, customers.companyId] }),
  foreignKey({ name: "crm_opportunities_contact_customer_fk", columns: [table.contactId, table.customerId, table.companyId], foreignColumns: [crmContacts.id, crmContacts.customerId, crmContacts.companyId] }),
  foreignKey({ name: "crm_opportunities_owner_company_fk", columns: [table.companyId, table.ownerUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  check("crm_opportunities_stage_check", sql`${table.stage} IN ('new','contacted','qualified','proposal','won','lost')`), check("crm_opportunities_status_check", sql`${table.status} IN ('active','archived')`),
  check("crm_opportunities_revision_check", sql`${table.revision}>0`), check("crm_opportunities_amount_check", sql`${table.expectedAmount}>=0`),
  check("crm_opportunities_contact_check", sql`${table.contactId} IS NULL OR ${table.customerId} IS NOT NULL`), check("crm_opportunities_prospect_check", sql`${table.customerId} IS NOT NULL OR length(btrim(${table.prospectName}))>0`),
  check("crm_opportunities_closed_check", sql`(${table.stage} IN ('won','lost'))=(${table.closedAt} IS NOT NULL)`),
]);
export const crmActivities = pgTable("crm_activities", {
  customValuesJson: jsonb("custom_values_json").notNull().default(sql`'{}'::jsonb`),
  ...crmBaseColumns(), customerId: integer("customer_id"), contactId: integer("contact_id"), opportunityId: integer("opportunity_id"), kind: text("kind").notNull(), subject: text("subject").notNull(),
  content: text("content").notNull().default(""), occurredDate: date("occurred_date", { mode: "string" }).notNull(), dueDate: date("due_date", { mode: "string" }), taskStatus: text("task_status").notNull().default("done"),
  completionNote: text("completion_note").notNull().default(""), completedAt: timestamp("completed_at", { withTimezone: true, mode: "string" }),
}, table => [
  uniqueIndex("crm_activities_identity_company_uidx").on(table.id, table.companyId), index("crm_activities_opportunity_idx").on(table.companyId, table.opportunityId, table.occurredDate),
  index("crm_activities_due_idx").on(table.companyId, table.ownerUserId, table.dueDate).where(sql`${table.kind}='task' AND ${table.taskStatus}='open' AND ${table.status}='active'`),
  foreignKey({ name: "crm_activities_customer_company_fk", columns: [table.customerId, table.companyId], foreignColumns: [customers.id, customers.companyId] }),
  foreignKey({ name: "crm_activities_contact_customer_fk", columns: [table.contactId, table.customerId, table.companyId], foreignColumns: [crmContacts.id, crmContacts.customerId, crmContacts.companyId] }),
  foreignKey({ name: "crm_activities_opportunity_company_fk", columns: [table.opportunityId, table.companyId], foreignColumns: [crmOpportunities.id, crmOpportunities.companyId] }),
  foreignKey({ name: "crm_activities_owner_company_fk", columns: [table.companyId, table.ownerUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  check("crm_activities_kind_check", sql`${table.kind} IN ('call','email','meeting','note','task')`), check("crm_activities_task_status_check", sql`${table.taskStatus} IN ('open','done','cancelled')`),
  check("crm_activities_status_check", sql`${table.status} IN ('active','archived')`), check("crm_activities_revision_check", sql`${table.revision}>0`),
  check("crm_activities_link_check", sql`${table.customerId} IS NOT NULL OR ${table.opportunityId} IS NOT NULL`), check("crm_activities_contact_check", sql`${table.contactId} IS NULL OR ${table.customerId} IS NOT NULL`),
  check("crm_activities_task_date_check", sql`${table.kind}<>'task' OR ${table.dueDate} IS NOT NULL`), check("crm_activities_log_check", sql`${table.kind}='task' OR ${table.taskStatus}='done'`),
  check("crm_activities_completion_check", sql`(${table.taskStatus}='done')=(${table.completedAt} IS NOT NULL)`),
]);
export const companyInboxConfigs = pgTable("company_inbox_configs", {
  companyId: integer("company_id").primaryKey().references(() => companies.id),
  host: text("host").notNull(),
  username: text("username").notNull(),
  passwordEncrypted: text("password_encrypted").notNull().default(""),
  enabled: integer("enabled").notNull().default(0),
  revision: integer("revision").notNull().default(1),
  updatedByUserId: integer("updated_by_user_id").notNull(),
  uidValidity: text("uid_validity").notNull().default(""),
  lastUid: bigint("last_uid", { mode: "number" }).notNull().default(0),
  lastSyncAt: timestamp("last_sync_at", { withTimezone: true, mode: "string" }),
  syncToken: text("sync_token").notNull().default(""),
  syncUntil: timestamp("sync_until", { withTimezone: true, mode: "string" }),
  lastError: text("last_error").notNull().default(""),
  lastReceived: integer("last_received").notNull().default(0),
  lastSkipped: integer("last_skipped").notNull().default(0),
  summaryEnabled: integer("summary_enabled").notNull().default(0),
  updatedAt: updatedAt(),
}, t => [
  foreignKey({ name: "company_inbox_configs_member_fk", columns: [t.companyId, t.updatedByUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  check("company_inbox_configs_flags_check", sql`${t.enabled} IN (0,1) AND ${t.summaryEnabled} IN (0,1)`),
  check("company_inbox_configs_state_check", sql`${t.revision}>0 AND ${t.lastUid}>=0 AND ${t.lastReceived}>=0 AND ${t.lastSkipped}>=0`),
]);

export const customerInboxMessages = pgTable("customer_inbox_messages", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  customerId: integer("customer_id").notNull(),
  contactId: integer("contact_id").notNull(),
  activityId: integer("activity_id").notNull(),
  mailboxHash: text("mailbox_hash").notNull(),
  uidValidity: text("uid_validity").notNull(),
  uid: bigint("uid", { mode: "number" }).notNull(),
  messageIdHash: text("message_id_hash"),
  fromEmail: text("from_email").notNull(),
  subject: text("subject").notNull().default(""),
  bodyText: text("body_text").notNull().default(""),
  attachments: integer("attachments").notNull().default(0),
  truncated: integer("truncated").notNull().default(0),
  receivedAt: timestamp("received_at", { withTimezone: true, mode: "string" }).notNull(),
  readAt: timestamp("read_at", { withTimezone: true, mode: "string" }),
  readByUserId: integer("read_by_user_id"),
  summary: text("summary").notNull().default(""),
  createdAt: createdAt(),
}, t => [
  foreignKey({ name: "customer_inbox_messages_contact_fk", columns: [t.contactId, t.customerId, t.companyId], foreignColumns: [crmContacts.id, crmContacts.customerId, crmContacts.companyId] }),
  foreignKey({ name: "customer_inbox_messages_activity_fk", columns: [t.activityId, t.companyId], foreignColumns: [crmActivities.id, crmActivities.companyId] }),
  foreignKey({ name: "customer_inbox_messages_reader_fk", columns: [t.companyId, t.readByUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  check("customer_inbox_messages_read_check", sql`(${t.readAt} IS NULL)=(${t.readByUserId} IS NULL)`),
  check("customer_inbox_messages_identity_check", sql`${t.uid} BETWEEN 1 AND 4294967295 AND char_length(${t.uidValidity}) BETWEEN 1 AND 128`),
  check("customer_inbox_messages_body_check", sql`${t.attachments}>=0 AND ${t.truncated} IN (0,1) AND char_length(${t.bodyText})<=12000`),
  uniqueIndex("customer_inbox_messages_uid_uidx").on(t.companyId, t.mailboxHash, t.uidValidity, t.uid),
  uniqueIndex("customer_inbox_messages_id_uidx").on(t.companyId, t.messageIdHash).where(sql`${t.messageIdHash} IS NOT NULL`),
  uniqueIndex("customer_inbox_messages_activity_uidx").on(t.companyId, t.activityId),
  index("customer_inbox_messages_time_idx").on(t.companyId, t.receivedAt.desc(), t.id.desc()),
  index("customer_inbox_messages_unread_idx").on(t.companyId, t.contactId, t.customerId).where(sql`${t.readAt} IS NULL`),
]);

export const crmRecordVersions = pgTable("crm_record_versions", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), entityType: text("entity_type").notNull(), entityId: integer("entity_id").notNull(),
  revision: integer("revision").notNull(), action: text("action").notNull(), reason: text("reason").notNull(), snapshotJson: jsonb("snapshot_json").notNull(), actorUserId: integer("actor_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, table => [
  uniqueIndex("crm_record_versions_entity_revision_uidx").on(table.companyId, table.entityType, table.entityId, table.revision),
  check("crm_record_versions_entity_check", sql`${table.entityType} IN ('contact','opportunity','activity')`), check("crm_record_versions_revision_check", sql`${table.revision}>0`), check("crm_record_versions_json_check", sql`jsonb_typeof(${table.snapshotJson})='object'`),
]);

export const crmMutationRequests = pgTable("crm_mutation_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(), actorUserId: integer("actor_user_id").notNull().references(() => users.id),
  entityType: text("entity_type").notNull(), entityId: integer("entity_id").notNull(), revision: integer("revision").notNull(),
  action: text("action").notNull(), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("crm_mutation_requests_company_request_uidx").on(t.companyId, t.requestId),
  index("crm_mutation_requests_entity_idx").on(t.companyId, t.entityType, t.entityId),
  foreignKey({ name: "crm_mutation_requests_actor_company_fk", columns: [t.companyId, t.actorUserId], foreignColumns: [companyMembers.companyId, companyMembers.userId] }),
  foreignKey({ name: "crm_mutation_requests_version_fk", columns: [t.companyId, t.entityType, t.entityId, t.revision], foreignColumns: [crmRecordVersions.companyId, crmRecordVersions.entityType, crmRecordVersions.entityId, crmRecordVersions.revision] }),
  check("crm_mutation_requests_request_id_check", sql`char_length(${t.requestId}) BETWEEN 8 AND 120 AND ${t.requestId}=btrim(${t.requestId})`),
  check("crm_mutation_requests_hash_check", sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`),
  check("crm_mutation_requests_entity_check", sql`${t.entityType} IN ('contact','opportunity','activity') AND ${t.entityId}>0 AND ${t.revision}>0`),
  check("crm_mutation_requests_action_check", sql`${t.action} IN ('create','update','progress','complete','archive','restore','cancel')`),
  check("crm_mutation_requests_response_check", sql`jsonb_typeof(${t.responseJson})='object' AND (${t.responseJson}->>'entity') IS NOT DISTINCT FROM ${t.entityType} AND (${t.responseJson}->'record'->>'id') IS NOT DISTINCT FROM ${t.entityId}::text AND (${t.responseJson}->'record'->>'revision') IS NOT DISTINCT FROM ${t.revision}::text`),
]);

export const productionBoms = pgTable("production_boms", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  creationTransactionId: bigint("creation_transaction_id", { mode: "bigint" }).notNull().default(sql`txid_current()`),
  productId: integer("product_id").notNull(), productCode: text("product_code").notNull(), productName: text("product_name").notNull(), unit: text("unit").notNull(),
  version: integer("version").notNull(), outputQuantity: numeric("output_quantity", { precision: 20, scale: 6 }).notNull(),
  notes: text("notes").notNull().default(""), status: text("status").notNull().default("active"), revision: integer("revision").notNull().default(1),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
  archivedByUserId: integer("archived_by_user_id").references(() => users.id), archivedAt: timestamp("archived_at", { withTimezone: true, mode: "string" }), archiveReason: text("archive_reason"),
}, t => [
  uniqueIndex("production_boms_identity_company_uidx").on(t.id, t.companyId),
  uniqueIndex("production_boms_product_version_uidx").on(t.companyId, t.productId, t.version),
  uniqueIndex("production_boms_active_product_uidx").on(t.companyId, t.productId).where(sql`${t.status}='active'`),
  uniqueIndex("production_boms_source_product_uidx").on(t.id, t.companyId, t.productId),
  foreignKey({ name: "production_boms_product_company_fk", columns: [t.productId, t.companyId], foreignColumns: [products.id, products.companyId] }),
  check("production_boms_quantity_check", sql`${t.outputQuantity}>0`), check("production_boms_version_check", sql`${t.version}>0 AND ${t.revision}>0`),
  check("production_boms_unit_check", sql`char_length(btrim(${t.unit}))>0`),
  check("production_boms_status_check", sql`(${t.status}='active' AND ${t.archivedAt} IS NULL AND ${t.archivedByUserId} IS NULL AND ${t.archiveReason} IS NULL) OR (${t.status}='archived' AND ${t.archivedAt} IS NOT NULL AND ${t.archivedByUserId} IS NOT NULL AND char_length(btrim(${t.archiveReason}))>=4)`),
]);
export const productionBomLines = pgTable("production_bom_lines", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), bomId: integer("bom_id").notNull(),
  productId: integer("product_id").notNull(), lineNumber: integer("line_number").notNull(), productCode: text("product_code").notNull(), productName: text("product_name").notNull(), unit: text("unit").notNull(),
  quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("production_bom_lines_identity_company_uidx").on(t.id, t.companyId),
  uniqueIndex("production_bom_lines_source_uidx").on(t.id, t.bomId, t.companyId, t.productId),
  uniqueIndex("production_bom_lines_product_uidx").on(t.bomId, t.productId), uniqueIndex("production_bom_lines_number_uidx").on(t.bomId, t.lineNumber),
  foreignKey({ name: "production_bom_lines_bom_company_fk", columns: [t.bomId, t.companyId], foreignColumns: [productionBoms.id, productionBoms.companyId] }),
  foreignKey({ name: "production_bom_lines_product_company_fk", columns: [t.productId, t.companyId], foreignColumns: [products.id, products.companyId] }),
  check("production_bom_lines_quantity_check", sql`${t.quantity}>0 AND ${t.lineNumber}>0`), check("production_bom_lines_unit_check", sql`char_length(btrim(${t.unit}))>0`),
]);
export const productionWorkOrders = pgTable("production_work_orders", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), workOrderNumber: text("work_order_number").notNull(),
  creationTransactionId: bigint("creation_transaction_id", { mode: "bigint" }).notNull().default(sql`txid_current()`),
  bomId: integer("bom_id").notNull(), bomVersion: integer("bom_version").notNull(), productId: integer("product_id").notNull(), productCode: text("product_code").notNull(), productName: text("product_name").notNull(), unit: text("unit").notNull(),
  quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(), bomOutputQuantity: numeric("bom_output_quantity", { precision: 20, scale: 6 }).notNull(),
  sourceWarehouseId: integer("source_warehouse_id").notNull(), targetWarehouseId: integer("target_warehouse_id").notNull(), plannedDate: date("planned_date", { mode: "string" }).notNull(),
  notes: text("notes").notNull().default(""), status: text("status").notNull().default("draft"), revision: integer("revision").notNull().default(1),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), approvedByUserId: integer("approved_by_user_id").references(() => users.id),
  approvedAt: timestamp("approved_at", { withTimezone: true, mode: "string" }), cancelReason: text("cancel_reason"), createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [
  uniqueIndex("production_work_orders_identity_company_uidx").on(t.id, t.companyId), uniqueIndex("production_work_orders_number_uidx").on(t.companyId, t.workOrderNumber),
  uniqueIndex("production_work_orders_source_bom_uidx").on(t.id, t.bomId, t.companyId), uniqueIndex("production_work_orders_source_product_uidx").on(t.id, t.companyId, t.productId),
  index("production_work_orders_company_status_idx").on(t.companyId, t.status, t.plannedDate),
  foreignKey({ name: "production_work_orders_bom_product_fk", columns: [t.bomId, t.companyId, t.productId], foreignColumns: [productionBoms.id, productionBoms.companyId, productionBoms.productId] }),
  foreignKey({ name: "production_work_orders_source_warehouse_fk", columns: [t.sourceWarehouseId, t.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
  foreignKey({ name: "production_work_orders_target_warehouse_fk", columns: [t.targetWarehouseId, t.companyId], foreignColumns: [warehouses.id, warehouses.companyId] }),
  check("production_work_orders_quantity_check", sql`${t.quantity}>0 AND ${t.bomOutputQuantity}>0`), check("production_work_orders_revision_check", sql`${t.revision}>0 AND ${t.bomVersion}>0`),
  check("production_work_orders_unit_check", sql`char_length(btrim(${t.unit}))>0`),
  check("production_work_orders_status_check", sql`${t.status} IN ('draft','approved','issued','completed','cancelled','returned')`),
  check("production_work_orders_approval_check", sql`${t.status} NOT IN ('approved','issued','completed','returned') OR (${t.approvedByUserId} IS NOT NULL AND ${t.approvedAt} IS NOT NULL)`),
  check("production_work_orders_cancel_check", sql`${t.status}<>'cancelled' OR char_length(btrim(${t.cancelReason}))>=4`),
]);
export const productionWorkOrderLines = pgTable("production_work_order_lines", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), workOrderId: integer("work_order_id").notNull(), bomId: integer("bom_id").notNull(), bomLineId: integer("bom_line_id").notNull(),
  productId: integer("product_id").notNull(), lineNumber: integer("line_number").notNull(), productCode: text("product_code").notNull(), productName: text("product_name").notNull(), unit: text("unit").notNull(),
  bomQuantity: numeric("bom_quantity", { precision: 20, scale: 6 }).notNull(), requiredQuantity: numeric("required_quantity", { precision: 20, scale: 6 }).notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("production_work_order_lines_identity_company_uidx").on(t.id, t.companyId), uniqueIndex("production_work_order_lines_source_uidx").on(t.id, t.workOrderId, t.companyId, t.productId),
  uniqueIndex("production_work_order_lines_product_uidx").on(t.workOrderId, t.productId), uniqueIndex("production_work_order_lines_number_uidx").on(t.workOrderId, t.lineNumber),
  foreignKey({ name: "production_work_order_lines_header_bom_fk", columns: [t.workOrderId, t.bomId, t.companyId], foreignColumns: [productionWorkOrders.id, productionWorkOrders.bomId, productionWorkOrders.companyId] }),
  foreignKey({ name: "production_work_order_lines_bom_source_fk", columns: [t.bomLineId, t.bomId, t.companyId, t.productId], foreignColumns: [productionBomLines.id, productionBomLines.bomId, productionBomLines.companyId, productionBomLines.productId] }),
  check("production_work_order_lines_quantity_check", sql`${t.requiredQuantity}>0 AND ${t.bomQuantity}>0 AND ${t.lineNumber}>0`),
]);
export const productionIssues = pgTable("production_issues", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), workOrderId: integer("work_order_id").notNull(), inventoryDocumentId: integer("inventory_document_id").notNull(),
  businessDate: date("business_date", { mode: "string" }).notNull(), materialCost: numeric("material_cost", { precision: 42, scale: 12 }).notNull(),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, t => [
  uniqueIndex("production_issues_identity_company_uidx").on(t.id, t.companyId), uniqueIndex("production_issues_work_order_uidx").on(t.workOrderId), uniqueIndex("production_issues_document_uidx").on(t.inventoryDocumentId),
  uniqueIndex("production_issues_source_uidx").on(t.id, t.workOrderId, t.inventoryDocumentId, t.companyId),
  foreignKey({ name: "production_issues_work_order_fk", columns: [t.workOrderId, t.companyId], foreignColumns: [productionWorkOrders.id, productionWorkOrders.companyId] }),
  foreignKey({ name: "production_issues_document_fk", columns: [t.inventoryDocumentId, t.companyId], foreignColumns: [inventoryDocuments.id, inventoryDocuments.companyId] }),
  check("production_issues_cost_check", sql`${t.materialCost}>=0`),
]);
export const productionIssueLines = pgTable("production_issue_lines", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), issueId: integer("issue_id").notNull(), workOrderId: integer("work_order_id").notNull(),
  workOrderLineId: integer("work_order_line_id").notNull(), productId: integer("product_id").notNull(), inventoryDocumentId: integer("inventory_document_id").notNull(), inventoryDocumentLineId: integer("inventory_document_line_id").notNull(),
  batchNumber: text("batch_number").notNull().default(""), quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(), unitCost: numeric("unit_cost", { precision: 20, scale: 6 }).notNull(),
  materialCost: numeric("material_cost", { precision: 42, scale: 12 }).notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("production_issue_lines_work_line_uidx").on(t.workOrderLineId), uniqueIndex("production_issue_lines_inventory_uidx").on(t.inventoryDocumentLineId),
  uniqueIndex("production_issue_lines_return_source_uidx").on(t.id,t.companyId,t.workOrderId,t.productId),
  foreignKey({ name: "production_issue_lines_header_fk", columns: [t.issueId, t.workOrderId, t.inventoryDocumentId, t.companyId], foreignColumns: [productionIssues.id, productionIssues.workOrderId, productionIssues.inventoryDocumentId, productionIssues.companyId] }),
  foreignKey({ name: "production_issue_lines_source_fk", columns: [t.workOrderLineId, t.workOrderId, t.companyId, t.productId], foreignColumns: [productionWorkOrderLines.id, productionWorkOrderLines.workOrderId, productionWorkOrderLines.companyId, productionWorkOrderLines.productId] }),
  foreignKey({ name: "production_issue_lines_inventory_fk", columns: [t.inventoryDocumentLineId, t.inventoryDocumentId, t.companyId, t.productId], foreignColumns: [inventoryDocumentLines.id, inventoryDocumentLines.documentId, inventoryDocumentLines.companyId, inventoryDocumentLines.productId] }),
  check("production_issue_lines_cost_check", sql`${t.quantity}>0 AND ${t.unitCost}>=0 AND ${t.materialCost}=${t.quantity}*${t.unitCost}`),
]);
export const productionCompletions = pgTable("production_completions", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), workOrderId: integer("work_order_id").notNull(),
  productId: integer("product_id").notNull(), inventoryDocumentId: integer("inventory_document_id").notNull(), inventoryDocumentLineId: integer("inventory_document_line_id").notNull(),
  businessDate: date("business_date", { mode: "string" }).notNull(), batchNumber: text("batch_number").notNull().default(""),
  quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(), unitCost: numeric("unit_cost", { precision: 20, scale: 6 }).notNull(),
  materialCost: numeric("material_cost", { precision: 42, scale: 12 }).notNull(), capitalizedCost: numeric("capitalized_cost", { precision: 42, scale: 12 }).notNull(),
  roundingDifference: numeric("rounding_difference", { precision: 42, scale: 12 }).notNull(), createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, t => [
  uniqueIndex("production_completions_work_order_uidx").on(t.workOrderId), uniqueIndex("production_completions_document_uidx").on(t.inventoryDocumentId), uniqueIndex("production_completions_inventory_uidx").on(t.inventoryDocumentLineId),
  foreignKey({ name: "production_completions_source_fk", columns: [t.workOrderId, t.companyId, t.productId], foreignColumns: [productionWorkOrders.id, productionWorkOrders.companyId, productionWorkOrders.productId] }),
  foreignKey({ name: "production_completions_inventory_fk", columns: [t.inventoryDocumentLineId, t.inventoryDocumentId, t.companyId, t.productId], foreignColumns: [inventoryDocumentLines.id, inventoryDocumentLines.documentId, inventoryDocumentLines.companyId, inventoryDocumentLines.productId] }),
  check("production_completions_cost_check", sql`${t.quantity}>0 AND ${t.unitCost}>=0 AND ${t.materialCost}>=0 AND ${t.capitalizedCost}=${t.quantity}*${t.unitCost} AND ${t.roundingDifference}=${t.materialCost}-${t.capitalizedCost}`),
]);
export const productionRequests = pgTable("production_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, t => [uniqueIndex("production_requests_company_key_uidx").on(t.companyId, t.requestId), check("production_requests_response_check", sql`jsonb_typeof(${t.responseJson})='object'`)]);

export const productionMaterialReturns = pgTable("production_material_returns", {
  id: serial("id").primaryKey(),companyId: integer("company_id").notNull().references(() => companies.id),workOrderId: integer("work_order_id").notNull(),sourceIssueId: integer("source_issue_id").notNull(),
  sourceInventoryDocumentId: integer("source_inventory_document_id").notNull(),inventoryDocumentId: integer("inventory_document_id").notNull(),warehouseId: integer("warehouse_id").notNull(),
  sourceRevision: integer("source_revision").notNull(),returnedRevision: integer("returned_revision").notNull(),businessDate: date("business_date",{mode:"string"}).notNull(),reason: text("reason").notNull(),
  confirmAllUnused: boolean("confirm_all_unused").notNull(),materialCost: numeric("material_cost",{precision:42,scale:12}).notNull(),valuationRoundingDifference: numeric("valuation_rounding_difference",{precision:42,scale:12}).notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id),actorName: text("actor_name").notNull(),requestId: text("request_id").notNull(),requestHash: text("request_hash").notNull(),createdAt: createdAt(),
  creationTransactionId: bigint("creation_transaction_id",{mode:"bigint"}).notNull().default(sql`txid_current()`),
}, t => [
  uniqueIndex("production_material_returns_identity_uidx").on(t.id,t.companyId,t.workOrderId,t.inventoryDocumentId),uniqueIndex("production_material_returns_work_uidx").on(t.workOrderId,t.companyId),
  uniqueIndex("production_material_returns_issue_uidx").on(t.sourceIssueId,t.companyId),uniqueIndex("production_material_returns_doc_uidx").on(t.inventoryDocumentId,t.companyId),uniqueIndex("production_material_returns_request_uidx").on(t.companyId,t.requestId),
  foreignKey({name:"production_material_returns_work_fk",columns:[t.workOrderId,t.companyId],foreignColumns:[productionWorkOrders.id,productionWorkOrders.companyId]}),
  foreignKey({name:"production_material_returns_issue_fk",columns:[t.sourceIssueId,t.workOrderId,t.sourceInventoryDocumentId,t.companyId],foreignColumns:[productionIssues.id,productionIssues.workOrderId,productionIssues.inventoryDocumentId,productionIssues.companyId]}),
  foreignKey({name:"production_material_returns_doc_fk",columns:[t.inventoryDocumentId,t.companyId],foreignColumns:[inventoryDocuments.id,inventoryDocuments.companyId]}),
  foreignKey({name:"production_material_returns_warehouse_fk",columns:[t.warehouseId,t.companyId],foreignColumns:[warehouses.id,warehouses.companyId]}),
  foreignKey({name:"production_material_returns_prior_fk",columns:[t.workOrderId,t.companyId,t.sourceRevision],foreignColumns:[productionWorkOrderRevisions.workOrderId,productionWorkOrderRevisions.companyId,productionWorkOrderRevisions.revision]}),
  foreignKey({name:"production_material_returns_revision_fk",columns:[t.workOrderId,t.companyId,t.returnedRevision],foreignColumns:[productionWorkOrderRevisions.workOrderId,productionWorkOrderRevisions.companyId,productionWorkOrderRevisions.revision]}),
  foreignKey({name:"production_material_returns_request_fk",columns:[t.companyId,t.requestId],foreignColumns:[productionRequests.companyId,productionRequests.requestId]}),
  check("production_material_returns_identity_check",sql`${t.sourceRevision}>0 AND ${t.returnedRevision}=${t.sourceRevision}+1 AND ${t.confirmAllUnused} IS TRUE AND char_length(btrim(${t.reason})) BETWEEN 4 AND 500 AND char_length(btrim(${t.actorName}))>0 AND ${t.requestId}~'^[A-Za-z0-9_-]{8,100}$' AND ${t.requestHash}~'^[a-f0-9]{64}$'`),
  check("production_material_returns_cost_check",sql`${t.materialCost}>=0`),
]);
export const productionMaterialReturnLines = pgTable("production_material_return_lines", {
  id: serial("id").primaryKey(),companyId: integer("company_id").notNull().references(() => companies.id),returnId: integer("return_id").notNull(),workOrderId: integer("work_order_id").notNull(),issueLineId: integer("issue_line_id").notNull(),workOrderLineId: integer("work_order_line_id").notNull(),productId: integer("product_id").notNull(),lineNumber: integer("line_number").notNull(),
  productCode: text("product_code").notNull(),productName: text("product_name").notNull(),unit: text("unit").notNull(),batchNumber: text("batch_number").notNull(),sourceInventoryDocumentId: integer("source_inventory_document_id").notNull(),sourceInventoryDocumentLineId: integer("source_inventory_document_line_id").notNull(),sourceMovementId: integer("source_movement_id").notNull(),
  inventoryDocumentId: integer("inventory_document_id").notNull(),inventoryDocumentLineId: integer("inventory_document_line_id").notNull(),movementId: integer("movement_id").notNull(),
  quantity: numeric("quantity",{precision:20,scale:6}).notNull(),unitCost: numeric("unit_cost",{precision:20,scale:6}).notNull(),materialCost: numeric("material_cost",{precision:42,scale:12}).notNull(),
  balanceId: integer("balance_id").notNull(),balanceRevisionBefore: integer("balance_revision_before").notNull(),balanceQuantityBefore: numeric("balance_quantity_before",{precision:20,scale:6}).notNull(),balanceQuantityAfter: numeric("balance_quantity_after",{precision:20,scale:6}).notNull(),reservedQuantity: numeric("reserved_quantity",{precision:20,scale:6}).notNull(),
  averageCostBefore: numeric("average_cost_before",{precision:20,scale:6}).notNull(),averageCostAfter: numeric("average_cost_after",{precision:20,scale:6}).notNull(),valuationRoundingDifference: numeric("valuation_rounding_difference",{precision:42,scale:12}).notNull(),
},t=>[
  uniqueIndex("production_material_return_lines_source_uidx").on(t.issueLineId,t.companyId),uniqueIndex("production_material_return_lines_line_uidx").on(t.returnId,t.lineNumber),uniqueIndex("production_material_return_lines_doc_uidx").on(t.inventoryDocumentLineId,t.companyId),uniqueIndex("production_material_return_lines_movement_uidx").on(t.movementId,t.companyId),
  foreignKey({name:"production_material_return_lines_header_fk",columns:[t.returnId,t.companyId,t.workOrderId,t.inventoryDocumentId],foreignColumns:[productionMaterialReturns.id,productionMaterialReturns.companyId,productionMaterialReturns.workOrderId,productionMaterialReturns.inventoryDocumentId]}),
  foreignKey({name:"production_material_return_lines_issue_fk",columns:[t.issueLineId,t.companyId,t.workOrderId,t.productId],foreignColumns:[productionIssueLines.id,productionIssueLines.companyId,productionIssueLines.workOrderId,productionIssueLines.productId]}),
  foreignKey({name:"production_material_return_lines_work_fk",columns:[t.workOrderLineId,t.workOrderId,t.companyId,t.productId],foreignColumns:[productionWorkOrderLines.id,productionWorkOrderLines.workOrderId,productionWorkOrderLines.companyId,productionWorkOrderLines.productId]}),
  foreignKey({name:"production_material_return_lines_source_doc_fk",columns:[t.sourceInventoryDocumentLineId,t.sourceInventoryDocumentId,t.companyId,t.productId],foreignColumns:[inventoryDocumentLines.id,inventoryDocumentLines.documentId,inventoryDocumentLines.companyId,inventoryDocumentLines.productId]}),
  foreignKey({name:"production_material_return_lines_doc_fk",columns:[t.inventoryDocumentLineId,t.inventoryDocumentId,t.companyId,t.productId],foreignColumns:[inventoryDocumentLines.id,inventoryDocumentLines.documentId,inventoryDocumentLines.companyId,inventoryDocumentLines.productId]}),
  foreignKey({name:"production_material_return_lines_source_movement_fk",columns:[t.sourceMovementId,t.companyId],foreignColumns:[inventoryMovements.id,inventoryMovements.companyId]}),
  foreignKey({name:"production_material_return_lines_movement_fk",columns:[t.movementId,t.companyId],foreignColumns:[inventoryMovements.id,inventoryMovements.companyId]}),
  foreignKey({name:"production_material_return_lines_balance_fk",columns:[t.balanceId,t.companyId],foreignColumns:[inventoryBalances.id,inventoryBalances.companyId]}),
  check("production_material_return_lines_cost_check",sql`${t.quantity}>0 AND ${t.unitCost}>=0 AND ${t.materialCost}=${t.quantity}*${t.unitCost} AND ${t.lineNumber}>0 AND char_length(btrim(${t.unit}))>0 AND ${t.balanceRevisionBefore}>0 AND ${t.balanceQuantityBefore}>=0 AND ${t.reservedQuantity}>=0 AND ${t.averageCostBefore}>=0 AND ${t.averageCostAfter}>=0 AND ${t.balanceQuantityAfter}=${t.balanceQuantityBefore}+${t.quantity} AND ${t.averageCostAfter}=CASE WHEN ${t.balanceQuantityBefore}=0 THEN ${t.unitCost} ELSE ROUND((${t.balanceQuantityBefore}*${t.averageCostBefore}+${t.materialCost})/${t.balanceQuantityAfter},6) END AND ${t.valuationRoundingDifference}=${t.materialCost}-(${t.balanceQuantityAfter}*${t.averageCostAfter}-${t.balanceQuantityBefore}*${t.averageCostBefore})`),
]);

export const orderCreateRequests = pgTable("order_create_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id),
  requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(), orderId: integer("order_id").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("order_create_requests_scope_uidx").on(t.companyId, t.requestId), uniqueIndex("order_create_requests_order_uidx").on(t.orderId),
  foreignKey({ name: "order_create_requests_order_company_fk", columns: [t.orderId, t.companyId], foreignColumns: [orders.id, orders.companyId] }),
  check("order_create_requests_key_check", sql`${t.requestId} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$'`),
  check("order_create_requests_hash_check", sql`${t.requestHash} ~ '^[a-f0-9]{64}$'`),
  check("order_create_requests_response_check", sql`jsonb_typeof(${t.responseJson})='object' AND jsonb_typeof(${t.responseJson}->'order')='object' AND ${t.responseJson}->'order'->>'id' IS NOT NULL AND ${t.responseJson}->'order'->>'id'=${t.orderId}::text`),
]);

export const invoiceReconciliations = pgTable("invoice_reconciliations", {
  id: text("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  orderId: integer("order_id").notNull().references(() => orders.id),
  originalInvoiceRequestId: integer("original_invoice_request_id").notNull().references(() => invoiceRequests.id),
  status: text("status").notNull().default("pending"),
  correctionAuditId: integer("correction_audit_id").notNull().references(() => auditLogs.id),
  correctionReason: text("correction_reason").notNull(),
  resolutionType: text("resolution_type"),
  oldInvoiceNumber: text("old_invoice_number").notNull(),
  newInvoiceNumber: text("new_invoice_number"),
  resolvedByUserId: integer("resolved_by_user_id").references(() => users.id),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "string" }),
  resolutionNote: text("resolution_note"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [
  index("invoice_reconciliations_company_status_idx").on(table.companyId, table.status, table.createdAt),
  index("invoice_reconciliations_order_idx").on(table.orderId, table.createdAt),
  uniqueIndex("invoice_reconciliations_identity_company_uidx").on(table.id, table.companyId),
  uniqueIndex("invoice_reconciliations_correction_audit_uidx").on(table.correctionAuditId),
  uniqueIndex("invoice_reconciliations_pending_order_uidx")
    .on(table.companyId, table.orderId)
    .where(sql`${table.status} = 'pending'`),
  foreignKey({
    name: "invoice_reconciliations_order_company_fk",
    columns: [table.orderId, table.companyId],
    foreignColumns: [orders.id, orders.companyId],
  }),
  foreignKey({
    name: "invoice_reconciliations_request_company_fk",
    columns: [table.originalInvoiceRequestId, table.companyId],
    foreignColumns: [invoiceRequests.id, invoiceRequests.companyId],
  }),
  foreignKey({
    name: "invoice_reconciliations_request_order_company_fk",
    columns: [table.originalInvoiceRequestId, table.orderId, table.companyId],
    foreignColumns: [invoiceRequests.id, invoiceRequests.orderId, invoiceRequests.companyId],
  }),
  foreignKey({
    name: "invoice_reconciliations_audit_company_fk",
    columns: [table.correctionAuditId, table.companyId],
    foreignColumns: [auditLogs.id, auditLogs.companyId],
  }),
  check("invoice_reconciliations_status_check", sql`${table.status} IN ('pending','resolved')`),
  check("invoice_reconciliations_resolution_type_check", sql`${table.resolutionType} IS NULL OR ${table.resolutionType} IN ('red_only','no_invoice_change')`),
  check("invoice_reconciliations_reason_length_check", sql`char_length(btrim(${table.correctionReason})) BETWEEN 4 AND 500`),
  check("invoice_reconciliations_old_invoice_number_check", sql`char_length(btrim(${table.oldInvoiceNumber})) BETWEEN 1 AND 100`),
  check("invoice_reconciliations_resolution_state_check", sql`(
    ${table.status} = 'pending'
    AND ${table.resolutionType} IS NULL
    AND ${table.resolvedByUserId} IS NULL
    AND ${table.resolvedBy} IS NULL
    AND ${table.resolvedAt} IS NULL
    AND ${table.resolutionNote} IS NULL
    AND ${table.newInvoiceNumber} IS NULL
  ) OR (
    ${table.status} = 'resolved'
    AND ${table.resolutionType} IS NOT NULL
    AND ${table.resolvedByUserId} IS NOT NULL
    AND ${table.resolvedBy} IS NOT NULL
    AND ${table.resolvedAt} IS NOT NULL
    AND char_length(btrim(${table.resolutionNote})) BETWEEN 4 AND 500
    AND (
      (${table.resolutionType} = 'red_only' AND ${table.newInvoiceNumber} IS NULL)
      OR (${table.resolutionType} = 'no_invoice_change' AND char_length(btrim(${table.newInvoiceNumber})) BETWEEN 1 AND 100)
    )
  )`),
]);

// Original historical order groups, generated archive orders and exact source
// coordinates are immutable evidence; later authorized order corrections do not
// rewrite these snapshots.
export const productionBomRevisions = pgTable("production_bom_revisions", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), bomId: integer("bom_id").notNull(),
  revision: integer("revision").notNull(), action: text("action").notNull(), reason: text("reason").notNull().default(""), actorUserId: integer("actor_user_id").notNull().references(() => users.id),
  requestId: text("request_id").notNull(), snapshotJson: jsonb("snapshot_json").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("production_bom_revisions_identity_uidx").on(t.bomId, t.companyId, t.revision),
  foreignKey({ name: "production_bom_revisions_parent_fk", columns: [t.bomId,t.companyId], foreignColumns: [productionBoms.id,productionBoms.companyId] }),
  check("production_bom_revisions_revision_check", sql`${t.revision}>0`),
  check("production_bom_revisions_action_check", sql`${t.action} IN('baseline','create_bom','revise_bom','copy_bom','archive_bom','replaced')`),
  check("production_bom_revisions_snapshot_check", sql`jsonb_typeof(${t.snapshotJson})='object' AND (${t.snapshotJson}->>'id') IS NOT DISTINCT FROM ${t.bomId}::text AND (${t.snapshotJson}->>'revision') IS NOT DISTINCT FROM ${t.revision}::text AND jsonb_typeof(${t.snapshotJson}->'lines') IS NOT DISTINCT FROM 'array' AND jsonb_array_length(${t.snapshotJson}->'lines') BETWEEN 1 AND 100`),
]);
export const productionWorkOrderRevisions = pgTable("production_work_order_revisions", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), workOrderId: integer("work_order_id").notNull(),
  revision: integer("revision").notNull(), action: text("action").notNull(), reason: text("reason").notNull().default(""), actorUserId: integer("actor_user_id").notNull().references(() => users.id),
  requestId: text("request_id").notNull(), snapshotJson: jsonb("snapshot_json").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("production_work_order_revisions_identity_uidx").on(t.workOrderId,t.companyId,t.revision),
  foreignKey({ name: "production_work_order_revisions_parent_fk", columns: [t.workOrderId,t.companyId], foreignColumns: [productionWorkOrders.id,productionWorkOrders.companyId] }),
  check("production_work_order_revisions_revision_check", sql`${t.revision}>0`),
  check("production_work_order_revisions_action_check", sql`${t.action} IN('baseline','create_work_order','update_work_order_draft','copy_work_order','approve','issue','complete','cancel','return_all_and_close')`),
  check("production_work_order_revisions_snapshot_check", sql`jsonb_typeof(${t.snapshotJson})='object' AND (${t.snapshotJson}->>'id') IS NOT DISTINCT FROM ${t.workOrderId}::text AND (${t.snapshotJson}->>'revision') IS NOT DISTINCT FROM ${t.revision}::text AND jsonb_typeof(${t.snapshotJson}->'lines') IS NOT DISTINCT FROM 'array' AND jsonb_array_length(${t.snapshotJson}->'lines') BETWEEN 1 AND 100`),
]);
export const productionBomOrigins = pgTable("production_bom_origins", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), bomId: integer("bom_id").notNull(), sourceBomId: integer("source_bom_id").notNull(), sourceRevision: integer("source_revision").notNull(),
  action: text("action").notNull(), replacedBomId: integer("replaced_bom_id"), replacedRevision: integer("replaced_revision"), reason: text("reason").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), requestId: text("request_id").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("production_bom_origins_target_uidx").on(t.bomId,t.companyId),
  foreignKey({ name: "production_bom_origins_parent_fk", columns: [t.bomId,t.companyId], foreignColumns: [productionBoms.id,productionBoms.companyId] }),
  foreignKey({ name: "production_bom_origins_source_revision_fk", columns: [t.sourceBomId,t.companyId,t.sourceRevision], foreignColumns: [productionBomRevisions.bomId,productionBomRevisions.companyId,productionBomRevisions.revision] }),
  foreignKey({ name: "production_bom_origins_replaced_revision_fk", columns: [t.replacedBomId,t.companyId,t.replacedRevision], foreignColumns: [productionBomRevisions.bomId,productionBomRevisions.companyId,productionBomRevisions.revision] }),
  check("production_bom_origins_action_check", sql`${t.action} IN('revise_bom','copy_bom')`), check("production_bom_origins_reason_check", sql`char_length(btrim(${t.reason})) BETWEEN 4 AND 500`),
  check("production_bom_origins_identity_check", sql`${t.bomId}<>${t.sourceBomId} AND ${t.sourceRevision}>0 AND (${t.replacedBomId} IS NULL)=(${t.replacedRevision} IS NULL)`),
]);
export const productionWorkOrderOrigins = pgTable("production_work_order_origins", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), workOrderId: integer("work_order_id").notNull(), sourceWorkOrderId: integer("source_work_order_id").notNull(), sourceRevision: integer("source_revision").notNull(),
  reason: text("reason").notNull(), actorUserId: integer("actor_user_id").notNull().references(() => users.id), requestId: text("request_id").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("production_work_order_origins_target_uidx").on(t.workOrderId,t.companyId),
  foreignKey({ name: "production_work_order_origins_parent_fk", columns: [t.workOrderId,t.companyId], foreignColumns: [productionWorkOrders.id,productionWorkOrders.companyId] }),
  foreignKey({ name: "production_work_order_origins_source_revision_fk", columns: [t.sourceWorkOrderId,t.companyId,t.sourceRevision], foreignColumns: [productionWorkOrderRevisions.workOrderId,productionWorkOrderRevisions.companyId,productionWorkOrderRevisions.revision] }),
  check("production_work_order_origins_reason_check", sql`char_length(btrim(${t.reason})) BETWEEN 4 AND 500`), check("production_work_order_origins_identity_check", sql`${t.workOrderId}<>${t.sourceWorkOrderId} AND ${t.sourceRevision}>0`),
]);

export const migrationOrderGroups = pgTable("migration_order_groups", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), projectId: text("project_id").notNull(),
  creationTransactionId: bigint("creation_transaction_id", { mode: "bigint" }).notNull().default(sql`txid_current()`),
  sourceProvider: text("source_provider").notNull(), externalOrderKey: text("external_order_key").notNull(), groupFingerprint: text("group_fingerprint").notNull(),
  sourceOrderNumber: text("source_order_number").notNull(), businessDate: date("business_date", { mode: "string" }).notNull(), currency: text("currency").notNull(), priceBasis: text("price_basis").notNull(),
  lineCount: integer("line_count").notNull(), headerCount: integer("header_count").notNull(), outputCount: integer("output_count").notNull(),
  amountExcludingTax: numeric("amount_excluding_tax", { precision: 18, scale: 2 }).notNull(), taxAmount: numeric("tax_amount", { precision: 18, scale: 2 }).notNull(), amountIncludingTax: numeric("amount_including_tax", { precision: 18, scale: 2 }).notNull(),
  sourceSnapshotEncrypted: text("source_snapshot_encrypted").notNull(), reason: text("reason").notNull(), createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(),
}, t => [
  uniqueIndex("migration_order_groups_identity_company_uidx").on(t.id, t.companyId),
  uniqueIndex("migration_order_groups_identity_project_company_uidx").on(t.id, t.projectId, t.companyId),
  uniqueIndex("migration_order_groups_origin_uidx").on(t.companyId, sql`lower(btrim(${t.sourceProvider}))`, sql`btrim(${t.externalOrderKey})`),
  index("migration_order_groups_project_idx").on(t.companyId, t.projectId, t.id),
  foreignKey({ columns: [t.projectId, t.companyId], foreignColumns: [migrationProjects.id, migrationProjects.companyId] }),
  check("migration_order_groups_source_provider_check", sql`char_length(btrim(${t.sourceProvider})) BETWEEN 1 AND 150`),
  check("migration_order_groups_external_order_key_check", sql`char_length(btrim(${t.externalOrderKey})) BETWEEN 1 AND 200`),
  check("migration_order_groups_group_fingerprint_check", sql`${t.groupFingerprint} ~ '^[0-9a-f]{64}$'`),
  check("migration_order_groups_business_date_check", sql`${t.businessDate} >= DATE '1900-01-01'`),
  check("migration_order_groups_currency_check", sql`${t.currency}='CNY'`), check("migration_order_groups_price_basis_check", sql`${t.priceBasis}='tax_inclusive'`),
  check("migration_order_groups_line_count_check", sql`${t.lineCount}>0 AND ${t.lineCount}<=5000`), check("migration_order_groups_header_count_check", sql`${t.headerCount} BETWEEN 0 AND 1`),
  check("migration_order_groups_output_count_check", sql`${t.outputCount}>0 AND ${t.outputCount}<=5000`), check("migration_order_groups_amount_excluding_tax_check", sql`${t.amountExcludingTax}>=0`),
  check("migration_order_groups_tax_amount_check", sql`${t.taxAmount}>=0`), check("migration_order_groups_amount_including_tax_check", sql`${t.amountIncludingTax}>=0 AND ${t.amountIncludingTax}=${t.amountExcludingTax}+${t.taxAmount}`),
  check("migration_order_groups_reason_check", sql`char_length(btrim(${t.reason})) BETWEEN 4 AND 500`),
]);
export const migrationOrderOutputs = pgTable("migration_order_outputs", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), groupId: integer("group_id").notNull(), orderId: integer("order_id").notNull(),
  partitionKey: text("partition_key").notNull(), sourceSnapshotEncrypted: text("source_snapshot_encrypted").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("migration_order_outputs_company_id_order_id_key").on(t.companyId,t.orderId), uniqueIndex("migration_order_outputs_group_id_company_id_partition_key_key").on(t.groupId,t.companyId,t.partitionKey),
  uniqueIndex("migration_order_outputs_group_id_company_id_order_id_key").on(t.groupId,t.companyId,t.orderId),
  foreignKey({ columns:[t.groupId,t.companyId], foreignColumns:[migrationOrderGroups.id,migrationOrderGroups.companyId] }),
  foreignKey({ columns:[t.orderId,t.companyId], foreignColumns:[orders.id,orders.companyId] }),
]);
export const migrationOrderSources = pgTable("migration_order_sources", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), groupId: integer("group_id").notNull(), projectId: text("project_id").notNull(),
  recordId: integer("record_id").notNull(), recordRevision: integer("record_revision").notNull(), sourceHash: text("source_hash").notNull(), entityType: text("entity_type").notNull(),
  externalLineKey: text("external_line_key"), orderId: integer("order_id"), orderItemId: integer("order_item_id"), sourceDocumentId: text("source_document_id").notNull(), fileId: text("file_id").notNull(),
  sourceSheet: text("source_sheet").notNull(), sourceRowNumber: integer("source_row_number").notNull(), sourceSnapshotEncrypted: text("source_snapshot_encrypted").notNull(), createdAt: createdAt(),
}, t => [
  uniqueIndex("migration_order_sources_company_id_record_id_key").on(t.companyId,t.recordId), uniqueIndex("migration_order_sources_company_id_order_item_id_key").on(t.companyId,t.orderItemId),
  uniqueIndex("migration_order_sources_line_uidx").on(t.groupId,t.externalLineKey).where(sql`${t.entityType}='order_item'`), index("migration_order_sources_output_idx").on(t.companyId,t.orderId,t.orderItemId),
  index("migration_order_sources_group_entity_idx").on(t.groupId,t.companyId,t.entityType),
  foreignKey({ columns:[t.groupId,t.projectId,t.companyId], foreignColumns:[migrationOrderGroups.id,migrationOrderGroups.projectId,migrationOrderGroups.companyId] }),
  foreignKey({ columns:[t.recordId,t.projectId,t.companyId], foreignColumns:[migrationRecords.id,migrationRecords.projectId,migrationRecords.companyId] }),
  foreignKey({ columns:[t.fileId,t.projectId,t.companyId], foreignColumns:[migrationFiles.id,migrationFiles.projectId,migrationFiles.companyId] }),
  foreignKey({ columns:[t.sourceDocumentId,t.companyId], foreignColumns:[sourceDocuments.id,sourceDocuments.companyId] }),
  foreignKey({ columns:[t.groupId,t.companyId,t.orderId], foreignColumns:[migrationOrderOutputs.groupId,migrationOrderOutputs.companyId,migrationOrderOutputs.orderId] }),
  foreignKey({ columns:[t.orderItemId,t.orderId,t.companyId], foreignColumns:[orderItems.id,orderItems.orderId,orderItems.companyId] }),
  check("migration_order_sources_record_revision_check",sql`${t.recordRevision}>0`), check("migration_order_sources_source_hash_check",sql`${t.sourceHash} ~ '^[0-9a-f]{64}$'`),
  check("migration_order_sources_entity_type_check",sql`${t.entityType} IN('order','order_item')`), check("migration_order_sources_source_row_number_check",sql`${t.sourceRowNumber}>0`),
  check("migration_order_sources_check",sql`(${t.entityType}='order' AND ${t.externalLineKey} IS NULL AND ${t.orderId} IS NULL AND ${t.orderItemId} IS NULL) OR (${t.entityType}='order_item' AND ${t.externalLineKey} IS NOT NULL AND char_length(btrim(${t.externalLineKey})) BETWEEN 1 AND 200 AND ${t.orderId} IS NOT NULL AND ${t.orderItemId} IS NOT NULL)`),
]);

// Entire-warehouse physical counts retain their original baseline and every draft revision.
export const inventoryStocktakes = pgTable("inventory_stocktakes", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), number: text("number").notNull(),
  warehouseId: integer("warehouse_id").notNull(), warehouseCode: text("warehouse_code").notNull(), warehouseName: text("warehouse_name").notNull(), batchManaged: integer("batch_managed").notNull(),
  status: text("status").notNull().default("draft"), revision: integer("revision").notNull().default(1), snapshotAt: timestamp("snapshot_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(), snapshotDate: date("snapshot_date", { mode: "string" }).notNull(),
  baselineJson: jsonb("baseline_json").notNull(), baselineMovementId: integer("baseline_movement_id").notNull().default(0), reason: text("reason").notNull(), documentCustomValues: jsonb("document_custom_values").notNull().default(sql`'{}'::jsonb`),
  businessDate: date("business_date", { mode: "string" }), documentId: integer("document_id"), approvedAt: timestamp("approved_at", { withTimezone: true, mode: "string" }), approvedByUserId: integer("approved_by_user_id").references(() => users.id),
  createdByUserId: integer("created_by_user_id").notNull().references(() => users.id), createdAt: createdAt(), updatedAt: updatedAt(),
}, t => [
  uniqueIndex("inventory_stocktakes_identity_uidx").on(t.id,t.companyId), uniqueIndex("inventory_stocktakes_number_uidx").on(t.companyId,t.number), uniqueIndex("inventory_stocktakes_document_uidx").on(t.documentId).where(sql`${t.documentId} IS NOT NULL`), index("inventory_stocktakes_list_idx").on(t.companyId,t.createdAt.desc(),t.id.desc()),
  foreignKey({ name:"inventory_stocktakes_warehouse_fk", columns:[t.warehouseId,t.companyId], foreignColumns:[warehouses.id,warehouses.companyId] }), foreignKey({ name:"inventory_stocktakes_document_fk", columns:[t.documentId,t.companyId], foreignColumns:[inventoryDocuments.id,inventoryDocuments.companyId] }),
  check("inventory_stocktakes_status_check",sql`${t.status} IN('draft','approved','cancelled')`), check("inventory_stocktakes_revision_check",sql`${t.revision}>0 AND ${t.batchManaged} IN(0,1) AND ${t.baselineMovementId}>=0`),
  check("inventory_stocktakes_baseline_check",sql`jsonb_typeof(${t.baselineJson})='array' AND jsonb_array_length(${t.baselineJson})<=500`), check("inventory_stocktakes_reason_check",sql`char_length(btrim(${t.reason})) BETWEEN 4 AND 500`), check("inventory_stocktakes_custom_check",sql`jsonb_typeof(${t.documentCustomValues})='object'`),
  check("inventory_stocktakes_approval_check",sql`(${t.status}='approved' AND ${t.businessDate} IS NOT NULL AND ${t.businessDate}>=${t.snapshotDate} AND ${t.approvedAt} IS NOT NULL AND ${t.approvedByUserId} IS NOT NULL) OR (${t.status}<>'approved' AND ${t.businessDate} IS NULL AND ${t.documentId} IS NULL AND ${t.approvedAt} IS NULL AND ${t.approvedByUserId} IS NULL)`),
]);
export const inventoryStocktakeLines = pgTable("inventory_stocktake_lines", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), stocktakeId: integer("stocktake_id").notNull(), lineNumber: integer("line_number").notNull(),
  productId: integer("product_id").notNull(), productCode: text("product_code").notNull(), productName: text("product_name").notNull(), unit: text("unit").notNull(), batchNumber: text("batch_number").notNull().default(""),
  baselineBalanceId: integer("baseline_balance_id"), baselineRevision: integer("baseline_revision"), bookQuantity: numeric("book_quantity",{precision:20,scale:6}).notNull(), reservedQuantity: numeric("reserved_quantity",{precision:20,scale:6}).notNull(), averageCost: numeric("average_cost",{precision:20,scale:6}).notNull(),
  countedQuantity: numeric("counted_quantity",{precision:20,scale:6}), unitCost: numeric("unit_cost",{precision:20,scale:6}), reason: text("reason").notNull().default(""), zeroCostReason: text("zero_cost_reason").notNull().default(""), customValues: jsonb("custom_values").notNull().default(sql`'{}'::jsonb`), documentLineId: integer("document_line_id"),
}, t => [
  uniqueIndex("inventory_stocktake_lines_identity_uidx").on(t.id,t.companyId), uniqueIndex("inventory_stocktake_lines_scope_uidx").on(t.stocktakeId,t.productId,t.batchNumber), uniqueIndex("inventory_stocktake_lines_number_uidx").on(t.stocktakeId,t.lineNumber), uniqueIndex("inventory_stocktake_lines_document_uidx").on(t.documentLineId).where(sql`${t.documentLineId} IS NOT NULL`),
  foreignKey({name:"inventory_stocktake_lines_parent_fk",columns:[t.stocktakeId,t.companyId],foreignColumns:[inventoryStocktakes.id,inventoryStocktakes.companyId]}), foreignKey({name:"inventory_stocktake_lines_product_fk",columns:[t.productId,t.companyId],foreignColumns:[products.id,products.companyId]}),
  foreignKey({name:"inventory_stocktake_lines_balance_fk",columns:[t.baselineBalanceId,t.companyId],foreignColumns:[inventoryBalances.id,inventoryBalances.companyId]}), foreignKey({name:"inventory_stocktake_lines_document_line_fk",columns:[t.documentLineId,t.companyId],foreignColumns:[inventoryDocumentLines.id,inventoryDocumentLines.companyId]}),
  check("inventory_stocktake_lines_quantities_check",sql`${t.lineNumber}>0 AND ${t.reservedQuantity}>=0 AND ${t.averageCost}>=0 AND (${t.countedQuantity} IS NULL OR ${t.countedQuantity}>=0) AND (${t.unitCost} IS NULL OR ${t.unitCost}>=0)`),
  check("inventory_stocktake_lines_baseline_check",sql`((${t.baselineBalanceId} IS NOT NULL AND ${t.baselineRevision}>0) OR (${t.baselineBalanceId} IS NULL AND ${t.baselineRevision} IS NULL AND ${t.bookQuantity}=0 AND ${t.reservedQuantity}=0 AND ${t.averageCost}=0)) IS TRUE`),
  check("inventory_stocktake_lines_custom_check",sql`jsonb_typeof(${t.customValues})='object'`), check("inventory_stocktake_lines_text_check",sql`char_length(${t.reason})<=500 AND char_length(${t.zeroCostReason})<=500 AND char_length(${t.batchNumber})<=100`),
]);
export const inventoryStocktakeVersions = pgTable("inventory_stocktake_versions", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), stocktakeId: integer("stocktake_id").notNull(), revision: integer("revision").notNull(), action: text("action").notNull(), reason: text("reason").notNull(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id), requestId: text("request_id").notNull(), snapshotJson: jsonb("snapshot_json").notNull(), createdAt: createdAt(),
}, t => [uniqueIndex("inventory_stocktake_versions_revision_uidx").on(t.stocktakeId,t.companyId,t.revision), foreignKey({name:"inventory_stocktake_versions_parent_fk",columns:[t.stocktakeId,t.companyId],foreignColumns:[inventoryStocktakes.id,inventoryStocktakes.companyId]}),
  check("inventory_stocktake_versions_shape_check",sql`(${t.revision}>0 AND ${t.action} IN('create','save','approve','cancel') AND jsonb_typeof(${t.snapshotJson})='object' AND ${t.snapshotJson}->>'id'=${t.stocktakeId}::text AND ${t.snapshotJson}->>'revision'=${t.revision}::text AND jsonb_typeof(${t.snapshotJson}->'lines')='array' AND jsonb_array_length(${t.snapshotJson}->'lines')<=500) IS TRUE`),
]);
export const inventoryStocktakeRequests = pgTable("inventory_stocktake_requests", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull().references(() => companies.id), requestId: text("request_id").notNull(), requestHash: text("request_hash").notNull(), actorUserId: integer("actor_user_id").notNull().references(() => users.id),
  stocktakeId: integer("stocktake_id").notNull(), action: text("action").notNull(), responseJson: jsonb("response_json").notNull(), createdAt: createdAt(),
}, t => [uniqueIndex("inventory_stocktake_requests_scope_uidx").on(t.companyId,t.requestId), foreignKey({name:"inventory_stocktake_requests_parent_fk",columns:[t.stocktakeId,t.companyId],foreignColumns:[inventoryStocktakes.id,inventoryStocktakes.companyId]}),
  check("inventory_stocktake_requests_shape_check",sql`(${t.action} IN('create','save','approve','cancel') AND ${t.requestHash}~'^[a-f0-9]{64}$' AND jsonb_typeof(${t.responseJson})='object' AND ${t.responseJson}->'stocktake'->>'id'=${t.stocktakeId}::text) IS TRUE`),
]);

export const orderEvidence = pgTable("order_evidence", {
  companyId: integer("company_id").notNull(),
  orderId: integer("order_id").notNull(),
  part: integer("part").notNull(),
  bodyEncrypted: text("body_encrypted").notNull(),
}, t => [
  primaryKey({columns:[t.companyId, t.orderId, t.part]}),
  foreignKey({name:"order_evidence_parent_fk",columns:[t.orderId,t.companyId],foreignColumns:[orders.id,orders.companyId]}).onDelete("cascade"),
  check("order_evidence_part_check",sql`${t.part} BETWEEN 0 AND 4`),
  check("order_evidence_body_check",sql`left(${t.bodyEncrypted},3)='v1:'`),
]);

export const companyChatMessages = pgTable("company_chat_messages", {
  id: serial("id").primaryKey(), companyId: integer("company_id").notNull(),
  senderId: integer("sender_id").notNull(), recipientId: integer("recipient_id").notNull(),
  clientId: text("client_id").notNull(), bodyEncrypted: text("body_encrypted").notNull(),
  replyToId: integer("reply_to_id"),
  createdAt: timestamp("created_at",{withTimezone:true,mode:"string"}).notNull().default(sql`clock_timestamp()`),
  readAt: timestamp("read_at",{withTimezone:true,mode:"string"}),
}, t => [
  foreignKey({name:"company_chat_sender_fk",columns:[t.companyId,t.senderId],foreignColumns:[companyMembers.companyId,companyMembers.userId]}),
  foreignKey({name:"company_chat_recipient_fk",columns:[t.companyId,t.recipientId],foreignColumns:[companyMembers.companyId,companyMembers.userId]}),
  foreignKey({name:"company_chat_reply_fk",columns:[t.companyId,t.replyToId],foreignColumns:[t.companyId,t.id]}),
  check("company_chat_reply_check",sql`${t.replyToId} IS NULL OR ${t.replyToId} < ${t.id}`),
  check("company_chat_peer_check",sql`${t.senderId} <> ${t.recipientId}`),
  check("company_chat_client_check",sql`${t.clientId} ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$'`),
  check("company_chat_body_check",sql`left(${t.bodyEncrypted},3)='v1:'`),
  uniqueIndex("company_chat_client_uidx").on(t.companyId,t.senderId,t.clientId),
  uniqueIndex("company_chat_identity_uidx").on(t.companyId,t.id),
  index("company_chat_pair_idx").on(t.companyId,t.senderId,t.recipientId,t.id.desc()),
  index("company_chat_unread_idx").on(t.companyId,t.recipientId,t.senderId,t.id).where(sql`${t.readAt} IS NULL`),
]);

export const companyChatFiles = pgTable("company_chat_files", {
  companyId: integer("company_id").notNull(), messageId: integer("message_id").notNull(),
  metadataEncrypted: text("metadata_encrypted").notNull(), originalEncrypted: text("original_encrypted").notNull(),
  stateEncrypted: text("state_encrypted"), revision: integer("revision").notNull().default(1),
  editorId: integer("editor_id").notNull().references(()=>users.id), updatedAt: updatedAt(),
}, t => [
  primaryKey({columns:[t.companyId,t.messageId]}),
  foreignKey({name:"chat_file_message_fk",columns:[t.companyId,t.messageId],foreignColumns:[companyChatMessages.companyId,companyChatMessages.id]}).onDelete("cascade"),
  check("chat_file_body_check",sql`${t.revision} > 0 AND left(${t.metadataEncrypted},3)='v1:' AND left(${t.originalEncrypted},3)='v1:' AND (${t.stateEncrypted} IS NULL OR left(${t.stateEncrypted},3)='v1:')`),
]);
