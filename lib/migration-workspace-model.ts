import type { EntityType } from "./migration-v2";
import { ENTITY_FIELDS, MigrationV2Error, jsonObject } from "./migration-v2";
import { jsonRecordForResponse } from "./enterprise-api-security";
import { decryptSecret } from "./secrets";
export type Row = Record<string, unknown>;
export type Issue = { field: string; code: string; message: string; severity: "blocking" | "warning" };
export const MIGRATION_COMMIT_ENTITIES = ["company_department", "employee", "product_category", "product_brand", "supplier", "product", "warehouse", "customer_group", "customer", "customer_org_unit"] as const;
export type MasterType = typeof MIGRATION_COMMIT_ENTITIES[number];
export type Prepared = { row: Row; id: number; entity: EntityType; normalized: Row; customValues: Row; externalKey: string; decision: string; targetId: number | null; issues: Issue[]; dependencies: Array<{ field: string; entity: MasterType; key: string; scope?: string }>; resolved: Record<string, number>; customProtected?: string; mappingNeedsReview?: boolean };
export const TABLES: Record<MasterType, string> = { company_department: "company_departments", employee: "employees", product_category: "product_categories", product_brand: "product_brands", supplier: "suppliers", product: "products", warehouse: "warehouses", customer_group: "customer_groups", customer: "customers", customer_org_unit: "customer_org_units" };
export const key = (v: unknown) => String(v ?? "").trim().toUpperCase();
export const text = (v: unknown) => String(v ?? "").trim();
export const supported = (v: string): v is MasterType => (MIGRATION_COMMIT_ENTITIES as readonly string[]).includes(v);
export const provider = (p: Row) => text(p.source_provider).toLowerCase() || `project:${p.id}`;
export const fault = (message: string, code = "migration_workspace_invalid", status = 400, detail: Row = {}) => new MigrationV2Error(message, status, code, detail);
export async function rawValues(row: Row) { return jsonObject(jsonObject(JSON.parse(await decryptSecret(String(row.raw_encrypted)))).values); }
const UNSAFE_MAPPING_KEYS = new Set(["__proto__", "prototype", "constructor"]);
export const MAPPING_REVIEW_MESSAGE = "旧字段映射方向不明确或包含无效字段，请打开工作表映射重新确认；系统未猜测字段对应关系";
/** Resolve legacy direction only when raw headers and permitted targets prove it. */
export function resolveMigrationFieldMapping(row: Row, raw: Row): { fieldMapping: Record<string, string | null>; mappingNeedsReview: boolean; mappingIssue: string } {
  const proposal = jsonObject(row.proposed_json), supplied = proposal.fieldMapping;
  const bad = () => ({ fieldMapping: {}, mappingNeedsReview: true, mappingIssue: MAPPING_REVIEW_MESSAGE });
  if (supplied != null && (typeof supplied !== "object" || Array.isArray(supplied))) return bad();
  const entries = Object.entries(jsonObject(supplied)), fields = Object.hasOwn(ENTITY_FIELDS, String(row.entity_type)) ? ENTITY_FIELDS[String(row.entity_type) as EntityType] as readonly string[] : [];
  const validTarget = (target: string) => !UNSAFE_MAPPING_KEYS.has(target) && (fields.includes(target) || /^customValues\.[A-Za-z][A-Za-z0-9_]{0,99}$/.test(target) && !UNSAFE_MAPPING_KEYS.has(target.slice(13)));
  const validHeader = (header: string) => !UNSAFE_MAPPING_KEYS.has(header) && Object.hasOwn(raw, header);
  const candidate = (reverse: boolean): Record<string, string | null> | null => {
    const result: Record<string, string | null> = {}, targets = new Set<string>();
    for (const [left, right] of entries) {
      if (right == null || right === "") {
        if (reverse ? !validTarget(left) : !validHeader(left)) return null;
        if (!reverse) result[left] = null;
        continue;
      }
      if (typeof right !== "string") return null;
      const source = reverse ? right : left, target = reverse ? left : right;
      if (!validHeader(source) || !validTarget(target) || Object.hasOwn(result, source) || targets.has(target)) return null;
      result[source] = target; targets.add(target);
    }
    return result;
  };
  const direct = candidate(false), reverse = candidate(true), marker = proposal.fieldMappingDirection;
  let resolved: Record<string, string | null> | null;
  if (marker === "source_to_target") resolved = direct;
  else if (marker === "target_to_source") resolved = reverse;
  else if (marker != null) return bad();
  else {
    // aiOnlySuggestion survives manual remapping in old versions and proves nothing.
    const signature = (mapping: Record<string, string | null>) => JSON.stringify(Object.entries(mapping).filter(([, target]) => target !== null).sort(([a], [b]) => a.localeCompare(b)));
    if (direct && reverse && signature(direct) !== signature(reverse)) return bad();
    resolved = direct ?? reverse;
  }
  return resolved ? { fieldMapping: resolved, mappingNeedsReview: false, mappingIssue: "" } : bad();
}
export function mapValues(raw: Row, mapping: Row) {
  const normalized: Row = {}, customValues: Row = {};
  for (const [source, target] of Object.entries(mapping)) {
    if (typeof target !== "string" || !target || !Object.hasOwn(raw, source) || UNSAFE_MAPPING_KEYS.has(source) || UNSAFE_MAPPING_KEYS.has(target) || target.startsWith("customValues.") && UNSAFE_MAPPING_KEYS.has(target.slice(13))) continue;
    if (target.startsWith("customValues.")) customValues[target.slice(13)] = raw[source]; else normalized[target] = raw[source];
  }
  return { normalized, customValues };
}
export function defaultExternalKey(entity: EntityType, normalized: Row) {
  if (entity === "customer_org_unit") return text(normalized.customerCode) && text(normalized.code) ? `${text(normalized.customerCode)}/${text(normalized.code)}` : "";
  if (entity === "order") return text(normalized.externalOrderKey) || text(normalized.orderNumber);
  if (entity === "order_item") {
    const orderKey = text(normalized.externalOrderKey) || text(normalized.orderNumber), lineKey = text(normalized.externalLineKey) || text(normalized.lineNumber);
    return orderKey && lineKey ? `${orderKey}/${lineKey}` : "";
  }
  return text(normalized[entity === "employee" ? "employeeCode" : "code"]);
}
export async function prepare(row: Row): Promise<Prepared> {
  const proposal = jsonObject(row.proposed_json), workspace = jsonObject(proposal.workspace);
  const initialized = workspace.initialized === true || Object.keys(jsonObject(row.normalized_json)).length > 0;
  const raw = await rawValues(row), mapping = resolveMigrationFieldMapping(row, raw);
  const mapped = initialized ? { normalized: await jsonRecordForResponse(row.normalized_json), customValues: await jsonRecordForResponse(row.custom_values_json) } : mapValues(raw, mapping.fieldMapping);
  const entity = String(row.entity_type) as EntityType;
  return { row, id: Number(row.id), entity, ...mapped, externalKey: row.external_key == null ? defaultExternalKey(entity, mapped.normalized) : text(row.external_key), decision: text(workspace.decision) || "create", targetId: workspace.targetId == null ? null : Number(workspace.targetId), mappingNeedsReview: mapping.mappingNeedsReview, issues: mapping.mappingNeedsReview ? [{ field: "fieldMapping", code: "migration_mapping_direction_review", message: mapping.mappingIssue, severity: "blocking" }] : [], dependencies: [], resolved: {} };
}
export function add(p: Prepared, field: string, message: string, code = "migration_field_invalid") {
  if (!p.issues.some(i => i.field === field && i.code === code)) p.issues.push({ field, code, message, severity: "blocking" });
}
export function normalize(p: Prepared) {
  if (p.decision === "skip") return;
  if (!supported(p.entity)) { add(p, "entityType", "此类型需专用历史/期初迁移流程，当前不能正式入库", "migration_entity_not_supported"); return; }
  const fields = ENTITY_FIELDS[p.entity] as readonly string[];
  for (const field of Object.keys(p.normalized)) if (!fields.includes(field)) add(p, field, "不支持此标准字段；扩展内容请映射到已定义的自定义字段");
  for (const field of fields) {
    const v = p.normalized[field]; if (v === undefined || v === null) continue;
    if (!["string", "number", "boolean"].includes(typeof v)) { add(p, field, "标准字段必须是文本、数字或是/否值"); continue; }
    p.normalized[field] = text(v);
    if (text(v).length > (field === "originalPermissionText" ? 2000 : 500)) add(p, field, "字段内容过长");
  }
  const n = p.normalized, codeField = p.entity === "employee" ? "employeeCode" : "code";
  n[codeField] = key(n[codeField]);
  if (!n[codeField] || text(n[codeField]).length > 100 || /[\x00-\x1f]/.test(text(n[codeField]))) add(p, codeField, "编码必填，最多100字，不能含控制字符");
  if (!text(n.name) || text(n.name).length > 200) add(p, "name", "名称必填且最多200字");
  if (!p.externalKey || p.externalKey.length > 200 || /[\x00-\x1f]/.test(p.externalKey)) add(p, "externalKey", "来源键必填，最多200字；客户部门建议使用客户编码/部门编码");
  const statuses = p.entity === "employee" ? ["active", "probation", "leave", "terminated"] : ["active", "archived"];
  const aliases: Record<string, string> = { "启用": "active", "在职": "active", "正常": "active", "禁用": "archived", "停用": "archived", "离职": "terminated", "试用期": "probation", "休假": "leave" };
  n.status = aliases[text(n.status)] || text(n.status) || "active";
  if (!statuses.includes(String(n.status))) add(p, "status", `状态应为 ${statuses.join(" / ")}`);
  if (n.taxNumber) { n.taxNumber = key(n.taxNumber); if (!/^[0-9A-Z]{15,20}$/.test(String(n.taxNumber))) add(p, "taxNumber", "税号须为15至20位大写字母或数字"); }
  if (p.entity === "product") {
    if (!text(n.unit) || text(n.unit).length > 30) add(p, "unit", "商品计量单位必填且最多30字");
    if (n.taxRate !== undefined && n.taxRate !== "") {
      const rate = String(n.taxRate), percent = rate.endsWith("%"), value = Number(percent ? rate.slice(0, -1) : rate) / (percent ? 100 : 1);
      if (!/^\d+(?:\.\d{1,6})?%?$/.test(rate) || !Number.isFinite(value) || value < 0 || value > 1 || Math.abs(value * 1e6 - Math.round(value * 1e6)) > 0.00001) add(p, "taxRate", "税率填写0至1的小数或明确百分比，例如0.13或13%，最多6位小数"); else n.taxRate = value.toFixed(6);
    }
  }
  if (p.entity === "warehouse") {
    n.warehouseType = text(n.warehouseType) || "general";
    if (!["shipping", "returns", "defective", "reserve", "general"].includes(String(n.warehouseType))) add(p, "warehouseType", "仓库类型应为 general / shipping / returns / defective / reserve");
    for (const field of ["batchManaged", "shippingWarehouse", "returnsWarehouse", "allowNegativeStock"]) {
      const value = text(n[field]).toLowerCase();
      if (["", "0", "false", "否", "不允许"].includes(value)) n[field] = 0;
      else if (["1", "true", "是", "允许"].includes(value)) n[field] = 1;
      else add(p, field, "请填写是/否、true/false或1/0");
    }
  }
  if (p.entity === "customer_org_unit") {
    n.unitType = text(n.unitType) || "department";
    if (!["division", "department", "team", "cost_center"].includes(String(n.unitType))) add(p, "unitType", "部门类型应为 division / department / team / cost_center");
    if (!text(n.customerCode)) add(p, "customerCode", "客户部门必须明确客户编码");
  }
  if (p.entity === "customer" && !text(n.groupCode)) add(p, "groupCode", "客户必须填写客户组编码；请先导入客户组");
  if (p.entity === "company_department" && text(n.managerEmployeeCode)) add(p, "managerEmployeeCode", "当前部门档案无独立负责人字段，请清空此映射或用自定义字段保留");
  if (p.entity === "customer") for (const field of ["shortName", "bankRoutingNumber"]) if (text(n[field])) add(p, field, "当前客户档案无此标准字段，请创建对应自定义字段后映射，原始内容仍保留");
  const dependency = (field: string, entity: MasterType, scope?: string) => { if (text(n[field])) p.dependencies.push({ field, entity, key: text(n[field]), scope }); };
  if (p.entity === "company_department" || p.entity === "product_category") dependency("parentCode", p.entity);
  if (p.entity === "employee") dependency("departmentCode", "company_department");
  if (p.entity === "warehouse") dependency("managerEmployeeCode", "employee");
  if (p.entity === "product") { dependency("categoryCode", "product_category"); dependency("brandCode", "product_brand"); dependency("supplierCode", "supplier"); }
  if (p.entity === "customer") dependency("groupCode", "customer_group");
  if (p.entity === "customer_org_unit") { dependency("customerCode", "customer"); dependency("parentCode", "customer_org_unit", text(n.customerCode)); }
}
export function dependencyMatches(p: Prepared, dep: Prepared["dependencies"][number]) {
  return p.entity === dep.entity && (key(p.externalKey) === key(dep.key) || key(p.normalized[dep.entity === "employee" ? "employeeCode" : "code"]) === key(dep.key)) && (!dep.scope || key(p.normalized.customerCode) === key(dep.scope));
}
