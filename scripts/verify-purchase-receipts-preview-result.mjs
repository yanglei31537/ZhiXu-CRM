import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import pg from "pg";
import { purchaseReceiptPreviewFingerprint } from "./purchase-receipts-preview-fingerprint.mjs";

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
    const fingerprint = await purchaseReceiptPreviewFingerprint(tx, company.id);
    assert.equal(fingerprint.hash, expected, "browsing, links and output must not change business data");
    assert.equal(fingerprint.tables.purchase_receipts.count, 27);
    assert.equal(fingerprint.tables.purchase_receipt_lines.count, 28);
    assert.equal(fingerprint.tables.inventory_returns.count, 1);
    assert.equal(fingerprint.tables.settlement_payments.count, 1);
    assert.equal(fingerprint.tables.invoice_requests.count, 0);
    const history = await tx.prepare(`SELECT r.business_date::text,pl.product_code,pl.product_name,pl.unit,l.quantity::text,l.amount_including_tax::text,
      s.status AS supplier_status,w.status AS warehouse_status
      FROM purchase_receipts r JOIN purchase_orders o ON o.id=r.purchase_order_id AND o.company_id=r.company_id
      JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=r.company_id
      JOIN warehouses w ON w.id=o.warehouse_id AND w.company_id=r.company_id
      JOIN purchase_receipt_lines l ON l.receipt_id=r.id AND l.company_id=r.company_id
      JOIN purchase_order_lines pl ON pl.id=l.purchase_order_line_id AND pl.company_id=l.company_id
      WHERE r.company_id=? AND s.code='RECEIPTS-HISTORY-S' ORDER BY r.business_date,r.id`).bind(company.id).all();
    assert.equal(history.results.length, 25);
    assert.equal(history.results.filter(row => row.business_date.startsWith("2020-")).length, 10);
    for (const row of history.results) {
      assert.equal(row.product_code, "RECEIPTS-ORIGINAL"); assert.equal(row.product_name, "原合同商品名称");
      assert.equal(row.supplier_status, "archived"); assert.equal(row.warehouse_status, "archived"); assert.equal(row.quantity, "1.000000");
    }
    const outputAudits = await tx.prepare("SELECT action,entity_type,entity_id,detail_json FROM audit_logs WHERE company_id=? AND action='export' AND entity_type IN ('purchase_receipt','purchase_receipt_report') ORDER BY id").bind(company.id).all();
    console.log(JSON.stringify({ status: "PASS", readOnly: true, companyId: company.id, unchangedBusinessTables: Object.keys(fingerprint.tables).length,
      fingerprint: fingerprint.hash, receipts: 27, historicReceipts: 25, dateFilteredReceipts: 10,
      retainedOriginalProductAndInactiveReferences: true, receiptAmounts: [...new Set(history.results.map(row => row.amount_including_tax))],
      outputAudits: outputAudits.results, customerDatabaseTouched: false, actualBankOperation: false }, null, 2));
  });
} finally { await pool.end(); }
