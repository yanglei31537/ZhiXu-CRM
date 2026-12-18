import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createPreviewSnapshot, removePreviewSnapshot, validationProcessEnvironment } from "./validation-source-snapshot.mjs";
import { seedProductionPreview } from "./seed-production-preview.mjs";

// No source database mutations, real accounts, shared Next output, or production deployment.
const allowedFlags = new Set(["--confirm-isolated-production-workflow-preview", "--seed-only-validation", "--account-ledger-fixture", "--opening-output-fixture", "--purchase-close-fixture", "--purchase-receipts-fixture", "--finance-workspace-fixture", "--sales-reservations-fixture", "--warehouse-locations-fixture", "--with-sales-reservations-candidate", "--production-return-fixture", "--with-production-material-return-candidate", "--shipment-settlement-fixture", "--operation-recovery-faults"]);
if (!process.argv.includes("--confirm-isolated-production-workflow-preview") || process.argv.slice(2).some(flag => !allowedFlags.has(flag))) throw new Error("Requires explicit --confirm-isolated-production-workflow-preview and only documented optional fixture flags");
if (process.argv.includes("--with-production-material-return-candidate") && !process.argv.includes("--production-return-fixture")) throw new Error("The return candidate requires its isolated production-return fixture");
if (process.argv.includes("--operation-recovery-faults") && !process.argv.includes("--shipment-settlement-fixture")) throw new Error("Recovery faults require the isolated shipment-settlement fixture");
if (process.argv.includes("--with-sales-reservations-candidate") && !process.argv.includes("--sales-reservations-fixture")) throw new Error("Reservation candidate requires its isolated sales-reservations fixture");
const source = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(source.hostname) || source.port !== "55432") throw new Error("Only local development PostgreSQL 55432 allowed");
const runId = randomUUID().replaceAll("-", ""), databaseName = `zhixu_validation_ui_production_${runId}`;
assert.match(databaseName, /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
const target = new URL(source.href); target.pathname = `/${databaseName}`;
const base = "http://127.0.0.1:3002", repoRoot = fileURLToPath(new URL("..", import.meta.url));
const seedOnly = process.argv.includes("--seed-only-validation"), username = `production_${randomBytes(5).toString("hex")}`;
const admin = new pg.Pool({ connectionString: source.href, max: 1 });
let password = "", pool, child, childError, snapshot, created = false, serverOutput = "", stopRequested = false, stopResolve;
const stopped = new Promise(done => { stopResolve = done; });
const stop = () => { stopRequested = true; stopResolve(); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
if (!seedOnly) {
  process.stdin.setEncoding("utf8"); process.stdin.resume();
  process.stdin.on("data", input => { if (String(input).trim().toUpperCase() === "STOP") stop(); });
  process.stdin.on("end", stop);
}
const expiry = setTimeout(stop, 3 * 60 * 60 * 1000);
const redact = text => String(text).replaceAll(password || "unused-password", "[redacted]").replaceAll(target.href, "[isolated database]").replaceAll(source.href, "[source database]");
try {
  if (!seedOnly) await new Promise((done, reject) => {
    const probe = createServer(); probe.once("error", reject); probe.listen(3002, "127.0.0.1", () => probe.close(done));
  });
  await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
  process.env.DATABASE_URL = target.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  pool.on("error", error => console.error(`Preview pool error: ${error.code ?? "unknown"}`));
  await migrate(drizzle(pool), { migrationsFolder: resolve(repoRoot, "drizzle-postgres") });
  if (process.argv.includes("--with-sales-reservations-candidate") && !(await pool.query("SELECT to_regclass('public.sales_stock_reservations') IS NOT NULL AS present")).rows[0].present) {
    await pool.query(await readFile(resolve(repoRoot, "drizzle-postgres/0060_sales_stock_reservations.sql"), "utf8"));
  }
  if (process.argv.includes("--with-production-material-return-candidate") && !(await pool.query("SELECT to_regclass('public.production_material_returns') IS NOT NULL AS present")).rows[0].present) {
    const candidate = await readFile(resolve(repoRoot, "drizzle-postgres/0057_production_material_returns.sql"), "utf8"), client = await pool.connect();
    try { await client.query("BEGIN"); for (const statement of candidate.split("--> statement-breakpoint")) if (statement.trim()) await client.query(statement); await client.query("COMMIT"); }
    catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  }
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"), db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { hashPassword, validatePasswordStrength } = await import("../lib/passwords.ts");
  do { password = `Test@9Aa${randomBytes(12).toString("hex")}`; } while (!validatePasswordStrength(password, username).valid);
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,short_name,tax_number) VALUES ('仅生产隔离验收·虚构企业','生产隔离验收','TEST00000000000901')");
  await pool.query("INSERT INTO system_settings(company_id) VALUES ($1)", [companyId]);
  const actorId = await insert("INSERT INTO users(username,display_name,password_hash,must_change_password,global_role,status) VALUES ($1,'生产隔离验收管理员',$2,0,'platform_admin','active')", [username, await hashPassword(password)]);
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active')", [companyId, actorId]);
  const fixtures = await seedProductionPreview({ db, companyId, actorId });
  const { getProductionWorkOrder, getProductionBom } = await import("../lib/production-service.ts");
  const editable = await getProductionWorkOrder(db, companyId, fixtures.editableDraft.id);
  assert.equal(editable.status, "draft"); assert.deepEqual(editable.lines.map(line => line.requiredQuantity), ["2.246912", "5.308642"]);
  const archived = await getProductionWorkOrder(db, companyId, fixtures.archivedBomDraft.id);
  assert.equal(archived.status, "draft"); assert.equal((await getProductionBom(db, companyId, archived.bomId)).status, "archived");
  assert.equal((await getProductionWorkOrder(db, companyId, fixtures.copySources.workOrder.id)).status, "approved");
  assert.equal((await getProductionBom(db, companyId, fixtures.copySources.bom.id)).status, "active");
  const disabled = await getProductionWorkOrder(db, companyId, fixtures.disabledMaterialDraft.id);
  assert.equal(disabled.lines[0].productStatus, "archived"); assert.equal(disabled.status, "draft");
  const ready = await getProductionWorkOrder(db, companyId, fixtures.readyToIssue.id);
  assert.equal(ready.status, "approved"); assert.equal(ready.issue, null); assert.equal(ready.completion, null);
  assert.equal(ready.materialCost, "0"); assert.deepEqual(ready.lines.map(line => line.requiredQuantity), ["4.000000", "6.000000"]);
  const movements = (await pool.query("SELECT movement_type,quantity_delta::text AS quantity,document_id FROM inventory_movements WHERE company_id=$1 ORDER BY id", [companyId])).rows;
  assert.deepEqual(movements.map(row => row.movement_type), ["purchase_in", "purchase_in"]);
  assert.ok(movements.every(row => row.quantity === "100.000000" && Number(row.document_id) === fixtures.purchase.inventoryDocumentId));
  for (const table of ["settlement_bills", "settlement_payments", "production_issues", "production_completions"]) assert.equal(Number((await pool.query(`SELECT count(*) AS n FROM ${table} WHERE company_id=$1`, [companyId])).rows[0].n), 0);
  const ledgerFixtures = process.argv.includes("--account-ledger-fixture") || process.argv.includes("--finance-workspace-fixture")
    ? await (await import("./seed-account-ledger-preview.mjs")).seedAccountLedgerPreview({ db, companyId, actorId }) : null;
  const purchaseCloseFixture = process.argv.includes("--purchase-close-fixture") || process.argv.includes("--purchase-receipts-fixture") || process.argv.includes("--finance-workspace-fixture")
    ? await (await import("./seed-purchasing-close-preview.mjs")).seedPurchasingClosePreview({ db, companyId, actorId }) : null;
  const productionReturnFixture = process.argv.includes("--production-return-fixture")
    ? await (await import("./seed-production-return-preview.mjs")).seedProductionReturnPreview({ db, companyId, actorId, fixtures }) : null;
  const shipmentSettlementFixture = process.argv.includes("--shipment-settlement-fixture")
    ? await (await import("./seed-shipment-settlement-preview.mjs")).seedShipmentSettlementPreview({ db, companyId, actorId, fixtures }) : null;
  const purchaseReceiptsFixture = process.argv.includes("--purchase-receipts-fixture")
    ? await (await import("./seed-purchase-receipts-preview.mjs")).seedPurchaseReceiptsPreview({ db, companyId, actorId, purchaseCloseFixture }) : null;
  let openingOutputFixture = null;
  if (process.argv.includes("--opening-output-fixture")) {
    const day = new Date(`${fixtures.businessDate}T00:00:00Z`); day.setUTCDate(day.getUTCDate() - 1);
    const { mutateInventoryOpening } = await import("../lib/inventory-opening-service.ts");
    const result = await mutateInventoryOpening(db, companyId, { id: actorId, displayName: "生产隔离验收管理员" }, {
      companyId, action: "create", requestId: randomUUID(), warehouseId: fixtures.targetWarehouseId, cutoffDate: day.toISOString().slice(0, 10), costBasis: "book_cost",
      reason: "隔离验收：期初明细打印版式核对，全部为虚构数据", lines: [{ productId: fixtures.productIds.readyFinished, unit: "套", quantity: "10.125", unitCost: "2.345678", sourceAmount: "23.75", batchNumber: "OUTPUT-PREVIEW-1", zeroCostReason: "" }],
    });
    openingOutputFixture = { id: result.opening.id, number: result.opening.openingNumber, revision: result.opening.revision, status: result.opening.status };
    assert.equal(openingOutputFixture.status, "draft");
    assert.equal(Number((await pool.query("SELECT count(*) AS n FROM inventory_movements WHERE warehouse_id=$1 AND company_id=$2", [fixtures.targetWarehouseId, companyId])).rows[0].n), 0);
  }
  const financeWorkspaceFixture = process.argv.includes("--finance-workspace-fixture")
    ? await (await import("./seed-finance-workspace-preview.mjs")).seedFinanceWorkspacePreview({ db, companyId, actorId, ledgerFixtures, purchaseCloseFixture }) : null;
  const salesReservationsFixture = process.argv.includes("--sales-reservations-fixture")
    ? await (await import("./seed-sales-reservations-preview.mjs")).seedSalesReservationsPreview({ db, companyId, actorId }) : null;
  const warehouseLocationsFixture = process.argv.includes("--warehouse-locations-fixture")
    ? await (await import("./seed-warehouse-locations-preview.mjs")).seedWarehouseLocationsPreview({ db, companyId, actorId }) : null;
  console.log(JSON.stringify({ status: "SEEDED", scenarios: 5, companyId, fixtures, ledgerFixtures, openingOutputFixture, purchaseCloseFixture, productionReturnFixture, shipmentSettlementFixture, purchaseReceiptsFixture, financeWorkspaceFixture, salesReservationsFixture, warehouseLocationsFixture, userBusinessDataTouched: false }));
  if (!seedOnly) {
    if (stopRequested) throw new Error("Preview stopped before startup");
    snapshot = await createPreviewSnapshot(repoRoot, runId);
    if (process.argv.includes("--operation-recovery-faults")) console.log(JSON.stringify({ status: "ISOLATED_FAULTS", ...await (await import("./operation-recovery-preview-faults.mjs")).installRecoveryPreviewFaults(snapshot, databaseName) }));
    const sourceTypesBefore = await readFile(resolve(repoRoot, "next-env.d.ts"), "utf8");
    const childEnv = validationProcessEnvironment({ DATABASE_URL: target.href, ZHIXU_VALIDATION_MODE: "1", APP_ENV: "development", DEMO_MODE: "false",
      AUTH_SECRET: randomBytes(32).toString("hex"), INITIAL_ADMIN_USERNAME: username, INITIAL_ADMIN_PASSWORD: password, DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY,
      DB_SSL_MODE: "disable", MIGRATIONS_PATH: resolve(snapshot.snapshotRoot, "drizzle-postgres"), LOCAL_STORAGE_PATH: resolve(snapshot.runRoot, "storage"),
      AUTH_TRUSTED_ORIGINS: `${base},http://localhost:3002`, AUTH_COOKIE_SECURE: "false", NEXT_TELEMETRY_DISABLED: "1" });
    child = spawn(process.execPath, [resolve(snapshot.snapshotRoot, "node_modules/next/dist/bin/next"), "dev", "--hostname", "127.0.0.1", "--port", "3002"],
      { cwd: snapshot.snapshotRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: childEnv });
    child.stdout.on("data", data => { serverOutput = (serverOutput + data).slice(-10000); }); child.stderr.on("data", data => { serverOutput = (serverOutput + data).slice(-10000); });
    child.once("error", error => { childError = error; stopResolve(); }); child.once("exit", () => stopResolve());
    let healthy = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (stopRequested) throw new Error("Preview stopped during startup");
      if (childError) throw childError;
      if (child.exitCode != null) throw new Error(`Isolated Next server exited ${child.exitCode}`);
      try { if ((await fetch(`${base}/api/ready`, { signal: AbortSignal.timeout(4000) })).ok) { healthy = true; break; } } catch { /* first compilation */ }
      await delay(500);
    }
    assert.ok(healthy, "isolated Next must become ready");
    const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ username, password }), signal: AbortSignal.timeout(45000) });
    assert.equal(login.status, 200, await login.clone().text());
    const cookie = login.headers.get("set-cookie")?.split(";")[0]; assert.ok(cookie);
    const detail = await fetch(`${base}/api/production?companyId=${companyId}&id=${fixtures.readyToIssue.id}`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(45000) });
    assert.equal(detail.status, 200, await detail.clone().text()); const body = await detail.json();
    assert.equal(body.workOrder.id, fixtures.readyToIssue.id); assert.equal(body.workOrder.status, productionReturnFixture ? "issued" : "approved");
    assert.ok(body.stock.some(row => row.batchNumber === fixtures.rawBatchNumber));
    const page = await fetch(base, { signal: AbortSignal.timeout(90000) }); assert.equal(page.status, 200); await page.text();
    const snapshotTypes = await readFile(resolve(snapshot.snapshotRoot, "next-env.d.ts"), "utf8");
    for (let repeat = 0; repeat < 3; repeat++) {
      await delay(1000); assert.equal((await fetch(`${base}/api/ready`, { signal: AbortSignal.timeout(4000) })).status, 200);
      assert.equal(await readFile(resolve(snapshot.snapshotRoot, "next-env.d.ts"), "utf8"), snapshotTypes);
    }
    assert.equal(await readFile(resolve(repoRoot, "next-env.d.ts"), "utf8"), sourceTypesBefore, "preview must not rewrite main next-env.d.ts");
    console.log(JSON.stringify({ status: "READY", url: `${base}/#/production`, username, password, companyId, fixtures, ledgerFixtures, openingOutputFixture, purchaseCloseFixture, productionReturnFixture, shipmentSettlementFixture, purchaseReceiptsFixture, financeWorkspaceFixture, salesReservationsFixture, warehouseLocationsFixture, databaseName, snapshotRoot: snapshot.snapshotRoot, sourceTypesUnchanged: true, userBusinessDataTouched: false }));
    console.log("Synthetic data only. Type STOP then Enter to stop this exact child and remove its exact database/source snapshot. Shared dependencies are untouched. Automatic expiry: 3 hours.");
    await stopped;
    if (!stopRequested) throw childError ?? new Error(`Preview server exited unexpectedly (${child.exitCode ?? "unknown"})`);
  }
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : error));
  if (serverOutput) console.error(redact(serverOutput.split("\n").slice(-20).join("\n")));
  if (!stopRequested) process.exitCode = 1;
} finally {
  clearTimeout(expiry);
  if (child?.pid && child.exitCode == null) {
    const kill = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    const result = await new Promise((done, reject) => { kill.once("error", reject); kill.once("exit", done); });
    if (result !== 0 && child.exitCode == null) throw new Error("Preview child stop failed; its database and snapshot were retained");
    for (let attempt = 0; attempt < 30 && child.exitCode == null; attempt++) await delay(100);
    if (child.exitCode == null) throw new Error("Preview child exit unconfirmed; no cleanup was performed");
  }
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`); console.log(`Removed exact isolated database ${databaseName}`); }
  await admin.end();
  if (snapshot) { await removePreviewSnapshot(snapshot); console.log(`Removed exact preview snapshot ${snapshot.runRoot}`); }
  if (!seedOnly) process.stdin.pause();
}
