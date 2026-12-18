import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { createHash } from "node:crypto";
import nodemailer from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";

export const emailSecurityModes = new Set(["tls", "starttls"]);
export const emailAuthModes = new Set(["none", "password"]);

export type EmailConfigValues = {
  name: string;
  host: string;
  port: number;
  security: "tls" | "starttls";
  authMode: "none" | "password";
  username: string;
  fromName: string;
  fromEmail: string;
  replyTo: string;
  enabled: boolean;
  timeoutSeconds: number;
};

export type EmailSendInput = {
  recipient: string;
  subject: string;
  text: string;
  html?: string;
};

export type EmailOperationResult = {
  ok: boolean;
  messageId: string;
  errorCode: string;
  errorMessageSafe: string;
};

type ParseResult = { value: EmailConfigValues; error?: never } | { value?: never; error: string };
type HostValidation = { ok: true; host: string } | { ok: false; error: string };
type TargetValidation = { ok: true; host: string; address: string } | { ok: false; error: string; errorCode: string };

export function parseEmailConfigPayload(payload: Record<string, unknown>, current?: Record<string, unknown>): ParseResult {
  const name = textField(payload, "name", current?.name, "企业邮箱").trim();
  const rawHost = textField(payload, "host", current?.host, "").trim();
  const port = numberField(payload, "port", current?.port, 465);
  const security = textField(payload, "security", current?.security, port === 465 ? "tls" : "starttls").trim().toLowerCase();
  const authMode = textField(payload, "authMode", current?.auth_mode, "password").trim().toLowerCase();
  const username = textField(payload, "username", current?.username, "").trim();
  const fromName = textField(payload, "fromName", current?.from_name, "").trim();
  const fromEmail = textField(payload, "fromEmail", current?.from_email, "").trim().toLowerCase();
  const replyTo = textField(payload, "replyTo", current?.reply_to, "").trim().toLowerCase();
  const timeoutSeconds = numberField(payload, "timeoutSeconds", current?.timeout_seconds, 30);

  if (!name || name.length > 100 || containsControlCharacters(name)) return { error: "邮件服务名称不能为空、不能包含控制字符且不能超过 100 个字符" };
  const hostResult = validateSmtpHost(rawHost);
  if (!hostResult.ok) return { error: hostResult.error };
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || !allowedSmtpPorts().has(port)) {
    return { error: "SMTP 端口仅允许 465、587，其他端口须由管理员加入 EMAIL_SMTP_ALLOWED_PORTS" };
  }
  if (!emailSecurityModes.has(security)) return { error: "SMTP 加密方式无效" };
  if (port === 465 && security !== "tls") return { error: "SMTP 465 端口必须使用 TLS 直连" };
  if (port === 587 && security !== "starttls") return { error: "SMTP 587 端口必须使用 STARTTLS" };
  if (!emailAuthModes.has(authMode)) return { error: "SMTP 鉴权方式无效" };
  if (username.length > 320 || containsControlCharacters(username)) return { error: "SMTP 用户名格式无效或长度超过 320 个字符" };
  if (authMode === "password" && !username) return { error: "密码鉴权模式必须填写 SMTP 用户名" };
  if (fromName.length > 100 || containsControlCharacters(fromName)) return { error: "发件人名称不能包含控制字符且不能超过 100 个字符" };
  const fromEmailError = validateEmailAddress(fromEmail, "发件邮箱");
  if (fromEmailError) return { error: fromEmailError };
  if (replyTo) {
    const replyToError = validateEmailAddress(replyTo, "回复邮箱");
    if (replyToError) return { error: replyToError };
  }
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 60) {
    return { error: "SMTP 超时时间必须是 5 到 60 秒之间的整数" };
  }
  const enabled = booleanField(payload, "enabled", current?.enabled, false);
  if (enabled === null) return { error: "邮件服务启用状态无效" };

  return {
    value: {
      name,
      host: hostResult.host,
      port,
      security: security as EmailConfigValues["security"],
      authMode: authMode as EmailConfigValues["authMode"],
      username,
      fromName,
      fromEmail,
      replyTo,
      enabled,
      timeoutSeconds,
    },
  };
}

