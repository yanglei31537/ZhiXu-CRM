import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
const { parseCommand } = await import("../lib/growth-automation-input.ts");
const { triggerKinds, triggers } = await import("../lib/growth-automation-types.ts");
const { businessToday } = await import("../lib/business-date.ts");

const config = { action: "task", assignment: "source", days: 1, assigneeId: 4, dueDays: 0,
  escalationDays: 2, supervisorId: null };
test("automation has a closed trigger and action vocabulary with strict bounds", () => {
  for (const kind of triggerKinds) {
    const body = { op: "save", companyId: 1, revision: 0, kind, config: { ...config, days: triggers[kind].minimum } };
    assert.deepEqual(parseCommand(body).input, { kind, ...body.config });
    for (const patch of [{ days: triggers[kind].minimum - 1 }, { days: 3651 }, { dueDays: -1 },
      { assignment: "anyone" }, { assigneeId: true }, { action: "send" }, { action: "won" }, { filter: "x" },
      { action: "escalate" }, { action: "escalate", supervisorId: 4 }, { escalationDays: 0 }]) {
      assert.throws(() => parseCommand({ ...body, config: { ...body.config, ...patch } }), e => e.status === 400);
    }
    assert.throws(() => parseCommand({ ...body, revision: "1" }));
    assert.throws(() => parseCommand({ ...body, kind: "unknown" }));
    assert.throws(() => parseCommand({ ...body, enabled: true }));
  }
});
test("automation authority follows the current business permissions", async () => {
  const { visibleKinds } = await import("../lib/growth-automation-query.ts");
  assert.deepEqual(visibleKinds(["finance.read"]), ["bill_late"]);
  assert.deepEqual(visibleKinds(["orders.read"]), ["order_waiting"]);
  assert.deepEqual(visibleKinds(["customers.read", "email.read"]), []);
  assert.ok(!visibleKinds(["customers.read", "crm.read", "email.read"]).includes("mail_unread"));
  assert.ok(visibleKinds(["customers.read", "crm.read", "email.read"], 42).includes("mail_unread"));
});

