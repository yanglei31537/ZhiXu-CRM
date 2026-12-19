import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Invoked only by validate-ai-assistant.mjs with its migrated, disposable database and session.
export async function validateAiBatch({pool, db, headers, scope, conversationId, get, pass}) {
  assert.equal(globalThis.__systemManagementPool, pool);
  assert.equal(globalThis.__systemManagementDatabase, db);
  assert.match((await pool.query("SELECT current_database() AS name")).rows[0].name, /^zhixu_validation_ai_[a-f0-9]{32}$/);
  const {companyId, userId} = scope;
  const batchApi = await import("../app/api/assistant/batch/route.ts");
  const modulesApi = await import("../app/api/custom-modules/route.ts");
  const productsApi = await import("../app/api/products/route.ts");
  const {executeAiWorkflow} = await import("../lib/ai-workflow.ts");
  const {presentAuditLog} = await import("../lib/audit-log.ts");
  const query = async (sql, ...params) => (await pool.query(sql, [companyId, ...params])).rows;
  const history = async id => (await (await get(companyId, conversationId)).json()).tasks.find(t => t.id === id);
  const request = (path, body, method = "POST") => new Request("http://localhost:3147/api/" + path, {
    method, headers, ...(body ? {body:JSON.stringify({companyId,...body})} : {}),
  });
  async function expect(response, status = 200) {
    const body = await response.json();
    assert.equal(response.status, status, body.error);
    return body;
  }
  const batch = async (body, status) => expect(await batchApi.POST(request("assistant/batch",body)),status);
  const confirm = (taskId, revision = 1, status) => batch({action:"post",taskId,revision},status);
  const createPreview = rows => ({action:"preview",conversationId,requestId:randomUUID(),rows});
  async function preview(rows) {
    const body = createPreview(rows);
    const {task} = await batch(body);
    assert.equal(task.status,"completed",task.result?.text);
    assert.ok(!Object.hasOwn(task.result,"sealedBatch"));
    const plan = task.result.batch;
    assert.deepEqual([plan.status,plan.revision,plan.completed,plan.rows.length],["ready",1,0,rows.length]);
    assert.ok(plan.rows.every(row => !row.receipt && !row.data && !row.requestId));
    assert.equal((await batch(body)).task.id,task.id);
    return task;
  }
  const trail = taskId => query(`SELECT *,detail_json::jsonb AS detail FROM audit_logs
    WHERE company_id=$1 AND entity_type='ai_task' AND entity_id=$2 ORDER BY id`,taskId);
  const customerName = "批量办理关联客户";
  const customer = await preview([
    {capability:"customers.create",fields:{name:customerName,taxNumber:"91310000MA1K000001"}},
    {capability:"crm.followup",query:"$new.1",fields:{activityKind:"call",businessDate:"2026-01-02",subject:"确认样品",content:"需要两件样品"}},
    {capability:"quotations.create",query:"$new.1",fields:{businessDate:"2026-01-02",validUntil:"2027-01-02",taxRate:"0.13",
      lines:[{product:"A102",quantity:"2",unitPrice:"11.30"}]}},
  ]);
  const customerRows = () => query("SELECT id FROM customers WHERE company_id=$1 AND name=$2",customerName);
  assert.equal((await customerRows()).length,0);
  const [stored] = await query("SELECT result_json,input FROM ai_tasks WHERE company_id=$1 AND id=$2",customer.id);
  assert.match(stored.result_json.sealedBatch,/^v1:/);
  assert.doesNotMatch(JSON.stringify(stored),/批量办理关联客户|需要两件样品|91310000MA1K000001/);
  const responses = await Promise.all([confirm(customer.id),confirm(customer.id)]);
  assert.equal(responses.filter(r => !r.replayed).length,1);
  assert.ok(responses.every(r => r.batch.completed === 3 && r.batch.status === "done"));
  const customers = await customerRows();
  assert.equal(customers.length,1);
  const linked = await query(`SELECT a.owner_user_id,q.status,q.created_by_user_id,l.product_code,l.amount_including_tax
    FROM crm_activities a JOIN sales_quotations q ON q.company_id=a.company_id AND q.customer_id=a.customer_id
    JOIN sales_quotation_lines l ON l.company_id=q.company_id AND l.quotation_id=q.id
    WHERE a.company_id=$1 AND a.customer_id=$2 AND a.subject='确认样品'`,customers[0].id);
  assert.equal(linked.length,1);
  assert.deepEqual([linked[0].owner_user_id,linked[0].created_by_user_id,linked[0].status,linked[0].product_code,Number(linked[0].amount_including_tax)],
    [userId,userId,"draft","A102",22.6]);
  const actions = (await trail(customer.id)).filter(row => row.action === "ai_batch_item");
  assert.deepEqual(actions.map(row => row.detail.kind),["customers.create","crm.followup","quotations.create"]);
  for (const row of actions) {
    assert.equal(row.actor_user_id,userId);
    assert.match(presentAuditLog(row).summary,/验证员.*AI 助手/);
    assert.doesNotMatch(JSON.stringify(row.detail),/需要两件样品|91310000MA1K000001/);
  }
  pass("new customer, linked follow-up and draft quote post once with employee-attributed assistant audit");

  const codes = Array.from({length:11},(_,i) => "BATCH-" + String(i+1).padStart(2,"0"));
  const products = () => query("SELECT id,code,revision,model FROM products WHERE company_id=$1 AND code=ANY($2::text[]) ORDER BY code",codes);
  const edit = (code,model) => ({capability:"products.update",code,reason:"核对型号",fields:{model}});
  for (const updating of [false,true]) {
    const rows = codes.map(code => updating ? edit(code,"新版") : {capability:"products.create",code,fields:{name:"隔离商品"+code,unit:"个",model:"原版",taxRate:0.13}});
    const task = await preview(rows);
    assert.equal((await products()).length,updating ? 11 : 0);
    const first = await confirm(task.id);
    assert.deepEqual([first.replayed,first.batch.revision,first.batch.status,first.batch.completed],[false,2,"partial",10]);
    assert.equal(first.batch.rows.filter(r => r.receipt).length,10);
    const beforeReplay = await products();
    assert.deepEqual(beforeReplay.map(r => r.code),codes.slice(0,updating ? 11 : 10));
    assert.deepEqual(beforeReplay.map(r => r.model),beforeReplay.map((_,i) => updating && i<10 ? "新版" : "原版"));
    assert.equal((await confirm(task.id,1)).replayed,true);
    assert.deepEqual(await products(),beforeReplay);
    const second = await confirm(task.id,2);
    assert.deepEqual([second.replayed,second.batch.status,second.batch.completed],[false,"done",11]);
    assert.equal((await confirm(task.id,2)).replayed,true);
    const saved = await products();
    assert.deepEqual(saved.map(r => r.code),codes);
    assert.ok(saved.every(row => row.revision === (updating ? 2 : 1) && row.model === (updating ? "新版" : "原版")));
    const entries = (await trail(task.id)).filter(row => row.action === "ai_batch_item");
    assert.deepEqual(entries.map(row => row.detail.step),codes.map((_,i) => i+1));
    assert.deepEqual(entries.map(row => row.detail.batch),[1,1,1,1,1,1,1,1,1,1,2]);
    const records = await query(`SELECT actor_user_id,entity_id FROM audit_logs WHERE company_id=$1 AND entity_type='product'
      AND action=$2 AND detail_json::jsonb->>'requestId'=ANY($3::text[]) ORDER BY id`,
      updating ? "update" : "create",entries.map(row => row.detail.requestId));
    assert.deepEqual(records.map(r => [r.actor_user_id,Number(r.entity_id)]),saved.map(r => [userId,r.id]));
  }
  pass("eleven product creates and updates each advance by 10 then 1, with replay-safe revisions and correlated audit");

  // Change row two through the normal product route after preview. Row one must roll back with its audit.
  const stale = await preview([edit(codes[0],"撤销首项"),edit(codes[1],"冲突项")]);
  const [,changed] = await products();
  await expect(await productsApi.PATCH(request("products",{entity:"product",id:changed.id,revision:changed.revision,
    model:"并发手工修改",reason:"模拟另一窗口保存"},"PATCH")));
  const manual = await products();
  assert.equal(manual[1].model,"并发手工修改");
  await confirm(stale.id,1,409);
  assert.deepEqual(await products(),manual);
  assert.equal((await history(stale.id)).result.batch.completed,0);
  const conflictLog = await trail(stale.id);
  assert.ok(conflictLog.some(row => row.action === "ai_batch_failed" && row.detail.step === 2));
  assert.ok(!conflictLog.some(row => row.action === "ai_batch_item"));
  pass("conflicting manual edit rolls back the entire active chunk and its success records");

  const [department] = await query("INSERT INTO company_departments(company_id,code,name) VALUES ($1,'BATCH','批量验证组') RETURNING id");
  const permissions = ["company.read","products.read","products.write"];
  const [role] = await query(`INSERT INTO company_custom_roles(company_id,department_id,job_title,permissions_json)
    VALUES ($1,$2,'资料岗',$3::jsonb) RETURNING id`,department.id,JSON.stringify(permissions));
  const setPolicy = grants => query("UPDATE company_members SET role='operator',access_policy=$3::jsonb WHERE company_id=$1 AND user_id=$2",
    userId,JSON.stringify({template:"custom",customRoleId:role.id,permissions:grants}));
  try {
    const sales = ["company.read","orders.read","orders.write","quotations.read","products.read","crm.read","customers.read","customers.write"];
    await setPolicy(sales);
    const quote = await preview([{capability:"quotations.create",query:customerName,fields:{businessDate:"2026-01-02",
      validUntil:"2027-01-02",taxRate:"0.13",lines:[{product:"A102",quantity:"3",unitPrice:"12.30"}]}}]);
    const saleReceipt = await confirm(quote.id);
    assert.equal(saleReceipt.batch.completed,1);
    const quoteAudit = (await trail(quote.id)).find(row=>row.action==="ai_batch_item");
    assert.equal(quoteAudit.actor_user_id,userId);
    assert.match(presentAuditLog(quoteAudit).summary,/验证员.*AI 助手.*创建报价草稿.*报价单号/);
    const refused = (await batch(createPreview([edit(codes[0],"不准改动")]))).task;
    assert.equal(refused.status,"failed");
    assert.ok((await trail(refused.id)).some(row=>row.detail.denied===true));
    assert.deepEqual(await products(),manual);
    pass("sales policy creates an employee-attributed quotation but denies master-data changes");

    const buyers = await query("SELECT id FROM customers WHERE company_id=$1 AND code='HD' AND status='active'");
    assert.equal(buyers.length,1);
    const salesOrder = customerOrderNumber => ({ capability:"orders.create",query:"HD",
      fields:{ businessDate:"2026-01-02",customerOrderNumber,taxRate:"0.13",
        lines:[{product:"A102",quantity:"2",unitPrice:"11.30"}] } });
    const savedOrders = () => query(`SELECT id,customer_order_number FROM orders WHERE company_id=$1
      AND customer_order_number IN ('LAB-O-1','LAB-O-2','LAB-O-3') ORDER BY id`);
    const orderEffects = () => query(`SELECT
      (SELECT count(*) FROM order_create_requests WHERE company_id=$1) receipts,
      (SELECT count(*) FROM order_items WHERE company_id=$1) items,
      (SELECT count(*) FROM audit_logs WHERE company_id=$1 AND entity_type='order' AND action='create') audits`);
    const originalEffects = await orderEffects();
    // Both previews precede the first commit. That commit makes the second row of the other preview stale.
    const single = await preview([salesOrder("LAB-O-1")]);
    const conflicting = await preview([salesOrder("LAB-O-2"),salesOrder("LAB-O-1")]);
    assert.deepEqual(await savedOrders(),[]);
    assert.deepEqual(await orderEffects(),originalEffects);
    const results = await Promise.all([confirm(single.id),confirm(single.id)]);
    assert.equal(results.filter(result=>!result.replayed).length,1);
    assert.ok(results.every(result=>result.batch.status==="done" && result.batch.completed===1));
    const saved = await savedOrders();
    assert.deepEqual(saved.map(row=>row.customer_order_number),["LAB-O-1"]);
    const orderSteps = (await trail(single.id)).filter(row=>row.action==="ai_batch_item");
    assert.equal(orderSteps.length,1);
    assert.deepEqual([orderSteps[0].actor_user_id,orderSteps[0].detail.kind],[userId,"orders.create"]);
    const lines = await query(`SELECT o.customer_id,o.status,o.order_date::text AS date,o.amount_excluding_tax,o.tax_amount,o.amount_including_tax,
      i.product_code,i.quantity,i.unit_price,i.amount_including_tax AS line_gross,
      a.actor_user_id,r.actor_user_id AS receipt_actor,r.request_id,a.detail_json::jsonb AS detail
      FROM orders o JOIN order_items i ON i.company_id=o.company_id AND i.order_id=o.id
      JOIN order_create_requests r ON r.company_id=o.company_id AND r.order_id=o.id
      JOIN audit_logs a ON a.company_id=o.company_id AND a.entity_type='order' AND a.entity_id=o.id::text AND a.action='create'
      WHERE o.company_id=$1 AND o.id=$2`,saved[0].id);
    assert.equal(lines.length,1);
    const line = lines[0];
    assert.deepEqual([line.customer_id,line.status,line.date,line.product_code],[buyers[0].id,"stored","2026-01-02","A102"]);
    assert.deepEqual([line.quantity,line.unit_price,line.line_gross,line.amount_excluding_tax,line.tax_amount,line.amount_including_tax].map(Number),
      [2,11.3,22.6,20,2.6,22.6]);
    assert.deepEqual([line.actor_user_id,line.receipt_actor,line.detail.source,line.detail.requestId,line.request_id],
      [userId,userId,"ai_assistant",orderSteps[0].detail.requestId,orderSteps[0].detail.requestId]);
    const committedEffects = await orderEffects();
    for (const key of ["receipts","items","audits"]) assert.equal(Number(committedEffects[0][key]),Number(originalEffects[0][key])+1);
    pass("a sales order preview writes nothing, concurrent confirmations create one reconciled order and employee audit");

    await confirm(conflicting.id,1,409);
    assert.deepEqual(await savedOrders(),saved);
    assert.deepEqual(await orderEffects(),committedEffects);
    assert.equal((await history(conflicting.id)).result.batch.completed,0);
    const failedOrders = await trail(conflicting.id);
    assert.ok(failedOrders.some(row=>row.action==="ai_batch_failed" && row.detail.step===2));
    assert.ok(!failedOrders.some(row=>row.action==="ai_batch_item"));
    const revokedOrder = await preview([salesOrder("LAB-O-3")]);
    await setPolicy(sales.filter(p=>p!=="orders.write"));
    await confirm(revokedOrder.id,1,403);
    assert.deepEqual(await savedOrders(),saved);
    assert.deepEqual(await orderEffects(),committedEffects);
    pass("a second-row duplicate rolls back orders, lines, audit and receipts together; revoked sales access cannot commit");

    await setPolicy(permissions);
    const changes = [edit(codes[0],"无权保存")];
    const allowed = await preview(changes);
    const reduced = permissions.slice(0,2);
    await query("UPDATE company_custom_roles SET permissions_json=$3::jsonb,revision=revision+1 WHERE company_id=$1 AND id=$2",role.id,JSON.stringify(reduced));
    await setPolicy(reduced);
    await confirm(allowed.id,1,403);
    const restricted = await history(allowed.id);
    assert.equal(restricted.status,"failed");
    assert.ok(!restricted.result.batch);
    assert.doesNotMatch(JSON.stringify(restricted),/无权保存/);
    const denied = (await batch(createPreview(changes))).task;
    assert.equal(denied.status,"failed");
    assert.ok(!denied.result.batch);
    assert.deepEqual(await products(),manual);
    assert.ok((await trail(allowed.id)).some(row => row.action === "ai_batch_failed"));
  } finally {
    await query("UPDATE company_members SET role='owner',access_policy=NULL WHERE company_id=$1 AND user_id=$2",userId);
  }
  pass("revoked custom role cannot preview, post or recover previously authorized product changes");

  const cancelled = await preview([edit(codes[0],"用户放弃")]);
  const stopped = await batch({action:"cancel",taskId:cancelled.id,revision:1});
  assert.equal(stopped.batch.status,"cancelled");
  assert.equal((await confirm(cancelled.id,2)).replayed,true);
  assert.deepEqual(await products(),manual);
  const updates = await query("SELECT * FROM audit_logs WHERE company_id=$1 AND entity_type='product' AND action='update' AND entity_id=$2 ORDER BY id",String(manual[0].id));
  assert.ok(updates.some(row=>/验证员.*AI 助手.*BATCH-01.*原版 → 新版/.test(presentAuditLog(row).summary)));
  pass("cancelled batch remains closed, employee audit identifies product and field change");

  const modulePost = async body => expect(await modulesApi.POST(request("custom-modules",body)));
  const definition = {name:"批量质检",group:"production",access:"team",mode:"stat",fields:[
    {key:"qty",label:"数量",type:"number",required:true},{key:"price",label:"单价",type:"number",required:true},
  ],calculation:{left:"qty",op:"multiply",right:"price"}};
  const stat = await modulePost({action:"create",definition});
  const payable = await modulePost({action:"create",definition:{...definition,name:"质检应付",mode:"payable",group:"finance"}});
  const catalog = await expect(await batchApi.GET(request("assistant/batch?companyId="+companyId,null,"GET")));
  for (const definitionEntry of [stat,payable]) {
    const found = catalog.modules.find(m => m.moduleId === definitionEntry.id);
    assert.equal(found.revision,1);
    assert.deepEqual(found.fields.map(f => f.key),["qty","price"]);
  }
  const entry = {capability:"modules.add",moduleId:stat.id,revision:1,businessDate:"2026-01-02",values:{qty:"2.5",price:"1.002"}};
  const records = await preview([entry,{...entry,moduleId:payable.id,partyName:"模拟往来方",dueDate:"2026-01-31"}]);
  assert.match(records.result.batch.rows[1].summary,/待审核/);
  const savedRecords = () => query(`SELECT r.id,r.mode,r.status,r.amount::text AS amount,r.created_by_user_id,r.approved_by_user_id,r.values_json,b.id AS bill_id
    FROM custom_module_records r LEFT JOIN settlement_bills b ON b.company_id=r.company_id AND b.module_record_id=r.id
    WHERE r.company_id=$1 AND r.module_id IN ($2,$3) ORDER BY r.id`,stat.id,payable.id);
  assert.equal((await savedRecords()).length,0);
  const completed = await confirm(records.id);
  assert.equal(completed.batch.completed,2);
  assert.equal((await confirm(records.id)).replayed,true);
  const saved = await savedRecords();
  assert.deepEqual(saved.map(r => [r.mode,r.status,r.amount,r.created_by_user_id,r.approved_by_user_id,r.bill_id]),
    [["stat","recorded","2.5050",userId,null,null],["payable","pending","2.5100",userId,null,null]]);
  assert.ok(saved.every(r => typeof r.values_json.__zhixuProtectedV1 === "string"));
  const step = moduleId => ({dataset:"modules",moduleId,from:"2026-01-01",to:"2026-01-31"});
  const summary = await executeAiWorkflow(db,scope,{steps:[step(stat.id),step(payable.id)]});
  assert.deepEqual(summary.cards.map(c => c.rows.map(row => [row.count,row.sum_amount])),[[["1","2.5050"]],[]]);
  assert.doesNotMatch(JSON.stringify(summary),/模拟往来方/);
  const pending = await preview([entry]);
  await modulePost({action:"update",moduleId:stat.id,revision:1,definition:{...definition,name:"质检新规则"}});
  await confirm(pending.id,1,409);
  assert.ok(!(await history(records.id)).result.batch);
  assert.deepEqual(await savedRecords(),saved);
  pass("live custom forms enforce revision, sealed fields, exact totals, pending approval and history restrictions");
}
