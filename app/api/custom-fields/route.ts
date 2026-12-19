import { fieldPermissions } from "../../../lib/business-field-types";
import { parseFieldRule } from "../../../lib/sales-field-rules";
import { randomUUID } from "node:crypto";
import { ensureDatabase, jsonError } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin, type CompanyPermission } from "../../../lib/auth";
import {
  assertReportableField, assertOnlyKeys, boundedStringArray, enumValue, jsonRecord, noStore, plainObject,
  positiveInteger, requiredText, safeAuditJson,
} from "../../../lib/enterprise-api-security";

const ENTITY_TYPES = [
  "customer_group", "customer", "customer_org_unit", "order", "order_item", "product_category", "product_brand",
  "supplier", "product", "company_department", "employee", "warehouse", "warehouse_location", "inventory_document", "inventory_document_line",
  "quotation", "quotation_item", "contact", "opportunity", "activity", "purchase_order", "purchase_receipt", "production_bom", "production_work", "transfer", "opening", "cash_account", "settlement_bill", "settlement_payment", "shipment", "reservation", "sales_return", "purchase_return", "invoice_request", "migration_project", "intake_review",
] as const;
const DATA_TYPES = ["text", "number", "date", "datetime", "boolean", "select", "multi_select"] as const;

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"), "\u516c\u53f8");
    const entityType = params.get("entityType") ? normalizeEntityType(params.get("entityType")) : null;
    // A scoped business form may read its own definitions without receiving access
    // to every entity's field catalogue. Definition management remains admin-only.
    const businessReadPermission: Record<string, CompanyPermission> = {
      product: "products.read", product_category: "products.read", product_brand: "products.read",
      supplier: "suppliers.read", warehouse: "inventory.read", warehouse_location: "inventory.read", inventory_document: "inventory.read", inventory_document_line: "inventory.read",
      company_department: "departments.read", employee: "employees.read",
      customer_group: "customers.read", customer: "customers.read", customer_org_unit: "customers.read", order: "orders.read", order_item: "orders.read",
    };
    if (entityType==="intake_review") {
      const {permissions} = await requireCompanyPermission(request,companyId,"company.read");
      if (!permissions.includes("intake.create") && !permissions.includes("reviews.read")) throw new AuthError("无权查看采集字段",403,"permission_denied");
    } else if (entityType && Object.hasOwn(fieldPermissions,entityType)) {
      for (const permission of fieldPermissions[entityType as keyof typeof fieldPermissions]) await requireCompanyPermission(request,companyId,permission);
    } else await requireCompanyPermission(request, companyId, entityType ? businessReadPermission[entityType] : "custom_fields.read");
    const filters = ["company_id=?"];
    const bindings: Array<string | number> = [companyId];
    if (entityType) { filters.push("entity_type=?"); bindings.push(entityType); }
    if (params.get("includeArchived") !== "1") filters.push("status='active'");
    const db = await ensureDatabase();
    const result = await db.prepare(`SELECT id,company_id,entity_type,field_key,label,data_type,required,searchable,ai_aliases_json,
        options_json,validation_json,status,sort_order,revision,created_at,updated_at FROM custom_field_definitions
      WHERE ${filters.join(" AND ")} ORDER BY entity_type,sort_order,id`).bind(...bindings).all<Record<string, unknown>>();
    return noStore(Response.json({
      fields: result.results.map(row => ({
        id: Number(row.id), companyId: Number(row.company_id), entityType: String(row.entity_type), fieldKey: String(row.field_key),
        label: String(row.label), dataType: String(row.data_type), required: Number(row.required) === 1,
        searchable: Number(row.searchable) === 1, aiAliases: storedArray(row.ai_aliases_json).filter(item => typeof item === "string"),
        options: storedArray(row.options_json), validation: storedObject(row.validation_json), status: String(row.status),
        sortOrder: Number(row.sort_order), revision: Number(row.revision), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      })),
      entityTypes: ENTITY_TYPES,
      dataTypes: DATA_TYPES,
    }));
  } catch (error) { return jsonError(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await request.json());
    assertOnlyKeys(payload, ["companyId", "entityType", "fieldKey", "label", "dataType", "required", "searchable", "aiAliases", "options", "validation", "calculation", "status", "sortOrder"]);
    const companyId = positiveInteger(payload.companyId, "\u516c\u53f8");
    const auth = await requireCompanyPermission(request, companyId, "custom_fields.manage");
    const entityType = normalizeEntityType(payload.entityType);
    const dataType = normalizeDataType(payload.dataType);
    const generatedFieldKey = payload.fieldKey == null || payload.fieldKey === "";
    const fieldKey = generatedFieldKey ? automaticFieldKey() : requiredText(payload.fieldKey, "\u5b57\u6bb5\u952e", 64);
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(fieldKey)) throw new AuthError("\u5b57\u6bb5\u952e\u5fc5\u987b\u4ee5\u5c0f\u5199\u5b57\u6bcd\u5f00\u5934\uff0c\u4e14\u53ea\u80fd\u5305\u542b\u5c0f\u5199\u5b57\u6bcd\u3001\u6570\u5b57\u548c\u4e0b\u5212\u7ebf", 400, "invalid_field_key");
    const label = requiredText(payload.label, "\u663e\u793a\u540d\u79f0", 100);
    const required = booleanValue(payload.required, false, "\u5fc5\u586b\u6807\u8bb0");
    const searchable = booleanValue(payload.searchable, false, "\u53ef\u641c\u7d22\u6807\u8bb0");
    const aiAliases = boundedStringArray(payload.aiAliases, "AI \u522b\u540d", 30, 100);
    const options = parseOptions(payload.options, dataType);
    const validation = parseValidation(payload.validation, dataType);
    const rule = parseFieldRule(entityType, dataType, options, payload.calculation);
    if (rule.kind !== "record") { assertReportableField(fieldKey,label); validation.calculation = rule; }
    const status = payload.status == null || payload.status === "" ? "active" : enumValue(payload.status, ["active", "archived"] as const, "\u72b6\u6001");
    const sortOrder = integerValue(payload.sortOrder, 0, "\u6392\u5e8f");
    const db = await ensureDatabase();
    const row = await db.transaction(async transaction => {
      const company = await transaction.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
      if (!company) throw new AuthError("\u516c\u53f8\u4e0d\u5b58\u5728\u6216\u5df2\u505c\u7528", 404, "company_not_found");
      const inserted = await transaction.prepare(`INSERT INTO custom_field_definitions
        (company_id,entity_type,field_key,label,data_type,required,searchable,ai_aliases_json,options_json,validation_json,status,sort_order)
        VALUES (?,?,?,?,?,?,?,?::jsonb,?::jsonb,?::jsonb,?,?) RETURNING id,revision`).bind(
        companyId, entityType, fieldKey, label, dataType, required ? 1 : 0, searchable ? 1 : 0,
        JSON.stringify(aiAliases), JSON.stringify(options), JSON.stringify(validation), status, sortOrder,
      ).first<{ id: number; revision: number }>();
      if (!inserted) throw new Error("\u81ea\u5b9a\u4e49\u5b57\u6bb5\u521b\u5efa\u5931\u8d25");
      await transaction.prepare(`INSERT INTO audit_logs
        (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'create','custom_field_definition',?,?)`)
        .bind(companyId, auth.user.id, auth.user.displayName, String(inserted.id), safeAuditJson({
          entityType, fieldKey, label, dataType, required, searchable, aiAliases, optionCount: options.length, calculation:rule.kind,
        })).run();
      return inserted;
    });
    return Response.json({ field: {
      id: Number(row.id), companyId, entityType, fieldKey, label, dataType, required, searchable, aiAliases,
      options, validation, status, sortOrder, revision: Number(row.revision), generatedFieldKey,
    } }, { status: 201 });
  } catch (error) {
    if (error instanceof RangeError) return Response.json({error:error.message},{status:400});
    if ((error as { code?: string }).code === "23505") return Response.json({ error: "\u5f53\u524d\u5bf9\u8c61\u5df2\u5b58\u5728\u76f8\u540c\u5b57\u6bb5\u952e" }, { status: 409 });
    return jsonError(error);
  }
}

