import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { createModuleBill } = await import("../lib/custom-module-bills.ts");
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { parseSettlementBillsQuery } = await import("../lib/settlement-bills-input.ts");
const { parseSettlementPaymentsQuery } = await import("../lib/settlement-payments-input.ts");
const { parseSettlementSourcesQuery } = await import("../lib/settlement-sources.ts");

const sample = {
  recordId: 81, number: "CM-22-81", partyName: "试用企业", amount: "98765432109876.9800", direction: "receivable",
  businessDate: "2024-02-29", dueDate: "2024-03-31",
};

function mockDb(existing = false) {
  const calls = [];
  const db = new PostgresDatabase({ query: async (sql, values) => {
    calls.push({ sql, values });
    const rows = existing || sql.includes("audit_logs") ? [] : [{ id: 600 }];
    return { rows, rowCount: rows.length };
  } });
  return { db, calls };
}

for (const direction of ["receivable", "payable"]) test("module " + direction + " carries approved source facts and exact cents, without cash", async () => {
  const { db, calls } = mockDb();
  const receipt = await createModuleBill(db, 17, 11, { ...sample, direction });
  const number = (direction === "receivable" ? "AR" : "AP") + "-M-81";
  assert.deepEqual(receipt, { id: 600, billNumber: number });
  assert.equal(calls.length, 2);
  const [insert, audit] = calls;
  assert.match(insert.sql, /INSERT INTO settlement_bills/);
  assert.match(insert.sql, /'module_record'/);
  assert.match(insert.sql, /r\.company_id=\$5 AND r\.id=\$6 AND r\.status='posted'/);
  assert.match(insert.sql, /r\.party_name=\$11 AND r\.approved_by_user_id=\$12/);
  assert.doesNotMatch(insert.sql, /purchase_receipts|orders|settlement_payments/);
  assert.deepEqual(insert.values, [number, sample.number, sample.partyName, 11, 17, 81, direction, "98765432109876.98", sample.businessDate, sample.dueDate, sample.partyName, 11]);
  assert.match(audit.sql, /INSERT INTO audit_logs/);
  assert.equal(JSON.parse(audit.values[2]).sourceId, 81);
  assert.equal(JSON.parse(audit.values[2]).actualBankOperation, false);
  assert.ok(!audit.values[2].includes(sample.partyName));
});

test("module duplicate, cross-tenant or unapproved source creates neither bill nor audit receipt", async () => {
  const { db, calls } = mockDb(true);
  await assert.rejects(createModuleBill(db, 17, 11, sample), error => error.status === 409 && error.code === "module_bill_conflict");
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /ON CONFLICT \(company_id,module_record_id\).*DO NOTHING/);
});

test("invalid module settlement cannot reach the database", async () => {
  const { db, calls } = mockDb();
  for (const invalid of [{ direction: "stat" }, { amount: 99 }, { amount: "0.123" }, { amount: "0" }, { amount: "-2.00" }, { businessDate: "2024-02-30" }, { dueDate: "2024-02-28" }, { partyName: " " }]) {
    await assert.rejects(createModuleBill(db, 17, 11, { ...sample, ...invalid }), error => error.status === 400);
  }
  assert.equal(calls.length, 0);
});

test("finance reads accept module sources with either direction, manual source creation stays closed", () => {
  const query = { companyId: "17", sourceType: "module_record", sourceId: "81" };
  for (const direction of ["receivable", "payable"]) {
    const params = new URLSearchParams({ ...query, direction });
    for (const parse of [parseSettlementBillsQuery, parseSettlementPaymentsQuery]) {
      assert.equal(parse(params).filters.sourceId, 81);
      assert.equal(parse(params).filters.sourceType, "module_record");
    }
  }
  for (const other of [{ customerId: "8" }, { supplierId: "45" }]) {
    assert.throws(() => parseSettlementBillsQuery(new URLSearchParams({ ...query, ...other })), error => error.status === 400);
  }
  assert.throws(() => parseSettlementSourcesQuery(new URLSearchParams({ companyId: "17", sourceType: "module_record" })), error => error.status === 400);
});
