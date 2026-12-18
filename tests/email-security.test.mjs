import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  emailDeliveryStatusForFailure,
  mapEmailConfig,
  parseEmailConfigPayload,
  safeEmailFailure,
  sanitizeMessageId,
  validateEmailAddress,
  validateEmailHeader,
  validateEmailMessage,
  validateResolvedSmtpTarget,
  validateSmtpHost,
} from "../lib/email-service.ts";
import { presentAuditLog } from "../lib/audit-log.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function source(relativePath) {
  return readFile(path.join(root, relativePath), "utf8");
}

function validConfig(overrides = {}) {
  return {
    name: "企业邮箱",
    host: "smtp.example.com",
    port: 465,
    security: "tls",
    authMode: "password",
    username: "mailer@example.com",
    fromName: "财务中心",
    fromEmail: "mailer@example.com",
    replyTo: "finance@example.com",
    enabled: false,
    timeoutSeconds: 30,
    ...overrides,
  };
}

test("SMTP configuration is TLS-only, port-restricted and control-character safe", () => {
  assert.equal(parseEmailConfigPayload(validConfig()).error, undefined);
  assert.match(parseEmailConfigPayload(validConfig({ host: "smtp.example.com\r\nAUTH attacker" })).error, /主机名格式无效/);
  assert.match(parseEmailConfigPayload(validConfig({ fromName: "财务\r\nBcc: attacker@example.com" })).error, /控制字符/);
  assert.match(parseEmailConfigPayload(validConfig({ port: 465, security: "starttls" })).error, /465.*TLS/);
  assert.match(parseEmailConfigPayload(validConfig({ port: 587, security: "tls" })).error, /587.*STARTTLS/);
  assert.match(parseEmailConfigPayload(validConfig({ port: 25, security: "starttls" })).error, /端口仅允许/);
  assert.match(parseEmailConfigPayload(validConfig({ timeoutSeconds: 61 })).error, /5 到 60/);
  assert.match(parseEmailConfigPayload(validConfig({ authMode: "password", username: "" })).error, /必须填写/);
});

test("SMTP host syntax rejects URL, user-info and header-injection forms", () => {
  assert.deepEqual(validateSmtpHost("SMTP.Example.COM."), { ok: true, host: "smtp.example.com" });
  for (const host of [
    "smtp://smtp.example.com",
    "user@smtp.example.com",
    "smtp.example.com:465",
    "smtp.example.com/path",
    "smtp.example.com?x=1",
    "smtp.example.com\nMAIL FROM:<attacker@example.com>",
  ]) {
    assert.equal(validateSmtpHost(host).ok, false, `${host} must be rejected`);
  }
});

test("SMTP target validation blocks local, private, metadata and IPv4-mapped IPv6 targets", async () => {
  const previousAllowedHosts = process.env.EMAIL_SMTP_ALLOWED_HOSTS;
  delete process.env.EMAIL_SMTP_ALLOWED_HOSTS;
  try {
    for (const host of [
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "100.100.100.200",
      "192.168.1.10",
      "::1",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::7f00:1",
      "fc00::1",
      "fe80::1",
    ]) {
      const result = await validateResolvedSmtpTarget(host);
      assert.equal(result.ok, false, `${host} must not reach an SMTP socket without an explicit host allow-list entry`);
    }
    assert.equal((await validateResolvedSmtpTarget("8.8.8.8")).ok, true);
  } finally {
    if (previousAllowedHosts === undefined) delete process.env.EMAIL_SMTP_ALLOWED_HOSTS;
    else process.env.EMAIL_SMTP_ALLOWED_HOSTS = previousAllowedHosts;
  }
});

test("an exact server-admin allow-list entry can opt into a private company SMTP host", async () => {
  const previousAllowedHosts = process.env.EMAIL_SMTP_ALLOWED_HOSTS;
  process.env.EMAIL_SMTP_ALLOWED_HOSTS = "127.0.0.1";
  try {
    const result = await validateResolvedSmtpTarget("127.0.0.1");
    assert.equal(result.ok, true);
    assert.equal(result.address, "127.0.0.1");
  } finally {
    if (previousAllowedHosts === undefined) delete process.env.EMAIL_SMTP_ALLOWED_HOSTS;
    else process.env.EMAIL_SMTP_ALLOWED_HOSTS = previousAllowedHosts;
  }
});

