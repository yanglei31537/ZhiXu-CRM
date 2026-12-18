import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { financeWorkspacePreviewFingerprint } from "./finance-workspace-preview-fingerprint.mjs";

export async function seedFinanceWorkspacePreview({ db, companyId, actorId, ledgerFixtures, purchaseCloseFixture }) {
  const before = await financeWorkspacePreviewFingerprint(db, companyId);
  assert.equal(before.tables.cash_accounts.count, 2);
  assert.equal(before.tables.settlement_payments.count, 34);
  assert.ok(ledgerFixtures?.account?.id && purchaseCloseFixture?.accountId);
  const actor = await db.prepare(`SELECT u.id,u.display_name FROM users u JOIN company_members m ON m.user_id=u.id
    WHERE u.id=? AND m.company_id=? AND u.status='active' AND m.status='active' AND m.role='owner'`).bind(actorId, companyId).first();
  assert.ok(actor);
  const { mutateSettlements } = await import("../lib/settlement-service.ts");
  for (let i = 1; i <= 21; i++) await mutateSettlements(db, companyId, { id: actorId, displayName: actor.display_name }, {
    action: "create_account", companyId, requestId: randomUUID(), code: `FINANCE-${String(i).padStart(2, "0")}`,
    name: `财务工作台分页账户 ${i}（虚构）`, accountType: i % 2 ? "bank" : "cash",
  });
  const { businessToday } = await import("../lib/business-date.ts");
  const today = businessToday(), shiftDay = days => {
    const date = new Date(`${today}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10);
  };
  const makeOrder = async (number, value) => Number((await db.prepare(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,
    order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status)
    VALUES (?,?,?,?,'2010-01-01',?,0,?,0,'stored') RETURNING id`)
    .bind(companyId, number, ledgerFixtures.customerGroupId, ledgerFixtures.customerId, value, value).first()).id);
  const agingBills = [];
  for (const [index, offset] of [1, -1, -31, -61, -91, null].entries()) {
    const value = `${(index + 1) * 100}.00`, sourceId = await makeOrder(`FINANCE-AGING-${index + 1}`, value);
    const bill = (await mutateSettlements(db, companyId, { id: actorId, displayName: actor.display_name }, {
      action: "create_bill", companyId, requestId: randomUUID(), sourceType: "sales_order", sourceId,
      businessDate: "2010-01-01", amount: value, ...(offset === null ? {} : { dueDate: shiftDay(offset) }),
    })).bill;
    agingBills.push({ id: bill.id, amount: value, dueDate: bill.dueDate });
  }
  const sourceIds = [];
  for (let i = 1; i <= 21; i++) sourceIds.push(await makeOrder(`FINANCE-SOURCE-${String(i).padStart(2, "0")}`, `${i}.00`));
  const { getSettlementBills } = await import("../lib/settlement-bills-service.ts");
  const { parseSettlementBillsQuery } = await import("../lib/settlement-bills-input.ts");
  const summary = await getSettlementBills(db, parseSettlementBillsQuery(new URLSearchParams({ companyId: String(companyId) })), ["reports.read"]);
  assert.equal(summary.summary.find(row => row.direction === "receivable").remainingAmount, "2180.00");
  assert.equal(summary.summary.find(row => row.direction === "payable").remainingAmount, "580.00");
  assert.deepEqual(summary.summary.find(row => row.direction === "receivable").aging,
    { not_due: "100.00", overdue_1_30: "200.00", overdue_31_60: "300.00", overdue_61_90: "400.00", overdue_91_plus: "500.00", no_due_date: "680.00" });
  const fingerprint = await financeWorkspacePreviewFingerprint(db, companyId);
  assert.equal(fingerprint.tables.cash_accounts.count, 23);
  assert.equal(fingerprint.tables.settlement_bills.count, 10);
  assert.equal(fingerprint.tables.settlement_payments.count, 34);
  return { fingerprint, ledgerAccountId: ledgerFixtures.account.id, payableAccountId: purchaseCloseFixture.accountId,
    receivableBillId: ledgerFixtures.sales.billId, payableBillId: ledgerFixtures.purchasing.billId,
    paymentId: ledgerFixtures.pagination.paymentIds[0], paginationBillId: ledgerFixtures.pagination.billId, payableIdWithOutstanding: purchaseCloseFixture.billId,
    agingBills, sourceIds, sourceQuery: "FINANCE-SOURCE-",
    expected: { accounts: 23, cashEvents: 34, bills: 10, ledgerAccountNet: "25.00", payableAccountNet: "-200.00",
      agingAsOf: today, receivableRemaining: "2180.00", payableRemaining: "580.00",
      receivableAging: { not_due: "100.00", overdue_1_30: "200.00", overdue_31_60: "300.00", overdue_61_90: "400.00", overdue_91_plus: "500.00", no_due_date: "680.00" },
      actualBankOperation: false } };
}
