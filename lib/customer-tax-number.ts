export const CUSTOMER_TAX_NUMBER_PATTERN = /^[0-9A-Z]{15,20}$/;

export function normalizeCustomerTaxNumber(value: unknown): string | null {
  const normalized = String(value ?? "").trim().toUpperCase();
  return normalized || null;
}

export function isValidCustomerTaxNumber(value: string | null): value is string {
  return value !== null && CUSTOMER_TAX_NUMBER_PATTERN.test(value);
}

export function customerStatusForTaxNumber(currentStatus: unknown, taxNumber: string | null) {
  const status = String(currentStatus ?? "active");
  if (status === "archived") return status;
  return taxNumber ? "active" : "needs_update";
}
