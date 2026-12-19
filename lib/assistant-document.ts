// Shared by the file picker and API. Parse first, then send only the validated tree.
export const MAX_DOCUMENT_BYTES = 64 * 1024;
export const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
export const IMAGE_MIMES = ["image/jpeg", "image/png", "image/webp"];
export class DocumentInputError extends Error {}
const unsafeKey = /password|passwd|secret|token|api[_ -]?key|access[_ -]?key|private[_ -]?key|authorization|credential|cookie|密码|密钥|口令|授权码/i;
const secretValue = /\b(?:sk-[a-z0-9_.-]{10,}|bearer\s+\S+|(?:postgres(?:ql)?|https?):\/\/[^\s/:@]+:[^\s/@]+@)|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const refuse = () => new DocumentInputError("发现疑似凭据或服务配置，已拦截。请移除敏感信息。服务配置请在「系统设置 → AI 服务 → 添加 AI 服务」中导入。");

export function validateQuestion(text: string) {
  if (secretValue.test(text)) throw refuse();
}

export function parseAssistantDocument(text: string, maxBytes = MAX_DOCUMENT_BYTES, maxItems = 5000): unknown {
  if (new TextEncoder().encode(text).length > maxBytes) throw new DocumentInputError("业务 JSON 不得超过 " + Math.floor(maxBytes / 1024) + " KB。");
  let tree: unknown;
  try { tree = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { throw new DocumentInputError("请选择有效的 UTF-8 JSON 文件。"); }
  if (!tree || typeof tree !== "object") throw new DocumentInputError("业务 JSON 应为对象或数组。");
  let count = 0;
  function check(value: unknown, depth: number) {
    if (depth > 12 || ++count > maxItems) throw new DocumentInputError("JSON 层级过深或条目过多，请缩小范围。");
    if (typeof value === "number" && !Number.isFinite(value)) throw new DocumentInputError("JSON 含无效数值。");
    if (typeof value === "string") validateQuestion(value);
    if (!value || typeof value !== "object") return;
    if (("baseUrl" in value || "base_url" in value) && ("model" in value || "provider" in value)) throw refuse();
    for (const [key, child] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) throw new DocumentInputError("JSON 字段不受支持。");
      if (unsafeKey.test(key) || secretValue.test(key)) throw refuse();
      check(child, depth + 1);
    }
  }
  check(tree, 0);
  return tree;
}
