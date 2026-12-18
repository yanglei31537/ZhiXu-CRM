import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";

export const invoiceProviderKinds = new Set(["manual", "mock", "generic_http"]);
export const invoiceProviderAuthTypes = new Set(["none", "bearer", "api_key_header", "basic"]);

export type InvoiceItem = {
  name: string;
  taxClassificationCode: string;
  unit: string;
  quantity: number;
  unitPriceIncludingTax: number;
  amountIncludingTax: number;
  taxRate: number;
};

export type InvoiceProviderConfigValues = {
  name: string;
  provider: "manual" | "mock" | "generic_http";
  baseUrl: string;
  submitPath: string;
  statusPathTemplate: string;
  testPath: string;
  authType: "none" | "bearer" | "api_key_header" | "basic";
  authHeaderName: string;
  enabled: boolean;
  timeoutSeconds: number;
};

export type ProviderCallResult = {
  ok: boolean;
  httpStatus: number | null;
  providerStatus?: "submitted" | "processing" | "issued" | "failed" | "cancelled";
  providerRequestId?: string;
  invoiceNumber?: string;
  errorCode?: string;
  errorMessageSafe?: string;
};

type UrlValidation = { ok: true; normalizedUrl: string } | { ok: false; error: string };
type ConfigParseResult = { value: InvoiceProviderConfigValues; error?: never } | { value?: never; error: string };

export function parseInvoiceProviderConfigPayload(payload: Record<string, unknown>, current?: Record<string, unknown>): ConfigParseResult {
  const name = stringField(payload, "name", current?.name, "人工开票").trim();
  const provider = stringField(payload, "provider", current?.provider, "manual").trim();
  const authType = stringField(payload, "authType", current?.auth_type, "none").trim();
  const authHeaderName = stringField(payload, "authHeaderName", current?.auth_header_name, "X-API-Key").trim();
  const timeoutSeconds = Number(payload.timeoutSeconds ?? current?.timeout_seconds ?? 30);
  const enabled = parseBoolean(payload.enabled ?? current?.enabled ?? false);
  if (!name || name.length > 100) return { error: "平台名称不能为空且不能超过 100 个字符" } as const;
  if (!invoiceProviderKinds.has(provider)) return { error: "开票平台类型无效" } as const;
  if (!invoiceProviderAuthTypes.has(authType)) return { error: "鉴权方式无效" } as const;
  if (enabled === null) return { error: "启用状态无效" } as const;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 120) return { error: "超时时间必须是 5 到 120 秒之间的整数" } as const;
  if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(authHeaderName)) return { error: "鉴权请求头名称格式无效" } as const;

  if (provider !== "generic_http") {
    return { value: { name, provider, baseUrl: "", submitPath: "", statusPathTemplate: "", testPath: "", authType: "none", authHeaderName: "X-API-Key", enabled, timeoutSeconds } as InvoiceProviderConfigValues } as const;
  }

  const baseUrlResult = validateInvoiceProviderUrl(stringField(payload, "baseUrl", current?.base_url, "").trim());
  if (!baseUrlResult.ok) return { error: baseUrlResult.error } as const;
  const submitPath = stringField(payload, "submitPath", current?.submit_path, "/api/invoices").trim();
  const statusPathTemplate = stringField(payload, "statusPathTemplate", current?.status_path_template, "/api/invoices/{externalRequestId}").trim();
  const testPath = stringField(payload, "testPath", current?.test_path, "/health").trim();
  for (const [path, label] of [[submitPath, "提交路径"], [statusPathTemplate, "状态查询路径"], [testPath, "连接测试路径"]] as const) {
    const problem = validateRelativeEndpointPath(path);
    if (problem) return { error: `${label}${problem}` } as const;
  }
  if (!statusPathTemplate.includes("{externalRequestId}")) return { error: "状态查询路径必须包含 {externalRequestId} 占位符" } as const;
  return {
    value: {
      name,
      provider: "generic_http",
      baseUrl: baseUrlResult.normalizedUrl,
      submitPath,
      statusPathTemplate,
      testPath,
      authType: authType as InvoiceProviderConfigValues["authType"],
      authHeaderName,
      enabled,
      timeoutSeconds,
    },
  } as const;
}

