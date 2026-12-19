import type { PostgresDatabase } from "../db/postgres-compat";

export type AiServiceRole = "default" | "intake" | "assistant";
export type AiRouting = {
  defaultId: number | null;
  intakeId: number | null;
  assistantId: number | null;
  revision: number;
};

export type AiServiceRow = {
  id: number;
  company_id: number;
  name: string;
  provider: string;
  protocol: "openai_compatible" | "multipart_json";
  model: string;
  base_url: string;
  api_key_encrypted: string;
  timeout_seconds: number;
  max_retries: number;
};

export async function readAiRoutes(db: PostgresDatabase, companyId: number): Promise<AiRouting> {
  const row = await db.prepare(`SELECT default_id, intake_id, assistant_id, revision
    FROM ai_service_routes WHERE company_id=?`).bind(companyId)
    .first<{ default_id: number | null; intake_id: number | null; assistant_id: number | null; revision: number }>();
  return {
    defaultId: row?.default_id ?? null, intakeId: row?.intake_id ?? null,
    assistantId: row?.assistant_id ?? null, revision: row?.revision ?? 0,
  };
}

// Choose a target before checking availability. An unavailable override must never
// send company data or credentials to a different provider.
export async function resolveAiService(db: PostgresDatabase, companyId: number, role: AiServiceRole): Promise<AiServiceRow | null> {
  if (!Number.isSafeInteger(companyId) || companyId <= 0 || !["default", "assistant", "intake"].includes(role)) return null;
  const config = await db.prepare(`SELECT c.id,c.company_id,c.name,c.provider,c.protocol,c.model,c.base_url,
      c.api_key_encrypted,c.timeout_seconds,c.max_retries
    FROM ai_service_routes r
    JOIN service_configs c ON c.company_id=r.company_id AND c.id=CASE ?
      WHEN 'assistant' THEN COALESCE(r.assistant_id,r.default_id)
      WHEN 'intake' THEN COALESCE(r.intake_id,r.default_id)
      ELSE r.default_id END
    WHERE r.company_id=? AND c.service_type='vision_ai'
      AND c.enabled=1 AND c.status='active' AND c.last_test_status='success'`)
    .bind(role, companyId).first<AiServiceRow>();
  if (!config || config.company_id !== companyId) return null;
  if (config.protocol === "multipart_json") return role === "intake" ? config : null;
  return config.protocol === "openai_compatible" && config.model?.trim() ? config : null;
}

export function isAiRouting(value: unknown): value is AiRouting {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { defaultId, intakeId, assistantId, revision } = value as Partial<AiRouting>;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0
    && [defaultId, intakeId, assistantId].every(id => id === null || (typeof id === "number" && Number.isSafeInteger(id) && id > 0 && id <= 2147483647));
}
