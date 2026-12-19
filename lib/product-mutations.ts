import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { encryptSecret } from "./secrets";
import { isProductCode } from "./product-code";
import {
  assertOnlyKeys, enumValue, jsonRecordForResponse, optionalPositiveInteger, optionalText,
  plainObject, protectDefinedCustomValues, requiredText, safeAuditJson,
} from "./enterprise-api-security";

const MASTER_TABLES = { product: "products", category: "product_categories", brand: "product_brands", supplier: "suppliers" } as const;
export const DEFAULT_PRODUCT_TAX_RATE = 0.13;

export async function assertProductUnitUnused(transaction: Db, id: number, companyId: number) {
  const referenced = await transaction.prepare(`SELECT 1 AS used WHERE
    EXISTS (SELECT 1 FROM inventory_movements WHERE product_id=? AND company_id=?) OR
    EXISTS (SELECT 1 FROM purchase_order_lines WHERE product_id=? AND company_id=?) OR
    EXISTS (SELECT 1 FROM order_items WHERE product_id=? AND company_id=?) OR
    EXISTS (SELECT 1 FROM production_boms WHERE product_id=? AND company_id=?) OR
    EXISTS (SELECT 1 FROM production_bom_lines WHERE product_id=? AND company_id=?) OR
    EXISTS (SELECT 1 FROM inventory_opening_lines WHERE product_id=? AND company_id=?) OR
    EXISTS (SELECT 1 FROM inventory_transfer_lines WHERE product_id=? AND company_id=?)`)
    .bind(id, companyId, id, companyId, id, companyId, id, companyId, id, companyId, id, companyId, id, companyId).first();
  if (referenced) throw new AuthError("商品已有订单、库存或生产 BOM 引用（含归档版本），不能直接改变计量单位。不同包装或单位请建立独立商品，避免把箱数当作件数。", 409, "product_unit_in_use");
}