export function mapInvoiceProviderConfig(row: Record<string, unknown>) {
  const hasCredential = Boolean(String(row.credential_encrypted ?? ""));
  const hasSigningSecret = Boolean(String(row.signing_secret_encrypted ?? ""));
  return {
    id: Number(row.id),
    companyId: Number(row.company_id),
    name: String(row.name),
    provider: String(row.provider),
    baseUrl: String(row.base_url ?? ""),
    submitPath: String(row.submit_path ?? ""),
    statusPathTemplate: String(row.status_path_template ?? ""),
    testPath: String(row.test_path ?? ""),
    authType: String(row.auth_type),
    authHeaderName: String(row.auth_header_name),
    enabled: Boolean(row.enabled),
    timeoutSeconds: Number(row.timeout_seconds),
    hasCredential,
    maskedCredential: maskSecret(hasCredential),
    hasSigningSecret,
    maskedSigningSecret: maskSecret(hasSigningSecret),
    lastTestedAt: row.last_tested_at ? String(row.last_tested_at) : null,
    lastTestStatus: String(row.last_test_status ?? "not_tested"),
    lastTestMessage: String(row.last_test_message ?? ""),
    revision: Number(row.revision ?? 1),
    updatedAt: String(row.updated_at ?? ""),
  };
}

export function normalizeInvoiceItems(value: unknown): { items?: InvoiceItem[]; error?: string } {
  if (!Array.isArray(value) || value.length < 1) return { error: "请至少填写一行真实的货物或服务明细" };
  if (value.length > 100) return { error: "单张发票不能超过 100 行明细" };
  const items: InvoiceItem[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `第 ${index + 1} 行明细格式无效` };
    const row = raw as Record<string, unknown>;
    const item: InvoiceItem = {
      name: String(row.name ?? "").trim(),
      taxClassificationCode: String(row.taxClassificationCode ?? "").trim().toUpperCase(),
      unit: String(row.unit ?? "").trim(),
      quantity: Number(row.quantity),
      unitPriceIncludingTax: Number(row.unitPriceIncludingTax),
      amountIncludingTax: Number(row.amountIncludingTax),
      taxRate: Number(row.taxRate),
    };
    if (!item.name || item.name.length > 200) return { error: `第 ${index + 1} 行货物或服务名称不能为空且不能超过 200 个字符` };
    if (!/^[0-9A-Z-]{6,32}$/.test(item.taxClassificationCode)) return { error: `第 ${index + 1} 行税收分类编码格式无效` };
    if (!item.unit || item.unit.length > 20) return { error: `第 ${index + 1} 行单位不能为空且不能超过 20 个字符` };
    if (!positiveNumber(item.quantity, 6)) return { error: `第 ${index + 1} 行数量必须是最多 6 位小数的正数` };
    if (!positiveNumber(item.unitPriceIncludingTax, 6)) return { error: `第 ${index + 1} 行含税单价必须是最多 6 位小数的正数` };
    if (!positiveNumber(item.amountIncludingTax, 2)) return { error: `第 ${index + 1} 行含税金额必须是最多 2 位小数的正数` };
    if (!Number.isFinite(item.taxRate) || item.taxRate < 0 || item.taxRate > 1 || decimalPlaces(item.taxRate) > 6) return { error: `第 ${index + 1} 行税率必须是 0 到 1 之间、最多 6 位小数的数值` };
    if (Math.abs(round2(item.quantity * item.unitPriceIncludingTax) - item.amountIncludingTax) > 0.01) return { error: `第 ${index + 1} 行数量乘含税单价与含税金额不一致` };
    items.push(item);
  }
  return { items };
}

export function validateInvoiceItemTotals(items: InvoiceItem[], amountIncludingTax: number, taxAmount: number) {
  const itemAmount = round2(items.reduce((total, item) => total + item.amountIncludingTax, 0));
  const itemTax = round2(items.reduce((total, item) => total + item.amountIncludingTax * item.taxRate / (1 + item.taxRate), 0));
  if (Math.abs(itemAmount - round2(amountIncludingTax)) > 0.01) return `明细含税金额合计 ${itemAmount.toFixed(2)} 与订单含税金额 ${Number(amountIncludingTax).toFixed(2)} 不一致`;
  if (Math.abs(itemTax - round2(taxAmount)) > 0.02) return `按明细税率计算的税额 ${itemTax.toFixed(2)} 与订单税额 ${Number(taxAmount).toFixed(2)} 不一致`;
  return "";
}

