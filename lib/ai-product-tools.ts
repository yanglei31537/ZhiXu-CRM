import type { PostgresDatabase } from "../db/postgres-compat";
import type { AiScope } from "./ai-assistant-service";
import { AuthError, type CompanyPermission } from "./auth";
import { assertOnlyKeys, enumValue, plainObject, positiveInteger, requiredText } from "./enterprise-api-security";
import {
  assertProductUnitUnused, createProduct, DEFAULT_PRODUCT_TAX_RATE, lockCompany, normalizedProductCode, updateMasterRecord,
} from "./product-mutations";

type Data = Record<string, unknown>;
const permissions: CompanyPermission[] = ["company.read", "products.read", "products.write"];
const columns = {
  name: ["名称", 240], specification: ["规格", 300], model: ["型号", 160],
  barcode: ["条码", 100], unit: ["单位", 50], taxRate: ["税率", 0],
} as const;
type Key = keyof typeof columns;
type Fields = Partial<Record<Key, string | number>>;

async function authorize(scope: AiScope) {
  for (const permission of permissions) {
    if (!scope.permissions.includes(permission)) throw new AuthError("没有商品读写权限", 403, "permission_denied");
    await scope.authorize(permission);
  }
}

function parse(raw: Data, confirmed: boolean) {
  const capability = enumValue(raw.capability, ["products.create", "products.update"] as const, "商品操作");
  const create = capability === "products.create";
  const allowed = ["capability", "code", "fields"];
  if (!create) allowed.push("reason");
  if (confirmed && !create) allowed.push("id", "revision");
  assertOnlyKeys(raw, allowed);
  // Updates refer to an existing exact code, including legacy imported identifiers.
  const code = create ? normalizedProductCode(raw.code) : requiredText(raw.code, "商品编码", 100);
  const reason = create ? "" : requiredText(raw.reason, "修改原因", 500);
  const input = plainObject(raw.fields, "商品字段");
  assertOnlyKeys(input, Object.keys(columns));
  const fields: Fields = {};
  for (const key of Object.keys(columns) as Key[]) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    if (key === "taxRate") {
      // products.tax_rate is numeric(9,6). Do not round after the employee has confirmed a different value.
      if (typeof value !== "number" || value < 0 || value > 1 || Number(value.toFixed(6)) !== value) {
        throw new AuthError("税率请填写 0 到 1 的数字，最多六位小数", 400, "invalid_tax_rate");
      }
      fields.taxRate = value;
    } else {
      const [label, max] = columns[key];
      fields[key] = requiredText(value, label, max);
    }
  }
  if (create) {
    if (!fields.name) throw new AuthError("新增商品请提供名称", 400, "missing_product_name");
    fields.taxRate ??= DEFAULT_PRODUCT_TAX_RATE;
  }
  if (!Object.keys(fields).length) throw new AuthError("请填写要修改的商品字段", 400, "empty_update");
  return {capability, create, code, fields, reason};
}

function display(key: Key, value: unknown) {
  if (value == null || value === "") return "空";
  return key === "taxRate" ? Number((Number(value) * 100).toFixed(4)) + "%" : JSON.stringify(value);
}

export async function prepareProductEntry(db: PostgresDatabase, scope: AiScope, raw: Data): Promise<{
  data: Data; label: string; summary: string; required: CompanyPermission[];
}> {
  await authorize(scope);
  const {capability, create, code, fields, reason} = parse(raw, false);
  const required = [...permissions];
  const keys = Object.keys(fields) as Key[];
  if (create) {
    // Match the company's uniqueness index, including archived products.
    const duplicate = await db.prepare("SELECT id FROM products WHERE company_id=? AND upper(btrim(code))=?")
      .bind(scope.companyId, code).first();
    if (duplicate) throw new AuthError("商品编码已存在，请核对后再操作", 409, "duplicate_product_code");
    const custom = await db.prepare("SELECT id FROM custom_field_definitions WHERE company_id=? AND entity_type='product' AND status='active' AND required=1 LIMIT 1")
      .bind(scope.companyId).first();
    if (custom) throw new AuthError("商品有必填自定义字段，请在商品页面新增", 400, "required_custom_field_missing");
    const summary = keys.map(key => columns[key][0] + " " + display(key, fields[key])
      + (key === "taxRate" && !Object.hasOwn(raw.fields as Data, key) ? "（默认）" : "")).join("，");
    return {data: {capability, code, fields}, label: "新增商品 " + code, summary, required};
  }

  // Keep exact equality and let PostgreSQL use the company + normalized code uniqueness index.
  const row = await db.prepare(`SELECT id,revision,name,specification,model,barcode,unit,tax_rate FROM products
    WHERE company_id=? AND code=? AND status='active' AND upper(btrim(code))=upper(btrim(?))`)
    .bind(scope.companyId, code, code).first<Data>();
  if (!row) throw new AuthError("找不到该编码的启用商品，请核对完整商品编码", 404, "product_not_found");
  const id = positiveInteger(row.id, "商品编号"), revision = positiveInteger(row.revision, "商品版本");
  const changes: string[] = [];
  for (const key of keys) {
    const previous = key === "taxRate" ? row.tax_rate == null ? null : Number(row.tax_rate) : row[key];
    if (previous === fields[key]) {
      delete fields[key];
      continue;
    }
    if (key === "unit") await assertProductUnitUnused(db, id, scope.companyId);
    changes.push(columns[key][0] + " " + display(key, previous) + " → " + display(key, fields[key]));
  }
  if (!changes.length) throw new AuthError("商品字段与当前资料相同，无需修改", 400, "empty_update");
  const summary = changes.join("，") + "。原因 " + JSON.stringify(reason);
  return {data: {capability, code, fields, reason, id, revision}, label: "修改商品 " + code, summary, required};
}

export async function postProductEntry(
  tx: PostgresDatabase, scope: AiScope, actor: {id: number; displayName: string}, data: Data, requestId: string,
): Promise<string> {
  if (actor.id !== scope.userId) throw new AuthError("操作人已变化，请重新确认", 403, "permission_denied");
  await authorize(scope);
  const {create, code, fields, reason} = parse(data, true);
  const {companyId} = scope;
  if (create) {
    await lockCompany(tx, companyId);
    await createProduct(tx, {code, ...fields}, companyId, actor.id, actor.displayName, requestId);
  } else {
    await updateMasterRecord(tx, {
      companyId, actor, entity: "product", id: positiveInteger(data.id, "商品编号"),
      revision: positiveInteger(data.revision, "商品版本"), payload: fields, reason, expected: {code, requestId},
    });
  }
  const labels = (Object.keys(fields) as Key[]).map(key => columns[key][0]).join("、");
  return (create ? "已新增商品 " : "已修改商品 ") + code + "（" + labels + "）";
}