// Explicit opt-in. Never let the normal test suite write to a configured application database.
test("automation routes, scheduler and CRM receipts on a disposable PostgreSQL database",
  { skip: process.env.ZHIXU_V2_FIXTURE !== "zx_automation2" }, async t => {
  const dbUrl = new URL(process.env.DATABASE_URL);
  assert.equal(dbUrl.hostname, "127.0.0.1");
  assert.equal(dbUrl.pathname, "/zx_automation2");
  const { ensureDatabase, getPostgresPool } = await import("../db/runtime.ts");
  const db = await ensureDatabase();
  const pool = getPostgresPool();
  t.after(() => pool.end());
  const { createSession, getSessionCookieName } = await import("../lib/auth.ts");
  const { runAutomationTick } = await import("../lib/growth-automation.ts");
  const { GET, POST } = await import("../app/api/growth/automation/route.ts");
  const { PATCH } = await import("../app/api/crm/route.ts");
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  const today = businessToday();
  const date = offset => new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10);
  const insert = async (sql, values) => (await pool.query(sql + " RETURNING id", values)).rows[0].id;
  const company = async key => insert("INSERT INTO companies(name,tax_number) VALUES($1,$1)", [key + suffix]);
  const cid = await company("AUTOTEST");
  const other = await company("AUTOTEST2");
  const member = async (role, companyId = cid) => {
    const id = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES($1,$1,0)", [role + companyId + suffix.toLowerCase()]);
    await pool.query("INSERT INTO company_members(user_id,company_id,role) VALUES($1,$2,$3)", [id, companyId, role]);
    const session = await createSession(db, new Request("http://127.0.0.1/"), id, false);
    return { id, cookie: getSessionCookieName() + "=" + session.token };
  };
  const owner = await member("owner"), supervisor = await member("admin"), staff = await member("operator");
  const viewer = await member("viewer"), finance = await member("finance"), stranger = await member("owner", other);
  const group = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,$2,$2)", [cid, suffix]);
  const customer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES($1,$2,$3,$3)", [cid, group, suffix]);
  const opportunity = async (title, due) => insert(`INSERT INTO crm_opportunities(company_id,customer_id,owner_user_id,
    created_by_user_id,title,next_follow_up_date) VALUES($1,$2,$3,$3,$4,$5)`, [cid, customer, staff.id, title, due]);
  const opp = await opportunity("跟进测试", date(-4));
  await opportunity("今天还未到期", today);
  const order = await insert(`INSERT INTO orders(company_id,customer_group_id,customer_id,order_number,order_date,
    amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status) VALUES ($1,$2,$3,$4,$5,100,0,100,0,'stored')`,
    [cid, group, customer, "ord" + suffix, date(-100)]);
  const product = await insert(`INSERT INTO products(company_id,code,name,unit) VALUES ($1,$2,$2,'件')`, [cid, suffix]);
  await pool.query(`INSERT INTO order_items(company_id,order_id,product_id,product_name,product_code,line_number,quantity,unit,
    unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    VALUES ($1,$2,$3,$4,$4,1,3,'件',20,60,0,60,0),($1,$2,$3,$4,$4,2,2,'件',20,40,0,40,0)`, [cid, order, product, suffix]);
  const wh = await insert("INSERT INTO warehouses(company_id,code,name) VALUES($1,$2,$2)", [cid, suffix]);
  const balance = await insert(`INSERT INTO inventory_balances(company_id,product_id,warehouse_id,quantity_on_hand)
    VALUES($1,$2,$3,4)`, [cid, product, wh]);
  const quotation = async converted => insert(`INSERT INTO sales_quotations(company_id,customer_group_id,customer_id,opportunity_id,
    quote_number,quote_date,valid_until,tax_rate,created_by_user_id,approved_by_user_id,approved_at,status,converted_order_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,0,$8,$8,now()-interval '5 days',$9,$10)`, [cid, group, customer, opp, randomUUID(),
    date(-10), date(2), staff.id, converted ? "converted" : "approved", converted ? order : null]);
  await quotation(true);
  const quote = await quotation(false);
  const bill = await insert(`INSERT INTO settlement_bills(company_id,bill_number,direction,source_type,order_id,source_number,
    party_name,business_date,due_date,amount,created_by_user_id)
    VALUES($1,$2,'receivable','sales_order',$3,$2,$2,$4,$5,100,$6)`, [cid, suffix, order, date(-100), date(-2), owner.id]);
  const account = await insert(`INSERT INTO cash_accounts(company_id,code,name,account_type,created_by_user_id)
    VALUES($1,$2,$2,'cash',$3)`, [cid, suffix, owner.id]);
  const pay = amount => pool.query(`INSERT INTO settlement_payments(company_id,bill_id,account_id,event_type,amount,business_date,created_by_user_id)
    VALUES($1,$2,$3,'payment',$4,$5,$6)`, [cid, bill, account, amount, today, owner.id]);
  await pay("67.09");
  const contact = await insert(`INSERT INTO crm_contacts(company_id,customer_id,owner_user_id,created_by_user_id,name)
    VALUES($1,$2,$3,$3,$4)`, [cid, customer, staff.id, suffix]);
  const mail = await insert(`INSERT INTO crm_activities(company_id,customer_id,owner_user_id,created_by_user_id,subject,kind,occurred_date,completed_at)
    VALUES($1,$2,$3,$3,'来信登记','email',$4,now())`, [cid, customer, staff.id, date(-3)]);
  await insert(`INSERT INTO customer_inbox_messages(company_id,customer_id,contact_id,activity_id,mailbox_hash,uid_validity,uid,
    from_email,received_at,body_text) VALUES($1,$2,$3,$4,'mail','1',1,'example@example.invalid',now()-interval '3 days','private-text')`,
    [cid, customer, contact, mail]);
  await insert(`INSERT INTO crm_activities(company_id,customer_id,owner_user_id,created_by_user_id,subject,kind,occurred_date,due_date,task_status)
    VALUES($1,$2,$3,$3,'处理','task',$4,$4,'open')`, [cid, customer, staff.id, date(-3)]);
  const base = "http://localhost:3147";
  const path = base + "/api/growth/automation";
  async function send(handler, who, query, body, status = 200) {
    const response = await handler(new Request((handler === PATCH ? base + "/api/crm" : path) + query, {
      method: handler === GET ? "GET" : handler === PATCH ? "PATCH" : "POST",
      headers: { cookie: who.cookie, origin: base, "content-type": "application/json" },
      body: body ? JSON.stringify({ companyId: cid, ...body }) : undefined,
    }));
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return data;
  }
  const get = (who = owner, filter = "", status) => send(GET, who, "?companyId=" + cid + filter, null, status);
  const post = (body, who = owner, status) => send(POST, who, "", body, status);

  await t.test("ten signal kinds, account boundaries and changing evidence", async () => {
    const dashboard = await get();
    assert.deepEqual(dashboard.items.map(i => i.kind).sort(), [...triggerKinds].sort());
    assert.equal(dashboard.items.find(i => i.kind === "bill_late").reason, "逾期 2 天，尚欠 32.91 元");
    assert.ok(!JSON.stringify(dashboard).includes("private-text"));
    assert.deepEqual((await get(finance)).items.map(i => i.kind).sort(), ["bill_late", "customer_idle", "order_waiting"]);
    assert.ok(!(await get(staff)).items.some(i => ["bill_late", "mail_unread"].includes(i.kind)));
    assert.deepEqual((await get(staff)).members, []);
    await get(stranger, "", 403);
    await get(staff, "&kind=bill_late", 403);
    await pool.query("UPDATE inventory_balances SET quantity_on_hand=5 WHERE id=$1", [balance]);
    const fulfillment = await import("../app/api/sales-fulfillment/route.ts");
    const line = (await pool.query("SELECT id FROM order_items WHERE order_id=$1 AND line_number=1", [order])).rows[0];
    const reservation = await fulfillment.POST(new Request(base + "/api/sales-fulfillment", {
      method: "POST", headers: { cookie: owner.cookie, origin: base, "content-type": "application/json" },
      body: JSON.stringify({ companyId: cid, id: order, revision: 1, action: "reserve_stock", warehouseId: wh,
        requestId: randomUUID(), reason: "核实本单预占", lines: [{ orderItemId: line.id, quantity: "2" }] }),
    }));
    assert.ok(reservation.ok, await reservation.text());
    assert.equal((await pool.query("SELECT quantity_reserved FROM inventory_balances WHERE id=$1", [balance])).rows[0].quantity_reserved, 2);
    await pay("32.91");
    await pool.query("UPDATE customer_inbox_messages SET read_at=now(),read_by_user_id=$1 WHERE company_id=$2", [owner.id, cid]);
    await pool.query(`INSERT INTO crm_activities(company_id,customer_id,opportunity_id,owner_user_id,created_by_user_id,subject,kind,occurred_date,completed_at)
      VALUES($1,$2,$3,$4,$4,'回访','call',$5,now())`, [cid, customer, opp, staff.id, today]);
    assert.ok(!(await get()).items.some(i => ["bill_late", "stock_short", "mail_unread", "quote_silent"].includes(i.kind)));
  });
  const kind = "followup_late";
  const rule = { op: "save", revision: 0, kind, config: { ...config, assigneeId: owner.id, action: "escalate", supervisorId: supervisor.id } };
  await t.test("manager-only dry run, recipient policy and revision guard", async () => {
    await post(rule, staff, 403);
    await post({ ...rule, config: { ...rule.config, assigneeId: stranger.id } }, owner, 409);
    const dry = await post({ ...rule, op: "preview" });
    assert.equal(dry.items.length, 1);
    assert.equal(dry.items[0].id, opp);
    assert.equal(dry.items[0].escalate, false);
    assert.deepEqual((await get()).rules, []);
    await post(rule);
    await post(rule, owner, 409);
    assert.equal((await get()).rules[0].enabled, false);
    await post({ op: "toggle", kind, revision: 1, enabled: true });
  });
  const tasks = async () => (await pool.query(`SELECT a.id,a.owner_user_id,a.task_status,a.due_date,e.escalation,
    (SELECT count(*)::integer FROM crm_record_versions v WHERE v.company_id=a.company_id AND v.entity_type='activity' AND v.entity_id=a.id) versions
    FROM growth_automation_tasks e JOIN crm_activities a ON a.id=e.activity_id AND a.company_id=e.company_id
    WHERE e.company_id=$1 AND e.kind=$2 ORDER BY a.id`, [cid, kind])).rows;
  await t.test("concurrent timers, no duplicate after new revision, escalation once, no feedback loop", async () => {
    assert.equal((await tasks()).length, 0);
    const runs = await Promise.all([runAutomationTick(db), runAutomationTick(db)]);
    assert.equal(runs.reduce((n, r) => n + r.created, 0), 1, JSON.stringify((await get()).runs));
    const [initial] = await tasks();
    assert.equal(initial.owner_user_id, staff.id);
    assert.equal(initial.due_date, today);
    assert.equal(initial.versions, 1);
    assert.equal((await get(staff, "&taskId=" + initial.id)).items[0].id, opp);
    const run = { op: "run", kind, revision: 2 };
    assert.equal((await post(run)).created, 0);
    await pool.query("UPDATE crm_opportunities SET next_follow_up_date=$1 WHERE id=$2", [date(-3), opp]);
    assert.equal((await post(run)).created, 0, "moving an overdue date cannot duplicate an open task");
    await pool.query("UPDATE crm_opportunities SET next_follow_up_date=$1 WHERE id=$2", [date(-4), opp]);
    // Existing CRM entry point changes the due date to simulate an overdue task.
    await send(PATCH, owner, "", { action: "update", entity: "activity", id: initial.id, revision: 1, reason: "试验逾期",
      dueDate: date(-2), requestId: randomUUID() });
    assert.equal((await get(owner, "&kind=task_late")).items.length, 1);
    assert.equal((await post(run)).escalated, 1);
    assert.equal((await post(run)).created, 0);
    const [, escalation] = await tasks();
    assert.equal(escalation.owner_user_id, supervisor.id);
    assert.equal((await get(supervisor, "&taskId=" + escalation.id)).items[0].id, opp);
    await send(PATCH, staff, "", { action: "complete", entity: "activity", id: initial.id, revision: 2,
      reason: "已核实进度", completionNote: "已处理", requestId: randomUUID() });
    await post({ op: "toggle", kind, revision: 2, enabled: false });
    await post({ op: "toggle", kind, revision: 3, enabled: true });
    assert.equal((await post({ ...run, revision: 4 })).created, 0);
    assert.equal((await tasks()).length, 2);
    assert.equal((await pool.query("SELECT stage FROM crm_opportunities WHERE id=$1", [opp])).rows[0].stage, "new");
  });
  await t.test("self-assignment rechecks the source and shares the automatic deduplication key", async () => {
    const body = { op: "claim", kind: "quote_expiring", date: date(2), sourceId: quote };
    await post(body, viewer, 403);
    await post({ ...body, date: today }, staff, 409);
    const [a, b] = await Promise.all([post(body, staff), post(body, staff)]);
    assert.equal(a.taskId, b.taskId);
    assert.equal(a.created + b.created, 1);
    await pool.query("UPDATE sales_quotations SET status='cancelled' WHERE id=$1", [quote]);
    await post(body, staff, 409);
    assert.equal((await get(staff, "&taskId=" + a.taskId)).items[0].id, quote);
    await get(finance, "&taskId=" + a.taskId, 403);
  });
  await t.test("a new business date is actionable, but a demoted creator cannot run the rule", async () => {
    await pool.query("UPDATE crm_opportunities SET next_follow_up_date=$1 WHERE id=$2", [date(-2), opp]);
    const dry = await post({ ...rule, revision: 4, op: "preview" });
    assert.equal(dry.items.length, 1);
    await post({ op: "toggle", kind, revision: 4, enabled: false });
    await post({ op: "toggle", kind, revision: 5, enabled: true });
    await pool.query("UPDATE company_members SET role='viewer' WHERE company_id=$1 AND user_id=$2", [cid, owner.id]);
    const result = await runAutomationTick(db);
    assert.equal(result.failed, 1);
    assert.equal((await tasks()).length, 2);
    const data = await get(supervisor);
    assert.equal(data.rules[0].enabled, false);
    assert.ok(data.runs[0].failed);
    assert.equal(data.runs[0].created, 0);
  });
  await t.test("a failed second receipt rolls back both CRM activities, versions and receipts", async () => {
    const { changeAutomation } = await import("../lib/growth-automation.ts");
    await opportunity("第二个跟进", date(-3));
    const current = (await get(supervisor)).rules[0];
    await post({ ...rule, revision: current.revision, config: { ...config, assigneeId: staff.id } }, supervisor);
    await post({ op: "toggle", kind, revision: current.revision + 1, enabled: true }, supervisor);
    const counts = async () => Promise.all(["crm_activities", "crm_record_versions", "crm_mutation_requests",
      "growth_automation_tasks"].map(async table =>
      (await pool.query(`SELECT count(*) FROM ${table} WHERE company_id=$1`, [cid])).rows[0].count));
    const before = await counts();
    let attempts = 0;
    // Simulate a storage fault after the second real CRM mutation, before the
    // second receipt. All table and audit writes still use the live test tx.
    const interrupted = { transaction: run => db.transaction(tx => run(new Proxy(tx, {
      get(target, key) {
        if (key !== "prepare") return Reflect.get(target, key);
        return sql => {
          if (sql.startsWith("INSERT INTO growth_automation_tasks") && ++attempts === 2)
            throw new Error("simulated receipt failure");
          return tx.prepare(sql);
        };
      },
    }))) };
    const result = await changeAutomation(interrupted, supervisor.id,
      parseCommand({ op: "run", kind, companyId: cid, revision: current.revision + 2 }));
    assert.equal(attempts, 2);
    assert.equal(result.failed, true);
    assert.deepEqual(await counts(), before);
    assert.equal((await get(supervisor)).rules[0].enabled, false);
  });
});
