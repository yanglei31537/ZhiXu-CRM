import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-order-correction-validation")) throw new Error("Requires --confirm-isolated-order-correction-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is accepted");
const name = `zhixu_validation_correction_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_correction_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("VALIDATION FORBIDS EXTERNAL HTTP"); };
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 6 });
  pool.on("error", error => console.error(`Isolated correction database error: ${error.code ?? "unknown"}`));
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = new PostgresDatabase(pool);
  const { PUT } = await import("../app/api/orders/[id]/route.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('校正精度隔离验证','TESTCOMPANY0000001')");
  const otherCompanyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('校正精度其他公司','TESTCOMPANY0000002')");
  const owner = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('correction-owner','校正审核人',0)");
  const viewer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('correction-viewer','只读人员',0)");
  const foreignOwner = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('correction-foreign','其他公司管理员',0)");
  await insert("INSERT INTO users(username,display_name,must_change_password,global_role) VALUES ('validation-platform','隔离初始化管理员',0,'platform_admin')");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'viewer'),($4,$5,'owner')", [companyId, owner, viewer, otherCompanyId, foreignOwner]);
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'C-G','校正客户集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C-C','校正采购主体')", [companyId, groupId]);
  const makeOrder = async ({ gross = "617283945050.00", net = gross, tax = "0.00", rate = "0", mode = "archive_only", invoice = "issued" } = {}) => insert(`INSERT INTO orders
    (company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,payment_status,migration_mode,invoice_status)
    VALUES ($1,$2,$3,$4,'2016-01-02',$5,$6,$7,$8,'stored','paid',$9,$10)`, [companyId, `CORRECT-${randomUUID()}`, groupId, customerId, net, tax, gross, rate, mode, invoice]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '20 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(owner), viewerCookie = await session(viewer), foreignCookie = await session(foreignOwner);
  const call = async (id, payload, expected = 200, cookie = ownerCookie, headers = {}) => {
    const request = new Request(`http://127.0.0.1:3001/api/orders/${id}`, { method: "PUT", headers: { Origin: "http://127.0.0.1:3001", Cookie: cookie, "Content-Type": "application/json", ...headers }, body: typeof payload === "string" ? payload : JSON.stringify(payload) });
    const errorLog = console.error; let response;
    try { console.error = () => {}; response = await PUT(request, { params: Promise.resolve({ id: String(id) }) }); } finally { console.error = errorLog; }
    const body = await response.json(); assert.equal(response.status, expected, JSON.stringify(body)); return body;
  };
  const header = async id => (await pool.query("SELECT revision,amount_excluding_tax::text net,tax_amount::text tax,amount_including_tax::text gross,tax_rate::text rate,invoice_status,payment_status FROM orders WHERE id=$1", [id])).rows[0];
  const rows = async id => (await pool.query(`SELECT id,product_code AS "productCode",product_name AS "productName",COALESCE(specification,'') AS specification,
    quantity::text AS quantity,COALESCE(unit,'') AS unit,unit_price::text AS "unitPrice",amount_excluding_tax::text AS "amountExcludingTax",
    tax_amount::text AS "taxAmount",amount_including_tax::text AS "amountIncludingTax",tax_rate::text AS "taxRate" FROM order_items WHERE order_id=$1 ORDER BY line_number,id`, [id])).rows;
  const audit = async id => (await pool.query("SELECT detail_json FROM audit_logs WHERE company_id=$1 AND entity_type='order' AND entity_id=$2 ORDER BY id DESC LIMIT 1", [companyId, String(id)])).rows[0]?.detail_json;
  const parse = value => typeof value === "string" ? JSON.parse(value) : value;

  const id = await makeOrder();
  await pool.query(`INSERT INTO order_items(company_id,order_id,line_number,product_code,product_name,specification,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    SELECT $1,$2,n,'C-P-'||n,'历史商品'||n,'原规格',1,'件',123456789.01,123456789.01,0,123456789.01,0 FROM generate_series(1,5000) AS n`, [companyId, id]);
  await pool.query("UPDATE order_items SET updated_at='2016-01-02 00:00:00' WHERE order_id=$1", [id]);
  const first = await call(id, { revision: 1, reason: "只校正客户来源编号", customerOrderNumber: "SOURCE-2016-5000" });
  assert.equal(first.revision, 2); assert.equal((await header(id)).gross, "617283945050.00");
  let detail = parse(await audit(id)); assert.equal(detail.beforeItems.length, 5000); assert.equal(detail.afterItems.length, 5000); assert.equal(detail.before.amountIncludingTax, "617283945050.00"); assert.equal(detail.after.amountIncludingTax, "617283945050.00"); assert.ok(!detail.changedFields.includes("items"));
  pass("5000 historical rows keep exact cents on header-only correction and retain full before/after audit snapshots");

  let items = await rows(id); items[4999].specification = "校正后的规格";
  await call(id, { revision: 2, reason: "仅校正最后一行规格", items, amountIncludingTax: "617283945050.00", taxRate: "0.000000" });
  assert.equal((await header(id)).gross, "617283945050.00"); assert.equal((await rows(id)).at(-1).specification, "校正后的规格");
  const touched = (await pool.query("SELECT COUNT(*)::integer n FROM order_items WHERE order_id=$1 AND updated_at<>'2016-01-02 00:00:00'", [id])).rows[0].n;
  assert.equal(touched, 1); detail = parse(await audit(id)); assert.equal(detail.beforeItems.length, 5000); assert.equal(detail.afterItems.length, 5000);
  pass("complete 5000-line submission edits only changed rows without rewriting 4999 untouched timestamps or rounding totals");

  const splitId = await makeOrder({ gross: "113.00", net: "99.99", tax: "13.01", rate: "0.13" });
  await pool.query(`INSERT INTO order_items(company_id,order_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    VALUES ($1,$2,1,'OLD-SPLIT','旧税额商品',999999999999.9999,'件',0,99.99,13.01,113,0.13)`, [companyId, splitId]);
  const splitItems = await rows(splitId); splitItems[0].specification = "保留原税额与数量";
  await call(splitId, { revision: 1, reason: "只更正描述不重新拆税", items: splitItems });
  assert.equal((await rows(splitId))[0].quantity, "999999999999.9999");
  assert.deepEqual(Object.fromEntries(Object.entries(await header(splitId)).filter(([key]) => ["net", "tax", "gross"].includes(key))), { net: "99.99", tax: "13.01", gross: "113.00" });
  splitItems[0].amountIncludingTax = "114.00";
  await call(splitId, { revision: 2, reason: "明确更正金额重新拆税", items: splitItems });
  assert.equal((await header(splitId)).net, "100.88"); assert.equal((await header(splitId)).tax, "13.12");
  pass("description edits preserve source tax allocation and 16-digit quantity; explicit money changes use exact half-up tax math");

  items = await rows(id);
  await call(id, { revision: 3, reason: "验证不会截断5001行", items: [...items, { ...items[0], id: 9999999 }] }, 400);
  for (const changes of [{ quantity: "1.00001" }, { unitPrice: "1.00001" }, { amountIncludingTax: "1.001" }, { taxRate: "0.1300001" }]) {
    await call(id, { revision: 3, reason: "验证多余小数不能舍入", items: [{ ...items[0], ...changes }, ...items.slice(1)] }, 400);
  }
  assert.equal((await header(id)).revision, 3); assert.equal((await rows(id)).length, 5000);
  pass("5001 rows and excessive input precision fail before writes without partial updates or silent truncation");

  const prefix = { revision: 3, reason: "验证请求实际字节上限", customerOrderNumber: "OVERSIZED" };
  await call(id, prefix, 413, ownerCookie, { "Content-Length": String(16 * 1024 * 1024 + 1) });
  await call(id, JSON.stringify({ ...prefix, padding: "x".repeat(16 * 1024 * 1024) }), 413, ownerCookie, { "Content-Length": "10" });
  await call(id, "[]", 400); assert.equal((await header(id)).revision, 3);
  pass("real route bounds both declared and actual body bytes at 16 MiB, including false length headers, before mutation");

  await call(id, { revision: 3, reason: "验证只读角色不能校正", customerOrderNumber: "DENIED" }, 403, viewerCookie);
  await call(id, { revision: 3, reason: "验证跨公司不能校正", customerOrderNumber: "DENIED" }, 403, foreignCookie);
  await call(id, { revision: 1, reason: "验证旧版本不能覆盖", customerOrderNumber: "STALE" }, 409);
  assert.equal((await header(id)).revision, 3);
  pass("real cookie permissions, company membership and optimistic revision prevent unauthorized or stale correction");

  const zeroId = await makeOrder({ gross: "0.00" });
  await pool.query(`INSERT INTO order_items(company_id,order_id,line_number,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    VALUES ($1,$2,1,'历史赠品',1,'件',0,0,0,0,0)`, [companyId, zeroId]);
  await call(zeroId, { revision: 1, reason: "历史赠品仅改来源号", customerOrderNumber: "GIFT-2016" });
  assert.equal((await header(zeroId)).gross, "0.00");
  for (const table of ["inventory_movements", "sales_shipments", "settlement_bills", "settlement_payments", "invoice_requests", "invoice_reconciliations"]) assert.equal((await pool.query(`SELECT COUNT(*)::integer n FROM ${table}`)).rows[0].n, 0, `${table} must not be replayed`);
  assert.equal((await header(id)).invoice_status, "issued"); assert.equal((await header(id)).payment_status, "paid");
  pass("zero-value historical gifts remain editable while archived issued/paid state creates no new invoice, cash, receivable or stock event");

  console.log(`ORDER CORRECTION PRECISION VALIDATION PASSED (${checks} groups)`);
} finally {
  globalThis.fetch = realFetch;
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated correction validation database."); }
  await admin.end();
}
