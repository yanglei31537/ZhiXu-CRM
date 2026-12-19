import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { jsonRecord, protectLoadedCustomValues } from "./enterprise-api-security";
import { fieldVersion, hasFieldValue, isCredit, parseFieldRule, scaledMetric, type FieldSnapshot } from "./sales-field-rules";

type Catalogue = Awaited<ReturnType<typeof loadSalesFields>>;
export async function loadSalesFields(db: PostgresDatabase, companyId: number, entity: "order" | "order_item", expected: unknown) {
  const {results} = await db.prepare(`SELECT field_key,label,data_type,required,options_json,validation_json,revision
    FROM custom_field_definitions WHERE company_id=? AND entity_type=? AND status='active'
    ORDER BY sort_order,id FOR SHARE`).bind(companyId,entity).all<Record<string,unknown>>();
  const definitions = results.map(row => {
    const validation = row.validation_json as Record<string,unknown>;
    const rule = parseFieldRule(entity, String(row.data_type), row.options_json as unknown[],validation.calculation);
    return { fieldKey:String(row.field_key), label:String(row.label), revision:Number(row.revision), ...rule };
  });
  if ((expected !== undefined || definitions.some(f => f.kind !== "record")) && expected !== fieldVersion(definitions))
    throw new AuthError("销售字段或计算规则已更新，请重新打开开单窗口核对后再保存。",409,"sales_fields_changed");
  return { definitions, rows:results };
}

export async function prepareSalesFields(catalogue: Catalogue, input: unknown) {
  const values = jsonRecord(input, "销售自定义字段");
  const encrypted = await protectLoadedCustomValues(values,values,catalogue.rows);
  const rules: FieldSnapshot[] = [];
  let credit = false;
  for (const field of catalogue.definitions) {
    const value = values[field.fieldKey];
    if (!hasFieldValue(value)) continue;
    if (field.kind === "ratio" || field.kind === "sum") scaledMetric(value,field.kind);
    if (isCredit(field,value)) credit = true;
    rules.push(field);
  }
  return { encrypted, rules:JSON.stringify(rules), credit };
}