export function mapEmailConfig(row: Record<string, unknown>) {
  const hasPassword = Boolean(String(row.password_encrypted ?? ""));
  return {
    id: Number(row.id),
    companyId: Number(row.company_id),
    name: String(row.name),
    host: String(row.host),
    port: Number(row.port),
    security: String(row.security),
    authMode: String(row.auth_mode),
    username: String(row.username ?? ""),
    fromName: String(row.from_name ?? ""),
    fromEmail: String(row.from_email),
    replyTo: String(row.reply_to ?? ""),
    enabled: Boolean(row.enabled),
    timeoutSeconds: Number(row.timeout_seconds),
    lastTestedAt: row.last_tested_at ? String(row.last_tested_at) : null,
    lastTestStatus: String(row.last_test_status ?? "not_tested"),
    lastTestMessage: String(row.last_test_message ?? ""),
    revision: Number(row.revision ?? 1),
    hasPassword,
    maskedPassword: maskSecret(hasPassword),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function validateSmtpHost(value: string): HostValidation {
  const raw = value.trim();
  if (!raw || raw.length > 253 || containsControlCharacters(raw) || /[\s/@?#]/.test(raw) || raw.includes("://")) {
    return { ok: false, error: "SMTP 主机名格式无效" };
  }
  const unwrapped = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (isIP(unwrapped)) return { ok: true, host: unwrapped.toLowerCase() };
  const ascii = domainToASCII(unwrapped.replace(/\.$/, "")).toLowerCase();
  if (!ascii || ascii.length > 253 || !ascii.includes(".") || !ascii.split(".").every(validDomainLabel)) {
    return { ok: false, error: "SMTP 主机名必须是有效的完整域名或 IP 地址" };
  }
  return { ok: true, host: ascii };
}

export function validateEmailAddress(value: string, label = "收件邮箱") {
  const address = value.trim();
  if (!address || address.length > 254 || containsControlCharacters(address)) return `${label}不能为空、不能包含控制字符且不能超过 254 个字符`;
  if (/[,;<>\s]/.test(address)) return `${label}必须是单个有效邮箱地址`;
  const parts = address.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].length > 64) return `${label}格式不正确`;
  const domain = domainToASCII(parts[1]);
  if (!domain || !domain.includes(".") || !domain.split(".").every(validDomainLabel)) return `${label}格式不正确`;
  if (!/^[^\s@"(),:;<>\[\]\\]+$/.test(parts[0]) || parts[0].startsWith(".") || parts[0].endsWith(".") || parts[0].includes("..")) {
    return `${label}格式不正确`;
  }
  return "";
}

export function validateEmailHeader(value: string, label: string, maxLength: number) {
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength || containsControlCharacters(normalized)) {
    return `${label}不能为空、不能包含控制字符且不能超过 ${maxLength} 个字符`;
  }
  return "";
}

export function validateEmailMessage(input: EmailSendInput) {
  const recipientError = validateEmailAddress(input.recipient, "收件邮箱");
  if (recipientError) return recipientError;
  const subjectError = validateEmailHeader(input.subject, "邮件主题", 200);
  if (subjectError) return subjectError;
  if (!input.text.trim() || input.text.length > 20_000 || input.text.includes("\0")) return "邮件正文不能为空且不能超过 20000 个字符";
  if (input.html && (input.html.length > 100_000 || input.html.includes("\0"))) return "HTML 邮件正文不能超过 100000 个字符且不能包含 NUL 字符";
  return "";
}

export async function validateResolvedSmtpTarget(host: string, dnsTimeoutMilliseconds = 10_000): Promise<TargetValidation> {
  const syntax = validateSmtpHost(host);
  if (!syntax.ok) return { ok: false, error: syntax.error, errorCode: "invalid_host" };
  const explicitlyAllowed = isExplicitlyAllowedHost(syntax.host);
  if (isProtectedHostname(syntax.host) && !explicitlyAllowed) {
    return { ok: false, error: "SMTP 主机属于受保护的本机、私网或云元数据网络，须由管理员加入 EMAIL_SMTP_ALLOWED_HOSTS", errorCode: "blocked_host" };
  }
  if (isIP(syntax.host)) {
    if (isProtectedIp(syntax.host) && !explicitlyAllowed) {
      return { ok: false, error: "SMTP 地址属于受保护的本机或私网，须由管理员加入 EMAIL_SMTP_ALLOWED_HOSTS", errorCode: "blocked_address" };
    }
    return { ok: true, host: syntax.host, address: syntax.host };
  }
  try {
    const timeout = Math.min(30_000, Math.max(1_000, dnsTimeoutMilliseconds));
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(Object.assign(new Error("DNS timeout"), { code: "DNS_TIMEOUT" })), timeout);
    });
    const addresses = await Promise.race([lookup(syntax.host, { all: true, verbatim: true }), timeoutPromise])
      .finally(() => timeoutHandle && clearTimeout(timeoutHandle));
    if (!addresses.length) return { ok: false, error: "SMTP 主机未解析到可用网络地址", errorCode: "dns_empty" };
    if (!explicitlyAllowed && addresses.some(item => isProtectedIp(item.address))) {
      return { ok: false, error: "SMTP 主机解析到了受保护的本机、私网或云元数据网络", errorCode: "blocked_address" };
    }
    const address = addresses.find(item => item.family === 4)?.address ?? addresses[0].address;
    return { ok: true, host: syntax.host, address };
  } catch (error) {
    if ((error as { code?: unknown })?.code === "DNS_TIMEOUT") {
      return { ok: false, error: "SMTP 主机 DNS 解析超时，请检查 DNS 与网络配置", errorCode: "dns_timeout" };
    }
    return { ok: false, error: "SMTP 主机 DNS 解析失败，请检查网络与主机名", errorCode: "dns_failed" };
  }
}

