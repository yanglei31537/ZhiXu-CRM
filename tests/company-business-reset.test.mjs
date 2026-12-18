import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import {
  EXPECTED_COMPANY_SCOPED_TABLES,
  PRESERVED_COMPANY_TABLES,
  PROTECTED_TRACE_TABLES,
  RESET_DELETE_ORDER,
  CompanyBusinessResetError,
  executeCompanyBusinessReset,
  parseResetArguments,
} from "../scripts/reset-company-business-data.mjs";

const TAX = "TEST00000000000901";
const ACTOR = "owner.test";

test("reset arguments are dry-run by default and require exact canonical confirmations", () => {
  assert.deepEqual(parseResetArguments([`--company-tax=${TAX}`, `--actor-username=${ACTOR}`]), {
    help: false,
    commit: false,
    companyTax: TAX,
    actorUsername: ACTOR,
  });
  assert.equal(parseResetArguments(["--help"]).help, true);
  assert.throws(
    () => parseResetArguments([`--company-tax= ${TAX}`, `--actor-username=${ACTOR}`, "--commit"]),
    error => error instanceof CompanyBusinessResetError && error.code === "invalid_company_tax_confirmation",
  );
  assert.throws(
    () => parseResetArguments([`--company-tax=${TAX}`, "--actor-username=bad user"]),
    error => error instanceof CompanyBusinessResetError && error.code === "invalid_actor_username",
  );
  assert.throws(
    () => parseResetArguments([`--company-tax=${TAX}`, `--actor-username=${ACTOR}`, "--force"]),
    error => error instanceof CompanyBusinessResetError && error.code === "invalid_argument",
  );
  assert.throws(
    () => parseResetArguments([`--company-tax=${TAX}`, `--company-tax=${TAX}`, `--actor-username=${ACTOR}`]),
    error => error instanceof CompanyBusinessResetError && error.code === "duplicate_argument",
  );
});

