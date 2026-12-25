import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { presentAuditLog } from "../lib/audit-log.ts";
const { canUseTool, GROWTH_TOOLS, growthIntent, growthLink, originalLink, canUsePrompt, promptTarget } = await import("../lib/growth-navigation.ts");
import { validateDesktopWindowTarget } from "../lib/desktop-window-protocol.mjs";
import { SALES_ROLE_STARTERS, parseEmployeeAccessPolicy } from "../lib/employee-access-policy.ts";
const { permissionsForRole, permissionsForMembership, COMPANY_PERMISSIONS } = await import("../lib/auth.ts");

test("sales starters are explicit editable grants and keep product, schema, accounting and approval writes out", () => {
  assert.equal(SALES_ROLE_STARTERS.length,2);
  for(const role of SALES_ROLE_STARTERS){
    const policy = parseEmployeeAccessPolicy({template:"custom",customRoleId:1,permissions:role.permissions},COMPANY_PERMISSIONS);
    const perms = permissionsForMembership("viewer",policy);
    assert.deepEqual([...perms].sort(),[...role.permissions].sort());
    assert.equal(perms.includes("customers.write"),role.key==="starter-follow");
    assert.ok(perms.includes("orders.write") && perms.includes("intake.create"));
    assert.ok(canUseTool("repeat",perms) && canUseTool("receipts",perms));
    for(const p of ["products.write","products.import","reviews.approve","inventory.write","custom_fields.write","settings.write","company.manage","records.correct","members.manage","finance.read","email.send","services.write","migrations.commit"])
      assert.equal(perms.includes(p),false,p);
  }
});

test("the eleven tools and every link back to the original workspace survive desktop transport", () => {
  const tools = GROWTH_TOOLS.map(item => item.id);
  assert.equal(new Set(tools).size, 11);
  for (const link of [
    ...tools.map(t => growthLink(t)), growthLink("cases", -37), growthLink("cases", 37), growthLink("pool", -1), growthLink("pool", -2),
    ...["activity", "opportunity", "bill", "return", "customer", "order", "quotation"].map(t => originalLink(t, 17)),
  ]) {
    assert.deepEqual(validateDesktopWindowTarget(link), link);
    assert.equal(validateDesktopWindowTarget({ ...link, phrase: "本机提问" }), null);
  }
  for (const data of [
    { tool: "pool", poolView: "pending", id: 13 }, { tool: "cases", inboxId: 1, id: 4 }, { tool: "orders", inboxId: 1 },
    { tool: "orders", poolView: "overdue" }, { tool: "unknown" }, { tool: "cases", id: -1 }, { id: 7 },
  ]) assert.equal(validateDesktopWindowTarget({ module: "growth", ...data }), null);
});

test("discovery reflects current grants, including individual revocations and the administrator role", () => {
  const rights = permissionsForRole("owner");
  for (const {id} of GROWTH_TOOLS) {
    assert.ok(canUseTool(id, rights, "owner"), id);
    assert.equal(canUseTool(id, [], "owner"), false);
  }
  for (const [tool, permission] of [
    ["decision","suppliers.read"], ["decision","finance.read"], ["merge","audit.read"], ["repeat","inventory.read"], ["orders","customers.read"],
    ["receipts","orders.read"], ["forecast","crm.read"], ["pool","customers.read"],
    ["simulator","finance.read"], ["migration","products.read"], ["cases","crm.read"],
  ]) assert.equal(canUseTool(tool, rights.filter(p => p !== permission), "owner"), false, permission);
  assert.equal(canUseTool("merge", rights, "operator"), false);
  assert.equal(canUseTool("automation", ["orders.read"]), true);
  assert.equal(canUseTool("automation", ["crm.read"]), false);
});

test("local questions route to review screens without consuming unrelated assistant commands", () => {
  for (const [phrase, tool] of [
    ["这笔订单接不接", "decision"], ["打开数字员工跟进","decision"], ["数字员工帮我分析销售排名",undefined], ["红袋照上次来两托", "repeat"], ["采购价下跌 5%", "simulator"], ["原材料涨价 10%", "simulator"],
    ["回款延迟 30 天", "simulator"], ["新单备货", "simulator"], ["今天先处理什么？", "automation"],
    ["打开售后工单","cases"], ["查看报价回签","receipts"], ["失单复盘","forecast"], ["客户公海","pool"],
    ["授信审批","orders"], ["新建订单 20 件样品", undefined], ["帮我给客户发邮件", undefined],
    ["记录客户说照上次来两托", undefined], ["请帮我写入原材料涨价 10% 的跟进",undefined],
    ["给客户发邮件说原料涨价 8%", undefined], ["查看首次跟进超时","pool"], ["看看超时工单","cases"],
    ["记录拜访，明天要聊销售预测", undefined], ["", undefined],
  ]) assert.equal(growthIntent(phrase),tool,phrase);
});

test("assistant lands on the requested queue and hides restricted company-wide views", () => {
  const all = permissionsForRole("owner");
  assert.equal(promptTarget("pool", "打开 待认领来信"), -1);
  assert.equal(promptTarget("pool", "查看首次跟进超时"), -2);
  assert.equal(promptTarget("pool", "线索公海"), undefined);
  assert.equal(canUsePrompt("pool","待认领来信", all, "owner"), true);
  assert.equal(canUsePrompt("pool","待认领来信", all, "operator"), false);
  assert.equal(canUsePrompt("pool","待认领来信", all.filter(p=>p!=="email.read"), "admin"), false);
  assert.equal(canUsePrompt("pool","首次跟进超时", all.filter(p=>p!=="records.correct"), "admin"), false);
  assert.equal(canUsePrompt("pool","线索公海", ["customers.read","crm.read"], "operator"), true);
});

