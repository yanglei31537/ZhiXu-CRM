import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-quotation-validation")) throw new Error("Requires --confirm-isolated-quotation-validation");
const source = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(source.hostname) || source.port !== "55432") throw new Error("Validation only accepts local development PostgreSQL 55432");
const name = `zhixu_validation_quotes_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_quotes_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: source.href, max: 1 });
let pool, created = false, checks = 0; const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(source.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const { mutateQuotation, getQuotation, getQuotations } = await import("../lib/quotation-service.ts");
  const { getCrmDetail } = await import("../lib/crm-service.ts");
  const { businessToday } = await import("../lib/business-date.ts"); const today = businessToday();
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const company = await insert("INSERT INTO companies(name,tax_number) VALUES ('报价验证公司','TESTCOMPANY0000001')");
  const foreign = await insert("INSERT INTO companies(name,tax_number) VALUES ('报价隔离公司','TESTCOMPANY0000002')");
  const userId = await insert("INSERT INTO users(username,display_name) VALUES ('quote-test-admin','报价管理员')");
  const employeeId = await insert("INSERT INTO users(username,display_name) VALUES ('quote-test-employee','报价操作员')");
  const otherId = await insert("INSERT INTO users(username,display_name) VALUES ('quote-test-other','其他操作员')");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'operator'),($1,$4,'operator')", [company, userId, employeeId, otherId]);
  const actor = { id: userId, displayName: "报价管理员", canApprove: true }, employee = { id: employeeId, displayName: "报价操作员", canApprove: false }, other = { id: otherId, displayName: "其他操作员", canApprove: false };
  const group = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'QG','客户集团')", [company]);
  const foreignGroup = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'FG','隔离集团')", [foreign]);
  const customer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CU','报价客户')", [company, group]);
  const customer2 = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CU2','其他客户')", [company, group]);
  const foreignCustomer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'F-CU','隔离客户')", [foreign, foreignGroup]);
  const product = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'SKU','报价商品','个',0.13)", [company]);
  const foreignProduct = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'F-SKU','隔离商品','个',0.13)", [foreign]);
  const opportunity = await insert("INSERT INTO crm_opportunities(company_id,customer_id,owner_user_id,title,created_by_user_id) VALUES ($1,$2,$3,'报价关联商机',$3)", [company, customer, employeeId]);
  const create = (overrides = {}) => ({ companyId: company, action: "create", requestId: randomUUID(), customerId: customer, opportunityId: opportunity,
    quoteDate: today, validUntil: today, taxRate: "0.13", lines: [{ productId: product, unit: "个", quantity: "3", unitPrice: "113" }, { productId: product, unit: "个", quantity: "0.0001", unitPrice: "150" }], ...overrides });
  const mutate = (payload, who = employee) => mutateQuotation(db, company, who, payload);
  const action = (action, quote, overrides = {}) => ({ companyId: company, action, requestId: randomUUID(), id: quote.id, revision: quote.revision, reason: "隔离验证原因", ...overrides });
  const reject = (promise, code) => assert.rejects(promise, error => error.code === code);
  const creation = create(); let quote = (await mutate(creation)).quotation;
  assert.equal(quote.amountIncludingTax, "339.02"); assert.equal(quote.amountExcludingTax, "300.02"); assert.equal(quote.taxAmount, "39.00");
  assert.equal((await mutate(creation)).replayed, true);
  await reject(mutate({ ...creation, notes: "更改同一请求" }), "quotation_idempotency_conflict");
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM sales_quotations")).rows[0].n), 1);
  pass("draft creation calculates exact inclusive amounts and request replay never duplicates quotes");
  await reject(mutate(create({ customerId: foreignCustomer })), "quotation_customer_invalid");
  await reject(mutate(create({ customerId: customer2 })), "quotation_opportunity_invalid");
  await reject(mutate(create({ lines: [{ productId: foreignProduct, unit: "个", quantity: "1", unitPrice: "1" }] })), "quotation_product_invalid");
  await reject(mutate(create({ lines: [{ productId: product, unit: "箱", quantity: "1", unitPrice: "1" }] })), "quotation_unit_mismatch");
  await reject(mutate(create({ lines: [{ productId: product, unit: "个", quantity: "1", unitPrice: "1", taxRate: "0.06" }] })), "quotation_line_invalid");
  await reject(mutate(create({ quoteDate: "2099-01-01", validUntil: "2099-01-01" })), "quotation_date_invalid");
  pass("customer opportunity product unit tax and future date checks enforce tenant business boundaries");
  const edit = { ...create({ action: "edit", id: quote.id, revision: quote.revision, notes: "修改版", reason: "测试更正", lines: [{ productId: product, unit: "个", quantity: "2", unitPrice: "113" }] }) };
  await reject(mutate(edit, other), "quotation_owner_required");
  quote = (await mutate(edit)).quotation; assert.equal(quote.amountIncludingTax, "226.00"); assert.equal(quote.lines.length, 1);
  const detailed = await getQuotation(db, company, quote.id, true); assert.equal(detailed.versions.length, 2); assert.equal(detailed.versions[1].snapshot.lines.length, 2);
  await reject(mutate({ ...edit, requestId: randomUUID() }), "quotation_revision_conflict");
  await reject(getQuotation(db, foreign, quote.id), "quotation_not_found");
  pass("only author or admin edit drafts and previous line snapshots survive replacement");
  await reject(mutate(action("convert", quote, { orderDate: today })), "quotation_not_approved");
  quote = (await mutate(action("submit", quote))).quotation;
  await reject(mutate(action("approve", quote)), "quotation_approval_forbidden");
  await reject(mutate({ ...edit, requestId: randomUUID(), revision: quote.revision }), "quotation_not_draft");
  await assert.rejects(pool.query("UPDATE sales_quotation_lines SET notes='tamper' WHERE quotation_id=$1", [quote.id]), error => error.code === "55000");
  quote = (await mutate(action("return", quote), actor)).quotation; assert.equal(quote.status, "draft");
  quote = (await mutate(action("submit", quote))).quotation;
  quote = (await mutate(action("approve", quote), actor)).quotation;
  await reject(mutate(action("cancel", quote)), "quotation_approval_forbidden");
  await reject(mutate(action("convert", quote, { orderDate: "2000-01-01" })), "quotation_order_date_invalid");
  pass("submission locks content, admin approves or returns, and pre-approval order dates are rejected");
  await pool.query("UPDATE products SET unit='箱' WHERE id=$1", [product]);
  await reject(mutate(action("convert", quote, { orderDate: today })), "quotation_product_changed");
  await pool.query("UPDATE products SET unit='个' WHERE id=$1", [product]);
  const conversion = action("convert", quote, { orderDate: today }); const converted = await mutate(conversion); quote = converted.quotation;
  assert.equal(quote.status, "converted"); assert.ok(quote.convertedOrderId);
  const stored = (await pool.query("SELECT *,amount_including_tax::text AS amount FROM orders WHERE id=$1", [quote.convertedOrderId])).rows[0];
  assert.equal(stored.amount, "226.00"); assert.equal(stored.status, "stored"); assert.equal(stored.customer_id, customer);
  const item = (await pool.query("SELECT product_id,unit_price::text AS price,amount_excluding_tax::text AS net FROM order_items WHERE order_id=$1", [stored.id])).rows[0];
  assert.equal(item.product_id, product); assert.equal(item.price, "113.0000"); assert.equal(item.net, "200.00");
  assert.equal((await mutate(conversion)).replayed, true);
  await reject(mutate(action("convert", quote, { orderDate: today })), "quotation_terminal");
  await reject(mutate(action("cancel", quote), actor), "quotation_terminal");
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM orders WHERE company_id=$1", [company])).rows[0].n), 1);
  const opportunityDetail = await getCrmDetail(db, company, "opportunity", opportunity, true);
  assert.equal(opportunityDetail.relatedQuotations[0].convertedOrderId, stored.id);
  assert.equal(opportunityDetail.relatedQuotations[0].status, "converted");
  assert.equal(opportunityDetail.record.stage, "new");
  assert.equal((await getCrmDetail(db, company, "opportunity", opportunity)).relatedQuotations, undefined);
  pass("explicit approved conversion writes real SKU order once and preserves exact commercial snapshot");
  let race = (await mutate(create())).quotation; race = (await mutate(action("submit", race))).quotation; race = (await mutate(action("approve", race), actor)).quotation;
  const results = await Promise.allSettled([mutate(action("convert", race, { orderDate: today })), mutate(action("convert", race, { orderDate: today }))]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM orders WHERE company_id=$1", [company])).rows[0].n), 2);
  pass("parallel conversions serialize and cannot create duplicate orders");
  let expired = (await mutate(create({ quoteDate: "2020-01-01", validUntil: "2020-01-02" }))).quotation;
  await reject(mutate(action("submit", expired)), "quotation_expired");
  expired = (await mutate(action("cancel", expired))).quotation; assert.equal(expired.status, "cancelled");
  await reject(mutate(action("submit", expired)), "quotation_terminal");
  const listing = await getQuotations(db, company, new URLSearchParams({ page: "1", pageSize: "1", status: "converted" }));
  assert.equal(listing.total, 2); assert.equal(listing.quotations.length, 1);
  const foreignList = await getQuotations(db, foreign, new URLSearchParams()); assert.equal(foreignList.total, 0);
  assert.equal((await getQuotations(db, company, new URLSearchParams({ customerId: String(customer2) }))).total, 0);
  assert.equal((await getQuotations(db, company, new URLSearchParams({ customerId: String(customer) }))).total, 3);
  pass("expired quotes cannot submit and archived outcomes remain queryable with real pagination");
  await assert.rejects(pool.query("DELETE FROM sales_quotation_versions WHERE quotation_id=$1", [quote.id]), error => error.code === "55000");
  await assert.rejects(pool.query("DELETE FROM sales_quotations WHERE id=$1", [quote.id]), error => error.code === "55000");
  await assert.rejects(pool.query("TRUNCATE sales_quotation_requests"), error => error.code === "55000");
  const versionCount = Number((await pool.query("SELECT COUNT(*) AS n FROM sales_quotation_versions WHERE quotation_id=$1", [quote.id])).rows[0].n); assert.equal(versionCount, quote.revision);
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM inventory_movements WHERE company_id=$1", [company])).rows[0].n), 0);
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM settlement_payments WHERE company_id=$1", [company])).rows[0].n), 0);
  pass("quote versions and request records resist deletion; conversion never ships stock or posts cash");

  const counts = async () => (await pool.query(`SELECT
    (SELECT count(*)::int FROM sales_quotations WHERE company_id=$1) AS quotes,
    (SELECT count(*)::int FROM sales_quotation_lines WHERE company_id=$1) AS lines,
    (SELECT count(*)::int FROM sales_quotation_versions WHERE company_id=$1) AS versions,
    (SELECT count(*)::int FROM sales_quotation_requests WHERE company_id=$1) AS receipts,
    (SELECT count(*)::int FROM orders WHERE company_id=$1) AS orders,
    (SELECT count(*)::int FROM order_items WHERE company_id=$1) AS items,
    (SELECT count(*)::int FROM audit_logs WHERE company_id=$1) AS audits`, [company])).rows[0];
  const parallelCreate = create(), beforeParallel = await counts();
  const parallel = await Promise.all(Array.from({ length: 6 }, () => mutate(parallelCreate)));
  assert.equal(new Set(parallel.map(result => result.quotation.id)).size, 1); assert.equal(parallel.filter(result => result.replayed === true).length, 5);
  const afterParallel = await counts(); assert.equal(afterParallel.quotes, beforeParallel.quotes + 1);
  assert.equal(afterParallel.versions, beforeParallel.versions + 1); assert.equal(afterParallel.receipts, beforeParallel.receipts + 1); assert.equal(afterParallel.audits, beforeParallel.audits + 1);
  await reject(mutate(parallelCreate, other), "quotation_idempotency_conflict");
  assert.deepEqual(await counts(), afterParallel);
  pass("six simultaneous same-key creations share one committed quotation and actor-bound receipt, version and audit");

  let replayQuote = parallel[0].quotation;
  const commands = [];
  const perform = async (payload, who = employee) => { const result = await mutate(payload, who); commands.push({ payload, who, response: result.quotation }); replayQuote = result.quotation; return result; };
  await perform(create({ action: "edit", id: replayQuote.id, revision: replayQuote.revision, reason: "重放测试编辑", notes: "第二版快照" }));
  await perform(action("submit", replayQuote));
  const returnedRequest = action("return", replayQuote); await perform(returnedRequest, actor);
  await perform(action("submit", replayQuote));
  const approveRequest = action("approve", replayQuote); await perform(approveRequest, actor);
  const conversionRequest = action("convert", replayQuote, { orderDate: today });
  const conversions = await Promise.all(Array.from({ length: 6 }, () => mutate(conversionRequest)));
  assert.equal(new Set(conversions.map(result => result.quotation.convertedOrderId)).size, 1);
  assert.equal(conversions.filter(result => result.replayed).length, 5);
  const afterConversion = await counts();
  for (const command of commands) {
    const result = await mutate(command.payload, command.who); assert.equal(result.replayed, true); assert.deepEqual(result.quotation, command.response);
  }
  assert.deepEqual(await counts(), afterConversion);
  await reject(mutate({ ...commands[0].payload, requestId: randomUUID() }), "quotation_revision_conflict");
  await reject(mutate(approveRequest, { ...actor, canApprove: false }), "quotation_approval_forbidden");
  await reject(mutate(returnedRequest, { ...actor, canApprove: false }), "quotation_approval_forbidden");
  const cancelledDraft = (await mutate(create())).quotation, cancelRequest = action("cancel", cancelledDraft);
  const cancelledResult = await mutate(cancelRequest); assert.equal(cancelledResult.quotation.status, "cancelled");
  const afterCancel = await counts(); assert.equal((await mutate(cancelRequest)).replayed, true); assert.deepEqual(await counts(), afterCancel);
  pass("all quotation actions replay their original revision after later transitions; simultaneous conversion creates one real order");

  const invalidRequest = create({ customerId: foreignCustomer }), beforeInvalid = await counts();
  await reject(mutate(invalidRequest), "quotation_customer_invalid"); assert.deepEqual(await counts(), beforeInvalid);
  assert.equal(Boolean((await mutate({ ...invalidRequest, customerId: customer })).replayed), false);
  const beforeLateFailure = await counts(), failedCreate = create();
  await pool.query(`CREATE FUNCTION test_fail_quotation_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated injected quotation receipt failure' USING ERRCODE='23514'; END; $$;
    CREATE TRIGGER test_fail_quotation_receipt BEFORE INSERT ON sales_quotation_requests FOR EACH ROW EXECUTE FUNCTION test_fail_quotation_receipt()`);
  await assert.rejects(mutate(failedCreate), error => error.code === "23514"); assert.deepEqual(await counts(), beforeLateFailure);
  await pool.query("DROP TRIGGER test_fail_quotation_receipt ON sales_quotation_requests; DROP FUNCTION test_fail_quotation_receipt()");
  let rollbackQuote = (await mutate(failedCreate)).quotation;
  rollbackQuote = (await mutate(action("submit", rollbackQuote))).quotation; rollbackQuote = (await mutate(action("approve", rollbackQuote), actor)).quotation;
  const failedConvert = action("convert", rollbackQuote, { orderDate: today }), beforeFailedConvert = await counts();
  await pool.query(`CREATE FUNCTION test_fail_quotation_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated injected quotation receipt failure' USING ERRCODE='23514'; END; $$;
    CREATE TRIGGER test_fail_quotation_receipt BEFORE INSERT ON sales_quotation_requests FOR EACH ROW EXECUTE FUNCTION test_fail_quotation_receipt()`);
  await assert.rejects(mutate(failedConvert), error => error.code === "23514"); assert.deepEqual(await counts(), beforeFailedConvert);
  assert.equal((await getQuotation(db, company, rollbackQuote.id)).status, "approved");
  await pool.query("DROP TRIGGER test_fail_quotation_receipt ON sales_quotation_requests; DROP FUNCTION test_fail_quotation_receipt()");
  assert.equal((await mutate(failedConvert)).quotation.status, "converted");
  pass("validation and late receipt failures roll back quotation, versions, order lines and audit; same-key corrected retry remains usable");

  await pool.query("UPDATE users SET must_change_password=0 WHERE id IN ($1,$2,$3)", [userId, employeeId, otherId]);
  const viewerId = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('quote-viewer','报价只读',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'viewer')", [company, viewerId]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(userId), employeeCookie = await session(employeeId), otherCookie = await session(otherId), viewerCookie = await session(viewerId);
  const { GET, POST } = await import("../app/api/quotations/route.ts");
  const origin = "http://127.0.0.1:3001", url = `${origin}/api/quotations`;
  const req = (body, cookie = employeeCookie, sentOrigin = origin) => new Request(url, { method: "POST", headers: { Cookie: cookie, Origin: sentOrigin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const expect = async (promise, status, code) => { const response = await promise, data = await response.json(); assert.equal(response.status, status, JSON.stringify(data)); if (code) assert.equal(data.code, code); return data; };
  const httpRequest = create();
  const httpCreated = await expect(POST(req(httpRequest)), 201); assert.equal(httpCreated.ok, true); assert.equal(httpCreated.replayed, false);
  const httpReplayResponse = await POST(req(httpRequest)); assert.equal(httpReplayResponse.status, 200);
  assert.equal((await httpReplayResponse.json()).replayed, true);
  await expect(POST(req(httpRequest, otherCookie)), 409, "quotation_idempotency_conflict");
  await expect(POST(req({ ...httpRequest, notes: "同key内容变化" })), 409, "quotation_idempotency_conflict");
  await expect(POST(req(create(), viewerCookie)), 403, "permission_denied");
  await expect(POST(req({ ...httpRequest, companyId: foreign })), 403, "company_access_denied");
  await expect(POST(req(create(), employeeCookie, "https://untrusted.invalid")), 403, "invalid_origin");
  await expect(GET(new Request(`${url}?companyId=${foreign}&id=${httpCreated.quotation.id}`, { headers: { Cookie: employeeCookie } })), 403, "company_access_denied");
  await expect(POST(req(create({ requestId: "bad" }))), 400, "quotation_request_invalid");
  await expect(POST(req(create({ requestId: undefined }))), 400, "invalid_text");
  const submitHttp = action("submit", httpCreated.quotation);
  const submittedHttp = await expect(POST(req(submitHttp)), 200);
  await expect(POST(req({ ...submitHttp, requestId: randomUUID() })), 409, "quotation_revision_conflict");
  await expect(POST(req(action("approve", submittedHttp.quotation))), 403, "quotation_approval_forbidden");
  const approvalHttp = action("approve", submittedHttp.quotation);
  await expect(POST(req(approvalHttp, ownerCookie)), 200);
  await pool.query("UPDATE company_members SET role='viewer' WHERE company_id=$1 AND user_id=$2", [company, userId]);
  try { await expect(POST(req(approvalHttp, ownerCookie)), 403, "permission_denied"); }
  finally { await pool.query("UPDATE company_members SET role='owner' WHERE company_id=$1 AND user_id=$2", [company, userId]); }
  pass("real quotation handlers enforce origin, read/write/approval roles, current membership, company and stable conflict codes on replay");

  const malformed = new Request(url, { method: "POST", headers: { Cookie: employeeCookie, Origin: origin, "Content-Type": "application/json" }, body: '{"companyId":' });
  const beforeMalformed = await counts(); await expect(POST(malformed), 400, "invalid_json"); assert.deepEqual(await counts(), beforeMalformed);
  for (const [databaseCode, status, publicCode] of [["23503", 409, "quotation_reference_conflict"], ["23505", 409, "quotation_duplicate_conflict"], ["22003", 400, "quotation_amount_out_of_range"]]) {
    // Fail at the last receipt write to verify both the real PG mapping and
    // complete rollback without leaking PostgreSQL internal messages.
    await pool.query(`CREATE FUNCTION test_quotation_http_mapping() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'private internal database detail' USING ERRCODE='${databaseCode}'; END; $$;
      CREATE TRIGGER test_quotation_http_mapping BEFORE INSERT ON sales_quotation_requests FOR EACH ROW EXECUTE FUNCTION test_quotation_http_mapping()`);
    const beforeMappedError = await counts(); const result = await expect(POST(req(create())), status, publicCode);
    assert.ok(!JSON.stringify(result).includes("private internal")); assert.deepEqual(await counts(), beforeMappedError);
    await pool.query("DROP TRIGGER test_quotation_http_mapping ON sales_quotation_requests; DROP FUNCTION test_quotation_http_mapping()");
  }
  pass("malformed JSON is a definite 400; mapped PostgreSQL failures have stable public codes and leave no partial rows");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated quotation validation database"); }
  await admin.end();
}
