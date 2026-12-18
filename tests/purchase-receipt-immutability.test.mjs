import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const sql = await readFile(new URL("../drizzle-postgres/0059_purchase_receipt_immutability.sql", import.meta.url), "utf8");
const validator = await readFile(new URL("../scripts/validate-purchase-receipt-immutability.mjs", import.meta.url), "utf8");

test("0059 is one atomic NOWAIT upgrade and only marks legacy receipt transaction metadata", () => {
  assert.match(sql, /DO \$migration\$/);
  assert.match(sql, /ACCESS EXCLUSIVE MODE NOWAIT/);
  assert.match(sql, /EXCEPTION WHEN lock_not_available/);
  assert.match(sql, /ERRCODE='P0059'/);
  assert.match(sql, /creation_transaction_id bigint NOT NULL DEFAULT 0/);
  assert.match(sql, /creation_transaction_id SET DEFAULT txid_current\(\)/);
  assert.doesNotMatch(sql, /(?:UPDATE|DELETE FROM) (?:purchase_receipts|purchase_receipt_lines|inventory_balances|inventory_movements)\s+(?:SET|WHERE)/);
  assert.doesNotMatch(sql, /statement-breakpoint/);
});

test("0059 locks header and lines against every mutation and truncation path", () => {
  for (const table of ["purchase_receipts", "purchase_receipt_lines"]) {
    assert.ok(sql.includes(`BEFORE UPDATE OR DELETE ON ${table}`));
    assert.ok(sql.includes(`BEFORE TRUNCATE ON ${table}`));
  }
  for (const table of ["inventory_documents", "inventory_document_lines", "inventory_movements"]) {
    assert.ok(sql.includes(`BEFORE INSERT OR UPDATE OR DELETE ON ${table}`));
    assert.ok(sql.includes(`BEFORE TRUNCATE ON ${table}`));
  }
  assert.match(sql, /r\.creation_transaction_id IS DISTINCT FROM txid_current\(\)/);
  assert.match(sql, /old_d\.document_type='purchase_receipt'/);
  assert.match(sql, /d\.document_type='purchase_receipt'/);
  assert.match(sql, /purchase_received_line_insert_guard BEFORE INSERT ON purchase_order_lines/);
});

test("deferred guards keep actual source identities and exact original posting dimensions", () => {
  assert.match(sql, /quantity_before IS DISTINCT FROM before_qty/);
  assert.match(sql, /p\.received_quantity IS DISTINCT FROM total_qty/);
  assert.match(sql, /m\.warehouse_id=o\.warehouse_id AND m\.product_id=l\.product_id AND m\.movement_type='purchase_in'/);
  assert.match(sql, /m\.quantity_delta=l\.quantity AND m\.unit_cost=l\.unit_price AND m\.batch_number=l\.batch_number/);
  assert.match(sql, /m\.created_by_user_id=r\.created_by_user_id/);
  assert.match(sql, /original\.id=reversal\.reversal_of_id/);
  for (const table of ["purchase_receipts", "purchase_receipt_lines", "inventory_documents", "inventory_document_lines", "inventory_movements"]) {
    assert.ok(sql.includes(`AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED`));
  }
});

test("isolated validator cannot select or clean a main database and tests real business services", () => {
  assert.match(validator, /--confirm-isolated-purchase-receipt-immutability/);
  assert.match(validator, /name\.length <= 63/);
  assert.match(validator, /CREATE DATABASE/);
  assert.match(validator, /DROP DATABASE.*name.*WITH \(FORCE\)/);
  assert.match(validator, /mutatePurchasing/);
  assert.match(validator, /mutateProduction/);
  assert.match(validator, /mutateInventoryStocktake/);
  assert.match(validator, /postInventoryReturn/);
  assert.match(validator, /SET CONSTRAINTS ALL IMMEDIATE/);
  assert.match(validator, /assert\.deepEqual\(await facts\(\), before\)/);
});
