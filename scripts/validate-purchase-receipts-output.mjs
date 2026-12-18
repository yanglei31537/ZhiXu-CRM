/** Creates only an exact randomly named local validation DB; no external calls or user-data writes. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
if (!process.argv.includes("--confirm-isolated-purchase-receipt-output-validation")) throw new Error("Explicit isolated purchase receipt output validation flag required");
const original = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(original.hostname) && original.port === "55432", "Only local PostgreSQL port 55432 is accepted");
const name = `zhixu_validation_receipt_output_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_receipt_output_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 }), savedFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External network forbidden in isolated output validation"); };
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
function csvRecords(csv) {
  const rows = []; let row = [], cell = "", quoted = false;
  for (let i = csv.charCodeAt(0) === 0xfeff ? 1 : 0; i < csv.length; i++) {
    const c = csv[i];
    if (c === '"') { if (quoted && csv[i + 1] === '"') { cell += '"'; i++; } else quoted = !quoted; }
    else if (!quoted && c === ',') { row.push(cell); cell = ""; }
    else if (!quoted && c === '\n') { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  return rows.slice(1).map(values => Object.fromEntries(rows[0].map((key, index) => [key, values[index]])));
}
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { postInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const { getPurchaseReceipts } = await import("../lib/purchase-receipts-service.ts");
  const { parsePurchaseReceiptsQuery } = await import("../lib/purchase-receipts-input.ts");
  const { generatePurchaseReceiptOutput, parsePurchaseReceiptOutput } = await import("../lib/purchase-receipts-output.ts");
  const { GET } = await import("../app/api/purchasing/receipts/output/route.ts");
  const permissions = ["suppliers.read", "inventory.read", "reports.export"];
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('receipt-bootstrap','隔离启动占位','platform_admin',0)");
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('收货输出隔离验证公司','TESTCOMPANY0000001')"), foreign = await insert("INSERT INTO companies(name,tax_number) VALUES ('其他隔离公司','TESTCOMPANY0000002')");
  const owner = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('receipt-output-owner','当前收货人',0)"), viewer = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('receipt-output-viewer','无导出权限',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'operator'),($4,$2,'owner')", [companyId, owner, viewer, foreign]);
  const actor = { id: owner, displayName: "当前收货人" }, supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'SUP%_','验证供应商')", [companyId]),
    warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'WARE','验证仓库',1)", [companyId]),
    productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'00012%_',$2,'件',0.13)", [companyId, '<script>bad()</script>原商品']);
  const call = body => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  let order = (await call({ action: "create", supplierId, warehouseId, orderDate: "2016-01-01", lines: [{ productId, quantity: "3", unitPrice: "0.333333", taxRate: "0.13" }] })).order;
  order = (await call({ action: "approve", id: order.id, revision: order.revision })).order;
  const receipts = [];
  for (const businessDate of ["2026-01-02", "2026-02-02", "2026-02-03"]) {
    const result = await call({ action: "receive", id: order.id, revision: order.revision, businessDate, notes: ' \t=HYPERLINK("evil.invalid")', lines: [{ purchaseOrderLineId: order.lines[0].id, quantity: "1", batchNumber: "B1" }] });
    order = result.order; receipts.push(result.receipt);
  }
  const receiptId = receipts[1].id, sourceLineId = Number((await pool.query("SELECT id FROM purchase_receipt_lines WHERE receipt_id=$1", [receiptId])).rows[0].id);
  const postReturn = (quantity, date = "2026-04-01") => postInventoryReturn(db, companyId, actor, { companyId, action: "post", requestId: randomUUID(), sourceType: "purchase_receipt", sourceId: receiptId, businessDate: date, reason: "真实隔离验收退货依据", lines: [{ sourceLineId, quantity }] }, applyReturnCredit);
  await postReturn("0.5");
  const input = (values = {}) => parsePurchaseReceiptOutput(new URLSearchParams({ companyId: String(companyId), ...values }));
  const output = (values = {}, useDb = db) => generatePurchaseReceiptOutput(useDb, input(values), actor, permissions);
  const detail = await output({ id: String(receiptId), scope: "detail" }), records = csvRecords(detail.body);
  assert.equal(detail.rowCount, 2); assert.equal(detail.documentCount, 1); assert.equal(detail.receiptLineCount, 1); assert.equal(detail.returnLineCount, 1);
  const receiptLine = records.find(r => r["记录类型(收货与退货请分区汇总)"] === "原收货行"), returnLine = records.find(r => r["退货单号"]);
  assert.equal(receiptLine["该记录未税金额"], "0.34"); assert.equal(receiptLine["该记录税额"], "0.05"); assert.equal(receiptLine["该记录含税金额"], "0.39");
  assert.equal(returnLine["该记录未税金额"], "0.17"); assert.equal(returnLine["该记录税额"], "0.03"); assert.equal(returnLine["该记录业务日期"], "2026-04-01"); assert.equal(detail.body.charCodeAt(0), 0xfeff);
  pass("real partial-receipt cumulative rounding retains original 0.34/0.05/0.39 and separate later return 0.17/0.03");

  const filtersToCheck = [{}, { dateFrom: "2026-02-01", dateTo: "2026-02-28" }, { returnState: "partial" }, { returnState: "none" }, { supplierId: String(supplierId), warehouseId: String(warehouseId) }, { purchaseOrderId: String(order.id) }, { q: "%_" }, { q: "00012%_" }, { q: "never-existing" }, { dateFrom: "2016-01-01", dateTo: "2016-12-31" }];
  for (const filters of filtersToCheck) {
    const listing = await getPurchaseReceipts(db, parsePurchaseReceiptsQuery(new URLSearchParams({ companyId: String(companyId), pageSize: "1", ...filters })), permissions), exported = await output(filters);
    assert.equal(exported.documentCount, listing.total); assert.equal(exported.rowCount, listing.total);
    if (listing.receipts.length) assert.equal(csvRecords(exported.body)[0]["收货单ID"], String(listing.receipts[0].id));
  }
  const feb = await output({ dateFrom: "2026-02-01", dateTo: "2026-02-28", scope: "detail" }); assert.equal(feb.documentCount, 2); assert.equal(feb.receiptLineCount, 2); assert.equal(feb.returnLineCount, 1); assert.ok(feb.body.includes("2026-04-01"));
  pass("all matched receipts export across pages with exactly shared literal filters and receipt-date rather than PO-date selection");

  await pool.query("UPDATE suppliers SET name='当前已更名供应商',status='archived' WHERE id=$1", [supplierId]);
  await pool.query("UPDATE warehouses SET name='当前已更名仓库',status='archived' WHERE id=$1", [warehouseId]);
  await pool.query("UPDATE products SET name='不应替代原快照',status='archived' WHERE id=$1", [productId]);
  const historical = await output({ id: String(receiptId), format: "html" });
  assert.ok(historical.body.includes("&lt;script&gt;bad()&lt;/script&gt;原商品")); assert.ok(!historical.body.includes("不应替代原快照")); assert.ok(historical.body.includes("当前已更名供应商")); assert.ok(historical.body.includes("已停用")); assert.ok(historical.body.includes("当前公司资料"));
  const protectedCsv = await output({ id: String(receiptId) }); assert.ok(protectedCsv.body.includes("'=HYPERLINK") || protectedCsv.body.includes("' \t=HYPERLINK"));
  pass("renamed or inactive catalog references remain visible, current names are labelled and original product identity survives escaped output");

  for (const permission of permissions) await assert.rejects(generatePurchaseReceiptOutput(db, input({ id: String(receiptId) }), actor, permissions.filter(p => p !== permission)), e => e.status === 403);
  await assert.rejects(generatePurchaseReceiptOutput(db, parsePurchaseReceiptOutput(new URLSearchParams({ companyId: String(foreign), id: String(receiptId) })), actor, permissions), e => e.status === 404);
  const empty = await output({ q: "unmatched-output-query" }); assert.equal(empty.rowCount, 0); assert.equal(csvRecords(empty.body).length, 0); assert.ok(empty.body.includes("原收货税额"));
  assert.ok(!detail.body.includes("paidAmount")); assert.ok(!detail.body.includes("退款待付金额"));
  pass("service enforces each permission and company scope, allows nonfinancial export without reports.read and emits empty-file headers");

  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(owner), viewerCookie = await session(viewer);
  const request = (extra = {}, cookie = ownerCookie) => new Request(`http://127.0.0.1:3001/api/purchasing/receipts/output?${new URLSearchParams({ companyId: String(companyId), id: String(receiptId), ...extra })}`, { headers: cookie ? { Cookie: cookie } : {} });
  for (const [req, status] of [[request({}, ""), 401], [request({}, viewerCookie), 403], [request({ companyId: String(foreign) }), 404], [request({ page: "1" }), 400]]) { const r = await GET(req); assert.equal(r.status, status); assert.match(r.headers.get("cache-control"), /no-store/); }
  for (const format of ["csv", "html"]) {
    const r = await GET(request({ format })); assert.equal(r.status, 200, await r.clone().text()); assert.match(r.headers.get("cache-control"), /no-store/); assert.equal(r.headers.get("X-Receipt-Id"), String(receiptId)); assert.equal(r.headers.get("X-Output-Company-Id"), String(companyId));
    const bytes = new Uint8Array(await r.arrayBuffer()); assert.equal(bytes.byteLength, Number(r.headers.get("X-Output-Byte-Count"))); assert.match(r.headers.get("content-security-policy"), /script-src 'none'/); if (format === "html") assert.match(r.headers.get("content-security-policy"), /sandbox allow-modals/); else assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  }
  pass("actual route authentication, tenant isolation, rejected parameters, no-store, CSP, BOM and identity/count/byte headers agree");

  // The read transaction has no row locks: a concurrent return may commit, but the file must not mix snapshots.
  await pool.query("UPDATE products SET status='active' WHERE id=$1", [productId]); await pool.query("UPDATE warehouses SET status='active' WHERE id=$1", [warehouseId]); await pool.query("UPDATE suppliers SET status='active' WHERE id=$1", [supplierId]);
  const held = {}; held.started = new Promise(resolve => { held.start = resolve; }); held.release = new Promise(resolve => { held.allow = resolve; });
  const paused = { transaction: callback => db.transaction(tx => callback({ prepare(sql) { const statement = tx.prepare(sql); if (!sql.startsWith("SELECT r.id,r.business_date")) return statement; return { bind(...values) { const bound = statement.bind(...values); return { async all() { const result = await bound.all(); held.start(); await held.release; return result; } }; } }; } })) };
  const pending = output({ id: String(receiptId) }, paused); await held.started;
  try { await postReturn("0.1", "2026-04-02"); } finally { held.allow(); }
  const before = await pending, after = await output({ id: String(receiptId) }); assert.equal(before.returnLineCount, 1); assert.equal(after.returnLineCount, 2); assert.notEqual(before.snapshotHash, after.snapshotHash);
  assert.equal(csvRecords(before.body).find(r => r["记录类型(收货与退货请分区汇总)"] === "原收货行")["原收货行当前累计退货数量"], "0.500000");
  pass("concurrent return cannot mix original-line cumulative quantities and current-return sections or their audit hash");

  const business = async () => (await pool.query("SELECT jsonb_build_object('receipts',(SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM purchase_receipts r),'lines',(SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM purchase_receipt_lines l),'stock',(SELECT jsonb_agg(to_jsonb(b) ORDER BY id) FROM inventory_balances b),'movements',(SELECT count(*) FROM inventory_movements),'credits',(SELECT count(*) FROM settlement_return_credits),'payments',(SELECT count(*) FROM settlement_payments),'bills',(SELECT count(*) FROM settlement_bills),'invoices',(SELECT count(*) FROM invoice_requests)) AS value")).rows[0].value;
  const unchanged = await business(); await output(); await output({ id: String(receiptId), format: "html" }); assert.deepEqual(await business(), unchanged);
  const detailJson = (await pool.query("SELECT detail_json FROM audit_logs WHERE action='export' AND entity_type='purchase_receipt' ORDER BY id DESC LIMIT 1")).rows[0].detail_json;
  const audit = typeof detailJson === "string" ? JSON.parse(detailJson) : detailJson; assert.equal(audit.dateBasis, "receipt_business_date"); assert.equal(audit.returnsBasis, "current_at_generation"); assert.equal(audit.actualPrintingConfirmed, false); assert.equal(audit.financialLedgerIncluded, false); assert.equal(audit.returnLineCount, 2);
  pass("output mutates only truthful generation audit, never original stock/receipt/credit/cash/bill/invoice data");

  const previousName = (await pool.query("SELECT name FROM companies WHERE id=$1", [companyId])).rows[0].name;
  await pool.query("UPDATE companies SET name=$1 WHERE id=$2", ["汉".repeat(3_000_000), companyId]);
  await assert.rejects(output(), e => e.status === 413 && e.code === "purchase_receipt_output_size_limit");
  await pool.query("UPDATE companies SET name=$1 WHERE id=$2", [previousName, companyId]);
  pass("actual UTF-8 output larger than 8 MiB fails entirely without a truncated success response");

  const count = Number((await pool.query("SELECT count(*) AS n FROM audit_logs WHERE action='export'")).rows[0].n);
  await pool.query("CREATE FUNCTION test_receipt_output_audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='export' THEN RAISE EXCEPTION 'isolated output audit failure' USING ERRCODE='23514'; END IF; RETURN NEW; END; $$; CREATE TRIGGER test_receipt_output_audit_fail BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_receipt_output_audit_fail()");
  await assert.rejects(output({ id: String(receiptId) }), e => e.code === "23514"); assert.equal(Number((await pool.query("SELECT count(*) AS n FROM audit_logs WHERE action='export'")).rows[0].n), count);
  pass("generation audit failure rolls back and cannot return a purported successful file");
  console.log(`Purchase receipt output isolated validation passed: ${checks} groups`);
} catch (error) { console.error(`Receipt output validation failed: ${error.code || error.name}: ${error.message}`); process.exitCode = 1; }
finally {
  globalThis.fetch = savedFetch;
  if (globalThis.__systemManagementPool && globalThis.__systemManagementPool !== pool) await globalThis.__systemManagementPool.end().catch(() => {});
  if (pool) await pool.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end(); if (created) console.log("Removed exact isolated purchase receipt output validation database");
}
