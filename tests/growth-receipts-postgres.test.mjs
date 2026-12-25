import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";

// Opt in only on the disposable quote2 cluster. The regular test suite needs no database.
test("quotation receipt routes, immutable history, isolation and concurrency", {
  skip: process.env.ZHIXU_RECEIPT_LAB !== "1",
}, async t => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(url.hostname === "127.0.0.1" && url.pathname === "/zx_quote2");
  const runtime = await import("../db/runtime.ts");
  const db = await runtime.ensureDatabase();
  t.after(() => runtime.getPostgresPool().end());
  assert.equal(await db.prepare("SELECT current_database() AS db").first("db"), "zx_quote2");
  const login = await import("../app/api/auth/login/route.ts");
  const rotate = await import("../app/api/auth/change-password/route.ts");
  const receipts = await import("../app/api/growth/receipts/route.ts");
  const responses = await import("../app/api/growth/receipts/respond/route.ts");
  const quotations = await import("../app/api/quotations/route.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const { changeReceipt, readReceipts } = await import("../lib/quotation-receipt-service.ts");
  const { mutateQuotation } = await import("../lib/quotation-service.ts");
  const { requireCompanyPermission } = await import("../lib/auth.ts");
  const origin = "http://127.0.0.1";
  const username = process.env.INITIAL_ADMIN_USERNAME;
  const firstPassword = process.env.INITIAL_ADMIN_PASSWORD;
  assert.ok(username && firstPassword);
  // Derive a reproducible lab-only replacement from this disposable environment.
  const replacement = "Qa7!" + createHash("sha256").update(firstPassword + "/receipt-test").digest("base64url");
  const initial = Number(await db.prepare("SELECT must_change_password FROM users WHERE username=?").bind(username).first("must_change_password"));
  let cookie = "";
  function request(body, isPublic = false, query = "") {
    return new Request(origin + "/api/growth/receipts" + (isPublic ? "/respond" : "") + query, {
      method: body ? "POST" : "GET", headers: { origin, "Content-Type": "application/json", ...(!isPublic && cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  async function ok(promise, code = 200) {
    const response = await promise;
    const value = await response.json();
    assert.equal(response.status, code, value.error || "unexpected HTTP status");
    return value;
  }
  async function signIn(response) {
    const user = await ok(response);
    cookie = response.headers.get("set-cookie").split(";")[0];
    return user;
  }
  let account = await signIn(await login.POST(request({ identifier: username, password: initial ? firstPassword : replacement })));
  if (account.user.mustChangePassword) {
    account = await signIn(await rotate.POST(request({ currentPassword: firstPassword, newPassword: replacement })));
  }
  const companyId = account.companies[0].id;
  const auth = await requireCompanyPermission(request(), companyId, "orders.write");
  const customerId = await db.prepare("SELECT id FROM customers WHERE company_id=? LIMIT 1").bind(companyId).first("id");
  const productId = await db.prepare("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES (?,?,?,'件',0.13) RETURNING id")
    .bind(companyId, "TEST-" + randomUUID().slice(0, 8), "演示商品").first("id");
  const now = Date.now(), today = businessToday(new Date(now));
  const validUntil = businessToday(new Date(now + 5 * 86400000));
  const orders = () => db.prepare("SELECT COUNT(*) AS n FROM orders WHERE company_id=?").bind(companyId).first("n");
  const startingOrders = await orders();
  const get = (query = "") => ok(receipts.GET(request(null, false, "?companyId=" + companyId + query)));
  const post = (payload, code) => ok(receipts.POST(request({ companyId, ...payload })), code);
  const external = (payload, code) => ok(responses.POST(request(payload, true)), code);
  async function quote(action, values) {
    return (await ok(quotations.POST(request({ companyId, action, requestId: randomUUID(), reason: "隔离验证", ...values })),
      action === "create" ? 201 : 200)).quotation;
  }
  const draftValues = { customerId, quoteDate: today, validUntil, taxRate: "0.13", notes: "内部备注",
    lines: [{ productId, unit: "件", quantity: "2", unitPrice: "113", notes: "行备注" }] };
  async function approved() {
    const first = await quote("create", draftValues);
    const submitted = await quote("submit", { id: first.id, revision: first.revision });
    const last = await quote("approve", { id: first.id, revision: submitted.revision });
    return { id: first.id, revision: last.revision, lastId: 0 };
  }
  const issue = { action: "issue", expiresOn: today, shareNotes: false };
  const answer = { action: "respond", respondent: "演示填报人", decision: "accept", memo: "已核对" };
  const offline = { action: "offline", respondent: "经办人", decision: "decline", memo: "纸质回函 1", shareNotes: true };
  const base = await approved();
  const status = q => get("&id=" + q.id + "&statusRevision=" + q.revision);
  const convert = q => ({ action: "convert", companyId, id: q.id, revision: q.revision, orderDate: today, requestId: randomUUID(), reason: "人工核实成交" });
  const transact = payload => mutateQuotation(db, companyId, { ...auth.user, canApprove: true }, payload);
  assert.deepEqual(await status(base), { revision: base.revision, state: "pending", expiresOn: null });
  assert.equal((await get("&id=" + base.id)).state, "pending");
  assert.ok((await get("&q=" + encodeURIComponent((await get("&id=" + base.id)).quoteNumber))).rows.some(r => r.id === base.id));
  assert.deepEqual((await get("&id=" + base.id + "&from=1&to=3")).changes, []);
  await assert.rejects(changeReceipt(db, { ...auth, permissions: auth.permissions.filter(p => p !== "reports.export") },
    { ...base, companyId, ...issue }), e => e.status === 403);
  await assert.rejects(changeReceipt(db, { ...auth, permissions: auth.permissions.filter(p => p !== "records.correct"),
    user: { ...auth.user, id: auth.user.id + 1000 } }, { ...base, companyId, ...issue }), e => e.status === 403);
  await post({ ...base, ...issue, companyId: companyId + 1000 }, 403);
  await post({ ...base, ...issue, revision: 1 }, 409);
  await post({ ...base, ...issue, expiresOn: businessToday(new Date(now + 6 * 86400000)) }, 400);
  const first = await post({ ...base, ...issue });
  assert.deepEqual(await status(base), { revision: base.revision, state: "issued", expiresOn: today });
  await assert.rejects(transact(convert(base)), { code: "quotation_receipt_issued" });
  assert.ok(first.token?.length === 43);
  await post({ ...base, ...issue }, 409);
  const view = await external({ action: "view", token: first.token });
  assert.equal(view.snapshot.amountIncludingTax, "226.00");
  assert.equal(view.snapshot.lines[0].taxRate, "0.130000");
  assert.doesNotMatch(JSON.stringify(view), /内部备注|行备注|actor|companyId|productId|customerId|customValues|token|approvedBy|createdBy/);
  await external({ action: "view", token: first.token, companyId }, 400);
  await external({ action: "view", token: first.token, id: base.id }, 400);
  await external({ ...answer, token: first.token, decision: "revise", memo: "" }, 400);
  const revoked = await post({ ...base, lastId: first.eventId, action: "revoke", reason: "验证撤回" });
  assert.equal((await status(base)).state, "revoked");
  await external({ ...answer, token: first.token }, 410);
  const second = await post({ ...base, ...issue, lastId: revoked.eventId, shareNotes: true });
  const preview = await external({ action: "view", token: second.token });
  assert.equal(preview.snapshot.notes, "内部备注");
  const concurrent = await Promise.all([1, 2].map(() => responses.POST(request({ ...answer, token: second.token }, true))));
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 410]);
  await external({ action: "view", token: second.token }, 410);
  const detail = await get("&id=" + base.id);
  assert.equal(detail.state, "accept");
  assert.deepEqual(await status(base), { revision: base.revision, state: "accept", expiresOn: null });
  assert.equal(detail.events[0].kind, "online");
  assert.equal(detail.events[0].linkId, second.eventId);
  assert.equal(detail.events.length, 4);
  assert.deepEqual((await get("&id=" + base.id + "&event=" + detail.lastId)).snapshot, preview.snapshot);
  await post({ ...base, ...offline, lastId: detail.lastId }, 409);
  const audit = await db.prepare("SELECT action,actor_user_id,detail_json FROM audit_logs WHERE company_id=? AND entity_type='sales_quotation' AND entity_id=? AND action LIKE 'receipt_%'")
    .bind(companyId, String(base.id)).all();
  assert.equal(audit.results.length, 4);
  assert.equal(audit.results.find(row => row.action === "receipt_online").actor_user_id, null);
  assert.ok(!JSON.stringify([audit.results, detail]).includes(first.token) && !JSON.stringify([audit.results, detail]).includes(second.token));
  const offlineBase = await approved();
  const paper = await post({ ...offlineBase, ...offline });
  const offlineDetails = await get("&id=" + offlineBase.id);
  assert.equal(offlineDetails.state, "decline");
  await assert.rejects(transact(convert(offlineBase)), { code: "quotation_receipt_decline" });
  assert.equal(offlineDetails.events[0].id, paper.eventId);
  assert.equal(offlineDetails.events[0].actor, account.user.displayName);
  const modify = await approved();
  const modifyLink = await post({ ...modify, ...issue });
  // Both interleavings must reject conversion: before the reply the link is
  // still active, after the reply the customer has requested a change.
  await Promise.all([
    external({ ...answer, token: modifyLink.token, decision: "revise", memo: "请调整数量" }),
    assert.rejects(transact(convert(modify)), e => ["quotation_receipt_issued", "quotation_receipt_revise"].includes(e.code)),
  ]);
  assert.equal((await get("&id=" + modify.id)).state, "revise");
  await assert.rejects(transact(convert(modify)), { code: "quotation_receipt_revise" });
  const voided = await approved();
  const cancelled = await post({ ...voided, ...issue });
  await quote("cancel", { id: voided.id, revision: voided.revision });
  await external({ action: "view", token: cancelled.token }, 410);
  await external({ ...answer, token: cancelled.token }, 410);
  assert.equal((await get("&id=" + voided.id)).state, "invalid");
  await ok(receipts.GET(request(null, false, "?companyId=" + companyId + "&id=" + voided.id + "&statusRevision=" + voided.revision)), 409);
  const later = await approved();
  const expiring = await post({ ...later, ...issue });
  t.mock.timers.enable({ apis: ["Date"], now: now + 86400000 });
  // The employee's session has also timed out by tomorrow. Read the derived
  // state directly, then exercise the customer route without a login.
  const stateAt = id => readReceipts(db, companyId, new URLSearchParams({ id: String(id) }));
  assert.equal((await stateAt(later.id)).state, "expired");
  assert.equal((await stateAt(base.id)).state, "accept");
  await external({ action: "view", token: expiring.token }, 410);
  await external({ ...answer, token: expiring.token }, 410);
  t.mock.timers.setTime(now + 6 * 86400000);
  assert.equal((await stateAt(base.id)).state, "invalid");
  t.mock.timers.reset();
  if (process.env.VALIDATION_PLAYWRIGHT_MODULE) {
    await t.test("real receipt components at 320 and 1280 pixels", async () => {
      const { validateReceiptUI } = await import("./growth-receipts-browser.mjs");
      const fixture = await approved();
      await validateReceiptUI({ props: { companyId, currentUserId: account.user.id, permissions: auth.permissions, targetId: fixture.id },
        request, receipts, responses, quotations });
      assert.equal((await get("&id=" + fixture.id)).state, "revise");
    });
  }
  assert.equal(await orders(), startingOrders);
  await t.test("conversion remains manual and replay-safe with or without a reply", async () => {
    const manual = await approved();
    for (const current of [base, manual]) {
      const payload = convert(current);
      const firstSave = await ok(quotations.POST(request(payload)));
      assert.equal(firstSave.quotation.status, "converted");
      assert.equal(firstSave.replayed, false);
      const retry = await ok(quotations.POST(request(payload)));
      assert.equal(retry.replayed, true);
      assert.equal(retry.quotation.convertedOrderId, firstSave.quotation.convertedOrderId);
      assert.equal((await status({ ...current, revision: firstSave.quotation.revision })).state, "invalid");
    }
    assert.equal(Number(await orders()), Number(startingOrders) + 2);
  });
  await t.test("link issuance and conversion serialize on the same quotation row", async () => {
    const fresh = await approved();
    const [issued, converted] = await Promise.allSettled([
      changeReceipt(db, auth, { ...fresh, companyId, ...issue }), transact(convert(fresh)),
    ]);
    assert.notEqual(issued.status, converted.status);
    if (issued.status === "fulfilled") {
      assert.equal(converted.reason.code, "quotation_receipt_issued");
      assert.equal((await status(fresh)).state, "issued");
    } else {
      assert.equal(issued.reason.code, "receipt_conflict");
      assert.equal(converted.value.quotation.status, "converted");
    }
  });
});
