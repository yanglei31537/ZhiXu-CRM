import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../app/components/SettlementsPage.tsx", import.meta.url), "utf8");
const entries = await readFile(new URL("../app/components/SettlementBillEntries.tsx", import.meta.url), "utf8");

test("settlements distinguish operational records from tax invoices and real banking", () => {
  assert.match(source, /不触发银行转账，不开具税票/);
  assert.match(source, /不代表银行账户余额，未包含期初资金/);
  assert.match(source, /不执行银行退款/);
  assert.match(source, /recordedNetMovement/);
  assert.match(source, /legacyPaymentStatus/);
});

test("settlement amounts are fixed-point compared with source and open balance", () => {
  assert.match(source, /cents\(amount\.trim\(\)\) > cents\(selectedSource\.availableAmount\)/);
  assert.match(source, /const maximum = isRefund \? detail\.refundDueAmount : detail\.remainingAmount/);
  assert.match(source, /cents\(amount\.trim\(\)\) > cents\(maximum\)/);
  assert.match(source, /amount: amount\.trim\(\)/);
  assert.match(source, /businessDate < latestLedgerDate \|\| businessDate > today/);
  assert.match(source, /dueDate < businessDate/);
});

test("bill, account, payment and reversal actions are permission-gated and preserve history", () => {
  for (const action of ["create_account", "create_bill", "cancel_bill"]) assert.ok(source.includes(`submitAction("${action}"`));
  assert.match(source, /submitAction\(isRefund \? "refund" : "pay"/);
  assert.match(source, /mode === "reverse_payment" \|\| mode === "reverse_refund"\) && reverseTarget\) await submitAction\(mode/);
  assert.match(source, /permissions\.includes\("payments\.write"\)/);
  assert.match(source, /canWrite && permissions\.includes\("finance\.correct"\)/);
  assert.match(source, /payment\.billId !== detail\?\.id \|\| payment\.reversed \|\| !\["payment", "refund"\]\.includes\(payment\.eventType\)/);
  assert.match(entries, /canReverse && \["payment", "refund"\]\.includes\(row\.eventType\) && !row\.reversed/);
  assert.match(source, /detail\.status === "open" && cents\(detail\.paidAmount\) === BigInt\(0\)/);
  assert.match(source, /disabled=\{source\.openingMigrationRequired \|\| cents\(source\.availableAmount\)/);
  assert.match(source, /reason\.trim\(\)\.length < 4/);
  assert.doesNotMatch(source, /method: "DELETE"/);
});

test("returns credits and actual refunds are distinct, audited and balance limited", () => {
  for (const field of ["creditAmount", "netAmount", "refundDueAmount", "refund_reversal"]) assert.ok(source.includes(field));
  assert.match(source, /canCorrect && detail\.status !== "cancelled" && cents\(detail\.refundDueAmount \|\| "0"\) > BigInt\(0\)/);
  assert.match(source, /cents\(detail\.creditAmount \|\| "0"\) === BigInt\(0\)/);
  assert.match(source, /isRefund && reason\.trim\(\)\.length < 4/);
  assert.match(source, /if \(isReversal && \(!isStrictCalendarDate/);
  assert.match(source, /退货信用本身不产生现金流/);
  assert.match(source, /不自动完成税票红冲/);
  assert.match(source, /<SettlementBillEntries companyId=\{companyId\} billId=\{detail\.id\} revision=\{detail\.revision\}/);
  assert.match(entries, /value\.billRevision !== revision/);
  assert.doesNotMatch(source, /detail\.credits\.map/);
});

test("settlement retries retain keys and errors appear inside focused modal", () => {
  assert.match(source, /<SettlementsWorkspace key=\{`\$\{props\.currentUserId\}:\$\{props\.companyId\}`\}/);
  assert.match(source, /requestIdentity\.current\?\.signature !== signature/);
  assert.match(source, /JSON\.stringify\(\{ \.\.\.pending\.payload, requestId: pending\.key \}\)/);
  assert.match(source, /pending\.uncertain = pending\.uncertain \|\| !definiteFailure/);
  assert.match(source, /revision: detail\.revision/);
  const modal = source.slice(source.indexOf("{mode && <Modal"));
  assert.match(modal, /modalError && <div className=\{styles\.error\} role="alert"/);
  assert.match(source, /searchSources\(nextPage = 1, nextQuery = sourceQuery\.trim\(\)\)/);
  assert.match(source, /\/api\/settlement-sources\?\$\{params\}/);
  assert.match(source, /aria-label="跳转页码"/);
});
