import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-inventory-ledger-validation")) throw new Error("Explicit isolated inventory ledger validation flag required");
const original = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(original.hostname) && original.port === "55432", "Only local development PostgreSQL 55432 is accepted");
const name = `zhixu_validation_ledger_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_ledger_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 }), savedFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External HTTP forbidden in isolated ledger validation"); };
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { getInventoryLedger, parseInventoryLedgerQuery } = await import("../lib/inventory-ledger-service.ts");
  const { postInventoryAdjustment } = await import("../lib/inventory-adjustment-service.ts");
  const { GET } = await import("../app/api/inventory-ledger/route.ts");
  const { GET: legacyGet } = await import("../app/api/inventory/route.ts");
  const { COMPANY_ROLES } = await import("../lib/auth.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('库存台账隔离验证','TESTCOMPANY0000001')"), foreign = await insert("INSERT INTO companies(name,tax_number) VALUES ('别家公司','TESTCOMPANY0000002')");
  const owner = await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('ledger-owner','库存所有者','platform_admin',0)"), operator = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('ledger-operator','库存操作员',0)");
  const reader = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('ledger-no-stock','无库存权限',0)");
  const noInventoryRole = COMPANY_ROLES.find(role => !role.permissions.includes("inventory.read")); assert.ok(noInventoryRole, "Need a non-inventory role for permission boundary");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'operator'),($1,$4,$5),($6,$2,'owner')", [companyId, owner, operator, reader, noInventoryRole.key ?? noInventoryRole.value ?? noInventoryRole.role, foreign]);
  const actor = { id: owner, displayName: "库存所有者" };
  const warehouse = (code, company = companyId) => insert("INSERT INTO warehouses(company_id,code,name,batch_managed,allow_negative_stock) VALUES ($1,$2,$2,1,1)", [company, code]);
  const w1 = await warehouse("W1"), w2 = await warehouse("W2"), wf = await warehouse("FOREIGN", foreign);
  const products = (await pool.query("INSERT INTO products(company_id,code,name,unit) SELECT $1,'LED-'||lpad(n::text,4,'0'),CASE WHEN n=0 THEN '含%百分号' WHEN n=1 THEN '含_下划线' WHEN n=2 THEN '含\\反斜线' ELSE '库存商品'||n::text END,'件' FROM generate_series(0,320) n RETURNING id,code,name", [companyId])).rows.sort((a,b) => a.code.localeCompare(b.code));
  const posted = [];
  for (let i = 0; i < products.length; i++) {
    const product = products[i], warehouseId = i % 2 === 0 ? w1 : w2, batchNumber = i === 0 ? "LOT%_\\" : `LOT${i}`, date = new Date(Date.UTC(2015, 0, 1 + ((i * 37) % 3650))).toISOString().slice(0, 10);
    const result = await postInventoryAdjustment(db, companyId, actor, { requestId: randomUUID(), warehouseId, productId: product.id, batchNumber, quantityDelta: i === 3 ? "999999999999.999999" : "5", unitCost: i === 3 ? "999999999999.999999" : "1.234567", businessDate: date, reason: "隔离验证合法库存调整" });
    posted.push({ documentId: result.document.id, documentNumber: result.document.documentNumber, productId: product.id, warehouseId, batchNumber, date });
  }
  for (const [index, quantityDelta] of [[0, "-6"], [1, "-5"]]) {
    const p = posted[index]; await postInventoryAdjustment(db, companyId, actor, { requestId: randomUUID(), warehouseId: p.warehouseId, productId: p.productId, batchNumber: p.batchNumber, quantityDelta, businessDate: "2025-01-01", reason: "隔离验证负数及零量余额", unitCost: "0" });
  }
  const foreignProduct = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'FOREIGN','外国公司商品','件')", [foreign]);
  await postInventoryAdjustment(db, foreign, actor, { requestId: randomUUID(), warehouseId: wf, productId: foreignProduct, batchNumber: "LOT%_\\", quantityDelta: "7", unitCost: "2", businessDate: "2025-01-01", reason: "异公司隔离库存数据" });
  const query = (mode = "movements", extra = {}, company = companyId, targetDb = db) => getInventoryLedger(targetDb, company, new URLSearchParams({ mode, page: "1", pageSize: "20", ...Object.fromEntries(Object.entries(extra).map(([k,v]) => [k,String(v)])) }));
  const count = async table => Number((await pool.query(`SELECT count(*) AS total FROM ${table} WHERE company_id=$1`, [companyId])).rows[0].total);
  assert.equal(await count("inventory_movements"), 323); assert.equal(await count("inventory_balances"), 321);
  pass("created 323 legitimate posted adjustments over ten years and 321 balances without touching the main database");

  for (const mode of ["movements", "balances"]) for (const pageSize of [20,50,100]) {
    const first = await query(mode, { pageSize }), rows = [...first.rows];
    for (let page = 2; page <= first.totalPages; page++) rows.push(...(await query(mode, { page, pageSize })).rows);
    assert.equal(rows.length, mode === "movements" ? 323 : 321); assert.equal(new Set(rows.map(r => r.id)).size, rows.length);
    const expected = (await pool.query(mode === "movements" ? "SELECT id FROM inventory_movements WHERE company_id=$1 ORDER BY business_date DESC,id DESC" : "SELECT b.id FROM inventory_balances b JOIN warehouses w ON w.id=b.warehouse_id JOIN products p ON p.id=b.product_id WHERE b.company_id=$1 ORDER BY w.code,p.code,b.batch_number,b.id", [companyId])).rows.map(r => Number(r.id));
    assert.deepEqual(rows.map(r => r.id), expected);
  }
  const last = await query("movements", { page: 99999 }); assert.equal(last.page, 17); assert.equal(last.rows.length, 3);
  pass("20/50/100 paging retrieves every row beyond 300 without duplicates, stable date/id order and oversized pages clamp safely");

  const all = await query("movements", { pageSize: 100 }), newest = all.rows[0]; assert.equal(newest.businessDate, "2025-01-01"); assert.ok((await query("movements", { page: 17 })).rows.some(r => r.businessDate.startsWith("2015")));
  for (const range of [{ dateFrom: "2015-01-01", dateTo: "2015-12-31" }, { dateFrom: "2020-02-29", dateTo: "2025-01-01" }, { dateFrom: "2025-01-01", dateTo: "2025-01-01" }]) {
    const result = await query("movements", { ...range, pageSize: 100 }), expected = Number((await pool.query("SELECT count(*) AS n FROM inventory_movements WHERE company_id=$1 AND business_date BETWEEN $2 AND $3", [companyId, range.dateFrom, range.dateTo])).rows[0].n); assert.equal(result.total, expected); assert.ok(result.rows.every(row => row.businessDate >= range.dateFrom && row.businessDate <= range.dateTo));
  }
  pass("inclusive business-date filters preserve old and new years independently of insertion time");

  for (const needle of ["%", "_", "\\"]) {
    assert.equal((await query("balances", { q: needle })).total, 1); assert.equal((await query("movements", { batch: needle })).total, 2);
  }
  assert.equal((await query("movements", { q: "' OR 1=1 --" })).total, 0);
  assert.equal((await query("movements", { q: posted[22].documentNumber.toLowerCase() })).total, 1);
  const warehouseResults = await query("movements", { warehouseId: w2, type: "adjustment", pageSize: 100 }); assert.ok(warehouseResults.rows.every(row => row.warehouseId === w2 && row.movementType === "adjustment"));
  assert.equal((await query("movements", { type: "production_in" })).total, 0); assert.equal((await query("balances", { warehouseId: wf })).total, 0);
  const foreignRows = await query("movements", {}, foreign); assert.equal(foreignRows.total, 1); assert.ok(!foreignRows.warehouses.some(w => w.id === w1));
  pass("percent/underscore/backslash are literal, text stays bound and filters cannot cross company boundaries");

  for (const [state, total] of [["positive",319],["zero",1],["negative",1]]) assert.equal((await query("balances", { stockState: state })).total, total);
  const precise = (await query("balances", { q: products[3].code })).rows[0];
  assert.equal(precise.quantityOnHand, "999999999999.999999"); assert.equal(precise.averageCost, "999999999999.999999"); assert.equal(precise.stockCost, "999999999999999998000000.000000000001");
  const sourceRow = (await query("movements", { q: products[3].code })).rows[0]; assert.equal(sourceRow.quantityDelta, precise.quantityOnHand); assert.equal(sourceRow.costDelta, precise.stockCost);
  for (const mode of ["balances", "movements"]) for (const r of (await query(mode)).rows) for (const key of mode === "balances" ? ["quantityOnHand","quantityReserved","availableQuantity","averageCost","stockCost"] : ["quantityDelta","unitCost","costDelta"]) assert.equal(typeof r[key], "string");
  await pool.query("UPDATE warehouses SET status='archived' WHERE id=$1", [w2]); assert.ok((await query("balances")).warehouses.some(w => w.id === w2 && w.status === "archived")); assert.ok((await query("balances", { warehouseId: w2 })).total > 0);
  pass("current balance states and archived warehouses remain queryable; every quantity/cost uses exact strings");

  for (const extra of [{ page: "0" }, { page: "1e2" }, { pageSize: "21" }, { pageSize: "101" }, { warehouseId: "-1" }, { mode: "fake" }, { dateFrom: "2026-02-30" }, { dateFrom: "2026-01-02", dateTo: "2026-01-01" }, { type: "constructor" }, { mode: "balances", type: "adjustment" }, { mode: "balances", dateFrom: "2020-01-01" }, { stockState: "positive" }]) assert.throws(() => parseInventoryLedgerQuery(new URLSearchParams({ mode: "movements", ...extra })));
  pass("invalid paging, date order, types and mismatched balance/history filters fail before SQL");

  const held = {}; held.started = new Promise(resolve => { held.start = resolve; }); held.release = new Promise(resolve => { held.allow = resolve; });
  const paused = { transaction: callback => db.transaction(tx => callback({ prepare(sql) { const statement = tx.prepare(sql); if (!sql.startsWith("SELECT COUNT(*)::integer AS total")) return statement; return { bind(...values) { const bound = statement.bind(...values); return { async first() { const result = await bound.first(); held.start(); await held.release; return result; } }; } }; } })) };
  const pending = query("movements", {}, companyId, paused); await held.started;
  try { const p = posted[4]; await postInventoryAdjustment(db, companyId, actor, { requestId: randomUUID(), warehouseId: p.warehouseId, productId: p.productId, batchNumber: p.batchNumber, quantityDelta: "1", unitCost: "2", businessDate: "2026-01-01", reason: "并发快照隔离测试" }); } finally { held.allow(); }
  const previous = await pending, fresh = await query(); assert.equal(previous.total, 323); assert.equal(previous.rows[0].businessDate, "2025-01-01"); assert.equal(fresh.total, 324); assert.equal(fresh.rows[0].businessDate, "2026-01-01");
  pass("count and rows share one repeatable read snapshot under concurrent valid posting");

  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const cookie = await session(operator), deniedCookie = await session(reader);
  const req = (extra = {}, auth = cookie, legacy = false) => new Request(`http://127.0.0.1:3001/api/${legacy ? "inventory" : "inventory-ledger"}?${new URLSearchParams({ companyId: String(companyId), ...Object.fromEntries(Object.entries(extra).map(([k,v]) => [k,String(v)])) })}`, { headers: auth ? { Cookie: auth } : {} });
  const rejects = async (request, status) => { const previous = console.error; try { console.error = () => {}; const response = await GET(request); assert.equal(response.status, status, await response.text()); } finally { console.error = previous; } };
  await rejects(req({}, ""), 401); await rejects(req({}, deniedCookie), 403); await rejects(req({ companyId: foreign }), 403); await rejects(req({ pageSize: 101 }), 400);
  const response = await GET(req({ mode: "movements", pageSize: 100, page: 4 })); assert.equal(response.status, 200); assert.ok(response.headers.get("cache-control").includes("no-store")); const page = await response.json(); assert.equal(page.total, 324); assert.equal(page.rows.length, 24);
  const legacy = await legacyGet(req({ page: 4, pageSize: 100 }, cookie, true)); assert.equal(legacy.status, 200); const legacyPage = await legacy.json(); assert.equal(legacyPage.pagination.movements.total, 324); assert.equal(legacyPage.movements.length, 24); assert.equal(legacyPage.pagination.balances.total, 321); assert.equal(legacyPage.balances.length, 21);
  const statements = [], traced = { prepare(sql) { statements.push(sql); return db.prepare(sql); }, transaction: callback => db.transaction(callback) }; globalThis.__systemManagementDatabase = traced;
  let metadata; try { metadata = await legacyGet(req({ metadataOnly: 1 }, cookie, true)); } finally { globalThis.__systemManagementDatabase = db; }
  assert.equal(metadata.status, 200); const meta = await metadata.json(); assert.deepEqual(meta.balances, []); assert.deepEqual(meta.movements, []); assert.equal(meta.pagination, null); assert.ok(!statements.some(sql => /FROM inventory_(balances|movements)/.test(sql)));
  pass("real cookie routes enforce role/company isolation; legacy endpoint pages fully and metadataOnly avoids ledger reads");
  console.log(`Inventory ledger isolated validation passed: ${checks} groups`);
} catch (error) { console.error(`Inventory ledger validation failed: ${error.code || error.name}: ${error.message}`); process.exitCode = 1; }
finally { globalThis.fetch = savedFetch; if (globalThis.__systemManagementPool && globalThis.__systemManagementPool !== pool) await globalThis.__systemManagementPool.end().catch(() => {}); if (pool) await pool.end(); if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); await admin.end(); if (created) console.log("Removed isolated inventory ledger validation database"); }
