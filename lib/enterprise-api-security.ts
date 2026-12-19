import { AuthError } from "./auth";
import { decryptSecret, encryptSecret } from "./secrets";
import type { PostgresDatabase } from "../db/postgres-compat";

const PROTECTED_JSON_FIELD = "__zhixuProtectedV1";
const MAX_JSON_BYTES = 64 * 1024;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_ITEMS = 500;
const SENSITIVE_KEY = /(?:password|passwd|secret|token|api[_-]?key|credential|authorization|bank[_-]?account|id[_-]?card|\u5bc6\u7801|\u5bc6\u94a5|\u6388\u6743\u7801|\u94f6\u884c\u8d26\u53f7|\u8eab\u4efd\u8bc1)/i;

export function plainObject(value: unknown, label = "\u8bf7\u6c42\u5185\u5bb9"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AuthError(`${label}\u5fc5\u987b\u662f JSON \u5bf9\u8c61`, 400, "invalid_request");
  }
  return value as Record<string, unknown>;
}

export function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]) {
  const allowedKeys = new Set(allowed);
  const unexpected = Object.keys(value).filter(key => !allowedKeys.has(key));
  if (unexpected.length) {
    throw new AuthError(`\u8bf7\u6c42\u5305\u542b\u4e0d\u652f\u6301\u7684\u5b57\u6bb5\uff1a${unexpected.slice(0, 5).join("\u3001")}`, 400, "unexpected_fields");
  }
}

export function positiveInteger(value: unknown, label: string) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_identifier");
  return parsed;
}

export function optionalPositiveInteger(value: unknown, label: string) {
  if (value === undefined || value === null || value === "") return null;
  return positiveInteger(value, label);
}

export function requiredText(value: unknown, label: string, maxLength: number) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > maxLength) {
    throw new AuthError(`${label}\u4e0d\u80fd\u4e3a\u7a7a\u4e14\u4e0d\u80fd\u8d85\u8fc7 ${maxLength} \u4e2a\u5b57\u7b26`, 400, "invalid_text");
  }
  return text;
}

export function optionalText(value: unknown, label: string, maxLength: number) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.trim().length > maxLength) {
    throw new AuthError(`${label}\u4e0d\u80fd\u8d85\u8fc7 ${maxLength} \u4e2a\u5b57\u7b26`, 400, "invalid_text");
  }
  return value.trim();
}

export function enumValue<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_enum");
  return value as T;
}

export function boundedStringArray(value: unknown, label: string, limit = 30, itemLength = 120) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > limit) {
    throw new AuthError(`${label}\u5fc5\u987b\u662f\u4e0d\u8d85\u8fc7 ${limit} \u9879\u7684\u6570\u7ec4`, 400, "invalid_string_array");
  }
  return [...new Set(value.map((item, index) => {
    if (typeof item !== "string" || !item.trim() || item.trim().length > itemLength) {
      throw new AuthError(`${label}\u7b2c ${index + 1} \u9879\u65e0\u6548`, 400, "invalid_string_array");
    }
    return item.trim();
  }))];
}

export function jsonRecord(value: unknown, label: string) {
  if (value === undefined || value === null) return {};
  const record = plainObject(value, label);
  validateJson(record, label);
  return record;
}

export function jsonValue(value: unknown, label: string) {
  if (value === undefined || value === null) return null;
  validateJson(value, label);
  return value;
}

export async function protectJsonRecord(value: unknown, label = "\u81ea\u5b9a\u4e49\u5b57\u6bb5") {
  const record = jsonRecord(value, label);
  if (!Object.keys(record).length) return JSON.stringify({});
  return JSON.stringify({ [PROTECTED_JSON_FIELD]: await encryptSecret(JSON.stringify(record)) });
}

export async function protectDefinedCustomValues(
  db: PostgresDatabase,
  companyId: number,
  entityType: string,
  value: unknown,
  preservedValues?: unknown,
) {
  const submittedRecord = jsonRecord(value, "\u81ea\u5b9a\u4e49\u5b57\u6bb5");
  const preservedRecord = preservedValues == null ? {} : jsonRecord(preservedValues, "\u5df2\u4fdd\u5b58\u7684\u81ea\u5b9a\u4e49\u5b57\u6bb5");
  const record = { ...preservedRecord, ...submittedRecord };
  const result = await db.prepare(`SELECT field_key,label,data_type,required,options_json,validation_json
    FROM custom_field_definitions WHERE company_id=? AND entity_type=? AND status='active'
    ORDER BY sort_order,id FOR SHARE`).bind(companyId, entityType).all<Record<string, unknown>>();
  return protectLoadedCustomValues(submittedRecord, record, result.results);
}