test("mailbox and message validation reject recipient splitting and SMTP header injection", () => {
  assert.equal(validateEmailAddress("finance@example.com"), "");
  for (const address of [
    "victim@example.com\r\nBcc: attacker@example.com",
    "victim@example.com,attacker@example.com",
    "Name <victim@example.com>",
    ".victim@example.com",
    "victim.@example.com",
    "vic..tim@example.com",
  ]) {
    assert.notEqual(validateEmailAddress(address), "", `${address} must be rejected`);
  }
  assert.notEqual(validateEmailHeader("发票通知\r\nBcc: attacker@example.com", "邮件主题", 200), "");
  assert.equal(validateEmailMessage({ recipient: "finance@example.com", subject: "开票结果", text: "发票已开具。" }), "");
  assert.notEqual(validateEmailMessage({ recipient: "finance@example.com", subject: "开票结果", text: "x\0y" }), "");
});

test("SMTP failures and configuration responses never disclose credentials or raw provider errors", () => {
  const secret = "Super-Secret-SMTP-Authorization-Code";
  const mapped = mapEmailConfig({
    id: 1,
    company_id: 7,
    name: "企业邮箱",
    host: "smtp.example.com",
    port: 465,
    security: "tls",
    auth_mode: "password",
    username: "mailer@example.com",
    from_name: "财务中心",
    from_email: "mailer@example.com",
    reply_to: "",
    enabled: 1,
    timeout_seconds: 30,
    password_encrypted: `v1:${secret}`,
    revision: 1,
  });
  assert.equal(mapped.hasPassword, true);
  assert.doesNotMatch(JSON.stringify(mapped), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(mapped), /password_encrypted/i);

  const authenticationFailure = safeEmailFailure({ code: "EAUTH", responseCode: 535, message: `AUTH ${secret}` });
  const unknownFailure = safeEmailFailure({ code: "EUNKNOWN", message: `server said ${secret}` });
  assert.equal(authenticationFailure.errorCode, "authentication_failed");
  assert.doesNotMatch(JSON.stringify(authenticationFailure), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(unknownFailure), new RegExp(secret));
  assert.equal(emailDeliveryStatusForFailure("timeout"), "unknown");
  assert.equal(emailDeliveryStatusForFailure("authentication_failed"), "failed");
  assert.equal(sanitizeMessageId(" <provider-id>\r\nInjected: value "), "<provider-id>Injected: value");
  assert.equal(sanitizeMessageId("x".repeat(300)).length, 255);
});

