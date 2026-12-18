import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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
import { seedPurchasingPreview } from "./seed-purchasing-preview.mjs";

// Explicit, synthetic-only browser acceptance environment. No writes to the source DB.
if (!process.argv.includes("--confirm-isolated-historical-migration-preview")) throw new Error("Explicit isolated historical preview flag required");
const source = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(source.hostname) || source.port !== "55432") throw new Error("Only local development PostgreSQL 55432 allowed");
const runId = randomUUID().replaceAll("-", ""), databaseName = `zhixu_validation_ui_history_${runId}`;
assert.match(databaseName, /^zhixu_validation_ui_history_[a-f0-9]{32}$/);
const target = new URL(source.href); target.pathname = `/${databaseName}`;
const base = "http://127.0.0.1:3002", username = `acceptance_${randomBytes(5).toString("hex")}`;
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const seedOnly = process.argv.includes("--seed-only-validation");
let password = "", child, childError, pool, snapshot, created = false, serverOutput = "";
const admin = new pg.Pool({ connectionString: source.href, max: 1 });
let stopResolve, stopRequested = false; const stopped = new Promise(done => { stopResolve = done; });
const stop = () => { stopRequested = true; stopResolve(); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
process.stdin.setEncoding("utf8"); process.stdin.resume();
process.stdin.on("data", input => { if (String(input).trim().toUpperCase() === "STOP") stop(); });
process.stdin.on("end", stop);
const expiry = setTimeout(stop, 3 * 60 * 60 * 1000);

try {
  // Refuse an occupied port before creating any DB; never stop somebody else's process.
  if (!seedOnly) await new Promise((done, reject) => {
    const probe = createServer(); probe.once("error", reject); probe.listen(3002, "127.0.0.1", () => probe.close(done));
  });
  await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
  process.env.DATABASE_URL = target.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  pool.on("error", error => console.error(`Preview pool error: ${error.code ?? "unknown"}`));
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  if (process.argv.includes("--candidate-0051") && !(await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='migration_order_groups' AND column_name='creation_transaction_id'")).rowCount) await pool.query(await readFile(new URL("../drizzle-postgres/0051_historical_order_group_validation.sql", import.meta.url), "utf8"));
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"), db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { hashPassword, validatePasswordStrength } = await import("../lib/passwords.ts");
  do { password = `Test@9Aa${randomBytes(12).toString("hex")}`; } while (!validatePasswordStrength(password, username).valid);
  const { encryptSecret } = await import("../lib/secrets.ts");
  const { getHistoricalOrderMigration, commitHistoricalOrderMigration } = await import("../lib/historical-order-migration-service.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,short_name,tax_number) VALUES ('仅隔离验收·虚构企业','隔离验收','TEST00000000000901')");
  await pool.query("INSERT INTO system_settings(company_id) VALUES ($1)", [companyId]);
  const actor = { id: await insert("INSERT INTO users(username,display_name,password_hash,must_change_password,global_role,status) VALUES ($1,'隔离验收管理员',$2,0,'platform_admin','active')", [username, await hashPassword(password)]), displayName: "隔离验收管理员" };
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active')", [companyId, actor.id]);
  const purchasingFixtures = await seedPurchasingPreview({ db, companyId, actorId: actor.id });
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'SYN-G','虚构测试集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C01','虚构客户主体一')", [companyId, groupId]);
  const customer2Id = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C02','虚构客户主体二')", [companyId, groupId]);
  await insert("INSERT INTO customer_org_units(company_id,customer_group_id,customer_id,code,name) VALUES ($1,$2,$3,'D01','研发采购部')", [companyId, groupId, customerId]);
  await insert("INSERT INTO customer_org_units(company_id,customer_group_id,customer_id,code,name) VALUES ($1,$2,$3,'D02','行政采购部')", [companyId, groupId, customer2Id]);
  const project = async (name, key) => {
    const id = `MIG-${randomUUID()}`; await pool.query("INSERT INTO migration_projects(id,company_id,name,source_provider,status,created_by_user_id) VALUES ($1,$2,$3,$4,'ready',$5)", [id, companyId, name, `仅虚构验收/${key}`, actor.id]); return id;
  };
  const stageSheet = async (projectId, sheet, entityType, values, originalName = "仅用于验收的历史表.xlsx") => {
    const fileId = `FILE-${randomUUID()}`, documentId = `DOC-${randomUUID()}`;
    await pool.query("INSERT INTO source_documents(id,company_id,object_key,original_name,content_type,size) VALUES ($1,$2,'synthetic-no-physical-file',$3,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',0)", [documentId, companyId, originalName]);
    await pool.query("INSERT INTO migration_files(id,company_id,project_id,source_document_id,module,file_format,file_hash,status) VALUES ($1,$2,$3,$4,'orders','xlsx',$5,'ready')", [fileId, companyId, projectId, documentId, createHash('sha256').update(fileId).digest('hex')]);
    const mapping = Object.fromEntries(Object.keys(values[0]).map(k => [k,k]));
    const rows = await Promise.all(values.map(async (n,i) => ({ row: i+2, normalized: n, raw: await encryptSecret(JSON.stringify({ values: n, source: { sheetName: sheet, rowNumber: i+2, sourceDocumentId: documentId, excelDateSystem: "1900" } })) })));
    await pool.query(`INSERT INTO migration_records(company_id,project_id,file_id,source_sheet,source_row_number,entity_type,raw_encrypted,normalized_json,proposed_json,status)
      SELECT $1,$2,$3,$4,x.row,$5,x.raw,x.normalized,$6::jsonb,'blocked'
      FROM jsonb_to_recordset($7::jsonb) AS x(row integer,raw text,normalized jsonb)`,
    [companyId, projectId, fileId, sheet, entityType, JSON.stringify({ fieldMapping: mapping, fieldMappingDirection: "source_to_target", workspace: { initialized: true, decision: "create" } }), JSON.stringify(rows)]);
    return fileId;
  };
  const line = (id, overrides = {}) => ({ externalOrderKey: "UI-SPLIT-2016", orderNumber: "原系统2016-001", externalLineKey: String(id), customerCode: "C01", departmentCode: "D01", orderDate: "2016-02-29", status: "completed", invoiceStatus: "pending", paymentStatus: "unpaid", productCode: `SYN-${id}`, productName: `虚构商品 ${id}`, specification: "仅用于验收", quantity: "1", unit: "件", unitPrice: "113", amountExcludingTax: "100", taxAmount: "13", amountIncludingTax: "113", taxRate: "0.13", ...overrides });
  const splitProjectId = await project("待归档：1张原单拆为3个主体/税率子单", "split");
  await stageSheet(splitProjectId, "原单头", "order", [{ externalOrderKey: "UI-SPLIT-2016", orderNumber: "原系统2016-001", orderDate: "2016-02-29", sourceLineCount: 3, amountExcludingTax: "300", taxAmount: "32", amountIncludingTax: "332" }]);
  await stageSheet(splitProjectId, "主体一13%", "order_item", [line(1)]);
  await stageSheet(splitProjectId, "主体一6%", "order_item", [line(2, { taxRate: "0.06", quantity: "2", unitPrice: "53", amountIncludingTax: "106", taxAmount: "6" })]);
  await stageSheet(splitProjectId, "主体二13%", "order_item", [line(3, { customerCode: "C02", departmentCode: "D02" })]);
  const bigProjectId = await project("已归档：5000行精度与编辑分页验收", "5000");
  console.log("Preparing synthetic 5000-row source (no user data)...");
  await stageSheet(bigProjectId, "5000行历史来源", "order_item", Array.from({ length: 5000 }, (_,i) => line(i+1, { externalOrderKey: "UI-HISTORY-5000", orderNumber: "原系统2015-5000", orderDate: "2015-05-20", quantity: "1.2345", unitPrice: "100", amountExcludingTax: "123.45", taxAmount: "0", amountIncludingTax: "123.45", taxRate: "0" })), "虚构5000行订单.xlsx");
  const query = new URLSearchParams({ currency: "CNY", priceBasis: "tax_inclusive" });
  const previewStarted = performance.now(), preview = await getHistoricalOrderMigration(db, companyId, bigProjectId, query);
  assert.equal(preview.groups[0].state, "ready", JSON.stringify(preview.groups[0].issues.slice(0,3)));
  const previewMilliseconds = Math.round(performance.now()-previewStarted);
  const commitStarted = performance.now();
  const committed = await commitHistoricalOrderMigration(db, companyId, bigProjectId, actor, { companyId, projectRevision: preview.projectRevision, requestId: randomUUID(), mode: "archive_only", reason: "仅合成数据验证5000行整体归档", currency: "CNY", priceBasis: "tax_inclusive", groups: [{ externalOrderKey: "UI-HISTORY-5000", groupFingerprint: preview.groups[0].groupFingerprint, confirmComplete: true, splitPolicy: "customer_department_tax" }] });
  const commitMilliseconds = Math.round(performance.now()-commitStarted), bigOrderId = committed.results[0].orders[0].id;
  assert.equal(Number((await pool.query("SELECT count(*) AS n FROM order_items WHERE order_id=$1", [bigOrderId])).rows[0].n), 5000);
  console.log(JSON.stringify({ synthetic5000Rows: true, previewMilliseconds, commitMilliseconds, bigOrderId }));
  if (!seedOnly) {
  if (stopRequested) throw new Error("Preview stopped before startup");
  snapshot = await createPreviewSnapshot(repoRoot, runId);
  const childEnv = validationProcessEnvironment({ DATABASE_URL: target.href, ZHIXU_VALIDATION_MODE: "1", APP_ENV: "development", DEMO_MODE: "false", AUTH_SECRET: randomBytes(32).toString("hex"), INITIAL_ADMIN_USERNAME: username, INITIAL_ADMIN_PASSWORD: password,
    DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY, DB_SSL_MODE: "disable", MIGRATIONS_PATH: resolve(snapshot.snapshotRoot, "drizzle-postgres"),
    LOCAL_STORAGE_PATH: resolve(snapshot.runRoot, "storage"), AUTH_TRUSTED_ORIGINS: `${base},http://localhost:3002`, AUTH_COOKIE_SECURE: "false", NEXT_TELEMETRY_DISABLED: "1" });
  console.log(JSON.stringify({ snapshotRoot: snapshot.snapshotRoot, copiedFiles: snapshot.files, copiedBytes: snapshot.bytes, sharedDependenciesOnly: true }));
  const sourceTypesBefore = await readFile(resolve(repoRoot, "next-env.d.ts"), "utf8");
  child = spawn(process.execPath, [resolve(snapshot.snapshotRoot, "node_modules/next/dist/bin/next"), "dev", "--hostname", "127.0.0.1", "--port", "3002"], { cwd: snapshot.snapshotRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: childEnv });
  child.stdout.on("data", data => { serverOutput = (serverOutput + data).slice(-10000); }); child.stderr.on("data", data => { serverOutput = (serverOutput + data).slice(-10000); });
  child.once("error", error => { childError = error; stopResolve(); });
  child.once("exit", () => stopResolve());
  let ready = false;
  for (let n=0; n<100; n++) {
    if (stopRequested) throw new Error("Preview stopped during startup");
    if (childError) throw childError;
    if (child.exitCode != null) throw new Error(`Isolated Next server exited ${child.exitCode}`);
    try { if ((await fetch(`${base}/api/ready`, { signal: AbortSignal.timeout(4000) })).ok) { ready = true; break; } } catch { /* first route compilation */ }
    await delay(500);
  }
  assert.ok(ready, "isolated Next must become ready");
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ username, password }), signal: AbortSignal.timeout(45000) });
  assert.equal(login.status, 200, await login.clone().text());
  const cookie = login.headers.get("set-cookie")?.split(";")[0]; assert.ok(cookie);
  const detailStarted = performance.now(), detail = await fetch(`${base}/api/orders/${bigOrderId}`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(45000) });
  assert.equal(detail.status, 200, await detail.clone().text()); const order = (await detail.json()).order;
  assert.equal(order.items.length, 5000); assert.equal(order.items[0].quantity, "1.2345"); assert.equal(order.migrationProvenance.originalLineCount, 5000);
  const page = await fetch(base, { signal: AbortSignal.timeout(90000) }); assert.equal(page.status, 200); await page.text();
  const snapshotTypes = await readFile(resolve(snapshot.snapshotRoot, "next-env.d.ts"), "utf8");
  for (let repeat = 0; repeat < 3; repeat++) {
    await delay(1000); assert.equal((await fetch(`${base}/api/ready`, { signal: AbortSignal.timeout(4000) })).status, 200);
    assert.equal(await readFile(resolve(snapshot.snapshotRoot, "next-env.d.ts"), "utf8"), snapshotTypes, "preview generated types must remain stable");
  }
  assert.equal(await readFile(resolve(repoRoot, "next-env.d.ts"), "utf8"), sourceTypesBefore, "isolated preview must not rewrite original next-env.d.ts");
  console.log(JSON.stringify({ status: "READY", url: `${base}/`, username, password, companyId, splitProjectId, bigProjectId, bigOrderId, purchasingFixtures, detailMilliseconds: Math.round(performance.now()-detailStarted), databaseName, snapshotRoot: snapshot.snapshotRoot, sourceTypesUnchanged: true, userBusinessDataTouched: false }));
  console.log("Only synthetic data. Type STOP then Enter to stop this child, drop this exact temporary database, and remove this exact snapshot (shared dependencies untouched). Automatic expiry: 3 hours.");
  await stopped;
  if (!stopRequested) throw childError ?? new Error(`Preview server exited unexpectedly (${child.exitCode ?? "unknown"})`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  console.error(serverOutput.split("\n").slice(-20).join("\n").replaceAll(password || "unused-password", "[redacted]").replaceAll(target.href, "[isolated database]"));
  if (!stopRequested) process.exitCode = 1;
} finally {
  clearTimeout(expiry);
  if (child?.pid && child.exitCode == null) {
    const kill = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    const killed = await new Promise((done, reject) => { kill.once("error", reject); kill.once("exit", done); });
    if (killed !== 0 && child.exitCode == null) throw new Error("Preview child did not stop; isolated database and snapshot were retained to avoid deleting a running instance");
    for (let attempt = 0; attempt < 30 && child.exitCode == null; attempt++) await delay(100);
    if (child.exitCode == null) throw new Error("Preview child exit was not confirmed; cleanup has not removed its database or snapshot");
  }
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`); console.log(`Removed exact isolated database ${databaseName}`); }
  await admin.end();
  if (snapshot) { await removePreviewSnapshot(snapshot); console.log(`Removed exact preview snapshot ${snapshot.runRoot}`); }
  process.stdin.pause();
}
