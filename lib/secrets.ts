const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function encryptSecret(value: string) {
  const plaintext = value.trim();
  if (!plaintext) return "";
  const key = await encryptionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plaintext));
  return `v1:${toBase64(iv)}:${toBase64(new Uint8Array(ciphertext))}`;
}

// Bulk reads reuse one non-extractable key handle for a single request.
// Node's native GCM implementation accepts the same key and WebCrypto wire format.
export async function batchSecretReader() {
  const {createDecipheriv, KeyObject} = await import("node:crypto");
  const key = KeyObject.from(await encryptionKey());
  return async (value: string) => {
    const [version, ivEncoded, cipherEncoded, extra] = value.split(":");
    if (version !== "v1" || !ivEncoded || !cipherEncoded || extra !== undefined) throw new Error("加密数据格式无效");
    try {
      const iv = Buffer.from(ivEncoded, "base64");
      const bytes = Buffer.from(cipherEncoded, "base64");
      if (iv.length !== 12 || bytes.length < 16) throw new Error("invalid envelope");
      const cipher = createDecipheriv("aes-256-gcm", key, iv, {authTagLength:16});
      cipher.setAuthTag(bytes.subarray(-16));
      const plain = cipher.update(bytes.subarray(0, -16));
      const tail = cipher.final();
      return decoder.decode(tail.length ? Buffer.concat([plain,tail]) : plain);
    } catch {
      throw new Error("无法读取已加密的自定义字段");
    }
  };
}

export async function decryptSecret(value: string) {
  if (!value) return "";
  const [version, ivEncoded, cipherEncoded] = value.split(":");
  if (version !== "v1" || !ivEncoded || !cipherEncoded) throw new Error("加密数据格式无效，请重新保存敏感信息");
  const key = await encryptionKey();
  try {
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(ivEncoded) }, key, fromBase64(cipherEncoded));
    return decoder.decode(plaintext);
  } catch {
    // Never attach the encrypted payload (or plaintext) to an error that may be logged.
    throw new Error("敏感信息解密失败，请检查 DATA_ENCRYPTION_KEY 配置");
  }
}

/**
 * Reads the historical account formats used before AES-GCM was enabled.
 * New writes must always use encryptSecret; this compatibility path exists so
 * an upgrade can read and migrate existing installations without data loss.
 */
export async function decryptStoredBankAccount(value: string) {
  const stored = value.trim();
  if (!stored) return "";
  if (stored.startsWith("v1:")) return decryptSecret(stored);
  if (stored.startsWith("local:") || stored.startsWith("enc:")) {
    return stored.slice(stored.indexOf(":") + 1).trim();
  }
  return stored;
}

export function maskBankAccount(value: string) {
  const normalized = value.replace(/\s+/g, "");
  if (!normalized) return "";
  if (normalized.length <= 4) return "•".repeat(normalized.length);
  return `${"•".repeat(Math.min(12, Math.max(4, normalized.length - 4)))}${normalized.slice(-4)}`;
}

export async function bankAccountForResponse(value: string, reveal: boolean) {
  const plaintext = await decryptStoredBankAccount(value);
  return reveal ? plaintext : maskBankAccount(plaintext);
}

export async function protectExtractionBankAccount<T extends object>(extraction: T): Promise<T> {
  const record = extraction as Record<string, unknown>;
  if (typeof record.bankAccount !== "string") return { ...record } as T;
  const plaintext = await decryptStoredBankAccount(record.bankAccount);
  return { ...record, bankAccount: await encryptSecret(plaintext) } as T;
}

export async function extractionForResponse<T extends object>(extraction: T, revealBankAccount: boolean): Promise<T> {
  const record = extraction as Record<string, unknown>;
  if (typeof record.bankAccount !== "string") return { ...record } as T;
  return {
    ...record,
    bankAccount: await bankAccountForResponse(record.bankAccount, revealBankAccount),
  } as T;
}

export function maskSecret(hasSecret: boolean) {
  return hasSecret ? "••••••••••••••••" : "";
}

async function encryptionKey() {
  const master = process.env.DATA_ENCRYPTION_KEY?.trim();
  if (!master || master.length < 32) throw new Error("服务端未配置有效的 DATA_ENCRYPTION_KEY，无法安全处理敏感信息");
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(master));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function toBase64(bytes: Uint8Array) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string) {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(value, "base64"));
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
