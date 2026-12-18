import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  customerStatusForTaxNumber,
  isValidCustomerTaxNumber,
  normalizeCustomerTaxNumber,
} from "../lib/customer-tax-number.ts";

const root = new URL("../", import.meta.url);
const source = path => readFile(new URL(path, root), "utf8");

test("customer tax normalization distinguishes missing values from invalid values", () => {
  assert.equal(normalizeCustomerTaxNumber(null), null);
  assert.equal(normalizeCustomerTaxNumber("  "), null);
  assert.equal(normalizeCustomerTaxNumber(" testpublic00000004 "), "TESTPUBLIC00000004");
  assert.equal(isValidCustomerTaxNumber(null), false);
  assert.equal(isValidCustomerTaxNumber("BAD#TAX"), false);
  assert.equal(isValidCustomerTaxNumber("TESTPUBLIC00000004"), true);
});

test("missing tax numbers keep usable customer records in needs-update state", () => {
  assert.equal(customerStatusForTaxNumber("active", null), "needs_update");
  assert.equal(customerStatusForTaxNumber("needs_update", "TESTPUBLIC00000004"), "active");
  assert.equal(customerStatusForTaxNumber("archived", null), "archived");
});

test("generated migration preserves strict uniqueness and format only for non-null tax numbers", async () => {
  const [schema, migration] = await Promise.all([
    source("db/schema.ts"),
    source("drizzle-postgres/0031_stale_ben_parker.sql"),
  ]);
  assert.match(schema, /taxNumber: text\("tax_number"\),/);
  assert.match(schema, /customers_company_tax_number_uidx"\)[\s\S]*?\.where\(sql`\$\{table\.taxNumber\} IS NOT NULL`\)/);
  assert.match(schema, /customers_tax_number_format_check"[\s\S]*?IS NULL OR[\s\S]*?\^\[0-9A-Z\]\{15,20\}\$/);
  assert.match(migration, /ALTER COLUMN "tax_number" DROP NOT NULL/);
  assert.match(migration, /CREATE UNIQUE INDEX "customers_company_tax_number_uidx"[\s\S]*WHERE "customers"\."tax_number" IS NOT NULL/);
  assert.match(migration, /CHECK \("customers"\."tax_number" IS NULL OR "customers"\."tax_number" ~ '\^\[0-9A-Z\]\{15,20\}\$'\)/);
});

test("customer APIs serialize null safely while invoice creation still requires a valid tax number", async () => {
  const [customers, customerItem, groups, groupItem, bootstrap, orderItem, invoices] = await Promise.all([
    source("app/api/customers/route.ts"),
    source("app/api/customers/[id]/route.ts"),
    source("app/api/customer-groups/route.ts"),
    source("app/api/customer-groups/[id]/route.ts"),
    source("app/api/bootstrap/route.ts"),
    source("app/api/orders/[id]/route.ts"),
    source("app/api/invoices/route.ts"),
  ]);
  for (const route of [customers, customerItem, groups, groupItem, bootstrap, orderItem]) {
    assert.match(route, /tax_(?:number|number\s*\?\?)|taxNumber/);
    assert.doesNotMatch(route, /String\((?:row|customer|order)\.tax_number\)(?!\s*\?)/);
  }
  assert.match(customers, /createCustomerRecord\(await ensureDatabase\(\), auth\.user, payload\)/);
  assert.match(await source("lib/customer-create-service.ts"), /customerStatusForTaxNumber\("active", taxNumber\)/);
  assert.match(customerItem, /customerStatusForTaxNumber\(existing\.status, nextTaxNumber\)/);
  assert.match(invoices, /\[buyerTaxNumber, "购方税号"\]/);
  assert.match(invoices, /\^\[0-9A-Z\]\{15,20\}\$/);
});