/** Both manual and confirmed assistant edits use the caller's transaction and employee identity. */
export async function updateMasterRecord(transaction: Db, input: {
  companyId: number;
  actor: { id: number; displayName: string };
  entity: keyof typeof MASTER_TABLES;
  id: number;
  revision: number;
  reason: string;
  payload: Record<string, unknown>;
  expected?: { code: string; requestId: string };
}) {
  const { companyId, actor, entity, id, revision, reason, payload, expected } = input;
  await lockCompany(transaction, companyId);
  const table = MASTER_TABLES[entity];
  const before = await transaction.prepare(`SELECT * FROM ${table} WHERE id=? AND company_id=? FOR UPDATE`)
    .bind(id, companyId).first<Record<string, unknown>>();
  if (!before) throw new AuthError("资料不存在或不属于当前公司", 404, "master_record_missing");
  if (Number(before.revision) !== revision) throw new AuthError("资料已被其他人修改，请刷新后重试", 409, "revision_conflict");
  if (expected && (entity !== "product" || before.code !== expected.code || before.status !== "active")) {
    throw new AuthError("商品编码或状态已变化，请重新确认", 409, "product_target_changed");
  }
  const updates: Record<string, string | number | null> = {};
  const text = (key: string, column: string, label: string, max: number, required = false) => {
    if (Object.hasOwn(payload, key)) updates[column] = required ? requiredText(payload[key], label, max) : optionalText(payload[key], label, max);
  };
  if (Object.hasOwn(payload, "code")) updates.code = entity === "product"
    ? normalizedProductCode(payload.code) : normalizedCode(payload.code, "编码");
  text("name", "name", "名称", entity === "product" ? 240 : entity === "supplier" ? 200 : 160, true);
  if (Object.hasOwn(payload, "status")) updates.status = recordStatus(payload.status);
  if (entity === "product") {
    text("specification", "specification", "规格", 300); text("model", "model", "型号", 160);
    text("barcode", "barcode", "条码", 100); text("unit", "unit", "单位", 50);
    if (Object.hasOwn(updates, "unit") && updates.unit !== String(before.unit ?? "")) {
      await assertProductUnitUnused(transaction, id, companyId);
    }
    if (Object.hasOwn(payload, "taxRate")) updates.tax_rate = numberInRange(payload.taxRate, 0, 1, "税率");
    for (const [key, column, referenceTable, label] of [
      ["categoryId", "category_id", "product_categories", "商品分类"], ["brandId", "brand_id", "product_brands", "品牌"],
      [Object.hasOwn(payload, "primarySupplierId") ? "primarySupplierId" : "supplierId", "primary_supplier_id", "suppliers", "默认供应商"],
    ] as const) {
      if (!Object.hasOwn(payload, key)) continue;
      const reference = optionalPositiveInteger(payload[key], label);
      if (reference && reference !== Number(before[column])) await requireReference(transaction, referenceTable, reference, companyId, label);
      updates[column] = reference;
    }
  }
  if (entity === "category") {
    if (Object.hasOwn(payload, "parentId")) {
      const parentId = optionalPositiveInteger(payload.parentId, "上级分类");
      if (parentId) {
        if (parentId === id) throw new AuthError("分类不能属于自身", 400, "category_cycle");
        if (parentId !== Number(before.parent_id)) await requireReference(transaction, "product_categories", parentId, companyId, "上级分类");
        const cycle = await transaction.prepare(`WITH RECURSIVE descendants(id) AS (
          SELECT id FROM product_categories WHERE company_id=? AND id=? UNION
          SELECT c.id FROM product_categories c JOIN descendants d ON c.parent_id=d.id WHERE c.company_id=?
        ) SELECT id FROM descendants WHERE id=?`).bind(companyId, id, companyId, parentId).first();
        if (cycle) throw new AuthError("上级分类不能是当前分类的下级", 400, "category_cycle");
      }
      updates.parent_id = parentId;
    }
    if (Object.hasOwn(payload, "sortOrder")) updates.sort_order = integerInRange(payload.sortOrder, 0, 1_000_000, 0, "排序");
    if (updates.status === "archived") {
      const child = await transaction.prepare("SELECT id FROM product_categories WHERE company_id=? AND parent_id=? AND status='active' LIMIT 1").bind(companyId, id).first();
      if (child) throw new AuthError("请先归档或移走启用中的下级分类", 409, "category_has_children");
    }
    if (updates.status === "active" && before.status === "archived") {
      const parentId = Object.hasOwn(updates, "parent_id") ? updates.parent_id : before.parent_id;
      if (parentId) await requireReference(transaction, "product_categories", Number(parentId), companyId, "上级分类");
    }
  }
  if (entity === "supplier") {
    for (const [key, column, label, max] of [
      ["shortName", "short_name", "简称", 100], ["contactName", "contact_name", "联系人", 100],
      ["address", "address", "地址", 500], ["bankName", "bank_name", "开户行", 200],
      ["purchasingDepartment", "purchasing_department", "采购部门", 200], ["purchaserName", "purchaser_name", "采购员", 100],
      ["settlementMethod", "settlement_method", "结算方式", 100],
    ] as const) text(key, column, label, max);
    if (Object.hasOwn(payload, "taxNumber")) {
      const taxNumber = optionalText(payload.taxNumber, "税号", 64).toUpperCase();
      if (taxNumber && !/^[0-9A-Z]{15,20}$/.test(taxNumber)) throw new AuthError("税号必须是 15-20 位数字或大写字母", 400, "invalid_tax_number");
      updates.tax_number = taxNumber || null;
    }
    if (Object.hasOwn(payload, "phone") || Object.hasOwn(payload, "contactPhone")) {
      const phone = optionalText(payload.contactPhone ?? payload.phone, "联系电话", 32);
      if (/[*•]{3,}/.test(phone)) throw new AuthError("联系电话不能提交脱敏值，请输入完整新号码或留空保留", 400, "masked_value_submitted");
      updates.contact_phone = phone || null;
    }
    if (Object.hasOwn(payload, "bankAccount")) {
      const account = optionalText(payload.bankAccount, "银行账号", 100);
      if (/[*•]{3,}/.test(account)) throw new AuthError("银行账号不能提交脱敏值", 400, "masked_value_submitted");
      updates.bank_account_encrypted = await encryptSecret(account);
    }
  }
  let customValueChanges: { before: Record<string, unknown>; after: Record<string, unknown> } | undefined;
  if (Object.hasOwn(payload, "customValues")) {
    const previousValues = await jsonRecordForResponse(before.custom_values);
    updates.custom_values = await protectDefinedCustomValues(transaction, companyId,
      entity === "category" ? "product_category" : entity === "brand" ? "product_brand" : entity,
      payload.customValues, previousValues);
    const nextValues = await jsonRecordForResponse(updates.custom_values);
    const changedKeys = Object.keys(payload.customValues as Record<string, unknown>).filter(key => JSON.stringify(previousValues[key]) !== JSON.stringify(nextValues[key]));
    customValueChanges = { before: Object.fromEntries(changedKeys.map(key => [key, previousValues[key] ?? null])), after: Object.fromEntries(changedKeys.map(key => [key, nextValues[key] ?? null])) };
  }
  if (!Object.keys(updates).length) throw new AuthError("没有提交需要修改的字段", 400, "empty_update");
  const keys = Object.keys(updates);
  const updated = await transaction.prepare(`UPDATE ${table} SET ${keys.map(key => `${key}=?${key === "custom_values" ? "::jsonb" : ""}`).join(",")},revision=revision+1,updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND company_id=? AND revision=? RETURNING revision`).bind(...keys.map(key => updates[key]), id, companyId, revision).first<{ revision: number }>();
  if (!updated) throw new AuthError("资料版本冲突，请刷新后重试", 409, "revision_conflict");
  const auditSnapshot = (record: Record<string, unknown>) => Object.fromEntries(Object.entries(record).filter(([key]) => !["bank_account_encrypted", "custom_values", "contact_phone"].includes(key)));
  await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`)
    .bind(companyId, actor.id, actor.displayName, updates.status === "archived" ? "archive" : updates.status === "active" && before.status === "archived" ? "restore" : "update",
      entity === "category" ? "product_category" : entity === "brand" ? "product_brand" : entity, String(id), safeAuditJson({
        reason, changedFields: keys, before: auditSnapshot(before), after: auditSnapshot({ ...before, ...updates, revision: Number(updated.revision) }),
        previousRevision: revision, nextRevision: Number(updated.revision), customValuesPreserved: !Object.hasOwn(payload, "customValues"),
        historicalCustomValuesPreserved: true, customFieldKeys: Object.hasOwn(payload, "customValues") ? Object.keys(payload.customValues as Record<string, unknown>) : [],
        customValueChanges, ...(expected ? {requestId:expected.requestId,source:"ai_assistant"} : {}),
      })).run();
  return { ok: true, entity, id, revision: Number(updated.revision) };
}

export async function createProduct(db: Db, payload: Record<string, unknown>, companyId: number, userId: number, actor: string, requestId?: string) {
  assertOnlyKeys(payload, ["entity", "companyId", "categoryId", "brandId", "primarySupplierId", "supplierId", "code", "name", "specification", "model", "barcode", "unit", "taxRate", "status", "externalCodes", "customValues"]);
  const categoryId = optionalPositiveInteger(payload.categoryId, "\u5546\u54c1\u5206\u7c7b");
  const brandId = optionalPositiveInteger(payload.brandId, "\u54c1\u724c");
  const primarySupplierId = optionalPositiveInteger(payload.primarySupplierId ?? payload.supplierId, "\u9996\u9009\u4f9b\u5e94\u5546");
  if (categoryId) await requireReference(db, "product_categories", categoryId, companyId, "\u5546\u54c1\u5206\u7c7b");
  if (brandId) await requireReference(db, "product_brands", brandId, companyId, "\u54c1\u724c");
  if (primarySupplierId) await requireReference(db, "suppliers", primarySupplierId, companyId, "\u9996\u9009\u4f9b\u5e94\u5546");
  const code = normalizedProductCode(payload.code);
  const name = requiredText(payload.name, "\u5546\u54c1\u540d\u79f0", 240);
  const specification = optionalText(payload.specification, "\u89c4\u683c", 300);
  const model = optionalText(payload.model, "\u578b\u53f7", 160);
  const barcode = optionalText(payload.barcode, "\u6761\u7801", 100);
  const unit = optionalText(payload.unit, "\u8ba1\u91cf\u5355\u4f4d", 50);
  const taxRate = numberInRange(payload.taxRate ?? DEFAULT_PRODUCT_TAX_RATE, 0, 1, "\u7a0e\u7387");
  const status = recordStatus(payload.status);
  const codes = externalCodes(payload.externalCodes);
  const customValues = await protectDefinedCustomValues(db, companyId, "product", payload.customValues);
  const row = await db.prepare(`INSERT INTO products
    (company_id,category_id,brand_id,primary_supplier_id,code,name,specification,model,barcode,unit,tax_rate,status,custom_values)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?::jsonb) RETURNING id,revision`).bind(
    companyId, categoryId, brandId, primarySupplierId, code, name, specification || null, model || null,
    barcode || null, unit || null, taxRate, status, customValues,
  ).first<{ id: number; revision: number }>();
  if (!row) throw new Error("\u5546\u54c1\u521b\u5efa\u5931\u8d25");
  for (const external of codes) await db.prepare(`INSERT INTO product_external_codes
    (company_id,product_id,source_system,external_code) VALUES (?,?,?,?)`).bind(companyId, row.id, external.sourceSystem, external.externalCode).run();
  await audit(db, companyId, userId, actor, "product", row.id, {
    ...(requestId ? {requestId,source:"ai_assistant"} : {}), code, name, categoryId, brandId, primarySupplierId, externalCodeSystems: codes.map(item => item.sourceSystem), customValues: payload.customValues,
  });
  return { entity: "product", id: Number(row.id), revision: Number(row.revision) };
}

export async function lockCompany(db: Db, companyId: number) {
  const row = await db.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
  if (!row) throw new AuthError("\u516c\u53f8\u4e0d\u5b58\u5728\u6216\u5df2\u505c\u7528", 404, "company_not_found");
}

export async function requireReference(db: Db, table: "product_categories" | "product_brands" | "suppliers", id: number, companyId: number, label: string) {
  const row = await db.prepare(`SELECT id FROM ${table} WHERE id=? AND company_id=? AND status='active' FOR UPDATE`).bind(id, companyId).first();
  if (!row) throw new AuthError(`${label}\u4e0d\u5b58\u5728\u3001\u5df2\u5f52\u6863\u6216\u4e0d\u5c5e\u4e8e\u5f53\u524d\u516c\u53f8`, 409, "scoped_reference_invalid");
}

export async function audit(db: Db, companyId: number, userId: number, actor: string, entityType: string, entityId: number, detail: unknown) {
  await db.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,'create',?,?,?)`).bind(companyId, userId, actor, entityType, String(entityId), safeAuditJson(detail)).run();
}

