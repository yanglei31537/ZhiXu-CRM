import { isDeepStrictEqual } from "node:util";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { isExtended } from "./business-field-types";
import { jsonRecordForResponse, plainObject, positiveInteger, protectDefinedCustomValues } from "./enterprise-api-security";

type Payload = Record<string, unknown>;

export async function storeBusinessFields(tx:PostgresDatabase,companyId:number,entity:string,recordId:number|string,values?:unknown) {
  if (!isExtended(entity) || !/^[A-Za-z0-9_-]{1,128}$/.test(String(recordId)) || !recordId) throw new Error("Invalid business field record");
  const stored = await protectDefinedCustomValues(tx,companyId,entity,values===undefined?{}:plainObject(values));
  if (stored!=="{}") await tx.prepare("INSERT INTO business_field_values(company_id,entity_type,record_id,values_json) VALUES (?,?,?,?::jsonb)")
    .bind(companyId,entity,String(recordId),stored).run();
}

// Only the route chooses the entity and the service result supplies the IDs.
// Every extended row is stored in the transaction that created the business document.
export async function mutateWithFields<T>(db:PostgresDatabase, companyId:number, entity:string|null, payload:Payload, resultKey:string,
  mutate:(tx:PostgresDatabase,input:Payload)=>Promise<T>, editing=false): Promise<T> {
  if (!entity) return mutate(db,payload);
  if (!isExtended(entity)) throw new Error("Unknown business field scope");
  const { businessFields, ...base } = payload;
  const values = businessFields===undefined ? {} : plainObject(businessFields);
  return db.transaction(async tx=>{
    const result = await mutate(tx,base);
    const response = result as Payload;
    const item = response[resultKey];
    const entries = Array.isArray(item) ? item : [item];
    if (!entries.length) throw new AuthError("未找到已提交的业务记录",409,"field_result_missing");
    for (const entry of entries) {
      const recordId = String(positiveInteger((entry as Payload)?.id,"业务记录"));
      const prior = await tx.prepare("SELECT values_json FROM business_field_values WHERE company_id=? AND entity_type=? AND record_id=? FOR UPDATE")
        .bind(companyId,entity,recordId).first<{values_json:unknown}>();
      const before = prior ? await jsonRecordForResponse(prior.values_json) : {};
      if (response.replayed || (prior && !editing)) {
        if (Object.keys(values).some(key=>!Object.hasOwn(before,key) || !isDeepStrictEqual(values[key],before[key]))
            || (!editing && !isDeepStrictEqual(before,values))) {
          throw new AuthError("此请求已保存，字段值不同，请刷新后核对原单。",409,"field_request_conflict");
        }
        continue;
      }
      const stored = await protectDefinedCustomValues(tx,companyId,entity,values,before);
      if (stored !== "{}") await tx.prepare(`INSERT INTO business_field_values(company_id,entity_type,record_id,values_json)
          VALUES (?,?,?,?::jsonb) ON CONFLICT (company_id,entity_type,record_id)
          DO UPDATE SET values_json=EXCLUDED.values_json,updated_at=now()`).bind(companyId,entity,recordId,stored).run();
    }
    return result;
  });
}
