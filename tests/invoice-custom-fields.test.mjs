import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { jsonRecordForResponse } = await import("../lib/enterprise-api-security.ts");
const business = await import("../lib/business-fields.ts");
const providers = await import("../lib/invoice-providers.ts");
const policy = await import("../lib/order-history-policy.ts");
const { cents } = await import("../lib/invoice-return-service.ts");
const source = await readFile(new URL("../app/api/invoices/route.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
test.before(()=>{ process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); });

function fixture() {
  const writes = [], commands = [];
  const rows = (...result) => ({rows:result,rowCount:result.length});
  async function query(sql,args) {
    sql = sql.replace(/\s+/g," ");
    if (["BEGIN","COMMIT","ROLLBACK"].includes(sql)) { commands.push(sql); return rows(); }
    if (sql.startsWith("SELECT o.id")) return rows({id:2,order_status:"stored",invoice_status:"pending",customer_status:"active",
      customer_name:"模拟",tax_number:"SIMULATED00000000",invoice_address:"模拟",invoice_phone:"模拟",bank_name:"模拟"});
    if (sql.startsWith("SELECT id,request_number,status")) return rows();
    if (sql.startsWith("SELECT ir.*")) return rows({id:23,request_number:"SIM-1",items_json:JSON.stringify(invoiceItems)});
    if (sql.includes("FROM custom_field_definitions")) {
      assert.deepEqual(args,[1,"invoice_request"]);
      return rows({field_key:"label",label:"内部标记",data_type:"text",required:1,options_json:[],validation_json:{}});
    }
    if (sql.startsWith("INSERT INTO invoice_requests")) {
      assert.match(sql,/RETURNING id/);
      writes.push([sql,args]); return rows({id:23});
    }
    if (/^(INSERT INTO (audit_logs|business_field_values)|UPDATE orders)/.test(sql)) { writes.push([sql,args]); return rows(); }
    throw Error("Unexpected query " + sql);
  }
  const db = new PostgresDatabase({query,connect:async()=>({query,release(){}})});
  const deps = {
    "../../../db/runtime": {createId:()=>"SIM-1",ensureDatabase:async()=>db,jsonError:error=>Response.json({error:error.message},{status:error.status||500})},
    "../../../lib/auth": {requireUser:async()=>{},requireMutationOrigin(){},requireCompanyPermission:async(_,company,permission)=>{
      assert.equal(company,1); assert.equal(permission,"invoices.request"); return {user:{id:41,displayName:"模拟"}};
    }},
    "../../../lib/secrets": {decryptStoredBankAccount:async()=>"模拟",encryptSecret:async()=>"encoded"},
    "../../../lib/invoice-return-service": {cents,getInvoiceBalance:async()=>({amountIncludingTax:"113.00",taxAmount:"13.00"})},
    "../../../lib/invoice-providers":providers, "../../../lib/order-history-policy":policy, "../../../lib/business-fields":business,
  };
  const exports = {};
  vm.runInNewContext(code,{exports,require:key=>deps[key],Response});
  const invoiceItems = [{name:"示例",taxClassificationCode:"ABC123",unit:"件",quantity:1,amountIncludingTax:113,unitPriceIncludingTax:113,taxRate:0.13}];
  const submit = businessFields => exports.POST({json: async()=>({companyId:1,orderId:2,invoiceItems,businessFields})});
  return {submit,writes,commands};
}

test("invoice fields use the actual inserted request ID and are absent from invoice, response and audit data",async()=>{
  const {submit,writes,commands} = fixture();
  const fields = {label:"模拟私密数据"};
  const response = await submit(fields);
  const text = await response.text();
  assert.equal(response.status,201,text);
  assert.deepEqual(commands,["BEGIN","COMMIT"]);
  assert.equal(writes.filter(([sql]) => sql.includes("audit_logs")).length,2);
  const [sql,args] = writes.at(-1);
  assert.match(sql,/INSERT INTO business_field_values/);
  assert.deepEqual(args.slice(0,3),[1,"invoice_request","23"]);
  assert.doesNotMatch(JSON.stringify(writes)+text,/模拟私密数据/);
  assert.deepEqual(await jsonRecordForResponse(JSON.parse(args[3])),fields);
});

test("missing required internal field rolls back the whole invoice request",async()=>{
  const {submit,commands} = fixture();
  const response = await submit(undefined);
  assert.match(await response.text(),/内部标记/);
  assert.ok(response.status>=400 && response.status<500);
  assert.deepEqual(commands,["BEGIN","ROLLBACK"]);
});
