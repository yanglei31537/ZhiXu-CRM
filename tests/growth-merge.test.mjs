import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { combinedAmount, mergeBlockers } from "../lib/customer-merge.ts";

test("customer merge combines exact cents without floating-point rounding", () => {
  assert.equal(combinedAmount("9999999999999999.99", "0.02"), "10000000000000000.01");
  assert.equal(combinedAmount("-1.05", "1"), "-0.05");
  assert.throws(() => combinedAmount("1.001", "2.20"));
});

test("merge blockers preserve identity, group, credit and open work", () => {
  const base = { groupStatus: "active", status: "active", taxNumber: "" };
  const blocked = (master, source, impact = {}) => mergeBlockers({ ...base, ...master }, { ...base, ...source }, impact);
  assert.deepEqual(blocked({ taxNumber: "A" }, {}), []);
  assert.match(blocked({ taxNumber: "A" }, { taxNumber: "B" })[0], /税号不同/);
  assert.match(blocked({}, { taxNumber: "B" })[0], /选为主档/);
  for (const props of [{ credit: true }, { inPool: true }, { isPrimary: true, hasActivePeers: true }, { status: "archived" }])
    assert.ok(blocked({}, props).length);
  for (const key of ["pendingOrders", "openDeals", "openQuotes", "tasks", "openCases"]) assert.ok(blocked({}, {}, { [key]: 1 }).length);
});

