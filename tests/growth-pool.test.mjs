import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";

const { mutatePool, runPoolMaintenance } = await import("../lib/lead-pool.ts");
const { readPool, getPoolReminders } = await import("../lib/lead-pool-read.ts");
const { mutateCrm } = await import("../lib/crm-service.ts");
const { getCrmAgenda } = await import("../lib/crm-agenda.ts");
const { syncInbox } = await import("../lib/customer-inbox-sync.ts");
const { storeIncoming, listIncoming } = await import("../lib/customer-inbox-store.ts");
const { createSession, getSessionCookieName } = await import("../lib/auth.ts");
const { POST, GET } = await import("../app/api/growth/pool/route.ts");

test("pool endpoints validate before touching storage", async () => {
  const url = "http://127.0.0.1/api/growth/pool";
  const response = await POST(new Request(url, {method:"POST",headers:{"origin":"https://invalid.example"}}));
  assert.equal(response.status,403);
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.equal((await GET(new Request(url+"?companyId=2"))).status,401);
  await assert.rejects(mutatePool({}, {companyId:1,userId:2}, {
    companyId:1,action:"claim",id:5,revision:1,requestId:randomUUID(),ownerId:999,
  }),/不支持/);
});

test("automatic or malformed senders never reach the pending queue", async () => {
  const source = {uid:1,uidValidity:"7"};
  const message = {from:"hello@example.invalid",messageId:"abc",receivedAt:new Date().toISOString(),subject:"询价",text:"内容",attachments:0,truncated:false};
  for (const item of [{from:"postmaster@example.invalid"},{from:"no-reply@example.invalid"},{subject:"自动回复：节假日"},
    {text:" "},{messageId:"bad\r\n"},{receivedAt:"2999-01-02"},{attachments:-1}]) {
    assert.deepEqual(await storeIncoming({},source,{...message,...item}),{status:"skipped"});
  }
});