// Bulk forms lock the catalogue once, then validate each line against the same version.
export async function protectLoadedCustomValues(submittedRecord: Record<string,unknown>, record: Record<string,unknown>, rows: Record<string, unknown>[]) {
  const definitions = new Map(rows.map(row => [String(row.field_key), row]));
  // Existing values whose definitions were archived remain encrypted in the row so
  // that an archived column can be restored without losing its historical data.
  // Only newly submitted keys must still resolve to an active definition.
  const unknownKeys = Object.keys(submittedRecord).filter(key => !definitions.has(key));
  if (unknownKeys.length) {
    throw new AuthError(`\u81ea\u5b9a\u4e49\u5b57\u6bb5\u672a\u5b9a\u4e49\u6216\u5df2\u5f52\u6863\uff1a${unknownKeys.slice(0, 5).join("\u3001")}`, 400, "unknown_custom_fields");
  }
  for (const row of rows) {
    const key = String(row.field_key);
    const customValue = record[key];
    const present = Object.hasOwn(record, key) && customValue !== null && customValue !== ""
      && !(typeof customValue === "string" && !customValue.trim())
      && !(Array.isArray(customValue) && customValue.length === 0);
    if (Number(row.required) === 1 && !present) {
      throw new AuthError(`\u81ea\u5b9a\u4e49\u5b57\u6bb5\u201c${String(row.label)}\u201d\u4e0d\u80fd\u4e3a\u7a7a`, 400, "required_custom_field_missing");
    }
    if (present) validateCustomFieldValue(record[key], row);
  }
  if (!Object.keys(record).length) return JSON.stringify({});
  return JSON.stringify({ [PROTECTED_JSON_FIELD]: await encryptSecret(JSON.stringify(record)) });
}

export async function jsonRecordForResponse(value: unknown): Promise<Record<string, unknown>> {
  return readJsonRecord(value, decryptSecret);
}

export async function readJsonRecord(value: unknown, decrypt: typeof decryptSecret): Promise<Record<string, unknown>> {
  const parsed = parseStoredJson(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const protectedValue = record[PROTECTED_JSON_FIELD];
  if (typeof protectedValue !== "string" || Object.keys(record).length !== 1) {
    return redactSensitiveJson(record) as Record<string, unknown>;
  }
  const decrypted = JSON.parse(await decrypt(protectedValue)) as unknown;
  return jsonRecord(decrypted, "\u5df2\u5b58\u50a8\u7684\u81ea\u5b9a\u4e49\u5b57\u6bb5");
}

export function assertReportableField(fieldKey:string, label:string) {
  if (SENSITIVE_KEY.test(fieldKey) || SENSITIVE_KEY.test(label))
    throw new AuthError("受保护的敏感字段不能用作销售统计或挂账条件，请选择仅记录。",400,"protected_field_rule");
}

export function safeAuditJson(value: unknown) {
  const serialized = JSON.stringify(redactSensitiveJson(value));
  if (Buffer.byteLength(serialized, "utf8") <= 24 * 1024) return serialized;
  return JSON.stringify({ redacted: true, reason: "audit_detail_too_large" });
}

export function safeJsonForResponse(value: unknown) {
  return redactSensitiveJson(parseStoredJson(value));
}

export function noStore(response: Response) {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function validateJson(value: unknown, label: string, depth = 0, state = { items: 0 }) {
  if (depth > MAX_JSON_DEPTH) throw new AuthError(`${label}\u5d4c\u5957\u5c42\u7ea7\u8fc7\u591a`, 400, "json_too_deep");
  state.items += 1;
  if (state.items > MAX_JSON_ITEMS) throw new AuthError(`${label}\u5185\u5bb9\u8fc7\u591a`, 400, "json_too_large");
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    if (typeof value === "string" && value.length > 10_000) throw new AuthError(`${label}\u5b57\u7b26\u4e32\u8fc7\u957f`, 400, "json_too_large");
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new AuthError(`${label}\u5305\u542b\u65e0\u6548\u6570\u5b57`, 400, "invalid_json_number");
  } else if (Array.isArray(value)) {
    for (const item of value) validateJson(item, label, depth + 1, state);
  } else if (typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (!key || key.length > 100 || key === PROTECTED_JSON_FIELD) throw new AuthError(`${label}\u5305\u542b\u65e0\u6548\u5b57\u6bb5\u540d`, 400, "invalid_json_key");
      validateJson(item, label, depth + 1, state);
    }
  } else {
    throw new AuthError(`${label}\u53ea\u80fd\u5305\u542b JSON \u6570\u636e`, 400, "invalid_json_value");
  }
  if (depth === 0 && Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_JSON_BYTES) {
    throw new AuthError(`${label}\u4e0d\u80fd\u8d85\u8fc7 64 KiB`, 400, "json_too_large");
  }
}

