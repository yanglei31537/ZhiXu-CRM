import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { parseModuleDefinition, calculateModuleAmount, parseModuleValues, moduleDate } = await import("../lib/custom-modules.ts");
const { accessibleModules, readModuleSummary } = await import("../lib/custom-module-access.ts");
const { PostgresDatabase } = await import("../db/postgres-compat.ts");

const fields = ["qty", "price"].map(key => ({ key, label:key, type:"number", required:true }));
const def = { name:"质检", fields, mode:"stat", group:"production", access:"team", calculation:{left:"qty",op:"multiply",right:"price"} };

test("restrict formula to required numeric fields and known operators", () => {
  for (const change of [
    {fields: []}, {fields: [...fields, fields[0]]}, {group:"system"},
    {calculation:{op:"value",left:"constructor"}}, {calculation:{...def.calculation,op:"custom"}},
    {fields:[fields[0], {...fields[1],required:false}]}, {fields:[fields[0], {...fields[1],type:"text"}]},
  ]) assert.throws(() => parseModuleDefinition({...def,...change}),RangeError);
  assert.throws(()=>parseModuleDefinition({...def,mode:"record",fields:[{...fields[0],key:"constructor"}]}));
});

test("exact fixed-point arithmetic, one rounding step and no fake cash amounts", () => {
  const calc = (qty,price,mode="payable",op="multiply")=>calculateModuleAmount({...def,mode,calculation:{...def.calculation,op}},{qty,price});
  assert.equal(calc("2.5","1.002"),"2.51");
  assert.equal(calc("0.0001","-0.5","stat"),"-0.0001");
  assert.equal(calc("0.1","0.2","stat","add"),"0.3000");
  assert.equal(calc("1.01","2.1","stat","subtract"),"-1.0900");
  assert.equal(calc("99999999999999.9949","0","receivable","value"),"99999999999999.99");
  assert.equal(calc("0","0","record"),null);
  for (const bad of ["-2","1e8","2.00001","0.004","0","Infinity","=2+2","99999999999999.9999"]) assert.throws(()=>calc(bad,"1"));
});

test("reject invented input fields and invalid dates, allow explicit false", () => {
  const design=parseModuleDefinition({...def,fields:[...fields,{key:"done",label:"已检",type:"boolean",required:true}]});
  const input={qty:"3",price:"2.7",done:false};
  assert.deepEqual(parseModuleValues(design,input),input);
  assert.throws(()=>parseModuleValues(design,{...input,amount:"99"}));
  assert.throws(()=>parseModuleValues(design,{...input,done:"false"}));
  assert.throws(()=>moduleDate("2026-02-29"));
  assert.equal(moduleDate("2024-02-29"),"2024-02-29");
});

test("company, team, manager, finance and read-only visibility", async () => {
  const db = new PostgresDatabase({query: async (sql,values) => {
    assert.match(sql,/company_id=\$1/);
    assert.equal(values[0],17);
    return {rows:[
      {id:1,status:"active",definition:def},
      {id:2,status:"active",definition:{...def,access:"managers"}},
      {id:3,status:"archived",definition:def},
    ]};
  }});
  const list = async (...permissions)=>(await accessibleModules(db,17,permissions)).modules;
  assert.deepEqual(await list("finance.read","payments.write"),[]);
  assert.deepEqual(await list("inventory.read"),[]);
  const [viewer] = await list("inventory.read","products.read");
  assert.equal(viewer.canWrite,false);
  const [writer] = await list("inventory.read","inventory.write","products.read");
  assert.ok(writer.canWrite && !writer.canApprove);
  const admin = await list("custom_fields.manage","finance.read","payments.write");
  assert.equal(admin.length,3);
  assert.ok(admin[1].canApprove && !admin[2].canApprove && !admin[2].canWrite);
  assert.deepEqual(await readModuleSummary(db,17,[],"2026-01-01","2026-03-31"),[]);
});
