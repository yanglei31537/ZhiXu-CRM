import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-quotation-output-validation")) throw new Error("Requires --confirm-isolated-quotation-output-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is accepted");
const name = `zhixu_validation_quote_output_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_quote_output_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External requests are prohibited during isolated quotation output validation"); };
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  pool.on("error", error => console.error(`Isolated output database error: ${error.code ?? "unknown"}`));
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutateQuotation } = await import("../lib/quotation-service.ts");
  const { generateQuotationOutput } = await import("../lib/quotation-output.ts");
  const { ensureDatabase } = await import("../db/runtime.ts");
  const { GET } = await import("../app/api/quotations/document/route.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number,invoice_address,phone) VALUES ('当前抬头公司','TESTCOMPANY0000001','当前地址','4000000000')");
  const foreign = await insert("INSERT INTO companies(name,tax_number) VALUES ('其他公司','TESTCOMPANY0000002')");
  const owner = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('output-owner','输出审核人',0)");
  const viewer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('output-viewer','只读不可导出',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'viewer'),($4,$2,'owner')", [companyId, owner, viewer, foreign]);
  const actor = { id: owner, displayName: "输出审核人", canApprove: true };
  const group = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'OG','原客户集团')", [companyId]);
  const customer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'OC','原客户名称')", [companyId, group]);
  const product = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'00123',$2,'件',0.13)", [companyId, '<script>alert("x")</script>原商品']);
  const today = businessToday();
  const create = overrides => ({ companyId, action: "create", requestId: randomUUID(), customerId: customer, quoteDate: today, validUntil: today, taxRate: "0.13", notes: "原始条款", lines: [{ productId: product, unit: "件", quantity: "3", unitPrice: "113", notes: '=HYPERLINK("evil")' }], ...overrides });
  let quote = (await mutateQuotation(db, companyId, actor, create())).quotation;
  const first = structuredClone(quote);
  await pool.query("UPDATE customers SET name='新的客户名称' WHERE id=$1", [customer]);
  await pool.query("UPDATE products SET name='新商品名称' WHERE id=$1", [product]);
  quote = (await mutateQuotation(db, companyId, actor, create({ action: "edit", id: quote.id, revision: quote.revision, reason: "输出验证修改草稿", notes: "第二版条款", lines: [{ productId: product, unit: "件", quantity: "1", unitPrice: "113" }] }))).quotation;
  const input = (format = "html", revision = first.revision, id = first.id, company = companyId) => ({ companyId: company, id, revision, format });
  const old = await generateQuotationOutput(db, input(), actor);
  assert.ok(old.body.includes("原客户名称")); assert.ok(!old.body.includes("新的客户名称")); assert.ok(old.body.includes("原始条款"));
  assert.ok(old.body.includes("&lt;script&gt;")); assert.ok(!old.body.includes('<script>')); assert.ok(old.body.includes("339.00"));
  const latest = await generateQuotationOutput(db, input("html", quote.revision), actor);
  assert.ok(latest.body.includes("新的客户名称")); assert.ok(latest.body.includes("第二版条款"));
  assert.notEqual(old.snapshotHash, latest.snapshotHash);
  pass("historical customer and product identities, prices, notes and exact amounts remain immutable after edits");

  const csv = await generateQuotationOutput(db, input("csv"), actor);
  assert.equal(csv.body.charCodeAt(0), 0xfeff); assert.ok(csv.body.includes('"\'=HYPERLINK(""evil"")"'));
  assert.ok(csv.body.includes('"113.0000","13%","300.00","39.00","339.00"')); assert.equal(csv.rowCount, 1);
  const audit = (await pool.query("SELECT detail_json FROM audit_logs WHERE company_id=$1 AND action='export' ORDER BY id DESC LIMIT 1", [companyId])).rows[0].detail_json;
  const parsed = typeof audit === "string" ? JSON.parse(audit) : audit;
  assert.equal(parsed.revision, first.revision); assert.equal(parsed.snapshotHash, csv.snapshotHash); assert.equal(parsed.actualPrintingConfirmed, false);
  pass("BOM CSV preserves original detail and neutralizes formulas; audit identifies generated revision without claiming actual printing");

  await assert.rejects(generateQuotationOutput(db, input("html", 9999), actor), error => error.code === "quotation_output_not_found");
  await assert.rejects(generateQuotationOutput(db, input("html", first.revision, first.id, foreign), actor), error => error.code === "quotation_output_not_found");
  const corrupt = (await mutateQuotation(db, companyId, actor, create())).quotation;
  await pool.query("INSERT INTO sales_quotation_versions(company_id,quotation_id,revision,action,reason,snapshot_json,actor_user_id) VALUES ($1,$2,999,'create','隔离损坏快照验证',$3::jsonb,$4)", [companyId, corrupt.id, JSON.stringify({ ...corrupt, revision: 999, lines: [] }), owner]);
  await assert.rejects(generateQuotationOutput(db, input("html", 999, corrupt.id), actor), error => error.code === "quotation_output_snapshot_invalid");
  pass("missing, cross-company and damaged historical versions fail explicitly without falling back to current records");

  for (const action of ["submit", "approve", "cancel"]) quote = (await mutateQuotation(db, companyId, actor, { companyId, action, requestId: randomUUID(), id: quote.id, revision: quote.revision, reason: "隔离验证输出状态标记" })).quotation;
  const cancelled = await generateQuotationOutput(db, input(), actor);
  assert.ok(cancelled.body.includes("当前报价已作废")); assert.ok(cancelled.body.includes("未经批准")); assert.ok(cancelled.body.includes("此为历史版本"));
  const expired = (await mutateQuotation(db, companyId, actor, create({ quoteDate: "2020-01-01", validUntil: "2020-01-31" }))).quotation;
  assert.ok((await generateQuotationOutput(db, input("html", expired.revision, expired.id), actor)).body.includes("已过有效期"));
  pass("draft, superseded, cancelled and expired states cannot masquerade as a current approved quotation");

  const many = (await mutateQuotation(db, companyId, actor, create({ lines: Array.from({ length: 200 }, (_, index) => ({ productId: product, unit: "件", quantity: "0.0001", unitPrice: "150", notes: `第 ${index + 1} 行` })) }))).quotation;
  const pages = await generateQuotationOutput(db, input("html", many.revision, many.id), actor);
  assert.equal(pages.rowCount, 200); assert.equal((pages.body.match(/class="quote-line"/g) || []).length, 200); assert.ok(pages.body.includes("第 200 行"));
  assert.ok(pages.body.includes("thead{display:table-header-group}")); assert.ok(pages.body.includes("@page{size:A4 portrait"));
  pass("all 200 saved lines survive printable pagination without silently dropping lines or recalculating rounded totals");

  const held = {};
  held.started = new Promise(resolve => { held.markStarted = resolve; }); held.release = new Promise(resolve => { held.allow = resolve; });
  const paused = { transaction: callback => db.transaction(tx => callback({ prepare(sql) {
    const statement = tx.prepare(sql);
    if (!sql.startsWith("SELECT v.snapshot_json")) return statement;
    return { bind(...values) { const bound = statement.bind(...values); return { async first() { const value = await bound.first(); held.markStarted(); await held.release; return value; } }; } };
  } })) };
  const outputPromise = generateQuotationOutput(paused, input(), actor);
  await held.started;
  try { await pool.query("UPDATE companies SET name='并发之后的新抬头' WHERE id=$1", [companyId]); } finally { held.allow(); }
  const before = await outputPromise, after = await generateQuotationOutput(db, input(), actor);
  assert.ok(before.body.includes("当前抬头公司")); assert.ok(!before.body.includes("并发之后的新抬头")); assert.ok(after.body.includes("并发之后的新抬头"));
  assert.equal(before.snapshotHash, after.snapshotHash); assert.ok(after.body.includes("当前公司资料"));
  pass("concurrent company edits cannot mix read snapshots; header provenance is current while version hash stays stable");

  await ensureDatabase();
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const cookie = await session(owner), viewerCookie = await session(viewer);
  const request = (params, auth = cookie) => new Request(`http://127.0.0.1:3001/api/quotations/document?${new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]))}`, { headers: auth ? { Cookie: auth } : {} });
  const expectedHttp = async (req, status) => { const previousError = console.error; let response; try { console.error = () => {}; response = await GET(req); } finally { console.error = previousError; } assert.equal(response.status, status, await response.text()); };
  await expectedHttp(request(input(), ""), 401);
  await expectedHttp(request(input(), viewerCookie), 403);
  await expectedHttp(request(input("html", first.revision, first.id, foreign), viewerCookie), 403);
  await expectedHttp(request(input("html", first.revision, first.id, foreign)), 404);
  const response = await GET(request(input())); assert.equal(response.status, 200);
  assert.ok(response.headers.get("cache-control").includes("no-store")); assert.ok(response.headers.get("content-security-policy").includes("sandbox allow-modals"));
  assert.equal(response.headers.get("x-content-type-options"), "nosniff"); assert.equal(response.headers.get("x-quotation-revision"), String(first.revision));
  const download = await GET(request(input("csv"))); assert.equal(download.status, 200); assert.ok(download.headers.get("content-disposition").startsWith("attachment;"));
  assert.deepEqual(Array.from(new Uint8Array(await download.arrayBuffer()).slice(0, 3)), [0xef, 0xbb, 0xbf]);
  pass("real cookie routes enforce login, company membership, export permission and hardened no-store document headers");

  const businessSnapshot = async () => (await pool.query(`SELECT jsonb_build_object(
    'quotes',(SELECT jsonb_agg(to_jsonb(q) ORDER BY id) FROM sales_quotations q WHERE company_id=$1),
    'lines',(SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM sales_quotation_lines l WHERE company_id=$1),
    'versions',(SELECT jsonb_agg(to_jsonb(v) ORDER BY id) FROM sales_quotation_versions v WHERE company_id=$1),
    'orders',(SELECT count(*) FROM orders WHERE company_id=$1),'stock',(SELECT count(*) FROM inventory_movements WHERE company_id=$1),
    'payments',(SELECT count(*) FROM settlement_payments WHERE company_id=$1),'invoices',(SELECT count(*) FROM invoice_requests WHERE company_id=$1)) AS value`, [companyId])).rows[0].value;
  const unchanged = await businessSnapshot(); await generateQuotationOutput(db, input(), actor); await generateQuotationOutput(db, input("csv"), actor);
  assert.deepEqual(await businessSnapshot(), unchanged);
  const audits = Number((await pool.query("SELECT count(*) AS n FROM audit_logs WHERE company_id=$1", [companyId])).rows[0].n);
  await pool.query("CREATE FUNCTION test_output_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='export' THEN RAISE EXCEPTION 'isolated output audit failure' USING ERRCODE='23514'; END IF; RETURN NEW; END; $$; CREATE TRIGGER test_output_audit_failure BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_output_audit_failure()");
  await assert.rejects(generateQuotationOutput(db, input(), actor), error => error.code === "23514");
  assert.equal(Number((await pool.query("SELECT count(*) AS n FROM audit_logs WHERE company_id=$1", [companyId])).rows[0].n), audits);
  assert.deepEqual(await businessSnapshot(), unchanged);
  pass("output changes no business document, inventory, money or invoice; failed generation audit rolls back and yields no success receipt");
  console.log(`Quotation output isolated SQL validation passed: ${checks} groups`);
} catch (error) {
  console.error(`Quotation output validation failed: ${error.code || error.name}: ${error.message}`); process.exitCode = 1;
} finally {
  globalThis.fetch = realFetch;
  if (globalThis.__systemManagementPool && globalThis.__systemManagementPool !== pool) await globalThis.__systemManagementPool.end().catch(() => {});
  if (pool) await pool.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
  if (created) console.log("Removed isolated quotation output validation database");
}
