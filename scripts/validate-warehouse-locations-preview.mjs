import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { seedProductionPreview } from "./seed-production-preview.mjs";
import { seedWarehouseLocationsPreview } from "./seed-warehouse-locations-preview.mjs";

const allowed = new Set(["--confirm-isolated-warehouse-locations-preview", "--candidate-0061"]);
if (!process.argv.includes("--confirm-isolated-warehouse-locations-preview") || process.argv.slice(2).some(flag => !allowed.has(flag))) throw new Error("Requires explicit isolated warehouse-location preview validation flag");
const source = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(source.hostname) && source.port === "55432", "Only local development PostgreSQL 55432 is allowed");
const databaseName = `zhixu_validation_ui_production_${randomUUID().replaceAll("-", "")}`;
assert.match(databaseName, /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: source.href, max: 1 });
let pool, created = false, checks = 0;
const originalFetch = globalThis.fetch; globalThis.fetch = async () => { throw new Error("External HTTP is forbidden during isolated fixture validation"); };
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
  const target = new URL(source.href); target.pathname = `/${databaseName}`;
  process.env.DATABASE_URL = target.href; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 6 }); globalThis.__systemManagementPool = pool;
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  if (!(await pool.query("SELECT to_regclass('public.warehouse_locations') IS NOT NULL AS ready")).rows[0].ready) {
    assert.ok(process.argv.includes("--candidate-0061"), "Unregistered location migration needs explicit candidate approval for this disposable database");
    const client = await pool.connect();
    try { await client.query("BEGIN"); await client.query(await readFile(new URL("../drizzle-postgres/0061_warehouse_locations.sql", import.meta.url), "utf8")); await client.query("COMMIT"); }
    catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  }
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"), db = new PostgresDatabase(pool); globalThis.__systemManagementDatabase = db;
  const companyId = (await pool.query("INSERT INTO companies(name,tax_number) VALUES ('库位演示隔离验证（虚构）','TESTCOMPANY0000006') RETURNING id")).rows[0].id;
  const actorId = (await pool.query("INSERT INTO users(username,display_name,must_change_password) VALUES ('location-fixture-owner','库位演示隔离人员',0) RETURNING id")).rows[0].id;
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner')", [companyId, actorId]);
  const production = await seedProductionPreview({ db, companyId, actorId });
  pass("existing production preview is constructed through its normal services before adding locations");
  const tables = ["products", "orders", "order_items", "purchase_orders", "purchase_order_lines", "purchase_receipts", "purchase_receipt_lines", "inventory_documents", "inventory_document_lines", "inventory_movements", "inventory_balances", "production_boms", "production_bom_lines", "production_work_orders", "production_work_order_lines", "production_issues", "production_completions", "settlement_bills", "settlement_payments", "cash_accounts", "sales_stock_reservations", "sales_stock_reservation_events"];
  const fingerprint = async () => { const rows = {}; for (const table of tables) rows[table] = (await pool.query(`SELECT md5(COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.id)::text,'[]')) AS hash FROM ${table} t`)).rows[0].hash; return rows; };
  const before = await fingerprint(), fixture = await seedWarehouseLocationsPreview({ db, companyId, actorId });
  assert.deepEqual(await fingerprint(), before);
  assert.equal(fixture.companyId, companyId); assert.equal(fixture.paddingIds.length, 25); assert.equal(fixture.expected.locationRows, 30); assert.equal(fixture.expected.rootRows, 28);
  pass("new synthetic location fixture preserves all 22 production, inventory, purchase, reservation and cash table fingerprints");
  const { getWarehouseLocations, parseWarehouseLocationsReadQuery: parse } = await import("../lib/warehouse-locations-read.ts");
  const read = params => getWarehouseLocations(db, parse(new URLSearchParams({ companyId: String(companyId), ...params })), ["inventory.read"]);
  const list1 = await read({ warehouseId: String(fixture.warehouse.id) }), list2 = await read({ warehouseId: String(fixture.warehouse.id), page: "2" });
  assert.equal(list1.total, 30); assert.equal(list1.rows.length, 20); assert.equal(list2.rows.length, 10); assert.equal(new Set([...list1.rows, ...list2.rows].map(row => row.id)).size, 30);
  const root1 = await read({ mode: "children", warehouseId: String(fixture.warehouse.id), parentId: "0" }), root2 = await read({ mode: "children", warehouseId: String(fixture.warehouse.id), parentId: "0", page: "2" });
  assert.equal(root1.total, 28); assert.equal(root1.rows.length, 20); assert.equal(root2.rows.length, 8);
  assert.deepEqual((await read({ mode: "children", warehouseId: String(fixture.warehouse.id), parentId: String(fixture.zoneId) })).rows.map(row => row.id), [fixture.rackId]);
  assert.deepEqual((await read({ mode: "children", warehouseId: String(fixture.warehouse.id), parentId: String(fixture.rackId) })).rows.map(row => row.id), [fixture.binId]);
  pass("both list and warehouse-root tree paginate, with the actual zone-rack-bin and direct-bin hierarchy");
  const history1 = await read({ mode: "history", id: String(fixture.historyLocationId) }), history2 = await read({ mode: "history", id: String(fixture.historyLocationId), page: "2" });
  assert.equal(history1.total, 26); assert.equal(history1.rows.length, 20); assert.equal(history2.rows.length, 6);
  assert.equal(history1.rows[0].snapshot.customValues[fixture.customField.fieldKey], "第 25 版存放提示（虚构）");
  assert.equal(history2.rows.at(-1).snapshot.customValues[fixture.customField.fieldKey], "虚构位置存放说明");
  const archived = await read({ mode: "detail", id: String(fixture.archivedBinId) }); assert.equal(archived.location.status, "archived"); assert.equal(archived.location.effectiveActive, false);
  const field = (await pool.query("SELECT required,status FROM custom_field_definitions WHERE company_id=$1 AND id=$2", [companyId, fixture.customField.id])).rows[0]; assert.equal(field.required, 0); assert.equal(field.status, "active");
  pass("26 immutable versions retain the optional custom field, and archived nodes remain visible as unavailable");
  const { getProductionWorkOrder } = await import("../lib/production-service.ts");
  assert.equal((await getProductionWorkOrder(db, companyId, production.readyToIssue.id)).status, "approved");
  assert.deepEqual(await fingerprint(), before);
  pass("existing ready-to-issue production scenario remains unchanged and the location fixture contains no stock posting");
} catch (error) { console.error(`VALIDATION FAILED ${error?.code ?? error?.name}: ${error?.message}`); throw error; }
finally {
  globalThis.fetch = originalFetch;
  if (pool) await pool.end();
  delete globalThis.__systemManagementPool; delete globalThis.__systemManagementDatabase;
  if (created) { await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [databaseName]); await admin.query(`DROP DATABASE "${databaseName}"`); }
  await admin.end();
}
console.log(`Completed ${checks} isolated warehouse-location preview checks; exact temporary database deleted; no main database writes.`);
