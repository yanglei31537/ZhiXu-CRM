import { createHash } from "node:crypto";

export const PURCHASE_STATUSES = ["draft", "approved", "partial_received", "received", "cancelled", "closed"] as const;

/** Keep decimal input as text: no IEEE-754 arithmetic before PostgreSQL numeric. */
export function purchaseDecimal(value: unknown, label: string, options: { positive?: boolean; rate?: boolean } = {}) {
  const text = typeof value === "number" && Number.isFinite(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(text)) throw new Error(`${label}必须是最多 12 位整数、6 位小数的非负数字`);
  const [integer, fraction = ""] = text.split(".");
  const scaled = BigInt(integer) * BigInt(1_000_000) + BigInt(fraction.padEnd(6, "0"));
  if (options.positive && scaled <= BigInt(0)) throw new Error(`${label}必须大于零`);
  if (options.rate && scaled > BigInt(1_000_000)) throw new Error(`${label}必须在 0 到 1 之间`);
  const normalizedFraction = fraction.replace(/0+$/, "");
  return `${BigInt(integer)}${normalizedFraction ? `.${normalizedFraction}` : ""}`;
}

export function purchaseRequestFingerprint(value: Record<string, unknown>) {
  const canonical = (item: unknown): unknown => Array.isArray(item) ? item.map(canonical)
    : item && typeof item === "object" ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)])) : item;
  const { requestId: _requestId, ...body } = value;
  void _requestId;
  return createHash("sha256").update(JSON.stringify(canonical(body))).digest("hex");
}
