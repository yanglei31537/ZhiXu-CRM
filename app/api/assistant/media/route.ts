import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { auditAi } from "../../../../lib/ai-audit";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { assertOnlyKeys, noStore, plainObject, positiveInteger, requiredText } from "../../../../lib/enterprise-api-security";
import { answerMediaQuestion, AssistantServiceChanged } from "../../../../lib/ai-assistant-model";
import { DocumentInputError, IMAGE_MIMES, MAX_MEDIA_BYTES, parseAssistantDocument, validateQuestion } from "../../../../lib/assistant-document";
import { readChatAttachments, readMediaHistory } from "../../../../lib/assistant-attachment-reader";
import { ImageInputError, normalizeImage } from "../../../../lib/safe-image";

export const runtime = "nodejs";
const active = new Set<number>();
const recent = new Map<number, number[]>();
const fail = (error: string, status: number) => noStore(Response.json({error}, {status}));

function acquire(id: number) {
  const now = Date.now();
  for (const [key, times] of recent) if (times[times.length - 1] <= now - 60000) recent.delete(key);
  const times = (recent.get(id) ?? []).filter(time => time > now - 60000);
  if (active.has(id) || active.size >= 4 || times.length >= 12) return false;
  active.add(id);
  recent.set(id, [...times, now]);
  return true;
}

export async function POST(request: Request) {
  let lock: number | undefined;
  let actor: { companyId: number; userId: number } | undefined;
  let fileCount = 0, status: "failed" | "denied" | "completed" = "failed";
  try {
    requireMutationOrigin(request);
    const companyId = positiveInteger(new URL(request.url).searchParams.get("companyId"), "公司");
    const {user} = await requireCompanyPermission(request, companyId, "company.read");
    actor = { companyId, userId: user.id };
    if (user.mustChangePassword || request.headers.get("x-zhixu-account") !== String(user.id)) {
      status = "denied";
      return fail("登录信息已变化，请重新登录。", 403);
    }
    if (!acquire(user.id)) return fail("请求过于频繁，请稍后再试。", 429);
    lock = user.id;
    const body = plainObject(await readBoundedJsonRequest(request, 28 * 1024 * 1024));
    fileCount = body.attachment != null ? 1 : Array.isArray(body.attachments) ? body.attachments.length : 0;
    assertOnlyKeys(body, ["question", "target", "attachment", "attachments", "history"]);
    const question = requiredText(body.question, "问题", 4000);
    validateQuestion(question);
    const target = requiredText(body.target, "助手服务", 64);
    if (body.attachment != null && body.attachments != null) return fail("请使用一种附件上传方式。", 400);
    const history = readMediaHistory(body.history);
    const documents = await readChatAttachments(body.attachments, request.signal);
    // Preserve the single-image and JSON API used by earlier desktop clients.
    let image: Buffer | undefined, json: unknown;
    if (body.attachment != null) {
      const file = plainObject(body.attachment);
      assertOnlyKeys(file, ["mime","data"]);
      if (typeof file.mime !== "string" || typeof file.data !== "string" || !file.data) return fail("文件内容无效。", 400);
      if (file.mime === "application/json") json = parseAssistantDocument(file.data);
      else {
        if (!IMAGE_MIMES.includes(file.mime)) return fail("仅支持 JPG、PNG、WebP 或业务 JSON。", 415);
        if (file.data.length > 4 * Math.ceil(MAX_MEDIA_BYTES / 3)) return fail("图片不得超过 8 MB。", 413);
        const decoded = Buffer.from(file.data, "base64");
        if (decoded.toString("base64") !== file.data) return fail("图片编码无效。", 400);
        image = await normalizeImage(decoded, file.mime, "assistant");
      }
    }
    const current = await requireCompanyPermission(request, companyId, "company.read");
    if (current.user.id !== user.id || request.signal.aborted) {
      status = "denied";
      return fail("当前请求已取消。", 403);
    }
    const db = await ensureDatabase();
    try {
      const answer = await answerMediaQuestion(db, companyId, { question, target, image, json, documents, history, signal:request.signal });
      status = "completed";
      return noStore(Response.json({ answer }));
    } catch (error) {
      if (error instanceof AssistantServiceChanged) return fail(error.message, 409);
      if (documents?.some(file => file.kind === "pdf")) return fail("PDF 解析失败，请检查助手模型是否支持 PDF，或拆成较小文档重试。", 502);
      return fail(image || documents?.some(file => file.kind === "image") ? "图片问答失败，请检查助手模型是否支持图片及服务连接。" : "问答失败，请检查 AI 服务连接或稍后再试。", 502);
    }
  } catch (error) {
    if (error instanceof ImageInputError) return fail(error.message, error.status);
    if (error instanceof DocumentInputError) return fail(error.message, 400);
    if (error instanceof AuthError) {
      if (error.status === 401 || error.status === 403) status = "denied";
      return noStore(jsonError(error));
    }
    return fail("暂时无法处理问答请求。", 500);
  } finally {
    if (lock !== undefined) active.delete(lock);
    await auditAi(actor, fileCount ? "ai_file_chat" : "ai_chat", status, { fileCount: fileCount || undefined });
  }
}