export async function testInvoiceProviderConnection(config: Record<string, unknown>, credential: string, signingSecret: string): Promise<ProviderCallResult> {
  const provider = String(config.provider);
  if (provider === "manual") return { ok: true, httpStatus: null, providerStatus: "submitted" };
  if (provider === "mock") return { ok: true, httpStatus: null, providerStatus: "processing" };
  const endpoint = buildEndpoint(String(config.base_url), String(config.test_path));
  if (!endpoint.ok) return failure("unsafe_endpoint", endpoint.error);
  const resolved = await validateResolvedInvoiceProviderUrl(endpoint.normalizedUrl);
  if (!resolved.ok) return failure("unsafe_endpoint", resolved.error);
  return requestProvider(resolved.normalizedUrl, "GET", "", config, credential, signingSecret, false, "");
}

export async function submitInvoiceToProvider(config: Record<string, unknown>, credential: string, signingSecret: string, payload: Record<string, unknown>): Promise<ProviderCallResult> {
  const provider = String(config.provider);
  if (provider === "mock") {
    return { ok: true, httpStatus: null, providerStatus: "processing", providerRequestId: `MOCK-${String(payload.idempotencyKey)}` };
  }
  if (provider !== "generic_http") return failure("manual_mode", "当前为人工开票模式，无需向第三方平台发送");
  const endpoint = buildEndpoint(String(config.base_url), String(config.submit_path));
  if (!endpoint.ok) return failure("unsafe_endpoint", endpoint.error);
  const resolved = await validateResolvedInvoiceProviderUrl(endpoint.normalizedUrl);
  if (!resolved.ok) return failure("unsafe_endpoint", resolved.error);
  return requestProvider(resolved.normalizedUrl, "POST", JSON.stringify(payload), config, credential, signingSecret, true, String(payload.idempotencyKey ?? ""));
}

export async function queryInvoiceProviderStatus(config: Record<string, unknown>, credential: string, signingSecret: string, externalRequestId: string): Promise<ProviderCallResult> {
  if (String(config.provider) === "mock") return { ok: true, httpStatus: null, providerStatus: "processing", providerRequestId: externalRequestId };
  const statusPath = String(config.status_path_template).replace("{externalRequestId}", encodeURIComponent(externalRequestId));
  const endpoint = buildEndpoint(String(config.base_url), statusPath);
  if (!endpoint.ok) return failure("unsafe_endpoint", endpoint.error);
  const resolved = await validateResolvedInvoiceProviderUrl(endpoint.normalizedUrl);
  if (!resolved.ok) return failure("unsafe_endpoint", resolved.error);
  return requestProvider(resolved.normalizedUrl, "GET", "", config, credential, signingSecret, true, "");
}

export function normalizeProviderResponse(value: unknown): Omit<ProviderCallResult, "httpStatus"> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const rawStatus = String(record.status ?? "").trim().toLowerCase();
  const status = ({ accepted: "submitted", submitted: "submitted", queued: "submitted", pending: "processing", processing: "processing", issued: "issued", completed: "issued", failed: "failed", rejected: "failed", cancelled: "cancelled" } as Record<string, ProviderCallResult["providerStatus"]>)[rawStatus];
  if (!status) return null;
  const providerRequestId = String(record.externalRequestId ?? "").trim().slice(0, 200);
  const invoiceNumber = String(record.invoiceNumber ?? "").trim().slice(0, 100);
  if (["submitted", "processing"].includes(status) && !providerRequestId) return null;
  if (status === "issued" && !invoiceNumber) return null;
  return { ok: status !== "failed", providerStatus: status, providerRequestId: providerRequestId || undefined, invoiceNumber: invoiceNumber || undefined, ...(status === "failed" ? { errorCode: "provider_rejected", errorMessageSafe: "第三方平台拒绝了开票请求，请到平台核对原因" } : {}) };
}

