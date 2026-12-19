import { DocumentInputError, validateQuestion } from "./assistant-document";

export const MAX_FILES = 6;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export type ChatAttachment = { name: string; data: string };
export const IMAGE_TYPES = new Map([["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["png", "image/png"], ["webp", "image/webp"]]);
export const OFFICE_TYPES = new Set(["docx", "xlsx", "pptx", "odt", "ods", "odp"]);
const textTypes = new Set((
  "txt text md markdown mdx rst csv tsv log json jsonl ndjson xml yaml yml eml html htm css scss less sass " +
  "js jsx ts tsx mjs cjs py java kt kts swift dart cpp cc h hpp c cs go rs rb lua scala r sql vue php sh ps1 toml ini " +
  "srt vtt tex diff patch graphql proto properties ipynb"
).split(" "));
export const FILE_ACCEPT = [...IMAGE_TYPES.keys(), "pdf", ...OFFICE_TYPES, ...textTypes].map(x => "." + x).join(",");
export const ATTACHMENT_HINT = "每次最多 6 个，共 20 MB。PDF（含扫描件）每个 12 MB，JPG、PNG、WebP、Word、Excel、PowerPoint、OpenDocument 每个 8 MB，文本、表格、邮件和代码每个 512 KB。PDF 原文件交给模型，办公文档只提取文字和表格。";
export function attachmentExtension(name: string): string {
  if (!name || name.length > 180 || name === "." || /[\\/:*?"<>|\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name))
    throw new DocumentInputError("请使用简短的文件名，不要包含路径或控制字符。");
  validateQuestion(name);
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? "";
  if (["xls","doc","ppt","docm","xlsm","pptm","xlsb"].includes(ext))
    throw new DocumentInputError("请将旧版或含宏的 Office 文件另存为 DOCX、XLSX、PPTX 或 PDF。");
  if (!IMAGE_TYPES.has(ext) && ext !== "pdf" && !OFFICE_TYPES.has(ext) && !textTypes.has(ext))
    throw new DocumentInputError("暂不支持该文件类型，请转换成 PDF、文档、图片或纯文本。");
  return ext;
}
export function validateFileSelection(name: string, size: number): void {
  const ext = attachmentExtension(name);
  if (!Number.isSafeInteger(size) || size < 1) throw new DocumentInputError("不能上传空文件。");
  if (size > (ext === "pdf" ? 12 : textTypes.has(ext) ? 0.5 : 8) * 1024 * 1024)
    throw new DocumentInputError(ext === "pdf" ? "单个 PDF 不能超过 12 MB。" : textTypes.has(ext) ? "文本文件不能超过 512 KB。" : "单个图片或办公文档不能超过 8 MB。");
}
