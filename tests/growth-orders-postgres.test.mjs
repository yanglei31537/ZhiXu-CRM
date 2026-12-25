import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import "../scripts/validation-typescript-loader.mjs";

// Opt-in only. Uses real HTTP route handlers and the normal business services.
// Every run makes new fictitious fixtures in a disposable database.
test("order checks: isolated PostgreSQL, approvals, replay, finance, reservations and conversion", {
  skip: process.env.ZHIXU_TEST_ORDER_CREDIT !== "1",
}, async t => {
  const target = new URL(process.env.DATABASE_URL);
  assert.equal(target.hostname,"127.0.0.1");
  assert.equal(target.pathname,"/zx_credit2");
  const { ensureDatabase,getPostgresPool } = await import("../db/runtime.ts");
  const { hashPassword } = await import("../lib/passwords.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSettlements } = await import("../lib/settlement-service.ts");
  const { mutateSalesFulfillment } = await import("../lib/sales-fulfillment-service.ts");
  const { createSalesOrder } = await import("../lib/order-create.ts");
  const { mutateQuotation } = await import("../lib/quotation-service.ts");
  const login = await import("../app/api/auth/login/route.ts");
  const change = await import("../app/api/auth/change-password/route.ts");
  const orders = await import("../app/api/orders/route.ts");
  const quotations = await import("../app/api/quotations/route.ts");
  const correction = await import("../app/api/orders/[id]/route.ts");
  const checks = await import("../app/api/growth/orders/route.ts");
  const db = await ensureDatabase();
  t.after(async () => getPostgresPool().end());
  const one = (sql,...values) => db.prepare(sql).bind(...values).first();
  assert.equal((await one("SELECT current_database() AS db")).db,"zx_credit2");
  const {company_id:companyId,customer_group_id:groupId} = await one("SELECT company_id,customer_group_id FROM customers ORDER BY id LIMIT 1");
  const suffix = randomUUID().slice(0,8);
  const today = businessToday(), earlier = businessToday(new Date(Date.now()-3*86400000)), later = businessToday(new Date(Date.now()+2*86400000));
  const origin = "http://127.0.0.1:3000";
  async function post(handler, body, cookie="", ok=200) {
    const response = await handler.POST(new Request(origin+"/api/test",{method:"POST",
      headers:{origin,"content-type":"application/json",cookie},body:JSON.stringify(body)}));
    const data = await response.json();
    assert.equal(response.status,ok,data.error || "unexpected status");
    return { data,cookie:response.headers.get("set-cookie")?.split(";")[0] };
  }
  async function fixture(role) {
    const username = role+suffix;
    const temporary = "Tmp#8x-"+randomUUID();
    const actor = await one(`INSERT INTO users(username,display_name,password_hash,must_change_password)
      VALUES(?,?,?,1) RETURNING id,display_name AS "displayName"`,username,"试算"+role,await hashPassword(temporary));
    await one("INSERT INTO company_members(company_id,user_id,role,status) VALUES(?,?,?,'active')",companyId,actor.id,role);
    const signed = await post(login,{username,password:temporary});
    const reset = await post(change,{currentPassword:temporary,newPassword:"New#7y-"+randomUUID()},signed.cookie);
    return {...actor,cookie:reset.cookie};
  }
  const admin = await fixture("admin"), sales = await fixture("operator"), finance = await fixture("finance");
  const {id:customerId} = await one("INSERT INTO customers(company_id,customer_group_id,name,code) VALUES(?,?,?,?) RETURNING id",
    companyId,groupId,"试算客户"+suffix,"C"+suffix);
  const {id:productId} = await one("INSERT INTO products(company_id,code,name,unit) VALUES(?,?,?,'件') RETURNING id",companyId,"P"+suffix,"试算商品");
  const {id:warehouseId} = await one("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES(?,?,?,1) RETURNING id",companyId,"W"+suffix,"演练仓"+suffix);
  const {id:supplierId} = await one("INSERT INTO suppliers(company_id,code,name) VALUES(?,?,?) RETURNING id",companyId,"S"+suffix,"演练供应商"+suffix);
  const purchase = data => mutatePurchasing(db,companyId,admin,{companyId,requestId:randomUUID(),...data});
  const settle = data => mutateSettlements(db,companyId,admin,{companyId,requestId:randomUUID(),...data});
  const check = async (data,who=admin,ok=200) => (await post(checks,{companyId,...data},who.cookie,ok)).data;
  const preview = (amount,who=admin,extra={}) => check({customerId,action:"preview",amountIncludingTax:amount,...extra},who);
  const request = (action,data={}) => ({action,reason:"隔离演练核对",requestId:randomUUID(),...data});
  const scope = {customerId,amountIncludingTax:"60.00"};
  const sale = {...scope,companyId,orderDate:earlier,taxRate:"0",items:[{productId,productName:"试算商品",quantity:"3",unit:"件",unitPrice:"20"}]};
  const initial = await preview("60");
  assert.equal(initial.allowed,true);
  assert.equal(initial.risk.policy.enabled,false);
  const policy = request("policy",{customerId,revision:0,enabled:true,limit:"100.00",graceDays:0});
  await check(policy,sales,403);
  assert.equal((await check(policy)).revision,1);
  assert.equal((await check(policy)).replayed,true);
  await check({...policy,requestId:randomUUID()},admin,409);
  const guarded = await preview("60",sales);
  assert.equal("risk" in guarded,false);
  assert.equal("signature" in guarded,false);
  assert.equal(guarded.allowed,true);
  const race = await Promise.allSettled([1,2].map(() => db.transaction(tx => createSalesOrder(tx,companyId,sales,sale))));
  const winner = race.find(r => r.status==="fulfilled");
  assert.equal(race.filter(r => r.status==="fulfilled").length,1, String(race[0].reason));
  assert.equal(race.find(r => r.status==="rejected").reason.code,"order_credit_required");
  const order = winner.value.order;
  assert.equal((await preview("40")).allowed,true);
  assert.equal((await preview("40.01")).allowed,false);
  const draft = (await purchase({action:"create",supplierId,warehouseId,orderDate:today,expectedDate:later,
    lines:[{productId,quantity:"12",unitPrice:"10",taxRate:"0"}]})).order;
  const before = await preview("40",admin,{items:[{productId,quantity:"3"}]});
  assert.equal(before.stock.ready,null);
  const approved = (await purchase({action:"approve",id:draft.id,revision:draft.revision})).order;
  await purchase({action:"receive",id:draft.id,revision:approved.revision,businessDate:today,
    lines:[{purchaseOrderLineId:approved.lines[0].id,quantity:"7",batchNumber:"A"}]});
  await mutateSalesFulfillment(db,companyId,admin,{companyId,action:"reserve_stock",id:order.id,revision:1,
    requestId:randomUUID(),reason:"真实库存预占",warehouseId,lines:[{orderItemId:order.items[0].id,quantity:"3",batchNumber:"A"}]});
  const stock = (await preview("40",sales,{items:[{productId,quantity:"3"},{productId,quantity:"6"}]})).stock;
  assert.equal(stock.ready,later);
  assert.deepEqual(stock.lines.map(l=>[l.available,l.shortage]),[["3","0"],["1","5"]]);
  assert.equal((await preview("40",sales,{items:[{productId,warehouseId,quantity:"5",batch:"A"}]})).stock.ready,null);
  assert.equal((await one("SELECT quantity_reserved::text AS reserved FROM inventory_balances WHERE warehouse_id=? AND product_id=?",warehouseId,productId)).reserved,"3.000000");
  const {bill} = await settle({action:"create_bill",sourceType:"sales_order",sourceId:order.id,expectedSourceRevision:2,
    businessDate:earlier,dueDate:earlier,amount:"40.00"});
  const {account} = await settle({action:"create_account",accountType:"cash",code:"TEST"+suffix,name:"试算账户"+suffix});
  await settle({action:"pay",billId:bill.id,revision:bill.revision,accountId:account.id,amount:"10.01",businessDate:today});
  const after = await preview("10.01");
  assert.deepEqual([after.risk.receivable,after.risk.commitment,after.risk.used,after.risk.overdueDays,after.allowed],
    ["29.99","20.00","49.99",3,false]);
  const apply = request("apply",scope);
  const pending = await check(apply,sales);
  assert.equal((await check(apply,sales)).replayed,true);
  await check({...apply,requestId:randomUUID()},sales,409);
  const approval = request("approve",{id:pending.id,signature:(await preview("60")).signature});
  await check(approval,sales,403);
  await check(approval);
  assert.equal((await preview("60",sales)).allowed,true);
  assert.equal((await preview("60",admin)).allowed,false);
  assert.equal((await preview("60.01",sales)).allowed,false);
  await assert.rejects(db.transaction(tx=>createSalesOrder(tx,companyId,sales,{...sale,requestId:randomUUID()},"ai_assistant")),
    {code:"order_credit_required"});
  await assert.rejects(db.transaction(async tx=>{
    await createSalesOrder(tx,companyId,sales,{...sale,requestId:randomUUID()});
    throw new Error("rollback");
  }),/rollback/);
  assert.equal((await preview("60",sales)).allowed,true);
  const committed = {...sale,requestId:randomUUID()};
  const saved = (await post(orders,committed,sales.cookie,201)).data;
  assert.equal((await post(orders,committed,sales.cookie)).data.replayed,true);
  assert.equal((await preview("60",sales)).allowed,false);
  const history = await checks.GET(new Request(origin+"/api/growth/orders?companyId="+companyId+"&customerId="+customerId,{headers:{cookie:sales.cookie}}));
  assert.equal(history.status,200);
  const record = (await history.json()).records.find(r=>r.id===pending.id);
  assert.equal(record.orderId,saved.order.id);
  assert.equal(record.status,"used");
  assert.equal("reviewReason" in record,false);
  const qt = data => mutateQuotation(db,companyId,{...admin,canApprove:true},{companyId,requestId:randomUUID(),reason:"试算确认",...data});
  const quote = (await qt({action:"create",customerId,quoteDate:today,validUntil:later,taxRate:"0",
    lines:[{productId,quantity:"1",unit:"件",unitPrice:"20"}]})).quotation;
  await qt({action:"submit",id:quote.id,revision:1});
  await qt({action:"approve",id:quote.id,revision:2});
  const convert = {action:"convert",id:quote.id,revision:3,orderDate:today};
  await assert.rejects(qt(convert),{code:"order_credit_required"});
  const quotation = {customerId,amountIncludingTax:"20.00",channel:"quotation",quotationId:quote.id,quotationRevision:3};
  const special = await check(request("apply",quotation));
  const selfApproval = request("approve",{id:special.id,signature:(await preview("20")).signature});
  const refused = await check(selfApproval,admin,403);
  assert.match(refused.error,/本人申请/);
  await check(selfApproval,finance);
  assert.equal((await preview("20",admin,quotation)).allowed,true);
  assert.equal((await preview("20")).allowed,false);
  const defaultOrder = (await qt(convert)).quotation.convertedOrderId;
  assert.ok(defaultOrder);
  assert.equal((await one("SELECT count(*)::int AS n FROM sales_stock_reservations WHERE order_id=?",defaultOrder)).n,0);
  assert.equal((await preview("1")).risk.used,"129.99");
  assert.equal((await one("SELECT count(*)::int AS n FROM orders WHERE company_id=? AND customer_id=?",companyId,customerId)).n,3);
  assert.equal((await one("SELECT count(*)::int AS n FROM order_credit_requests WHERE customer_id=? AND status='used'",customerId)).n,2);
  const reserved = await check(request("apply",scope),sales);
  const financeView = await preview("60",finance,{items:[{productId,quantity:"1"}]});
  assert.equal(financeView.stock,null);
  await check(request("approve",{id:reserved.id,signature:financeView.signature}),finance);
  await check(request("revoke",{id:reserved.id,reason:"撤回一次额度"}),admin);
  assert.equal((await preview("60",sales)).allowed,false);
  const financeList = await checks.GET(new Request(origin+"/api/growth/orders?companyId="+companyId+"&customerId="+customerId,
    {headers:{cookie:finance.cookie}}));
  const reviewed = (await financeList.json()).records.find(r=>r.id===reserved.id);
  assert.equal(reviewed.reviewer,finance.displayName);
  assert.equal(reviewed.revoked.actor,admin.displayName);
  assert.equal(reviewed.revoked.reason,"撤回一次额度");
  const expired = await check(request("apply",scope),sales);
  await check(request("approve",{id:expired.id,signature:financeView.signature}),finance);
  await one("UPDATE order_credit_requests SET expires_at=now()-interval '1 second' WHERE company_id=? AND id=?",companyId,expired.id);
  assert.equal((await preview("60",sales)).allowed,false);
  const revised = await check(request("apply",scope),sales);
  await check(request("approve",{id:revised.id,signature:financeView.signature}),finance);
  await check({...policy,limit:"200",revision:1,requestId:randomUUID()});
  assert.equal((await preview("60",sales)).allowed,false,"overdue blocker survives a policy revision, previous approval does not");
  await check({...policy,enabled:false,revision:2,requestId:randomUUID()});
  const amountOnly = (await post(orders,{companyId,customerId,amountIncludingTax:"3",requestId:randomUUID()},admin.cookie,201)).data.order;
  await check({...policy,revision:3,requestId:randomUUID()});
  const edit = async amountIncludingTax => correction.PUT(new Request(origin+"/api/orders/"+amountOnly.id,
    {method:"PUT",headers:{origin,"content-type":"application/json",cookie:admin.cookie},
      body:JSON.stringify({revision:1,amountIncludingTax,reason:"演练调高订单金额"})}),{params:Promise.resolve({id:String(amountOnly.id)})});
  assert.equal((await edit("8")).status,409);
  const increase = await check(request("apply",{customerId,channel:"correction",amountIncludingTax:"5.00"}));
  await check(request("approve",{id:increase.id,signature:(await preview("5",finance)).signature}),finance);
  const edited = await edit("8");
  assert.equal(edited.status,200,(await edited.json()).error);
  assert.equal((await preview("1")).risk.used,"137.99");
  assert.equal((await one("SELECT status FROM order_credit_requests WHERE id=?",increase.id)).status,"used");
  const batch = await check(request("apply",{customerId,channel:"review",amountIncludingTax:"7.00"}),sales);
  await check(request("approve",{id:batch.id,signature:(await preview("7",finance)).signature}),finance);
  const { enforceOrderCredit } = await import("../lib/order-credit.ts");
  await db.transaction(async tx=>{
    const ids = [];
    for (const amount of ["4.00","3.00"]) {
      const inserted = await tx.prepare(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,
        tax_amount,amount_including_tax,tax_rate,status,invoice_status,payment_status) VALUES (?,?,?,?,?,?,0,?,0,'stored','pending','unpaid') RETURNING id`)
        .bind(companyId,randomUUID(),groupId,customerId,today,amount,amount).first();
      ids.push(inserted.id);
    }
    await enforceOrderCredit(tx,{companyId,customerId,channel:"review",actorId:sales.id,amount:"7.00"},ids[0],sales.displayName,ids);
  });
  assert.equal((await preview("1")).risk.used,"144.99");
  assert.equal((await one("SELECT status FROM order_credit_requests WHERE id=?",batch.id)).status,"used");

  // A concurrent seller may confirm the very same batch after a read-only preview.
  const {id:ordinary} = await one("INSERT INTO customers(company_id,customer_group_id,name,code) VALUES(?,?,?,?) RETURNING id",
    companyId,groupId,"预占演练"+suffix,"Q"+suffix);
  const getDraft = async (buyer,quantity) => {
    const draft = (await qt({action:"create",customerId:buyer,quoteDate:today,validUntil:later,taxRate:"0",
      lines:[{productId,quantity,unit:"件",unitPrice:"1"}]})).quotation;
    await qt({action:"submit",id:draft.id,revision:1});
    return (await qt({action:"approve",id:draft.id,revision:2})).quotation;
  };
  const reserve = (q,lines,allowPartial=false) => ({companyId,id:q.id,action:"convert",requestId:randomUUID(),orderDate:today,
    revision:q.revision,reason:"试算确认并锁货",reservation:{allowPartial,lines:lines.map(([batchNumber,quantity])=>({
      quotationLineId:q.lines[0].id,warehouseId,batchNumber,quantity}))}});
  const a = await getDraft(ordinary,"4"), b = await getDraft(ordinary,"4");
  const attempts = [reserve(a,[["A","4"]]),reserve(b,[["A","4"]])];
  await post(quotations,attempts[0],sales.cookie,403);
  await post(quotations,reserve(a,[["A","3"]]),admin.cookie,400);
  const responses = await Promise.all(attempts.map(body=>quotations.POST(new Request(origin+"/api/quotations",{method:"POST",
    headers:{origin,"content-type":"application/json",cookie:admin.cookie},body:JSON.stringify(body)}))));
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  const first = responses.findIndex(r=>r.ok);
  const success = await responses[first].json();
  assert.equal(success.reservation.revision,2);
  assert.equal(success.reservation.partial,false);
  const retry = (await post(quotations,attempts[first],admin.cookie)).data;
  assert.ok(retry.replayed);
  assert.deepEqual(retry.reservation,success.reservation);
  const recovered = await one("SELECT status,converted_order_id FROM sales_quotations WHERE id=?",attempts[1-first].id);
  assert.equal(recovered.status,"approved");
  assert.equal(recovered.converted_order_id,null);
  assert.equal((await one("SELECT count(*)::int AS n FROM orders WHERE customer_id=?",ordinary)).n,1);
  assert.equal((await one("SELECT count(*)::int AS n FROM sales_stock_reservations WHERE order_id=?",success.reservation.orderId)).n,1);
  const inventory = batch=>one(`SELECT quantity_on_hand::text AS physical,quantity_reserved::text AS reserved
    FROM inventory_balances WHERE warehouse_id=? AND product_id=? AND batch_number=?`,warehouseId,productId,batch);
  assert.deepEqual(await inventory("A"),{physical:"7.000000",reserved:"7.000000"});
  // Previous successful groups and the credit authorization must roll back
  // if a later batch is missing. Retrying the same request after arrival works.
  const receive = (revision,batchNumber,quantity) => purchase({action:"receive",id:draft.id,revision,businessDate:today,
    lines:[{purchaseOrderLineId:approved.lines[0].id,quantity,batchNumber}]});
  await receive(3,"B","3");
  const multi = await getDraft(customerId,"6");
  const scopeMulti = {customerId,channel:"quotation",quotationId:multi.id,quotationRevision:multi.revision,amountIncludingTax:"6"};
  const permit = await check(request("apply",scopeMulti));
  await check(request("approve",{id:permit.id,signature:(await preview("6",finance)).signature}),finance);
  const split = reserve(multi,[["B","3"],["C","2"]],true);
  await post(quotations,split,admin.cookie,409);
  assert.deepEqual(await inventory("B"),{physical:"3.000000",reserved:"0.000000"});
  assert.equal((await one("SELECT status FROM order_credit_requests WHERE id=?",permit.id)).status,"approved");
  await receive(4,"C","2");
  const locked = (await post(quotations,split,admin.cookie)).data;
  assert.equal(locked.reservation.partial,true);
  assert.equal(locked.reservation.revision,3);
  assert.equal(locked.reservation.reservationIds.length,2);
  assert.equal((await one("SELECT status FROM order_credit_requests WHERE id=?",permit.id)).status,"used");
  assert.deepEqual(await inventory("B"),{physical:"3.000000",reserved:"3.000000"});
  assert.deepEqual(await inventory("C"),{physical:"2.000000",reserved:"2.000000"});
  assert.equal((await one("SELECT count(*)::int AS n FROM sales_fulfillment_requests WHERE order_id=?",locked.reservation.orderId)).n,2);
});
