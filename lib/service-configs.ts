import { maskSecret } from "./secrets";
import { AuthError } from "./auth";
import { getRuntimeEnv } from "../db/runtime";
import { lookup } from "node:dns/promises";

import { isBlockedNetworkHost, isLoopbackHost, normalizeHostname, parseIpv4, serviceProviders, serviceProtocols } from "./service-config-input";
export { serviceProviders, serviceProtocols };

export type ServiceConfigValues = {
  name: string;
  provider: string;
  protocol: "multipart_json" | "openai_compatible";
  baseUrl: string;
  model: string;
  enabled: boolean;
  timeoutSeconds: number;
  maxRetries: number;
};

type ServiceUrlValidation = { ok: true; normalizedUrl: string } | { ok: false; error: string };

type ParseResult = { value: ServiceConfigValues; error?: never } | { value?: never; error: string };

export function parseServiceConfigPayload(payload: Record<string, unknown>, current?: Record<string, unknown>): ParseResult {
  if (payload.serviceType !== undefined && String(payload.serviceType) !== "vision_ai") return { error: "AI 服务类型无效" };

  const name = field(payload, "name", current?.name, "").trim();
  const provider = field(payload, "provider", current?.provider, "custom").trim();
  const protocol = field(payload, "protocol", current?.protocol, "multipart_json").trim();
  const baseUrlValue = field(payload, "baseUrl", current?.base_url, "").trim();
  const model = field(payload, "model", current?.model, "").trim();
  if (!name || name.length > 100) return { error: "服务名称不能为空且不能超过 100 个字符" };
  if (!serviceProviders.has(provider)) return { error: "服务提供商无效" };
  if (!serviceProtocols.has(protocol)) return { error: "接口协议无效" };
  if (model.length > 200) return { error: "模型名称不能超过 200 个字符" };
  if (protocol === "openai_compatible" && !model) return { error: "OpenAI 兼容服务必须填写模型名称" };

  const address = validateServiceUrlSecurity(baseUrlValue);
  if (!address.ok) return { error: address.error };
  const baseUrl = address.normalizedUrl;

  const timeoutSeconds = numberField(payload, "timeoutSeconds", current?.timeout_seconds, 60);
  const maxRetries = numberField(payload, "maxRetries", current?.max_retries, 1);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 300) return { error: "超时时间必须是 5 到 300 秒之间的整数" };
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) return { error: "重试次数必须是 0 到 3 之间的整数" };

  const enabledResult = booleanField(payload, "enabled", current?.enabled, false);
  if (enabledResult === null) return { error: "启用状态无效" };
  return {
    value: {
      name,
      provider,
      protocol: protocol as ServiceConfigValues["protocol"],
      baseUrl,
      model,
      enabled: enabledResult,
      timeoutSeconds,
      maxRetries,
    },
  };
}