function validateCustomFieldValue(value: unknown, definition: Record<string, unknown>) {
  const label = String(definition.label);
  const dataType = String(definition.data_type);
  const optionsValue = parseStoredJson(definition.options_json);
  const options = Array.isArray(optionsValue) ? optionsValue.filter(item => typeof item === "string") as string[] : [];
  const validationValue = parseStoredJson(definition.validation_json);
  const validation = validationValue && typeof validationValue === "object" && !Array.isArray(validationValue)
    ? validationValue as Record<string, unknown> : {};
  if (dataType === "text") {
    if (typeof value !== "string") throw customTypeError(label, "\u6587\u672c");
    const minLength = boundedRule(validation.minLength, 0, 10_000);
    const maxLength = boundedRule(validation.maxLength, minLength ?? 0, 10_000);
    if ((minLength != null && value.length < minLength) || (maxLength != null && value.length > maxLength)) {
      throw new AuthError(`\u81ea\u5b9a\u4e49\u5b57\u6bb5\u201c${label}\u201d\u957f\u5ea6\u4e0d\u7b26\u5408\u89c4\u5219`, 400, "custom_field_validation_failed");
    }
    return;
  }
  if (dataType === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) throw customTypeError(label, "\u6570\u5b57");
    const min = finiteRule(validation.min);
    const max = finiteRule(validation.max);
    if ((min != null && value < min) || (max != null && value > max)) throw new AuthError(`\u81ea\u5b9a\u4e49\u5b57\u6bb5\u201c${label}\u201d\u8d85\u51fa\u6570\u503c\u8303\u56f4`, 400, "custom_field_validation_failed");
    return;
  }
  if (dataType === "boolean") {
    if (typeof value !== "boolean") throw customTypeError(label, "\u5e03\u5c14\u503c");
    return;
  }
  if (dataType === "date") {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) throw customTypeError(label, "YYYY-MM-DD \u65e5\u671f");
    return;
  }
  if (dataType === "datetime") {
    if (typeof value !== "string" || value.length > 40 || Number.isNaN(Date.parse(value))) throw customTypeError(label, "ISO \u65e5\u671f\u65f6\u95f4");
    return;
  }
  if (dataType === "select") {
    if (typeof value !== "string" || !options.includes(value)) throw new AuthError(`\u81ea\u5b9a\u4e49\u5b57\u6bb5\u201c${label}\u201d\u5fc5\u987b\u4ece\u9009\u9879\u4e2d\u9009\u62e9`, 400, "custom_field_option_invalid");
    return;
  }
  if (dataType === "multi_select") {
    if (!Array.isArray(value) || value.length > 100 || value.some(item => typeof item !== "string" || !options.includes(item))) {
      throw new AuthError(`\u81ea\u5b9a\u4e49\u5b57\u6bb5\u201c${label}\u201d\u5305\u542b\u65e0\u6548\u591a\u9009\u9879`, 400, "custom_field_option_invalid");
    }
    return;
  }
  throw new AuthError(`\u81ea\u5b9a\u4e49\u5b57\u6bb5\u201c${label}\u201d\u7684\u6570\u636e\u7c7b\u578b\u65e0\u6548`, 500, "custom_field_definition_invalid");
}

function customTypeError(label: string, expected: string) {
  return new AuthError(`\u81ea\u5b9a\u4e49\u5b57\u6bb5\u201c${label}\u201d\u5fc5\u987b\u662f${expected}`, 400, "custom_field_type_invalid");
}

function boundedRule(value: unknown, min: number, max: number) {
  if (value === undefined || value === null) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

function finiteRule(value: unknown) {
  if (value === undefined || value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseStoredJson(value: unknown) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as unknown; } catch { return {}; }
}

function redactSensitiveJson(value: unknown, key = "", depth = 0): unknown {
  if (SENSITIVE_KEY.test(key)) return "[PROTECTED]";
  if (depth > MAX_JSON_DEPTH) return "[TRUNCATED]";
  if (Array.isArray(value)) return value.slice(0, 100).map(item => redactSensitiveJson(item, key, depth + 1));
  if (!value || typeof value !== "object") return typeof value === "string" && value.length > 500 ? `${value.slice(0, 500)}\u2026` : value;
  const result: Record<string, unknown> = {};
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
    if (childKey === "customValues" || childKey === "custom_values") {
      result[childKey] = childValue && typeof childValue === "object" && !Array.isArray(childValue)
        ? { protected: true, fieldKeys: Object.keys(childValue as Record<string, unknown>).slice(0, 100) }
        : { protected: true };
      continue;
    }
    result[childKey] = redactSensitiveJson(childValue, childKey, depth + 1);
  }
  return result;
}
