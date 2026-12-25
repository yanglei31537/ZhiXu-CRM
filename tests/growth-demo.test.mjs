import "../scripts/validation-typescript-loader.mjs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

// This exercises first login, changes the disposable administrator's password and
// posts real sample documents. Only opt in on a fresh, dedicated test database.
test("local trial first run, rollback, concurrent creation and usable sample documents", {
  skip: process.env.ZHIXU_TEST_TRIAL !== "1", timeout: 60000,
}, async t => {
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname, "127.0.0.1");
  assert.ok(["/zx_trial_test", "/zx_trialdev_test"].includes(url.pathname));
  assert.equal(url.search, "");
  assert.equal(process.env.APP_ENV, "test");
  assert.equal(process.env.DEMO_MODE, "false");
  const { ensureDatabase, getPostgresPool } = await import("../db/runtime.ts");
  const pool = getPostgresPool();
  const saved = { ...process.env };
  t.after(async () => {
    await pool.end();
    for (const k of ["APP_ENV", "HOSTNAME", "ZHIXU_LOCAL_DESKTOP", "ZHIXU_LOCAL_TRIAL"]) {
      if (saved[k] == null) delete process.env[k]; else process.env[k] = saved[k];
    }
  });
  assert.equal((await pool.query("SELECT current_database() AS name")).rows[0].name, url.pathname.slice(1));
  const db = await ensureDatabase();
  const one = (sql, ...args) => db.prepare(sql).bind(...args).first();
  const count = async table => (await one(`SELECT count(*)::int AS n FROM ${table}`)).n;
  assert.equal(await count("companies"), 0);
  assert.equal(await count("users"), 1);
  const admin = await one(`SELECT id,display_name AS "displayName" FROM users WHERE global_role='platform_admin' AND must_change_password=1`);
  assert.ok(admin);
  const { createTrialCompany } = await import("../lib/growth-demo.ts");
  const { readRepeat } = await import("../lib/growth-repeat-service.ts");
  const { getForecast, parseForecastQuery } = await import("../lib/forecast-service.ts");
  const { previewOrderCheck } = await import("../lib/order-check-service.ts");
  const { permissionsForRole } = await import("../lib/auth.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const login = await import("../app/api/auth/login/route.ts");
  const change = await import("../app/api/auth/change-password/route.ts");
  const example = await import("../app/api/growth/example/route.ts");
  const quote = await import("../app/api/quotations/route.ts");
  const origin = "http://127.0.0.1:3185";
  let cookie = "";
  function request(path, body, from = origin) {
    return new Request(origin + "/api/" + path, { method: "POST",
      headers: { origin: from, cookie, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }
  const click = (body = { confirm: true }, from) => example.POST(request("growth/example", body, from));
  const trialFlags = { APP_ENV: "production", HOSTNAME: "127.0.0.1", ZHIXU_LOCAL_DESKTOP: "1", ZHIXU_LOCAL_TRIAL: "1" };
  for (const bad of [{ APP_ENV: "test" }, { HOSTNAME: "localhost" }, { ZHIXU_LOCAL_DESKTOP: "0" }, { ZHIXU_LOCAL_TRIAL: "0" }]) {
    Object.assign(process.env, trialFlags, bad);
    await assert.rejects(createTrialCompany(db, admin), { code: "trial_unavailable" });
  }
  Object.assign(process.env, trialFlags);
  const auth = await login.POST(request("auth/login", { username: process.env.INITIAL_ADMIN_USERNAME ?? "admin", password: process.env.INITIAL_ADMIN_PASSWORD }));
  assert.equal(auth.status, 200);
  cookie = auth.headers.get("set-cookie").split(";")[0];
  assert.equal((await click()).status, 403);
  await assert.rejects(createTrialCompany(db, admin), { code: "trial_admin_required" });
  const changed = await change.POST(request("auth/change-password", {
    currentPassword: process.env.INITIAL_ADMIN_PASSWORD, newPassword: randomUUID() + "Aa!7",
  }));
  assert.equal(changed.status, 200);
  cookie = changed.headers.get("set-cookie").split(";")[0];
  assert.equal((await changed.json()).trialAvailable, true);
  assert.equal((await click({ confirm: true }, "http://localhost:1234")).status, 403);
  assert.equal((await click({ confirm: true, companyId: 1 })).status, 400);
  assert.equal((await click({ confirm: false })).status, 400);
  assert.equal(await count("companies"), 0);

  // All intentional fault injection is transaction-local and rolls back.
  const rollback = new Error("rollback fixture");
  const probe = async fn => assert.rejects(db.transaction(async tx => { await fn(tx); throw rollback; }), error => error === rollback);
  for (const clause of ["status='disabled'", "global_role='user'", "must_change_password=1"]) await probe(async tx => {
    await tx.prepare(`UPDATE users SET ${clause} WHERE id=?`).bind(admin.id).run();
    await assert.rejects(createTrialCompany(tx, admin), { code: "trial_admin_required" });
  });
  await probe(async tx => {
    const c = await tx.prepare(`INSERT INTO companies(name,short_name,tax_number) VALUES('示例 · 星禾食品包材（虚构）','星禾包材（示例）','TRIALPACK00000001') RETURNING id`).first();
    await tx.prepare("INSERT INTO company_members(company_id,user_id,role) VALUES(?,?,'owner')").bind(c.id, admin.id).run();
    await assert.rejects(createTrialCompany(tx, admin), { code: "trial_company_exists" });
  });
  await assert.rejects(db.transaction(async tx => {
    await tx.prepare("ALTER TABLE service_cases ADD CONSTRAINT fail_trial_test CHECK (false)").run();
    await createTrialCompany(tx, admin);
  }), { code: "23514", constraint: "fail_trial_test" });
  for (const table of ["companies", "customers", "orders", "products", "purchase_orders", "inventory_movements", "sales_quotations"]) {
    assert.equal(await count(table), 0, table);
  }

  const responses = await Promise.all([click(), click(), click()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 200, 201]);
  const receipts = await Promise.all(responses.map(r => r.json()));
  const companyId = receipts[0].companyId;
  assert.ok(receipts.every(r => r.companyId === companyId));
  assert.equal(receipts.filter(r => r.created).length, 1);
  assert.equal(await count("users"), 1);
  assert.equal(await count("companies"), 1);
  assert.equal(await count("company_members"), 1);
  assert.equal(await count("customers"), 3);
  assert.equal(await count("products"), 3);
  assert.equal(await count("orders"), 3);
  assert.equal(await count("sales_shipments"), 3);
  assert.equal(await count("service_cases"), 1);
  assert.equal((await one("SELECT count(*) AS n FROM audit_logs WHERE action='trial_create' AND actor_user_id=?", admin.id)).n, 1);
  assert.equal((await one("SELECT count(*) AS n FROM crm_pool_entries WHERE owner_user_id IS NULL AND retired_at IS NULL")).n, 1);
  assert.equal((await one("SELECT count(*) AS n FROM crm_opportunities WHERE next_follow_up_date<?::date", businessToday())).n, 1);
  assert.equal((await one("SELECT count(*) AS n FROM customers WHERE name NOT LIKE '%示例%' OR coalesce(contact_phone,'')<>''")).n, 0);
  assert.equal((await one("SELECT sum(amount_including_tax)::text AS total FROM orders")).total, "20424.00");
  assert.equal((await one("SELECT sum(amount)::text AS total FROM settlement_bills WHERE direction='receivable'")).total, "20424.00");
  const { due } = await readRepeat(db, { companyId });
  assert.equal(due.length, 1);
  assert.equal(due[0].interval, 14);
  const { customerId, productId } = due[0];
  const permissions = permissionsForRole("owner");
  const check = await previewOrderCheck(db, companyId, { ...admin, permissions }, {
    companyId, action: "preview", customerId, amountIncludingTax: "14800", items: [{ productId, unit: "千克", quantity: 1000 }],
  });
  assert.equal(Number(check.stock.lots[0].onHand), 620);
  assert.ok(check.stock.lots[0].batch.startsWith("DEMO-"));
  assert.equal(Number(check.stock.incoming[0].remaining), 800);
  const forecast = await getForecast(db, parseForecastQuery(new URLSearchParams({ companyId })), permissions);
  assert.ok(forecast.lanes.every(lane => lane.count > 0));
  assert.equal(forecast.sales.weighted, "11640.00");
  assert.equal(forecast.sales.pendingCount, 2);
  const ready = await one("SELECT id,revision FROM sales_quotations WHERE company_id=? AND status='approved'", companyId);
  assert.ok(ready);
  const briefing = await import("../app/api/growth/briefing/route.ts");
  const tour = async () => {
    const r = await briefing.GET(new Request(origin+"/api/growth/briefing?companyId="+companyId,{headers:{cookie}}));
    assert.equal(r.status,200);
    return (await r.json()).trial;
  };
  assert.deepEqual(await tour(),{quoteId:ready.id,orderId:null,expired:false});
  process.env.ZHIXU_LOCAL_TRIAL = "0";
  assert.equal(await tour(), undefined);
  process.env.ZHIXU_LOCAL_TRIAL = "1";
  const result = await quote.POST(request("quotations", { companyId, requestId: randomUUID(), action: "convert", ...ready,
    orderDate: businessToday(), reason: "验证示例报价转单" }));
  assert.equal(result.status, 200);
  const orderId = (await result.json()).quotation.convertedOrderId;
  assert.equal((await one("SELECT amount_including_tax::text AS amount FROM orders WHERE id=?", orderId)).amount, "11304.00");
  assert.deepEqual(await tour(),{quoteId:ready.id,orderId,expired:false});
  assert.equal(await count("orders"), 4);
  const auditBefore = await count("audit_logs");
  assert.deepEqual(await createTrialCompany(db, admin), { created: false, companyId });
  assert.equal(await count("audit_logs"), auditBefore);
  await probe(async tx => {
    await tx.prepare("INSERT INTO companies(name,tax_number) VALUES('其他虚构公司','OTHERSAMPLE000001')").run();
    await assert.rejects(createTrialCompany(tx, admin), { code: "trial_company_exists" });
  });
});