export function mapServiceConfig(row: Record<string, unknown>) {
  const hasApiKey = Boolean(String(row.api_key_encrypted ?? ""));
  return {
    id: Number(row.id),
    companyId: Number(row.company_id),
    serviceType: String(row.service_type),
    name: String(row.name),
    provider: String(row.provider),
    protocol: String(row.protocol),
    baseUrl: String(row.base_url),
    model: String(row.model ?? ""),
    enabled: Boolean(row.enabled),
    timeoutSeconds: Number(row.timeout_seconds),
    maxRetries: Number(row.max_retries),
    status: String(row.status),
    lastTestedAt: row.last_tested_at ? String(row.last_tested_at) : null,
    lastTestStatus: String(row.last_test_status ?? "not_tested"),
    lastTestMessage: String(row.last_test_message ?? ""),
    revision: Number(row.revision ?? 1),
    hasApiKey,
    maskedKey: maskSecret(hasApiKey),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function normalizeModelsUrl(baseUrl: string) {
  const url = new URL(baseUrl);
  let path = url.pathname.replace(/\/+$/, "");
  path = path.replace(/\/(?:chat\/completions|responses)$/i, "");
  if (!/\/models$/i.test(path)) path = `${path}/models`;
  url.pathname = path.replace(/\/{2,}/g, "/");
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function validateServiceUrlSecurity(value: string): ServiceUrlValidation {
  if (!value || value.length > 2048) return { ok: false, error: "服务地址不能为空且不能超过 2048 个字符" };
  try {
    const url = new URL(value);
    if (!/^https?:\/\//i.test(value) || /[\\\s?#]/.test(value) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      return { ok: false, error: "服务地址必须是 HTTP 或 HTTPS 地址，且不能包含账号、查询参数或片段" };
    }
    const hostname = normalizeHostname(url.hostname);
    if (!hostname) return { ok: false, error: "服务地址主机名无效" };
    const explicitlyAllowed = isExplicitlyAllowedHost(hostname);
    const localDevelopment = isLocalDevelopment() && isLoopbackHost(hostname);
    if (url.protocol !== "https:" && !localDevelopment && !explicitlyAllowed) {
      return { ok: false, error: "生产服务地址必须使用 HTTPS；本机开发或显式白名单主机除外" };
    }
    if (isBlockedNetworkHost(hostname) && !localDevelopment && !explicitlyAllowed) {
      return { ok: false, error: "该服务地址属于受保护的本机、私网或云元数据网络，需由管理员加入 AI_SERVICE_ALLOWED_HOSTS 白名单" };
    }
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return { ok: true, normalizedUrl: url.toString().replace(/\/$/, "") };
  } catch {
    return { ok: false, error: "服务地址格式无效" };
  }
}

export async function validateResolvedServiceUrlSecurity(value: string): Promise<ServiceUrlValidation> {
  const address = validateServiceUrlSecurity(value);
  if (!address.ok) return address;
  const hostname = normalizeHostname(new URL(address.normalizedUrl).hostname);
  if (isExplicitlyAllowedHost(hostname) || (isLocalDevelopment() && isLoopbackHost(hostname))) return address;
  if (parseIpv4(hostname) || hostname.includes(":")) return address;
  try {
    const resolved = await lookup(hostname, { all: true, verbatim: true });
    if (!resolved.length) return { ok: false, error: "服务地址未解析到可用网络地址" };
    if (resolved.some(item => isBlockedNetworkHost(normalizeHostname(item.address)))) {
      return { ok: false, error: "服务域名解析到了受保护的本机、私网或云元数据网络" };
    }
    return address;
  } catch {
    return { ok: false, error: "服务域名解析失败，请检查 DNS 与网络配置" };
  }
}

export function serviceConfigError(error: unknown, fallback = "服务配置处理失败") {
  const requestId = crypto.randomUUID();
  if (error instanceof AuthError && error.status >= 400 && error.status < 500) {
    return Response.json({ error: error.message, code: error.code, requestId }, { status: error.status });
  }
  // Database and credential-provider exceptions may contain configuration values.
  console.error(`[service-config:${requestId}] ${fallback}`);
  return Response.json({ error: fallback, requestId }, { status: 500 });
}

function isLocalDevelopment() {
  const runtime = getRuntimeEnv() as unknown as { APP_ENV?: string };
  const appEnvironment = String(runtime.APP_ENV ?? "").toLowerCase();
  return ["development", "dev", "local"].includes(appEnvironment)
    || (typeof process !== "undefined" && process.env.NODE_ENV === "development");
}

function isExplicitlyAllowedHost(hostname: string) {
  const runtime = getRuntimeEnv() as unknown as { AI_SERVICE_ALLOWED_HOSTS?: string };
  const entries = String(runtime.AI_SERVICE_ALLOWED_HOSTS ?? "").split(/[\s,;]+/).map(normalizeAllowedHost).filter(Boolean);
  return entries.some(entry => entry.startsWith("*.")
    ? hostname.endsWith(entry.slice(1)) && hostname !== entry.slice(2)
    : hostname === entry);
}

function normalizeAllowedHost(value: string) {
  const entry = value.trim().toLowerCase();
  if (!entry) return "";
  if (entry.startsWith("*.")) return `*.${normalizeHostname(entry.slice(2))}`;
  try {
    if (entry.includes("://")) return normalizeHostname(new URL(entry).hostname);
  } catch {
    return "";
  }
  return normalizeHostname(entry);
}

function field(payload: Record<string, unknown>, key: string, current: unknown, fallback: string) {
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
