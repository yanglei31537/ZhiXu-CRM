import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("supplier banking data is encrypted at rest and masked in every API response", async () => {
  const route = await source("app/api/products/route.ts");
  assert.match(route, /import \{ bankAccountForResponse, encryptSecret \} from "\.\.\/\.\.\/\.\.\/lib\/secrets"/);
  assert.match(route, /bank_account_encrypted,purchasing_department,purchaser_name,settlement_method/);
  assert.match(route, /bankAccountMasked:\s*await bankAccountForResponse\(String\(row\.bank_account_encrypted \?\? ""\), false\)/);
  assert.match(route, /"shortName"[\s\S]*"bankName"[\s\S]*"bankAccount"[\s\S]*"purchasingDepartment"[\s\S]*"purchaserName"[\s\S]*"settlementMethod"/);
  assert.match(route, /const bankAccountEncrypted = await encryptSecret\(bankAccount\)/);
  assert.match(route, /bank_account_encrypted,[\s\S]*\.bind\([\s\S]*bankAccountEncrypted/);
  const auditBlock = route.match(/await audit\(db, companyId, userId, actor, "supplier"[\s\S]*?\n\s*\}\);/)?.[0] ?? "";
  assert.match(auditBlock, /hasBankAccount: Boolean\(bankAccount\)/);
  assert.doesNotMatch(auditBlock, /\bbankAccount\s*[,}]/);
});

test("Next route modules expose only supported route handlers and config", async () => {
  const companies = await source("app/api/companies/route.ts");
  const companyById = await source("app/api/companies/[id]/route.ts");
  const customerById = await source("app/api/customers/[id]/route.ts");
  const reconciliations = await source("app/api/invoice-reconciliations/route.ts");
  const approval = await source("app/api/reviews/[id]/approve/route.ts");
  const helper = await source("lib/company-response.ts");

  assert.match(companies, /from "\.\.\/\.\.\/\.\.\/lib\/company-response"/);
  assert.deepEqual([...companies.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map(match => match[1]), ["GET", "POST"]);
  assert.match(companyById, /from "\.\.\/\.\.\/\.\.\/\.\.\/lib\/company-response"/);
  assert.match(helper, /export async function mapCompany/);
  assert.match(helper, /export function canRevealCompanyBankAccount/);
  assert.doesNotMatch(customerById, /export function canRevealCustomerBankAccount/);
  assert.doesNotMatch(reconciliations, /export function mapInvoiceReconciliation/);
  assert.doesNotMatch(approval, /export\s*\{\s*buildSplitCustomerOrderNumber/);
});
