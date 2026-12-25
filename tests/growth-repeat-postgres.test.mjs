import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";

// Opt in with a disposable, initialized local cluster only. No shared user or customer is modified.
test("repeat PostgreSQL: receipt, review, split shipments, returns, stale quote and tenant isolation",
  { skip: process.env.ZX_REPEAT_INTEGRATION !== "1" }, async t => {
    const connection = new URL(process.env.DATABASE_URL);
    assert.ok(["127.0.0.1", "localhost"].includes(connection.hostname));
    assert.ok(["/zx_repeat2", "/zx_repeat_test"].includes(connection.pathname));
    assert.equal(connection.search, "");
    const { ensureDatabase, getPostgresPool } = await import("../db/runtime.ts");
    const db = await ensureDatabase();
    t.after(() => getPostgresPool().end());
    const query = (sql, ...params) => db.prepare(sql).bind(...params).first();
    const create = async (sql, ...params) => (await query(sql + " RETURNING id", ...params)).id;
    assert.equal((await query("SELECT current_database() AS name")).name, connection.pathname.slice(1));
    const login = await import("../app/api/auth/login/route.ts");
    const repeat = await import("../app/api/growth/repeat/route.ts");
    const shipments = await import("../app/api/sales-fulfillment/route.ts");
    const returns = await import("../app/api/returns/route.ts");
    const quotations = await import("../app/api/quotations/route.ts");
    const { businessToday } = await import("../lib/business-date.ts");
    const { hashPassword } = await import("../lib/passwords.ts");
    const today = businessToday(), stamp = randomUUID().slice(0, 10);
    const companyId = (await query("SELECT id FROM companies WHERE status='active' ORDER BY id LIMIT 1")).id;
    const origin = "http://localhost";
    const makePost = (cookie, body, caller = origin) => new Request(origin + "/api/growth/repeat", {
      method: "POST", headers: { origin: caller, cookie, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const user = async (role, noAccess = false) => {
      const username = "t" + randomUUID().slice(0, 12).replaceAll("-", "");
      const password = randomUUID() + "K4!";
      const id = await create("INSERT INTO users(username,display_name,password_hash,must_change_password) VALUES(?,?,?,0)", username, "复购演练", await hashPassword(password));
      if (!noAccess) await create("INSERT INTO company_members(company_id,user_id,role) VALUES(?,?,?)", companyId, id, role);
      const response = await login.POST(makePost("", { username, password }));
      assert.equal(response.status, 200);
      return response.headers.get("set-cookie").split(";")[0];
    };
    const admin = await user("admin"), second = await user("admin"), viewer = await user("viewer"), outsider = await user("viewer", true);
    const group = await create("INSERT INTO customer_groups(company_id,code,name) VALUES(?,?,?)", companyId, "G" + stamp, "组" + stamp);
    const makeCustomer = key => create("INSERT INTO customers(company_id,code,name,customer_group_id) VALUES(?,?,?,?)", companyId, key + stamp, key + stamp, group);
    const customerId = await makeCustomer("C"), otherId = await makeCustomer("D");
    const code = "P" + stamp, alias = "红袋" + stamp;
    const productId = await create("INSERT INTO products(company_id,code,name,unit,specification,tax_rate) VALUES(?,?,?,'包','大包',0.13)", companyId, code, code);
    const warehouseId = await create("INSERT INTO warehouses(company_id,code,name) VALUES(?,?,?)", companyId, "W" + stamp, "W" + stamp);
    await db.prepare("INSERT INTO inventory_balances(company_id,warehouse_id,product_id,quantity_on_hand,average_cost) VALUES(?,?,?,100,1)").bind(companyId,warehouseId,productId).run();
    const order = async (age, status = "stored", client = customerId, mode = "live") => {
      const id = await create(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,
        amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,migration_mode)
        VALUES(?,?,?,?,?::date-?::int,100,13,113,0.13,?,?)`, companyId, randomUUID(), group, client, today, age, status, mode);
      const lines = [];
      for (const n of [1,2]) lines.push(await create(`INSERT INTO order_items(company_id,order_id,line_number,product_id,
        product_code,product_name,specification,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
        VALUES(?,?,?,?,?,?,'大包',5,'包',11.30,50,6.5,56.5,0.13)`, companyId, id, n, productId, code, code));
      return { id, lines };
    };
    await order(41, "completed"); await order(31); await order(21);
    const last = await order(11);
    await order(0,"cancelled"); await order(0,"pending_review"); await order(0,"stored",otherId); await order(0,"stored",customerId,"archive_only");
    const get = (client = customerId, cookie = admin, filter = "") => repeat.GET(new Request(
      origin + "/api/growth/repeat?companyId=" + companyId + "&customerId=" + client + filter, { headers: { cookie } }));
    const product = async (client, filter) => {
      const res = await get(client, admin, filter);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const data = await res.json();
      assert.equal(data.products.length, 1);
      return data.products[0];
    };
    const send = async (api, cookie, body, status = 200) => {
      const res = await api.POST(makePost(cookie, body));
      const data = await res.json();
      assert.equal(res.status, status, data.error || "unexpected response");
      return data;
    };
    let p = await product();
    assert.equal(p.history.length,4); assert.equal(p.cadence.interval,10);
    const due = async () => {
      const response = await repeat.GET(new Request(origin + "/api/growth/repeat?companyId=" + companyId + "&search=" + stamp,
        { headers:{ cookie:admin } }));
      assert.equal(response.status,200); return (await response.json()).due;
    };
    const queue = await due();
    assert.equal(queue.length,1); assert.equal(queue[0].customerId,customerId);
    assert.equal(queue[0].due,p.cadence.due); assert.equal(queue[0].interval,p.cadence.interval);
    assert.equal(p.history[0].orderId,last.id); assert.equal(Number(p.history[0].net),10);
    const mutation = (action, input) => ({ action, companyId, customerId, productId, snapshot: p.snapshot, requestId: randomUUID(), confirmed: true, ...input });
    const aliasCall = mutation("alias",{ label:alias });
    assert.equal((await get(customerId, outsider)).status,403);
    assert.equal((await get(customerId, viewer)).status,200);
    assert.equal((await repeat.POST(makePost(admin, aliasCall, "http://different.invalid"))).status,403);
    await send(repeat, viewer, aliasCall,403);
    const created = await send(repeat,admin,aliasCall);
    assert.ok(created.ruleId); assert.equal((await send(repeat,admin,aliasCall)).replayed,true);
    await send(repeat,admin,{ ...aliasCall, label:"不同叫法" },409);
    p = await product(customerId,"&product=" + encodeURIComponent(alias));
    assert.equal((await product(otherId)).rules.length,0);
    const proposed = await send(repeat,admin,mutation("propose",{ label:"托", factor:"12.5" }));
    p = await product(customerId,"&pending=1");
    const quote = () => mutation("quote",{ phrase:alias+"按上次两托",unitPrice:"11.30",taxRate:"0.13",validUntil:today });
    await send(repeat,admin,quote(),400);
    const review = mutation("approve",{ ruleId:proposed.ruleId,revision:1 });
    await send(repeat,admin,review,403);
    await send(repeat,second,review);
    p = await product();
    assert.equal(p.rules[1].state,"approved");
    const stale = quote();
    const shipped = await send(shipments,admin,{ companyId, action:"ship", requestId:randomUUID(), id:last.id, revision:1,
      warehouseId,businessDate:today,lines:last.lines.map(orderItemId => ({orderItemId,quantity:"5"})) });
    const sourceId = shipped.shipment.id;
    const rows = (await db.prepare("SELECT id FROM sales_shipment_lines WHERE company_id=? AND shipment_id=? ORDER BY id").bind(companyId,sourceId).all()).results;
    const returnLines = quantities => send(returns,admin,{ companyId, action:"post", requestId:randomUUID(), sourceId,
      sourceType:"sales_shipment", businessDate:today, reason:"复购退货演练",
      lines:quantities.map((quantity,i) => ({ sourceLineId:rows[i].id, quantity })) });
    await returnLines(["2","1"]);
    await send(repeat,admin,stale,409);
    p = await product();
    assert.equal(Number(p.history[0].net),7); assert.equal(Number(p.history[0].returned),3);
    assert.equal(p.cadence.confidence,"低");
    const post = quote();
    const responses = await Promise.all([repeat.POST(makePost(admin,post)),repeat.POST(makePost(admin,post))]);
    assert.deepEqual(responses.map(r=>r.status).sort(),[200,201]);
    const [a,b] = await Promise.all(responses.map(r=>r.json()));
    assert.ok(a.quotationId); assert.equal(a.quotationId,b.quotationId);
    assert.equal((await send(repeat,admin,quote())).quotationId,a.quotationId);
    const response = await quotations.GET(new Request(origin + "/api/quotations?companyId=" + companyId + "&id=" + a.quotationId, {headers:{cookie:admin}}));
    const { quotation } = await response.json();
    assert.equal(quotation.status,"draft"); assert.equal(quotation.customerId,customerId);
    assert.equal(quotation.amountIncludingTax,"282.50"); assert.equal(quotation.amountExcludingTax,"250.00"); assert.equal(quotation.taxAmount,"32.50");
    assert.equal(quotation.lines[0].quantity,"25.0000");
    assert.equal((await query("SELECT COUNT(*)::int AS n FROM sales_quotations WHERE company_id=? AND customer_id=?", companyId,customerId)).n,1);
    assert.equal((await query("SELECT COUNT(*)::int AS n FROM audit_logs WHERE company_id=? AND entity_type='repeat_customer' AND entity_id=?",companyId,String(customerId))).n,5);
    // A later catalogue rename can turn a previously unique alias into an ambiguous name.
    await create("INSERT INTO products(company_id,code,name,unit) VALUES(?,?,?,'包')", companyId,"X" + stamp,alias);
    await send(repeat,admin,quote(),409);
    const revoke = mutation("revoke",{ ruleId:proposed.ruleId,revision:p.rules[1].revision });
    await send(repeat,second,revoke);
    p = await product();
    assert.equal(p.rules.length,1);
    await send(repeat,admin,mutation("quote",{ phrase:"按上次两托",unitPrice:"11.30",taxRate:"0.13",validUntil:today }),400);
    await returnLines(["3","4"]);
    p = await product(); assert.equal(p.cadence.blocked,true); assert.equal(Number(p.history[0].net),0);
    assert.equal((await due()).length,0);
    await send(repeat,admin,quote(),400);
  });
