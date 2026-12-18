import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const { cents, invoiceMatchesBalance, assertInvoiceBalance } = await import("../lib/invoice-return-service.ts");

test("return adjusted invoice amounts compare exact pennies including large decimals", () => {
  assert.equal(cents("9999999999999999.99"), BigInt("999999999999999999"));
  const balance = { amountIncludingTax: "90.40", taxAmount: "10.40", orderStatus: "stored" };
  assert.equal(invoiceMatchesBalance({ amount_including_tax: "90.4", tax_amount: "10.4" }, balance), true);
  assert.throws(() => assertInvoiceBalance({ amount_including_tax: "90.41", tax_amount: "10.40" }, balance), error => error.code === "invoice_return_amount_changed");
  assert.throws(() => assertInvoiceBalance({ amount_including_tax: "90.40", tax_amount: "10.39" }, balance), error => error.code === "invoice_return_amount_changed");
});

test("unconfirmed or cancelled orders cannot dispatch matching invoice amounts", () => {
  for (const orderStatus of ["pending_review", "exception", "cancelled"]) {
    assert.throws(() => assertInvoiceBalance({ amount_including_tax: "90.40", tax_amount: "10.40" }, { amountIncludingTax: "90.40", taxAmount: "10.40", orderStatus }), error => error.code === "invoice_order_not_confirmed");
  }
});

test("return credit invokes invoice hook in same transaction and preserves external in-flight state", async () => {
  const [credit, service, dispatch] = await Promise.all(["lib/settlement-return-service.ts", "lib/invoice-return-service.ts", "app/api/invoices/[id]/dispatch/route.ts"].map(path => readFile(new URL(`../${path}`, import.meta.url), "utf8")));
  assert.match(credit, /await reconcileReturnInvoices\(tx,/);
  assert.match(service, /CASE WHEN status='sending' THEN status ELSE 'reconciliation_required' END/);
  assert.match(service, /INSERT INTO invoice_reconciliations/);
  assert.doesNotMatch(service, /SET status='red_flushed'/);
  assert.match(dispatch, /action !== "sync"\) assertInvoiceBalance/);
  assert.match(dispatch, /await reconcileReturnInvoices\(transaction/);
});
