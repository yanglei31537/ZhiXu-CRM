import "../scripts/validation-typescript-loader.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const { GET,POST } = await import("../app/api/growth/cases/route.ts");
const { caseThread,escalateOverdueCases,mutateCase,readCases } = await import("../lib/cases.ts");
const origin = "http://127.0.0.1";
const path = origin+"/api/growth/cases";

test("case thread suggestions require the same mailbox, sender and contact; blank subjects stand alone",()=>{
  const source={id:1,customer_id:2,contact_id:3,mailbox_hash:"m",from_email:"test@example.invalid",subject:"Package   13"};
  const key=caseThread(source);
  assert.equal(caseThread({...source,id:2,subject:" RE: 回复： Package 13 "}),key);
  for(const diff of [{mailbox_hash:"b"},{customer_id:7},{contact_id:9},{from_email:"another@example.invalid"},{subject:"Package 14"}]){
    assert.notEqual(caseThread({...source,...diff}),key);
  }
  assert.notEqual(caseThread({...source,subject:""}),caseThread({...source,id:2,subject:""}));
});
test("case routes reject foreign origins and missing company before reading storage",async()=>{
  const denied=await POST(new Request(path,{method:"POST",headers:{origin:"https://foreign.invalid"}}));
  assert.equal(denied.status,403);
  assert.equal(denied.headers.get("cache-control"),"no-store");
  assert.equal((await GET(new Request(path))).status,400);
});

