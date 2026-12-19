import { ensureDatabase, jsonError } from "../../../../../db/runtime";
import { AuthError, requireCompanyPermission } from "../../../../../lib/auth";
import { jsonRecordForResponse, noStore, safeJsonForResponse } from "../../../../../lib/enterprise-api-security";
import { asDecimal, hasFieldValue, isCredit, ratioCents, ruleLabels, salesCents, type FieldSnapshot } from "../../../../../lib/sales-field-rules";
import { settlementCreditSql, settlementPaidSql } from "../../../../../lib/settlement-return-service";

type Stored = { sales_field_rules: FieldSnapshot[]; custom_values: unknown; gross: string };
type Line = Stored & { line_number: number; product_name: string };
type Context = { params: Promise<{ id: string }> };

function identifier(value: string | null) {
  if (!value || !/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2147483647)
    throw new AuthError("公司或订单编号无效", 400, "invalid_identifier");
  return Number(value);
}

// Only snapshots selected at posting can expose a value. Never return the original
// object, rule match option, or any request receipt containing private fields.
async function displayFields(row: Stored, scope: string) {
  if (!row.sales_field_rules.length) return [];
  const record = await jsonRecordForResponse(row.custom_values);
  const fields = [];
  for (const rule of row.sales_field_rules) {
    const { fieldKey, label, kind, revision } = rule;
    if (!Object.hasOwn(ruleLabels, kind) || !Object.hasOwn(record, fieldKey)) continue;
    const value = record[fieldKey];
    if (!hasFieldValue(value)) continue;
    // Apply the standard sensitive-key policy to the label as well as the generated key.
    const checks = safeJsonForResponse({ [fieldKey]: 1, [label]: 1 }) as Record<string, unknown>;
    const hidden = checks[fieldKey] !== 1 || checks[label] !== 1 || value === "[PROTECTED]";
    if (!hidden && !(typeof value === "string" || typeof value === "boolean" || typeof value === "number"
        || (Array.isArray(value) && value.every(item => typeof item === "string")))) continue;
    const text = hidden ? "已保护" : typeof value === "boolean" ? (value ? "是" : "否")
      : Array.isArray(value) ? value.join("、") : String(value) + (kind === "ratio" ? "%" : "");
    fields.push({ scope, label, kind, revision, text,
      calculated: !hidden && kind === "ratio" ? asDecimal(ratioCents(salesCents(row.gross), value), 2) : null,
      matched: !hidden && isCredit(rule, value) });
  }
  return fields;
}

export async function GET(request: Request, context: Context) {
  try {
    const params = new URL(request.url).searchParams;
    if (params.size !== 1) throw new AuthError("订单字段查询参数无效", 400, "invalid_order_field_query");
    const companyId = identifier(params.get("companyId")), orderId = identifier((await context.params).id);
    const auth = await requireCompanyPermission(request, companyId, "orders.read");
    const db = await ensureDatabase();
    const data = await db.transaction(async tx => {
      await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
      const order = await tx.prepare(`SELECT o.sales_field_rules,o.amount_including_tax::text AS gross,
          CASE WHEN o.sales_field_rules<>'[]'::jsonb THEN o.custom_values END AS custom_values,
          EXISTS(SELECT 1 FROM order_create_requests r WHERE r.company_id=o.company_id AND r.order_id=o.id
            AND r.response_json->'receivable'->>'id' IS NOT NULL) AS credit_sale
        FROM orders o WHERE o.company_id=? AND o.id=?`).bind(companyId, orderId).first<Stored & { credit_sale: boolean }>();
      if (!order) throw new AuthError("订单不存在或不属于当前公司", 404, "order_not_found");
      const items = await tx.prepare(`SELECT line_number,product_name,sales_field_rules,custom_values,amount_including_tax::text AS gross
        FROM order_items WHERE company_id=? AND order_id=? AND sales_field_rules<>'[]'::jsonb
        ORDER BY line_number,id`).bind(companyId, orderId).all<Line>();
      const fields = await displayFields(order, "整单");
      for (const item of items.results) fields.push(...await displayFields(item, "第 " + item.line_number + " 行 · " + item.product_name));
      const creditSale = order.credit_sale || fields.some(field => field.scope === "整单" && field.matched);
      const receivables = creditSale && auth.permissions.includes("finance.read")
        ? (await tx.prepare(`SELECT bill_number AS "billNumber",due_date::text AS "dueDate",amount::text AS amount,
              GREATEST(balance,0)::numeric(38,2)::text AS remaining,
              GREATEST(-balance,0)::numeric(38,2)::text AS "refundDue"
            FROM (SELECT b.id,b.business_date,b.bill_number,b.due_date,b.amount,
                b.amount-${settlementCreditSql}-${settlementPaidSql} AS balance
              FROM settlement_bills b WHERE b.company_id=? AND b.order_id=? AND b.direction='receivable'
                AND b.source_type='sales_order' AND b.status='open') bills
            ORDER BY business_date,id`).bind(companyId, orderId).all()).results
        : null;
      return { companyId, orderId, fields, creditSale, receivables };
    });
    return noStore(Response.json(data));
  } catch (error) {
    // A decryption or JSON error can include a fragment of the stored value.
    if (error instanceof AuthError) return noStore(jsonError(error));
    return noStore(Response.json({ error: "订单字段读取失败，请稍后再试" }, { status: 500 }));
  }
}
