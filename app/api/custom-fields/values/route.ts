import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { assertOnlyKeys, jsonRecordForResponse, noStore, plainObject, positiveInteger } from "../../../../lib/enterprise-api-security";
import { fieldPermissions, isExtended } from "../../../../lib/business-field-types";

// Page-sized reads keep values out of browser history and URLs.
export async function POST(request:Request) {
  try {
    requireMutationOrigin(request);
    const input = plainObject(await readBoundedJsonRequest(request, 16384));
    assertOnlyKeys(input,["companyId","entityType","ids"]);
    const companyId = positiveInteger(input.companyId,"公司");
    const entity = input.entityType;
    if (typeof entity !== "string" || (!isExtended(entity) && entity!=="order") || !Array.isArray(input.ids) || !input.ids.length || input.ids.length>500)
      throw new AuthError("查询范围无效",400,"invalid_field_scope");
    const ids = [...new Set(input.ids.map(id=>{
      if (entity==="migration_project" || entity==="intake_review") {
        if (typeof id!=="string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new AuthError("记录无效",400,"invalid_field_id");
        return id;
      }
      const n = positiveInteger(id,"记录");
      return entity==="order" ? n : String(n);
    }))];
    if (entity === "order") await requireCompanyPermission(request,companyId,"orders.read");
    else for (const permission of fieldPermissions[entity]) await requireCompanyPermission(request,companyId,permission);
    const db = await ensureDatabase();
    const marks = ids.map(()=>"?").join(",");
    const query = entity==="order" ?
      db.prepare("SELECT id,custom_values AS stored FROM orders WHERE company_id=? AND id IN ("+marks+")").bind(companyId,...ids) :
      db.prepare("SELECT record_id AS id,values_json AS stored FROM business_field_values WHERE company_id=? AND entity_type=? AND record_id IN ("+marks+")").bind(companyId,entity,...ids);
    const {results} = await query.all<{id:string|number;stored:unknown}>();
    const rows = await Promise.all(results.map(async r=>[r.id,await jsonRecordForResponse(r.stored)]));
    return noStore(Response.json({values:Object.fromEntries(rows)}));
  } catch(e) {return jsonError(e);}
}
