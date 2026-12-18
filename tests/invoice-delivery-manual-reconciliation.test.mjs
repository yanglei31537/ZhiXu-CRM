import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const routeUrl = new URL("../app/api/invoices/[id]/reconcile/route.ts", import.meta.url);
const pageUrl = new URL("../app/page.tsx", import.meta.url);

test("ambiguous invoice deliveries have a tenant-scoped, privileged manual reconciliation exit", async () => {
  const route = await readFile(routeUrl, "utf8");

  assert.match(route, /export async function POST/);
  assert.match(route, /requireMutationOrigin\(request\)/);
  assert.match(route, /await requireUser\(request\)/);
  assert.match(route, /requireCompanyPermission\(request, companyId, "invoices\.issue"\)/);
  assert.match(route, /value === "issued" \|\| value === "not_accepted"/);
  assert.match(route, /reason\.length < 4 \|\| reason\.length > 500/);
  assert.match(route, /确认已开票时必须填写真实发票号码/);

  assert.match(route, /WHERE ir\.id=\? AND ir\.company_id=\? FOR UPDATE OF ir,o/);
  assert.match(route, /invoice_request_id=\? AND company_id=\? FOR UPDATE/);
  assert.match(route, /currentDeliveryStatus !== "reconciliation_required"/);
  assert.match(route, /pg_advisory_xact_lock\(hashtext\('system-management-invoice-number'\),\?\)/);
  assert.match(route, /WHERE company_id=\? AND invoice_number=\? AND id<>\? LIMIT 1/);
  assert.match(route, /SELECT id FROM invoice_requests[\s\S]+company_id=\? AND invoice_number=\? AND id<>\? LIMIT 1/);
});

test("manual outcomes are atomic, traceable, retry-safe and idempotent", async () => {
  const [route, page] = await Promise.all([readFile(routeUrl, "utf8"), readFile(pageUrl, "utf8")]);

  assert.match(route, /SET status='issued',invoice_number=\?,issued_at=CURRENT_TIMESTAMP/);
  assert.match(route, /UPDATE orders SET invoice_status='issued'/);
  assert.match(route, /SET status='issued',provider_invoice_number=\?/);
  assert.match(route, /SET status='failed',last_error_safe=\?/);
  assert.match(route, /invoiceStatus: outcome === "issued" \? "issued" : "requested"/);
  assert.match(route, /orderInvoiceStatus: outcome === "issued" \? "issued" : "requested"/);
  assert.match(route, /const canRetry = current\?\.status === "requested" && current\.delivery_status === "failed" && invoiceMatchesBalance/);
  assert.match(route, /invoiceStatus: current\?\.status/);
  assert.match(route, /orderInvoiceStatus: current\?\.order_invoice_status/);

  assert.match(route, /operation: "manual_reconciliation"/);
  assert.match(route, /attemptNumber: number/);
  assert.match(route, /detail_json::jsonb->>'attemptNumber'=\?/);
  assert.match(route, /findPreviousReconciliation\(transaction, companyId, requestNumber, attemptNumber\)/);
  assert.match(route, /findPreviousReconciliation/);
  assert.match(route, /kind: "idempotent"/);
  assert.match(route, /previousReconciliation\.outcome !== outcome/);
  assert.match(route, /previousReconciliation\.invoiceNumber !== invoiceNumber/);
  assert.equal((route.match(/INSERT INTO audit_logs/g) ?? []).length, 2);
  assert.match(route, /'invoice_request'/);
  assert.match(route, /'order'/);
  assert.match(page, /\/api\/invoices\/\$\{invoice\.id\}\/reconcile/);
  assert.match(page, /核对为已开票/);
  assert.match(page, /确认未受理/);
});
