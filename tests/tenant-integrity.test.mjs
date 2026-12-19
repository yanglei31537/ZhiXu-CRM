import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

test("customer and order business identifiers retain the intended tenant and purchasing-entity scope", async () => {
  const [schema, migration, organizationMigration, stableOrderMigration] = await Promise.all([
    source("db/schema.ts"),
    source("drizzle-postgres/0004_dazzling_ink.sql"),
    source("drizzle-postgres/0023_legal_diamondback.sql"),
    source("drizzle-postgres/0027_stable_order_import_key.sql"),
  ]);

  assert.match(schema, /customers_company_code_uidx"\)\.on\(table\.companyId, table\.code\)/);
  assert.match(schema, /customers_company_tax_number_uidx"\)\.on\(table\.companyId, table\.taxNumber\)/);
  assert.match(schema, /orders_company_order_number_uidx"\)\.on\(table\.companyId, table\.orderNumber\)/);
  assert.match(schema, /orders_company_customer_order_number_uidx/);
  assert.match(schema, /btrim\(\$\{table\.customerOrderNumber\}\) <> ''/);

  assert.match(migration, /DROP CONSTRAINT IF EXISTS "customers_code_unique"/);
  assert.match(migration, /DROP CONSTRAINT IF EXISTS "customers_code_key"/);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS "customers_company_code_uidx"/);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS "customers_company_tax_number_uidx"/);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS "orders_company_order_number_uidx"/);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS "orders_company_customer_order_number_uidx"/);
  assert.match(migration, /GROUP BY "company_id", "customer_order_number"/);
  assert.match(organizationMigration, /DROP INDEX "orders_company_customer_order_number_uidx"/);
  assert.match(organizationMigration, /CREATE UNIQUE INDEX "orders_company_customer_order_number_uidx" ON "orders" USING btree \("company_id","customer_id","customer_order_number"\)/);
  assert.doesNotMatch(stableOrderMigration, /regexp_match|UPDATE "orders"/i);
  assert.match(stableOrderMigration, /CREATE UNIQUE INDEX "orders_company_customer_order_number_uidx" ON "orders" USING btree \("company_id","customer_id","customer_order_number",coalesce\("org_unit_id", 0\),"order_date","tax_rate"\)/);
});

test("customer creation and review approval serialize concurrent company writes", async () => {
  const [route, customers, reviews, database] = await Promise.all([
    source("app/api/customers/route.ts"),
    source("lib/customer-create-service.ts"),
    source("app/api/reviews/[id]/approve/route.ts"),
    source("db/postgres-compat.ts"),
  ]);

  assert.match(database, /async transaction<T>/);
  assert.match(route, /requireCompanyPermission\(request, companyId, "customers\.write"\)[\s\S]*return await createCustomerRecord\(await ensureDatabase\(\), auth\.user, payload\)/);
  assert.match(customers, /db\.transaction\(async transaction/);
  assert.match(customers, /pg_advisory_xact_lock\(hashtext\('system-management-customer-code'\),\?\)/);
  assert.match(customers, /FROM customers WHERE company_id=\?/);
  assert.match(reviews, /db\.transaction\(async transaction/);
  assert.match(reviews, /FOR UPDATE OF r/);
  assert.match(reviews, /WHERE r\.id=\? AND r\.company_id=\?/);
  assert.match(reviews, /WHERE company_id=\? AND customer_id=\? AND customer_order_number IN \(\?,\?\)[\s\S]{0,180}org_unit_id IS NOT DISTINCT FROM \? AND order_date=\? AND tax_rate=\?/);
  assert.match(reviews, /WHERE id=\? AND company_id=\? AND status='pending'/);
  assert.match(reviews, /WHERE id=\? AND company_id=\?/);
});

test("customer and order mutation queries retain the authorized company scope", async () => {
  const [customers, customerItem, orderRoute, orders, orderItem, reviewItem] = await Promise.all([
    source("lib/customer-create-service.ts"),
    source("app/api/customers/[id]/route.ts"),
    source("app/api/orders/route.ts"),
    source("lib/order-create.ts"),
    source("app/api/orders/[id]/route.ts"),
    source("app/api/reviews/[id]/route.ts"),
  ]);

  assert.match(customers, /WHERE company_id=\? AND \(name=\? OR tax_number=\?\)/);
  assert.match(customerItem, /WHERE company_id=\? AND id<>\? AND \(name=\? OR tax_number=\?\)/);
  assert.match(customerItem, /WHERE id=\? AND company_id=\?/);
  assert.match(orderRoute, /requireCompanyPermission\(request, companyId, "orders\.write"\)/);
  assert.match(orderRoute, /db\.transaction\(async transaction => commitPreparedSalesOrder\(transaction, order\)/);
  assert.match(orders, /m\.company_id=\? AND m\.user_id=\? AND m\.status='active'[\s\S]*FOR SHARE OF m,u,c/);
  assert.match(orders, /WHERE company_id=\? AND customer_id=\? AND customer_order_number=\?/);
  assert.match(orders, /transaction\.prepare\("INSERT INTO audit_logs/);
  assert.match(orderItem, /WHERE id=\? AND company_id=\?/);
  assert.match(reviewItem, /WHERE id=\? AND company_id=\?/);
});

test("tenant ownership is enforced by composite database foreign keys", async () => {
  const [schema, runtime, migration] = await Promise.all([
    source("db/schema.ts"),
    source("db/runtime.ts"),
    source("drizzle-postgres/0005_complete_maginty.sql"),
  ]);

  for (const constraint of [
    "orders_customer_company_fk",
    "orders_source_document_company_fk",
    "invoice_requests_order_company_fk",
    "review_tasks_source_document_company_fk",
    "review_tasks_customer_company_fk",
  ]) {
    assert.match(schema, new RegExp(constraint));
    assert.match(migration, new RegExp(constraint));
  }
  assert.match(runtime, /drizzle-orm\/node-postgres\/migrator/);
  assert.match(runtime, /system-management-drizzle-migrations-v1/);
  assert.doesNotMatch(runtime, /POSTGRES_SCHEMA_STATEMENTS/);
  const firstForeignKey = migration.indexOf("ADD CONSTRAINT");
  assert.ok(firstForeignKey > migration.indexOf("customers_identity_company_uidx"));
  assert.ok(firstForeignKey > migration.indexOf("orders_identity_company_uidx"));
  assert.ok(firstForeignKey > migration.indexOf("source_documents_identity_company_uidx"));
});

test("customer archival serializes with order creation", async () => {
  const [orders, reviewApproval, customerItem] = await Promise.all([
    source("lib/order-create.ts"),
    source("app/api/reviews/[id]/approve/route.ts"),
    source("app/api/customers/[id]/route.ts"),
  ]);

  assert.match(orders, /status!='archived' FOR UPDATE/);
  assert.match(reviewApproval, /FROM customers WHERE company_id=\? AND tax_number=\? FOR UPDATE/);
  assert.match(reviewApproval, /customer\?\.status === "archived"/);
  const archiveHandler = customerItem.slice(customerItem.indexOf("export async function DELETE"));
  assert.match(archiveHandler, /db\.transaction\(async transaction/);
  assert.match(archiveHandler, /WHERE id=\? AND company_id=\? FOR UPDATE/);
  assert.match(archiveHandler, /status='completed' AND invoice_status!='issued'/,
    "completed but not-yet-invoiced orders must prevent customer archival");
});
