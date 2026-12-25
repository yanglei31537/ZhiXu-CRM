import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
const { defaults, standard, conditionsOf, evaluateDecision, projectCash, canTrack, canDecide, decisionGrants, trackingGrants } = await import("../lib/decision-model.ts");
const { comparisonPrompt } = await import("../lib/decision-advice.ts");
const { verifyProjection } = await import("../lib/growth-simulator-engine.ts");
function sample() {
  const item={id:4,code:"P-TEST",name:"虚拟商品甲",unit:"箱",quantity:"2.5",price:"11.3",tax:"0.13",
    reference:{price:"6",tax:"0.13",date:"2025-05-15"}};
  return { today:"2026-12-25",quoteId:11,quoteNo:"X-not-a-prompt",revision:2,customerId:7,customer:"虚构甲方",validUntil:"2026-12-25",
    receipt:"accept",status:"approved",items:[item,{...item}],lots:[{productId:4,day:0,quantity:"3",cost:"5",location:"测试仓"}],
    inbound:[{productId:4,day:5,quantity:"2",cost:"5",location:"在途"}],unknownDeliveries:0,
    cash:[{day:1,incoming:"18.00",outgoing:"20.00",selected:"8.00"}],undated:{incoming:"1.00",outgoing:"0"},later:0,
    exposure:{receivable:"18.00",commitment:"0",overdue:"0",overdueDays:0,legacyPartial:0},
    policy:{enabled:true,revision:1,limit:"80",graceDays:0}};
}
test("接单推演 · 单位与税价、同款分行只消耗一次、方案之间互不影响",()=>{
  const s=sample(),before=structuredClone(s);
  const {report:r}=evaluateDecision(s,{...defaults,opening:"0",b:{...standard,supply:4}});
  assert.equal(r.a.gross,"5650");assert.equal(r.a.profit,"2500");
  assert.deepEqual(r.a.lines.map(l=>[l.hand,l.expected,l.need]),[["2.5","0","0"],["0.5","2","0"]]);
  assert.equal(r.a.cash.need,"200");
  assert.equal(r.b.lines[1].need,"2");assert.equal(r.b.spent,"1356");assert.equal(r.b.profit,"2300");
  assert.equal(r.b.cash.firstGap,0);assert.equal(r.b.cash.requiredDeposit,"1556");
  assert.equal(r.alternative.plan.delivery,9);assert.equal(r.alternative.plan.advance,4);
  assert.equal(r.alternative.gap,"0");assert.equal(r.alternative.spent,"0");
  assert.deepEqual(s,before);
});
test("逾期应收单独剔除，今天到期、逾期应付和延迟的客户份额仍各算一次",()=>{
  const s=sample();
  s.cash=[{day:0,incoming:"150",outgoing:"52",selected:"90",overdue:"80",overdueSelected:"60"}];
  const c={...defaults,opening:"0",b:{...standard,delay:7}};
  const conservative=evaluateDecision(s,c).report;
  assert.equal(conservative.overdueIncoming,"8000");
  assert.equal(conservative.base.balance[0],"1800");
  assert.equal(conservative.b.cash.balance[0],"-1200");assert.equal(conservative.b.cash.balance[7],"1800");
  const optimistic=evaluateDecision(s,{...c,holdOverdue:false}).report;
  assert.equal(optimistic.base.balance[0],"9800");assert.equal(optimistic.b.cash.balance[0],"800");
  assert.equal(optimistic.b.cash.balance[7],"9800");
  assert.equal(s.cash[0].incoming,"150");
  s.cash[0].overdueSelected="95";assert.throws(()=>evaluateDecision(s,c),RangeError);
});
test("接单推演 · 空白期初、缺成本、缺补货价和限制政策不会被当成零风险",()=>{
  const s=sample();s.lots[0].cost="0";s.items[1].reference=null;
  const {report:r}=evaluateDecision(s,defaults);
  assert.equal(r.base.gap,null);assert.equal(r.base.firstGap,null);assert.equal(r.a.profit,null);
  assert.equal(r.a.cash.need,"200");assert.equal(r.b.cash,null);assert.equal(r.b.spent,null);
  assert.ok(r.b.flags.includes("credit"));assert.equal(r.b.credit.projected,"102.76");
  assert.equal(r.a.credit.blocked,false);
  assert.equal(r.alternative,null);
  const prompt=comparisonPrompt(r);
  for(const term of [s.customer,s.quoteNo,s.items[0].name,s.items[0].code,s.today,s.lots[0].location,r.a.gross,"102.76"])
    assert.ok(!prompt.includes(term));
});
test("接单推演 · 账期跨观察期、全额预收仍有缺口、逐分向上取整",()=>{
  const input={opening:"0",amount:"101",deposit:"10",due:91,spend:"220",delayed:1,
    flows:[{day:90,inflow:"17",outflow:"0",customer:"16"}]};
  const c=projectCash(input);
  assert.equal(c.outside,"107");assert.equal(c.requiredDeposit,null);assert.equal(c.uncovered,"119");assert.equal(c.end,"-209");
  const due=projectCash({...input,due:90,delayed:0,spend:"65"});
  assert.equal(due.outside,"0");assert.equal(due.requiredDeposit,"65");assert.equal(due.end,"53");
  assert.equal(due.balance.length,91);
  const s=sample();s.items=[{...s.items[0],quantity:"1",price:"1.01",tax:"0"}];s.cash=[];
  const r=evaluateDecision(s,{...defaults,b:{...standard},expense:"0.51",opening:"0"}).report;
  assert.equal(r.alternative.plan.advance,50);assert.equal(r.alternative.gap,"0");
});
test("接单推演 · 额外字段、异常数字与各项权限",()=>{
  assert.ok(canDecide(decisionGrants));assert.ok(!canTrack(decisionGrants));assert.ok(canTrack(trackingGrants));
  for(const key of trackingGrants)assert.ok(!canTrack(trackingGrants.filter(k=>k!==key)));
  for(const patch of [{opening:"-1"},{expense:"1.111"},{b:{...standard,volume:0}},{a:{...standard,cost:201}},
    {a:{...standard,terms:1.3}},{b:{...standard,discount:0}},{opening:1},{marginFloor:NaN},{approve:true}])
    assert.throws(()=>conditionsOf({...defaults,...patch}),RangeError);
  const s=sample();s.receipt="decline";s.validUntil="2026-12-24";s.status="submitted";
  assert.deepEqual(evaluateDecision(s,defaults).report.a.flags.slice(0,3),["expired","unapproved","receipt"]);
});
test("接单推演 · 固定种子逐日核对独立账本，Rust 可执行文件存在时交叉核算",async()=>{
  let seed=731;
  const next=m=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%m;};
  const {existsSync}=await import("node:fs");
  const native=existsSync("native/bin/zhixu-data"+(process.platform==="win32"?".exe":""));
  for(let i=0;i<96;i++){
    const amount=next(900000);
    const input={opening:i%3===0?null:String(next(10000)),amount:String(amount),deposit:String(next(amount+1)),due:next(180),
      spend:String(next(70000)),delayed:next(60),flows:Array.from({length:12},()=>{const v=next(50000);
        return {day:next(91),inflow:String(v),outflow:String(next(60000)),customer:String(next(v+1))};})};
    const answer=projectCash(input);
    for(let day=0;day<=90;day++){
      let sum=Number(input.opening)-Number(input.spend)+(day>=input.due?amount:Number(input.deposit));
      for(const f of input.flows) {
        if(f.day<=day)sum+=Number(f.inflow)-Number(f.outflow)-Number(f.customer);
        if(f.day+input.delayed<=day)sum+=Number(f.customer);
      }
      assert.equal(answer.balance[day],String(sum));
    }
    if(i<10 && native)assert.equal(await verifyProjection([input,null,input],[answer,null,answer],"rust"),"rust");
  }
});