test("the allowlist keeps account, RBAC, settings, service configuration and immutable trace data out of deletion", async () => {
  const source = await readFile(new URL("../scripts/reset-company-business-data.mjs", import.meta.url), "utf8");
  for (const table of [
    "company_members",
    "system_settings",
    "service_configs",
    "invoice_provider_configs",
    "email_service_configs",
    "custom_field_definitions",
    "audit_logs",
  ]) {
    assert.ok(PRESERVED_COMPANY_TABLES.includes(table), `${table} must be preserved`);
    assert.ok(!RESET_DELETE_ORDER.includes(table), `${table} must not be deleted`);
  }
  for (const table of ["invoice_delivery_attempts", "purchase_orders", "purchase_order_lines", "purchase_receipts", "purchase_receipt_lines", "purchase_requests"]) {
    assert.ok(PROTECTED_TRACE_TABLES.includes(table), `${table} must block destructive reset`);
    assert.ok(!RESET_DELETE_ORDER.includes(table));
  }
  assert.doesNotMatch(source, /(?:DELETE|UPDATE|INSERT INTO)\s+"?(?:companies|users|company_members|sessions|system_settings|service_configs|invoice_provider_configs|email_service_configs|custom_field_definitions)"?/i);
  assert.doesNotMatch(source, /TRUNCATE|DISABLE\s+TRIGGER|DROP\s+TRIGGER/i);
  assert.match(source, /DELETE FROM \"\$\{table\}\" WHERE company_id=\$1/);
  assert.match(source, /INSERT INTO audit_logs[\s\S]+actor_user_id/);
});

test("the reset order covers the current PostgreSQL schema and follows its tenant foreign keys", async () => {
  const metaUrl = new URL("../drizzle-postgres/meta/", import.meta.url);
  const snapshots = (await readdir(metaUrl))
    .filter(name => /^\d+_snapshot\.json$/.test(name))
    .sort((left, right) => left.localeCompare(right, "en", { numeric: true }));
  assert.ok(snapshots.length > 0, "a Drizzle PostgreSQL snapshot is required");
  const snapshot = JSON.parse(await readFile(new URL(snapshots.at(-1), metaUrl), "utf8"));
  const tables = Object.fromEntries(Object.entries(snapshot.tables).map(([qualified, table]) => [qualified.split(".").at(-1), table]));
  const companyScoped = Object.entries(tables)
    .filter(([, table]) => Object.hasOwn(table.columns ?? {}, "company_id"))
    .map(([name]) => name)
    .sort();
  assert.deepEqual(companyScoped, EXPECTED_COMPANY_SCOPED_TABLES);

  for (const child of RESET_DELETE_ORDER) {
    for (const foreignKey of Object.values(tables[child]?.foreignKeys ?? {})) {
      const parent = String(foreignKey.tableTo).split(".").at(-1);
      if (parent === child || !RESET_DELETE_ORDER.includes(parent)) continue;
      assert.ok(
        RESET_DELETE_ORDER.indexOf(child) < RESET_DELETE_ORDER.indexOf(parent),
        `${child} must be deleted before referenced parent ${parent}`,
      );
    }
  }
});

test("purchase history blocks the legacy destructive reset before any delete", async () => {
  const database = new FakeClient({ counts: { purchase_orders: 1, purchase_receipts: 1 } });
  const report = await executeCompanyBusinessReset(database, { companyTax: TAX, actorUsername: ACTOR, commit: false });
  assert.equal(report.canCommit, false);
  assert.ok(report.blockers.some(item => item.code === "purchase_orders_present"));
  assert.ok(!database.sql.some(sql => /^DELETE\s/i.test(sql)));
});

test("production, transfers, stock facts and durable order receipts block legacy destructive reset", async () => {
  for (const table of ["production_boms", "production_work_orders", "production_issues", "production_completions", "inventory_movements", "inventory_adjustment_requests", "inventory_transfers", "inventory_transfer_lines", "inventory_transfer_requests", "order_create_requests"]) {
    assert.ok(PROTECTED_TRACE_TABLES.includes(table), `${table} must remain immutable trace data`);
    const database = new FakeClient({ counts: { [table]: 1 } });
    await assert.rejects(executeCompanyBusinessReset(database, { companyTax: TAX, actorUsername: ACTOR, commit: true }), error => error.code === "protected_trace_data_present");
    assert.ok(!database.sql.some(sql => /^DELETE\s/i.test(sql)), `${table} must stop the reset before any mutation`);
  }
});

test("reservation and warehouse location facts and histories independently block destructive reset", async () => {
  for (const table of ["sales_stock_reservations", "sales_stock_reservation_events", "warehouse_locations", "warehouse_location_versions", "warehouse_location_requests"]) {
    assert.ok(PROTECTED_TRACE_TABLES.includes(table));
    assert.ok(EXPECTED_COMPANY_SCOPED_TABLES.includes(table));
    assert.ok(!RESET_DELETE_ORDER.includes(table), `${table} is never a deletion target`);
    const dryRun = new FakeClient({ counts: { [table]: 1 } });
    const report = await executeCompanyBusinessReset(dryRun, { companyTax: TAX, actorUsername: ACTOR, commit: false });
    assert.equal(report.canCommit, false);
    assert.ok(report.blockers.some(item => item.code === `${table}_present`));
    const commit = new FakeClient({ counts: { [table]: 1 } });
    await assert.rejects(executeCompanyBusinessReset(commit, { companyTax: TAX, actorUsername: ACTOR, commit: true }), error => error.code === "protected_trace_data_present");
    for (const db of [dryRun, commit]) assert.ok(!db.sql.some(sql => /^(?:DELETE|UPDATE|INSERT|TRUNCATE)\s/i.test(sql)), `${table} blocks before business mutations`);
  }
});

test("dry-run takes a repeatable read snapshot and never mutates data", async () => {
  const database = new FakeClient({
    counts: { customers: 3, products: 8, migration_projects: 1, audit_logs: 7, company_members: 2 },
    taxProfiles: 2,
  });
  const report = await executeCompanyBusinessReset(database, { companyTax: TAX, actorUsername: ACTOR, commit: false });
  assert.equal(report.status, "dry_run_ready");
  assert.equal(report.canCommit, true);
  assert.equal(report.rowsToDelete.customers, 3);
  assert.equal(report.rowsToDelete.customer_tax_profiles, 2);
  assert.equal(report.rowsPreserved.company_members, 2);
  assert.equal(report.sourceFilesTouched, false);
  assert.ok(database.sql.some(sql => /BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY/i.test(sql)));
  assert.ok(database.sql.some(sql => /^ROLLBACK$/i.test(sql)));
  assert.ok(!database.sql.some(sql => /^DELETE\s/i.test(sql)));
  assert.ok(!database.sql.some(sql => /^INSERT\s+INTO\s+audit_logs/i.test(sql)));
});

test("commit deletes one tenant in dependency order, preserves protected tables and appends one audit record", async () => {
  const database = new FakeClient({
    counts: {
      customers: 3,
      customer_groups: 2,
      products: 8,
      product_categories: 4,
      migration_projects: 1,
      migration_files: 2,
      migration_records: 5,
      migration_results: 5,
      audit_logs: 7,
      company_members: 2,
      system_settings: 1,
      service_configs: 1,
      custom_field_definitions: 3,
      email_delivery_logs: 1,
    },
    taxProfiles: 2,
  });
  const report = await executeCompanyBusinessReset(database, { companyTax: TAX, actorUsername: ACTOR, commit: true });
  assert.equal(report.status, "committed");
  assert.equal(report.deletedRows.customers, 3);
  assert.equal(report.deletedRows.customer_tax_profiles, 2);
  assert.equal(report.rowsPreserved.company_members, 2);
  assert.equal(report.rowsPreserved.audit_logs, 8);
  assert.equal(report.accountsAndPermissionsTouched, false);
  assert.equal(report.auditRecorded, true);
  assert.ok(database.sql.some(sql => /BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE/i.test(sql)));
  assert.ok(database.sql.some(sql => /pg_advisory_xact_lock\(/i.test(sql)));
  assert.equal(database.sql.at(-1), "COMMIT");

  const deleteTables = database.sql
    .map(sql => sql.match(/^DELETE FROM "([a-z_]+)"/i)?.[1])
    .filter(Boolean);
  assert.deepEqual(deleteTables.filter(table => table !== "customer_tax_profiles"), RESET_DELETE_ORDER);
  assert.ok(deleteTables.indexOf("customer_tax_profiles") < deleteTables.indexOf("customers"));
  assert.ok(database.sql.every(sql => !/^DELETE FROM "(?:users|company_members|sessions|system_settings|service_configs|audit_logs)"/i.test(sql)));
});

test("immutable invoice or invoice-email trace blocks the entire reset before the first delete", async () => {
  for (const scenario of [
    { counts: { invoice_delivery_attempts: 1 }, linkedEmailDeliveries: 0 },
    { counts: {}, linkedEmailDeliveries: 1 },
  ]) {
    const database = new FakeClient(scenario);
    await assert.rejects(
      executeCompanyBusinessReset(database, { companyTax: TAX, actorUsername: ACTOR, commit: true }),
      error => error instanceof CompanyBusinessResetError && error.code === "protected_trace_data_present",
    );
    assert.ok(database.sql.some(sql => /^ROLLBACK$/i.test(sql)));
    assert.ok(!database.sql.some(sql => /^DELETE\s/i.test(sql)));
    assert.ok(!database.sql.some(sql => /^INSERT\s+INTO\s+audit_logs/i.test(sql)));
  }
});

test("unknown company-scoped schema additions fail closed", async () => {
  const database = new FakeClient({ extraCompanyTables: ["future_business_records"] });
  await assert.rejects(
    executeCompanyBusinessReset(database, { companyTax: TAX, actorUsername: ACTOR, commit: false }),
    error => error instanceof CompanyBusinessResetError && error.code === "schema_allowlist_mismatch",
  );
  assert.ok(database.sql.some(sql => /^ROLLBACK$/i.test(sql)));
});

class FakeClient {
  constructor(options = {}) {
    this.sql = [];
    this.counts = Object.fromEntries(EXPECTED_COMPANY_SCOPED_TABLES.map(table => [table, 0]));
    Object.assign(this.counts, options.counts ?? {});
    this.taxProfiles = options.taxProfiles ?? 0;
    this.linkedEmailDeliveries = options.linkedEmailDeliveries ?? 0;
    this.extraCompanyTables = options.extraCompanyTables ?? [];
    this.snapshot = null;
  }

  async query(statement, parameters = []) {
    const sql = String(statement).replace(/\s+/g, " ").trim();
    this.sql.push(sql);
    if (/^BEGIN\b/i.test(sql)) {
      this.snapshot = { counts: { ...this.counts }, taxProfiles: this.taxProfiles };
      return response();
    }
    if (/^SET LOCAL\b/i.test(sql) || /^SELECT pg_advisory_xact_lock/i.test(sql)) return response();
    if (/^ROLLBACK$/i.test(sql)) {
      if (this.snapshot) {
        this.counts = { ...this.snapshot.counts };
        this.taxProfiles = this.snapshot.taxProfiles;
      }
      return response();
    }
    if (/^COMMIT$/i.test(sql)) return response();
    if (/FROM information_schema\.columns/i.test(sql)) {
      return response([...EXPECTED_COMPANY_SCOPED_TABLES, ...this.extraCompanyTables].sort().map(table_name => ({ table_name })));
    }
    if (/to_regclass\('public\.customer_tax_profiles'/i.test(sql)) {
      return response([{ customer_tax_profiles: "customer_tax_profiles", audit_logs: "audit_logs" }]);
    }
    if (/^SELECT id FROM companies WHERE tax_number=/i.test(sql)) return response([{ id: 17 }]);
    if (/FROM users u JOIN company_members cm/i.test(sql)) {
      assert.deepEqual(parameters, [17, ACTOR]);
      return response([{ id: 9, display_name: "测试管理员", role: "owner" }]);
    }
    if (/COUNT\(\*\).*FROM "customer_tax_profiles"/i.test(sql)) return response([{ count: String(this.taxProfiles) }]);
    if (/COUNT\(\*\).*FROM "email_delivery_logs".*invoice_request_id IS NOT NULL/i.test(sql)) {
      return response([{ count: String(this.linkedEmailDeliveries) }]);
    }
    const countTable = sql.match(/^SELECT COUNT\(\*\)::bigint AS count FROM "([a-z_]+)" WHERE company_id=\$1$/i)?.[1];
    if (countTable) return response([{ count: String(this.counts[countTable] ?? 0) }]);
    if (/^DELETE FROM "customer_tax_profiles"/i.test(sql)) {
      const rowCount = this.taxProfiles;
      this.taxProfiles = 0;
      return response([], rowCount);
    }
    const deleteTable = sql.match(/^DELETE FROM "([a-z_]+)" WHERE company_id=\$1$/i)?.[1];
    if (deleteTable) {
      const rowCount = this.counts[deleteTable] ?? 0;
      this.counts[deleteTable] = 0;
      return response([], rowCount);
    }
    if (/^INSERT INTO audit_logs/i.test(sql)) {
      this.counts.audit_logs += 1;
      return response([], 1);
    }
    throw new Error(`Unexpected SQL in fake database: ${sql}`);
  }
}

function response(rows = [], rowCount = rows.length) {
  return { rows, rowCount };
}
