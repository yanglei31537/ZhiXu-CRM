import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const { weightStage, sumMoney, summarizeOpen } = await import("../lib/forecast.ts");
const { parseForecastQuery } = await import("../lib/forecast-service.ts");

test("forecast rounds exact per-stage amounts, keeps zero and unavailable distinct", () => {
  assert.deepEqual(weightStage("10.00", 1, 4), { rate: null, weighted: null });
  assert.deepEqual(weightStage("10.00", 0, 5), { rate: "0.00%", weighted: "0.00" });
  assert.deepEqual(weightStage("0.01", 3, 6), { rate: "50.00%", weighted: "0.01" });
  assert.deepEqual(weightStage("100.00", 2, 6), { rate: "33.33%", weighted: "33.33" });
  assert.equal(weightStage("999999999999999999.99", 3, 5).weighted, "599999999999999999.99");
  assert.equal(sumMoney(["-101.20", "100", "0.01"]), "-1.19");
  assert.equal(summarizeOpen([{ open: { count: 1, amount: "38.00", weighted: null } }]).weighted, null);
  assert.throws(() => weightStage("1.00", 6, 5));
});

test("forecast rejects duplicates, arbitrary query fields, invalid months and unbounded pages", () => {
  const parse = raw => parseForecastQuery(new URLSearchParams("companyId=3&" + raw));
  assert.equal(parse("owner=unclaimed&month=unknown&new=3").pages.new, 3);
  assert.equal(parse("month=2028-02&opportunityId=9").opportunityId, 9);
  for (const bad of ["companyId=5", "owner=0", "owner=0x1", "opportunityId=2147483648", "month=2026-00", "month=1899-01",
    "month=2026-13", "month=2026-11-03", "q=%00", "new=1000001", "lost=-1", "won=1&won=2", "finance=true"]) {
    assert.throws(() => parse(bad), error => error.status === 400);
  }
});