test("SMTP transport pins the pre-validated address and enforces bounded verified TLS", async () => {
  const service = await source("lib/email-service.ts");
  assert.match(service, /host:\s*target\.address/,
    "the SMTP socket must use the address that passed private-network checks, preventing a second DNS-rebinding lookup");
  assert.match(service, /servername:\s*tlsServerName/);
  assert.match(service, /requireTLS:\s*security === "starttls"/);
  assert.match(service, /rejectUnauthorized:\s*true/);
  assert.match(service, /minVersion:\s*"TLSv1\.2"/);
  assert.match(service, /connectionTimeout:\s*timeoutMilliseconds/);
  assert.match(service, /greetingTimeout:/);
  assert.match(service, /socketTimeout:\s*timeoutMilliseconds/);
  assert.match(service, /dnsTimeout:/);
  assert.match(service, /disableFileAccess:\s*true/);
  assert.match(service, /disableUrlAccess:\s*true/);
  assert.match(service, /Promise\.race\(\[/,
    "DNS resolution itself must be covered by a bounded timeout before a socket is created");
  assert.match(service, /DNS_TIMEOUT/);
});

test("email APIs enforce origin checks, least-privilege RBAC and company scoping", async () => {
  const [configRoute, testRoute, invoiceRoute] = await Promise.all([
    source("app/api/email-config/route.ts"),
    source("app/api/email-config/test/route.ts"),
    source("app/api/invoices/[id]/email/route.ts"),
  ]);

  assert.match(configRoute, /requireCompanyPermission\(request, companyId, "services\.read"\)/);
  assert.match(configRoute, /requireCompanyPermission\(request, companyId, "services\.write"\)/);
  assert.match(configRoute, /requireMutationOrigin\(request\)/);
  assert.match(configRoute, /SELECT \* FROM email_service_configs WHERE company_id=\?/);
  assert.match(configRoute, /WHERE id=\? AND company_id=\? AND revision=\?/);
  assert.match(configRoute, /encryptSecret\(passwordInput\)/);
  assert.match(configRoute, /passwordInput\.length > 4096/);

  assert.match(testRoute, /requireMutationOrigin\(request\)/);
  assert.match(testRoute, /requireCompanyPermission\(request, companyId, "services\.write"\)/);
  assert.match(testRoute, /SELECT \* FROM email_service_configs WHERE company_id=\?/);
  assert.match(testRoute, /WHERE id=\? AND company_id=\? AND status='sending'/);

  assert.match(invoiceRoute, /requireCompanyPermission\(request, companyId, "invoices\.read"\)/);
  assert.match(invoiceRoute, /requireCompanyPermission\(request, companyId, "invoices\.issue"\)/);
  assert.match(invoiceRoute, /requireMutationOrigin\(request\)/);
  assert.match(invoiceRoute, /WHERE ir\.id=\? AND ir\.company_id=\?/);
  assert.match(invoiceRoute, /WHERE company_id=\? AND invoice_request_id=\?/);
  assert.match(invoiceRoute, /WHERE company_id=\? AND idempotency_key=\?/);
  assert.match(invoiceRoute, /WHERE id=\? AND company_id=\? AND status='sending'/);
  assert.match(invoiceRoute, /只有已开票且已登记真实发票号码/);
  assert.match(invoiceRoute, /Idempotency-Key/);
  assert.match(invoiceRoute, /status === "unknown" \|\| status === "sending"/);
  assert.match(invoiceRoute, /canRetry:\s*false/);
  assert.match(invoiceRoute, /escapeHtml\(customMessage\)/);
});

test("delivery history is append-only, tenant-linked and stores no email body or SMTP password", async () => {
  const [schema, migration] = await Promise.all([
    source("db/schema.ts"),
    source("drizzle-postgres/0018_wandering_cassandra_nova.sql"),
  ]);

  assert.match(schema, /emailDeliveryLogs/);
  assert.match(schema, /email_delivery_logs_company_idempotency_uidx/);
  assert.match(schema, /email_delivery_logs_config_company_fk/);
  assert.match(schema, /email_delivery_logs_invoice_company_fk/);
  assert.doesNotMatch(
    schema.slice(schema.indexOf("export const emailDeliveryLogs"), schema.indexOf("export const invoiceDeliveries")),
    /password|body|html/i,
  );
  assert.match(migration, /email delivery can only leave sending once/);
  assert.match(migration, /immutable email delivery fields cannot be changed/);
  assert.match(migration, /BEFORE UPDATE OR DELETE ON "email_delivery_logs"/);
  assert.match(migration, /BEFORE TRUNCATE ON "email_delivery_logs"/);
  assert.match(migration, /FOREIGN KEY \("email_config_id","company_id"\)/);
  assert.match(migration, /FOREIGN KEY \("invoice_request_id","company_id"\)/);
});

test("email activity appears in the operation diary without exposing raw recipient or secrets", () => {
  const presented = presentAuditLog({
    id: 901,
    company_id: 7,
    company_name: "测试公司",
    actor_user_id: 3,
    actor: "财务A",
    actor_username: "finance.a",
    action: "send_invoice_email",
    entity_type: "invoice_request",
    entity_id: "FP-901",
    detail_json: JSON.stringify({
      invoiceNumber: "INV-2026-901",
      recipient: "private-recipient@example.com",
      password: "smtp-secret",
      deliveryStatus: "sent",
    }),
    created_at: "2026-07-14T08:30:00.000Z",
  });
  assert.match(presented.summary, /财务A发送发票通知邮件开票申请/);
  assert.match(presented.summary, /INV-2026-901/);
  assert.doesNotMatch(JSON.stringify(presented), /private-recipient@example\.com|smtp-secret/);
});
