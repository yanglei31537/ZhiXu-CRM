/** 0059 candidate validation. Mutates only its exact randomly named disposable database. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { seedProductionPreview } from "./seed-production-preview.mjs";

if (!process.argv.includes("--confirm-isolated-purchase-receipt-immutability")) throw new Error("Requires --confirm-isolated-purchase-receipt-immutability");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["localhost", "127.0.0.1"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local validation PostgreSQL is allowed");
const name = `zhixu_validation_recv_guard_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_recv_guard_[a-f0-9]{32}$/);
assert.ok(name.length <= 63);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
const candidate = await readFile(new URL("../drizzle-postgres/0059_purchase_receipt_immutability.sql", import.meta.url), "utf8");
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutatePurchasing, getPurchaseOrder } = await import("../lib/purchasing-service.ts");
  const { mutateSettlements, getSettlementBill } = await import("../lib/settlement-service.ts");
  const { postInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('采购收货不可变验证','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('采购收货隔离公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('immutable-receipt-owner','收货验证管理员',0)"), displayName: "收货验证管理员" };
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active')", [companyId, actor.id]);
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'IMM-S','收货来源供应商')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'IMM-W','收货来源仓库',1)", [companyId]);
  const otherWarehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'IMM-W2','其他仓库',1)", [companyId]);
  const product = () => insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,$2,'收货来源商品','件',0.13)", [companyId, randomUUID()]);
  const run = (payload, handle = db, user = actor, company = companyId) => mutatePurchasing(handle, company, user, { companyId: company, requestId: randomUUID(), ...payload });
  const action = (kind, order, extra = {}) => ({ action: kind, id: order.id, revision: order.revision, ...extra });
  const receive = (order, quantity, extra = {}) => action("receive", order, { businessDate: "2026-01-02", lines: [{ purchaseOrderLineId: order.lines[0].id, quantity, batchNumber: "RAW-1" }], ...extra });
  const make = async ({ quantity = "100", price = "10", tax = "0", received = "60", lines } = {}) => {
    let order = (await run({ action: "create", supplierId, warehouseId, orderDate: "2026-01-01", lines: lines ?? [{ productId: await product(), quantity, unitPrice: price, taxRate: tax }] })).order;
    order = (await run(action("approve", order))).order;
    if (received === "0") return { order };
    const result = await run(receive(order, received));
    return { order: result.order, receipt: result.receipt };
  };
  const facts = async () => {
    const result = {};
    for (const table of ["purchase_orders", "purchase_order_lines", "purchase_receipts", "purchase_receipt_lines", "purchase_order_versions", "purchase_requests", "inventory_documents", "inventory_document_lines", "inventory_movements", "inventory_balances", "settlement_bills", "settlement_payments", "settlement_return_credits", "inventory_returns", "audit_logs"]) {
      result[table] = (await pool.query(`SELECT COALESCE(jsonb_agg(${table === "purchase_receipts" ? "to_jsonb(t)-'creation_transaction_id'" : "to_jsonb(t)"} ORDER BY id),'[]'::jsonb)::text AS data FROM ${table} t`)).rows[0].data;
    }
    return result;
  };
  const rejectSql = async (label, sql, values = []) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await assert.rejects(async () => { await client.query(sql, values); await client.query("SET CONSTRAINTS ALL IMMEDIATE"); }, error => ["23514", "23503", "55000", "P0059"].includes(error.code));
    } finally { await client.query("ROLLBACK"); client.release(); }
    pass(label);
  };
  function hooked(source, before = async () => {}, transform = (_sql, args) => args) {
    return new Proxy(source, { get(base, key) {
      if (key === "transaction") return callback => base.transaction(tx => callback(hooked(tx, before, transform)));
      if (key === "prepare") return sql => {
        const wrap = args => {
          const bound = transform(sql, args), st = base.prepare(sql).bind(...bound), result = { bind: (...next) => wrap(next) };
          for (const method of ["run", "first", "all", "raw"]) result[method] = async (...params) => { await before(sql, bound, base); return st[method](...params); };
          return result;
        }; return wrap([]);
      };
      const value = Reflect.get(base, key); return typeof value === "function" ? value.bind(base) : value;
    } });
  }

  const legacy = await make(), full = await make({ quantity: "3", received: "3", price: "0.123456", tax: "0.13" });
  const legacyClosed = await make();
  await run(action("close_remaining", legacyClosed.order, { reason: "验证旧结案来源保持不变" }));
  const header = legacy.receipt.id, docId = legacy.receipt.inventoryDocumentId;
  const line = (await pool.query("SELECT * FROM purchase_receipt_lines WHERE receipt_id=$1", [header])).rows[0];
  const movementId = (await pool.query("SELECT id FROM inventory_movements WHERE document_id=$1", [docId])).rows[0].id;
  const registered = (await pool.query("SELECT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='purchase_receipts'::regclass AND attname='creation_transaction_id' AND NOT attisdropped) AS yes")).rows[0].yes;
  if (!registered) {
    // Each candidate application below is a single statement and must release every acquired table lock on failure.
    for (const table of ["purchase_orders", "purchase_order_lines", "purchase_receipts", "purchase_receipt_lines", "inventory_documents", "inventory_document_lines", "inventory_movements"]) {
      const writer = await pool.connect();
      try {
        await writer.query("BEGIN"); await writer.query(`LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`);
        await assert.rejects(pool.query(candidate), error => error.code === "P0059" && error.detail === "purchase_receipt_upgrade_busy");
        await writer.query("SET LOCAL lock_timeout='1s'");
        await writer.query("SELECT id FROM purchase_orders WHERE id=$1 FOR UPDATE", [legacy.order.id]);
        await writer.query("UPDATE purchase_order_lines SET received_quantity=received_quantity WHERE id=$1", [line.purchase_order_line_id]);
        await writer.query("SELECT id FROM purchase_receipts WHERE id=$1 FOR UPDATE", [header]);
        await writer.query("COMMIT");
      } finally { await writer.query("ROLLBACK"); writer.release(); }
      assert.equal((await pool.query("SELECT to_regprocedure('zhixu_validate_purchase_receipt_stock(integer,integer)') AS f")).rows[0].f, null);
    }
    pass("NOWAIT on every locked table rolls all candidate DDL and partial locks back without blocking the original writer");
    const before = await facts();
    for (const [sql, values] of [
      ["UPDATE inventory_movements SET quantity_delta=quantity_delta+1 WHERE id=$1", [movementId]],
      ["UPDATE inventory_document_lines SET unit_cost=unit_cost+1 WHERE id=$1", [line.inventory_document_line_id]],
      ["UPDATE purchase_receipts SET business_date='2026-01-03' WHERE id=$1", [header]],
      ["UPDATE purchase_order_lines SET received_quantity=received_quantity+1 WHERE id=$1", [line.purchase_order_line_id]],
    ]) {
      const client = await pool.connect();
      try { await client.query("BEGIN"); await client.query(sql, values); await assert.rejects(client.query(candidate), error => error.code === "23514"); }
      finally { await client.query("ROLLBACK"); client.release(); }
      assert.equal((await pool.query("SELECT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='purchase_receipts'::regclass AND attname='creation_transaction_id' AND NOT attisdropped) AS yes")).rows[0].yes, false);
      assert.deepEqual(await facts(), before);
    }
    pass("bad legacy movement cost date and cumulative quantity abort the entire upgrade instead of repairing history");
    const reverseClient = await pool.connect();
    try {
      await reverseClient.query("BEGIN");
      const reversalDoc = (await reverseClient.query("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,created_by_user_id) VALUES ($1,$2,'reversal','2026-01-03',$3,'draft',$4) RETURNING id", [companyId, randomUUID(), warehouseId, actor.id])).rows[0].id;
      const reversalLine = (await reverseClient.query("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES ($1,$2,$3,1,1,10,'RAW-1') RETURNING id", [companyId, reversalDoc, line.product_id])).rows[0].id;
      await reverseClient.query("INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id,reversal_of_id) VALUES ($1,$2,$3,$4,$5,'reversal','2026-01-03',-1,10,'RAW-1',$6,$7)", [companyId, reversalDoc, reversalLine, warehouseId, line.product_id, actor.id, movementId]);
      await assert.rejects(reverseClient.query(candidate), error => error.code === "23514");
    } finally { await reverseClient.query("ROLLBACK"); reverseClient.release(); }
    assert.deepEqual(await facts(), before);
    pass("historical external generic reversal of a purchase source blocks upgrade and leaves all facts and schema unchanged");
    await pool.query(candidate);
    assert.deepEqual(await facts(), before);
    assert.equal((await pool.query("SELECT bool_and(creation_transaction_id=0) AS valid FROM purchase_receipts")).rows[0].valid, true);
    pass("valid legacy partial and completed receipts keep every historical fact unchanged and receive only explicit legacy metadata");
  }

  const secondPayload = { ...receive(legacy.order, "20"), requestId: randomUUID() };
  const second = await run(secondPayload); assert.equal(second.order.receivedQuantity, "80.000000");
  const beforeReplay = await facts();
  const replay = await run(secondPayload); assert.equal(replay.replayed, true); assert.deepEqual(replay.receipt, second.receipt); assert.deepEqual(await facts(), beforeReplay);
  await assert.rejects(run({ ...secondPayload, notes: "修改同一请求" }), e => e.code === "idempotency_conflict");
  await assert.rejects(run(secondPayload, db, { id: actor.id + 1, displayName: "另一人" }), e => e.code === "idempotency_conflict");
  pass("normal partial receiving and actor/payload-bound replay continue without duplicate stock or receipt events");
  const closed = (await run(action("close_remaining", second.order, { reason: "供应商确认终止剩余采购" }))).order;
  assert.equal(closed.closedQuantity, "20.000000");
  const financial = payload => mutateSettlements(db, companyId, actor, { companyId, requestId: randomUUID(), ...payload });
  const account = (await financial({ action: "create_account", code: "IMM-BANK", name: "隔离银行账户", accountType: "bank" })).account;
  let bill = (await financial({ action: "create_bill", sourceType: "purchase_receipt", sourceId: header, businessDate: "2026-01-03", amount: "600.00" })).bill;
  bill = (await financial({ action: "pay", billId: bill.id, revision: bill.revision, accountId: account.id, businessDate: "2026-01-03", amount: "200.00" })).bill;
  const receiptBeforeReturn = (await pool.query("SELECT to_jsonb(r) AS data FROM purchase_receipts r WHERE id=$1", [header])).rows[0];
  await postInventoryReturn(db, companyId, actor, { companyId, action: "post", sourceType: "purchase_receipt", sourceId: header, requestId: randomUUID(), businessDate: "2026-01-04", reason: "原收货部分质量问题退回", lines: [{ sourceLineId: line.id, quantity: "10" }] }, applyReturnCredit);
  bill = await getSettlementBill(db, companyId, bill.id);
  assert.equal(bill.paidAmount, "200.00"); assert.equal(bill.remainingAmount, "300.00");
  assert.deepEqual((await pool.query("SELECT to_jsonb(r) AS data FROM purchase_receipts r WHERE id=$1", [header])).rows[0], receiptBeforeReturn);
  assert.equal((await getPurchaseOrder(db, companyId, closed.id)).remainingQuantity, "0.000000");
  pass("closing and genuine partial returns preserve original receipts while reducing payable credit through the established workflow");

  const open = await make(), openId = open.receipt.id, openDoc = open.receipt.inventoryDocumentId;
  const openLine = (await pool.query("SELECT * FROM purchase_receipt_lines WHERE receipt_id=$1", [openId])).rows[0];
  const openMovement = (await pool.query("SELECT * FROM inventory_movements WHERE document_id=$1", [openDoc])).rows[0];
  for (const [label, sql, values] of [
    ["partial receipt header cannot change", "UPDATE purchase_receipts SET notes='forged' WHERE id=$1", [openId]],
    ["partial receipt header cannot be deleted", "DELETE FROM purchase_receipts WHERE id=$1", [openId]],
    ["receipt creation transaction cannot be forged later", "UPDATE purchase_receipts SET creation_transaction_id=txid_current() WHERE id=$1", [openId]],
    ["partial receipt line cannot change price", "UPDATE purchase_receipt_lines SET batch_number='forged' WHERE id=$1", [openLine.id]],
    ["partial receipt line cannot be deleted", "DELETE FROM purchase_receipt_lines WHERE id=$1", [openLine.id]],
    ["original purchase document cannot change reference", "UPDATE inventory_documents SET reference_entity_id='999' WHERE id=$1", [openDoc]],
    ["original purchase document cannot be deleted", "DELETE FROM inventory_documents WHERE id=$1", [openDoc]],
    ["original purchase line cannot change cost", "UPDATE inventory_document_lines SET unit_cost=unit_cost+1 WHERE id=$1", [openLine.inventory_document_line_id]],
    ["original purchase line cannot be deleted", "DELETE FROM inventory_document_lines WHERE id=$1", [openLine.inventory_document_line_id]],
    ["original purchase movement cannot change quantity", "UPDATE inventory_movements SET quantity_delta=quantity_delta+1 WHERE id=$1", [openMovement.id]],
    ["original purchase movement cannot be deleted", "DELETE FROM inventory_movements WHERE id=$1", [openMovement.id]],
    ["original received total cannot be changed separately", "UPDATE purchase_order_lines SET received_quantity=received_quantity+1 WHERE id=$1", [openLine.purchase_order_line_id]],
    ["receipt warehouse source cannot be reassigned", "UPDATE purchase_orders SET warehouse_id=$1 WHERE id=$2", [otherWarehouseId, open.order.id]],
    ["receipt cannot be attached to another company", "UPDATE purchase_receipts SET company_id=$1 WHERE id=$2", [foreignCompany, openId]],
    ["received purchase cannot become draft again", "UPDATE purchase_orders SET status='draft' WHERE id=$1", [open.order.id]],
  ]) await rejectSql(label, sql, values);
  for (const table of ["purchase_receipts", "purchase_receipt_lines", "inventory_documents", "inventory_document_lines", "inventory_movements"]) await rejectSql(`${table} cannot be truncated with receipt history`, `TRUNCATE ${table} CASCADE`);
  await rejectSql("posted receipt cannot receive appended inventory lines", "INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) SELECT company_id,document_id,product_id,99,quantity,unit_cost,batch_number FROM inventory_document_lines WHERE id=$1", [openLine.inventory_document_line_id]);
  await rejectSql("posted receipt cannot receive another movement", "INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id) SELECT company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id FROM inventory_movements WHERE id=$1", [openMovement.id]);
  await rejectSql("posted receipt cannot receive another source line", "INSERT INTO purchase_receipt_lines(company_id,receipt_id,purchase_order_id,purchase_order_line_id,inventory_document_id,inventory_document_line_id,product_id,quantity,quantity_before,unit_price,tax_rate,amount_excluding_tax,tax_amount,amount_including_tax,batch_number) SELECT company_id,receipt_id,purchase_order_id,purchase_order_line_id,inventory_document_id,inventory_document_line_id,product_id,quantity,quantity_before,unit_price,tax_rate,amount_excluding_tax,tax_amount,amount_including_tax,batch_number FROM purchase_receipt_lines WHERE id=$1", [openLine.id]);

  // A fresh ordinary document provides a real alternate OLD/NEW destination, not equal-looking IDs.
  const ordinaryDoc = await insert("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,created_by_user_id) VALUES ($1,$2,'adjustment','2026-01-02',$3,'draft',$4)", [companyId, randomUUID(), warehouseId, actor.id]);
  const ordinaryLine = await insert("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES ($1,$2,$3,1,1,10,'RAW-1')", [companyId, ordinaryDoc, openLine.product_id]);
  const ordinaryMovement = await insert("INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id) VALUES ($1,$2,$3,$4,$5,'adjustment','2026-01-02',1,10,'RAW-1',$6)", [companyId, ordinaryDoc, ordinaryLine, warehouseId, openLine.product_id, actor.id]);
  await rejectSql("OLD purchase line cannot be moved into ordinary document", "UPDATE inventory_document_lines SET document_id=$1 WHERE id=$2", [ordinaryDoc, openLine.inventory_document_line_id]);
  await rejectSql("NEW purchase line cannot be injected through reassignment", "UPDATE inventory_document_lines SET document_id=$1,line_number=99 WHERE id=$2", [openDoc, ordinaryLine]);
  await rejectSql("OLD purchase movement cannot be moved out", "UPDATE inventory_movements SET document_id=$1,document_line_id=$2 WHERE id=$3", [ordinaryDoc, ordinaryLine, openMovement.id]);
  await rejectSql("NEW purchase movement cannot be injected through reassignment", "UPDATE inventory_movements SET document_id=$1,document_line_id=$2 WHERE id=$3", [openDoc, openLine.inventory_document_line_id, ordinaryMovement]);
  await rejectSql("ordinary document cannot be retyped as original purchase receipt", "UPDATE inventory_documents SET document_type='purchase_receipt',reference_entity_type='purchase_order',reference_entity_id=$1 WHERE id=$2", [String(open.order.id), ordinaryDoc]);
  await rejectSql("generic reversal cannot target original purchase receipt movement", "INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id,reversal_of_id) VALUES ($1,$2,$3,$4,$5,'reversal','2026-01-03',-1,10,'RAW-1',$6,$7)", [companyId, ordinaryDoc, ordinaryLine, warehouseId, openLine.product_id, actor.id, openMovement.id]);
  await rejectSql("ordinary document cannot manufacture a purchase-in movement without source", "INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id) VALUES ($1,$2,$3,$4,$5,'purchase_in','2026-01-03',1,10,'RAW-1',$6)", [companyId, ordinaryDoc, ordinaryLine, warehouseId, openLine.product_id, actor.id]);
  await rejectSql("changing a pre-existing ordinary movement into a reversal cannot bypass source protection", "UPDATE inventory_movements SET reversal_of_id=$1 WHERE id=$2", [openMovement.id, ordinaryMovement]);
  const orphanSource = await make({ received: "0" });
  await rejectSql("purchase stock header cannot commit without its actual receipt and all lines", `INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reference_entity_type,reference_entity_id,created_by_user_id,approved_by_user_id,approved_at)
    SELECT company_id,$1,'purchase_receipt','2026-01-02',warehouse_id,'posted','purchase_order',id::text,$2,approved_by_user_id,approved_at FROM purchase_orders WHERE id=$3`, [randomUUID(), actor.id, orphanSource.order.id]);
  await rejectSql("new receipt cannot attach to ordinary stock and spoof its creation transaction", `INSERT INTO purchase_receipts(company_id,purchase_order_id,inventory_document_id,business_date,created_by_user_id,creation_transaction_id)
    VALUES ($1,$2,$3,'2026-01-02',$4,0)`, [companyId, orphanSource.order.id, ordinaryDoc, actor.id]);
  await rejectSql("new receipt with current transaction still requires genuine source stock", `INSERT INTO purchase_receipts(company_id,purchase_order_id,inventory_document_id,business_date,created_by_user_id)
    VALUES ($1,$2,$3,'2026-01-02',$4)`, [companyId, orphanSource.order.id, ordinaryDoc, actor.id]);
  await rejectSql("received purchase cannot gain a zero-received original contract line", `INSERT INTO purchase_order_lines(company_id,purchase_order_id,product_id,line_number,product_code,product_name,unit,quantity,unit_price,tax_rate,amount_excluding_tax,tax_amount,amount_including_tax)
    SELECT company_id,purchase_order_id,product_id,99,product_code,product_name,unit,1,10,0,10,0,10 FROM purchase_order_lines WHERE id=$1`, [openLine.purchase_order_line_id]);
  const foreignWarehouse = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'FOREIGN','另一公司库存')", [foreignCompany]);
  const foreignProduct = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'FOREIGN','另一公司商品','件')", [foreignCompany]);
  const foreignDoc = await insert("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,created_by_user_id) VALUES ($1,$2,'adjustment','2026-01-02',$3,'draft',$4)", [foreignCompany, randomUUID(), foreignWarehouse, actor.id]);
  const foreignLine = await insert("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost) VALUES ($1,$2,$3,1,1,10)", [foreignCompany, foreignDoc, foreignProduct]);
  await rejectSql("cross-company ordinary reversal cannot reference another company's genuine purchase movement", "INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,created_by_user_id,reversal_of_id) VALUES ($1,$2,$3,$4,$5,'reversal','2026-01-03',-1,10,$6,$7)", [foreignCompany, foreignDoc, foreignLine, foreignWarehouse, foreignProduct, actor.id, openMovement.id]);
  await rejectSql("cross-company stock line cannot be attached to a purchase source", "UPDATE inventory_document_lines SET company_id=$1,document_id=$2 WHERE id=$3", [companyId, openDoc, foreignLine]);

  for (const [label, transform] of [
    ["wrong movement quantity", (sql, args) => sql.includes("INSERT INTO inventory_movements") ? args.map((v, i) => i === 6 ? "59" : v) : args],
    ["wrong movement actor", (sql, args) => sql.includes("INSERT INTO inventory_movements") ? args.map((v, i) => i === 9 ? null : v) : args],
    ["wrong receipt source company", (sql, args) => sql.includes("INSERT INTO purchase_receipts") ? args.map((v, i) => i === 0 ? foreignCompany : v) : args],
  ]) {
    const fixture = await make({ received: "0" }), before = await facts();
    await assert.rejects(run(receive(fixture.order, "60"), hooked(db, undefined, transform)), e => ["23514", "23503", "23502"].includes(e.code));
    assert.deepEqual(await facts(), before); pass(`buggy internal writer ${label} rolls source quantities, inventory, versions, requests and audit back`);
  }
  const appendFixture = await make({ received: "0" }); let injected = false;
  const beforeAppend = await facts();
  const appended = hooked(db, async (sql, _args, tx) => {
    if (!injected && sql.includes("INSERT INTO purchase_requests")) {
      injected = true; await tx.prepare("SET CONSTRAINTS ALL IMMEDIATE").run();
      await tx.prepare(`INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id)
       SELECT company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id FROM inventory_movements
       WHERE document_id=(SELECT inventory_document_id FROM purchase_receipts WHERE purchase_order_id=? AND company_id=? ORDER BY id DESC LIMIT 1)`).bind(appendFixture.order.id, companyId).run();
    }
  });
  await assert.rejects(run(receive(appendFixture.order, "60"), appended), e => e.code === "23514");
  assert.deepEqual(await facts(), beforeAppend); pass("SET CONSTRAINTS immediate followed by same-transaction duplicate movement still rolls the entire receipt back");

  const largeLines = [];
  for (let n = 0; n < 100; n++) largeLines.push({ productId: await product(), quantity: "0.000003", unitPrice: "0.123456", taxRate: "0.13" });
  const big = await make({ received: "0", lines: largeLines });
  const start = performance.now();
  let current = big.order;
  for (const quantity of ["0.000001", "0.000002"]) current = (await run(receive(current, quantity, { lines: current.lines.map(l => ({ purchaseOrderLineId: l.id, quantity, batchNumber: "PRECISE" })) }))).order;
  assert.equal(current.status, "received"); assert.equal(current.lines.length, 100);
  assert.equal(current.receivedQuantity, "0.000300");
  pass(`100-line precise partial then final receiving remains valid (${Math.round(performance.now() - start)} ms)`);

  const concurrent = await make({ received: "0" });
  const payload = { ...receive(concurrent.order, "60"), requestId: randomUUID() };
  const outcomes = await Promise.all([run(payload), run(payload)]);
  assert.deepEqual(outcomes.map(r => r.replayed).sort(), [false, true]);
  assert.equal((await getPurchaseOrder(db, companyId, concurrent.order.id)).receivedQuantity, "60.000000");
  pass("two concurrent identical service receipts produce one immutable event and one replay");
  const rounded = await make({ quantity: "3", price: "0.125000", tax: "0.13", received: "0" });
  let roundedOrder = rounded.order;
  for (let i = 0; i < 3; i++) roundedOrder = (await run(receive(roundedOrder, "1"))).order;
  const roundedSums = (await pool.query("SELECT SUM(amount_excluding_tax)::text AS net,SUM(tax_amount)::text AS tax,SUM(amount_including_tax)::text AS gross FROM purchase_receipt_lines WHERE purchase_order_id=$1", [roundedOrder.id])).rows[0];
  assert.deepEqual(roundedSums, { net: "0.38", tax: "0.05", gross: "0.43" });
  assert.equal(roundedOrder.amountIncludingTax, roundedSums.gross);
  pass("three split receipts preserve original cumulative rounding to the exact final net tax and gross cent");
  let draft = (await run({ action: "create", supplierId, warehouseId, orderDate: "2026-01-01", lines: [{ productId: await product(), quantity: "2", unitPrice: "10", taxRate: "0" }] })).order;
  draft = (await run(action("update_draft", draft, { supplierId, warehouseId, orderDate: "2026-01-01", reason: "未收货草稿合法新增商品行", lines: [{ id: draft.lines[0].id, productId: draft.lines[0].productId, quantity: "3", unitPrice: "10", taxRate: "0" }, { productId: await product(), quantity: "1", unitPrice: "2", taxRate: "0" }] }))).order;
  assert.equal(draft.lines.length, 2); assert.equal(draft.revision, 2);
  const copied = (await run({ action: "copy", sourceOrderId: closed.id, sourceRevision: closed.revision, reason: "复制已结束采购生成新草稿", supplierId, warehouseId, orderDate: "2026-01-05", lines: closed.lines.map(l => ({ productId: l.productId, quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate })) })).order;
  assert.equal(copied.status, "draft"); assert.equal(copied.receivedQuantity, "0.000000"); assert.equal(copied.closedQuantity, "0.000000");
  pass("new draft and draft line editing remain valid while copying a closed purchase starts a clean separate contract");
  const firstActorName = actor.displayName;
  await pool.query("UPDATE users SET display_name='收货员改名后显示' WHERE id=$1", [actor.id]);
  await pool.query("UPDATE products SET name='当前改名不改快照' WHERE id=$1", [full.order.lines[0].productId]);
  await pool.query("SELECT zhixu_validate_purchase_receipt_stock($1,$2)", [companyId, full.receipt.inventoryDocumentId]);
  assert.equal((await getPurchaseOrder(db, companyId, full.order.id)).lines[0].productName, "收货来源商品");
  actor.displayName = firstActorName;
  pass("display-name and current product-name changes do not invalidate immutable original receipt facts");

  // A direct writer cannot race a new receipt by changing its parent cumulative amount independently.
  const waiting = await make({ received: "0" }); const locker = await pool.connect(); let task;
  try {
    await locker.query("BEGIN"); await locker.query("SELECT id FROM purchase_orders WHERE id=$1 FOR UPDATE", [waiting.order.id]);
    task = run(receive(waiting.order, "10"));
    let observed = false;
    for (let i = 0; i < 80; i++) { const state = await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%purchase_orders%'"); if (state.rows[0].n) { observed = true; break; } await pause(25); }
    assert.equal(observed, true); await locker.query("COMMIT");
    assert.equal((await task).order.receivedQuantity, "10.000000");
  } finally { await locker.query("ROLLBACK"); locker.release(); if (task) await task.catch(() => undefined); }
  pass("new receipt still serializes on the real purchase parent lock and completes after the earlier writer releases");
  const { mutateProduction, getProductionWorkOrder } = await import("../lib/production-service.ts");
  const { mutateInventoryTransfer } = await import("../lib/inventory-transfer-service.ts");
  const { mutateInventoryOpening } = await import("../lib/inventory-opening-service.ts");
  const { mutateInventoryStocktake } = await import("../lib/inventory-stocktake-service.ts");
  const fixture = await seedProductionPreview({ db, companyId, actorId: actor.id });
  const production = data => mutateProduction(db, companyId, actor, { companyId, requestId: randomUUID(), ...data });
  let work = await getProductionWorkOrder(db, companyId, fixture.readyToIssue.id);
  work = (await production({ action: "issue", id: work.id, revision: work.revision, businessDate: fixture.businessDate, lines: work.lines.map(l => ({ workOrderLineId: l.id, batchNumber: fixture.rawBatchNumber })) })).workOrder;
  work = (await production({ action: "complete", id: work.id, revision: work.revision, businessDate: fixture.businessDate, batchNumber: "FG-IMM" })).workOrder;
  assert.equal(work.status, "completed");
  let returnWork = (await production({ action: "copy_work_order", sourceOrderId: work.id, sourceRevision: work.revision, reason: "验证收货保护不影响完整退料", bomId: work.bomId, quantity: "1", sourceWarehouseId: fixture.sourceWarehouseId, targetWarehouseId: fixture.targetWarehouseId, plannedDate: fixture.businessDate })).workOrder;
  returnWork = (await production({ action: "approve", id: returnWork.id, revision: returnWork.revision })).workOrder;
  returnWork = (await production({ action: "issue", id: returnWork.id, revision: returnWork.revision, businessDate: fixture.businessDate, lines: returnWork.lines.map(l => ({ workOrderLineId: l.id, batchNumber: fixture.rawBatchNumber })) })).workOrder;
  returnWork = (await production({ action: "return_all_and_close", id: returnWork.id, revision: returnWork.revision, businessDate: fixture.businessDate, reason: "全部原料未使用已实际退回", confirmAllUnused: true })).workOrder;
  assert.equal(returnWork.status, "returned");
  pass("real production procurement, material issue, finished receipt and full unused material return remain compatible");
  const transfer = data => mutateInventoryTransfer(db, companyId, actor, { companyId, requestId: randomUUID(), ...data });
  let transferDoc = (await transfer({ action: "create", sourceWarehouseId: fixture.sourceWarehouseId, targetWarehouseId: otherWarehouseId, businessDate: fixture.businessDate, reason: "验证采购保护允许独立调拨", lines: [{ productId: fixture.productIds.rawA, quantity: "1", sourceBatchNumber: fixture.rawBatchNumber, targetBatchNumber: "MOVE" }] })).transfer;
  transferDoc = (await transfer({ action: "approve", id: transferDoc.id, revision: transferDoc.revision })).transfer;
  transferDoc = (await transfer({ action: "reverse", id: transferDoc.id, revision: transferDoc.revision, businessDate: fixture.businessDate, reason: "独立调拨反向事件兼容验证" })).transfer;
  assert.equal(transferDoc.status, "reversed");
  const emptyWarehouse = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'IMM-OPENING','期初独立仓库',1)", [companyId]);
  const opening = data => mutateInventoryOpening(db, companyId, actor, { companyId, requestId: randomUUID(), ...data });
  let openingDoc = (await opening({ action: "create", warehouseId: emptyWarehouse, cutoffDate: "2020-01-01", costBasis: "book_cost", reason: "验证收货保护不影响库存期初", lines: [{ productId: fixture.productIds.rawB, unit: "个", quantity: "2", unitCost: "3", sourceAmount: "6.00", batchNumber: "OPENING" }] })).opening;
  openingDoc = (await opening({ action: "approve", id: openingDoc.id, revision: openingDoc.revision, reason: "已核对原始截止日完整库存" })).opening;
  assert.equal(openingDoc.status, "approved");
  const stocktake = data => mutateInventoryStocktake(db, companyId, actor, { companyId, requestId: randomUUID(), ...data });
  let counted = (await stocktake({ action: "create", warehouseId: emptyWarehouse, reason: "核对收货保护后的真实库存" })).stocktake;
  counted = (await stocktake({ action: "save", id: counted.id, revision: counted.revision, reason: "实盘发现一件数量差异", documentCustomValues: {}, lines: counted.lines.map(l => ({ id: l.id, countedQuantity: "3", reason: "现场确认多一件库存", customValues: {} })) })).stocktake;
  counted = (await stocktake({ action: "approve", id: counted.id, revision: counted.revision, businessDate: counted.snapshotDate, reason: "批准真实实盘数量更正" })).stocktake;
  assert.equal(counted.status, "approved"); assert.ok(counted.documentId);
  pass("independent transfer reversal, first opening and stocktake adjustment continue using their own genuine source guards");
  console.log(JSON.stringify({ ok: true, checks, userDatabaseModified: false }));
} finally {
  await pool?.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
}
