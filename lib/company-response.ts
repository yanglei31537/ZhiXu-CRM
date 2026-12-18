import { bankAccountForResponse } from "./secrets";

export async function mapCompany(row: Record<string, unknown>, revealBankAccount = false, includeBanking = true) {
  const bankAccount = includeBanking ? await bankAccountForResponse(String(row.bank_account_encrypted ?? ""), revealBankAccount) : "";
  return {
    id: Number(row.id),
    name: String(row.name),
    shortName: String(row.short_name ?? ""),
    taxNumber: String(row.tax_number),
    invoiceAddress: String(row.invoice_address ?? ""),
    bankName: includeBanking ? String(row.bank_name ?? "") : "",
    bankAddress: includeBanking ? String(row.bank_address ?? "") : "",
    bankAccount,
    bankRoutingNumber: includeBanking ? String(row.bank_routing_number ?? "") : "",
    phone: String(row.phone ?? ""),
    status: String(row.status),
    revision: Number(row.revision ?? 1),
  };
}

export function canRevealCompanyBankAccount(permissions: readonly string[]) {
  return permissions.includes("company.manage") || permissions.includes("invoices.issue");
}
