import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { seedProductionPreview } from "../scripts/seed-production-preview.mjs";
import { seedProductionReturnPreview } from "../scripts/seed-production-return-preview.mjs";
import { seedSalesReservationsPreview } from "../scripts/seed-sales-reservations-preview.mjs";

const isolated = "zhixu_validation_ui_production_0123456789abcdef0123456789abcdef";
function guardedDb(name, actor = null) {
  const queries = [];
  return { queries, transaction() { assert.fail("unsafe fixtures must stop before any transaction"); }, prepare(sql) {
    queries.push(sql); return { bind() { return this; }, async first() { return sql.includes("current_database") ? { name } : actor; } };
  } };
}

test("production seed refuses ordinary or malformed database identities before any write", async () => {
  for (const name of ["system_manager", "zhixu_validation", "zhixu_validation_ui_production_bad", `${isolated}extra`, "zhixu_validation_ui_production_../../customer"]) {
    const db = guardedDb(name);
    await assert.rejects(seedProductionPreview({ db, companyId: 1, actorId: 2 }), /named isolated validation database/);
    assert.equal(db.queries.length, 1);
  }
});

test("production seed requires exact positive identities and active same-company owner/admin", async () => {
  for (const [companyId, actorId] of [[0, 2], [1, -1], [1.5, 2], [1, "2"], [Number.MAX_SAFE_INTEGER + 1, 2]]) {
    const db = guardedDb(isolated);
    await assert.rejects(seedProductionPreview({ db, companyId, actorId }), /valid synthetic company and actor/);
    assert.equal(db.queries.length, 1);
  }
  const db = guardedDb(isolated);
  await assert.rejects(seedProductionPreview({ db, companyId: 1, actorId: 2 }), /active owner or admin/);
  assert.match(db.queries[1], /u\.status='active'.*m\.status='active'/s);
  assert.match(db.queries[1], /c\.status='active'.*m\.role IN \('owner','admin'\)/s);
});

test("preview fixture posts purchasing receipts instead of fabricating inventory or payment balances", async () => {
  const source = await readFile(new URL("../scripts/seed-production-preview.mjs", import.meta.url), "utf8");
  assert.match(source, /import\("\.\.\/lib\/production-service\.ts"\)/);
  assert.match(source, /mutatePurchasing\(tx, companyId/);
  assert.match(source, /action: "receive"/);
  assert.doesNotMatch(source, /INSERT\s+INTO\s+(inventory_balances|inventory_movements|settlement_bills|settlement_payments)/i);
  for (const field of ["editableDraft", "archivedBomDraft", "copySources", "disabledMaterialDraft", "readyToIssue"]) assert.ok(source.includes(field));
});

test("production preview requires opt-in before evaluating environment or connecting to a database", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/start-production-workflow-preview.mjs", import.meta.url))], { encoding: "utf8", windowsHide: true, timeout: 10000 });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /Requires explicit --confirm-isolated-production-workflow-preview/);
  assert.doesNotMatch(result.stdout, /SEEDED|READY|Removed exact isolated database/);
});

