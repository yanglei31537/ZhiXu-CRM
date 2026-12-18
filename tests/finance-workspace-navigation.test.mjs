import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { FINANCE_WORKSPACE_VIEWS, canonicalFinanceSection, financeWorkspaceView, recoveredWorkspaceTarget, settlementBillWorkspace } from "../lib/finance-workspace-navigation.ts";

test("five financial workspaces have stable distinct identities, not a single tabbed page", async () => {
  assert.deepEqual(Object.values(FINANCE_WORKSPACE_VIEWS), ["receivable", "payable", "payments", "accounts", "ledger"]);
  const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  for (const [section, view] of Object.entries(FINANCE_WORKSPACE_VIEWS)) {
    assert.equal(financeWorkspaceView(section), view);
    assert.ok(page.includes(`{ id: "${section}", label:`));
  }
  assert.equal(financeWorkspaceView("toString"), null);
  assert.equal(financeWorkspaceView("unknown"), null);
  assert.match(page, /financeView && can\("finance.read"\)/);
  assert.match(page, /<SettlementsPage view=\{financeView\}/);
  assert.match(page, /detailTarget=\{businessTargets\[section\]\}/);
  assert.match(page, /key=\{`\$\{company.id\}:\$\{section\}`\}/);
});

test("legacy links use the actual bill detail for direction instead of guessing by id", () => {
  assert.equal(canonicalFinanceSection("settlements"), "settlement-receivables");
  assert.equal(canonicalFinanceSection("production"), "production");
  assert.equal(settlementBillWorkspace("receivable"), "settlement-receivables");
  assert.equal(settlementBillWorkspace("payable"), "settlement-payables");
});

test("purchase receipts open their actual payable directly and cash targets never reuse bill ids", async () => {
  const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  const receipt = page.slice(page.indexOf('<PurchaseReceiptsPage '), page.indexOf('<PurchaseReceiptsPage ') + 1500);
  assert.match(receipt, /onOpenSettlementBill=\{id => openBusinessTarget\(\{ module: "settlement-payables", id \}\)\}/);
  assert.match(page, /onOpenAccountLedger=\{accountId => openBusinessTarget\(\{ module: "cash-ledger", accountId \}\)\}/);
  const targetFields = page.match(/\[next\]: \{([^}]+)\}/)?.[1];
  assert.ok(targetFields);
  for (const field of ["id", "customerId", "accountId", "paymentId"]) assert.match(targetFields, new RegExp(`\\b${field}: target\\.${field}\\b`));
});

test("recovery routes account, bill and order identities in separate namespaces", () => {
  assert.deepEqual(recoveredWorkspaceTarget({ kind: "cash_account", id: 30 }), { module: "cash-accounts", accountId: 30 });
  assert.deepEqual(recoveredWorkspaceTarget({ kind: "settlement_bill", id: 30 }), { module: "settlement-receivables", id: 30 });
  assert.deepEqual(recoveredWorkspaceTarget({ kind: "order", id: 30 }), { module: "sales-fulfillment", id: 30 });
  assert.equal(recoveredWorkspaceTarget({ kind: "payment", id: 30 }), null);
  for (const id of [0, -1, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "30"]) {
    assert.equal(recoveredWorkspaceTarget({ kind: "cash_account", id }), null);
  }
});
