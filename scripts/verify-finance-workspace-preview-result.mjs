import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import pg from "pg";
import { financeWorkspacePreviewFingerprint } from "./finance-workspace-preview-fingerprint.mjs";

const args = process.argv.slice(2);
assert.equal(args.length, 2);
assert.ok(args[0].startsWith("--database=") && args[1].startsWith("--fingerprint="));
const name = args[0].slice(11), expected = args[1].slice(14);
assert.match(name, /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
assert.match(expected, /^[a-f0-9]{64}$/);
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.port === "55432");
url.pathname = `/${name}`;
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const pool = new pg.Pool({ connectionString: url.href, max: 1 }), db = new PostgresDatabase(pool);
try {
  await db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    const company = await tx.prepare("SELECT id FROM companies WHERE name='仅生产隔离验收·虚构企业'").first();
    assert.ok(company);
    const fingerprint = await financeWorkspacePreviewFingerprint(tx, company.id);
    assert.equal(fingerprint.hash, expected, "browsing financial windows must not modify cash, stock, bills or original source facts");
    assert.equal(fingerprint.tables.cash_accounts.count, 23);
    assert.equal(fingerprint.tables.settlement_payments.count, 34);
    assert.equal(fingerprint.tables.settlement_bills.count, 10);
    assert.equal(fingerprint.tables.invoice_requests.count, 0);
    const audits = await tx.prepare("SELECT action,entity_type,entity_id,detail_json FROM audit_logs WHERE company_id=? AND action='export' ORDER BY id").bind(company.id).all();
    console.log(JSON.stringify({ status: "PASS", readOnly: true, unchangedBusinessTables: Object.keys(fingerprint.tables).length,
      fingerprint: fingerprint.hash, accounts: 23, cashEvents: 34, bills: 10, outputAudits: audits.results,
      customerDatabaseTouched: false, actualBankOperation: false }, null, 2));
  });
} finally { await pool.end(); }
