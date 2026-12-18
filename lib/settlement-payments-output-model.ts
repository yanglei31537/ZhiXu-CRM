import type { SettlementPaymentFilters } from "./settlement-payments-types";
export const SETTLEMENT_PAYMENT_OUTPUT_LIMITS = { rows: 20_000, bytes: 8 * 1024 * 1024 } as const;
/** Stable explicit filter identity; never includes the current result page or hidden arbitrary properties. */
export function settlementPaymentFilterKey(filters: SettlementPaymentFilters): string {
  return JSON.stringify({ q: (filters.q || "").trim(), dateFrom: filters.dateFrom || "", dateTo: filters.dateTo || "",
    direction: filters.direction || "", cashDirection: filters.cashDirection || "", eventType: filters.eventType || "", status: filters.status || "",
    accountId: filters.accountId ?? null, billId: filters.billId ?? null, sourceType: filters.sourceType || "", sourceId: filters.sourceId ?? null });
}
export function settlementPaymentOutputUrl(companyId: number, filters: SettlementPaymentFilters): string {
  const params = new URLSearchParams({ companyId: String(companyId) });
  const normalized = JSON.parse(settlementPaymentFilterKey(filters)) as Record<string, string | number | null>;
  for (const [key, value] of Object.entries(normalized)) if (value != null && value !== "") params.set(key, String(value));
  return `/api/settlement-payments/output?${params}`;
}