test("提问仅形成可选草稿，歧义不套用，金额不损失精度",async()=>{
  const {offerFromPhrase,money,rate,datePlus}=await import("../lib/decision-display.ts");
  assert.equal(offerFromPhrase("这笔订单接不接？"),null);
  const suggestion=offerFromPhrase("接单推演，数量增加50%，进价涨10%，客户晚付30天，预收20%，在途晚到7天");
  assert.deepEqual(suggestion.draft,{...standard,volume:150,cost:10,delay:30,advance:20,supply:7});
  for(const x of ["预收20%或者预收30%","账期120天","不要预收30%","售价涨5%，毛利20%"])
    assert.equal(offerFromPhrase(x).draft,null);
  assert.equal(money("-71022001992233311"),"−¥710,220,019,922,333.11");
  assert.equal(rate("371"),"3.71%");assert.equal(datePlus("2028-02-28",1),"2028-02-29");
});

test("独立库 · 真实登录、示例报价、版本校验、委托与关闭、权限变化、留痕及业务账不变",{
  skip:process.env.ZHIXU_TEST_DECISION!=="1",timeout:90000,
},async t=>{
  const url=new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname,"127.0.0.1");assert.equal(url.pathname,"/zx_decision_test");assert.equal(url.search,"");
  assert.equal(process.env.APP_ENV,"test");assert.equal(process.env.DEMO_MODE,"false");
  const {ensureDatabase,getPostgresPool}=await import("../db/runtime.ts");
  const pool=getPostgresPool(),flags=["APP_ENV","HOSTNAME","ZHIXU_LOCAL_DESKTOP","ZHIXU_LOCAL_TRIAL"];
  const prior={...process.env};t.after(async()=>{await pool.end(); for(const k of flags){
    if(prior[k]==null)delete process.env[k];else process.env[k]=prior[k];}});
  assert.equal((await pool.query("SELECT current_database() AS name")).rows[0].name,"zx_decision_test");
  const db=await ensureDatabase();
  const one=(sql,...args)=>db.prepare(sql).bind(...args).first();
  const run=(sql,...args)=>db.prepare(sql).bind(...args).run();
  const count=async name=>(await one(`SELECT count(*)::int n FROM ${name}`)).n;
  assert.equal(await count("companies"),0);assert.equal(await count("users"),1);
  const {id:userId}=await one("SELECT id FROM users WHERE global_role='platform_admin'");
  const login=await import("../app/api/auth/login/route.ts");
  const change=await import("../app/api/auth/change-password/route.ts");
  const example=await import("../app/api/growth/example/route.ts");
  const route=await import("../app/api/growth/decision/route.ts");
  const {runDecisionTick,decisionCatalog}=await import("../lib/decision-watch.ts");
  const origin="http://127.0.0.1:3185";let cookie="";
  const request=(path,body,id=userId)=>new Request(origin+"/api/"+path,{method:body?"POST":"GET",
    headers:{cookie,origin,"Content-Type":"application/json","x-zhixu-account":String(id)},body:body?JSON.stringify(body):undefined});
  Object.assign(process.env,{APP_ENV:"production",HOSTNAME:"127.0.0.1",ZHIXU_LOCAL_DESKTOP:"1",ZHIXU_LOCAL_TRIAL:"1"});
  const auth=await login.POST(request("auth/login",{username:process.env.INITIAL_ADMIN_USERNAME,password:process.env.INITIAL_ADMIN_PASSWORD}));
  assert.equal(auth.status,200);cookie=auth.headers.get("set-cookie").split(";")[0];
  const update=await change.POST(request("auth/change-password",{currentPassword:process.env.INITIAL_ADMIN_PASSWORD,newPassword:randomUUID()+"Aa!7"}));
  assert.equal(update.status,200);cookie=update.headers.get("set-cookie").split(";")[0];
  const created=await example.POST(request("growth/example",{confirm:true}));assert.equal(created.status,201);
  const {companyId}=await created.json();
  const {id:quoteId,revision}=await one("SELECT id,revision FROM sales_quotations WHERE company_id=? AND status='approved'",companyId);
  const read=(q="",id=userId)=>route.GET(request("growth/decision?companyId="+companyId+q,null,id));
  const post=(action,extra={})=>route.POST(request("growth/decision",{action,companyId,quoteId,...extra}));
  const good=async res=>{const value=await res.json();assert.equal(res.status,200,value.error??"request failed");return value;};
  const catalog=async()=>good(await read());
  const counts=async()=>Promise.all(["orders","sales_quotations","inventory_documents","purchase_orders","inventory_balances"].map(count));
  const before=await counts(),tasks=await count("crm_activities");
  const start=await catalog();assert.equal(start.current,null);assert.equal(start.selected,quoteId);
  assert.equal(start.tracking,true);assert.equal((await read("",userId+1)).status,403);
  assert.equal((await read("&q=a&q=b")).status,400);
  assert.equal((await read("&quoteId=2147483647")).status,404);
  assert.equal((await post("preview",{conditions:defaults,owner:userId})).status,400);
  const conditions={...defaults,opening:"0"};
  const preview=()=>post("preview",{conditions}).then(good);
  const result=await preview(),r=result.report;
  assert.ok(BigInt(r.overdueIncoming)>0n);assert.equal(r.a.profit,"279954");assert.equal(r.b.profit,"395431");
  assert.equal(r.a.gross,"1130400");assert.equal(r.b.gross,"1695600");assert.equal(r.a.spent,"0");
  assert.equal(r.b.lines[0].hand,"620");assert.equal(r.b.lines[0].need,"250");
  assert.equal(r.b.spent,"304535");assert.equal(r.alternative.plan.delivery,11);
  assert.equal(r.alternative.spent,"0");assert.ok(r.a.profit!==null);
  assert.equal(await count("decision_watches"),0);assert.equal(await count("crm_activities"),tasks);
  if(process.env.VALIDATION_PLAYWRIGHT_MODULE){
    await t.test("独立经营助手仅内容区滚动，手动套用提问条件、读曲线和改交期",async()=>{
      const {validateDecisionWindow}=await import("./growth-decision-browser.mjs");
      await validateDecisionWindow({companyId,currentUserId:userId,targetId:quoteId,permissions:trackingGrants,read,
        preview:conditions=>post("preview",{conditions})});
    });
  }
  const save=(rev,watch,stamp=result.stamp)=>post("save",{conditions,stamp,revision:rev,watch});
  assert.equal((await post("advice",{conditions,stamp:result.stamp,target:"0".repeat(64)})).status,409);
  assert.equal((await save(0,true,"0".repeat(64))).status,409);
  const first=await good(await save(0,false));assert.equal(first.state,"saved");assert.equal(first.taskId,null);
  assert.equal(await count("crm_activities"),tasks);
  const concurrent=await Promise.all([save(1,true),save(1,true)]);
  assert.deepEqual(concurrent.map(x=>x.status).sort(),[200,409]);
  const watch=await good(concurrent.find(v=>v.ok));assert.ok(watch.taskId);
  assert.equal(watch.state,"attention");assert.equal(await count("crm_activities"),tasks+1);
  const own=await one("SELECT owner_user_id,created_by_user_id,content FROM crm_activities WHERE id=?",watch.taskId);
  assert.equal(own.owner_user_id,userId);assert.equal(own.created_by_user_id,userId);assert.doesNotMatch(own.content,/11304|3045|青岚/);
  const other=await one("INSERT INTO users(username,display_name,must_change_password) VALUES('virtual_manager','示例同事',0) RETURNING id");
  await run("INSERT INTO company_members(user_id,company_id,role) VALUES(?,?,'admin')",other.id,companyId);
  const theirs=await decisionCatalog(db,companyId,other.id,quoteId,"");assert.deepEqual(theirs.watches,[]);assert.equal(theirs.current,null);
  await assert.rejects(decisionCatalog(db,companyId+1,userId,quoteId,""),{status:403});
  const checked=await good(await post("recheck",{revision:2}));assert.equal(checked.taskId,watch.taskId);
  const due=()=>run("UPDATE decision_watches SET next_check=now()-interval '1 minute' WHERE state IN ('watching','attention')");
  await due();assert.deepEqual(await runDecisionTick(db),{checked:1,failed:0});
  assert.deepEqual(await runDecisionTick(db),{checked:0,failed:0});
  assert.equal(await count("crm_activities"),tasks+1);
  const personal=await catalog();assert.equal(personal.history.length,3);
  assert.equal(personal.current.latest.b.spent,"304535");assert.equal(personal.current.openTask,true);
  const logs=(await db.prepare("SELECT actor_user_id,detail_json FROM audit_logs WHERE entity_type='decision_watch'").all()).results;
  assert.equal(logs.length,3);assert.ok(logs.every(row=>row.actor_user_id===userId));
  assert.doesNotMatch(JSON.stringify(logs),/1130400|青岚|304535/);
  assert.equal((await good(await post("pause",{revision:2}))).state,"paused");
  assert.equal((await post("recheck",{revision:2})).status,409);
  await good(await save(3,true));
  await run("UPDATE users SET must_change_password=1 WHERE id=?",userId);await due();
  assert.deepEqual(await runDecisionTick(db),{checked:1,failed:0});
  assert.equal((await one("SELECT state FROM decision_watches")).state,"paused");
  await run("UPDATE users SET must_change_password=0 WHERE id=?",userId);
  assert.equal((await catalog()).current.revision,5);
  await good(await save(5,true));
  await run("UPDATE sales_quotations SET revision=revision+1 WHERE id=?",quoteId);
  const halted=await good(await post("recheck",{revision:6}));assert.equal(halted.state,"paused");
  assert.deepEqual(halted.reasons,["changed"]);assert.equal((await save(7,true)).status,409);
  assert.deepEqual(await counts(),before);assert.equal(await count("crm_activities"),tasks+1);
  const revised=await preview();await good(await save(7,true,revised.stamp));
  const {businessToday}=await import("../lib/business-date.ts");
  const crm=await import("../app/api/crm/route.ts");
  await good(await crm.PATCH(request("crm",{companyId,entity:"activity",action:"complete",id:watch.taskId,
    revision:1,requestId:randomUUID(),completionNote:"示例复核已经完成",reason:"手动确认风险"})));
  const roll=async()=>{await due();assert.deepEqual(await runDecisionTick(db),{checked:1,failed:0});return (await catalog()).current;};
  const known=await roll();assert.equal(known.doneTask,true);assert.equal(known.state,"watching");
  assert.equal((await roll()).state,"watching");assert.equal(await count("crm_activities"),tasks+1);
  await run("UPDATE purchase_orders SET expected_date=?::date WHERE company_id=? AND status='approved'",businessToday(),companyId);
  const arrived=await roll();
  assert.equal(arrived.state,"attention");assert.ok(arrived.reasons.includes("drift"));
  assert.equal(arrived.latest.b.spent,"0");assert.equal(arrived.initial.b.spent,"304535");
  assert.notEqual(arrived.taskId,watch.taskId);assert.equal(await count("crm_activities"),tasks+2);
  assert.equal((await roll()).taskId,arrived.taskId);
  const quotations=await import("../app/api/quotations/route.ts");
  const sale=await quotations.POST(request("quotations",{action:"convert",companyId,id:quoteId,revision:revision+1,
    requestId:randomUUID(),orderDate:businessToday(),reason:"示例转单验证"}));
  assert.equal(sale.status,200);await due();assert.deepEqual(await runDecisionTick(db),{checked:1,failed:0});
  const ended=await catalog();
  assert.equal(ended.selected,null);assert.equal(ended.watches[0].state,"closed");
  assert.equal((await good(await read("&quoteId="+quoteId))).current.state,"closed");assert.equal((await post("preview",{conditions})).status,409);
  assert.equal(await count("crm_activities"),tasks+2);
});