test("production preview keeps 3002 opt-in and owns exact child, temporary database and isolated source snapshot", async () => {
  const source = await readFile(new URL("../scripts/start-production-workflow-preview.mjs", import.meta.url), "utf8");
  assert.match(source, /if \(!seedOnly\) await new Promise/);
  assert.ok(source.indexOf('probe.listen(3002, "127.0.0.1"') < source.indexOf('await admin.query(`CREATE DATABASE'));
  assert.match(source, /createPreviewSnapshot\(repoRoot, runId\)/);
  assert.match(source, /cwd: snapshot\.snapshotRoot, windowsHide: true/);
  assert.match(source, /validationProcessEnvironment\(/);
  assert.match(source, /sourceTypesBefore/);
  assert.match(source, /DROP DATABASE "\$\{databaseName\}" WITH \(FORCE\)/);
  assert.match(source, /if \(child\.exitCode == null\) throw new Error\("Preview child exit unconfirmed/);
  assert.match(source, /removePreviewSnapshot\(snapshot\)/);
  assert.doesNotMatch(source, /Stop-Service|Remove-Item|ALTER ROLE|UPDATE users|taskkill.+\/IM/i);
});

test("account-ledger synthetic fixture is optional and only seeds after baseline production assertions", async () => {
  const source = await readFile(new URL("../scripts/start-production-workflow-preview.mjs", import.meta.url), "utf8");
  assert.match(source, /process\.argv\.includes\("--account-ledger-fixture"\) \|\| process\.argv\.includes\("--finance-workspace-fixture"\)\s*\? await \(await import\("\.\/seed-account-ledger-preview\.mjs"\)\)\.seedAccountLedgerPreview\(\{ db, companyId, actorId \}\) : null/);
  assert.ok(source.indexOf('for (const table of ["settlement_bills"') < source.indexOf('const ledgerFixtures'));
  assert.ok(source.indexOf('const ledgerFixtures') < source.indexOf('createPreviewSnapshot(repoRoot, runId)'));
  assert.match(source, /const financeWorkspaceFixture = process\.argv\.includes\("--finance-workspace-fixture"\)\s*\? await \(await import\("\.\/seed-finance-workspace-preview\.mjs"\)\)\.seedFinanceWorkspacePreview\(\{ db, companyId, actorId, ledgerFixtures, purchaseCloseFixture \}\) : null/);
});

test("production return fixture refuses real databases and does not post the return on behalf of browser acceptance", async () => {
  for (const name of ["system_manager", "zhixu_validation_ui_production_bad", `${isolated}extra`]) {
    const db = guardedDb(name);
    await assert.rejects(seedProductionReturnPreview({ db, companyId: 1, actorId: 2 }), /named isolated validation database/);
    assert.equal(db.queries.length, 1);
  }
  const db = guardedDb(isolated);
  await assert.rejects(seedProductionReturnPreview({ db, companyId: 1, actorId: 2 }), /active same-company owner\/admin/);
  const source = await readFile(new URL("../scripts/seed-production-return-preview.mjs", import.meta.url), "utf8");
  assert.match(source, /action: "issue"/); assert.match(source, /action: "receive"/);
  assert.doesNotMatch(source, /action: "return_all_and_close"|INSERT\s+INTO\s+(inventory_balances|inventory_movements|production_material_returns)/i);
  const launcher = await readFile(new URL("../scripts/start-production-workflow-preview.mjs", import.meta.url), "utf8");
  assert.match(launcher, /process\.argv\.includes\("--production-return-fixture"\)/);
  assert.ok(launcher.indexOf('for (const table of ["settlement_bills"') < launcher.indexOf('const productionReturnFixture'));
});

test("sales reservation preview cannot write ordinary databases or synthesize inventory balances", async () => {
  for (const name of ["system_manager", "zhixu_validation_ui_production_bad", `${isolated}extra`]) {
    const db = guardedDb(name);
    await assert.rejects(seedSalesReservationsPreview({ db, companyId: 1, actorId: 2 }), /named isolated validation database/);
    assert.equal(db.queries.length, 1);
  }
  const db = guardedDb(isolated);
  await assert.rejects(seedSalesReservationsPreview({ db, companyId: 1, actorId: 2 }), /Active same-company owner\/admin/);
  const seed = await sourceText("scripts/seed-sales-reservations-preview.mjs");
  assert.match(seed, /action: "receive"/); assert.match(seed, /action: "reserve_stock"/); assert.match(seed, /action: "release_stock"/);
  assert.doesNotMatch(seed, /INSERT\s+INTO\s+(inventory_balances|inventory_movements|sales_stock_reservations|sales_stock_reservation_events)/i);
  assert.match(seed, /lineReservations/); assert.match(seed, /HISTORY-25-EVENTS/);
  const launcher = await sourceText("scripts/start-production-workflow-preview.mjs");
  assert.match(launcher, /process\.argv\.includes\("--with-sales-reservations-candidate"\) && !process\.argv\.includes\("--sales-reservations-fixture"\)/);
  assert.ok(launcher.indexOf('const salesReservationsFixture') > launcher.indexOf('for (const table of ["settlement_bills"'));
});

const sourceText = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");
