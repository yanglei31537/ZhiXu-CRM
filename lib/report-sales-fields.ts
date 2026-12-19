import type { PostgresDatabase } from "../db/postgres-compat";
import { assertReportableField, jsonRecordForResponse } from "./enterprise-api-security";
import { asDecimal,hasFieldValue,isCredit,ratioCents,salesCents,scaledMetric,type FieldSnapshot } from "./sales-field-rules";

export type SalesMetric = {
  period:string; scope:string; fieldKey:string; label:string; revision:number; kind:FieldSnapshot["kind"];
  category:string; count:number; sales:string; result:string;
};
type Metric = Omit<SalesMetric,"result"|"sales"> & {gross:bigint; value:bigint};
type RecordRow = { id:number; period:string; gross:string; custom_values:unknown; sales_field_rules:FieldSnapshot[] };
export type FieldReport = { metrics:SalesMetric[]; warning?:string };

// Header and line amounts are independent bases. Never add dimensions to sales totals.
export function accumulateFields(groups:Map<string,Metric>, row:RecordRow, scope:string, values:Record<string,unknown>) {
  const gross = salesCents(row.gross);
  for (const rule of row.sales_field_rules) {
    const {fieldKey,label,revision,kind}=rule;
    const value=values[fieldKey];
    if (!hasFieldValue(value) || kind==="record") continue;
    assertReportableField(fieldKey,label);
    const fieldGroup = typeof value==="boolean" ? (value?"是":"否") : String(value);
    const category = kind==="group" || kind==="credit" ? fieldGroup + (isCredit(rule,value)?" · 赊销":"") : "";
    const key = JSON.stringify([row.period,scope,fieldKey,revision,category]);
    const metric=groups.get(key) ?? {period:row.period,scope,fieldKey,label,revision,kind,category,
      count:0,gross:BigInt(0),value:BigInt(0)};
    metric.count++;
    metric.gross+=gross;
    if (kind==="sum") metric.value+=scaledMetric(value,kind);
    if (kind==="ratio") metric.value+=ratioCents(gross,value);
    groups.set(key,metric);
  }
}

// Query in bounded pages inside the caller's repeatable-read report transaction.
// Only decrypt matching records here. No raw custom values are returned to the client.
export async function readSalesFieldReport(db:PostgresDatabase,scope:{sql:string;bindings:(number|string)[]},bucket:string):Promise<FieldReport> {
  const groups=new Map<string,Metric>();
  let scanned=0;
  for (const line of [false,true]) {
    const alias=line?"i":"o";
    let cursor=0;
    for (;;) {
      const {results}=await db.prepare(`SELECT ${alias}.id,${bucket} AS period,${alias}.amount_including_tax::text AS gross,
          ${alias}.custom_values,${alias}.sales_field_rules
        FROM orders o ${line?"JOIN order_items i ON i.company_id=o.company_id AND i.order_id=o.id":""}
        WHERE ${scope.sql} AND ${alias}.id>? AND ${alias}.sales_field_rules <> '[]'::jsonb
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(${alias}.sales_field_rules) AS rule WHERE rule->>'kind' <> 'record')
        ORDER BY ${alias}.id LIMIT 250`).bind(...scope.bindings,cursor).all<RecordRow>();
      scanned+=results.length;
      if (scanned>20000) return {metrics:[],warning:"自定义统计超过 2 万条订单或明细，请缩小时间或客户范围。基础报表仍为完整结果。"};
      for (const row of results) {
        accumulateFields(groups,row,line?"明细":"订单",await jsonRecordForResponse(row.custom_values));
        if (groups.size>2000) return {metrics:[],warning:"自定义统计超过 2000 组，请缩小查询范围。基础报表仍为完整结果。"};
        cursor=Number(row.id);
      }
      if (results.length<250) break;
    }
  }
  const metrics=Array.from(groups.values(),({gross,value,...group})=>({
    ...group,sales:asDecimal(gross,2),result:group.kind==="sum"?asDecimal(value,4).replace(/\.?0+$/,""):
      group.kind==="ratio"?asDecimal(value,2):""
  }));
  metrics.sort((a,b)=>a.period.localeCompare(b.period)||a.label.localeCompare(b.label,"zh-CN")||a.category.localeCompare(b.category,"zh-CN"));
  return {metrics};
}
