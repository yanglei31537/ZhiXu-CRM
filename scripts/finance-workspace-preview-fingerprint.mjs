import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export async function financeWorkspacePreviewFingerprint(db, companyId) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  assert.match(String(database?.name ?? ""), /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
  assert.ok(Number.isSafeInteger(companyId) && companyId > 0);
  const tables = ["cash_accounts", "settlement_bills", "settlement_payments", "settlement_requests", "settlement_return_credits", "settlement_credit_allocations", "orders", "order_items", "sales_shipments", "sales_shipment_lines", "purchase_orders", "purchase_order_lines", "purchase_receipts", "purchase_receipt_lines", "inventory_documents", "inventory_document_lines", "inventory_movements", "inventory_balances", "inventory_returns", "inventory_return_lines", "invoice_requests", "customers", "suppliers", "products", "warehouses"];
  const fingerprints = {};
  for (const table of tables) fingerprints[table] = await db.prepare(`SELECT count(*)::integer AS count,md5(COALESCE(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) AS hash FROM ${table} t WHERE company_id=?`).bind(companyId).first();
  return { hash: createHash("sha256").update(JSON.stringify(fingerprints)).digest("hex"), tables: fingerprints };
}
