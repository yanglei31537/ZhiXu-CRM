import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

async function load(path, dependencies = {}) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, Date, Intl, require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; } });
  return exports;
}
const dates = await load("lib/business-date.ts");
const { crmAmount, crmDate, validateCrmStageChange } = await load("lib/crm-input.ts", { "./business-date": dates });

test("CRM expected values retain exact decimals and reject financial input ambiguity", () => {
  for (const [value, expected] of [["99999999999999.99", "99999999999999.99"], ["00012.3", "12.30"], [0, "0.00"]]) assert.equal(crmAmount(value), expected);
  for (const value of ["-1", "1e3", "NaN", "Infinity", "0.001", "100000000000000", "1,000", ""]) assert.throws(() => crmAmount(value));
});
test("CRM followup dates are strict calendar dates, not timestamps", () => {
  assert.equal(crmDate("2024-02-29", "日期"), "2024-02-29");
  assert.equal(crmDate("", "日期"), null);
  for (const value of ["2023-02-29", "2026-13-01", "1899-12-31", "2026-01-01T00:00:00Z"]) assert.throws(() => crmDate(value, "日期"));
  assert.throws(() => crmDate("", "截止日期", true));
});
test("owners progress active opportunities but cannot rewind or reopen terminal stages", () => {
  for (const [before, after] of [["new", "contacted"], ["qualified", "proposal"], ["proposal", "won"], ["new", "lost"], ["contacted", "contacted"]]) assert.doesNotThrow(() => validateCrmStageChange(before, after, false));
  for (const [before, after] of [["proposal", "qualified"], ["won", "new"], ["won", "won"], ["lost", "lost"], ["lost", "won"]]) assert.throws(() => validateCrmStageChange(before, after, false));
  assert.doesNotThrow(() => validateCrmStageChange("won", "qualified", true));
  assert.throws(() => validateCrmStageChange("new", "arbitrary", true));
});
test("CRM route requires tenant permissions and mutation origin; has no delete endpoint", async () => {
  const source = await readFile(new URL("../app/api/crm/route.ts", import.meta.url), "utf8");
  assert.match(source, /requireCompanyPermission\(request, companyId, "customers.read"\)/);
  assert.match(source, /requireCompanyPermission\(request, companyId, "customers.write"\)/);
  assert.match(source, /requireMutationOrigin\(request\)/);
  assert.doesNotMatch(source, /export async function DELETE/);
});
test("CRM records keep immutable revision snapshots and never post revenue or change accounts", async () => {
  const source = await readFile(new URL("../lib/crm-service.ts", import.meta.url), "utf8");
  assert.match(source, /INSERT INTO crm_record_versions/);
  assert.match(source, /INSERT INTO audit_logs/);
  assert.match(source, /revenuePosted: false/);
  assert.match(source, /revision=revision\+1/);
  assert.doesNotMatch(source, /(?:INSERT INTO|UPDATE|DELETE FROM) (?:orders|users|company_members|payments|ledger_entries)\b/);
  const sql = await readFile(new URL("../drizzle-postgres/0034_crm_pipeline.sql", import.meta.url), "utf8");
  assert.match(sql, /BEFORE UPDATE OR DELETE ON crm_record_versions/);
  assert.match(sql, /BEFORE TRUNCATE ON crm_record_versions/);
  assert.match(sql, /crm_opportunities_contact_customer_fk/);
});

test("CRM mutations bind immutable success receipts to company, actor and original revision", async () => {
  const source = await readFile(new URL("../lib/crm-service.ts", import.meta.url), "utf8");
  assert.match(source, /requestId.*length < 8/);
  assert.match(source, /purchaseRequestFingerprint\(\{ \.\.\.body, companyId \}\)/);
  assert.match(source, /Number\(receipt.actor_user_id\) !== actor.id \|\| receipt.request_hash !== requestHash/);
  assert.ok(source.indexOf("if (receipt)") < source.indexOf("Number(existing.revision)"), "replay must precede stale-revision validation");
  assert.match(source, /getCrmDetail\(transaction, companyId, entity, Number\(saved.id\)/);
  assert.match(source, /INSERT INTO crm_mutation_requests/);
  assert.match(source, /projectMutationDetail\(saved, actor.canReadOrders\)/);
  const sql = await readFile(new URL("../drizzle-postgres/0049_crm_mutation_idempotency.sql", import.meta.url), "utf8");
  assert.match(sql, /UNIQUE INDEX.*\(company_id,request_id\)/);
  assert.match(sql, /FOREIGN KEY \(company_id,entity_type,entity_id,revision\) REFERENCES crm_record_versions/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON crm_mutation_requests/);
  assert.match(sql, /BEFORE TRUNCATE ON crm_mutation_requests/);
  const route = await readFile(new URL("../app/api/crm/route.ts", import.meta.url), "utf8");
  assert.match(route, /create && !result.replayed \? 201 : 200/);
});