test("new audit labels preserve the employee and approved scalar fields, leaving free text and receipt tokens out", () => {
  const sensitive = "PRIVATE-CONTENT";
  for (const [action,entity_type, key] of [
    ["credit_apply","order_credit_request","customerId"], ["pool_claim","crm_pool_entry","ownerUserId"],
    ["inbox_lead","crm_inbox_pending","entryId"], ["receipt_issue","sales_quotation","revision"],
    ["automation_run","growth_automation","createdCount"], ["service_case_follow","service_case","ownerUserId"],
    ["customer_merge_undo","customer","mergeId"], ["repeat_quote","repeat_customer","quotationId"],
    ["migration_repeat_commit","migration_repeat_job","batchNumber"],
  ]) {
    const value=presentAuditLog({ action, entity_type, actor:"经办员", actor_user_id:42,
      detail_json:JSON.stringify({ [key]:23,token:sensitive,memo:sensitive,notes:sensitive,revision:key==="revision"?23:{ nested:sensitive } }) });
    assert.equal(value.actorUserId, 42);
    assert.notEqual(value.actionLabel,"执行操作",action);
    assert.notEqual(value.entityLabel,"业务记录",entity_type);
    assert.ok(value.summary.startsWith("经办员") && value.summary.includes("23"),value.summary);
    assert.ok(!JSON.stringify(value).includes(sensitive));
  }
});

test("worker leases, suggestion visibility and local status use a disposable database", {
  skip: process.env.ZHIXU_TEST_WORKSPACE !== "1", timeout:60_000,
},async t => {
  const url=new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname,"127.0.0.1");
  assert.equal(url.pathname,"/zx_workbench_test");
  const {ensureDatabase,getPostgresPool}=await import("../db/runtime.ts");
  const db=await ensureDatabase();
  const pool=getPostgresPool();
  t.after(()=>pool.end());
  const {runGrowthJob}=await import("../lib/growth-scheduler.ts");
  const {createSession,getSessionCookieName}=await import("../lib/auth.ts");
  const {GET:brief}=await import("../app/api/growth/briefing/route.ts");
  const {GET:status}=await import("../app/api/growth/workers/route.ts");
  const issue=async (handler,company,userId)=>{
    const origin="http://127.0.0.1";
    const session=await createSession(db,new Request(origin),userId,false);
    return handler(new Request(origin+"/?companyId="+company,{headers:{cookie:getSessionCookieName()+"="+session.token}}));
  };
  const {rows:[{company_id:company}]}=await pool.query("SELECT company_id FROM customers LIMIT 1");
  const employee=async role=>{
    const {rows:[{id}]}=await pool.query("INSERT INTO users(username,display_name,must_change_password) VALUES($1,$1,0) RETURNING id",["job_"+role]);
    await pool.query("INSERT INTO company_members(user_id,company_id,role) VALUES($1,$2,$3)",[id,company,role]);
    return id;
  };
  const manager=await employee("admin"),staff=await employee("operator");
  let count=0;
  const run=async()=>{ count++; };
  const simultaneous=await Promise.all([runGrowthJob(db,"rules",run),runGrowthJob(db,"rules",run)]);
  assert.deepEqual(simultaneous.sort(),["busy","done"]);
  assert.equal(count,1);
  assert.equal(await runGrowthJob(db,"rules",run),"busy");
  await assert.rejects(runGrowthJob(db,"pool",async()=>{throw new Error("未完成的虚拟检查");}),/未完成/);
  assert.equal(await runGrowthJob(db,"pool",run),"busy");
  assert.equal(await runGrowthJob(db,"cases"),"done");
  const managerStatus=await issue(status,company,manager);
  assert.equal(managerStatus.status,200);
  assert.match(managerStatus.headers.get("cache-control"),/no-store/);
  const {items}=await managerStatus.json();
  assert.deepEqual(items.map(i=>i.status),["等待重试","正常","正常","未收到运行记录"]);
  assert.equal(items.at(-1).label,"数字员工跟进");
  assert.ok(items.every(i=>Object.keys(i).sort().join(",")==="label,lastSuccess,status"));
  assert.equal((await issue(status,company,staff)).status,403);
  const myBrief=await issue(brief,company,manager);
  assert.equal(myBrief.status,200);
  const summary=await myBrief.json();
  assert.ok(summary.items.length<=3);
  assert.deepEqual(summary.pool,{pendingMail:0,overdueFirstFollow:0});
  const employeeBrief=await issue(brief,company,staff);
  assert.equal(employeeBrief.status,200);
  assert.equal((await employeeBrief.json()).pool,null);
  assert.ok([403,404].includes((await issue(brief,company+1,staff)).status));
  await pool.query("UPDATE growth_worker_leases SET lease_until=clock_timestamp()-interval '1 second' WHERE worker='pool'");
  assert.equal(await runGrowthJob(db,"pool"),"done");
  const after=await (await issue(status,company,manager)).json();
  assert.equal(after.items[0].status,"正常");
});
