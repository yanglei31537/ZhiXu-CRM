import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-crm-validation")) throw new Error("Requires --confirm-isolated-crm-validation");
const source = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(source.hostname) || source.port !== "55432") throw new Error("Validation only accepts local development PostgreSQL 55432");
const name = `zhixu_validation_crm_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_crm_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: source.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(source.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  // Lets this isolated suite smoke-test a frozen candidate before it is exposed
  // to the developer server's automatic migration journal.
  if (!(await pool.query("SELECT to_regclass('crm_mutation_requests') AS name")).rows[0].name) {
    await pool.query(await readFile(new URL("../drizzle-postgres/0049_crm_mutation_idempotency.sql", import.meta.url), "utf8"));
  }
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const { mutateCrm, getCrm, getCrmDetail } = await import("../lib/crm-service.ts");
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const company = await insert("INSERT INTO companies(name,tax_number) VALUES ('CRM隔离验证公司','TESTCOMPANY0000001')");
  const foreign = await insert("INSERT INTO companies(name,tax_number) VALUES ('CRM隔离公司二','TESTCOMPANY0000002')");
  const userId = await insert("INSERT INTO users(username,display_name) VALUES ('crm-test-admin','CRM验证管理员')");
  const employeeId = await insert("INSERT INTO users(username,display_name) VALUES ('crm-test-employee','CRM验证员工')");
  const foreignId = await insert("INSERT INTO users(username,display_name) VALUES ('crm-test-foreign','CRM其他公司成员')");
  const inactiveId = await insert("INSERT INTO users(username,display_name,status) VALUES ('crm-test-inactive','CRM停用员工','disabled')");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active'),($4,$5,'owner','active'),($1,$6,'operator','active')", [company, userId, employeeId, foreign, foreignId, inactiveId]);
  const actor = { id: userId, displayName: "CRM验证管理员", canCorrect: true };
  const employee = { id: employeeId, displayName: "CRM验证员工", canCorrect: false };
  const group = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'CRM-G','CRM验证集团')", [company]);
  const foreignGroup = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'CRM-FG','CRM隔离集团')", [foreign]);
  const customer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CRM-1','验证客户一')", [company, group]);
  const customer2 = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CRM-2','验证客户二')", [company, group]);
  const foreignCustomer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CRM-F','其他公司客户')", [foreign, foreignGroup]);
  const mutate = (payload, who = actor) => mutateCrm(db, company, who, { companyId: company, requestId: randomUUID(), ...payload });
  const action = (entity, row, action, more = {}) => ({ entity, action, id: row.id, revision: row.revision, reason: "隔离测试原因", ...more });
  const reject = (promise, code) => assert.rejects(promise, error => error.code === code);
  let contact = (await mutate({ entity: "contact", action: "create", customerId: customer, name: "测试联系人", email: "person@example.invalid", ownerUserId: employeeId })).record;
  assert.equal(contact.customerId, customer); assert.equal(contact.ownerUserId, employeeId);
  await reject(mutate({ entity: "contact", action: "create", customerId: foreignCustomer, name: "跨公司联系人" }), "crm_customer_invalid");
  await reject(mutate({ entity: "contact", action: "create", customerId: customer, name: "无效负责人", ownerUserId: foreignId }), "crm_owner_invalid");
  await reject(mutate({ entity: "contact", action: "create", customerId: customer, name: "已停用负责人", ownerUserId: inactiveId }), "crm_owner_invalid");
  await reject(mutate({ entity: "contact", action: "create", customerId: customer, name: "越权分配", ownerUserId: userId }, employee), "crm_assignment_forbidden");
  pass("contacts enforce customer and active owner company isolation and assignment permissions");
  await reject(mutate(action("contact", contact, "update", { name: "越权更正" }), employee), "crm_correction_forbidden");
  contact = (await mutate(action("contact", contact, "update", { jobTitle: "采购经理" }))).record;
  assert.equal(contact.email, "person@example.invalid"); assert.equal(contact.jobTitle, "采购经理");
  await reject(mutate({ ...action("contact", contact, "update", { name: "陈旧修改" }), revision: 1 }), "crm_revision_conflict");
  await reject(getCrmDetail(db, foreign, "contact", contact.id), "crm_not_found");
  pass("admin correction retains omitted contact fields, records versions and rejects stale reads across tenants");
  let opportunity = (await mutate({ entity: "opportunity", action: "create", customerId: customer, contactId: contact.id, title: "采购项目", expectedAmount: "99999999999999.99", nextFollowUpDate: "2026-01-10", ownerUserId: employeeId })).record;
  assert.equal(opportunity.expectedAmount, "99999999999999.99"); assert.equal(opportunity.stage, "new");
  await reject(mutate({ entity: "opportunity", action: "create", customerId: customer2, contactId: contact.id, title: "错误联系人" }), "crm_contact_invalid");
  await reject(mutate({ entity: "opportunity", action: "create", title: "缺少归属" }), "crm_prospect_required");
  let prospect = (await mutate({ entity: "opportunity", action: "create", title: "未建档线索", prospectName: "展会潜客", ownerUserId: employeeId }, employee)).record;
  assert.equal(prospect.customerId, null);
  pass("opportunities keep exact expected money and allow identifiable prospects without inventing customer records");
  const prospectNote = (await mutate({ entity: "activity", action: "create", opportunityId: prospect.id, kind: "note", subject: "潜客首次沟通", occurredDate: "2026-01-01" }, employee)).record;
  prospect = (await mutate(action("opportunity", prospect, "update", { customerId: customer2 }))).record;
  const linkedNote = await getCrmDetail(db, company, "activity", prospectNote.id);
  assert.equal(linkedNote.record.customerId, customer2); assert.equal(linkedNote.record.revision, 2);
  assert.equal(linkedNote.versions[0].action, "link_customer"); assert.equal(linkedNote.versions[1].snapshot.customer_id, null);
  pass("qualifying an unregistered prospect links all previous followups to the customer with individual immutable revisions");
  let note = (await mutate({ entity: "activity", action: "create", opportunityId: opportunity.id, contactId: contact.id, kind: "call", subject: "确认采购需求", content: "客户要求提供报价", occurredDate: "2020-02-29" }, employee)).record;
  assert.equal(note.customerId, customer); assert.equal(note.taskStatus, "done");
  await reject(mutate({ entity: "activity", action: "create", opportunityId: opportunity.id, customerId: customer2, kind: "note", subject: "错配记录" }), "crm_customer_mismatch");
  await reject(mutate({ entity: "activity", action: "create", customerId: customer, kind: "note", subject: "未来记录", occurredDate: "2099-01-01" }), "crm_future_activity");
  await reject(mutate(action("opportunity", opportunity, "update", { customerId: customer2, contactId: null })), "crm_linked_identity_immutable");
  note = (await mutate(action("activity", note, "update", { content: "更正详细需求" }))).record;
  await reject(mutate(action("activity", note, "update", { kind: "task", dueDate: "2026-01-12" })), "crm_kind_immutable");
  pass("followups preserve historical dates and snapshots, inherit customer and guard incompatible links and kinds");
  let task = (await mutate({ entity: "activity", action: "create", opportunityId: opportunity.id, kind: "task", subject: "准备方案", dueDate: "2020-03-01", ownerUserId: employeeId }, employee)).record;
  assert.equal(task.taskStatus, "open");
  const listing = await getCrm(db, company, employee, new URLSearchParams({ entity: "activity", tasksOnly: "1", taskStatus: "open", mine: "1", pageSize: "1" }));
  assert.equal(listing.rows.length, 1); assert.equal(listing.total, 1); assert.equal(listing.summary.overdueTaskCount, 1);
  task = (await mutate(action("activity", task, "complete", { completionNote: "方案已准备完毕" }), employee)).record;
  assert.equal(task.taskStatus, "done"); assert.equal(task.completionNote, "方案已准备完毕");
  await reject(mutate(action("activity", task, "complete", { completionNote: "重复提交" }), employee), "crm_task_not_open");
  await reject(mutate(action("activity", task, "archive"), employee), "crm_correction_forbidden");
  pass("owned tasks support due-date filtering and audited one-time completion but no employee archive");
  opportunity = (await mutate(action("opportunity", opportunity, "progress", { stage: "qualified", nextFollowUpDate: "2026-03-01" }), employee)).record;
  await reject(mutate(action("opportunity", opportunity, "progress", { stage: "new" }), employee), "crm_stage_transition_invalid");
  const competing = await Promise.allSettled([mutate(action("opportunity", opportunity, "progress", { stage: "proposal" }), employee), mutate(action("opportunity", opportunity, "progress", { stage: "proposal" }), employee)]);
  assert.equal(competing.filter(result => result.status === "fulfilled").length, 1);
  opportunity = (await getCrmDetail(db, company, "opportunity", opportunity.id)).record;
  opportunity = (await mutate(action("opportunity", opportunity, "progress", { stage: "won" }), employee)).record;
  assert.equal(opportunity.stage, "won"); assert.equal(opportunity.nextFollowUpDate, null);
  await reject(mutate(action("opportunity", opportunity, "progress", { stage: "won" }), employee), "crm_stage_transition_invalid");
  await reject(mutate(action("opportunity", opportunity, "progress", { stage: "new" }), employee), "crm_stage_transition_invalid");
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM orders WHERE company_id=$1", [company])).rows[0].n), 0);
  opportunity = (await mutate(action("opportunity", opportunity, "progress", { stage: "qualified" }))).record;
  assert.equal(opportunity.closedAt, null);
  pass("stage transitions serialize stale revisions, require admin rewinds and never turn wins into actual revenue");
  prospect = (await mutate(action("opportunity", prospect, "progress", { stage: "lost" }), employee)).record;
  const archive = await mutate(action("activity", note, "archive")); note = archive.record;
  assert.equal(note.status, "archived"); assert.ok(archive.versions.length >= 3);
  await reject(mutate(action("activity", note, "update", { content: "更改归档记录" })), "crm_archived");
  note = (await mutate(action("activity", note, "restore"))).record; assert.equal(note.status, "active");
  const anotherTask = (await mutate({ entity: "activity", action: "create", opportunityId: prospect.id, kind: "task", subject: "检查失单原因", dueDate: "2026-01-12" })).record;
  const cancelled = (await mutate(action("activity", anotherTask, "cancel"))).record; assert.equal(cancelled.taskStatus, "cancelled");
  pass("archive restore and cancel preserve activity versions and do not physically delete history");
  const versions = await getCrmDetail(db, company, "opportunity", opportunity.id);
  assert.equal(String(versions.versions.at(-1).snapshot.expected_amount), "99999999999999.99");
  assert.equal(versions.versions.length, opportunity.revision);
  await assert.rejects(pool.query("DELETE FROM crm_record_versions WHERE company_id=$1", [company]), error => error.code === "55000");
  await assert.rejects(pool.query("TRUNCATE crm_record_versions CASCADE"), error => error.code === "55000");
  await assert.rejects(pool.query("DELETE FROM crm_activities WHERE id=$1", [note.id]), error => error.code === "55000");
  await assert.rejects(pool.query("UPDATE crm_opportunities SET customer_id=$1 WHERE id=$2", [foreignCustomer, opportunity.id]), error => error.code === "23503");
  const foreignList = await getCrm(db, foreign, { id: foreignId, displayName: "其他公司", canCorrect: true }, new URLSearchParams({ entity: "opportunity", includeArchived: "1" }));
  assert.equal(foreignList.total, 0); assert.equal(foreignList.summary.pipeline.length, 0);
  pass("immutable database history, composite foreign keys and listing isolation reject direct tampering");

  const counts = async () => (await pool.query(`SELECT
    (SELECT COUNT(*)::int FROM crm_contacts WHERE company_id=$1) AS contacts,
    (SELECT COUNT(*)::int FROM crm_opportunities WHERE company_id=$1) AS opportunities,
    (SELECT COUNT(*)::int FROM crm_activities WHERE company_id=$1) AS activities,
    (SELECT COUNT(*)::int FROM crm_record_versions WHERE company_id=$1) AS versions,
    (SELECT COUNT(*)::int FROM audit_logs WHERE company_id=$1) AS audits,
    (SELECT COUNT(*)::int FROM crm_mutation_requests WHERE company_id=$1) AS receipts`, [company])).rows[0];
  for (const fields of [
    { entity: "contact", customerId: customer, name: "并发联系人" },
    { entity: "opportunity", customerId: customer, title: "并发商机" },
    { entity: "activity", customerId: customer, kind: "note", subject: "并发跟进" },
  ]) {
    const request = { action: "create", requestId: randomUUID(), ...fields }, before = await counts();
    const results = await Promise.all(Array.from({ length: 6 }, () => mutate(request)));
    assert.equal(new Set(results.map(result => result.record.id)).size, 1);
    assert.equal(results.filter(result => !result.replayed).length, 1);
    const after = await counts(), tableKey = fields.entity === "contact" ? "contacts" : fields.entity === "opportunity" ? "opportunities" : "activities";
    assert.equal(after[tableKey], before[tableKey] + 1); assert.equal(after.versions, before.versions + 1);
    assert.equal(after.audits, before.audits + 1); assert.equal(after.receipts, before.receipts + 1);
    await reject(mutate({ ...request, reason: "同编号不同内容" }), "crm_request_conflict");
    await reject(mutate(request, employee), "crm_request_conflict");
  }
  pass("six concurrent retries of each CRM entity create one row, one version, one audit and one actor-bound receipt");

  const stableCreate = { entity: "contact", action: "create", requestId: randomUUID(), customerId: customer, name: "原始响应" };
  const stable = await mutate(stableCreate);
  const change = { ...action("contact", stable.record, "update", { name: "后续更正" }), requestId: randomUUID() };
  const changed = await mutate(change), afterChange = await counts();
  const createReplay = await mutate(Object.fromEntries(Object.entries(stableCreate).reverse()));
  assert.equal(createReplay.replayed, true); assert.equal(createReplay.record.name, "原始响应"); assert.equal(createReplay.record.revision, 1);
  const changeReplay = await mutate(change); assert.equal(changeReplay.replayed, true); assert.equal(changeReplay.record.revision, changed.record.revision);
  assert.deepEqual(await counts(), afterChange);
  await reject(mutate({ ...change, requestId: randomUUID() }), "crm_revision_conflict");
  await reject(mutate({ ...stableCreate, requestId: undefined }), "crm_request_id_required");
  pass("receipt replays the committed original response before stale revision checks, while fresh stale writes still fail");

  const taskRequest = { entity: "activity", action: "create", requestId: randomUUID(), customerId: customer, kind: "task", subject: "幂等任务", dueDate: "2026-01-15" };
  const idempotentTask = (await mutate(taskRequest)).record;
  const completeRequest = { ...action("activity", idempotentTask, "complete", { completionNote: "一次完成" }), requestId: randomUUID() };
  await mutate(completeRequest); const completedCounts = await counts();
  assert.equal((await mutate(completeRequest)).replayed, true); assert.deepEqual(await counts(), completedCounts);
  for (const verb of ["archive", "restore"]) {
    const latest = (await getCrmDetail(db, company, "activity", idempotentTask.id)).record;
    const request = { ...action("activity", latest, verb), requestId: randomUUID() };
    await mutate(request); const after = await counts(); assert.equal((await mutate(request)).replayed, true); assert.deepEqual(await counts(), after);
    await reject(mutate(request, { ...actor, canCorrect: false }), "crm_correction_forbidden");
  }
  const pendingTask = (await mutate({ ...taskRequest, requestId: randomUUID() })).record;
  const cancelRequest = { ...action("activity", pendingTask, "cancel"), requestId: randomUUID() };
  await mutate(cancelRequest); assert.equal((await mutate(cancelRequest)).replayed, true);
  const progressRequest = { ...action("opportunity", opportunity, "progress", { stage: "proposal" }), requestId: randomUUID() };
  await mutate(progressRequest); assert.equal((await mutate(progressRequest)).replayed, true);
  pass("complete, archive, restore, cancel and progress replay without additional side effects; correction authority is rechecked");

  const failed = { entity: "contact", action: "create", requestId: randomUUID(), customerId: foreignCustomer, name: "失败后可重试" };
  const beforeFailure = await counts(); await reject(mutate(failed), "crm_customer_invalid"); assert.deepEqual(await counts(), beforeFailure);
  const repaired = await mutate({ ...failed, customerId: customer }); assert.equal(repaired.replayed, false);
  const lateFail = { entity: "contact", action: "create", requestId: randomUUID(), customerId: customer, name: "迟到收据写入故障" };
  await pool.query(`CREATE FUNCTION test_fail_crm_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated injected receipt failure' USING ERRCODE='23514'; END; $$;
    CREATE TRIGGER test_fail_crm_receipt BEFORE INSERT ON crm_mutation_requests FOR EACH ROW EXECUTE FUNCTION test_fail_crm_receipt()`);
  const beforeLateFail = await counts(); await assert.rejects(mutate(lateFail), error => error.code === "23514"); assert.deepEqual(await counts(), beforeLateFail);
  await pool.query("DROP TRIGGER test_fail_crm_receipt ON crm_mutation_requests; DROP FUNCTION test_fail_crm_receipt()");
  assert.equal((await mutate(lateFail)).replayed, false);
  const detailFail = { entity: "contact", action: "create", requestId: randomUUID(), companyId: company, customerId: customer, name: "详情读取故障" };
  const failingDb = { transaction: callback => db.transaction(tx => callback({ prepare: sql => tx.prepare(sql.startsWith("SELECT v.revision") ? "SELECT 1/0" : sql) })) };
  const beforeDetailFail = await counts(); await assert.rejects(mutateCrm(failingDb, company, actor, detailFail)); assert.deepEqual(await counts(), beforeDetailFail);
  assert.equal((await mutate(detailFail)).replayed, false);
  pass("validation, response-read and late receipt failures roll back business rows, audit and receipts; the same key can retry safely");

  await assert.rejects(pool.query("UPDATE crm_mutation_requests SET request_hash=repeat('a',64) WHERE company_id=$1", [company]), error => error.code === "55000");
  await assert.rejects(pool.query("DELETE FROM crm_mutation_requests WHERE company_id=$1", [company]), error => error.code === "55000");
  await assert.rejects(pool.query("TRUNCATE crm_mutation_requests"), error => error.code === "55000");
  await assert.rejects(pool.query(`INSERT INTO crm_mutation_requests(company_id,request_id,request_hash,actor_user_id,entity_type,entity_id,revision,action,response_json)
    SELECT $1,$2,request_hash,$3,entity_type,entity_id,revision,action,response_json FROM crm_mutation_requests WHERE request_id=$4`, [foreign, randomUUID(), foreignId, stableCreate.requestId]), error => error.code === "23503");
  pass("database receipts are immutable and cannot attach another company's CRM version");

  const quoteOpportunity = (await mutate({ entity: "opportunity", action: "create", title: "权限投影商机", customerId: customer })).record;
  const quotationId = await insert(`INSERT INTO sales_quotations(company_id,quote_number,customer_group_id,customer_id,opportunity_id,quote_date,valid_until,tax_rate,created_by_user_id)
    VALUES ($1,'CRM-REPLAY-QUOTE',$2,$3,$4,'2026-01-01','2026-01-31',0,$5)`, [company, group, customer, quoteOpportunity.id, userId]);
  const quoteProduct = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'CRM-Q','报价测试商品','个')", [company]);
  await pool.query(`INSERT INTO sales_quotation_lines(company_id,quotation_id,line_number,product_id,product_code,product_name,unit,quantity,unit_price,tax_rate,amount_excluding_tax,tax_amount,amount_including_tax)
    VALUES ($1,$2,1,$3,'CRM-Q','报价测试商品','个',1,123,0,123,0,123)`, [company, quotationId, quoteProduct]);
  const projectedRequest = { ...action("opportunity", quoteOpportunity, "progress", { stage: "contacted" }), requestId: randomUUID() };
  const fullDetail = await mutate(projectedRequest, { ...actor, canReadOrders: true });
  assert.equal(fullDetail.relatedQuotations[0].amountIncludingTax, "123.00");
  const projected = await mutate(projectedRequest, { ...actor, canReadOrders: false });
  assert.equal(projected.replayed, true); assert.ok(!("relatedQuotations" in projected)); assert.ok(!("relatedQuotationsHasMore" in projected));
  assert.deepEqual(projected.record, fullDetail.record);
  pass("cached quotation amounts are removed on replay when current order-read authority is absent");

  // Real Request/Response handlers and real sessions, with only the temporary
  // database bound globally. No email, AI, banking or external fetch is needed.
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('crm-bootstrap','隔离启动占位','platform_admin',0)");
  await pool.query("UPDATE users SET must_change_password=0 WHERE id IN ($1,$2)", [userId, employeeId]);
  const viewerId = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('crm-test-viewer','CRM只读成员',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'viewer','active')", [company, viewerId]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(userId), employeeCookie = await session(employeeId), viewerCookie = await session(viewerId);
  const { GET, POST, PATCH } = await import("../app/api/crm/route.ts");
  const { COMPANY_ROLES } = await import("../lib/auth.ts");
  const origin = "http://127.0.0.1:3001", url = `${origin}/api/crm`;
  const req = (body, method = "POST", cookie = ownerCookie, sentOrigin = origin) => new Request(url, { method,
    headers: { Cookie: cookie, Origin: sentOrigin, "Content-Type": "application/json" }, body: JSON.stringify({ companyId: company, ...body }) });
  const httpCreate = { entity: "contact", action: "create", customerId: customer, name: "HTTP重复联系人", requestId: randomUUID() };
  const firstHttp = await POST(req(httpCreate)); assert.equal(firstHttp.status, 201, await firstHttp.clone().text());
  const httpDetail = await firstHttp.json(); assert.equal(httpDetail.replayed, false);
  const repeatHttp = await POST(req(httpCreate)); assert.equal(repeatHttp.status, 200); assert.equal((await repeatHttp.json()).record.id, httpDetail.record.id);
  assert.equal((await POST(req(httpCreate, "POST", employeeCookie))).status, 409);
  assert.equal((await POST(req(httpCreate, "POST", viewerCookie))).status, 403);
  assert.equal((await POST(req({ ...httpCreate, companyId: foreign }, "POST", employeeCookie))).status, 403);
  assert.equal((await POST(req(httpCreate, "POST", ownerCookie, "https://foreign.invalid"))).status, 403);
  assert.equal((await GET(new Request(`${url}?companyId=${foreign}&entity=contact&id=${httpDetail.record.id}`, { headers: { Cookie: employeeCookie } }))).status, 403);
  assert.equal((await POST(req({ ...httpCreate, requestId: "short" }))).status, 400);
  const ownerRole = COMPANY_ROLES.find(role => role.key === "owner"), permissions = ownerRole.permissions;
  ownerRole.permissions = permissions.filter(permission => permission !== "orders.read");
  try {
    const response = await PATCH(req(projectedRequest, "PATCH")); assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json(); assert.equal(result.replayed, true); assert.ok(!("relatedQuotations" in result));
  } finally { ownerRole.permissions = permissions; }
  ownerRole.permissions = permissions.filter(permission => permission !== "customers.write");
  try { assert.equal((await POST(req(httpCreate))).status, 403); } finally { ownerRole.permissions = permissions; }
  pass("real CRM handlers return create201/replay200 and recheck origin, actor, tenant, write permission and read projection");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated CRM validation database"); }
  await admin.end();
}
