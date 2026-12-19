import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
const { readFilterRequest, selectCatalog } = await import("../lib/catalog-filter.ts");
const { encryptSecret, batchSecretReader } = await import("../lib/secrets.ts");
const { catalogFields, isFilterableField } = await import("../lib/catalog-filter-types.ts");

const request = body => readFilterRequest(new Request("http://localhost/api/products/filter", {method:"POST",body:JSON.stringify(body)}));
const criterion = (key, ...values) => ({key,values,empty:false});
const source = {entity:"products",companyId:21,from:"products p",where:"p.company_id=?",args:[21],order:"p.code,p.id",offset:0,limit:1};

test("filter syntax is bounded and a field may only appear once", async ()=>{
  for (const filters of [[criterion("brand")],[criterion("brand","1"),criterion("brand","2")],
    [criterion("name",...Array(101).fill("x"))],[{key:"name",empty:"false"}]]) {
    await assert.rejects(request({filters}), {status:400});
  }
  assert.equal(isFilterableField("bank_account","账号"),false);
  assert.equal(isFilterableField("origin","产地"),true);
});

test("native filters use parameters, native IDs remain indexable, no encrypted scan", async ()=>{
  for (const [entity,fields] of Object.entries(catalogFields)) {
    for(const field of fields){
      const id = ["brand","category","parent"].includes(field.key);
      const query = await request({filters:[criterion(field.key,id?"1":"100%_样品")]});
      const result = await selectCatalog({}, {...source,entity},query);
      assert.match(result.clause,/ IN \(\?\)/);
      assert.deepEqual(result.bindings,[id?1:"100%_样品"]);
    }
  }
  await assert.rejects(selectCatalog({},source,await request({filters:[criterion("brand","1.5")]})),{status:400});
});

function catalog(rows) {
  const defs=[{field_key:"origin",label:"产地",data_type:"text"},{field_key:"checks",label:"检查",data_type:"multi_select"},
    {field_key:"protected",label:"密码",data_type:"text"}];
  let read = false;
  return {prepare(sql) {
    if(sql.includes("custom_field_definitions")) return {bind:(company,entity)=>{
      assert.equal(company,21);
      assert.equal(entity,"product");
      return {all:async()=>({results:defs})};
    }};
    if(sql.includes("DECLARE catalog_scan")) return {bind:()=>({run:async()=>{read=false;}})};
    if(sql.startsWith("FETCH")) return {all:async()=>{const results=read?[]:rows;read=true;return {results};}};
    if(sql.startsWith("CLOSE")) return {run:async()=>{}};
    throw Error("unexpected query");
  }};
}

test("missing and protected fields fail before any options or rows are returned",async()=>{
  for(const key of ["custom:protected","custom:archived","bank_account","__proto__"]){
    await assert.rejects(selectCatalog(catalog([]),source,await request({filters:[],facet:key})),{status:400});
  }
});

test("encrypted matches are counted before pagination and edits invalidate cached projections",async t=>{
  const previous=process.env.DATA_ENCRYPTION_KEY;
  process.env.DATA_ENCRYPTION_KEY=randomBytes(32).toString("hex");
  t.after(()=>{if(previous===undefined) delete process.env.DATA_ENCRYPTION_KEY;else process.env.DATA_ENCRYPTION_KEY=previous;});
  const stored=async origin=>({__zhixuProtectedV1:await encryptSecret(JSON.stringify({origin,checks:["工业","民用"]}))});
  const rows=await Promise.all(Array.from({length:96},async(_,i)=>({id:i+1,custom_values:await stored(i%2?"云南":"云南省")})));
  const db=catalog(rows);
  const query=await request({filters:[criterion("custom:origin","云南")]});
  const page=await selectCatalog(db,{...source,offset:47},query);
  assert.equal(page.total,48);
  assert.deepEqual(page.bindings,["{96}"]);
  const facet=await selectCatalog(db,source,{...query,facet:"custom:origin"});
  assert.equal(facet.choices.options.length,2);
  rows[0].custom_values=await stored("云南");
  assert.equal((await selectCatalog(db,source,query)).total,49);
  const multiple=await request({filters:[criterion("custom:checks","工业","民用")]});
  assert.equal((await selectCatalog(db,source,multiple)).total,96);
  const read=await batchSecretReader();
  assert.equal(await read(await encryptSecret("来自云南")), "来自云南");
  await assert.rejects(read("v1:invalid:format"));
});
