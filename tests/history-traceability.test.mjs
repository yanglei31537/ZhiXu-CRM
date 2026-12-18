import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const source = path => readFile(new URL(path, root), "utf8");

test("historical corrections use a dedicated owner/admin permission", async () => {
  const [auth, customerItem, orderItem, page] = await Promise.all([
    source("lib/auth.ts"),
    source("app/api/customers/[id]/route.ts"),
    source("app/api/orders/[id]/route.ts"),
    source("app/page.tsx"),
  ]);
  assert.match(auth, /"records\.correct"/);
  assert.match(auth, /const ALL = \[\.\.\.COMPANY_PERMISSIONS\]/);
  for (const role of ["owner", "admin"]) {
    const line = auth.split("\n").find(value => value.includes(`key: "${role}"`));
    assert.ok(line && line.includes("permissions: ALL"), `${role} must receive every permission including records.correct`);
  }
  for (const role of ["finance", "operator", "auditor", "viewer"]) {
    const line = auth.split("\n").find(value => value.includes(`key: "${role}"`));
    assert.ok(line && !line.includes("records.correct"), `${role} must not receive correction permission`);
  }
  assert.match(customerItem, /requireCompanyPermission\(request, companyId, "records\.correct"\)/);
  assert.match(orderItem, /requireCompanyPermission\(request, companyId, "records\.correct"\)/);
  assert.match(page, /can\("records\.correct"\)/);
});

test("customer and order corrections retain reason, versions, and before/after snapshots", async () => {
  const [schema, customerItem, orderItem] = await Promise.all([
    source("db/schema.ts"),
    source("app/api/customers/[id]/route.ts"),
    source("app/api/orders/[id]/route.ts"),
  ]);
  assert.match(schema, /revision: integer\("revision"\)\.notNull\(\)\.default\(1\)/);
  assert.match(schema, /updatedAt: updatedAt\(\)/);
  for (const route of [customerItem, orderItem]) {
    assert.match(route, /reason\.length >= 4 && reason\.length <= 500/);
    assert.match(route, /changedFields/);
    assert.match(route, /before/);
    assert.match(route, /after/);
    assert.match(route, /FOR UPDATE/);
  }
  assert.match(customerItem, /protectedSnapshots/);
  assert.match(customerItem, /beforeBankAccountEncrypted/);
  assert.doesNotMatch(customerItem, /beforeBankAccountPlaintext/);
  assert.match(customerItem, /bankAccountForResponse\([^\n]+false\)/);
  assert.match(orderItem, /revision=revision\+1/);
  assert.match(orderItem, /WHERE id=\? AND company_id=\? AND revision=\?/);
  assert.match(orderItem, /beforeItems, afterItems/);
  assert.match(orderItem, /item\.amountExcludingTax, item\.taxAmount, item\.amountIncludingTax, item\.taxRate/);
  assert.match(customerItem, /beforeAuditId/);
  assert.match(orderItem, /beforeAuditId/);
  assert.match(customerItem, /auditHasMore/);
  assert.match(orderItem, /auditHasMore/);
});

test("historical order editing retains its archived organization assignment", async () => {
  const page = await source("app/page.tsx");
  assert.match(page, /useCustomerGroups\(companyId, true\)/);
  assert.match(page, /preservedAssignment/);
  assert.match(page, /已归档，仅可保留/);
  assert.match(page, /body\.items = editOrderItems\.map/);
  assert.match(page, /订单金额和税额会自动重新汇总/);
});

test("audit and invoice delivery history are database-level append-only", async () => {
  const [migration, truncateMigration, deliveryIntegrityMigration] = await Promise.all([
    source("drizzle-postgres/0010_demonic_mandroid.sql"),
    source("drizzle-postgres/0011_append_only_truncate.sql"),
    source("drizzle-postgres/0016_neat_lake.sql"),
  ]);
  assert.match(migration, /audit_logs_append_only/);
  assert.match(migration, /invoice_delivery_attempts_append_only/);
  assert.match(migration, /BEFORE UPDATE OR DELETE ON "audit_logs"/);
  assert.match(migration, /BEFORE UPDATE OR DELETE ON "invoice_delivery_attempts"/);
  assert.match(migration, /RAISE EXCEPTION 'table % is append-only'/);
  assert.ok(migration.indexOf("invoice_requests_identity_company_uidx") < migration.indexOf("invoice_deliveries_request_company_fk"));
  assert.ok(migration.indexOf("invoice_provider_configs_identity_company_uidx") < migration.indexOf("invoice_deliveries_config_company_fk"));
  assert.ok(migration.indexOf("invoice_deliveries_identity_company_uidx") < migration.indexOf("invoice_delivery_attempts_delivery_company_fk"));
  assert.match(truncateMigration, /BEFORE TRUNCATE ON "audit_logs"/);
  assert.match(truncateMigration, /BEFORE TRUNCATE ON "invoice_delivery_attempts"/);
  assert.match(deliveryIntegrityMigration, /invoice_delivery_attempts_delivery_request_company_fk/);
  assert.ok(deliveryIntegrityMigration.indexOf("invoice_deliveries_identity_request_company_uidx") < deliveryIntegrityMigration.indexOf("invoice_delivery_attempts_delivery_request_company_fk"));
});

test("issued orders require invoice reconciliation and reports recompute from source orders", async () => {
  const [orderItem, reports, page] = await Promise.all([
    source("app/api/orders/[id]/route.ts"),
    source("app/api/reports/route.ts"),
    source("app/page.tsx"),
  ]);
  assert.match(orderItem, /invoice_reconciliation_required/);
  assert.match(orderItem, /requiresInvoiceReconciliation/);
  assert.match(orderItem, /invoice_request_pending/);
  assert.match(reports, /day:[^\n]+YYYY-MM-DD/);
  assert.match(reports, /month:[^\n]+YYYY-MM/);
  assert.match(reports, /year:[^\n]+YYYY/);
  assert.match(reports, /FROM orders o/);
  assert.match(reports, /o\.status IN \('stored','completed'\)/);
  assert.match(page, /查询并重算/);
  assert.match(page, /修改来源订单后自动重算|来源订单.*自动重算|订单重新计算/);
  assert.match(page, /method: "POST"[\s\S]{0,180}\/api\/reports\/export|\/api\/reports\/export[\s\S]{0,180}method: "POST"/);
});