// Explicit opt-in. Only an isolated local fixture may receive synthetic records.
test("PostgreSQL pool, CRM ownership, scheduled rotation, mail visibility and receipts", {
  skip:process.env.ZHIXU_POOL_TEST !== "1",
}, async t => {
  const destination = new URL(process.env.DATABASE_URL);
  assert.equal(destination.hostname,"127.0.0.1");
  assert.match(destination.pathname,/^\/(?:zx_leads2|zhixu_pool_test_[a-z0-9_]+)$/);
  assert.equal(destination.search,"");
  const { ensureDatabase, getPostgresPool } = await import("../db/runtime.ts");
  const db = await ensureDatabase();
  t.after(async () => getPostgresPool().end());
  const tag = randomUUID().replaceAll("-","").slice(0,9).toUpperCase();
  const col = async (sql,...args) => (await db.prepare(sql).bind(...args).first()).id;
  const makeCompany = key => col("INSERT INTO companies(name,tax_number) VALUES (?,?) RETURNING id",key+tag,"TESTPOOL"+key+tag);
  const companyId = await makeCompany("A"), otherId = await makeCompany("B");
  const users = [];
  for (const [i,role] of ["owner","operator","operator","viewer","operator"].entries()) {
    const user = await col("INSERT INTO users(username,display_name,must_change_password) VALUES (?,?,0) RETURNING id","pool_"+tag+i,"测试"+i);
    await db.prepare("INSERT INTO company_members(company_id,user_id,role) VALUES (?,?,?)").bind(companyId,user,role).run();
    users.push(user);
  }
  const [admin,a,b,viewer,mailReader] = users;
  await db.prepare("UPDATE company_members SET access_policy=?::jsonb WHERE company_id=? AND user_id=?")
    .bind(JSON.stringify({template:"custom",customRoleId:1,permissions:["company.read","customers.read","customers.write","crm.read","email.read"]}),companyId,mailReader).run();
  await db.prepare("INSERT INTO company_members(company_id,user_id,role) VALUES (?,?,'owner')").bind(otherId,admin).run();
  const group = await col("INSERT INTO customer_groups(company_id,code,name) VALUES (?,?,?) RETURNING id",companyId,tag,"测试组");
  const customer = n => col("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES (?,?,?,?) RETURNING id",companyId,group,tag+n,"演示客户"+n);
  const customerId = await customer(1), second = await customer(2);
  const submit = (userId,action,fields={}) => mutatePool(db,{companyId,userId},{companyId,requestId:randomUUID(),action,...fields});
  const read = (userId,query="") => readPool(db,{companyId,userId},new URLSearchParams(query));
  const reminders = (userId=admin) => getPoolReminders(db,companyId,userId);
  const none = {pendingMail:0,overdueFirstFollow:0};
  const agenda = userId => getCrmAgenda(db,userId,{companyId,page:1,q:"",bucket:"all"});
  const lead = {title:"演示线索",prospectName:"演示潜客"};
  const url = "http://127.0.0.1/api/growth/pool";
  const session = await createSession(db,new Request(url),admin,false);
  const headers = {cookie:getSessionCookieName()+"="+session.token,origin:"http://127.0.0.1","content-type":"application/json"};
  const post = body => POST(new Request(url,{method:"POST",headers,body:JSON.stringify(body)}));
  const payload = {companyId,requestId:randomUUID(),action:"create",...lead};
  const saved = await post(payload);
  assert.equal(saved.status,200,JSON.stringify(await saved.clone().json()));
  const {id} = await saved.json();
  assert.equal((await (await post(payload)).json()).replayed,true);
  assert.equal((await post({...payload,title:"冲突"})).status,409);
  const list = await GET(new Request(url+"?companyId="+companyId,{headers}));
  assert.equal(list.status,200);
  const entry = (await list.json()).entries[0];
  assert.equal(entry.kind,"lead");
  assert.equal(entry.ownerId,null);
  assert.equal(entry.events.length,1);
  assert.equal((await agenda(admin)).counts.all,0);
  const item = {id,revision:1};
  await assert.rejects(submit(viewer,"claim",item),/权限/);
  await assert.rejects(submit(a,"assign",{...item,ownerId:b,reason:"分配"}),/权限/);
  await assert.rejects(submit(admin,"assign",{...item,ownerId:viewer,reason:"分配"}),/权限/);
  await assert.rejects(mutatePool(db,{companyId:otherId,userId:admin},{...item,companyId:otherId,action:"claim",requestId:randomUUID()}),/刷新/);
  await assert.rejects(mutateCrm(db,companyId,{id:admin,displayName:"测试",canCorrect:true},{
    companyId,action:"progress",entity:"opportunity",id:entry.opportunityId,stage:"contacted",revision:1,reason:"禁止代领",requestId:randomUUID(),
  }),/领取/);
  const claims = await Promise.allSettled([submit(a,"claim",item),submit(b,"claim",item)]);
  assert.equal(claims.filter(c => c.status==="fulfilled").length,1);
  const owner = claims[0].status==="fulfilled" ? a : b;
  const alternate = a===owner ? b : a;
  assert.equal((await db.prepare("SELECT owner_user_id FROM crm_opportunities WHERE id=?").bind(entry.opportunityId).first()).owner_user_id,owner);
  assert.equal((await read(owner,"view=mine")).counts.today,1);
  assert.equal((await agenda(owner)).rows[0].id,entry.opportunityId);
  assert.equal((await agenda(alternate)).counts.all,0);
  assert.deepEqual(await reminders(),none);
  // The first-response clock runs independently of the optional recycle rule.
  await db.prepare("UPDATE crm_pool_entries SET claimed_at=now()-interval '23 hours' WHERE company_id=? AND id=?").bind(companyId,id).run();
  assert.deepEqual(await reminders(),none);
  await db.prepare("UPDATE crm_pool_entries SET claimed_at=now()-interval '25 hours' WHERE company_id=? AND id=?").bind(companyId,id).run();
  assert.deepEqual(await reminders(),{pendingMail:0,overdueFirstFollow:1});
  assert.deepEqual(await getPoolReminders(db,otherId,admin),none);
  assert.deepEqual(await getPoolReminders(db,otherId,a),none);
  assert.deepEqual(await reminders(viewer),none);
  assert.deepEqual(await reminders(owner),none);
  await assert.rejects(read(owner,"view=overdue"),/更正权限/);
  const overdue = await GET(new Request(url+"?companyId="+companyId+"&view=overdue",{headers}));
  assert.equal(overdue.status,200);
  const overdueList = await overdue.json();
  assert.equal(overdueList.counts.overdueFirstFollow,1);
  assert.deepEqual(overdueList.entries.map(e=>e.id),[id]);
  assert.equal((await read(admin,"view=overdue&q=其他")).total,0);
  await db.prepare(`INSERT INTO crm_activities(company_id,opportunity_id,owner_user_id,kind,subject,occurred_date,due_date,task_status,created_by_user_id)
    VALUES (?,?,?,'task','尚未完成',current_date,current_date,'open',?)`).bind(companyId,entry.opportunityId,owner,owner).run();
  assert.equal((await reminders()).overdueFirstFollow,1);
  const policy = {holdingLimit:1,dailyLimit:1,recycleDays:2,rotation:[]};
  await submit(admin,"rules",{...policy,revision:0});
  const customerEntry = await submit(admin,"customer",{customerId,reason:"移入"});
  await assert.rejects(submit(admin,"customer",{customerId,reason:"重复"}),/已在线索池/);
  await assert.rejects(submit(owner,"claim",{id:customerEntry.id,revision:1}),/上限/);
  await db.prepare("UPDATE crm_pool_entries SET claimed_at=now()-interval '3 days' WHERE company_id=? AND id=?").bind(companyId,id).run();
  const follow = await submit(owner,"follow",{id,revision:2,kind:"call",subject:"已联络"});
  assert.ok(follow.activityId);
  assert.deepEqual(await reminders(),none);
  assert.equal((await read(admin,"view=overdue")).total,0);
  assert.equal((await runPoolMaintenance(db,companyId)).recovered,0);
  await submit(owner,"release",{id,revision:3,reason:"交回"});
  assert.equal((await agenda(owner)).rows.some(r=>r.entity==="opportunity"),false);
  await assert.rejects(submit(owner,"claim",{id,revision:4}),/上限/);
  await submit(admin,"rules",{...policy,revision:1,holdingLimit:4,dailyLimit:10,rotation:[alternate,owner]});
  const turn = await runPoolMaintenance(db,companyId);
  assert.equal(turn.assigned,2);
  assert.equal((await runPoolMaintenance(db,companyId)).assigned,0);
  await db.prepare("UPDATE crm_pool_entries SET claimed_at=now()-interval '4 days' WHERE company_id=? AND id=?")
    .bind(companyId,customerEntry.id).run();
  assert.equal((await reminders()).overdueFirstFollow,1);
  const reclaim = await runPoolMaintenance(db,companyId);
  assert.deepEqual(reclaim,{companies:1,recovered:1,assigned:1});
  assert.deepEqual(await reminders(),none);
  const history = (await read(admin,"id="+customerEntry.id)).entries[0].events;
  assert.equal(history[1].action,"recover");
  assert.notEqual(history[0].owner,history[1].previous);
  await submit(admin,"retire",{id:customerEntry.id,revision:4,reason:"转正式维护"});
  assert.equal((await read(admin,"view=retired")).entries.length,1);
  const original = await mutateCrm(db,companyId,{id:a,displayName:"测试",canCorrect:false},{
    companyId,entity:"opportunity",action:"create",requestId:randomUUID(),customerId,title:"已有商机",
  });
  const sourceItem = {opportunityId:original.record.id,revision:1,reason:"移入已有商机"};
  assert.equal((await read(a,"lookup=opportunity&q=已有商机"))[0].id,sourceItem.opportunityId);
  assert.equal((await read(b,"lookup=opportunity&q=已有商机")).length,0);
  await assert.rejects(read(b,"lookup=customer"),/权限/);
  assert.ok((await read(admin,"lookup=customer")).some(c=>c.id===customerId));
  await assert.rejects(submit(b,"opportunity",sourceItem),/自己/);
  const pooled = await submit(a,"opportunity",sourceItem);
  await submit(admin,"assign",{id:pooled.id,revision:1,ownerId:b,reason:"交接"});
  assert.equal((await read(b,"id="+pooled.id)).entries[0].ownerId,b);
  await db.prepare(`INSERT INTO company_inbox_configs(company_id,host,username,enabled,updated_by_user_id,uid_validity)
    VALUES (?,'imap.example.invalid','test',1,?,'7')`).bind(companyId,admin).run();
  const src = {companyId,actorId:admin,revision:1,uidValidity:"7",username:"test"};
  const message = {from:"stranger@example.invalid",subject:"私人来信测试",text:"仅管理员可见的模拟正文",messageId:"msg-1",
    attachments:0,truncated:false,receivedAt:new Date().toISOString()};
  const incoming = (uid,patch={}) => storeIncoming(db,{...src,uid},{...message,messageId:"msg-"+uid,...patch});
  assert.equal((await incoming(1)).status,"queued");
  assert.equal((await incoming(2,{messageId:"msg-1"})).status,"duplicate");
  assert.deepEqual(await reminders(),{pendingMail:1,overdueFirstFollow:0});
  assert.deepEqual(await reminders(mailReader),none);
  assert.deepEqual(await getPoolReminders(db,otherId,admin),none);
  await assert.rejects(read(mailReader,"view=mail"),/管理员/);
  assert.equal((await read(a)).counts.pending,0);
  const box = (await read(admin,"view=mail")).messages;
  assert.equal(box.length,1);
  assert.equal("text" in box[0],false);
  const mailId = box[0].id;
  assert.equal((await read(admin,"mailId="+mailId)).text,message.text);
  await assert.rejects(read(mailReader,"mailId="+mailId),/无权/);
  const link = {id:mailId,revision:1,customerId,contactName:"已核实姓名"};
  await assert.rejects(submit(admin,"link",link),/核实/);
  await assert.rejects(submit(a,"link",{...link,verified:true}),/无权/);
  const awaiting = await submit(admin,"customer",{customerId,reason:"验证首次跟进"});
  await submit(admin,"claim",{id:awaiting.id,revision:1});
  await db.prepare("UPDATE crm_pool_entries SET claimed_at=now()-interval '25 hours' WHERE company_id=? AND id=?").bind(companyId,awaiting.id).run();
  assert.deepEqual(await reminders(),{pendingMail:1,overdueFirstFollow:1});
  const linked = await submit(admin,"link",{...link,verified:true});
  assert.ok(linked.messageId);
  assert.deepEqual(await reminders(),{pendingMail:0,overdueFirstFollow:1});
  assert.equal((await read(admin,"mailId="+mailId)).text,message.text);
  assert.equal((await incoming(1)).status,"duplicate");
  assert.equal((await incoming(3)).status,"stored");
  assert.equal((await reminders()).overdueFirstFollow,1);
  await submit(admin,"retire",{id:awaiting.id,revision:2,reason:"完成核验"});
  assert.deepEqual(await reminders(),none);
  const inbox = await listIncoming(db,{companyId,userId:admin,admin:true},{q:"",page:1,unread:false});
  assert.equal(inbox.total,2);
  assert.equal(inbox.items[0].text,message.text);
  await db.prepare("INSERT INTO crm_contacts(company_id,customer_id,owner_user_id,name,email,created_by_user_id) VALUES (?,?,?,'同邮箱',?,?)")
    .bind(companyId,second,a,message.from,admin).run();
  assert.equal((await incoming(4)).status,"queued");
  const shared = (await read(admin,"view=mail")).messages[0];
  assert.equal(shared.cause,"multiple");
  const matches = (await read(admin,"mailId="+shared.id)).candidates;
  assert.equal(matches.length,2);
  const candidate = matches.find(c => c.customerId===second);
  const decision = {id:shared.id,revision:1,verified:true,contactId:candidate.id,contactRevision:candidate.revision};
  await assert.rejects(submit(admin,"link",{...decision,customerId}),/变化/);
  await submit(admin,"link",{...decision,customerId:second});
  assert.equal((await incoming(5)).status,"queued");
  const mystery = (await read(admin,"view=mail")).messages[0];
  const convert = {id:mystery.id,revision:1,verified:true,...lead};
  const conversions = await Promise.allSettled([submit(admin,"lead",convert),submit(admin,"lead",convert)]);
  assert.equal(conversions.filter(x=>x.status==="fulfilled").length,1);
  assert.equal((await read(admin,"mailId="+mystery.id)).text,message.text);
  assert.equal((await read(admin,"view=mail")).total,0);
  assert.equal(JSON.stringify(await read(a)).includes(message.text),false);
  const leaked = await db.prepare(`SELECT count(*)::integer AS n FROM crm_record_versions
    WHERE company_id=? AND strpos(snapshot_json::text,?)>0`).bind(companyId,message.text).first();
  assert.equal(leaked.n,0);
  await db.prepare("UPDATE company_inbox_configs SET summary_enabled=1,last_uid=5 WHERE company_id=?").bind(companyId).run();
  let summaries = 0;
  const sync = await syncInbox(db,companyId,async () => ({
    uidValidity:"7",lastUid:7,items:[{uid:6,message:{...message,messageId:"new-6"}},{uid:7,message:null}],
  }),async () => { summaries++; return ""; });
  assert.equal(sync.queued,1);
  assert.equal(sync.skipped,1);
  assert.equal(summaries,0);
  const ignore = (await read(admin,"view=mail")).messages[0];
  await submit(admin,"dismiss",{id:ignore.id,revision:1});
  await assert.rejects(read(admin,"mailId="+ignore.id),/已忽略/);
  assert.equal((await incoming(6,{messageId:"new-6"})).status,"duplicate");
  const erased = await db.prepare("SELECT from_email,subject,body_text FROM crm_inbox_pending WHERE company_id=? AND id=?")
    .bind(companyId,ignore.id).first();
  assert.deepEqual(erased,{from_email:"",subject:"",body_text:""});
  await submit(admin,"rules",{...policy,revision:2,rotation:[b],dailyLimit:10,holdingLimit:5000});
  // A page of returned leads must not block a later eligible lead.
  await db.prepare(`WITH leads AS (
    INSERT INTO crm_opportunities(company_id,title,prospect_name,owner_user_id,created_by_user_id)
      SELECT ?,'退回'||n,'测试潜客',?,? FROM generate_series(1,100) n RETURNING company_id,id
    ) INSERT INTO crm_pool_entries(company_id,opportunity_id,previous_owner_id,revision,updated_at)
      SELECT company_id,id,?,2,now()-interval '1 day' FROM leads`).bind(companyId,b,b,b).run();
  const tail = await submit(admin,"create",lead);
  await runPoolMaintenance(db,companyId);
  assert.equal((await read(admin,"id="+tail.id)).entries[0].ownerId,b);
  await db.prepare("UPDATE company_members SET role='operator' WHERE company_id=? AND user_id=?").bind(companyId,admin).run();
  assert.equal((await runPoolMaintenance(db,companyId)).companies,0);
  await assert.rejects(read(admin,"view=resolved"),/管理员/);
});
