import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CURRENT_PURCHASE_MIGRATION_HASH, LEGACY_PURCHASE_MIGRATION_HASH, migrationHash, reconstructLegacyPurchaseMigration } from "../scripts/legacy-purchase-migration-baseline.mjs";

// Git stores LF. The existing Windows 1.4.7 package checked these exact files
// out as CRLF. Pin both byte sequences, then test the canonical Git text.
// This is test-only: never normalize database migration bytes at runtime.
async function source(file, lfHash, crlfHash) {
  const raw = await readFile(new URL("../drizzle-postgres/" + file, import.meta.url), "utf8");
  assert.equal(migrationHash(raw), raw.includes("\r\n") ? crlfHash : lfHash);
  const canonical = raw.replaceAll("\r\n", "\n");
  assert.equal(migrationHash(canonical), lfHash);
  return canonical;
}
const current = await source("0032_purchase_order_receiving.sql", CURRENT_PURCHASE_MIGRATION_HASH,
  "8b352e51b1e68c2171e85a0b21682bcc3ad85db5707ab2198213b4fd0a2f41ce");
const migration = await source("0054_legacy_purchase_receipt_compatibility.sql",
  "e84e7dc33f39460c8925bb31cf4ce9386ba74ed8059524cddec890160626d64b",
  "fe825994b35d6b49d719f93867154bfa66b70c8393447ff027ce6310c42383b9");

test("0032 current source remains immutable and legacy baseline matches the exact deployed hash", () => {
  assert.equal(migrationHash(current), CURRENT_PURCHASE_MIGRATION_HASH);
  const legacy = reconstructLegacyPurchaseMigration(current);
  assert.equal(migrationHash(legacy), LEGACY_PURCHASE_MIGRATION_HASH);
  assert.doesNotMatch(legacy, /quantity_before/);
  assert.match(legacy, /purchase_receipt_lines_quantity_check CHECK \(quantity>0\)/);
  assert.match(legacy, /purchase_orders_cancel_check CHECK \(status<>'cancelled' OR char_length/);
});

test("legacy fixture reconstruction fails closed on source drift instead of guessing another deployed baseline", () => {
  assert.throws(() => reconstructLegacyPurchaseMigration(`${current}\n`), /Unexpected current 0032/);
});

test("0054 is one atomic block and only writes the newly added metadata column", () => {
  const statements = migration.replace(/--[^\n]*/g, "");
  assert.equal((statements.match(/\bDO \$migration\$/g) ?? []).length, 1);
  assert.match(statements.trim(), /^DO \$migration\$[\s\S]*\$migration\$;$/);
  assert.match(statements, /LOCK TABLE purchase_orders, purchase_order_lines, purchase_receipts, purchase_receipt_lines IN ACCESS EXCLUSIVE MODE NOWAIT/);
  assert.match(statements, /EXCEPTION WHEN lock_not_available THEN[\s\S]*legacy_purchase_upgrade_busy/);
  assert.deepEqual(statements.match(/\bUPDATE\s+\w+\s+\w+\s+SET[^\n]*/g), ["UPDATE purchase_receipt_lines r SET quantity_before=s.expected_before"]);
  assert.doesNotMatch(statements, /DISABLE\s+TRIGGER|session_replication_role|DELETE\s+FROM|TRUNCATE|UPDATE\s+(?:inventory_|settlement_|purchase_requests|purchase_order_versions)/i);
  assert.match(statements, /IF NOT had_quantity_before THEN[\s\S]*ADD COLUMN quantity_before[\s\S]*UPDATE purchase_receipt_lines[\s\S]*ELSE[\s\S]*legacy_purchase_quantity_before_mismatch/);
});

test("metadata follows receipt posting sequence, not backdated business dates, and precision stays exact numeric", () => {
  assert.match(migration, /PARTITION BY r\.company_id,r\.purchase_order_line_id ORDER BY r\.receipt_id,r\.id/);
  assert.match(migration, /ADD COLUMN quantity_before numeric\(20,6\)/);
  assert.doesNotMatch(migration, /ORDER BY[^\n]*business_date|double precision|::float/i);
  assert.match(migration, /quantity_before SET NOT NULL/);
});

test("incompatible old cents, totals, cancellation and existing metadata all require explicit reconciliation", () => {
  for (const detail of ["legacy_purchase_upgrade_busy", "legacy_purchase_cancel_reason_invalid", "legacy_purchase_received_quantity_mismatch", "legacy_purchase_amount_mismatch", "legacy_purchase_quantity_before_mismatch"]) assert.match(migration, new RegExp(`ERRCODE='P0054', DETAIL='${detail}'`));
  assert.match(migration, /r\.tax_amount IS DISTINCT FROM[\s\S]*ROUND\(ROUND\(\(r\.expected_before\+r\.quantity\)/);
  assert.match(migration, /cancel_reason IS NOT NULL AND char_length/);
});