// Integration is opt-in. Use a dedicated disposable local PostgreSQL database only.
// Entries use unique synthetic company IDs on every run and never modify existing companies.
test("forecast routes, quote conversions, net collections, history and owner boundaries",
  { skip: process.env.ZHIXU_FORECAST_TEST !== "1" }, async t => {
  const target = new URL(process.env.DATABASE_URL);
  assert.equal(target.hostname, "127.0.0.1");
  assert.match(target.pathname, /^\/(?:zx_forecast2|zhixu_forecast_test(?:_\d+)?)$/);
  assert.equal(target.search, "");
  const { ensureDatabase, getPostgresPool } = await import("../db/runtime.ts");
  const db = await ensureDatabase(), pool = getPostgresPool();
  t.after(() => pool.end());
  assert.equal((await pool.query("SELECT current_database() AS db")).rows[0].db, target.pathname.slice(1));
  const { createSession, getSessionCookieName } = await import("../lib/auth.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const crm = await import("../app/api/crm/route.ts");
  const board = await import("../app/api/growth/forecast/route.ts");
  const quotations = await import("../app/api/quotations/route.ts");
  const settlements = await import("../app/api/settlements/route.ts");
  const inventory = await import("../app/api/inventory/route.ts");
  const fulfillment = await import("../app/api/sales-fulfillment/route.ts");
  const returns = await import("../app/api/returns/route.ts");

  const today = businessToday(), origin = "http://127.0.0.1";
  const uid = () => randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase();
  const one = async (sql, args = []) => (await pool.query(sql, args)).rows[0];
  const insertId = async (sql, args = []) => (await one(sql + " RETURNING id", args)).id;
  const company = () => insertId("INSERT INTO companies(name,tax_number) VALUES($1,$2)", ["模拟企业" + uid(), uid()]);
  const companyId = await company(), other = await company();
  const account = async (role, policy = null) => {
    const id = await insertId("INSERT INTO users(username,display_name,must_change_password) VALUES ($1,$1,0)", ["forecast_" + uid()]);
    await pool.query("INSERT INTO company_members(company_id,user_id,role,access_policy) VALUES ($1,$2,$3,$4)", [companyId, id, role, policy]);
    const session = await createSession(db, new Request(origin), id, false);
    return { id, cookie: getSessionCookieName() + "=" + session.token };
  };
  const owner = await account("owner"), operator = await account("operator"), finance = await account("finance");
  const reader = await account("viewer", { template: "custom", customRoleId: 1, permissions: ["company.read", "customers.read", "crm.read"] });
  const group = await insertId("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'G','模拟集团')", [companyId]);
  const customerId = await insertId("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C','模拟客户')", [companyId, group]);
  const productId = await insertId("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'P','模拟商品','件')", [companyId]);
  const read = async (filters = {}, actor = owner, expected = 200) => {
    const query = new URLSearchParams({ companyId, ...filters });
    const response = await board.GET(new Request(origin + "/api/growth/forecast?" + query, { headers: { cookie: actor.cookie } }));
    const body = await response.json();
    assert.equal(response.status, expected, body.error);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return body;
  };
  const post = async (route, payload, actor = owner, expected) => {
    const method = route === crm && payload.action !== "create" ? "PATCH" : "POST";
    const response = await route[method](new Request(origin + "/api/" + (route === crm ? "crm" : "test"), {
      method, headers: { origin, cookie: actor.cookie, "content-type": "application/json" },
      body: JSON.stringify({ companyId, requestId: randomUUID(), ...payload }),
    }));
    const result = await response.json();
    assert.ok(expected ? response.status === expected : response.ok, payload.action + " " + response.status + " " + result.error);
    return result;
  };
  const create = async (expectedAmount, extra = {}) => (await post(crm, { action: "create", entity: "opportunity",
    title: "模拟商机", customerId, expectedAmount, expectedCloseDate: "2030-02-01", ...extra })).record;
  const step = (item, stage, extra = {}) => ({ entity: "opportunity", action: "progress", id: item.id, revision: item.revision,
    stage, reason: "测试阶段记录", ...extra });
  const lane = (data, stage) => data.lanes.find(item => item.stage === stage);

  await read({}, { cookie: "" }, 401);
  await read({}, finance, 403);
  await read({ companyId: other }, owner, 403);
  await read({ month: "2028-13" }, owner, 400);
  const first = await create("100.01");
  const small = (await post(crm, step(await create("10.02"), "proposal"))).record;
  const converted = await create("9999.99");
  await post(crm, step(small, "lost"), operator, 403);
  await post(crm, step(small, "lost", { lossCategory: "无效分类" }), owner, 400);
  await post(crm, step(small, "qualified", { lossCategory: "其他" }), owner, 400);
  assert.equal((await read()).sales.weighted, null);

  for (let i = 0; i < 5; i++) {
    let deal = await create("1.00", { expectedCloseDate: null, ownerUserId: operator.id });
    if (i === 0) {
      deal = (await post(crm, step(deal, "contacted"))).record;
      deal = (await post(crm, step(deal, "new"))).record;
    }
    const payload = step(deal, i < 3 ? "won" : "lost", {
      requestId: randomUUID(), reason: "原失单记录", ...(i === 4 ? { lossCategory: "其他" } : {}),
    });
    const closed = await post(crm, payload, operator);
    if (i === 4) {
      assert.equal((await post(crm, payload, operator)).replayed, true);
      await post(crm, { ...payload, requestId: randomUUID() }, operator, 409);
      await post(crm, step(closed.record, "new"), operator, 409);
      const changed = await post(crm, step(closed.record, "lost", { lossCategory: "竞品胜出", reason: "更新分类" }));
      assert.equal(changed.record.stageReason, "原失单记录");
      assert.equal(changed.versions[0].reason, "更新分类");
      assert.equal(changed.versions[1].snapshot.loss_category, "其他");
      const audit = await one("SELECT count(*)::int AS n FROM audit_logs WHERE company_id=$1 AND entity_id=$2 AND entity_type='crm_opportunity' AND action='progress'", [companyId, String(deal.id)]);
      assert.equal(audit.n, 2);
    }
  }
  const closed = await read({ month: "unknown", owner: operator.id });
  assert.equal(lane(closed, "won").count, 3);
  assert.deepEqual(closed.losses.map(item => item.category).sort(), ["未分类", "竞品胜出"].sort());
  assert.equal(lane(closed, "lost").cards[0].reason, "原失单记录");
  assert.deepEqual(lane(await read({ month: "2030-02" }), "new").history, { won: 3, total: 5, rate: "60.00%" });
  assert.equal(lane(await read(), "contacted").history.total, 1);
  assert.equal(lane(await read({ opportunityId: first.id }), "new").cards[0].stageDays, 0);

  const convert = async (quantity, unitPrice) => {
    let { quotation } = await post(quotations, { action: "create", customerId, opportunityId: converted.id,
      quoteDate: today, validUntil: today, taxRate: "0.13", lines: [{ productId, unit: "件", quantity, unitPrice }] });
    for (const action of ["submit", "approve", "convert"]) {
      quotation = (await post(quotations, { action, id: quotation.id, revision: quotation.revision, reason: "模拟转单",
        ...(action === "convert" ? { orderDate: today } : {}) })).quotation;
    }
    return quotation.convertedOrderId;
  };
  const orderId = await convert("5", "20.00");
  await convert("1", "12.34");
  const filtered = { month: "2030-02", owner: owner.id };
  const result = await read(filtered);
  assert.equal(lane(result, "new").cards.find(c => c.id === converted.id).orders.count, 2);
  assert.deepEqual(result.sales, { openCount: 2, openAmount: "110.03", weighted: "60.01", pendingCount: 1,
    pendingAmount: "10.02", orderCount: 2, orderAmount: "112.34", netPaid: "0.00" });
  const restricted = await read(filtered, reader);
  assert.ok(!("sales" in restricted) && restricted.lanes.every(item => !("open" in item) && item.cards.every(c => !("orders" in c))));
  assert.ok(!("netPaid" in (await read(filtered, operator)).sales));

  const accountId = (await post(settlements, { action: "create_account", code: "FC", name: "模拟账户", accountType: "cash" })).account.id;
  const orderRevision = async () => (await one("SELECT revision FROM orders WHERE id=$1", [orderId])).revision;
  const { bill } = await post(settlements, { action: "create_bill", sourceType: "sales_order", sourceId: orderId,
    expectedSourceRevision: await orderRevision(), businessDate: today, amount: "100.00" });
  const recordPayment = async (action, amount, paymentId) => post(settlements, { action, billId: bill.id,
    revision: (await one("SELECT revision FROM settlement_bills WHERE id=$1", [bill.id])).revision, businessDate: today,
    ...(action === "pay" ? {} : { reason: "模拟账款更正" }), ...(paymentId ? { paymentId } : { accountId, amount }) });
  await recordPayment("pay", "70");
  const second = await recordPayment("pay", "30");
  await recordPayment("reverse_payment", null, second.payment.id);
  assert.equal((await read(filtered)).sales.netPaid, "70.00");
  await recordPayment("pay", "30");

  const warehouseId = await insertId("INSERT INTO warehouses(company_id,code,name,shipping_warehouse,returns_warehouse) VALUES($1,'W','模拟库',1,1)", [companyId]);
  await post(inventory, { action: "adjust", warehouseId, productId, quantityDelta: "5", unitCost: "1", reason: "模拟库存调整", businessDate: today });
  const { shipment } = await post(fulfillment, { action: "ship", id: orderId, revision: await orderRevision(), warehouseId, businessDate: today,
    lines: [{ orderItemId: (await one("SELECT id FROM order_items WHERE order_id=$1", [orderId])).id, quantity: "5" }] });
  const sourceLineId = (await one("SELECT id FROM sales_shipment_lines WHERE shipment_id=$1", [shipment.id])).id;
  await post(returns, { action: "post", sourceType: "sales_shipment", sourceId: shipment.id, businessDate: today, reason: "模拟退回一件",
    lines: [{ sourceLineId, quantity: "1" }] });
  assert.equal((await read(filtered)).sales.netPaid, "100.00");
  const refund = await recordPayment("refund", "20");
  assert.deepEqual((await read(filtered)).sales, { ...result.sales, netPaid: "80.00" });
  await recordPayment("reverse_refund", null, refund.payment.id);
  assert.equal((await read(filtered)).sales.netPaid, "100.00");

  // Archived records, recycled opportunities and repeated progress events.
  const archived = await create("333");
  await post(crm, { action: "archive", entity: "opportunity", id: archived.id, revision: archived.revision, reason: "模拟归档" });
  assert.equal((await read({ opportunityId: archived.id })).sales.openCount, 0);
  const pooled = await create("18");
  await pool.query("INSERT INTO crm_pool_entries(company_id,opportunity_id) VALUES($1,$2)", [companyId, pooled.id]);
  assert.equal(lane(await read({ owner: "unclaimed" }), "new").cards[0].ownerUserId, null);
  const detail = await crm.GET(new Request(origin + "/api/crm?" + new URLSearchParams({ companyId, id: pooled.id, entity: "opportunity" }),
    { headers: { cookie: owner.cookie } }));
  assert.equal((await detail.json()).record.unclaimed, true);
  await post(crm, step(pooled, "won"), owner, 409);
  assert.equal((await read(filtered)).sales.openCount, 2);
  const historical = await insertId(`INSERT INTO crm_opportunities(company_id,owner_user_id,created_by_user_id,title,prospect_name,stage,revision)
    VALUES ($1,$2,$2,'旧商机','模拟线索','proposal',4)`, [companyId, owner.id]);
  await pool.query(`INSERT INTO crm_record_versions(company_id,entity_type,entity_id,revision,action,reason,snapshot_json,actor_user_id,created_at)
    SELECT $1,'opportunity',$2,v.n,'progress','模拟重访',jsonb_build_object('stage',v.stage),$3,
    (($4::date-v.days)+time '10:00') AT TIME ZONE 'Asia/Shanghai'
    FROM (VALUES(1,'proposal',12),(2,'new',7),(3,'proposal',4),(4,'proposal',1)) v(n,stage,days)`, [companyId, historical, owner.id, today]);
  assert.equal(lane(await read({ opportunityId: historical }), "proposal").cards[0].stageDays, 4);
  for (let i = 0; i < 7; i++) await create("1.00", { expectedCloseDate: "2030-03-31" });
  const page = await read({ month: "2030-03", new: 3 });
  assert.equal(lane(page, "new").page, 2);
  assert.equal(lane(page, "new").cards.length, 1);
  assert.equal(page.sales.openAmount, "7.00");
  assert.equal(page.sales.weighted, "4.20");
});
