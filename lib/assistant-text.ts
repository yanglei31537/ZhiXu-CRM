import { randomUUID } from "node:crypto";
import PostalMime from "postal-mime";
import { DocumentInputError, parseAssistantDocument } from "./assistant-document";

const MAX_BYTES = 512 * 1024;
const MAX_CHARS = 80_000;
const binary = () => new DocumentInputError("文件内容不是可读文本，请检查文件类型或另存为 UTF-8。");
const tooLong = () => new DocumentInputError("提取的正文超过 80,000 字符，请拆分后再上传。");
const unsafe = () => new DocumentInputError("文件含疑似凭据或 AI 服务配置，请先脱敏。服务配置请在「系统设置 → AI 服务」中导入。");

const secretField = "(?:passw(?:or)?d|pwd|secret|token|api[_ -]?key|access[_ -]?key(?:[_ -]?id)?|private[_ -]?key|authorization|credential|cookie|密码|密钥|口令|授权码)";
const namedSecret = new RegExp(secretField + '["\\x27]?\\s*[=:\\t>]', "i");
const secretColumn = new RegExp('(?:^|[,\\t]) *["\\x27]?[a-z0-9_-]{0,48}' + secretField + '["\\x27]? *(?=[,\\t]|$)', "im");
const rawSecret = /\b(?:sk-[a-z0-9._-]{10,}|bearer\s+\S+|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|(?:AKIA|ASIA|LTAI)[a-z0-9]{16,}|eyJ[\w-]{8,}\.[\w-]{6,}\.[\w-]+)|-----BEGIN [A-Z ]*PRIVATE KEY-----|[a-z][\w+.-]{0,24}:\/\/[^\s/:@]+:[^\s/@]+@/i;
const serviceUrlField = /\bbase[_ -]?url["']?\s*[=:：,，\t]/i;
const serviceModelField = /\b(?:provider|model)["']?\s*[=:：,，\t]/i;

function inspectContent(text: string) {
  // Permit normal line breaks and tables, block C0/C1 and hidden formatting overrides.
  if (/[\p{Cc}\p{Cf}\p{Cs}\ufffd]/u.test(text.replace(/[\r\n\t]/g, ""))) throw binary();
  const scan = text.normalize("NFKC");
  if (namedSecret.test(scan) || secretColumn.test(scan) || rawSecret.test(scan) ||
      (serviceUrlField.test(scan) && serviceModelField.test(scan))) throw unsafe();
}

export function validateAttachmentText(text: string): void {
  if (text.length > MAX_CHARS) throw tooLong();
  if (!text.trim()) throw new DocumentInputError("未提取到可读正文，请检查文件内容。");
  inspectContent(text);
}

function decodeText(bytes: Buffer) {
  const prefix = bytes.subarray(0, 4).toString("hex");
  if (prefix === "fffe0000" || prefix === "0000feff") throw binary();
  const encoding = prefix.startsWith("fffe") ? "utf-16le" : prefix.startsWith("feff") ? "utf-16be" : "utf-8";
  const decode = (charset: string) => new TextDecoder(charset, { fatal: true }).decode(bytes);
  try { return decode(encoding); } catch {
    if (encoding !== "utf-8" || prefix.startsWith("efbbbf")) throw binary();
    // GB18030 also covers commonly exported Chinese GBK / GB2312 tables.
    let text: string;
    try { text = decode("gb18030"); } catch { throw binary(); }
    if (!/\p{Script=Han}/u.test(text)) throw binary();
    return text;
  }
}

function validateJson(text: string) {
  // Validate decoded values as well as the original text to catch escaped
  // characters. Send the original numeric spelling, including long order IDs.
  const tree = parseAssistantDocument(text, MAX_BYTES, 20_000);
  function visit(value: unknown) {
    if (typeof value === "string") inspectContent(value);
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      inspectContent(key);
      visit(item);
    }
  }
  visit(tree);
}

const mailLimits = { maxHeadersSize: 64 * 1024, maxNestingDepth: 12, maxPartCount: 100, forceRfc822Attachments: true };
const invalidMail = () => new DocumentInputError("无法安全提取这封邮件的正文，请另存为纯文本后上传。");

function checkMailParts(bytes: Buffer) {
  // A named inline text part could be a file. PostalMime normally includes
  // such parts in the message body, so reject ambiguous messages up front.
  const raw = bytes.toString("latin1").replace(/\r?\n[ \t]+/g, " ");
  const headerEnd = raw.search(/\r?\n\r?\n/);
  if (headerEnd < 0 || !/^(?:from|subject|date|message-id|content-type|mime-version):/im.test(raw.slice(0, headerEnd))) throw invalidMail();
  let type = "", disposition = "";
  for (const line of raw.split(/\r?\n/)) {
    if (/^content-type:/i.test(line)) type = line;
    if (/^content-disposition:/i.test(line)) disposition = line;
    if (line) continue;
    const attached = /^content-disposition:\s*attachment\b/i.test(disposition);
    if (attached && /:\s*multipart\//i.test(type)) throw invalidMail();
    if (!attached && (!type || /:\s*text\/(?:plain|html)\b/i.test(type)) &&
        /;\s*(?:file)?name(?:\*[\d*]*)?\s*=/i.test(type + disposition)) throw invalidMail();
    type = disposition = "";
  }
}

async function extractMail(bytes: Buffer) {
  try {
    checkMailParts(bytes);
    const mail = await PostalMime.parse(bytes, mailLimits);
    let body = mail.text?.trim();
    if (!body && mail.html) {
      // Use the same offline HTML-to-text path as inbound-imap. Never render HTML.
      const boundary = randomUUID();
      const fallback = await PostalMime.parse([
        'Content-Type: multipart/mixed; boundary="' + boundary + '"', "",
        "--" + boundary, "Content-Type: text/plain", "", " ",
        "--" + boundary, "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "",
        Buffer.from(mail.html).toString("base64"), "--" + boundary + "--", "",
      ].join("\r\n"), mailLimits);
      body = fallback.text?.trim();
    }
    if (!body) throw invalidMail();
    const subject = mail.subject ? "主题：" + mail.subject + "\n" : "";
    const note = mail.attachments.length ? "\n[邮件内的附件和内嵌文件未解析]" : "";
    return subject + body + note;
  } catch { throw invalidMail(); }
}

export async function extractTextAttachment(bytes: Buffer, extension: string): Promise<string> {
  if (!bytes.byteLength) throw binary();
  if (bytes.byteLength > MAX_BYTES) throw new DocumentInputError("单个文本文件不能超过 512 KB。");
  const head = bytes.subarray(0, 16).toString("hex");
  if (/^(?:255044462d|504b(?:0304|0506|0708)|89504e47|ffd8ff|47494638|52494646|d0cf11e0|7f454c46|1f8b|377abcaf|52617221|4d5a90)/.test(head)) throw binary();
  const isMail = extension === "eml";
  const text = (isMail ? await extractMail(bytes) : decodeText(bytes)).replace(/\r\n?/g, "\n");
  validateAttachmentText(text);
  if (extension === "json" || extension === "ipynb") validateJson(text);
  if (extension === "jsonl" || extension === "ndjson") {
    let count = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      if (++count > 5000) throw new DocumentInputError("逐行 JSON 超过 5,000 条，请拆分后上传。");
      validateJson(line);
    }
  }
  return text;
}
