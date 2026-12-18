import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export async function purchaseReceiptPreviewFingerprint(db, companyId) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  assert.match(String(database?.name ?? ""), /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
  const tables = ["purchase_orders", "purchase_order_lines", "purchase_receipts", "purchase_receipt_lines", "purchase_order_versions", "purchase_requests", "inventory_documents", "inventory_document_lines", "inventory_movements", "inventory_balances", "inventory_returns", "inventory_return_lines", "settlement_bills", "settlement_payments", "settlement_return_credits", "settlement_credit_allocations", "invoice_requests", "cash_accounts", "products", "suppliers", "warehouses"];
  const fingerprints = {};
  for (const table of tables) fingerprints[table] = await db.prepare(`SELECT count(*)::integer AS count,md5(COALESCE(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) AS hash FROM ${table} t WHERE company_id=?`).bind(companyId).first();
  return { hash: createHash("sha256").update(JSON.stringify(fingerprints)).digest("hex"), tables: fingerprints };
}
