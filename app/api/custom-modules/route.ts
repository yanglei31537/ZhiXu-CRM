import { ensureDatabase, jsonError } from "../../../db/runtime";
import type { PostgresDatabase } from "../../../db/postgres-compat";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { businessToday } from "../../../lib/business-date";
import { readBoundedJsonRequest } from "../../../lib/bounded-json-request";
import { assertOnlyKeys, assertReportableField, jsonRecordForResponse, noStore, plainObject, positiveInteger, protectJsonRecord, requiredText, safeAuditJson } from "../../../lib/enterprise-api-security";
import { accessibleModules, readModuleSummary } from "../../../lib/custom-module-access";
import { settlementPaidSql } from "../../../lib/settlement-return-service";
import { createModuleBill } from "../../../lib/custom-module-bills";
import { calculateModuleAmount, moduleDate, parseModuleDefinition, parseModuleValues, type ModuleDefinition } from "../../../lib/custom-modules";

function fail(message:string, status=400):never { throw new AuthError(message,status,"module_action"); }
function failure(error:unknown) {
  if (error instanceof RangeError) return noStore(Response.json({error:error.message},{status:400}));
  if ((error as {code?:string})?.code === "23505") return noStore(Response.json({error:"功能名称或记录重复，请刷新后核对。"},{status:409}));
  return jsonError(error);
}
function definitionOf(input:unknown) {
  const def = parseModuleDefinition(input);
  for (const field of def.fields) {
    if (field.key === def.calculation?.left || field.key === def.calculation?.right) assertReportableField(field.key,field.label);
  }
  return def;
}

export async function GET(request:Request) {
  try {
    const p = new URL(request.url).searchParams;
    const companyId = positiveInteger(p.get("companyId"),"公司");
    const { permissions } = await requireCompanyPermission(request,companyId,"company.read");
    const id = p.has("moduleId") ? positiveInteger(p.get("moduleId"),"功能") : undefined;
    const pool = await ensureDatabase();
    return await pool.transaction(async db => {
      await db.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").run();
      const list = await accessibleModules(db,companyId,permissions,id);
      if (!id) {
        if (p.get("menu") === "1") return noStore(Response.json({ modules:list.modules.filter(m => m.status==="active").map(({id,name,group})=>({id,name,group})) }));
        return noStore(Response.json(list));
      }
      const item = list.modules[0];
      if (!item) fail("功能不存在或无权查看",404);
      const page = positiveInteger(p.get("page") || 1,"页码");
      const size = positiveInteger(p.get("pageSize") || 20,"每页条数");
      const from = moduleDate(p.get("from") || "1000-01-01"), to = moduleDate(p.get("to") || "9999-12-31");
      if (size > 100 || page > 10000000 || from > to) fail("日期范围或分页不正确");
      const args = [companyId,id,from,to];
      const scope = "r.company_id=? AND r.module_id=? AND r.business_date BETWEEN ? AND ?";
      const pendingOnly = p.get("pending") === "1";
      const where = scope + (pendingOnly ? " AND r.status='pending'" : "");
      const totals = await db.prepare("SELECT count(*)::int AS n, (count(*) FILTER (WHERE status='pending'))::int AS pending FROM custom_module_records r WHERE "+scope).bind(...args).first<{n:number;pending:number}>();
      const {results} = await db.prepare(`SELECT r.id,r.business_date AS "businessDate",coalesce(r.due_date::text,'') AS "dueDate",
        r.party_name AS "partyName",r.revision,r.definition,r.values_json,r.status,r.amount::text AS amount,
        b.bill_number AS "billNumber",CASE WHEN b.id IS NULL OR b.status='cancelled' THEN b.status
          WHEN ${settlementPaidSql}=b.amount THEN 'settled' WHEN ${settlementPaidSql}>0 THEN 'partial' ELSE b.status END AS "billStatus"
        FROM custom_module_records r LEFT JOIN settlement_bills b ON b.company_id=r.company_id AND b.module_record_id=r.id
        WHERE ${where} ORDER BY r.business_date DESC,r.id DESC LIMIT ? OFFSET ?`)
        .bind(...args,size,(page-1)*size).all();
      const records = await Promise.all(results.map(async ({ values_json,...row }) => ({
        ...row, number:`CM-${id}-${row.id}`, values:await jsonRecordForResponse(values_json),
      })));
      const summary = await readModuleSummary(db,companyId,[item],from,to);
      return noStore(Response.json({module:item,records,canManage:list.canManage,total:(pendingOnly ? totals?.pending : totals?.n) || 0,pending:totals?.pending || 0,summary}));
    });
  } catch (error) { return failure(error); }
}