test("case lifecycle, scoped mail, shipment batches, refunds and reversals via isolated PostgreSQL",{
  skip:process.env.ZHIXU_CASES_TEST!=="1",
},async t=>{
  const destination=new URL(process.env.DATABASE_URL);
  assert.equal(destination.hostname,"127.0.0.1");
  assert.match(destination.pathname,/^\/(?:zx_cases2|zhixu_cases_test_[a-z0-9_]+)$/);
  assert.equal(destination.search,"");
  const {ensureDatabase,getPostgresPool}=await import("../db/runtime.ts");
  const {POST:login}=await import("../app/api/auth/login/route.ts");
  const {hashPassword}=await import("../lib/passwords.ts");
  const db=await ensureDatabase();
  t.after(async()=>getPostgresPool().end());
  assert.equal((await db.prepare("SELECT current_database() AS name").first()).name,destination.pathname.slice(1));
  const insert=async(sql,...args)=>(await db.prepare(sql+" RETURNING id").bind(...args).first()).id;
  const suffix=randomUUID().replaceAll("-","").slice(0,12);
  const username="svc"+suffix,password=randomUUID()+"Ab4!";
  const companyId=await insert("INSERT INTO companies(name,tax_number) VALUES(?,?)","售后测试"+suffix,"TESTZX"+suffix.toUpperCase());
  const user=await insert("INSERT INTO users(username,display_name,password_hash,must_change_password) VALUES(?,?,?,0)",username,"售后测试管理员",await hashPassword(password));
  const staff=await insert("INSERT INTO users(username,display_name) VALUES(?,?)","agent"+suffix,"客服");
  const viewer=await insert("INSERT INTO users(username,display_name) VALUES(?,?)","viewer"+suffix,"只读");
  for(const [id,role] of [[user,"owner"],[staff,"operator"],[viewer,"viewer"]]){
    await db.prepare("INSERT INTO company_members(company_id,user_id,role) VALUES(?,?,?)").bind(companyId,id,role).run();
  }
  const session=await login(new Request(origin+"/api/auth/login",{method:"POST",headers:{origin,"Content-Type":"application/json"},body:JSON.stringify({username,password})}));
  assert.equal(session.status,200);
  const cookie=session.headers.get("set-cookie").split(";")[0];
  const call=async (params,body,status=200)=>{
    const headers={origin,cookie,"Content-Type":"application/json"};
    const res=body ? await POST(new Request(path,{headers,method:"POST",body:JSON.stringify({companyId,requestId:randomUUID(),...body})}))
      : await GET(new Request(path+"?"+new URLSearchParams({companyId,...params}),{headers}));
    const result=await res.json();
    assert.equal(res.status,status,result.error||"unexpected response");
    assert.equal(res.headers.get("cache-control"),"no-store");
    return result;
  };
  const write=(body,status)=>call({},body,status);
  const group=await insert("INSERT INTO customer_groups(company_id,code,name) VALUES(?,'G','虚构集团')",companyId);
  const customerId=await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES(?,?,'A','虚构客户')",companyId,group);
  const otherCustomer=await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES(?,?,'B','另一客户')",companyId,group);
  const contact=await insert("INSERT INTO crm_contacts(company_id,customer_id,name,owner_user_id,created_by_user_id) VALUES(?,?,'联络人',?,?)",companyId,customerId,user,user);
  async function mail(subject){
    const activity=await insert(`INSERT INTO crm_activities(company_id,customer_id,contact_id,owner_user_id,created_by_user_id,kind,subject,completed_at,occurred_date)
      VALUES(?,?,?,?,?,'email','来信',now(),current_date)`,companyId,customerId,contact,user,user);
    return insert(`INSERT INTO customer_inbox_messages(company_id,customer_id,contact_id,activity_id,mailbox_hash,uid_validity,uid,from_email,subject,body_text,received_at)
      VALUES(?,?,?,?,repeat('x',64),'1',?,'example@example.invalid',?,'private test text',now())`,companyId,customerId,contact,activity,activity,subject);
  }
  const mid=await mail("发错货"),second=await mail("回复：发错货"),third=await mail("RE: 发错货");
  assert.equal((await call({view:"message",messageId:mid})).matched,null);
  await call({companyId:2147483647},null,403);
  assert.equal((await call({view:"options"})).owners.length,2);
  const dueAt=new Date(Date.now()+86400000).toISOString();
  const create={action:"create",ownerId:user,customerId,dueAt,title:"售后问题"};
  await write({...create,messageId:mid,customerId:otherCustomer},400);
  await write({...create,ownerId:viewer},409);
  await write({...create,dueAt:"2020-01-01T00:00:00.000Z"},400);
  const request={...create,messageId:mid,requestId:randomUUID()};
  const results=await Promise.all([write(request),write(request)]);
  const {id}=results[0];
  assert.deepEqual(results.map(r=>r.replay).sort(),[false,true]);
  assert.equal(results[1].id,id);
  await write({...request,title:"不同请求"},409);
  assert.equal((await write({...create,messageId:mid})).id,id);
  await write({...create,messageId:second},409);
  const suggestion=(await call({view:"message",messageId:second})).matched;
  assert.equal(suggestion.id,id);assert.equal(suggestion.linked,false);
  const attach={action:"attach",id,revision:1,messageId:second};
  await write(attach);assert.equal((await write(attach)).replay,true);
  const detail=()=>call({view:"detail",id});
  assert.equal((await detail()).events.length,2);
  assert.ok(!JSON.stringify(await detail()).includes("private test text"));
  await assert.rejects(readCases(db,companyId,staff,new URLSearchParams({view:"detail",id})),{status:404});
  await assert.rejects(readCases(db,companyId,staff,new URLSearchParams({view:"message",messageId:mid})),{status:403});
  await assert.rejects(mutateCase(db,companyId,viewer,{companyId,requestId:randomUUID(),...create}),{status:403});
  await write({action:"follow",id,revision:1,note:"旧版本"},409);
  await write({action:"follow",id,revision:2,note:"核对客户信息"});
  await db.prepare("UPDATE service_cases SET due_at=now()-interval '1 minute' WHERE id=? AND company_id=?").bind(id,companyId).run();
  const escalations=await Promise.all([escalateOverdueCases(db,companyId),escalateOverdueCases(db,companyId)]);
  assert.equal(escalations[0]+escalations[1],1);
  assert.equal((await call({filter:"overdue"})).late,1);
  await write({action:"close",id,revision:4,note:"未答复不得结案"},409);
  await write({action:"answer",id,revision:4,note:"客户电话已答复"});
  await write({action:"close",id,revision:5,note:"客户确认"});
  assert.equal((await detail()).item.status,"closed");
  await write({action:"attach",id,revision:6,messageId:third,dueAt});
  assert.equal((await detail()).item.status,"open");
  assert.equal((await detail()).item.escalated_at,null);
  await write({action:"answer",id,revision:7,note:"已答复"});
  await write({action:"reopen",id,revision:8,dueAt,note:"仍需查验商品"});
  assert.equal((await detail()).item.revision,9);
  const manual=await write({...create,customerId:otherCustomer,ownerId:staff});
  assert.equal((await readCases(db,companyId,staff,new URLSearchParams())).items.length,1);
  t.diagnostic("actual login, route operations, concurrent retry and overdue scheduler verified");
  const shipment=await seedShipping({companyId,user,db,insert,customerId,group});
  const lines=(await call({view:"lines",id,q:"LAB-A"})).lines;
  assert.equal(lines.length,2);
  const shipping={action:"shipping",id,revision:9,note:"原件和补发已核对",shipmentLineId:lines[1].id,replacementLineId:lines[0].id};
  await write({...shipping,id:manual.id,revision:1},404);
  await write({...shipping,replacementLineId:lines[1].id},400);
  await write(shipping);
  const posted=await detail();
  assert.equal(posted.shipping.original.batch_number,"LAB-A");
  assert.equal(posted.shipping.replacement.id,lines[0].id);
  assert.equal(posted.shipping.returns.length,0);
  await shipment.returnTwo();
  const afterReturn=(await detail()).shipping;
  assert.equal(afterReturn.returns[0].credit_total,"20.00");
  assert.equal(afterReturn.bills[0].due,"20.00");
  assert.equal(afterReturn.bills[0].net_refund,"0.00");
  const refund=await shipment.refund();
  const partial=(await detail()).shipping.bills[0];
  assert.equal(partial.net_refund,"12.34");assert.equal(partial.due,"7.66");
  await shipment.reverse(refund);
  const reversed=(await detail()).shipping.bills[0];
  assert.equal(reversed.net_refund,"0.00");assert.equal(reversed.reversed,"12.34");assert.equal(reversed.due,"20.00");
  await write({action:"assign",id,revision:10,ownerId:staff,note:"转交客服"});
  const delegated=await readCases(db,companyId,staff,new URLSearchParams({view:"detail",id}));
  assert.equal(delegated.shipping.bills,null);
  assert.ok(!Object.hasOwn(delegated.shipping.returns[0],"credit_total"));
  assert.ok(delegated.events.every(e=>e.subject===null));
  assert.equal(delegated.events.length,11);
  const access={template:"custom",customRoleId:1,permissions:["company.read","crm.read","customers.read","customers.write","email.read"]};
  await db.prepare("UPDATE company_members SET access_policy=?::jsonb WHERE company_id=? AND user_id=?")
    .bind(JSON.stringify(access),companyId,staff).run();
  const asStaff=()=>readCases(db,companyId,staff,new URLSearchParams({view:"detail",id}));
  const restricted=await asStaff();
  assert.equal(restricted.shipping,null);
  assert.ok(restricted.events.every(e=>e.subject===null && e.shipment_line_id===null));
  await assert.rejects(readCases(db,companyId,staff,new URLSearchParams({view:"message",messageId:mid})),{status:404});
  await assert.rejects(mutateCase(db,companyId,staff,{...shipping,companyId,requestId:randomUUID(),revision:11}),{status:403});
  await db.prepare("UPDATE crm_contacts SET owner_user_id=? WHERE company_id=? AND id=?").bind(staff,companyId,contact).run();
  assert.equal((await asStaff()).events.filter(e=>e.subject!==null).length,3);
  const audits=await db.prepare("SELECT count(*)::int AS n FROM audit_logs WHERE company_id=? AND entity_type='service_case' AND entity_id=?").bind(companyId,String(id)).first();
  assert.equal(audits.n,11);
  t.diagnostic("posted shipment, replacement, return credit, partial refund, reversal, reassignment, audit and redaction verified");
});

