import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const { checkOrderEvidence, prepareOrderEntry } = await import("../lib/ai-order-tools.ts");
const { batchTemplates, tableActions } = await import("../lib/ai-table.ts");
const { createAiAssistantGraph } = await import("../lib/ai-assistant-graph.ts");
const { availableAiCapabilities } = await import("../lib/ai-assistant-registry.ts");
const { prepareAiBatch } = await import("../lib/ai-batch.ts");
const { businessToday } = await import("../lib/business-date.ts");

const sales=["company.read","orders.read","customers.read","orders.write","products.read"];
const sample="今天给测试客户开单，客户订单号 T0001，商品蓝桶-A01，数量 3，含税单价 5.90 元，税率 13%。";
const evidence=(text,ref="T0001",due="")=>checkOrderEvidence(text,businessToday(),"0.13",ref,due);
test("text orders require explicit price basis, tax rate, date, reference and credit evidence",()=>{
  evidence(sample);
  for (const input of [sample.replace("今天",""),sample.replace("含税","不含税"),sample.replace("含税",""),
    sample.replace("13%","9%"),sample.replace("今天","03/04/2026"),sample.replace("开单","不要开单"),sample+"赊销"]) {
    assert.throws(()=>evidence(input));
  }
  assert.throws(()=>evidence(sample,"T9999"));
  assert.throws(()=>evidence(sample,""));
  assert.throws(()=>evidence(sample,"T0001","2099-01-01"));
  evidence(sample+"登记应收，到期 2099年1月1日","T0001","2099-01-01");
});

test("a text order must agree with the employee's stated total even if the model silently corrects it",async()=>{
  const db={prepare:sql=>({bind:()=>({all:async()=>({results:sql.includes("FROM customers")?
    [{id:1,code:"C1",name:"测试客户",customer_group_id:1}]:sql.includes("FROM products")?
    [{id:2,code:"蓝桶-A01",name:"蓝桶",unit:"件",revision:1}]:[]})})})};
  const scope={companyId:1,userId:1,permissions:sales,authorize:async p=>assert.ok(sales.includes(p))};
  const preview=(text,amountIncludingTax,price="10",count=1)=>prepareOrderEntry(db,scope,{
    capability:"orders.create",query:"测试客户",fields:{businessDate:businessToday(),taxRate:"0.13",amountIncludingTax,
      lines:[{product:"蓝桶-A01",quantity:"2",unitPrice:price}]}
  },"今天给测试客户开单，商品蓝桶-A01，数量 2，含税单价 "+price+" 元，税率 13%。"+text,false,count);
  assert.equal((await preview("合计 2 件，含税合计 20.00 元",20)).data.amountIncludingTax,"20.00");
  assert.equal((await preview("价税合计：￥１，２３４．５０元。","1234.50","617.25")).data.amountIncludingTax,"1234.50");
  assert.equal((await preview("",undefined)).data.amountIncludingTax,"20.00");
  await assert.rejects(()=>preview("含税合计 25 元",20),/原文.*不符/);
  await assert.rejects(()=>preview("订单总额 20 元",25),/明细不符/);
  await assert.rejects(()=>preview("合计金额为 20 元",undefined),/核对原文/);
  await assert.rejects(()=>preview("含税总额20元，合计25元",20),/分别提交/);
  await assert.rejects(()=>preview("合计20元",20,"10",2),/分别提交/);
  for(const input of ["含税合计 20.001 元","订单总额 20 万元","价税合计 20,01","合计金额二十元"])
    await assert.rejects(()=>preview(input,20),/核对原文/);
});

test("sales order creation and the credit column follow separate grants",()=>{
  const has=grants=>availableAiCapabilities(grants).some(c=>c.id==="orders.create");
  const template=grants=>batchTemplates(grants,[]).find(x=>x.kind==="orders.create");
  assert.equal(has(sales),true);
  for(const grant of sales.slice(1)){
    const reduced=sales.filter(x=>x!==grant);
    assert.equal(has(reduced),false);
    assert.equal(template(reduced),undefined);
  }
  const input="客户编码\t商品编码\t数量\t订单日期\t含税单价\t税率\t赊销应收到期日\nC1\t蓝桶-A01\t2\t2026-01-02\t11.30\t13%\t2026-02-02";
  assert.throws(()=>tableActions(template(sales),input));
  assert.deepEqual(tableActions(template([...sales,"payments.write"]),input),[{capability:"orders.create",query:"C1",
    fields:{businessDate:"2026-01-02",taxRate:"0.13",creditDueDate:"2026-02-02",lines:[{product:"蓝桶-A01",quantity:"2",unitPrice:"11.30"}]}}]);
});

test("an explicit order selection cannot be switched to a different action by the model",async()=>{
  let calls=0;
  const graph=createAiAssistantGraph({authorize:async c=>assert.equal(c,"orders.create"),
    understand:async()=>({steps:[],actions:[{capability:"products.create",code:"X"}]}),
    workflow:async()=>{calls++;throw Error("unexpected write");},execute:async()=>assert.fail()});
  const out=await graph.invoke({input:{module:"orders",capability:"orders.create",text:sample,history:[],pending:null}});
  assert.equal(calls,0);
  assert.equal(out.result.status,"needs_input");
});

test("parent and descendant in different confirmation chunks prevent the entire product preview",async()=>{
  const codes=["饮料",...Array.from({length:12},(_,i)=>"独立-"+i),"饮料.茶.01"];
  const rows=codes.map(code=>({capability:"products.create",code,fields:{name:code}}));
  await assert.rejects(()=>prepareAiBatch({}, {permissions:["company.read","products.read","products.write"],authorize:async()=>{}},
    rows,async()=>assert.fail(),"",true),/疑似商品分类/);
});

test("orders cannot smuggle IDs or register receivables with ordinary sales grants",async()=>{
  const scope={companyId:1,userId:1,permissions:sales,authorize:async p=>assert.ok(sales.includes(p))};
  const preview=fields=>prepareAiBatch({},scope,[{capability:"orders.create",query:"C1",fields}],async()=>assert.fail(),"",true);
  await assert.rejects(()=>preview({customerId:23}));
  await assert.rejects(()=>preview({creditDueDate:"2099-01-01"}),e=>e.status===403);
  await assert.rejects(()=>preview({taxRate:"0.13",businessDate:"2026-02-30"}),/日期/);
});
