import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

// Never point fixtures at the configured business database: only CREATE/DROP a
// randomly named, separately migrated local validation database is authorized.
if (!process.argv.includes("--confirm-isolated-opening-boundaries-validation")) throw new Error("Requires --confirm-isolated-opening-boundaries-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is accepted");
const name = `zhixu_validation_open_boundary_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_open_boundary_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
admin.on("error", error => console.error(`Validation admin connection error: ${error.code ?? "unknown"}`));
let pool, created = false, checks = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External HTTP is prohibited during isolated inventory validation"); };
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DEMO_MODE = "false";
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 10 });
  pool.on("error", error => console.error(`Validation database connection error: ${error.code ?? "unknown"}`));
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  // During development the completed SQL may intentionally not be in the
  // application journal yet. Apply it only to this newly created test database.
  if (!(await pool.query("SELECT to_regclass('public.inventory_openings') AS table_name")).rows[0].table_name) {
    assert.equal((await pool.query("SELECT current_database() AS name")).rows[0].name, name);
    await pool.query((await readFile(new URL("../drizzle-postgres/0048_inventory_opening.sql", import.meta.url), "utf8")).replaceAll("--> statement-breakpoint", ""));
    console.log("Applied pending 0048 only inside the isolated validation database");
  }
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutateInventoryOpening } = await import("../lib/inventory-opening-service.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSalesFulfillment, getSalesFulfillmentOrder } = await import("../lib/sales-fulfillment-service.ts");
  const { mutateProduction } = await import("../lib/production-service.ts");
  const { mutateInventoryTransfer } = await import("../lib/inventory-transfer-service.ts");
  const { postInventoryAdjustment } = await import("../lib/inventory-adjustment-service.ts");
  const { postInventoryReturn, getInventoryReturns } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const { jsonError } = await import("../db/runtime.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('库存期初边界验证','TESTCOMPANY0000001')");
  const otherCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('库存边界隔离公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name) VALUES ('opening-boundary-owner','期初边界审核人')"), displayName: "期初边界审核人" };
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'SUP','边界供应商')", [companyId]);
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'CG','边界客户组')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CU','边界客户')", [companyId, groupId]);
  const cutoff = "2026-01-10", before = "2026-01-09", after = "2026-01-11";
  const request = payload => ({ companyId, requestId: randomUUID(), ...payload });
  const warehouse = (label, company = companyId) => insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,$2,$2,1)", [company, label]);
  const product = (label, company = companyId) => insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,$2,$2,'个',0)", [company, label]);
  const open = (payload, executor = db) => mutateInventoryOpening(executor, companyId, actor, request(payload));
  const purchase = (payload, executor = db) => mutatePurchasing(executor, companyId, actor, request(payload));
  const produce = payload => mutateProduction(db, companyId, actor, request(payload));
  const transfer = payload => mutateInventoryTransfer(db, companyId, actor, request(payload));
  const adjust = (warehouseId, productId, day, executor = db, company = companyId) => postInventoryAdjustment(executor, company, actor,
    { ...request({ action: "adjust", warehouseId, businessDate: day, reason: "隔离测试核对库存边界", lines: [{ productId, quantityDelta: "10", unitCost: "2", batchNumber: "B1" }] }), companyId: company });
  const openingInput = (warehouseId, productId) => ({ action: "create", warehouseId, cutoffDate: cutoff, costBasis: "book_cost", reason: "旧系统截止日账面库存承接",
    lines: [{ productId, unit: "个", quantity: "100", unitCost: "2", sourceAmount: "200.00", batchNumber: "B1" }] });
  const approveInput = opening => ({ action: "approve", id: opening.id, revision: opening.revision, reason: "已核对旧系统期初数量成本" });
  const newOpening = async (warehouseId, productId) => {
    const draft = (await open(openingInput(warehouseId, productId))).opening;
    return (await open(approveInput(draft))).opening;
  };
  const approvedPurchase = async (warehouseId, productId, qty = "2") => {
    let order = (await purchase({ action: "create", supplierId, warehouseId, orderDate: before, lines: [{ productId, quantity: qty, unitPrice: "2", taxRate: "0" }] })).order;
    order = (await purchase({ action: "approve", id: order.id, revision: order.revision })).order;
    return order;
  };
  const receiptInput = (order, day, qty = "2") => ({ action: "receive", id: order.id, revision: order.revision, businessDate: day,
    lines: [{ purchaseOrderLineId: order.lines[0].id, quantity: qty, batchNumber: "B1" }] });
  const sale = async productId => {
    const id = await insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status) VALUES ($1,$2,$3,$4,$5,20,0,20,0,'stored')", [companyId, randomUUID(), groupId, customerId, before]);
    await insert("INSERT INTO order_items(company_id,order_id,product_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,$3,1,'LEGACY-CODE','来源销售商品',2,'个',10,20,0,20,0)", [companyId, id, productId]);
    return getSalesFulfillmentOrder(db, companyId, id);
  };
  const ship = (order, warehouseId, day) => mutateSalesFulfillment(db, companyId, actor, request({ action: "ship", id: order.id, revision: order.revision,
    warehouseId, businessDate: day, lines: [{ orderItemId: order.lines[0].id, quantity: "2", batchNumber: "B1" }] }));
  // Compare every tenant row, including costs, source statuses, audit and request
  // receipts. Sequence gaps after rollback are normal and deliberately excluded.
  const tableNames = (await pool.query("SELECT table_name FROM information_schema.columns WHERE table_schema='public' AND column_name='company_id' ORDER BY table_name")).rows.map(r => r.table_name);
  for (const table of tableNames) assert.match(table, /^[a-z_]+$/);
  const snapshot = async () => {
    const result = {};
    for (const table of tableNames) result[table] = (await pool.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM "${table}" t WHERE company_id=$1`, [companyId])).rows[0].rows;
    return result;
  };
  const cutoffError = e => e?.code === "P0048" && e.message === "inventory_opening_cutoff";
  const blocked = async (operation, accepts = cutoffError) => {
    const old = await snapshot(); let caught;
    await assert.rejects(operation, e => { caught = e; return accepts(e); });
    assert.deepEqual(await snapshot(), old, "A rejected stock operation changed persistent tenant rows");
    return caught;
  };
  const stock = async (warehouseId, productId) => (await pool.query("SELECT quantity_on_hand::text AS quantity,average_cost::text AS cost FROM inventory_balances WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3 AND batch_number='B1'", [companyId, warehouseId, productId])).rows[0];

  const main = await warehouse("MAIN"), initialProduct = await product("OPENING-SKU"), freshProduct = await product("NOT-IN-OPENING");
  const opening = await newOpening(main, initialProduct);
  assert.equal((await stock(main, initialProduct)).quantity, "100.000000");
  for (const table of ["orders", "purchase_orders", "settlement_bills", "settlement_payments", "invoice_requests", "sales_shipments", "purchase_receipts"]) {
    assert.equal(Number((await pool.query(`SELECT COUNT(*) AS n FROM "${table}" WHERE company_id=$1`, [companyId])).rows[0].n), 0);
  }
  pass("approved opening creates stock only, with no replayed sales, purchases, receivables, payables or invoices");

  const originalMovement = Number((await pool.query("SELECT m.id FROM inventory_movements m JOIN inventory_openings o ON o.document_id=m.document_id AND o.company_id=m.company_id WHERE o.id=$1 AND o.company_id=$2 ORDER BY m.id LIMIT 1", [opening.id, companyId])).rows[0].id);
  const copyOriginalMovement = (type, day) => pool.query(`INSERT INTO inventory_movements
    (company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id)
    SELECT company_id,document_id,document_line_id,warehouse_id,product_id,$2,$3::date,quantity_delta,unit_cost,batch_number,created_by_user_id FROM inventory_movements WHERE id=$1`, [originalMovement, type, day]);
  await blocked(() => copyOriginalMovement("opening", cutoff));
  await blocked(() => copyOriginalMovement("adjustment", after));
  pass("posted opening source cannot receive duplicate opening rows or disguised later-dated adjustment movements");

  const directMovement = (type, day, warehouseId = main, productId = freshProduct) => db.transaction(async tx => {
    const d = await tx.prepare("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,created_by_user_id,approved_by_user_id,approved_at) VALUES (?,?,'adjustment',?,?,'posted',?,?,CURRENT_TIMESTAMP) RETURNING id")
      .bind(companyId, randomUUID(), day, warehouseId, actor.id, actor.id).first();
    const l = await tx.prepare("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES (?,?,?,1,1,2,'NEW-BATCH') RETURNING id").bind(companyId, d.id, productId).first();
    const qty = ["sales_out", "purchase_return", "transfer_out", "production_out"].includes(type) ? "-1" : "1";
    return tx.prepare("INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id) VALUES (?,?,?,?,?,?,?,?::numeric,2,'NEW-BATCH',?)")
      .bind(companyId, d.id, l.id, warehouseId, productId, type, day, qty, actor.id).run();
  });
  for (const type of ["opening", "purchase_in", "sales_out", "purchase_return", "sales_return", "transfer_in", "transfer_out", "adjustment", "reversal", "production_out", "production_in"]) {
    for (const day of [before, cutoff]) await blocked(() => directMovement(type, day));
  }
  pass("database guard blocks all 11 movement types before/on cutoff, including forged opening/reversal and a new SKU/batch");

  const zeroWarehouse = await warehouse("ZERO-OPENING"), zeroSku = await product("ZERO-SKU");
  const zeroDraft = (await open({ ...openingInput(zeroWarehouse, zeroSku), lines: [{ productId: zeroSku, unit: "个", quantity: "0", unitCost: "2", sourceAmount: "0.00", batchNumber: "B1" }] })).opening;
  await open(approveInput(zeroDraft));
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM inventory_movements WHERE company_id=$1 AND warehouse_id=$2", [companyId, zeroWarehouse])).rows[0].n), 0);
  for (const day of [before, cutoff]) await blocked(() => adjust(zeroWarehouse, zeroSku, day));
  await adjust(zeroWarehouse, zeroSku, after);
  pass("all-zero opening protects the whole warehouse even when no opening movement or nonzero balance exists");

  const po = await approvedPurchase(main, freshProduct);
  for (const day of [before, cutoff]) await blocked(() => purchase(receiptInput(po, day)));
  const received = await purchase(receiptInput(po, after));
  assert.equal(received.order.status, "received"); assert.equal((await stock(main, freshProduct)).quantity, "2.000000");
  pass("purchase receipt fails atomically on both prohibited dates; next-day receiving updates actual stock and source once");

  const salesOrder = await sale(initialProduct);
  const rejection = await blocked(() => ship(salesOrder, main, cutoff));
  await blocked(() => ship(salesOrder, main, before), e => cutoffError(e) || e.code === "shipment_backdate_conflict");
  const originalError = console.error; console.error = () => {};
  let response; try { response = jsonError(rejection); } finally { console.error = originalError; }
  assert.equal(response.status, 409); const body = await response.json(); assert.equal(body.code, "inventory_opening_cutoff"); assert.match(body.error, /截止日/);
  const shipped = await ship(salesOrder, main, after);
  assert.equal(shipped.order.fulfillmentStatus, "shipped"); assert.equal((await stock(main, initialProduct)).quantity, "98.000000");
  pass("sales rollback restores stock and order revision; cutoff is a readable HTTP 409; next-day shipment remains usable");

  const adjustmentProduct = await product("ADJUST-SKU");
  for (const day of [before, cutoff]) await blocked(() => adjust(main, adjustmentProduct, day));
  await adjust(main, adjustmentProduct, after);
  assert.equal((await stock(main, adjustmentProduct)).quantity, "10.000000");
  pass("manual adjustment cannot introduce backdated inventory into an otherwise new SKU in a cut-over warehouse");

  const ordinary = await warehouse("ORDINARY"), transferProduct = await product("TRANSFER-SKU");
  await adjust(ordinary, transferProduct, before);
  const transferInput = day => ({ action: "create", sourceWarehouseId: ordinary, targetWarehouseId: main, businessDate: day, reason: "双仓截止日边界隔离验证",
    lines: [{ productId: transferProduct, quantity: "1", sourceBatchNumber: "B1", targetBatchNumber: "B1" }] });
  for (const day of [before, cutoff]) {
    const draft = (await transfer(transferInput(day))).transfer;
    await blocked(() => transfer({ action: "approve", id: draft.id, revision: draft.revision }));
    assert.equal(await stock(main, transferProduct), undefined); assert.equal((await stock(ordinary, transferProduct)).quantity, "10.000000");
  }
  const transferable = (await transfer(transferInput(after))).transfer;
  const transferred = (await transfer({ action: "approve", id: transferable.id, revision: transferable.revision })).transfer;
  assert.equal(transferred.status, "posted"); assert.equal((await stock(main, transferProduct)).quantity, "1.000000");
  pass("target-warehouse cutoff rolls back both sides of transfer, including source movement and weighted-cost changes");

  const transferSource = await warehouse("TRANSFER-SOURCE-OPENING"), transferSourceSku = await product("TRANSFER-SOURCE-SKU");
  await newOpening(transferSource, transferSourceSku);
  const sourceTransfer = day => transfer({ action: "create", sourceWarehouseId: transferSource, targetWarehouseId: ordinary, businessDate: day, reason: "调拨来源仓截止日检查",
    lines: [{ productId: transferSourceSku, quantity: "1", sourceBatchNumber: "B1", targetBatchNumber: "B1" }] });
  const sourceDraft = (await sourceTransfer(cutoff)).transfer;
  await blocked(() => transfer({ action: "approve", id: sourceDraft.id, revision: sourceDraft.revision }));
  assert.equal((await stock(transferSource, transferSourceSku)).quantity, "100.000000"); assert.equal(await stock(ordinary, transferSourceSku), undefined);
  const sourceAllowed = (await sourceTransfer(after)).transfer;
  await transfer({ action: "approve", id: sourceAllowed.id, revision: sourceAllowed.revision });
  assert.equal((await stock(transferSource, transferSourceSku)).quantity, "99.000000"); assert.equal((await stock(ordinary, transferSourceSku)).quantity, "1.000000");
  pass("source-warehouse transfer cutoff also protects both balances while next-day outbound transfers work normally");

  const rawWarehouse = await warehouse("RAW-OPENING"), raw = await product("RAW"), finished = await product("FINISHED");
  await newOpening(rawWarehouse, raw);
  const bom = (await produce({ action: "create_bom", expectedActive: null, productId: finished, outputQuantity: "1", lines: [{ productId: raw, quantity: "1" }] })).bom;
  const work = async (sourceWarehouseId, targetWarehouseId) => {
    let wo = (await produce({ action: "create_work_order", bomId: bom.id, quantity: "1", sourceWarehouseId, targetWarehouseId, plannedDate: before })).workOrder;
    wo = (await produce({ action: "approve", id: wo.id, revision: wo.revision })).workOrder; return wo;
  };
  const issue = (wo, day) => produce({ action: "issue", id: wo.id, revision: wo.revision, businessDate: day, lines: wo.lines.map(l => ({ workOrderLineId: l.id, batchNumber: "B1" })) });
  const complete = (wo, day) => produce({ action: "complete", id: wo.id, revision: wo.revision, businessDate: day, batchNumber: "B1" });
  const rawWork = await work(rawWarehouse, ordinary);
  await blocked(() => issue(rawWork, cutoff));
  await blocked(() => issue(rawWork, before), e => cutoffError(e) || e.code === "production_backdate_conflict");
  const issued = (await issue(rawWork, after)).workOrder;
  assert.equal(issued.status, "issued"); assert.equal((await stock(rawWarehouse, raw)).quantity, "99.000000");
  pass("production issue cutoff rolls back material deductions, issue rows, work-order state and idempotency receipt");

  await adjust(ordinary, raw, before);
  const destination = await warehouse("PRODUCTION-TARGET"), dummy = await product("TARGET-OPENING-DUMMY");
  await newOpening(destination, dummy);
  const completionWork = (await issue(await work(ordinary, destination), before)).workOrder;
  for (const day of [before, cutoff]) await blocked(() => complete(completionWork, day));
  assert.equal(await stock(destination, finished), undefined);
  const completed = (await complete(completionWork, after)).workOrder;
  assert.equal(completed.status, "completed"); assert.equal((await stock(destination, finished)).quantity, "1.000000");
  pass("production completion checks destination warehouse even for an unlisted finished SKU and restores work/cost on failure");

  for (const [sourceType, sourceId] of [["purchase_receipt", received.receipt.id], ["sales_shipment", shipped.shipment.id]]) {
    const source = (await getInventoryReturns(db, companyId, new URLSearchParams({ sourceType, sourceId: String(sourceId) }))).source;
    const input = day => request({ action: "post", sourceType, sourceId, businessDate: day, reason: "期初边界退货核对测试", lines: [{ sourceLineId: source.lines[0].id, quantity: "1" }] });
    // A real source posted after cutover cannot have a valid earlier return.
    // The source-date validation may reject before the database cutoff trigger.
    for (const day of [before, cutoff]) await blocked(() => postInventoryReturn(db, companyId, actor, input(day), applyReturnCredit), e => cutoffError(e) || e.code === "return_before_source" || e.code === "return_backdate_conflict");
    const returned = await postInventoryReturn(db, companyId, actor, input(after), applyReturnCredit);
    assert.equal(returned.returnDocument.financialStatus, "credited"); assert.ok(returned.returnDocument.financial.creditId);
  }
  pass("sales/purchase returns cannot predate cutover sources or produce stray credits; next-day returns create real credit links");

  const sameCodeOther = await warehouse("MAIN", otherCompany), otherSku = await product("OPENING-SKU", otherCompany);
  await adjust(sameCodeOther, otherSku, before, db, otherCompany);
  const plainSku = await product("UNPROTECTED-SKU"); await adjust(ordinary, plainSku, before);
  pass("warehouse cutover does not leak across tenants or block unrelated warehouses");

  const reversedWarehouse = await warehouse("REVERSED-OPENING"), reverseSku = await product("REVERSE-SKU");
  const reversible = await newOpening(reversedWarehouse, reverseSku);
  const reversed = (await open({ action: "reverse", id: reversible.id, revision: reversible.revision, businessDate: after, reason: "核对发现期初金额需重新承接" })).opening;
  assert.equal(reversed.status, "reversed"); assert.equal((await stock(reversedWarehouse, reverseSku)).quantity, "0.000000");
  for (const day of [before, cutoff]) await blocked(() => directMovement("adjustment", day, reversedWarehouse, reverseSku));
  await blocked(() => directMovement("opening", after, reversedWarehouse, reverseSku));
  await adjust(reversedWarehouse, reverseSku, after);
  assert.equal((await stock(reversedWarehouse, reverseSku)).quantity, "10.000000");
  pass("reversing an opening preserves the warehouse cutoff and audit history instead of reopening historical movements");

  const waitForBlocked = async () => {
    for (let i = 0; i < 100; i++) {
      const row = (await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND wait_event='advisory') AS waiting", [name])).rows[0];
      if (row.waiting) return; await delay(20);
    }
    assert.fail("Expected the competing operation to wait on the shared inventory advisory lock");
  };
  const observed = promise => promise.then(value => ({ value }), error => ({ error }));
  const firstWarehouse = await warehouse("RECEIPT-WINS"), firstSku = await product("RACE-RECEIPT");
  const firstDraft = (await open(openingInput(firstWarehouse, firstSku))).opening;
  const firstPo = await approvedPurchase(firstWarehouse, firstSku);
  let pendingApproval;
  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
    pendingApproval = observed(open(approveInput(firstDraft)));
    await waitForBlocked();
    await purchase(receiptInput(firstPo, before), tx);
  });
  const approvalRace = await pendingApproval;
  assert.ok(approvalRace.error, "Opening must reject stock committed while its approval waited");
  assert.equal((await stock(firstWarehouse, firstSku)).quantity, "2.000000");
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM inventory_movements WHERE company_id=$1 AND warehouse_id=$2 AND movement_type='opening'", [companyId, firstWarehouse])).rows[0].n), 0);
  pass("receipt-first race: waiting opening approval rechecks current stock and never replaces a committed receipt");

  const secondWarehouse = await warehouse("OPENING-WINS"), secondSku = await product("RACE-OPENING");
  const secondDraft = (await open(openingInput(secondWarehouse, secondSku))).opening;
  const secondPo = await approvedPurchase(secondWarehouse, secondSku);
  let pendingReceipt;
  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
    pendingReceipt = observed(purchase(receiptInput(secondPo, cutoff)));
    await waitForBlocked();
    await open(approveInput(secondDraft), tx);
  });
  const receiptRace = await pendingReceipt;
  assert.ok(cutoffError(receiptRace.error)); assert.equal((await stock(secondWarehouse, secondSku)).quantity, "100.000000");
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM purchase_receipts WHERE company_id=$1 AND purchase_order_id=$2", [companyId, secondPo.id])).rows[0].n), 0);
  pass("opening-first race: waiting receipt sees the committed warehouse cutoff and cannot slip an old movement through");

  assert.ok(opening.id);
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false, externalHttpCalls: 0 }));
} catch (error) {
  console.error(JSON.stringify({ status: "FAIL", checks, code: error.code, message: error.message, position: error.position,
    stack: error.stack?.split("\n").slice(0, 5).join("\n") }));
  process.exitCode = 1;
} finally {
  globalThis.fetch = realFetch;
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated inventory-opening boundary database"); }
  await admin.end();
}