async function seedShipping({db,insert,companyId,user,customerId,group}) {
  const {mutatePurchasing}=await import("../lib/purchasing-service.ts");
  const {mutateSalesFulfillment}=await import("../lib/sales-fulfillment-service.ts");
  const {mutateSettlements,getSettlementBill}=await import("../lib/settlement-service.ts");
  const {postInventoryReturn}=await import("../lib/inventory-returns-service.ts");
  const {applyReturnCredit}=await import("../lib/settlement-return-service.ts");
  const actor={id:user,displayName:"售后测试管理员"};
  const run=fn=>payload=>fn(db,companyId,actor,{companyId,requestId:randomUUID(),...payload});
  const buy=run(mutatePurchasing),ship=run(mutateSalesFulfillment),settle=run(mutateSettlements);
  const supplierId=await insert("INSERT INTO suppliers(company_id,code,name) VALUES(?,'S','虚构供应商')",companyId);
  const warehouseId=await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES(?,'W','测试仓库',1)",companyId);
  const productId=await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES(?,'P','测试商品','件',0)",companyId);
  const orderId=await insert(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,
    tax_amount,amount_including_tax,tax_rate,status) VALUES(?,'SO',?,?,'2026-01-01',100,0,100,0,'stored')`,companyId,group,customerId);
  const orderItemId=await insert(`INSERT INTO order_items(company_id,order_id,line_number,product_id,product_code,product_name,unit,
    quantity,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    VALUES(?,?,1,?,'P','测试商品','件',10,10,100,0,100,0)`,companyId,orderId,productId);
  let po=(await buy({action:"create",supplierId,warehouseId,orderDate:"2026-01-01",lines:[{productId,quantity:"10",unitPrice:"2",taxRate:"0"}]})).order;
  po=(await buy({action:"approve",id:po.id,revision:po.revision})).order;
  await buy({action:"receive",id:po.id,revision:po.revision,businessDate:"2026-01-02",
    lines:[{purchaseOrderLineId:po.lines[0].id,quantity:"10",batchNumber:"LAB-A"}]});
  const sale={action:"ship",id:orderId,warehouseId,lines:[{orderItemId,quantity:"5",batchNumber:"LAB-A"}]};
  const first=await ship({...sale,revision:1,businessDate:"2026-01-03"});
  const second=await ship({...sale,revision:first.order.revision,businessDate:"2026-01-04"});
  const sourceLineId=(await db.prepare("SELECT id FROM sales_shipment_lines WHERE company_id=? AND shipment_id=?").bind(companyId,first.shipment.id).first()).id;
  const accountId=(await settle({action:"create_account",code:"TESTCASH",name:"测试账户",accountType:"bank"})).account.id;
  const bill=(await settle({action:"create_bill",sourceType:"sales_order",sourceId:orderId,
    expectedSourceRevision:second.order.revision,businessDate:"2026-01-04",amount:"100"})).bill;
  await settle({action:"pay",billId:bill.id,revision:bill.revision,accountId,businessDate:"2026-01-04",amount:"100"});
  return {
    returnTwo:()=>postInventoryReturn(db,companyId,actor,{companyId,action:"post",requestId:randomUUID(),sourceType:"sales_shipment",
      sourceId:first.shipment.id,businessDate:"2026-01-05",reason:"测试客户退货",lines:[{sourceLineId,quantity:"2"}]},applyReturnCredit),
    refund:async()=>settle({action:"refund",billId:bill.id,revision:(await getSettlementBill(db,companyId,bill.id)).revision,
      accountId,businessDate:"2026-01-06",amount:"12.34",reason:"测试部分退款"}),
    reverse:r=>settle({action:"reverse_refund",billId:bill.id,revision:r.bill.revision,paymentId:r.payment.id,
      businessDate:"2026-01-07",reason:"测试退款冲销"}),
  };
}
