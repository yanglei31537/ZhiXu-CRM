import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { createAiAssistantGraph } = await import("../lib/ai-assistant-graph.ts");
const { availableAiCapabilities, parseAiIntent } = await import("../lib/ai-assistant-registry.ts");
const { canReadAiResult } = await import("../lib/ai-workflow.ts");
const { mutateCustomerMail } = await import("../lib/ai-customer-mail.ts");
const { COMPANY_ROLES } = await import("../lib/auth.ts");
const allowed=["company.read","customers.read","crm.read","email.send"];
const input={module:"crm",text:"给星河商贸写封邮件问收货时间",history:[],pending:null,capability:null};
const fields={subject:"收货时间确认",content:"您好，请问什么时候方便收货？"};
const compose={capability:"crm.email",query:"星河商贸",fields};

test("company mail is a distinct right, independent of SMTP administration and customer edits",()=>{
  assert(availableAiCapabilities(allowed).some(c=>c.id==="crm.email"));
  assert(!availableAiCapabilities(["company.read","customers.write","customers.read","crm.read"]).some(c=>c.id==="crm.email"));
  for(const role of COMPANY_ROLES) assert.equal(role.permissions.includes("email.send"),["owner","admin"].includes(role.key));
  assert(!canReadAiResult(compose,allowed.filter(p=>p!=="email.send")));
});
test("natural language and blank manual mode only compose; neither invokes business actions",async()=>{
  const calls=[];
  const graph=createAiAssistantGraph({understand:async()=>compose,authorize:async id=>calls.push(id),
    execute:async()=>assert.fail("unexpected query"),prepare:async()=>assert.fail("unexpected write")});
  const {result}=await graph.invoke({input});
  assert.deepEqual(calls,["crm.email","crm.email"]);
  assert.equal(result.mail.status,"draft");
  assert.equal(result.mail.recipient,undefined);
  assert.deepEqual([result.mail.query,result.mail.content],["星河商贸",fields.content]);
  const manual=await graph.invoke({input:{...input,capability:"crm.email",text:""}});
  assert.equal(manual.result.mail.status,"draft");
  assert.equal(manual.result.mail.query,"");
  assert.equal(manual.result.mail.content,"");
});
test("a plan cannot provide addresses, headers, attachments, or a sent state",()=>{
  for(const key of ["email","bcc","recipient","customerId","contactId","html","status","to","attachments","notes"])
    assert.throws(()=>parseAiIntent({...compose,fields:{...fields,[key]:"nobody@example.invalid"}}));
});
test("direct route cannot deliver arbitrary contacts, header injection or unconfirmed changes",async()=>{
  const scope={companyId:1,userId:1,permissions:allowed,authorize:async p=>assert(allowed.includes(p))};
  const args={action:"send",taskId:"task",companyId:1,revision:1,customerId:2,contactId:3,recipient:"demo@example.invalid",...fields,senderRevision:1};
  const db={transaction:()=>assert.fail("bad request reached database")};
  for(const bad of [{subject:"主题\nCC: mail"},{customerId:null},{contactId:null},{recipient:"a@a.cn, b@b.cn"},{content:""},{action:"post"},{bcc:"hidden@example.invalid"},{companyId:2}]){
    await assert.rejects(mutateCustomerMail(db,scope,"task",{...args,...bad}),e=>e.status===400);
  }
  await assert.rejects(mutateCustomerMail(db,{...scope,authorize:async p=>{if(p==="email.send")throw Error("denied")}},"task",args),/denied/);
});