export function validateInvoiceProviderUrl(value: string): UrlValidation {
  if (!value || value.length > 2048) return { ok: false, error: "平台地址不能为空且不能超过 2048 个字符" };
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return { ok: false, error: "平台地址必须是 HTTPS，且不能包含账号、查询参数或片段" };
    const hostname = normalizeHostname(url.hostname);
    if (!hostname) return { ok: false, error: "平台地址主机名无效" };
    if (isProductionEnvironment() && !isExplicitlyAllowedHost(hostname)) return { ok: false, error: "正式环境的平台域名必须预先加入 INVOICE_PROVIDER_ALLOWED_HOSTS 白名单" };
    if (isBlockedNetworkHost(hostname) && !isExplicitlyAllowedHost(hostname)) return { ok: false, error: "平台地址指向本机、私网或云元数据网络；确需访问时请加入 INVOICE_PROVIDER_ALLOWED_HOSTS 白名单" };
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return { ok: true, normalizedUrl: url.toString().replace(/\/$/, "") };
  } catch {
    return { ok: false, error: "平台地址格式无效" };
  }
}

export async function validateResolvedInvoiceProviderUrl(value: string): Promise<UrlValidation> {
  const address = validateInvoiceProviderUrl(value);
  if (!address.ok) return address;
  const hostname = normalizeHostname(new URL(address.normalizedUrl).hostname);
  if (isExplicitlyAllowedHost(hostname) || parseIpv4(hostname) || hostname.includes(":")) return address;
  try {
    const resolved = await lookup(hostname, { all: true, verbatim: true });
    if (!resolved.length) return { ok: false, error: "平台域名未解析到可用网络地址" };
    if (resolved.some(item => isBlockedNetworkHost(normalizeHostname(item.address)))) return { ok: false, error: "平台域名解析到了本机、私网或云元数据网络" };
    return address;
  } catch {
    return { ok: false, error: "平台域名解析失败，请检查 DNS 与网络配置" };
  }
}

async function requestProvider(url: string, method: "GET" | "POST", body: string, config: Record<string, unknown>, credential: string, signingSecret: string, parseResponse: boolean, idempotencyKey: string): Promise<ProviderCallResult> {
  const controller = new AbortController();
  const timeoutSeconds = Math.min(120, Math.max(5, Number(config.timeout_seconds ?? 30)));
  const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  try {
    const headers = providerHeaders(config, credential, signingSecret, body, idempotencyKey);
    const response = await fetch(url, { method, headers, body: method === "POST" ? body : undefined, redirect: "manual", signal: controller.signal });
    if (response.status >= 300 && response.status < 400) { response.body?.cancel(); return failure("redirect_rejected", `第三方平台返回 HTTP ${response.status} 重定向，已按安全策略拒绝`, response.status); }
    if (!response.ok) { response.body?.cancel(); return failure(response.status === 401 || response.status === 403 ? "authentication_failed" : "provider_http_error", `第三方平台返回 HTTP ${response.status}`, response.status); }
    if (!parseResponse) { response.body?.cancel(); return { ok: true, httpStatus: response.status, providerStatus: "submitted" }; }
    const parsed = await readJsonLimited(response, 65_536);
    if (!parsed.ok) return failure("invalid_response", parsed.error, response.status);
    const normalized = normalizeProviderResponse(parsed.value);
    if (!normalized) return failure("invalid_response", "第三方平台响应不符合通用开票协议", response.status);
    return { ...normalized, httpStatus: response.status };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return failure("timeout", `第三方平台请求超过 ${timeoutSeconds} 秒`, null);
    return failure("network_error", "无法连接第三方开票平台，请检查网络、域名白名单和平台状态", null);
  } finally {
    clearTimeout(timer);
  }
}

function providerHeaders(config: Record<string, unknown>, credential: string, signingSecret: string, body: string, idempotencyKey: string) {
  const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const authType = String(config.auth_type ?? "none");
  if (authType === "bearer" && credential) headers.Authorization = `Bearer ${credential}`;
  if (authType === "api_key_header" && credential) headers[String(config.auth_header_name)] = credential;
  if (authType === "basic" && credential) headers.Authorization = `Basic ${Buffer.from(credential).toString("base64")}`;
  if (signingSecret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    headers["X-Zhixu-Timestamp"] = timestamp;
    headers["X-Zhixu-Signature-SHA256"] = createHmac("sha256", signingSecret).update(`${timestamp}.${body}`).digest("hex");
  }
  return headers;
}

async function readJsonLimited(response: Response, maximumBytes: number): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  if (Number(response.headers.get("content-length") ?? 0) > maximumBytes) { response.body?.cancel(); return { ok: false, error: "第三方平台响应超过 64 KiB 安全上限" }; }
  if (!response.body) return { ok: false, error: "第三方平台未返回 JSON 响应" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) { await reader.cancel(); return { ok: false, error: "第三方平台响应超过 64 KiB 安全上限" }; }
      chunks.push(value);
    }
    const joined = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
    return { ok: true, value: JSON.parse(new TextDecoder().decode(joined)) };
  } catch {
    return { ok: false, error: "第三方平台未返回有效 JSON" };
  }
}

