import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { assertReportableField, jsonRecord, jsonRecordForResponse, protectJsonRecord, requiredText, safeAuditJson } from "./enterprise-api-security";
import { calculateModuleAmount, moduleDate, parseModuleDefinition, parseModuleValues, type BusinessModule } from "./custom-modules";

function fail(message:string, status=400):never { throw new AuthError(message,status,"module_action"); }

export function moduleDefinitionOf(input:unknown) {
  const def = parseModuleDefinition(input);
  for (const field of def.fields) {
    if (field.key === def.calculation?.left || field.key === def.calculation?.right) assertReportableField(field.key,field.label);
  }
  return def;
}

type Actor = { id:number; displayName:string };
export async function auditCustomModule(db:PostgresDatabase, companyId:number, user:Actor, action:string, type:string,id:number, detail:Record<string,unknown>) {
  await db.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?,?,?,?)`).bind(companyId,user.id,user.displayName,action,type,String(id),safeAuditJson(detail)).run();
}

/** Validate both a draft and the locked version about to be written. Never trust a client-supplied amount or status. */
export function validateModuleEntry(item: BusinessModule, payload: Record<string,unknown>) {
  if (!item.canWrite || item.status !== "active") fail("无权执行本次操作",403);
  if (payload.revision !== item.revision) fail("功能设计已更新，请刷新后核对新规则。",409);
  const def = moduleDefinitionOf(item);
  const values = parseModuleValues(def,payload.values);
  jsonRecord(values,"自定义字段");
  const amount = calculateModuleAmount(def,values);
  const date = moduleDate(payload.businessDate);
  const financial = def.mode==="receivable" || def.mode==="payable";
  const party = financial ? requiredText(payload.partyName,"往来方",100) : "";
  const due = financial ? moduleDate(payload.dueDate) : null;
  if (date>businessToday() || (due && due<date)) fail("业务日期不能晚于今天，到期日不能早于业务日期。");
  return {def, values, amount, date, financial, party, due};
}

/** Caller supplies the authorized module locked FOR UPDATE in the same company transaction. */
export async function addModuleEntry(
  db: PostgresDatabase, companyId: number, user: Actor, item: BusinessModule,
  payload: Record<string,unknown>, source: "manual" | "assistant" = "manual",
): Promise<{id:number; repeated?:boolean}> {
  const id = item.id;
  const {def, values, amount, date, financial, party, due} = validateModuleEntry(item,payload);
  const requestId = requiredText(payload.requestId,"请求编号",36);
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId)) fail("提交编号无效");
  const row = await db.prepare(`INSERT INTO custom_module_records
    (company_id,module_id,revision,definition,values_json,request_id,mode,business_date,due_date,party_name,amount,status,created_by_user_id)
    VALUES (?,?,?,?::jsonb,?::jsonb,?,?,?,?,?,?,?,?) ON CONFLICT(company_id,module_id,request_id) DO NOTHING RETURNING id`)
    .bind(companyId,id,item.revision,JSON.stringify(def),await protectJsonRecord(values),requestId,def.mode,date,due,party,amount,financial?"pending":"recorded",user.id).first<{id:number}>();
  if (!row) {
    const prior = await db.prepare(`SELECT id,values_json FROM custom_module_records WHERE company_id=? AND module_id=? AND request_id=?
      AND revision=? AND business_date=? AND coalesce(due_date::text,'')=? AND party_name=? AND created_by_user_id=?`)
      .bind(companyId,id,requestId,item.revision,date,due||"",party,user.id).first<{id:number;values_json:unknown}>();
    if (!prior || JSON.stringify(parseModuleValues(def,await jsonRecordForResponse(prior.values_json)))!==JSON.stringify(values)) fail("该提交编号已使用，请核对已保存记录。",409);
    return {id:prior.id,repeated:true};
  }
  await auditCustomModule(db,companyId,user,"create","custom_module_record",row.id,{moduleId:id,revision:item.revision,mode:def.mode,
    ...(source === "assistant" ? {source:"ai_assistant", requestId} : {})});
  return row;
}