export function recordStatus(value: unknown) { return value == null || value === "" ? "active" : enumValue(value, ["active", "archived"] as const, "\u72b6\u6001"); }

export function normalizedProductCode(value: unknown) {
  const code = requiredText(value, "商品编码", 100);
  if (typeof value !== "string" || !isProductCode(value)) {
    throw new AuthError("商品编码须以汉字、英文字母或数字开头，其余位置还可使用 . _ / -", 400, "invalid_code");
  }
  return code.toUpperCase();
}

export function normalizedCode(value: unknown, label: string) {
  const code = requiredText(value, label, 100).toLocaleUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._\/-]*$/.test(code)) throw new AuthError(`${label}\u53ea\u80fd\u4f7f\u7528\u5b57\u6bcd\u3001\u6570\u5b57\u53ca . _ / -`, 400, "invalid_code");
  return code;
}
function numberInRange(value: unknown, min: number, max: number, label: string) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_number");
  return parsed;
}
export function integerInRange(value: unknown, min: number, max: number, fallback: number, label: string) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_integer");
  return parsed;
}
function externalCodes(value: unknown) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 50) throw new AuthError("\u5916\u90e8\u7f16\u7801\u4e0d\u80fd\u8d85\u8fc7 50 \u9879", 400, "invalid_external_codes");
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const row = plainObject(entry, `\u7b2c ${index + 1} \u4e2a\u5916\u90e8\u7f16\u7801`);
    assertOnlyKeys(row, ["sourceSystem", "externalCode"]);
    const sourceSystem = requiredText(row.sourceSystem, "\u6765\u6e90\u7cfb\u7edf", 100);
    const externalCode = requiredText(row.externalCode, "\u5916\u90e8\u7f16\u7801", 160);
    const key = `${sourceSystem.toLocaleLowerCase()}\u0000${externalCode.toLocaleUpperCase()}`;
    if (seen.has(key)) throw new AuthError("\u5916\u90e8\u7f16\u7801\u91cd\u590d", 400, "duplicate_external_code");
    seen.add(key);
    return { sourceSystem, externalCode };
  });
}