function buildEndpoint(baseUrl: string, path: string): UrlValidation {
  const base = validateInvoiceProviderUrl(baseUrl);
  if (!base.ok) return base;
  const problem = validateRelativeEndpointPath(path);
  if (problem) return { ok: false, error: `接口路径${problem}` };
  const endpoint = new URL(path, `${base.normalizedUrl}/`).toString();
  const expectedHost = new URL(base.normalizedUrl).host;
  if (new URL(endpoint).host !== expectedHost) return { ok: false, error: "接口路径不能切换目标主机" };
  return validateInvoiceProviderUrl(endpoint);
}

function validateRelativeEndpointPath(value: string) {
  if (!value || value.length > 1000) return "不能为空且不能超过 1000 个字符";
  if (!value.startsWith("/") || value.startsWith("//") || /[\r\n?#]/.test(value)) return "必须是以单个 / 开头且不含查询参数、片段或换行的相对路径";
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.split("/").some(segment => segment === "..")) return "不能包含上级目录跳转";
  } catch { return "包含无效的 URL 编码"; }
  return "";
}

function failure(errorCode: string, errorMessageSafe: string, httpStatus: number | null = null): ProviderCallResult {
  return { ok: false, httpStatus, providerStatus: "failed", errorCode, errorMessageSafe };
}

function positiveNumber(value: number, decimals: number) {
  return Number.isFinite(value) && value > 0 && decimalPlaces(value) <= decimals;
}

function decimalPlaces(value: number) {
  const text = String(value).toLowerCase();
  if (text.includes("e-")) return Number(text.split("e-")[1]);
  return text.includes(".") ? text.split(".")[1].length : 0;
}

function round2(value: number) { return Math.round((value + Number.EPSILON) * 100) / 100; }
function maskSecret(hasSecret: boolean) { return hasSecret ? "••••••••••••••••" : ""; }
function stringField(payload: Record<string, unknown>, key: string, current: unknown, fallback: string) { return String(payload[key] ?? current ?? fallback); }
function parseBoolean(value: unknown) {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true") return true;
  if (value === 0 || value === "0" || value === "false") return false;
  return null;
}

function isExplicitlyAllowedHost(hostname: string) {
  const entries = String(process.env.INVOICE_PROVIDER_ALLOWED_HOSTS ?? "").split(/[\s,;]+/).map(normalizeAllowedHost).filter(Boolean);
  return entries.some(entry => entry.startsWith("*.") ? hostname.endsWith(entry.slice(1)) && hostname !== entry.slice(2) : hostname === entry);
}

function isProductionEnvironment() { return String(process.env.APP_ENV ?? "").trim().toLowerCase() === "production"; }

function normalizeAllowedHost(value: string) {
  const entry = value.trim().toLowerCase();
  if (!entry) return "";
  if (entry.startsWith("*.")) return `*.${normalizeHostname(entry.slice(2))}`;
  try { if (entry.includes("://")) return normalizeHostname(new URL(entry).hostname); } catch { return ""; }
  return normalizeHostname(entry);
}

function normalizeHostname(value: string) { return value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, ""); }

function isBlockedNetworkHost(hostname: string) {
  if (["localhost", "::", "::1", "metadata", "metadata.google.internal", "metadata.azure.internal", "instance-data"].includes(hostname) || hostname.endsWith(".localhost")) return true;
  if ((!hostname.includes(".") && !hostname.includes(":")) || /\.(?:local|internal|lan|home|corp)$/.test(hostname)) return true;
  const ipv4 = parseIpv4(hostname);
  if (ipv4) {
    const [a, b] = ipv4;
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224 || hostname === "100.100.100.200";
  }
  if (hostname.includes(":")) return hostname.startsWith("fc") || hostname.startsWith("fd") || /^fe[89ab]/.test(hostname) || hostname.startsWith("::ffff:") || hostname === "fd00:ec2::254";
  return false;
}

function parseIpv4(hostname: string) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return null;
  const octets = hostname.split(".").map(Number);
  return octets.every(value => value >= 0 && value <= 255) ? octets : null;
}
