import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { salesPresets, ruleChoices, parseFieldRule, requiresCredit, fieldVersion, scaledMetric, ratioCents, salesCents, asDecimal } from "../lib/sales-field-rules.ts";

test("rules are explicit and checked against the target and its business types",()=>{
  assert.deepEqual(ruleChoices("customer","number"),["record"]);
  assert.deepEqual(ruleChoices("order_item","number"),["record","sum","ratio"]);
  assert.throws(()=>parseFieldRule("order_item","boolean",[],{kind:"credit"}));
  assert.throws(()=>parseFieldRule("order","number",[],{kind:"group"}));
  assert.throws(()=>parseFieldRule("order","select",["A"],{kind:"credit",match:"B"}));
  assert.throws(()=>parseFieldRule("order","number",[],{kind:"sum",source:"untrusted expression"}));
  assert.throws(()=>parseFieldRule("order","boolean",[],{kind:"credit",match:"false"}));
});

test("field names never trigger payment or credit; options and true are exact",()=>{
  const f={fieldKey:"policy",label:"赊账",revision:1,validation:{}};
  assert.equal(requiresCredit([f],{policy:true}),false);
  const g={...f,validation:{calculation:{kind:"credit",match:"经销月结"}}};
  assert.equal(requiresCredit([g],{policy:"赊账"}),false);
  assert.equal(requiresCredit([g],{policy:"经销月结"}),true);
  const flag={...f,validation:{calculation:{kind:"credit"}}};
  assert.equal(requiresCredit([flag],{policy:"true"}),false);
  assert.equal(requiresCredit([flag],{policy:true}),true);
  assert.notEqual(fieldVersion([f]),fieldVersion([{...f,revision:2}]));
  assert.equal(fieldVersion([f,{...g,fieldKey:"a"}]),fieldVersion([{...g,fieldKey:"a"},f]));
});

test("ratio is rounded per line and uses fixed point even for large amounts",()=>{
  assert.equal(asDecimal(ratioCents(salesCents("10000.00"),3),2),"300.00");
  assert.equal(asDecimal(ratioCents(salesCents("0.01"),50),2),"0.01");
  assert.equal(asDecimal(ratioCents(salesCents("999999999999.99"),100),2),"999999999999.99");
  assert.equal(asDecimal(scaledMetric(-1.875,"sum")+scaledMetric(0.5,"sum"),4),"-1.3750");
  for (const val of [100.01,-1,0.00001,NaN,"3",Infinity]) assert.throws(()=>ratioCents(BigInt(100),val));
});

test("rule snapshot migration is registered and contains both table additions",async()=>{
  const file=name=>readFile(new URL("../drizzle-postgres/"+name,import.meta.url),"utf8");
  const journal=JSON.parse(await file("meta/_journal.json"));
  const migration=journal.entries.find(row=>row.tag==="0069_sales_field_rules");
  assert.ok(migration && migration.when>journal.entries[migration.idx-1].when);
  const sql=await file(migration.tag+".sql");
  for (const table of ["order_items","orders"]) assert.ok(sql.includes("ALTER TABLE "+table+" ADD COLUMN sales_field_rules"));
});

test("new business entries follow company options and ignore record-only fields",()=>{
  const source={fieldKey:"new_sales",label:"合同销售",revision:2,dataType:"select",options:["预结","协议月结"],validation:{calculation:{kind:"credit",match:"协议月结"}}};
  const entries=salesPresets([source,{...source,fieldKey:"private_memo",validation:{}}]);
  assert.deepEqual(entries.map(e=>[e.option,e.credit]),[["预结",false],["协议月结",true]]);
  assert.equal(entries[1].revision,2);
  assert.deepEqual(salesPresets([]),[]);
});
