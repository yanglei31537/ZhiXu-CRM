import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  bankAccountForResponse,
  decryptSecret,
  decryptStoredBankAccount,
  encryptSecret,
  extractionForResponse,
  maskBankAccount,
  protectExtractionBankAccount,
} from "../lib/secrets.ts";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

test("bank accounts use randomized AES-GCM storage and safe legacy reads", async () => {
  const previousKey = process.env.DATA_ENCRYPTION_KEY;
  process.env.DATA_ENCRYPTION_KEY = "test-only-bank-account-key-with-at-least-32-characters";
  try {
    const account = "0000000000000056";
    const first = await encryptSecret(account);
    const second = await encryptSecret(account);

    assert.match(first, /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    assert.notEqual(first, second, "a fresh IV must be generated for every write");
    assert.equal(first.includes(account), false, "ciphertext must not contain the account number");
    assert.equal(await decryptSecret(first), account);
    assert.equal(await decryptStoredBankAccount(`local:${account}`), account);
    assert.equal(await decryptStoredBankAccount(`enc:${account}`), account);
    assert.equal(await decryptStoredBankAccount(account), account);
    assert.equal(await bankAccountForResponse(first, true), account);

    const masked = await bankAccountForResponse(first, false);
    assert.equal(masked.endsWith(account.slice(-4)), true);
    assert.equal(masked.includes(account.slice(0, -4)), false);
    assert.equal(maskBankAccount("123"), "•••", "short malformed values must be fully masked");

    const extraction = { customerName: "测试客户", bankAccount: account, confidence: 0.95, fieldConfidence: { bankAccount: 0.8 } };
    const protectedExtraction = await protectExtractionBankAccount(extraction);
    assert.match(protectedExtraction.bankAccount, /^v1:/);
    assert.equal(JSON.stringify(protectedExtraction).includes(account), false);
    assert.equal(protectedExtraction.customerName, extraction.customerName);
    assert.deepEqual(protectedExtraction.fieldConfidence, extraction.fieldConfidence);
    assert.equal((await extractionForResponse(protectedExtraction, true)).bankAccount, account);
    assert.equal((await extractionForResponse(protectedExtraction, false)).bankAccount.endsWith(account.slice(-4)), true);
  } finally {
    if (previousKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = previousKey;
  }
});

test("decrypt failures never include the encrypted payload in logged error text", async () => {
  const previousKey = process.env.DATA_ENCRYPTION_KEY;
  process.env.DATA_ENCRYPTION_KEY = "test-only-bank-account-key-with-at-least-32-characters";
  const malformed = "v1:AAAA:AAAA";
  try {
    await assert.rejects(() => decryptSecret(malformed), error => {
      assert.equal(String(error).includes(malformed), false);
      return true;
    });
  } finally {
    if (previousKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = previousKey;
  }
});

test("bank account writes and extraction snapshots never persist plaintext", async () => {
  const [companies, company, customers, customer, invoices, invoice, intake, reviews, bootstrap, approve, auth, runtime] = await Promise.all([
    source("app/api/companies/route.ts"),
    source("app/api/companies/[id]/route.ts"),
    source("app/api/customers/route.ts"),
    source("app/api/customers/[id]/route.ts"),
    source("app/api/invoices/route.ts"),
    source("app/api/invoices/[id]/route.ts"),
    source("lib/intake-service.ts"),
    source("app/api/reviews/route.ts"),
    source("app/api/bootstrap/route.ts"),
    source("app/api/reviews/[id]/approve/route.ts"),
    source("lib/auth.ts"),
    source("db/runtime.ts"),
  ]);

  for (const api of [companies, company, customers, customer, invoices]) {
    assert.doesNotMatch(api, /`(?:local|enc):\$\{/);
  }
  assert.match(companies, /const bankAccount = String\(payload\.bankAccount \?\? ""\)\.trim\(\)/);
  assert.match(companies, /encryptSecret\(bankAccount\)/);
  assert.match(company, /encryptSecret\(submittedBankAccount\)/);
  assert.match(company, /String\(existing\.bank_account_encrypted/);
  assert.match(customers, /return await createCustomerRecord\(await ensureDatabase\(\), auth.user, payload\)/);
  assert.match(await source("lib/customer-create-service.ts"), /const encryptedBankAccount = await encryptSecret/);
  assert.match(customer, /encryptSecret\(String\(payload\.bankAccount/);
  assert.match(invoices, /decryptStoredBankAccount/);
  assert.match(invoices, /encryptedBuyerBankAccount/);
  assert.match(invoice, /permissions\.includes\("invoices\.issue"\)/);
  assert.match(invoice, /bankAccountForResponse/);
  assert.match(intake, /JSON\.stringify\(protectedExtraction\)/);
  assert.match(intake, /permissions\.includes\("reviews\.approve"\)/);
  assert.match(reviews, /extractionForResponse/);
  assert.match(reviews, /permissions\.includes\("reviews\.approve"\)/);
  assert.match(bootstrap, /extractionForResponse/);
  assert.match(bootstrap, /permissions\.includes\("reviews\.approve"\)/);
  assert.match(approve, /extractionForResponse\([\s\S]*true\)/);
  assert.match(approve, /protectExtractionBankAccount/);
  assert.match(auth, /permissions\.includes\("company\.manage"\) \|\| permissions\.includes\("invoices\.issue"\)/);
  assert.match(runtime, /migrateLegacyBankAccounts/);
  assert.match(runtime, /customer_tax_profiles/);
  assert.match(runtime, /invoice_requests/);
  assert.match(runtime, /NOT LIKE 'v1:%'/);
  assert.match(runtime, /migrateLegacyExtractionBankAccounts/);
  assert.match(runtime, /protectExtractionBankAccount/);
});

test("bootstrap accepts no company account and UI source has no preset bank number", async () => {
  const files = await Promise.all([
    source("db/runtime.ts"),
    source("lib/order-extractor.ts"),
    source("app/page.tsx"),
  ]);
  for (const content of files) {
    assert.doesNotMatch(content, /(?:bankAccount|bank_account|银行账号)["']?\s*[:=]\s*["'](?:\d[ -]?){8,32}["']/i);
  }
  assert.doesNotMatch(files[0], /INITIAL_COMPANY_BANK_ACCOUNT|defaultBankAccount/);
});
