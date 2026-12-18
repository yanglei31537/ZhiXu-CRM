import type { PostgresDatabase } from "../db/postgres-compat";

export type AiDiagnostic = {
  stage: string; name: string; message: string; stack: string;
  causes: { name: string; message: string; code?: string; stack?: string }[];
  httpStatus?: number; providerBody?: string;
};

/** Never include request bodies/headers. Redact known keys before persisting provider text. */
export function redactAiDiagnostic(text: string, secrets: string[] = []) {
  let value = text;
  for (const secret of [...secrets, process.env.DATA_ENCRYPTION_KEY, process.env.DATABASE_URL, process.env.VISION_API_KEY].filter((item): item is string => Boolean(item)).sort((a, b) => b.length - a.length)) {
    value = value.split(secret).join("[REDACTED]");
  }
  return value
    .replace(/Bearer\s+[^\s"',;]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9._-]+/g, "[REDACTED]")
    .replace(/v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|password|secret|token|authorization|credential)["']?\s*[:=]\s*["']?)[^\s"',}\r\n]+/gi, "$1[REDACTED]")
    .replace(/\b(?:postgres(?:ql)?|https?):\/\/[^\s<>"']+/gi, "[URL REDACTED]")
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, "[EMAIL REDACTED]")
    .replace(/\b1[3-9]\d{9}\b/g, "[PHONE REDACTED]")
    .slice(0, 12000);
}

export class AiModelError extends Error {
  constructor(message: string, readonly diagnostic: Partial<AiDiagnostic>, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause }); this.name = "AiModelError";
  }
}

export function sanitizeAiError(error: unknown, secrets: string[] = [], seen = new Set<unknown>()): Error {
  if (seen.has(error) || seen.size >= 5) return new Error("Further error causes omitted");
  seen.add(error);
  const original = error instanceof Error ? error : new Error(String(error));
  const safe = new Error(redactAiDiagnostic(original.message, secrets));
  safe.name = redactAiDiagnostic(original.name, secrets);
  safe.stack = redactAiDiagnostic(original.stack ?? "", secrets);
  if (original.cause) safe.cause = sanitizeAiError(original.cause, secrets, seen);
  const code = (original as Error & { code?: unknown }).code;
  if (typeof code === "string") Object.assign(safe, { code: redactAiDiagnostic(code, secrets) });
  return safe;
}

export function captureAiDiagnostic(error: unknown, stage: string): AiDiagnostic {
  const err = error instanceof Error ? error : new Error(String(error));
  const extra = err instanceof AiModelError ? err.diagnostic : {};
  const causes: AiDiagnostic["causes"] = [];
  const seen = new Set<unknown>([err]); let cause = err.cause;
  while (cause && !seen.has(cause) && causes.length < 5) {
    seen.add(cause);
    const item = cause instanceof Error ? cause : new Error(String(cause));
    const code = (item as Error & { code?: unknown }).code;
    causes.push({ name: redactAiDiagnostic(item.name), message: redactAiDiagnostic(item.message), stack: redactAiDiagnostic(item.stack ?? ""), ...(typeof code === "string" ? { code: redactAiDiagnostic(code) } : {}) }); cause = item.cause;
  }
  return { stage: extra.stage ?? stage, name: redactAiDiagnostic(err.name), message: redactAiDiagnostic(err.message),
    stack: redactAiDiagnostic(err.stack ?? ""), causes,
    ...(extra.httpStatus ? { httpStatus: extra.httpStatus } : {}),
    ...(extra.providerBody ? { providerBody: redactAiDiagnostic(extra.providerBody) } : {}) };
}

export async function listAiDiagnostics(db: PostgresDatabase, companyId: number, page: number) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='10s'").run();
    const total = await tx.prepare("SELECT count(*)::integer AS count FROM ai_tasks WHERE company_id=? AND (status='failed' OR diagnostic_json IS NOT NULL)").bind(companyId).first<{ count: number }>();
    const rows = await tx.prepare(`SELECT t.id,t.conversation_id,t.module,t.status,t.created_at,t.updated_at,
      u.display_name AS actor,CASE WHEN t.status='completed' AND t.diagnostic_json IS NOT NULL THEN '草稿保存或确认办理失败' ELSE t.result_json->>'text' END AS summary,t.diagnostic_json
      FROM ai_tasks t JOIN users u ON u.id=t.user_id WHERE t.company_id=? AND (t.status='failed' OR t.diagnostic_json IS NOT NULL)
      ORDER BY t.created_at DESC,t.id DESC LIMIT 20 OFFSET ?`).bind(companyId, (page - 1) * 20).all<Record<string, unknown>>();
    return { page, pageSize: 20, total: Number(total?.count ?? 0), tasks: rows.results.map(row => ({
      id: String(row.id), conversationId: String(row.conversation_id), module: String(row.module), actor: String(row.actor),
      createdAt: String(row.created_at), summary: String(row.summary ?? ""),
      diagnostic: row.diagnostic_json as AiDiagnostic | null,
    })) };
  });
}