test("isolated merge route, original customer APIs and financial overview", { skip: process.env.ZHIXU_TEST_MERGE !== "1" }, async t => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
  assert.match(url.pathname, /^\/(?:zx_merge2|zhixu_test_merge_[a-z0-9]+)$/);
  await import("../scripts/validation-typescript-loader.mjs");
  const runtime = await import("../db/runtime.ts");
  const db = await runtime.ensureDatabase();
  t.after(() => runtime.getPostgresPool().end());
  assert.equal((await db.prepare("SELECT current_database() AS name").first()).name, url.pathname.slice(1));
  const login = await import("../app/api/auth/login/route.ts");
  const password = await import("../app/api/auth/change-password/route.ts");
  const { hashPassword } = await import("../lib/passwords.ts");
  const route = await import("../app/api/growth/merge/route.ts");
  const overview = await import("../app/api/customers/[id]/overview/route.ts");
  const customers = await import("../app/api/customers/route.ts");
  const customer = await import("../app/api/customers/[id]/route.ts");
  const orders = await import("../app/api/orders/route.ts");
  const { mutateMerge } = await import("../lib/customer-merge-service.ts");
  const { customerCreditRisk, customerCreditPolicy } = await import("../lib/order-credit.ts");

  const insert = async (sql, ...args) => (await db.prepare(sql + " RETURNING id").bind(...args).first()).id;
  const company = async () => insert("INSERT INTO companies(name,tax_number) VALUES('归并测试',?)", randomBytes(9).toString("hex").toUpperCase());
  const companyId = await company(), otherCompany = await company();
  const request = (path, cookie, payload, method = "POST") => new Request("http://localhost" + path, {
    method: payload ? method : "GET", body: payload ? JSON.stringify(payload) : undefined,
    headers: { origin: "http://localhost", "content-type": "application/json", cookie },
  });
  async function read(response, expected = 200) {
    const data = await response.json();
    assert.equal(response.status, expected, data.error ?? "unexpected response");
    return data;
  }
  async function member(role) {
    const username = "merge-" + randomBytes(7).toString("hex");
    const currentPassword = "Aa7!" + randomBytes(16).toString("base64url");
    const id = await insert(`INSERT INTO users(username,display_name,password_hash,must_change_password) VALUES(?,'测试成员',?,1)`, username, await hashPassword(currentPassword));
    await db.prepare("INSERT INTO company_members(company_id,user_id,role) VALUES(?,?,?)").bind(companyId, id, role).run();
    const first = await login.POST(request("/api/auth/login", "", { username, password: currentPassword }));
    await read(first);
    const changed = await password.POST(request("/api/auth/change-password", first.headers.get("set-cookie").split(";")[0], {
      currentPassword, newPassword: "Bb6!" + randomBytes(16).toString("base64url"),
    }));
    await read(changed);
    return { id, cookie: changed.headers.get("set-cookie").split(";")[0] };
  }
  const admin = await member("admin"), finance = await member("finance");
  async function makeCustomer(id, name, tax = null) {
    const group = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES(?,?,?)", id, randomUUID(), name);
    const cid = await insert(`INSERT INTO customers(company_id,customer_group_id,code,name,tax_number,status,is_primary,contact_phone,contact_name)
      VALUES(?,?,?,?,?,?,1,'010-12345678',?)`, id, group, randomUUID(), name, tax, tax ? "active" : "needs_update", name + "联系人");
    return { id: cid, group, name };
  }
  const a = await makeCustomer(companyId, "小树有限公司", "123456789012345678");
  const b = await makeCustomer(companyId, "小树公司");
  const c = await makeCustomer(companyId, "小树分店");
  const d = await makeCustomer(companyId, "小树不同税号", "123456789012345679");
  const foreign = await makeCustomer(otherCompany, "异公司");
  const order = (who, amount) => insert(`INSERT INTO orders(company_id,customer_id,customer_group_id,order_number,order_date,
    amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,invoice_status)
    VALUES(?,?,?,?,'2026-01-01',?,0,?,0,'completed','issued')`, companyId, who.id, who.group, randomUUID(), amount, amount);
  const sale = await order(b, "12.34");
  await order(a, "3.22");
  await db.prepare("INSERT INTO order_credit_policies(company_id,customer_id,revision,enabled,limit_amount) VALUES(?,?,1,true,10)").bind(companyId, a.id).run();
  const risk = async () => customerCreditRisk(db, { companyId, customerId: a.id, actorId: admin.id, amount: "1.00", channel: "manual" },
    await customerCreditPolicy(db, companyId, a.id, "read"));
  for (const person of ["甲", "乙"]) await insert(`INSERT INTO crm_contacts(company_id,customer_id,owner_user_id,name,created_by_user_id)
    VALUES(?,?,?,?,?)`, companyId, b.id, admin.id, person, admin.id);
  const bill = await insert(`INSERT INTO settlement_bills(company_id,bill_number,direction,source_type,order_id,source_number,party_name,business_date,amount,created_by_user_id)
    VALUES(?,'B-1','receivable','sales_order',?,'O-1','测试对象','2026-01-02',12.34,?)`, companyId, sale, admin.id);
  const account = await insert("INSERT INTO cash_accounts(company_id,code,name,account_type,created_by_user_id) VALUES(?,'CA','账户','cash',?)", companyId, admin.id);
  for (const paid of ["2.01","0.01"]) await insert(`INSERT INTO settlement_payments(company_id,bill_id,account_id,event_type,amount,business_date,created_by_user_id)
    VALUES(?,?,?,'payment',?,'2026-01-03',?)`, companyId, bill, account, paid, admin.id);

  const get = async (args = {}, status = 200, cookie = admin.cookie) =>
    read(await route.GET(request("/api/growth/merge?" + new URLSearchParams({ companyId, ...args }), cookie)), status);
  const post = async (payload, status = 200, cookie = admin.cookie) =>
    read(await route.POST(request("/api/growth/merge", cookie, payload)), status);
  const preview = (who, args = {}, status = 200) => get({ mode: "preview", masterId: a.id, sourceId: who.id, ...args }, status);
  const command = (view) => ({ companyId, masterId: view.master.id, sourceId: view.source.id, requestId: randomUUID(), version: view.version,
    reason: "核对两份原档案", ...(view.undo ? { action: "undo", undoId: view.undo.id } : { action: "merge", fields: ["contactName"] }) });
  const context = who => ({ params: Promise.resolve({ id: String(who.id) }) });
  const business = async (who, cookie = admin.cookie) => read(await overview.GET(request(`/api/customers/${who.id}/overview?companyId=${companyId}`, cookie), context(who)));
  const edit = async (who, action, payload, expected) => read(await customer[action](request(`/api/customers/${who.id}`, admin.cookie,
    { reason: "验证归并后更正", ...payload }, action), context(who)), expected);
  const page = await get();
  assert.ok(page.pairs.some(x => x.first.id === a.id && x.second.id === b.id && x.reasons.length === 2));
  assert.equal((await get({ mode: "find", q: "小树" })).options.length, 4);
  await get({}, 403, finance.cookie);
  await preview(foreign, {}, 404);
  await preview(a, {}, 400);
  await post(command(await preview(d)), 409);
  await db.prepare("INSERT INTO order_credit_policies(company_id,customer_id,revision,enabled,limit_amount) VALUES(?,?,1,true,100)").bind(companyId, c.id).run();
  await post(command(await preview(c)), 409);
  await db.prepare("UPDATE order_credit_policies SET enabled=false,revision=2 WHERE company_id=? AND customer_id=?").bind(companyId, c.id).run();

  const initial = await preview(b);
  assert.equal(initial.right.outstanding, "10.32");
  await post(command(initial), 403, finance.cookie);
  await post({ ...command(initial), fields: ["taxNumber"] }, 400);
  await order(a, "0.01");
  await post(command(initial), 409);
  const accepted = command(await preview(b));
  assert.equal((await risk()).blocked, false);
  // Deliberately fail the last write in a real transaction. Neither the
  // archive nor the receipt may survive an unavailable audit log.
  const broken = { transaction: fn => db.transaction(tx => fn({ prepare(sql) {
    if (sql.includes("INSERT INTO audit_logs")) throw new Error("audit unavailable");
    return tx.prepare(sql);
  } })) };
  await assert.rejects(mutateMerge(broken, companyId, { id: admin.id, displayName: "测试成员" }, accepted), /audit unavailable/);
  assert.equal((await preview(b)).version, accepted.version);
  assert.equal((await get()).history.length, 0);
  const [first, again] = await Promise.all([post(accepted), post(accepted)]);
  assert.equal(first.id, again.id);
  assert.notEqual(first.replayed, again.replayed);
  await post({ ...accepted, reason: "尝试重用请求编号" }, 409);
  const active = await business(a);
  const mergedRisk = await risk();
  assert.equal(mergedRisk.blocked, true);
  assert.equal(mergedRisk.used, "13.55");
  const createOrder = async (who, status) => read(await orders.POST(request("/api/orders", admin.cookie, {
    companyId, customerId: who.id, amountIncludingTax: "1.00", taxRate: 0, requestId: randomUUID(),
  })), status);
  assert.equal((await createOrder(a, 409)).code, "order_credit_required");
  await createOrder(b, 404);
  assert.equal((await business(a)).summary.sales.confirmedOrderCount, 3);
  await assert.rejects(customerCreditPolicy(db, companyId, b.id, "read"), e => e.code === "credit_customer_invalid");
  assert.equal(active.summary.sales.confirmedOrderAmount, "15.57");
  assert.equal(active.summary.finance.outstanding, "10.32");
  assert.equal(active.sections.payments.total, 2);
  assert.equal(active.summary.contactCount, 2);
  assert.equal(active.sections.orders.items.find(o => o.id === sale).target.customerId, b.id);
  assert.equal((await business(b)).mergedInto.id, a.id);
  const limited = await business(a, finance.cookie);
  assert.equal(limited.sections.contacts, undefined);
  assert.equal(limited.sections.quotations, undefined);
  const aliases = await read(await customers.GET(request(`/api/customers?companyId=${companyId}&q=${encodeURIComponent(b.name)}`, admin.cookie)));
  assert.deepEqual(aliases.customers.map(x => x.id), [a.id]);
  const detail = await read(await customer.GET(request(`/api/customers/${b.id}`, admin.cookie), context(b)));
  assert.equal(detail.customer.mergedIntoId, a.id);
  await edit(b, "PATCH", { version: 2, action: "restore" }, 409);
  await edit(b, "PUT", { version: 2, contactName: "禁止覆盖" }, 409);
  await edit(a, "DELETE", { version: 2 }, 409);
  const second = await post(command(await preview(c)));
  assert.equal((await business(a)).aliases.length, 2);
  await post(command(await preview(b, { undoId: first.id })), 409);
  await post(command(await preview(c, { undoId: second.id })));
  await edit(a, "PUT", { version: 4, contactName: "后来更正的联系人" }, 200);
  const undo = await preview(b, { undoId: first.id });
  assert.deepEqual(undo.undo.retained, ["contactName"]);
  const revert = command(undo);
  await post(revert);
  assert.equal((await post(revert)).replayed, true);
  assert.equal((await business(a)).summary.sales.confirmedOrderAmount, "3.23");
  assert.equal((await business(b)).summary.sales.confirmedOrderAmount, "12.34");
  assert.equal((await risk()).blocked, false);
  assert.equal((await preview(b)).master.fields.contactName, "后来更正的联系人");
  await createOrder(a, 201);
  assert.equal((await get()).history.filter(row => row.undoneAt).length, 2);
  const audit = await db.prepare("SELECT count(*)::int AS n FROM audit_logs WHERE company_id=? AND action IN ('customer_merge','customer_merge_undo')").bind(companyId).first();
  assert.equal(audit.n, 8);
});
