/** Independent real-SQL audit. All fixtures live in one randomly named, disposable database. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-purchase-close-audit")) throw new Error("Requires --confirm-isolated-purchase-close-audit");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["localhost", "127.0.0.1"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local validation PostgreSQL is accepted");
const name = `zhixu_validation_purchase_close_audit_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_purchase_close_audit_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const findings = [];
const pass = label => { checks++; console.log(`PASS ${label}`); };

try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  const migrations = fileURLToPath(new URL("../drizzle-postgres", import.meta.url));
  await migrate(drizzle(pool), { migrationsFolder: migrations });
  const registered = JSON.parse(await readFile(new URL("../drizzle-postgres/meta/_journal.json", import.meta.url), "utf8")).entries.some(entry => String(entry.tag).startsWith("0056_"));
  if (!registered) {
    const candidates = (await readdir(migrations)).filter(file => /^0056_[a-z0-9_]+\.sql$/.test(file));
    assert.equal(candidates.length, 1, "One explicit candidate 0056 migration is required before independent validation");
    await pool.query(await readFile(new URL(`../drizzle-postgres/${candidates[0]}`, import.meta.url), "utf8"));
  }
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutatePurchasing, getPurchaseOrder, getPurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSettlements, getSettlementBill, getSettlements } = await import("../lib/settlement-service.ts");
  const { getInventoryReturns, postInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const { parseOperationsExport, exportOperations } = await import("../lib/operations-export.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('余量采购独立审计','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('余量采购隔离公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('purchase-close-audit-owner','独立采购审核',0)"), displayName: "独立采购审核" };
  const clerk = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('purchase-close-audit-clerk','独立采购录单',0)"), displayName: "独立采购录单" };
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'CLOSE-S','独立验证供应商')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'CLOSE-W','独立验证仓库',1)", [companyId]);
  const product = () => insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,$2,'独立结案验证商品','个',0.13)", [companyId, `P-${randomUUID()}`]);
  const action = (kind, order, extra = {}) => ({ companyId, action: kind, id: order.id, revision: order.revision, requestId: randomUUID(), ...extra });
  const run = (payload, targetDb = db, user = actor, company = companyId) => mutatePurchasing(targetDb, company, user, payload);
  const financial = body => mutateSettlements(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  const receive = (order, quantity, extra = {}) => action("receive", order, { businessDate: "2026-01-02", lines: [{ purchaseOrderLineId: order.lines[0].id, quantity, batchNumber: "B1" }], ...extra });
  const close = (order, extra = {}) => action("close_remaining", order, { reason: "供应商确认剩余采购不再交付", ...extra });
  const make = async ({ quantity = "100", price = "2.5", tax = "0.13", received = "60", lines } = {}) => {
    let order = (await run({ companyId, action: "create", requestId: randomUUID(), supplierId, warehouseId, orderDate: "2026-01-01",
      lines: lines ?? [{ productId: await product(), quantity, unitPrice: price, taxRate: tax }] })).order;
    const draft = order;
    order = (await run(action("approve", order))).order;
    let receipt;
    if (received !== "0") { const result = await run(receive(order, received)); order = result.order; receipt = result.receipt; }
    return { order, draft, receipt };
  };
  const reject = (promise, codes) => assert.rejects(promise, error => (Array.isArray(codes) ? codes : [codes]).includes(error.code));
  const effectCounts = async () => (await pool.query(`SELECT
    (SELECT count(*)::integer FROM inventory_documents) AS documents,
    (SELECT count(*)::integer FROM inventory_movements) AS movements,
    (SELECT count(*)::integer FROM purchase_receipts) AS receipts,
    (SELECT count(*)::integer FROM settlement_bills) AS bills,
    (SELECT count(*)::integer FROM settlement_payments) AS payments,
    (SELECT count(*)::integer FROM settlement_return_credits) AS credits,
    (SELECT count(*)::integer FROM invoice_requests) AS invoices`)).rows[0];
  const stable = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const historic = async order => ({
    lines: (await pool.query("SELECT id,company_id,purchase_order_id,product_id,line_number,product_code,product_name,unit,quantity::text,received_quantity::text,unit_price::text,tax_rate::text,amount_excluding_tax::text,tax_amount::text,amount_including_tax::text,notes FROM purchase_order_lines WHERE purchase_order_id=$1 ORDER BY id", [order.id])).rows,
    receipts: (await pool.query("SELECT to_jsonb(r) AS row FROM purchase_receipts r WHERE purchase_order_id=$1 ORDER BY id", [order.id])).rows,
    receiptLines: (await pool.query("SELECT to_jsonb(l) AS row FROM purchase_receipt_lines l WHERE purchase_order_id=$1 ORDER BY id", [order.id])).rows,
    versions: (await pool.query("SELECT to_jsonb(v) AS row FROM purchase_order_versions v WHERE purchase_order_id=$1 AND revision<=$2 ORDER BY revision", [order.id, order.revision])).rows,
    movements: (await pool.query("SELECT to_jsonb(m) AS row FROM inventory_movements m WHERE document_id IN (SELECT inventory_document_id FROM purchase_receipts WHERE purchase_order_id=$1) ORDER BY id", [order.id])).rows,
    payments: (await pool.query("SELECT to_jsonb(p) AS row FROM settlement_payments p ORDER BY id")).rows,
    bills: (await pool.query("SELECT to_jsonb(b) AS row FROM settlement_bills b ORDER BY id")).rows,
  });
  // Intercept only this isolated service instance, to exercise real DB protections against buggy internal writers.
  function hooked(source, transform, before) {
    return new Proxy(source, { get(targetDb, key) {
      if (key === "transaction") return callback => targetDb.transaction(tx => callback(hooked(tx, transform, before)));
      if (key !== "prepare") return Reflect.get(targetDb, key);
      return sql => ({ bind(...values) {
        const changed = transform ? transform(sql, values) : values, statement = targetDb.prepare(sql).bind(...changed);
        return new Proxy(statement, { get(st, method) {
          if (!["run", "first", "all"].includes(method)) return Reflect.get(st, method);
          return async (...args) => { await before?.(sql, changed, targetDb); return st[method](...args); };
        } });
      } });
    } });
  }
  async function probeSql(sql, args = []) {
    const client = await pool.connect();
    try { await client.query("BEGIN"); await client.query(sql, args); await client.query("SET CONSTRAINTS ALL IMMEDIATE"); }
    finally { await client.query("ROLLBACK"); client.release(); }
  }
  async function mustReject(label, operation) {
    try { await operation(); findings.push(label); console.log(`FINDING ${label}`); }
    catch (error) { if (!["23514", "23503", "P0056", "55000"].includes(error.code)) throw error; pass(label); }
  }
  async function awaitAdvisoryWait() {
    for (let i = 0; i < 80; i++) {
      const row = (await pool.query("SELECT count(*)::integer AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock%'")).rows[0];
      if (row.n > 0) return;
      await pause(25);
    }
    throw new Error("Expected concurrent purchase advisory wait was not observed");
  }

  const originalFixture = await make();
  const originalOrder = originalFixture.order;
  const account = (await financial({ action: "create_account", code: "CLOSE-BANK", name: "独立验证资金发生额", accountType: "bank" })).account;
  let bill = (await financial({ action: "create_bill", sourceType: "purchase_receipt", sourceId: originalFixture.receipt.id, businessDate: "2026-01-03", amount: "100.00" })).bill;
  bill = (await financial({ action: "pay", billId: bill.id, revision: bill.revision, accountId: account.id, businessDate: "2026-01-03", amount: "70.00" })).bill;
  const beforeEffects = await effectCounts(), beforeHistory = stable(await historic(originalOrder));
  const closing = close(originalOrder), result = await run(closing), closed = result.order;
  assert.equal(result.replayed, false); assert.equal(closed.status, "closed");
  assert.equal(closed.quantity, "100.000000"); assert.equal(closed.receivedQuantity, "60.000000");
  assert.equal(closed.closedQuantity, "40.000000"); assert.equal(closed.remainingQuantity, "0.000000");
  assert.equal(closed.lines[0].closedQuantity, "40.000000"); assert.equal(closed.lines[0].remainingQuantity, "0.000000");
  assert.equal(closed.amountIncludingTax, "282.50"); assert.equal(closed.receipts[0].amountIncludingTax, "169.50");
  assert.equal(closed.closeReason, closing.reason); assert.ok(closed.closedAt); assert.equal(closed.closedBy, actor.displayName);
  assert.equal(closed.revision, originalOrder.revision + 1);
  pass("ordered 100 received 60 closes only remaining 40 while retaining ordered and receipt money");
  assert.deepEqual(await effectCounts(), beforeEffects);
  assert.equal(stable(await historic(originalOrder)), beforeHistory);
  assert.equal((await getSettlementBill(db, companyId, bill.id)).paidAmount, "70.00");
  pass("close creates no stock cash bill credit invoice event and preserves exact existing history fingerprints");
  const replay = await run(closing); assert.equal(replay.replayed, true); assert.deepEqual(replay.order, closed);
  await reject(run({ ...closing, reason: "同一请求篡改结案原因" }), "idempotency_conflict");
  await reject(run(closing, db, clerk), "idempotency_conflict");
  const closureCount = (await pool.query("SELECT count(*)::integer AS n FROM purchase_order_closures WHERE purchase_order_id=$1 AND company_id=$2", [closed.id, companyId])).rows[0].n;
  assert.equal(closureCount, 1);
  assert.equal(closed.history.filter(row => row.action === "close_remaining").length, 1);
  pass("close replay returns the same revision and rejects changed payload or actor without duplicate evidence");
  await reject(run(receive(closed, "1")), "purchase_not_receivable");
  await assert.rejects(run(action("cancel", closed, { reason: "结案不能撤销已收货" })), error => error.status === 409);
  await assert.rejects(run(close(closed)), error => error.status === 409);
  await reject(run(close(originalOrder)), "revision_conflict");
  await reject(getPurchaseOrder(db, foreignCompany, closed.id), "purchase_order_not_found");
  await reject(run({ ...close(closed), companyId: foreignCompany }, db, actor, foreignCompany), "purchase_order_not_found");
  assert.deepEqual(await effectCounts(), beforeEffects);
  pass("closed is neither cancelled nor receivable and stale or foreign-company requests cannot change it");

  const unreceived = await make({ received: "0" });
  const noReceiptBefore = await effectCounts();
  const closedWithoutReceipt = (await run(close(unreceived.order))).order;
  assert.equal(closedWithoutReceipt.closedQuantity, "100.000000"); assert.equal(closedWithoutReceipt.receivedQuantity, "0.000000");
  assert.deepEqual(await effectCounts(), noReceiptBefore);
  const draftOnly = (await run({ companyId, action: "create", requestId: randomUUID(), supplierId, warehouseId, orderDate: "2026-01-01",
    lines: [{ productId: await product(), quantity: "2", unitPrice: "1", taxRate: "0" }] })).order;
  await assert.rejects(run(close(draftOnly)), error => error.status === 409);
  const cancelled = (await run(action("cancel", draftOnly, { reason: "原采购计划取消原因" }))).order;
  assert.equal(cancelled.status, "cancelled");
  await assert.rejects(run(close(cancelled)), error => error.status === 409);
  const full = await make({ quantity: "2", received: "2" });
  await assert.rejects(run(close(full.order)), error => error.status === 409);
  const invalidReason = await make({ received: "0" });
  for (const reason of ["", "短", " ".repeat(10), "长".repeat(501)]) await assert.rejects(run(close(invalidReason.order, { reason })), error => error.status === 400);
  pass("approved unreceived plans may close while drafts cancelled and fully received plans cannot; reason is required");

  const multiLines = [{ productId: await product(), quantity: "10", unitPrice: "0.333333", taxRate: "0.13" },
    { productId: await product(), quantity: "0.000003", unitPrice: "0.000001", taxRate: "0" },
    { productId: await product(), quantity: "1", unitPrice: "7", taxRate: "0.06" }];
  let multi = (await make({ lines: multiLines, received: "0" })).order;
  multi = (await run(action("receive", multi, { businessDate: "2026-01-02", lines: [
    { purchaseOrderLineId: multi.lines[0].id, quantity: "3", batchNumber: "B1" },
    { purchaseOrderLineId: multi.lines[1].id, quantity: "0.000001", batchNumber: "B1" },
    { purchaseOrderLineId: multi.lines[2].id, quantity: "1", batchNumber: "B1" }] }))).order;
  const multiOriginal = stable(await historic(multi));
  const multiClosed = (await run(close(multi))).order;
  assert.deepEqual(multiClosed.lines.map(line => line.closedQuantity), ["7.000000", "0.000002", "0.000000"]);
  assert.equal(multiClosed.closedQuantity, "7.000002"); assert.equal(multiClosed.remainingQuantity, "0.000000");
  assert.equal(stable(await historic(multi)), multiOriginal);
  pass("whole-order closure keeps six-decimal residuals and already fully received lines exactly unchanged");

  const nextBill = (await financial({ action: "create_bill", sourceType: "purchase_receipt", sourceId: originalFixture.receipt.id, businessDate: "2026-01-04", amount: "69.50" })).bill;
  assert.equal(nextBill.amount, "69.50");
  bill = (await financial({ action: "pay", billId: bill.id, revision: bill.revision, accountId: account.id, businessDate: "2026-01-04", amount: "30.00" })).bill;
  assert.equal(bill.paidAmount, "100.00");
  const payableSources = await getSettlements(db, companyId, new URLSearchParams({ direction: "payable" }));
  const receiptSource = payableSources.sources.find(source => source.sourceType === "purchase_receipt" && source.id === originalFixture.receipt.id);
  assert.ok(receiptSource); assert.equal(receiptSource.amount, "169.50");
  pass("a closed purchase still allows bill confirmation and payment based only on the actual original receipt");
  const returnSource = (await getInventoryReturns(db, companyId, new URLSearchParams({ sourceType: "purchase_receipt", sourceId: String(originalFixture.receipt.id) }))).source;
  const returned = await postInventoryReturn(db, companyId, actor, { companyId, action: "post", requestId: randomUUID(), sourceType: "purchase_receipt", sourceId: originalFixture.receipt.id,
    businessDate: "2026-01-05", reason: "结案后按原收货退回十件", lines: [{ sourceLineId: returnSource.lines[0].id, quantity: "10" }] }, applyReturnCredit);
  assert.equal(returned.returnDocument.amountIncludingTax, "28.25"); assert.equal(returned.returnDocument.financialStatus, "credited");
  const afterReturn = await getPurchaseOrder(db, companyId, closed.id);
  assert.equal(afterReturn.status, "closed"); assert.equal(afterReturn.receivedQuantity, "60.000000");
  assert.equal(afterReturn.closedQuantity, "40.000000"); assert.equal(afterReturn.remainingQuantity, "0.000000");
  assert.equal(afterReturn.revision, closed.revision);
  const balance = (await pool.query("SELECT quantity_on_hand::text AS quantity FROM inventory_balances WHERE company_id=$1 AND product_id=$2 AND warehouse_id=$3 AND batch_number='B1'", [companyId, closed.lines[0].productId, warehouseId])).rows[0];
  assert.equal(balance.quantity, "50.000000");
  assert.equal((await getSettlementBill(db, companyId, bill.id)).paidAmount, "100.00");
  await reject(run(receive(afterReturn, "10", { businessDate: "2026-01-06" })), "purchase_not_receivable");
  pass("post-close return creates real return stock and credit but never reopens procurement or erases paid cash");

  const concurrent = await make();
  const identical = close(concurrent.order), countsBeforeReplay = await effectCounts();
  const closes = await Promise.all([run(identical), run(identical)]);
  assert.deepEqual(closes.map(row => row.replayed).sort(), [false, true]);
  assert.equal(closes[0].order.id, closes[1].order.id);
  assert.deepEqual(await effectCounts(), countsBeforeReplay);
  const contest = await make();
  const contests = await Promise.allSettled([run(close(contest.order)), run(close(contest.order))]);
  assert.equal(contests.filter(row => row.status === "fulfilled").length, 1);
  assert.equal(contests.find(row => row.status === "rejected").reason.code, "revision_conflict");
  pass("same-key simultaneous closure replays once and distinct-key simultaneous closure rejects its stale revision");

  async function runOrderedRace(firstKind) {
    const fixture = await make();
    let enter, release, intercepted = false;
    const entered = new Promise(resolve => { enter = resolve; }), held = new Promise(resolve => { release = resolve; });
    const heldDb = hooked(db, undefined, async sql => {
      if (!intercepted && sql.startsWith("SELECT * FROM purchase_orders") && sql.includes("FOR UPDATE")) { intercepted = true; enter(); await held; }
    });
    const firstPayload = firstKind === "receive" ? receive(fixture.order, "10") : close(fixture.order);
    const secondPayload = firstKind === "receive" ? close(fixture.order) : receive(fixture.order, "10");
    const firstPromise = run(firstPayload, heldDb);
    await Promise.race([entered, firstPromise.then(() => { throw new Error("Expected purchase lock barrier was never entered"); })]);
    const secondPromise = run(secondPayload), rejectedSecond = reject(secondPromise, "revision_conflict");
    try { await awaitAdvisoryWait(); } finally { release(); }
    await Promise.all([firstPromise, rejectedSecond]);
    const current = await getPurchaseOrder(db, companyId, fixture.order.id);
    if (firstKind === "receive") {
      assert.equal(current.status, "partial_received"); assert.equal(current.receivedQuantity, "70.000000"); assert.equal(current.closedQuantity, "0.000000");
      const final = (await run(close(current))).order;
      assert.equal(final.closedQuantity, "30.000000"); assert.equal(final.remainingQuantity, "0.000000");
    } else {
      assert.equal(current.status, "closed"); assert.equal(current.receivedQuantity, "60.000000"); assert.equal(current.closedQuantity, "40.000000");
      await reject(run(receive(current, "10")), "purchase_not_receivable");
    }
    const actual = (await pool.query("SELECT sum(quantity)::text AS quantity FROM purchase_receipt_lines WHERE company_id=$1 AND purchase_order_id=$2", [companyId, current.id])).rows[0].quantity;
    assert.equal(actual, current.receivedQuantity);
  }
  await runOrderedRace("receive");
  pass("receipt holding the inventory lock first commits 70 then stale close fails; refreshed close ends exactly 30");
  await runOrderedRace("close");
  pass("closure holding the inventory lock first rejects the waiting stale receipt and all later new receipts");

  const rawRace = await make();
  let rawEntered, rawRelease, rawIntercepted = false;
  const rawStarted = new Promise(resolve => { rawEntered = resolve; }), rawHeld = new Promise(resolve => { rawRelease = resolve; });
  const holdCloseDb = hooked(db, undefined, async sql => {
    if (!rawIntercepted && sql.startsWith("INSERT INTO purchase_order_closures")) { rawIntercepted = true; rawEntered(); await rawHeld; }
  });
  const closingFirst = run(close(rawRace.order), holdCloseDb);
  await Promise.race([rawStarted, closingFirst.then(() => { throw new Error("Expected evidence insertion barrier was never entered"); })]);
  const rawWriter = pool.query("UPDATE purchase_receipts SET notes='并发直接改写原收货备注' WHERE id=$1", [rawRace.receipt.id]);
  const rawRejected = assert.rejects(rawWriter, error => error.code === "23514");
  try {
    let observed = false;
    for (let i = 0; i < 80; i++) {
      const row = (await pool.query("SELECT count(*)::integer AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE 'UPDATE purchase_receipts SET notes=%'")).rows[0];
      if (row.n > 0) { observed = true; break; }
      await pause(25);
    }
    assert.equal(observed, true, "Raw receipt writer must wait for the closing parent row lock");
  } finally { rawRelease(); }
  await Promise.all([closingFirst, rawRejected]);
  assert.equal((await getPurchaseOrder(db, companyId, rawRace.order.id)).status, "closed");
  assert.equal((await pool.query("SELECT notes FROM purchase_receipts WHERE id=$1", [rawRace.receipt.id])).rows[0].notes, "");
  pass("direct receipt SQL cannot pass an old status snapshot while a concurrent close holds the parent row lock");

  await mustReject("closed order cannot change original quantity or ordered money", () => probeSql("UPDATE purchase_order_lines SET quantity=quantity+1,amount_excluding_tax=amount_excluding_tax+unit_price WHERE purchase_order_id=$1", [closed.id]));
  await mustReject("closed order cannot alter accumulated received quantity", () => probeSql("UPDATE purchase_order_lines SET received_quantity=received_quantity-1 WHERE purchase_order_id=$1", [closed.id]));
  await mustReject("closed residual cannot be reduced to reopen a hidden remaining quantity", () => probeSql("UPDATE purchase_order_lines SET closed_quantity=closed_quantity-1 WHERE purchase_order_id=$1", [closed.id]));
  await mustReject("closed state cannot be reset to approved directly", () => probeSql("UPDATE purchase_orders SET status='approved' WHERE id=$1", [closed.id]));
  for (const operation of ["UPDATE purchase_order_closures SET reason='篡改结束采购原因' WHERE purchase_order_id=$1", "DELETE FROM purchase_order_closures WHERE purchase_order_id=$1", "UPDATE purchase_order_versions SET reason='篡改旧版本' WHERE purchase_order_id=$1", "UPDATE purchase_requests SET response_json='{}' WHERE purchase_order_id=$1"]) {
    await mustReject(`immutable closure provenance: ${operation.split(" ").slice(0, 3).join(" ")}`, () => probeSql(operation, [closed.id]));
  }
  await mustReject("closure evidence cannot be truncated", () => probeSql("TRUNCATE purchase_order_closures CASCADE"));
  await mustReject("closed purchase cannot acquire a fabricated future baseline revision", () => probeSql(`INSERT INTO purchase_order_versions
    (company_id,purchase_order_id,revision,action,reason,actor_user_id,request_id,snapshot_json)
    SELECT company_id,purchase_order_id,999,'baseline','伪造闭单后的未来版本',actor_user_id,$2,jsonb_set(snapshot_json,'{revision}','999'::jsonb)
    FROM purchase_order_versions WHERE purchase_order_id=$1 AND action='close_remaining'`, [closed.id, randomUUID()]));
  for (const fakeAction of ["create", "close_remaining"]) {
    await mustReject(`closed purchase rejects an unrelated ${fakeAction} idempotency receipt`, () => probeSql(`INSERT INTO purchase_requests
      (company_id,request_id,request_hash,action,actor_user_id,purchase_order_id,response_json) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [companyId, randomUUID(), "0".repeat(64), fakeAction, actor.id, closed.id, JSON.stringify(result)]));
  }
  await mustReject("closure provenance cannot reference another company order", () => probeSql(`INSERT INTO purchase_order_closures
    (company_id,purchase_order_id,source_revision,closed_revision,reason,actor_user_id,request_id,snapshot_json,created_at)
    SELECT $2,purchase_order_id,source_revision,closed_revision,reason,actor_user_id,$3,snapshot_json,created_at
    FROM purchase_order_closures WHERE purchase_order_id=$1`, [closed.id, foreignCompany, randomUUID()]));

  // A helper bug must not commit misleading close history even if every SQL statement itself is valid.
  const corruptVersion = hooked(db, (sql, values) => {
    if (!sql.startsWith("INSERT INTO purchase_order_versions")) return values;
    const changed = [...values], snapshot = JSON.parse(changed.at(-1));
    if (snapshot.status !== "closed") return values;
    snapshot.lines[0].quantity = "999.000000"; changed[changed.length - 1] = JSON.stringify(snapshot); return changed;
  });
  const versionVictim = await make();
  await mustReject("closed immutable version must match the actual original ordered quantities", () => run(close(versionVictim.order), corruptVersion));
  const corruptRequest = hooked(db, (sql, values) => {
    if (!sql.startsWith("INSERT INTO purchase_requests")) return values;
    const changed = [...values], response = JSON.parse(changed.at(-1)); response.order.revision = 999;
    changed[changed.length - 1] = JSON.stringify(response); return changed;
  });
  const requestVictim = await make();
  await mustReject("close cached response revision must match the actual saved version", () => run(close(requestVictim.order), corruptRequest));
  const missingEvidence = hooked(db, (sql, values) => {
    if (!sql.startsWith("INSERT INTO purchase_order_closures")) return values;
    const changed = [...values]; changed[1] = foreignCompany; return changed;
  });
  const evidenceVictim = await make();
  await mustReject("missing closure evidence atomically rolls back header and line closed quantities", () => run(close(evidenceVictim.order), missingEvidence));
  assert.equal((await getPurchaseOrder(db, companyId, evidenceVictim.order.id)).status, "partial_received");
  for (const mode of ["missing_identity", "missing_closed_quantity", "wrong_remaining_quantity", "empty_cached_order", "wrong_cached_actor", "duplicate_cached_history"]) {
    const victim = await make();
    const malformed = hooked(db, (sql, values) => {
      const changed = [...values];
      if (sql.startsWith("INSERT INTO purchase_order_versions")) {
        const snapshot = JSON.parse(changed.at(-1));
        if (snapshot.status !== "closed") return values;
        if (mode === "missing_identity") { delete snapshot.id; delete snapshot.revision; }
        if (mode === "missing_closed_quantity") delete snapshot.lines[0].closedQuantity;
        if (mode === "wrong_remaining_quantity") snapshot.lines[0].remainingQuantity = "40.000000";
        changed[changed.length - 1] = JSON.stringify(snapshot);
      }
      if (sql.startsWith("INSERT INTO purchase_requests")) {
        if (mode === "empty_cached_order") changed[changed.length - 1] = JSON.stringify({ order: {}, replayed: false });
        if (mode === "wrong_cached_actor") changed[4] = clerk.id;
        if (mode === "duplicate_cached_history") {
          const response = JSON.parse(changed.at(-1));
          response.order.history = response.order.history.map(() => response.order.history[0]);
          changed[changed.length - 1] = JSON.stringify(response);
        }
      }
      return changed;
    });
    await mustReject(`closure evidence rejects ${mode} rather than a nullable or forged snapshot`, () => run(close(victim.order), malformed));
  }
  await mustReject("closed receipt quantities and cumulative money cannot be rewritten by an internal writer", () => probeSql(`UPDATE purchase_receipt_lines SET quantity=quantity-1,
    amount_excluding_tax=round((quantity_before+quantity-1)*unit_price,2)-round(quantity_before*unit_price,2),
    tax_amount=round(round((quantity_before+quantity-1)*unit_price,2)*tax_rate,2)-round(round(quantity_before*unit_price,2)*tax_rate,2),
    amount_including_tax=round((quantity_before+quantity-1)*unit_price,2)-round(quantity_before*unit_price,2)
      +round(round((quantity_before+quantity-1)*unit_price,2)*tax_rate,2)-round(round(quantity_before*unit_price,2)*tax_rate,2)
    WHERE purchase_order_id=$1`, [concurrent.order.id]));
  await mustReject("closed receipt lines cannot be deleted even before a later return references them", () => probeSql("DELETE FROM purchase_receipt_lines WHERE purchase_order_id=$1", [concurrent.order.id]));

  const fullyReceivedClosedLine = multiClosed.lines.find(line => line.closedQuantity === "0.000000");
  assert.ok(fullyReceivedClosedLine);
  await assert.rejects(probeSql("UPDATE purchase_order_lines SET purchase_order_id=$1 WHERE id=$2", [evidenceVictim.order.id, fullyReceivedClosedLine.id]),
    error => error.code === "23514" && /identity cannot be reassigned/.test(error.message));
  assert.equal((await pool.query("SELECT purchase_order_id FROM purchase_order_lines WHERE id=$1", [fullyReceivedClosedLine.id])).rows[0].purchase_order_id, multiClosed.id);
  pass("closed fully-received zero-ended line cannot reparent into an open order: existing immutable identity guard rejects it");
  await assert.rejects(probeSql("UPDATE purchase_order_lines SET purchase_order_id=$1 WHERE id=$2", [evidenceVictim.order.id, closed.lines[0].id]),
    error => error.code === "23514" && /identity cannot be reassigned/.test(error.message));
  pass("closed positive-ended line cannot reparent into an open order even when the new-parent lookup is open");
  await assert.rejects(probeSql("UPDATE purchase_order_lines SET purchase_order_id=$1 WHERE id=$2", [closed.id, evidenceVictim.order.lines[0].id]),
    error => error.code === "23514" && /Closed purchase lines cannot change/.test(error.message));
  assert.equal((await pool.query("SELECT purchase_order_id FROM purchase_order_lines WHERE id=$1", [evidenceVictim.order.lines[0].id])).rows[0].purchase_order_id, evidenceVictim.order.id);
  pass("open purchase line cannot reparent into a closed order: new-parent closed guard rejects it");

  const renamedActorFixture = await make(), nameBefore = actor.displayName;
  await pool.query("UPDATE users SET display_name='收货后更名的新姓名' WHERE id=$1", [actor.id]);
  try {
    const renamedResult = await run(close(renamedActorFixture.order), db, { ...actor, displayName: "收货后更名的新姓名" });
    assert.equal(renamedResult.order.status, "closed");
    pass("changing an operator display name after receiving does not invalidate unchanged receipt business history");
  } catch (error) {
    if (error.code !== "23514") throw error;
    findings.push("Operator display-name rename prevents legitimate close without any quantity or money change");
    console.log("FINDING Operator display-name rename prevents legitimate close without any quantity or money change");
  } finally { await pool.query("UPDATE users SET display_name=$1 WHERE id=$2", [nameBefore, actor.id]); }

  const listed = await getPurchasing(db, companyId, new URLSearchParams({ status: "closed", q: closed.orderNumber }));
  assert.equal(listed.total, 1); assert.equal(listed.orders[0].remainingQuantity, "0.000000"); assert.equal(listed.orders[0].closedQuantity, "40.000000");
  for (const format of ["summary", "detail"]) {
    const input = parseOperationsExport({ companyId, module: "purchasing", format, status: "closed", q: closed.orderNumber, dateFrom: "2026-01-01", dateTo: "2026-01-31" });
    const exported = await exportOperations(db, input, actor);
    assert.equal(exported.documentCount, 1); assert.equal(exported.csv[0], "\uFEFF");
    const rows = exported.csv.slice(1).trimEnd().split("\r\n").map(line => (line.match(/"(?:[^"]|"")*"/g) ?? []).map(cell => cell.slice(1, -1).replaceAll('""', '"')));
    const headers = rows[0], closedColumn = headers.findIndex(label => /终止数量|结束数量|已结束|已终止/.test(label)), remainingColumn = headers.findIndex(label => /待收|待执行/.test(label));
    assert.ok(closedColumn >= 0, `${format} CSV must expose the ended quantity`); assert.ok(remainingColumn >= 0, `${format} CSV must expose remaining quantity`);
    const orderRow = format === "summary" ? rows[1] : rows.find(row => row[0] === "采购订单行");
    assert.ok(orderRow); assert.equal(orderRow[closedColumn], "40.000000"); assert.equal(orderRow[remainingColumn], "0.000000");
  }
  pass("closed status search and BOM CSV summary or detail agree on 40 ended and zero still receivable");

  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, actor.id, clerk.id]);
  const session = async userId => {
    const token = randomBytes(32).toString("base64url");
    await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '15 minutes')", [createHash("sha256").update(token).digest("hex"), userId]);
    return `zhixu_session=${token}`;
  };
  const ownerCookie = await session(actor.id), clerkCookie = await session(clerk.id);
  const { GET, POST } = await import("../app/api/purchasing/route.ts");
  const { COMPANY_ROLES } = await import("../lib/auth.ts");
  const url = "http://127.0.0.1:3001/api/purchasing";
  const request = (body, cookie = ownerCookie, origin = "http://127.0.0.1:3001") => new Request(url, { method: "POST", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const routeFixture = await make();
  assert.equal((await POST(request(close(routeFixture.order), clerkCookie))).status, 403);
  assert.equal((await POST(request(close(routeFixture.order), ""))).status, 401);
  assert.equal((await POST(request(close(routeFixture.order), ownerCookie, "https://foreign.invalid"))).status, 403);
  assert.equal((await POST(request({ ...close(routeFixture.order), companyId: foreignCompany }))).status, 403);
  const ownerRole = COMPANY_ROLES.find(role => role.key === "owner"), originalPermissions = ownerRole.permissions;
  try {
    for (const permission of ["suppliers.read", "suppliers.write", "inventory.approve"]) {
      ownerRole.permissions = originalPermissions.filter(value => value !== permission);
      assert.equal((await POST(request(close(routeFixture.order)))).status, 403, `Missing ${permission} must block closure`);
    }
  } finally { ownerRole.permissions = originalPermissions; }
  assert.equal((await getPurchaseOrder(db, companyId, routeFixture.order.id)).status, "partial_received");
  pass("actual route rejects unauthenticated foreign-origin foreign-company operator and every missing required permission");
  const httpBody = close(routeFixture.order), firstResponse = await POST(request(httpBody));
  assert.equal(firstResponse.status, 200, await firstResponse.clone().text());
  const firstJson = await firstResponse.json(); assert.equal(firstJson.order.status, "closed"); assert.equal(firstJson.replayed, false);
  const repeatedResponse = await POST(request(httpBody)); assert.equal(repeatedResponse.status, 200); assert.equal((await repeatedResponse.json()).replayed, true);
  const readResponse = await GET(new Request(`${url}?companyId=${companyId}&status=closed&q=${encodeURIComponent(routeFixture.order.orderNumber)}`, { headers: { Cookie: ownerCookie } }));
  assert.equal(readResponse.status, 200); assert.equal((await readResponse.json()).orders[0].remainingQuantity, "0.000000");
  pass("real API close replay and filtered GET preserve the same closed residual contract");
  console.log(JSON.stringify({ checks, findings }));
  if (findings.length) process.exitCode = 1;
} catch (error) {
  console.error(`Purchase close audit failed: ${error?.code ?? error?.name ?? "unknown"} ${String(error?.message ?? "").slice(0, 300)}`);
  process.exitCode = 1;
} finally {
  if (pool) await pool.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
  console.log("Removed only the exact isolated purchase-close audit database.");
}
