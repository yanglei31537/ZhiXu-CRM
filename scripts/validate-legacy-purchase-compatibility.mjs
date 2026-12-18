/** 0054 upgrade validation. Every fixture and mutation is confined to a random temporary database. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { CURRENT_PURCHASE_MIGRATION_HASH, LEGACY_PURCHASE_MIGRATION_HASH, migrationHash, reconstructLegacyPurchaseMigration } from "./legacy-purchase-migration-baseline.mjs";

if (!process.argv.includes("--confirm-isolated-purchase-compatibility-validation")) throw new Error("Requires --confirm-isolated-purchase-compatibility-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["localhost", "127.0.0.1"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local PostgreSQL port 55432 is allowed");
const folder = fileURLToPath(new URL("../drizzle-postgres", import.meta.url));
const current32 = await readFile(new URL("../drizzle-postgres/0032_purchase_order_receiving.sql", import.meta.url), "utf8");
const legacy32 = reconstructLegacyPurchaseMigration(current32);
const candidate = await readFile(new URL("../drizzle-postgres/0054_legacy_purchase_receipt_compatibility.sql", import.meta.url), "utf8");
const migrations = readMigrationFiles({ migrationsFolder: folder });
const migration32 = migrations.findIndex(m => m.hash === CURRENT_PURCHASE_MIGRATION_HASH);
assert.equal(migration32, 32);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External requests are forbidden in this validation"); };
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";

const protectedTables = ["purchase_orders", "purchase_order_lines", "purchase_receipts", "purchase_receipt_lines", "purchase_order_versions", "purchase_requests", "inventory_documents", "inventory_document_lines", "inventory_movements", "inventory_balances", "settlement_bills", "settlement_payments", "settlement_requests", "cash_accounts", "audit_logs"];
async function facts(pool) {
  const result = {};
  for (const name of protectedTables) result[name] = (await pool.query(`SELECT COALESCE(jsonb_agg(${name === "purchase_receipt_lines" ? "to_jsonb(t)-'quantity_before'" : "to_jsonb(t)"} ORDER BY id),'[]'::jsonb)::text AS value FROM ${name} t`)).rows[0].value;
  return result;
}
async function schema(pool) {
  const constraints = (await pool.query("SELECT conrelid::regclass::text AS tab,conname,pg_get_constraintdef(oid) AS definition,convalidated FROM pg_constraint WHERE conrelid IN ('purchase_orders'::regclass,'purchase_receipt_lines'::regclass) ORDER BY conrelid::regclass::text,conname")).rows;
  const columns = (await pool.query("SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,pg_get_expr(d.adbin,d.adrelid) AS default_value FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid='purchase_receipt_lines'::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attname")).rows;
  return { constraints, columns };
}
async function isolated(legacy, callback) {
  const name = `zhixu_validation_purchasecompat_${randomUUID().replaceAll("-", "")}`;
  assert.match(name, /^zhixu_validation_purchasecompat_[a-f0-9]{32}$/);
  let pool, created = false;
  try {
    await admin.query(`CREATE DATABASE "${name}"`); created = true;
    const url = new URL(original.href); url.pathname = `/${name}`; process.env.DATABASE_URL = url.href;
    pool = new pg.Pool({ connectionString: url.href, max: 6 });
    pool.on("error", error => console.error(`Temporary database error: ${error.code ?? "unknown"}`));
    const list = migrations.filter(m => m.hash !== migrationHash(candidate));
    if (legacy) list[migration32] = { ...list[migration32], hash: LEGACY_PURCHASE_MIGRATION_HASH, sql: legacy32.split("--> statement-breakpoint") };
    const orm = drizzle(pool);
    await orm.dialect.migrate(list, orm.session, { migrationsFolder: folder });
    const { PostgresDatabase } = await import("../db/postgres-compat.ts");
    const db = new PostgresDatabase(pool);
    globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
    const applied = (await pool.query("SELECT hash FROM drizzle.__drizzle_migrations ORDER BY created_at LIMIT 1 OFFSET 32")).rows[0].hash;
    assert.equal(applied, legacy ? LEGACY_PURCHASE_MIGRATION_HASH : CURRENT_PURCHASE_MIGRATION_HASH);
    await callback({ pool, db, legacy });
  } catch (error) {
    console.error(`Compatibility validation failed: ${error.code ?? error.name}; ${String(error.message).slice(0, 250)}`);
    throw error;
  } finally {
    if (pool) await pool.end();
    delete globalThis.__systemManagementPool; delete globalThis.__systemManagementDatabase;
    if (created) {
      await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [name]);
      await admin.query(`DROP DATABASE "${name}"`);
    }
  }
}
async function fixture(ctx, { quantity = "5", unitPrice = "0.005", taxRate = "0.13", receipts = ["2", "2"], suffix = randomUUID().slice(0, 8), withPayment = true } = {}) {
  const { pool, db, legacy } = ctx;
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ($1,$2)", [`兼容测试公司${suffix}`, `TESTPREFIX${suffix.toUpperCase()}`]);
  const actor = { id: await insert("INSERT INTO users(username,display_name) VALUES ($1,'兼容测试审核人')", [`compat-${suffix}`]), displayName: "兼容测试审核人" };
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S','兼容供应商')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'W','兼容仓库',1)", [companyId]);
  const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'P','兼容商品','个',$2)", [companyId, taxRate]);
  const { mutatePurchasing, getPurchaseOrder } = await import("../lib/purchasing-service.ts");
  const run = payload => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...payload });
  let order = (await run({ action: "create", supplierId, warehouseId, orderDate: "2026-01-01", lines: [{ productId, quantity, unitPrice, taxRate }] })).order;
  order = (await run({ action: "approve", id: order.id, revision: order.revision })).order;
  const receiptIds = [];
  for (const [index, receivedQuantity] of receipts.entries()) {
    // Historic fixture intentionally uses decreasing business dates across different batches. Metadata
    // must follow actual receipt IDs, not re-sort by user-entered business dates or equal timestamps.
    const businessDate = index ? "2026-01-02" : "2026-01-03";
    if (!legacy) {
      const response = await run({ action: "receive", id: order.id, revision: order.revision, businessDate, lines: [{ purchaseOrderLineId: order.lines[0].id, quantity: receivedQuantity, batchNumber: `B${index}` }] });
      order = response.order; receiptIds.push(response.receipt.id); continue;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const id = async (sql, args) => Number((await client.query(`${sql} RETURNING id`, args)).rows[0].id);
      const documentId = await id(`INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reference_entity_type,reference_entity_id,reason,created_by_user_id,approved_by_user_id,approved_at)
        VALUES ($1,$2,'purchase_receipt',$3,$4,'posted','purchase_order',$5,'原系统分次收货',$6,$6,now())`, [companyId, `PR-${suffix}-${index}`, businessDate, warehouseId, String(order.id), actor.id]);
      const receiptId = await id("INSERT INTO purchase_receipts(company_id,purchase_order_id,inventory_document_id,business_date,created_by_user_id) VALUES ($1,$2,$3,$4,$5)", [companyId, order.id, documentId, businessDate, actor.id]);
      const lineId = await id("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES ($1,$2,$3,1,$4,$5,$6)", [companyId, documentId, productId, receivedQuantity, unitPrice, `B${index}`]);
      await client.query(`INSERT INTO purchase_receipt_lines(company_id,receipt_id,purchase_order_id,purchase_order_line_id,inventory_document_id,inventory_document_line_id,product_id,quantity,unit_price,tax_rate,amount_excluding_tax,tax_amount,amount_including_tax,batch_number)
        SELECT $1,$2,$3,$4,$5,$6,$7,q,p,t,net,ROUND(net*t,2),net+ROUND(net*t,2),$8
        FROM (SELECT q,p,t,ROUND(q*p,2) AS net FROM (SELECT $9::numeric AS q,$10::numeric AS p,$11::numeric AS t) vals) amounts`,
      [companyId, receiptId, order.id, order.lines[0].id, documentId, lineId, productId, `B${index}`, receivedQuantity, unitPrice, taxRate]);
      await client.query("INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id) VALUES ($1,$2,$3,$4,$5,'purchase_in',$6,$7,$8,$9,$10)", [companyId, documentId, lineId, warehouseId, productId, businessDate, receivedQuantity, unitPrice, `B${index}`, actor.id]);
      await client.query("INSERT INTO inventory_balances(company_id,warehouse_id,product_id,batch_number,quantity_on_hand,average_cost) VALUES ($1,$2,$3,$4,$5,$6)", [companyId, warehouseId, productId, `B${index}`, receivedQuantity, unitPrice]);
      await client.query("UPDATE purchase_order_lines SET received_quantity=received_quantity+$1::numeric WHERE id=$2", [receivedQuantity, order.lines[0].id]);
      await client.query("UPDATE purchase_orders SET revision=revision+1,status=CASE WHEN (SELECT received_quantity=quantity FROM purchase_order_lines WHERE id=$1) THEN 'received' ELSE 'partial_received' END WHERE id=$2", [order.lines[0].id, order.id]);
      await client.query("COMMIT"); receiptIds.push(receiptId);
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    order = await getPurchaseOrder(db, companyId, order.id);
    const requestId = randomUUID();
    await pool.query("INSERT INTO purchase_order_versions(company_id,purchase_order_id,revision,action,actor_user_id,request_id,snapshot_json) VALUES ($1,$2,$3,'receive',$4,$5,$6::jsonb)", [companyId, order.id, order.revision, actor.id, requestId, JSON.stringify(order)]);
    await pool.query("INSERT INTO purchase_requests(company_id,request_id,request_hash,action,actor_user_id,purchase_order_id,response_json) VALUES ($1,$2,$3,'receive',$4,$5,$6::jsonb)", [companyId, requestId, migrationHash(JSON.stringify(order)), actor.id, order.id, JSON.stringify({ order, replayed: false })]);
  }
  if (withPayment && receiptIds.length) {
    const { mutateSettlements } = await import("../lib/settlement-service.ts");
    const settle = payload => mutateSettlements(db, companyId, actor, { companyId, requestId: randomUUID(), ...payload });
    const amount = (await pool.query("SELECT SUM(amount_including_tax)::text AS amount FROM purchase_receipt_lines WHERE receipt_id=$1", [receiptIds[0]])).rows[0].amount;
    const account = (await settle({ action: "create_account", code: "CASH", name: "历史现金", accountType: "cash" })).account;
    const bill = (await settle({ action: "create_bill", sourceType: "purchase_receipt", sourceId: receiptIds[0], businessDate: "2026-01-03", amount })).bill;
    await settle({ action: "pay", billId: bill.id, revision: bill.revision, accountId: account.id, businessDate: "2026-01-03", amount });
  }
  return { companyId, actor, order, run, productId, warehouseId, receiptIds };
}
async function expectRollback(ctx, detail) {
  const before = await facts(ctx.pool), beforeSchema = await schema(ctx.pool);
  await assert.rejects(ctx.pool.query(candidate), e => e.code === "P0054" && e.detail === detail);
  assert.deepEqual(await facts(ctx.pool), before);
  assert.deepEqual(await schema(ctx.pool), beforeSchema);
}

try {
  pass("exact deployed legacy 0032 source is reconstructed in memory with matching SHA256; source unchanged");
  let expectedSchema;
  await isolated(false, async ctx => {
    expectedSchema = await schema(ctx.pool);
    await fixture(ctx, { quantity: "3", receipts: ["1", "1"] });
    const before = await facts(ctx.pool);
    await ctx.pool.query(candidate);
    assert.deepEqual(await schema(ctx.pool), expectedSchema);
    assert.deepEqual(await facts(ctx.pool), before);
    assert.deepEqual((await ctx.pool.query("SELECT quantity_before::text AS value FROM purchase_receipt_lines ORDER BY id")).rows.map(r => r.value), ["0.000000", "1.000000"]);
    pass("current baseline accepts cumulative rounding receipts unchanged, preserving financial and stock history");
    await ctx.pool.query(candidate);
    assert.deepEqual(await facts(ctx.pool), before);
    pass("candidate reapplication is safe and does not rewrite immutable requests or versions");
  });
  await isolated(true, async ctx => {
    await ctx.pool.query(candidate);
    assert.deepEqual(await schema(ctx.pool), expectedSchema);
    pass("empty deployed legacy baseline upgrades to the same columns and validated constraints as current source");
  });
  await isolated(true, async ctx => {
    const first = await fixture(ctx), second = await fixture(ctx, { quantity: "4", unitPrice: "2.5", receipts: ["1", "2"] });
    const before = await facts(ctx.pool);
    await ctx.pool.query(candidate);
    assert.deepEqual(await schema(ctx.pool), expectedSchema);
    assert.deepEqual(await facts(ctx.pool), before);
    assert.deepEqual((await ctx.pool.query("SELECT quantity_before::text AS value FROM purchase_receipt_lines ORDER BY id")).rows.map(r => r.value), ["0.000000", "2.000000", "0.000000", "1.000000"]);
    pass("valid legacy receipts backfill metadata in posting order, independently for each tenant/source line, with all historical facts identical");
    const response = await first.run({ action: "receive", id: first.order.id, revision: first.order.revision, businessDate: "2026-01-04", lines: [{ purchaseOrderLineId: first.order.lines[0].id, quantity: "1", batchNumber: "FINAL" }] });
    assert.equal(response.order.status, "received");
    assert.equal((await ctx.pool.query("SELECT SUM(amount_excluding_tax)::text AS net FROM purchase_receipt_lines WHERE purchase_order_id=$1", [first.order.id])).rows[0].net, "0.03");
    assert.equal((await ctx.pool.query("SELECT quantity_before::text AS value FROM purchase_receipt_lines WHERE purchase_order_id=$1 ORDER BY id DESC LIMIT 1", [first.order.id])).rows[0].value, "4.000000");
    assert.equal((await ctx.pool.query("SELECT SUM(quantity_on_hand)::text AS quantity FROM inventory_balances WHERE company_id=$1", [second.companyId])).rows[0].quantity, "3.000000");
    pass("new receiving after a legacy upgrade uses original cumulative quantity and closes exact amount without touching another company");
    await assert.rejects(ctx.pool.query("UPDATE purchase_order_versions SET reason='tamper'"), e => e.code === "55000");
    await assert.rejects(ctx.pool.query("UPDATE purchase_requests SET action='cancel'"), e => e.code === "55000");
    pass("0052 immutable version and request protections remain enabled after metadata backfill");
    await assert.rejects(ctx.pool.query("UPDATE purchase_orders SET status='cancelled',cancel_reason=NULL WHERE id=$1", [second.order.id]), e => e.code === "23514");
    pass("new cancellation constraint rejects legacy null-reason bypass");
  });
  await isolated(true, async ctx => {
    await fixture(ctx, { quantity: "3", receipts: ["1", "1"] });
    await expectRollback(ctx, "legacy_purchase_amount_mismatch");
    pass("old per-receipt net rounding conflict rejects upgrade atomically, preserving money stock cash snapshots and old schema");
  });
  await isolated(true, async ctx => {
    await fixture(ctx, { quantity: "3", unitPrice: "0.04", receipts: ["1", "1"] });
    await expectRollback(ctx, "legacy_purchase_amount_mismatch");
    pass("tax-only cumulative rounding conflict rejects upgrade without altering original cents");
  });
  await isolated(true, async ctx => {
    const f = await fixture(ctx);
    await ctx.pool.query("UPDATE purchase_order_lines SET received_quantity=received_quantity-1 WHERE id=$1", [f.order.lines[0].id]);
    await expectRollback(ctx, "legacy_purchase_received_quantity_mismatch");
    pass("inconsistent legacy received totals are refused rather than silently repaired");
  });
  await isolated(true, async ctx => {
    const f = await fixture(ctx, { receipts: [], withPayment: false });
    await ctx.pool.query("UPDATE purchase_orders SET status='cancelled',cancel_reason=NULL WHERE id=$1", [f.order.id]);
    await expectRollback(ctx, "legacy_purchase_cancel_reason_invalid");
    pass("legacy cancelled document without reason prevents upgrade with explicit reconciliation error");
  });
  await isolated(false, async ctx => {
    await fixture(ctx, { unitPrice: "0", withPayment: false });
    await ctx.pool.query("UPDATE purchase_receipt_lines SET quantity_before=99 WHERE quantity_before=2");
    await expectRollback(ctx, "legacy_purchase_quantity_before_mismatch");
    pass("current metadata corruption is detected even when zero-price receipts pass amount checks");
  });
  await isolated(true, async ctx => {
    await fixture(ctx);
    const before = await facts(ctx.pool), beforeSchema = await schema(ctx.pool);
    await ctx.pool.query(`CREATE FUNCTION validation_reject_second_metadata_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id=(SELECT MAX(id) FROM purchase_receipt_lines) THEN RAISE EXCEPTION 'forced metadata failure' USING ERRCODE='P0099'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER validation_reject_second_metadata BEFORE UPDATE ON purchase_receipt_lines FOR EACH ROW EXECUTE FUNCTION validation_reject_second_metadata_update()`);
    await assert.rejects(ctx.pool.query(candidate), e => e.code === "P0099");
    assert.deepEqual(await facts(ctx.pool), before); assert.deepEqual(await schema(ctx.pool), beforeSchema);
    pass("failure during metadata population rolls back earlier row updates and the added column without disabling triggers");
  });
  await isolated(true, async ctx => {
    const f = await fixture(ctx);
    const before = await facts(ctx.pool), beforeSchema = await schema(ctx.pool);
    for (const lockedTable of ["purchase_orders", "purchase_order_lines", "purchase_receipts", "purchase_receipt_lines"]) {
      const writer = await ctx.pool.connect(), upgrader = await ctx.pool.connect();
      try {
        await writer.query("BEGIN");
        await writer.query("SET LOCAL statement_timeout='8s'");
        await writer.query(`LOCK TABLE ${lockedTable} IN ROW EXCLUSIVE MODE`);
        if (lockedTable === "purchase_order_lines") await writer.query("UPDATE purchase_order_lines SET received_quantity=received_quantity WHERE id=$1", [f.order.lines[0].id]);
        await upgrader.query("SET statement_timeout='8s'");
        await assert.rejects(upgrader.query(candidate), e => e.code === "P0054" && e.detail === "legacy_purchase_upgrade_busy");
        assert.deepEqual(await facts(ctx.pool), before); assert.deepEqual(await schema(ctx.pool), beforeSchema);
        // Each 2nd/3rd/4th-table failure must release previously acquired locks, not only the busy one.
        await writer.query("SELECT id FROM purchase_orders WHERE id=$1 FOR UPDATE", [f.order.id]);
        await writer.query("UPDATE purchase_order_lines SET received_quantity=received_quantity WHERE id=$1", [f.order.lines[0].id]);
        await writer.query("SELECT id FROM purchase_receipts WHERE purchase_order_id=$1 FOR UPDATE", [f.order.id]);
        await writer.query("COMMIT");
        pass(`busy ${lockedTable} safely rejects the upgrade and releases every partial lock without deadlocking its writer`);
      } finally { await writer.query("ROLLBACK"); writer.release(); upgrader.release(); }
    }
    await ctx.pool.query(candidate);
    assert.deepEqual(await facts(ctx.pool), before); assert.deepEqual(await schema(ctx.pool), expectedSchema);
    pass("upgrade retry succeeds after all purchase writers release their locks without rewriting history");
  });
  assert.equal(migrationHash(await readFile(new URL("../drizzle-postgres/0032_purchase_order_receiving.sql", import.meta.url), "utf8")), CURRENT_PURCHASE_MIGRATION_HASH);
  console.log(`Completed ${checks} isolated compatibility checks; all temporary databases removed. Candidate SHA256=${migrationHash(candidate)}`);
} finally { globalThis.fetch = realFetch; await admin.end(); }
