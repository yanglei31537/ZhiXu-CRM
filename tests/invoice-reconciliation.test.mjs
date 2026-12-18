import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { parseInvoiceReconciliationResolution } from "../lib/invoice-reconciliations.ts";

const root = new URL("../", import.meta.url);
const source = path => readFile(new URL(path, root), "utf8");

test("invoice reconciliation resolutions enforce notes and invoice-number semantics", () => {
  assert.match(parseInvoiceReconciliationResolution({ resolutionType: "red_and_reissued", resolutionNote: "已完成红冲并重开", newInvoiceNumber: "FP-NEW" }, "FP-OLD").error, /处理类型无效/);
  assert.deepEqual(parseInvoiceReconciliationResolution({ resolutionType: "red_only", resolutionNote: "原发票已经完成红冲" }, "FP-OLD").value, {
    resolutionType: "red_only", resolutionNote: "原发票已经完成红冲", newInvoiceNumber: null, nextInvoiceStatus: "pending",
  });
  assert.deepEqual(parseInvoiceReconciliationResolution({ resolutionType: "no_invoice_change", resolutionNote: "经复核原发票无需变更" }, "FP-OLD").value, {
    resolutionType: "no_invoice_change", resolutionNote: "经复核原发票无需变更", newInvoiceNumber: "FP-OLD", nextInvoiceStatus: "issued",
  });
  assert.match(parseInvoiceReconciliationResolution({ resolutionType: "red_only", resolutionNote: "已经完成红冲处理", newInvoiceNumber: "FP-NEW" }, "FP-OLD").error, /不能填写新发票号码/);
  assert.match(parseInvoiceReconciliationResolution({ resolutionType: "no_invoice_change", resolutionNote: "短" }, "FP-OLD").error, /4-500/);
});

test("issued-order correction creates one pending reconciliation in the correction transaction", async () => {
  const [schema, orderRoute] = await Promise.all([
    source("db/schema.ts"),
    source("app/api/orders/[id]/route.ts"),
  ]);
  assert.match(schema, /invoiceReconciliations = pgTable\("invoice_reconciliations"/);
  assert.match(schema, /invoice_reconciliations_pending_order_uidx/);
  assert.match(schema, /status.*IN \('pending','resolved'\)/s);
  assert.match(schema, /resolutionType} IN \('red_only','no_invoice_change'\)/);
  assert.match(schema, /correctionAuditId: integer\("correction_audit_id"\)\.notNull/);
  assert.match(orderRoute, /invoice_status=\?,revision=revision\+1/);
  assert.match(orderRoute, /"reconciliation_required"/);
  assert.match(orderRoute, /INSERT INTO invoice_reconciliations/);
  assert.match(orderRoute, /RETURNING id/);
  assert.match(orderRoute, /correctionAudit\.id/);
  assert.match(orderRoute, /reconciliationTaskId/);
  assert.match(orderRoute, /invoice_reconciliation_pending/);
});

test("reconciliation APIs are tenant-scoped, correction-only, locked and fully audited", async () => {
  const [listRoute, resolveRoute, invoiceRoute, invoiceListRoute, dispatchRoute, page, migration, statusMigration, integrityMigration, safeResolutionMigration] = await Promise.all([
    source("app/api/invoice-reconciliations/route.ts"),
    source("app/api/invoice-reconciliations/[id]/resolve/route.ts"),
    source("app/api/invoices/[id]/route.ts"),
    source("app/api/invoices/route.ts"),
    source("app/api/invoices/[id]/dispatch/route.ts"),
    source("app/page.tsx"),
    source("drizzle-postgres/0012_milky_agent_zero.sql"),
    source("drizzle-postgres/0013_brainy_the_anarchist.sql"),
    source("drizzle-postgres/0014_sharp_squadron_supreme.sql"),
    source("drizzle-postgres/0015_white_randall.sql"),
  ]);
  assert.match(listRoute, /requireCompanyPermission\(request, companyId, "records\.correct"\)/);
  assert.match(listRoute, /WHERE r\.company_id=\?/);
  assert.match(resolveRoute, /export async function POST/);
  assert.match(resolveRoute, /export async function PUT/);
  assert.match(resolveRoute, /requireMutationOrigin\(request\)/);
  assert.match(resolveRoute, /requireCompanyPermission\(request, companyId, "records\.correct"\)/);
  assert.match(resolveRoute, /invoice_reconciliations WHERE id=\? AND company_id=\? FOR UPDATE/);
  assert.match(resolveRoute, /orders WHERE id=\? AND company_id=\? FOR UPDATE/);
  assert.match(resolveRoute, /invoice_status='reconciliation_required'/);
  assert.match(resolveRoute, /status='red_flushed'/);
  assert.match(resolveRoute, /resolve_reconciliation/);
  assert.match(resolveRoute, /invoice_reconciliation_resolved/);
  assert.match(invoiceRoute, /pg_advisory_xact_lock\(hashtext\('system-management-invoice-number'\),\?\)/);
  assert.match(invoiceListRoute, /red_flushed/);
  assert.match(dispatchRoute, /SELECT id FROM invoice_requests WHERE company_id=\? AND invoice_number=\? AND id<>\? LIMIT 1/);
  assert.match(page, /待处理开票校正对账/);
  assert.match(page, /red_only/);
  assert.match(page, /no_invoice_change/);
  assert.match(page, /从校正后的订单重新发起开票/);
  assert.match(resolveRoute, /material_change_requires_red_flush/);
  assert.match(resolveRoute, /status='red_flushed'/);
  assert.match(resolveRoute, /changedFields:[\s\S]+invoiceRecordStatus/);
  assert.match(migration, /CREATE TABLE "invoice_reconciliations"/);
  assert.match(migration, /invoice_reconciliations_pending_order_uidx/);
  assert.match(migration, /invoice_reconciliations_resolution_state_check/);
  assert.match(statusMigration, /red_flushed/);
  assert.match(integrityMigration, /invoice_reconciliations_request_order_company_fk/);
  assert.match(integrityMigration, /invoice_reconciliations_audit_company_fk/);
  assert.ok(integrityMigration.indexOf("invoice_requests_identity_order_company_uidx") < integrityMigration.indexOf("invoice_reconciliations_request_order_company_fk"));
  assert.ok(integrityMigration.indexOf("audit_logs_identity_company_uidx") < integrityMigration.indexOf("invoice_reconciliations_audit_company_fk"));
  assert.match(safeResolutionMigration, /resolution_type" IN \('red_only','no_invoice_change'\)/);
  assert.match(safeResolutionMigration, /DROP INDEX "invoice_reconciliations_new_invoice_number_uidx"/);
});
