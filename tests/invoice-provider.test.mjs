import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  normalizeInvoiceItems,
  normalizeProviderResponse,
  parseInvoiceProviderConfigPayload,
  validateInvoiceItemTotals,
  validateInvoiceProviderUrl,
} from "../lib/invoice-providers.ts";

const root = new URL("../", import.meta.url);
const source = path => readFile(new URL(path, root), "utf8");

test("invoice lines require real tax codes and reconcile quantity, amount and tax totals", () => {
  const parsed = normalizeInvoiceItems([{
    name: "技术服务费",
    taxClassificationCode: "0000000000000000057",
    unit: "项",
    quantity: 1,
    unitPriceIncludingTax: 113,
    amountIncludingTax: 113,
    taxRate: 0.13,
  }]);
  assert.equal(parsed.error, undefined);
  assert.equal(validateInvoiceItemTotals(parsed.items, 113, 13), "");
  assert.match(validateInvoiceItemTotals(parsed.items, 114, 13), /含税金额合计/);
  assert.match(normalizeInvoiceItems([{ ...parsed.items[0], taxClassificationCode: "" }]).error, /税收分类编码/);
  assert.match(normalizeInvoiceItems([{ ...parsed.items[0], quantity: 2 }]).error, /数量乘含税单价/);
});

test("generic provider contract is strict and production destinations are allowlisted", () => {
  assert.equal(validateInvoiceProviderUrl("http://invoice.example.com").ok, false);
  assert.equal(validateInvoiceProviderUrl("https://127.0.0.1").ok, false);
  assert.equal(normalizeProviderResponse({ status: "accepted" }), null);
  assert.deepEqual(normalizeProviderResponse({ status: "issued", invoiceNumber: "INV-1" }), {
    ok: true, providerStatus: "issued", providerRequestId: undefined, invoiceNumber: "INV-1",
  });

  const previousEnvironment = process.env.APP_ENV;
  const previousAllowed = process.env.INVOICE_PROVIDER_ALLOWED_HOSTS;
  try {
    process.env.APP_ENV = "production";
    process.env.INVOICE_PROVIDER_ALLOWED_HOSTS = "invoice-gateway.example.com";
    assert.equal(validateInvoiceProviderUrl("https://unlisted.example.com").ok, false);
    assert.equal(validateInvoiceProviderUrl("https://invoice-gateway.example.com").ok, true);
    const parsed = parseInvoiceProviderConfigPayload({
      name: "企业开票网关", provider: "generic_http", baseUrl: "https://invoice-gateway.example.com",
      submitPath: "/v1/invoices", statusPathTemplate: "/v1/invoices/{externalRequestId}", testPath: "/health",
      authType: "bearer", authHeaderName: "X-API-Key", enabled: false, timeoutSeconds: 30,
    });
    assert.equal(parsed.error, undefined);
  } finally {
    if (previousEnvironment === undefined) delete process.env.APP_ENV; else process.env.APP_ENV = previousEnvironment;
    if (previousAllowed === undefined) delete process.env.INVOICE_PROVIDER_ALLOWED_HOSTS; else process.env.INVOICE_PROVIDER_ALLOWED_HOSTS = previousAllowed;
  }
});

test("dispatch is tenant-scoped, idempotent, credential-snapshotted and safely auditable", async () => {
  const [schema, provider, configRoute, configTestRoute, dispatch, invoiceRoute, page, snapshotMigration] = await Promise.all([
    source("db/schema.ts"),
    source("lib/invoice-providers.ts"),
    source("app/api/invoice-providers/route.ts"),
    source("app/api/invoice-providers/test/route.ts"),
    source("app/api/invoices/[id]/dispatch/route.ts"),
    source("app/api/invoices/[id]/route.ts"),
    source("app/page.tsx"),
    source("drizzle-postgres/0017_opposite_kabuki.sql"),
  ]);
  assert.match(schema, /invoiceProviderConfigs/);
  assert.match(schema, /invoiceDeliveryAttempts/);
  assert.match(schema, /reconciliation_required/);
  assert.match(schema, /credentialEncrypted: text\("credential_encrypted"\)/);
  assert.match(schema, /payloadSnapshotEncrypted: text\("payload_snapshot_encrypted"\)/);
  assert.match(schema, /payloadHash: text\("payload_hash"\)/);
  assert.match(provider, /headers\["Idempotency-Key"\] = idempotencyKey/);
  assert.match(provider, /INVOICE_PROVIDER_ALLOWED_HOSTS/);
  assert.match(provider, /response exceeds|响应超过 64 KiB/);
  assert.match(configRoute, /encryptSecret\(credentialInput\)/);
  assert.match(configRoute, /正式环境禁止保存或启用模拟开票平台/);
  assert.match(configRoute, /last_test_status\) !== "success"/);
  assert.match(configTestRoute, /status: result\.ok \? 200 : 502/);
  assert.match(dispatch, /String\(lockedInvoice\.request_number\)/);
  assert.match(dispatch, /String\(config\.credential_encrypted/);
  assert.match(dispatch, /decryptSecret\(String\(delivery\.credential_encrypted/);
  assert.match(dispatch, /preparedSnapshot\.encrypted/);
  assert.match(dispatch, /preparedSnapshot\.hash/);
  assert.match(dispatch, /payloadFromDelivery\(delivery\)/);
  assert.match(dispatch, /sha256\(serialized\) !== expectedHash/);
  assert.match(dispatch, /payload_snapshot_encrypted/);
  assert.match(dispatch, /String\(input\.delivery\.payload_hash/);
  assert.match(dispatch, /FOR UPDATE/);
  assert.match(dispatch, /local_status_changed/);
  assert.match(dispatch, /isAmbiguousProviderFailure/);
  assert.match(dispatch, /第三方是否已受理无法确定/);
  assert.match(dispatch, /providerStatus = "reconciliation_required"/);
  assert.match(dispatch, /stale_sending/);
  assert.match(dispatch, /禁止再次提交/);
  assert.match(dispatch, /invoice_delivery_attempts/);
  for (const serialized of dispatch.matchAll(/JSON\.stringify\(\{[\s\S]*?\}\)/g)) {
    assert.doesNotMatch(serialized[0], /buyer_bank_account|bankAccount/, "audit JSON must not contain bank-account data");
  }
  assert.match(invoiceRoute, /已有第三方平台记录/);
  assert.match(invoiceRoute, /\["failed", "cancelled"\]\.includes\(deliveryStatus\)/);
  assert.match(page, /税收分类编码/);
  assert.match(page, /发送平台/);
  assert.match(page, /payload\.success === false/);
  assert.doesNotMatch(page, /invoices\.slice\(0, 8\)/);
  assert.match(page, /通用 HTTP 网关协议/);
  assert.match(snapshotMigration, /ADD COLUMN "payload_snapshot_encrypted"/);
  assert.match(snapshotMigration, /invoice_delivery_attempts" ADD COLUMN "payload_hash"/);
});
