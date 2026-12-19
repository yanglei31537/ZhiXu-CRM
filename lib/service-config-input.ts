const providers = ["openai", "alibaba_bailian", "volcengine_ark", "custom"] as const;
const protocols = ["multipart_json", "openai_compatible"] as const;
export const serviceProviders = new Set<string>(providers);
export const serviceProtocols = new Set<string>(protocols);

export function normalizeHostname(value: string) {
  return value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function isLoopbackHost(hostname: string) {
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "::1") return true;
  const ipv4 = parseIpv4(hostname);
  return Boolean(ipv4 && ipv4[0] === 127);
}

export function isBlockedNetworkHost(hostname: string) {
  if (isLoopbackHost(hostname)) return true;
  if (["metadata", "metadata.google.internal", "metadata.azure.internal", "instance-data"].includes(hostname)) return true;
  if ((!hostname.includes(".") && !hostname.includes(":")) || /\.(?:local|internal|lan|home|corp)$/.test(hostname)) return true;

  const ipv4 = parseIpv4(hostname);
  if (ipv4) {
    const [a, b] = ipv4;
    return a === 0
      || a === 10
      || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || a >= 224
      || hostname === "100.100.100.200";
  }

  const ipv6 = hostname.toLowerCase();
  if (ipv6.includes(":")) {
    // Local, multicast, IPv4-mapped, translation and transition addresses.
    if (/^(?:f[cd]|fe[89a-f]|ff|::|64:ff9b:|2002:|2001:0:)/.test(ipv6)) return true;
  }
  return false;
}

export function parseIpv4(hostname: string) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return null;
  const octets = hostname.split(".").map(Number);
  return octets.every(value => value >= 0 && value <= 255) ? octets : null;
}

export type AiConfigDraft = {
  name: string;
  provider: typeof providers[number];
  protocol: typeof protocols[number];
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutSeconds: number;
  maxRetries: number;
  enabled: boolean;
};

export const aiServiceTemplate = {
  name: "公司 AI 服务", provider: "alibaba_bailian", protocol: "openai_compatible",
  baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen4-max",
  timeoutSeconds: 60, maxRetries: 1,
} as const;
const allowedFields = new Set([...Object.keys(aiServiceTemplate), "apiKey"]);
const maxBytes = 32 * 1024;

export async function readServiceConfigFile(file: Pick<File, "name" | "size" | "arrayBuffer">): Promise<AiConfigDraft> {
  if (!/\.json$/i.test(file.name)) throw new Error("请选择 .json 配置文件");
  if (!file.size || file.size > maxBytes) throw new Error("配置文件不能为空，大小上限为 32 KB");
  let data: unknown;
  let text: string;
  try {
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength > maxBytes) throw new Error();
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    data = JSON.parse(text);
  } catch {
    // Never include parser messages or fragments of the file in an error.
    throw new Error("无法读取配置，请检查文件是否为 UTF-8 编码的有效 JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("每个文件只能包含一个服务配置对象");
  const keys = Object.keys(data);
  // The format is deliberately flat. Count colons outside string literals so
  // duplicated keys (including escaped equivalents) cannot be silently replaced.
  const fields = text.match(/"(?:[^"\\]|\\.)*"|:/g)?.filter(part => part === ":").length;
  if (fields !== keys.length || keys.some(key => !allowedFields.has(key))) throw new Error("存在重复、嵌套或不支持的字段，请使用下载模板");
  const value = data as Record<string, unknown>;
  function stringField(name: string, limit: number, optional = false) {
    const field = value[name];
    if (optional && field === undefined) return "";
    if (typeof field !== "string" || (!optional && !field.trim()) || field.length > limit ||
      /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(field)) {
      throw new Error("配置字段的格式或长度不正确，请检查 " + name);
    }
    return field.trim();
  }
  const provider = providers.find(id => id === value.provider);
  const protocol = protocols.find(id => id === value.protocol);
  if (!provider || !protocol) throw new Error("服务商或协议无效，请参照模板填写");
  const name = stringField("name", 100);
  const model = stringField("model", 200, protocol === "multipart_json");
  const apiKey = stringField("apiKey", 8192, true);
  if (apiKey && (/[^\x21-\x7e]/.test(apiKey) || /^\*+$/.test(apiKey))) throw new Error("请填写有效的 API Key，也可以先留空");
  const timeoutSeconds = value.timeoutSeconds === undefined ? 60 : value.timeoutSeconds;
  const maxRetries = value.maxRetries === undefined ? 1 : value.maxRetries;
  if (typeof timeoutSeconds !== "number" || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 300 ||
      typeof maxRetries !== "number" || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) {
    throw new Error("超时须为 5 到 300 秒，重试须为 0 到 3 次，均为整数");
  }
  const address = stringField("baseUrl", 2048);
  let baseUrl: string;
  try {
    const url = new URL(address);
    if (!/^https:\/\//i.test(address) || /[\\\s?#]/.test(address) || url.username || url.password ||
        isBlockedNetworkHost(normalizeHostname(url.hostname))) throw new Error();
    baseUrl = url.toString().replace(/\/+$/, "");
  } catch {
    throw new Error("请使用公网 HTTPS 服务地址，移除账号、查询参数及片段");
  }
  return { name, provider, protocol, baseUrl, model, apiKey, timeoutSeconds, maxRetries, enabled: false };
}