function normalizeEntityType(value: unknown) {
  return enumValue(value === "stock_document" ? "inventory_document" : value, ENTITY_TYPES, "\u9002\u7528\u5bf9\u8c61");
}
function normalizeDataType(value: unknown) {
  return enumValue(value === "multiselect" ? "multi_select" : value ?? "text", DATA_TYPES, "\u6570\u636e\u7c7b\u578b");
}
function automaticFieldKey() {
  return `cf_${randomUUID().replaceAll("-", "")}`;
}
function parseOptions(value: unknown, dataType: string) {
  const options = boundedStringArray(value, "\u9009\u9879", 200, 200);
  if (!["select", "multi_select"].includes(dataType) && options.length) throw new AuthError("\u53ea\u6709\u5355\u9009\u6216\u591a\u9009\u5b57\u6bb5\u53ef\u4ee5\u8bbe\u7f6e\u9009\u9879", 400, "options_not_allowed");
  return options;
}
function parseValidation(value: unknown, dataType: string) {
  const validation = jsonRecord(value, "\u6821\u9a8c\u89c4\u5219");
  assertOnlyKeys(validation, ["min", "max", "minLength", "maxLength"]);
  if (dataType === "number") {
    for (const key of ["min", "max"]) if (validation[key] != null && !Number.isFinite(Number(validation[key]))) throw new AuthError("\u6570\u503c\u8303\u56f4\u89c4\u5219\u65e0\u6548", 400, "invalid_validation");
    if (validation.min != null) validation.min = Number(validation.min);
    if (validation.max != null) validation.max = Number(validation.max);
    if (validation.min != null && validation.max != null && Number(validation.min) > Number(validation.max)) throw new AuthError("\u6700\u5c0f\u503c\u4e0d\u80fd\u5927\u4e8e\u6700\u5927\u503c", 400, "invalid_validation");
  } else if (dataType === "text") {
    for (const key of ["minLength", "maxLength"]) if (validation[key] != null && (!Number.isSafeInteger(Number(validation[key])) || Number(validation[key]) < 0 || Number(validation[key]) > 10_000)) throw new AuthError("\u6587\u672c\u957f\u5ea6\u89c4\u5219\u65e0\u6548", 400, "invalid_validation");
    if (validation.minLength != null) validation.minLength = Number(validation.minLength);
    if (validation.maxLength != null) validation.maxLength = Number(validation.maxLength);
    if (validation.minLength != null && validation.maxLength != null && Number(validation.minLength) > Number(validation.maxLength)) throw new AuthError("\u6700\u5c0f\u957f\u5ea6\u4e0d\u80fd\u5927\u4e8e\u6700\u5927\u957f\u5ea6", 400, "invalid_validation");
  } else if (Object.keys(validation).length) throw new AuthError("\u5f53\u524d\u5b57\u6bb5\u7c7b\u578b\u4e0d\u652f\u6301\u6570\u503c\u6216\u957f\u5ea6\u89c4\u5219", 400, "validation_not_allowed");
  return validation;
}
function booleanValue(value: unknown, fallback: boolean, label: string) {
  if (value == null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_boolean");
}
function integerValue(value: unknown, fallback: number, label: string) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 1_000_000) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_integer");
  return parsed;
}
function storedObject(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") try { const parsed = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; } catch { return {}; }
  return {};
}
function storedArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  return [];
}