type Actor = { id:number; displayName:string };
async function audit(db:PostgresDatabase, companyId:number, user:Actor, action:string, type:string,id:number, detail:Record<string,unknown>) {
  await db.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?,?,?,?)`).bind(companyId,user.id,user.displayName,action,type,String(id),safeAuditJson(detail)).run();
}

const allowed: Record<string,string[]> = {
  create:["definition"], update:["moduleId","revision","definition"], archive:["moduleId","revision"], restore:["moduleId","revision"],
  add:["moduleId","revision","values","partyName","businessDate","dueDate","requestId"],
  void:["moduleId","recordId"], approve:["moduleId","recordId"],
};
export async function POST(request:Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await readBoundedJsonRequest(request,256*1024));
    const companyId = positiveInteger(payload.companyId,"公司");
    const action = requiredText(payload.action,"操作",16);
    if (!Object.hasOwn(allowed,action)) fail("操作类型无效");
    assertOnlyKeys(payload,["companyId","action",...allowed[action]]);
    const design = ["create","update","archive","restore"].includes(action);
    const {user,permissions} = await requireCompanyPermission(request,companyId,design ? "custom_fields.manage" : "company.read");
    const pool = await ensureDatabase();
    const result = await pool.transaction(async db => {
      if (action === "create") {
        const def = definitionOf(payload.definition);
        const row = await db.prepare(`INSERT INTO custom_modules(company_id,name,definition,created_by_user_id)
          VALUES (?,?,?::jsonb,?) RETURNING id`).bind(companyId,def.name,JSON.stringify(def),user.id).first<{id:number}>();
        if (!row) fail("新建失败",409);
        await audit(db,companyId,user,action,"custom_module",row.id,{group:def.group,mode:def.mode,revision:1});
        return row;
      }
      const id = positiveInteger(payload.moduleId,"功能");
      const {modules:[item]} = await accessibleModules(db,companyId,permissions,id,true);
      if (!item) fail("功能不存在或无权查看",404);
      if ((design || action === "add") && payload.revision !== item.revision) fail("功能设计已更新，请刷新后核对新规则。",409);
      if ((item.status==="archived") !== (action==="restore")) fail("当前状态无法操作，请刷新。",409);
      if (design) {
        if (action==="archive" && await db.prepare("SELECT id FROM custom_module_records WHERE company_id=? AND module_id=? AND status='pending' LIMIT 1").bind(companyId,id).first()) fail("请先审核或作废待审核记录",409);
        const def = definitionOf(action==="update" ? payload.definition : item);
        await db.prepare(`UPDATE custom_modules SET name=?,definition=?::jsonb,status=?,revision=revision+1,updated_at=now()
          WHERE company_id=? AND id=?`).bind(def.name,JSON.stringify(def),action==="archive"?"archived":"active",companyId,id).run();
        await audit(db,companyId,user,action,"custom_module",id,{group:def.group,mode:def.mode,revision:item.revision+1,access:def.access});
        return {id};
      }
      if (action==="approve" ? !item.canApprove : !item.canWrite) fail("无权执行本次操作",403);
      if (action==="add") {
        const def = definitionOf(item);
        const requestId = requiredText(payload.requestId,"请求编号",36);
        if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId)) fail("提交编号无效");
        const values = parseModuleValues(def,payload.values);
        const amount = calculateModuleAmount(def,values);
        const date = moduleDate(payload.businessDate);
        const financial = def.mode==="receivable" || def.mode==="payable";
        const party = financial ? requiredText(payload.partyName,"往来方",100) : "";
        const due = financial ? moduleDate(payload.dueDate) : null;
        if (date>businessToday() || (due && due<date)) fail("业务日期不能晚于今天，到期日不能早于业务日期。");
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
        await audit(db,companyId,user,"create","custom_module_record",row.id,{moduleId:id,revision:item.revision,mode:def.mode});
        return row;
      }
      const recordId = positiveInteger(payload.recordId,"记录");
      const row = await db.prepare(`SELECT status,definition,values_json,business_date,due_date,party_name,mode,amount::text AS amount
        FROM custom_module_records WHERE company_id=? AND module_id=? AND id=? FOR UPDATE`).bind(companyId,id,recordId)
        .first<{status:string;definition:ModuleDefinition;values_json:unknown;business_date:string;due_date:string;party_name:string;mode:string;amount:string}>();
      if (!row || !["recorded","pending"].includes(row.status)) fail("记录不存在、已作废或已入账，请刷新核对。",409);
      if (action==="void") {
        await db.prepare("UPDATE custom_module_records SET status='void',updated_at=now() WHERE company_id=? AND id=?").bind(companyId,recordId).run();
        await audit(db,companyId,user,action,"custom_module_record",recordId,{moduleId:id});
        return {id:recordId};
      }
      if (row.status!=="pending" || (row.mode!=="receivable" && row.mode!=="payable")) fail("只能审核待入账记录",409);
      const amount = calculateModuleAmount(row.definition,parseModuleValues(row.definition,await jsonRecordForResponse(row.values_json)));
      if (!amount || amount+"00"!==row.amount || row.mode!==row.definition.mode) fail("原始金额不一致，请重新核对。",409);
      await db.prepare("UPDATE custom_module_records SET status='posted',approved_by_user_id=?,updated_at=now() WHERE company_id=? AND id=?").bind(user.id,companyId,recordId).run();
      const bill = await createModuleBill(db,companyId,user.id,{recordId,number:`CM-${id}-${recordId}`,partyName:row.party_name,
        direction:row.mode,businessDate:row.business_date,dueDate:row.due_date,amount});
      await audit(db,companyId,user,action,"custom_module_record",recordId,{moduleId:id,billId:bill.id});
      return {id:recordId,bill};
    });
    return noStore(Response.json(result));
  } catch (error) { return failure(error); }
}
