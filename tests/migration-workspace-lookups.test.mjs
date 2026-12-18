import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { PostgresDatabase } = await import("../db/postgres-compat.ts");
const { migrationConflicts, migrationResultIds } = await import("../lib/migration-workspace-lookups.ts");

const fixture = (id, entity = "product", normalized = { code: "item-" + id }) => ({
  id, entity, normalized, decision: "create", externalKey: " k-" + id + " ",
});
const result = record_id => ({ record_id, code_exists: false, tax_exists: false, link_target: null, alias_target: null });

function capture(callback) {
  const calls = [];
  const db = new PostgresDatabase({
    async query(sql, params) {
      calls.push({ sql, params });
      const rows = callback(sql, params);
      return { rows, rowCount: rows.length };
    },
  });
  return { db, calls };
}

test("5,000 records need 10 bounded result checks and 10 direct conflict checks for a single entity", async () => {
  const selected = Array.from({ length: 5000 }, (_, i) => fixture(i + 1));
  const { db, calls } = capture((sql, [companyId, ...values]) => {
    assert.equal(companyId, 33);
    if (/FROM migration_results/.test(sql)) {
      assert.match(sql, /WHERE company_id=\$1 AND record_id IN/);
      assert.equal(values.length, 500);
      return values.filter(id => id % 499 === 0).map(record_id => ({ record_id }));
    }
    assert.match(sql, /m\.company_id=i\.company_id/);
    assert.match(sql, /l\.company_id=i\.company_id/);
    assert.match(sql, /a\.company_id=i\.company_id/);
    assert.match(sql, /l\.entity_type=\$4/);
    const [provider, body, entity] = values;
    assert.equal(provider, "legacy");
    assert.equal(entity, "product");
    const batch = JSON.parse(body);
    assert.equal(batch.length, 500);
    return batch.reverse().map(({ record_id }) => ({ ...result(record_id), link_target: record_id + 1 }));
  });
  const completed = await migrationResultIds(db, 33, selected);
  assert.deepEqual([...completed], Array.from({ length: 10 }, (_, i) => 499 * (i + 1)));
  const conflicts = await migrationConflicts(db, 33, { source_provider: " Legacy " }, selected);
  assert.equal(conflicts.size, 5000);
  assert.equal(conflicts.get(501).link_target, 502);
  assert.equal(conflicts.get(5000).link_target, 5001);
  assert.equal(calls.length, 20);
});

test("lookup inputs keep identity, customer scope and provider, and exclude unrelated sensitive values", async () => {
  const selected = [
    fixture(1, "employee", { employeeCode: " e-1 ", code: "wrong", phone: "PRIVATE" }),
    fixture(2, "customer_org_unit", { code: " d-1 ", customerCode: " 甲c " }),
    fixture(3, "customer", { code: "c1", taxNumber: " tax-A " }),
    { ...fixture(4, "customer", { code: "c2", taxNumber: "PRIVATE" }), decision: "reuse" },
    fixture(5, "supplier", { code: " s1 ", taxNumber: " tax-A " }),
    { ...fixture(6), decision: "skip" },
    fixture(7, "order"),
    fixture(8, "unsupported"),
  ];
  const seen = new Map();
  const { db, calls } = capture((sql, [companyId, provider, body, entity]) => {
    assert.equal(companyId, 77);
    assert.equal(provider, "project:project-A");
    assert.doesNotMatch(body, /PRIVATE/);
    assert.doesNotMatch(sql, /product_external_codes/);
    if (entity === "employee") assert.match(sql, /upper\(btrim\(m\.employee_code\)\)/);
    if (entity === "customer_org_unit") {
      assert.match(sql, /c\.company_id=i\.company_id/);
      assert.match(sql, /m\.customer_id=c\.id/);
    }
    if (entity === "customer" || entity === "supplier") assert.match(sql, /t\.company_id=i\.company_id/);
    return JSON.parse(body).map(r => {
      seen.set(r.record_id, r);
      return result(r.record_id);
    });
  });
  const conflicts = await migrationConflicts(db, 77, { id: "project-A" }, selected);
  assert.equal(calls.length, 4);
  assert.equal(conflicts.size, 5);
  assert.equal(seen.get(1).code, "E-1");
  assert.deepEqual(seen.get(2), { record_id: 2, code: "D-1", customer_code: "甲C", external_key: "K-2", tax_number: null });
  assert.equal(seen.get(3).tax_number, "TAX-A");
  assert.equal(seen.get(4).tax_number, null);
  assert.equal(seen.get(5).tax_number, "TAX-A");
});

test("no queries for empty requests and no successful validation with a partial response", async () => {
  const { db, calls } = capture(() => []);
  assert.equal((await migrationResultIds(db, 1, [])).size, 0);
  assert.equal((await migrationConflicts(db, 1, {}, [])).size, 0);
  assert.equal(calls.length, 0);
  await assert.rejects(migrationConflicts(db, 1, {}, [fixture(1)]), /校验结果不完整/);
});