export async function testEmailService(
  config: Record<string, unknown>,
  password: string,
  recipient?: string,
): Promise<EmailOperationResult> {
  if (recipient) {
    const recipientError = validateEmailAddress(recipient, "测试收件邮箱");
    if (recipientError) return failure("invalid_recipient", recipientError);
  }
  const transport = await createSafeTransport(config, password);
  if (!transport.ok) return transport.result;
  try {
    await transport.transporter.verify();
    if (!recipient) return success("", "");
    const fromName = String(config.from_name ?? "").trim();
    const testMessage = createTestEmailInput(recipient);
    const sent = await transport.transporter.sendMail({
      from: { name: fromName, address: String(config.from_email) },
      to: recipient,
      replyTo: String(config.reply_to ?? "") || undefined,
      subject: testMessage.subject,
      text: testMessage.text,
      html: testMessage.html,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    return success(sanitizeMessageId(sent.messageId), "");
  } catch (error) {
    return safeEmailFailure(error);
  } finally {
    transport.transporter.close();
  }
}

export async function sendEmailWithConfig(
  config: Record<string, unknown>,
  password: string,
  input: EmailSendInput,
): Promise<EmailOperationResult> {
  const validationError = validateEmailMessage(input);
  if (validationError) return failure("invalid_message", validationError);
  const transport = await createSafeTransport(config, password);
  if (!transport.ok) return transport.result;
  try {
    const sent = await transport.transporter.sendMail({
      from: { name: String(config.from_name ?? "").trim(), address: String(config.from_email) },
      to: input.recipient,
      replyTo: String(config.reply_to ?? "") || undefined,
      subject: input.subject,
      text: input.text,
      html: input.html,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    const accepted = Array.isArray(sent.accepted) ? sent.accepted.length : 0;
    if (accepted < 1) return failure("recipient_rejected", "SMTP 服务未接受收件地址，请检查地址或服务商策略");
    return success(sanitizeMessageId(sent.messageId), "");
  } catch (error) {
    return safeEmailFailure(error);
  } finally {
    transport.transporter.close();
  }
}

export function safeEmailFailure(error: unknown): EmailOperationResult {
  const details = error as { code?: unknown; responseCode?: unknown; command?: unknown };
  const rawCode = String(details?.code ?? "").toUpperCase();
  const responseCode = Number(details?.responseCode);
  if (rawCode === "EAUTH" || responseCode === 535 || String(details?.command ?? "").toUpperCase() === "AUTH") {
    return failure("authentication_failed", "SMTP 鉴权失败，请检查账号、授权码和服务商 SMTP 设置");
  }
  if (["ETIMEDOUT", "ESOCKETTIMEDOUT"].includes(rawCode)) return failure("timeout", "SMTP 连接超时，请检查网络、主机和端口");
  if (["EDNS", "ENOTFOUND", "EAI_AGAIN"].includes(rawCode)) return failure("dns_failed", "SMTP 主机 DNS 解析失败，请检查网络与主机名");
  if (["ECONNECTION", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"].includes(rawCode)) return failure("connection_failed", "无法连接 SMTP 服务，请检查主机、端口、防火墙和服务状态");
  if (["ETLS", "ECERT", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED"].includes(rawCode)) {
    return failure("tls_failed", "SMTP TLS 证书校验失败，请检查服务器证书与系统时间");
  }
  if (responseCode >= 500 && responseCode < 600) return failure("smtp_rejected", "SMTP 服务拒绝了请求，请检查发件账号权限和服务商策略");
  if (responseCode >= 400 && responseCode < 500) return failure("smtp_temporary_failure", "SMTP 服务暂时不可用，请稍后重试并避免重复发送");
  return failure("smtp_failed", "邮件发送失败，请检查 SMTP 配置或联系系统管理员");
}

export function emailDeliveryStatusForFailure(errorCode: string): "failed" | "unknown" {
  return ["timeout", "connection_failed", "smtp_temporary_failure", "smtp_failed"].includes(errorCode)
    ? "unknown"
    : "failed";
}

export function sanitizeMessageId(value: unknown) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
}

export function createTestEmailInput(recipient: string): EmailSendInput {
  return {
    recipient,
    subject: "企业管理系统 SMTP 测试邮件",
    text: "这是一封 SMTP 配置测试邮件。收到此邮件表示该公司的邮件发送配置可用。",
    html: "<p>这是一封 SMTP 配置测试邮件。</p><p>收到此邮件表示该公司的邮件发送配置可用。</p>",
  };
}

export function emailContentHash(input: EmailSendInput) {
  return createHash("sha256").update(JSON.stringify({
    recipient: input.recipient,
    subject: input.subject,
    text: input.text,
    html: input.html ?? "",
  }), "utf8").digest("hex");
}

export function maskEmailAddress(value: string) {
  const [local = "", domain = ""] = value.split("@");
  if (!domain) return "***";
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible || "*"}***@${domain}`;
}

async function createSafeTransport(config: Record<string, unknown>, password: string): Promise<
  | { ok: true; transporter: ReturnType<typeof nodemailer.createTransport> }
  | { ok: false; result: EmailOperationResult }
> {
  const configuredTimeout = Math.min(60, Math.max(5, Number(config.timeout_seconds) || 30));
  const target = await validateResolvedSmtpTarget(String(config.host ?? ""), Math.min(configuredTimeout * 1000, 10_000));
  if (!target.ok) return { ok: false, result: failure(target.errorCode, target.error) };
  const port = Number(config.port);
  if (!Number.isInteger(port) || !allowedSmtpPorts().has(port)) {
    return { ok: false, result: failure("blocked_port", "SMTP 端口未获服务器管理员授权") };
  }
  const security = String(config.security);
  if ((port === 465 && security !== "tls") || (port === 587 && security !== "starttls") || !emailSecurityModes.has(security)) {
    return { ok: false, result: failure("invalid_tls_mode", "SMTP 端口与加密方式不匹配") };
  }
  const authMode = String(config.auth_mode);
  const username = String(config.username ?? "").trim();
  if (authMode === "password" && (!username || !password)) {
    return { ok: false, result: failure("missing_credentials", "SMTP 账号或密码未配置") };
  }
  const timeoutMilliseconds = configuredTimeout * 1000;
  const tlsServerName = isIP(target.host) ? undefined : target.host;
  const options: SMTPTransport.Options = {
    host: target.address,
    port,
    secure: security === "tls",
    requireTLS: security === "starttls",
    ignoreTLS: false,
    auth: authMode === "password" ? { user: username, pass: password } : undefined,
    connectionTimeout: timeoutMilliseconds,
    greetingTimeout: Math.min(timeoutMilliseconds, 30_000),
    socketTimeout: timeoutMilliseconds,
    dnsTimeout: Math.min(timeoutMilliseconds, 30_000),
    tls: {
      servername: tlsServerName,
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
    },
  };
  return { ok: true, transporter: nodemailer.createTransport(options) };
}

function allowedSmtpPorts() {
  const ports = new Set([465, 587]);
  for (const value of String(process.env.EMAIL_SMTP_ALLOWED_PORTS ?? "").split(/[\s,;]+/)) {
    if (!/^\d{1,5}$/.test(value)) continue;
    const port = Number(value);
    if (port >= 1 && port <= 65_535) ports.add(port);
  }
  return ports;
}

function isExplicitlyAllowedHost(host: string) {
  const entries = String(process.env.EMAIL_SMTP_ALLOWED_HOSTS ?? "")
    .split(/[\s,;]+/)
    .map(normalizeAllowedHost)
    .filter(Boolean);
  return entries.some(entry => entry.startsWith("*.")
    ? host.endsWith(entry.slice(1)) && host !== entry.slice(2)
    : host === entry);
}

function normalizeAllowedHost(value: string) {
  const entry = value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!entry) return "";
  if (entry.startsWith("*.")) {
    const suffix = domainToASCII(entry.slice(2));
    return suffix ? `*.${suffix.toLowerCase()}` : "";
  }
  if (isIP(entry)) return entry;
  return domainToASCII(entry).toLowerCase();
}

function isProtectedHostname(host: string) {
  return host === "localhost"
    || host.endsWith(".localhost")
    || ["metadata", "metadata.google.internal", "metadata.azure.internal", "instance-data"].includes(host)
    || /\.(?:local|internal|lan|home|corp)$/.test(host);
}

function isProtectedIp(value: string) {
  const normalized = value.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = normalized.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (mapped) return isProtectedIp(mapped);
  if (isIP(normalized) === 4) {
    const [a, b] = normalized.split(".").map(Number);
    return a === 0
      || a === 10
      || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || a >= 224
      || normalized === "100.100.100.200";
  }
  if (isIP(normalized) === 6) {
    const bytes = ipv6Bytes(normalized);
    if (!bytes) return true;
    const allZero = bytes.every(byte => byte === 0);
    const loopback = bytes.slice(0, 15).every(byte => byte === 0) && bytes[15] === 1;
    const uniqueLocal = (bytes[0] & 0xfe) === 0xfc;
    const linkLocal = bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80;
    const siteLocal = bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0;
    const multicast = bytes[0] === 0xff;
    if (allZero || loopback || uniqueLocal || linkLocal || siteLocal || multicast) return true;

    const mapped = bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
    const compatible = bytes.slice(0, 12).every(byte => byte === 0);
    const nat64WellKnown = bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b
      && bytes.slice(4, 12).every(byte => byte === 0);
    if (mapped || compatible || nat64WellKnown) return isProtectedIp(bytes.slice(12).join("."));

    // 6to4 and Teredo tunnel IPv4 addresses. Treat private embedded targets as
    // protected and block Teredo itself because the final destination cannot be
    // reliably constrained by the application.
    if (bytes[0] === 0x20 && bytes[1] === 0x02) return isProtectedIp(bytes.slice(2, 6).join("."));
    if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && bytes[3] === 0) return true;
    return false;
  }
  return true;
}

function ipv6Bytes(value: string) {
  let normalized = value.toLowerCase();
  const dotted = normalized.match(/(?:^|:)(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (dotted) {
    const octets = dotted.split(".").map(Number);
    normalized = `${normalized.slice(0, -dotted.length)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  if ((normalized.match(/::/g) ?? []).length > 1) return null;
  const [leftRaw, rightRaw] = normalized.split("::");
  const left = leftRaw ? leftRaw.split(":") : [];
  const right = rightRaw ? rightRaw.split(":") : [];
  const missing = normalized.includes("::") ? 8 - left.length - right.length : 0;
  const words = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (words.length !== 8 || words.some(word => !/^[0-9a-f]{1,4}$/.test(word))) return null;
  return words.flatMap(word => {
    const number = Number.parseInt(word, 16);
    return [number >> 8, number & 0xff];
  });
}

function validDomainLabel(label: string) {
  return label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label);
}

function containsControlCharacters(value: string) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function textField(payload: Record<string, unknown>, key: string, current: unknown, fallback: string) {
  return String(payload[key] ?? current ?? fallback);
}

function numberField(payload: Record<string, unknown>, key: string, current: unknown, fallback: number) {
  return Number(payload[key] ?? current ?? fallback);
}

function booleanField(payload: Record<string, unknown>, key: string, current: unknown, fallback: boolean) {
  const value = payload[key] ?? current ?? fallback;
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true") return true;
  if (value === 0 || value === "0" || value === "false") return false;
  return null;
}

function success(messageId: string, errorMessageSafe: string): EmailOperationResult {
  return { ok: true, messageId, errorCode: "", errorMessageSafe };
}

function failure(errorCode: string, errorMessageSafe: string): EmailOperationResult {
  return { ok: false, messageId: "", errorCode, errorMessageSafe };
}

function maskSecret(hasSecret: boolean) {
  return hasSecret ? "••••••••••••••••" : "";
}
