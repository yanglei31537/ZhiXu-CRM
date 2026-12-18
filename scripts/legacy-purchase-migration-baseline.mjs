import { createHash } from "node:crypto";

export const CURRENT_PURCHASE_MIGRATION_HASH = "7444cbc08e0be49c5716762b9eadf2a853c10df975b31cbd04b0b37251432bba";
export const LEGACY_PURCHASE_MIGRATION_HASH = "dc83dab70c9b2c83b800f6e7b2693b64bc2ff45babfd37a29d8d3aba6b9eb0e9";
export const migrationHash = text => createHash("sha256").update(text).digest("hex");

/** Reconstruct bytes in memory only; never rewrite an applied migration file. */
export function reconstructLegacyPurchaseMigration(current) {
  if (migrationHash(current) !== CURRENT_PURCHASE_MIGRATION_HASH) throw new Error("Unexpected current 0032 migration hash");
  const legacy = current
    .replace("  quantity_before numeric(20,6) NOT NULL,\n", "")
    .replace("quantity>0 AND quantity_before>=0", "quantity>0")
    .replace("status<>'cancelled' OR (cancel_reason IS NOT NULL AND char_length(btrim(cancel_reason)) BETWEEN 4 AND 500)", "status<>'cancelled' OR char_length(btrim(cancel_reason)) BETWEEN 4 AND 500")
    .replace(/CONSTRAINT purchase_receipt_lines_amount_check CHECK \([\s\S]*?amount_including_tax=amount_excluding_tax\+tax_amount\)/,
      "CONSTRAINT purchase_receipt_lines_amount_check CHECK (amount_excluding_tax=round(quantity*unit_price,2) AND tax_amount=round(amount_excluding_tax*tax_rate,2) AND amount_including_tax=amount_excluding_tax+tax_amount)");
  if (migrationHash(legacy) !== LEGACY_PURCHASE_MIGRATION_HASH) throw new Error(`Reconstructed legacy 0032 hash mismatch: ${migrationHash(legacy)}`);
  return legacy;
}
