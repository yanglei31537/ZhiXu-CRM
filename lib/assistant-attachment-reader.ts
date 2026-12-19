import { DocumentInputError, validateQuestion } from "./assistant-document";
import { attachmentExtension, IMAGE_TYPES, OFFICE_TYPES, MAX_FILES, MAX_TOTAL_BYTES, validateFileSelection } from "./assistant-attachments";
import { normalizeImage } from "./safe-image";
import { extractOfficeText } from "./assistant-office";
import { extractTextAttachment, validateAttachmentText } from "./assistant-text";

export type MediaTurn = { question: string; answer: string };
export type PreparedDocument = { name: string } & (
  { kind: "image" | "pdf"; bytes: Buffer } |
  { kind: "text"; text: string }
);

const invalid = (message: string) => new DocumentInputError(message);
function pair(value: unknown, first: string, second: string): [string, string] {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2)
    throw invalid("文件或对话记录格式不正确。");
  const row = value as Record<string, unknown>;
  const a = row[first], b = row[second];
  if (typeof a !== "string" || !a.trim() || typeof b !== "string" || !b.trim())
    throw invalid("文件或对话记录缺少内容。");
  return [a, b];
}

export function readMediaHistory(history: unknown): MediaTurn[] | undefined {
  if (history === undefined) return;
  if (!Array.isArray(history) || history.length > 3) throw invalid("最多附带最近 3 轮对话。");
  return history.map(item => {
    const [question, answer] = pair(item, "question", "answer");
    if (question.length > 4000 || answer.length > 8000) throw invalid("对话内容过长，请新建聊天。");
    validateQuestion(question);
    validateQuestion(answer);
    return { question, answer };
  });
}

// The PDF is sent inline, never opened by our desktop or turned into a URL.
// Reject encrypted, embedded or active content that can be identified in the container.
function checkPdf(bytes: Buffer) {
  const pdf = bytes.toString("latin1");
  if (!/^%PDF-(?:1\.[0-7]|2\.0)(?:\s|%)/.test(pdf) || !/%%EOF\s*$/.test(pdf.slice(-1024)) ||
    !/startxref\s+\d+\s+%%EOF\s*$/.test(pdf.slice(-1024)) || !/(?:^|[\s])\d{1,10}\s{1,12}\d{1,6}\s{1,12}obj\b/.test(pdf))
    throw invalid("PDF 已损坏或格式不正确，请重新导出。");
  if (/\/(?:Encrypt|EmbeddedFiles?|JavaScript|JS|Launch|RichMedia|XFA)(?=[\s/<>\[\]()])/i.test(pdf))
    throw invalid("请先导出不含密码、脚本和嵌入附件的普通 PDF。");
  const page = /\/Type\s*\/Page\b/g;
  let count = 0;
  while (page.test(pdf)) if (++count > 256) throw invalid("PDF 超过 256 页，请拆分后再发送。");
  validateQuestion(pdf);
}

export async function readChatAttachments(input: unknown, signal?: AbortSignal): Promise<PreparedDocument[] | undefined> {
  if (input === undefined) return;
  if (!Array.isArray(input) || input.length > MAX_FILES) throw invalid("每次最多发送 6 个文件。");
  let size = 0;
  const files = input.map(item => {
    const [name, data] = pair(item, "name", "data");
    const ext = attachmentExtension(name);
    if (data.length % 4 !== 0 || data.length > Math.ceil(MAX_TOTAL_BYTES / 3) * 4)
      throw invalid("文件编码或大小不正确。");
    const length = data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
    validateFileSelection(name, length);
    size += length;
    if (size > MAX_TOTAL_BYTES) throw invalid("文件总大小超过 20 MB，请分批发送。");
    return {name, data, ext};
  });
  const documents: PreparedDocument[] = [];
  let textLength = 0, binarySize = 0;
  for (const {name, data, ext} of files) {
    if (signal?.aborted) throw invalid("已停止发送。");
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data) throw invalid("文件编码不正确，请重新选择。");
    const mime = IMAGE_TYPES.get(ext);
    if (mime) {
      const jpeg = await normalizeImage(bytes, mime, "assistant");
      binarySize += jpeg.length;
      documents.push({name, kind:"image", bytes:jpeg});
    } else if (ext === "pdf") {
      checkPdf(bytes);
      binarySize += bytes.length;
      documents.push({name, kind:"pdf", bytes});
    } else {
      const text = OFFICE_TYPES.has(ext) ? await extractOfficeText(bytes, ext) : await extractTextAttachment(bytes, ext);
      if (!text.trim()) throw invalid("未能提取正文，请转成 PDF 或图片再发送。");
      textLength += text.length;
      if (textLength > 100000) throw invalid("文件正文合计超过 10 万字符，请拆分后再发送。");
      validateAttachmentText(text);
      documents.push({name, kind:"text", text});
    }
    if (binarySize > MAX_TOTAL_BYTES) throw invalid("图片转换后体积过大，请拆分后再发送。");
  }
  return documents;
}
