import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
const { batchTemplates, tableActions } = await import("../lib/ai-table.ts");
const { publicAiResult } = await import("../lib/ai-batch.ts");
const { executeAiWorkflow, canReadAiResult } = await import("../lib/ai-workflow.ts");
const { createAiAssistantGraph } = await import("../lib/ai-assistant-graph.ts");
const { understandAiInput } = await import("../lib/ai-assistant-model.ts");
const { encryptSecret } = await import("../lib/secrets.ts");
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const sales = ["company.read","customers.read","customers.write","crm.read","products.read","orders.read","orders.write","quotations.read"];
const employee = {userId:22,companyId:3,permissions:sales,authorize:async p=>assert.ok(sales.includes(p),p)};
const scope = {...employee,permissions:[...sales,"products.write"]};

test("templates reflect business grants, allow reordered columns, never erase blanks and reject ambiguous attributes",()=>{
  assert.equal(batchTemplates(sales,[]).some(o=>o.kind==="products.update"),false);
  const edit=batchTemplates(scope.permissions,[]).find(o=>o.kind==="products.update");
  const data=tableActions(edit,"修改原因\t商品编码\t名称\t单位\t税率\r\n更正\t001\t\t公斤\t13%");
  assert.deepEqual(data,[{capability:"products.update",code:"001",fields:{unit:"公斤",taxRate:0.13},reason:"更正"}]);
  for (const input of ["名称\t名称\n甲\t乙","公司ID\n2","税率\n13","税率\n150%","名称\t单位\n名称","名称\n"+"数据\n".repeat(201)]) {
    assert.throws(()=>tableActions(edit,input));
  }
  const quotes = batchTemplates(sales,[]).find(o=>o.kind==="quotations.create");
  assert.equal(tableActions(quotes,"商品编码\t税率\t含税单价\n007\t13%\t1.30")[0].fields.lines[0].unitPrice,"1.30");
});

test("new module templates read schema keys, booleans, dates and review fields",()=>{
  const [module]=batchTemplates([], [{moduleId:9,name:"服务费",mode:"payable",revision:3,
    fields:[{label:"完成",key:"done",required:true,type:"boolean"}]}]);
  const raw=tableActions(module,"业务日期\t完成\t到期日\t往来方\n2026-01-02\t否\t2026-02-03\t模拟单位");
  assert.deepEqual(raw,[{capability:"modules.add",moduleId:9,revision:3,values:{done:false},businessDate:"2026-01-02",dueDate:"2026-02-03",partyName:"模拟单位"}]);
  assert.throws(()=>tableActions(module,"完成\n未知"));
});

test("model adapter and LangGraph produce a sealed multi-step preview, reject different actors and cannot extend grants",async t=>{
  const before={...process.env}, original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;for(const k of ["DATA_ENCRYPTION_KEY","APP_ENV","AI_SERVICE_ALLOWED_HOSTS"]) {
    if(before[k]===undefined) delete process.env[k]; else process.env[k]=before[k];
  }});
  process.env.DATA_ENCRYPTION_KEY=randomBytes(32).toString("hex");
  process.env.APP_ENV="development"; process.env.AI_SERVICE_ALLOWED_HOSTS="127.0.0.1";
  const key=await encryptSecret("fixture");
  const config={company_id:3,id:5,name:"fixture",provider:"custom",protocol:"openai_compatible",model:"fixture",base_url:"http://127.0.0.1:3148/v1",api_key_encrypted:key,timeout_seconds:30};
  const configOnly={prepare:()=>({bind:()=>({first:async()=>config})})};
  const text="新增测试客户，明天提醒我回访";
  const actions=[{capability:"customers.create",fields:{name:"测试客户"}},{capability:"crm.followup",query:"$new.1",fields:{
    activityKind:"task",subject:"提醒回访",businessDate:"today",dueDate:"2099-01-01"}}];
  let calls=0;
  globalThis.fetch=async (_url,init)=>{
    calls++;
    const {messages}=JSON.parse(init.body);
    assert.match(messages[0].content,/actions/);
    assert.equal(JSON.parse(messages[1].content).productChanges,false);
    return Response.json({choices:[{message:{content:JSON.stringify({steps:[],actions})}}]});
  };
  const graph=createAiAssistantGraph({
    understand:input=>understandAiInput(configOnly,3,sales,input),
    workflow:raw=>executeAiWorkflow({},employee,raw,null,text),
    authorize:async()=>assert.fail("unexpected direct tool"),execute:async()=>assert.fail("unexpected direct tool")
  });
  const {result}=await graph.invoke({input:{text,module:"dashboard",history:[],capability:null,pending:null}});
  assert.equal(calls,1);assert.ok(result.sealedBatch);
  assert.doesNotMatch(JSON.stringify(result),/测试客户/);
  const preview=await publicAiResult(employee,result);
  assert.equal(preview.batch.rows.length,2);assert.equal(preview.batch.completed,0);
  assert.match(preview.batch.rows[1].label,/第 1 项/);assert.ok(!preview.sealedBatch);
  await assert.rejects(publicAiResult({...employee,userId:33},result),{status:403});
  await assert.rejects(publicAiResult({...employee,companyId:4},result),{status:403});
  assert.equal(canReadAiResult(result,["company.read"]),false);
  for(const action of [{capability:"products.update",code:"001",fields:{name:"未授权"}},{capability:"company.manage"},
    {capability:"crm.followup",query:"$new.2",fields:{}},{capability:"customers.create",userId:1,fields:{name:"A"}}]) {
    await assert.rejects(executeAiWorkflow({},employee,{steps:[],actions:[action]}));
  }
  await assert.rejects(executeAiWorkflow({},employee,{steps:[],actions:Array(31).fill(actions[0])}));
});

test("eight-step discovery can fan out a follow-up only from a complete, deduplicated customer list",async t=>{
  const key=process.env.DATA_ENCRYPTION_KEY;
  t.after(()=>{if(key)process.env.DATA_ENCRYPTION_KEY=key;else delete process.env.DATA_ENCRYPTION_KEY;});
  process.env.DATA_ENCRYPTION_KEY=randomBytes(32).toString("hex");
  let size=2;
  const client={async query(sql,params){
    if(/^(BEGIN|COMMIT|ROLLBACK|SET )/.test(sql))return {rows:[]};
    assert.match(sql,/^SELECT /);
    if(sql.includes("AS \"customerCode\""))return {rows:Array.from({length:size},(_,i)=>({customerCode:"C"+i,customer:"测试"+i}))};
    if(sql.startsWith("SELECT id FROM customers WHERE company_id"))return {rows:[{id:params[1]==="C0"?11:12}]};
    if(sql.startsWith("SELECT id FROM customers WHERE id="))return {rows:[{id:params[0]}]};
    return {rows:[]};
  },release(){}};
  const db=new PostgresDatabase({...client,connect:async()=>client});
  const plan={steps:Array(8).fill({dataset:"customers",limit:2}),actions:[{capability:"crm.followup",each:8,
    fields:{subject:"回访",businessDate:"today",activityKind:"task",dueDate:"2099-01-01"}}]};
  const result=await executeAiWorkflow(db,employee,plan);
  assert.equal(result.cards.length,8);assert.equal((await publicAiResult(employee,result)).batch.rows.length,2);
  size=3;
  const incomplete=await executeAiWorkflow(db,employee,plan);
  assert.equal(incomplete.status,"needs_input");assert.ok(!incomplete.sealedBatch);
});
