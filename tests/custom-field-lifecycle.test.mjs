import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");

test("employee custom columns have a complete create, list and display contract", async () => {
  const [collection, organization] = await Promise.all([
    source("app/api/custom-fields/route.ts"),
    source("app/api/organization/route.ts"),
  ]);

  assert.match(collection, /const generatedFieldKey = payload\.fieldKey == null \|\| payload\.fieldKey === ""/);
  assert.match(collection, /automaticFieldKey\(\)/);
  assert.match(collection, /custom_fields\.manage/);
  assert.match(collection, /INSERT INTO custom_field_definitions/);
  assert.match(collection, /INSERT INTO audit_logs/);
  assert.match(organization, /entity_type='employee' AND status='active'/);
  assert.match(organization, /employeeFields/);
  assert.match(organization, /customValues: await jsonRecordForResponse\(row\.custom_values\)/);
});

test("custom-field update, archive and restore are tenant scoped, revision guarded and audited", async () => {
  const route = await source("app/api/custom-fields/[id]/route.ts");

  for (const method of ["PUT", "DELETE", "PATCH"]) assert.match(route, new RegExp(`export async function ${method}\\(`));
  assert.equal((route.match(/requireMutationOrigin\(request\)/g) ?? []).length, 3);
  assert.equal((route.match(/requireCompanyPermission\(request, companyId, "custom_fields\.manage"\)/g) ?? []).length, 3);
  assert.match(route, /FROM custom_field_definitions WHERE id=\? AND company_id=\? FOR UPDATE/);
  assert.match(route, /WHERE id=\? AND company_id=\? AND revision=\? AND status='active'/);
  assert.match(route, /SET status='archived',revision=revision\+1/);
  assert.match(route, /SET status='active',revision=revision\+1/);
  assert.match(route, /historicalValuesPreserved: true/);
  assert.match(route, /historicalValuesRestored: true/);
  assert.match(route, /INSERT INTO audit_logs/);
  assert.match(route, /actor_user_id/);
  assert.doesNotMatch(route, /DELETE FROM custom_field_definitions/i, "column deletion must be a reversible archive");
  assert.doesNotMatch(route, /(?:UPDATE|DELETE FROM) employees/i, "definition lifecycle must not rewrite employee history");
  assert.doesNotMatch(route, /(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?(?:users|company_members)/i);
});

test("editing active employee fields preserves values belonging to archived definitions", async () => {
  const [security, employee] = await Promise.all([
    source("lib/enterprise-api-security.ts"),
    source("app/api/organization/employees/[id]/route.ts"),
  ]);

  assert.match(security, /preservedValues\?: unknown/);
  assert.match(security, /const record = \{ \.\.\.preservedRecord, \.\.\.submittedRecord \}/);
  assert.match(security, /Only newly submitted keys must still resolve to an active definition/);
  assert.match(security, /Object\.keys\(submittedRecord\)\.filter/);
  assert.match(employee, /protectDefinedCustomValues\(transaction, companyId, "employee", submitted, currentCustomValues\)/);
  assert.match(employee, /protectDefinedCustomValues\(transaction, companyId, "employee", patch, currentCustomValues\)/);
});

test("safe definition updates keep technical identity and stored type stable", async () => {
  const route = await source("app/api/custom-fields/[id]/route.ts");
  assert.match(route, /assertOnlyKeys\(payload, \["companyId", "revision", "label", "sortOrder", "calculation"\]\)/);
  assert.doesNotMatch(route, /SET field_key=/i);
  assert.doesNotMatch(route, /SET data_type=/i);
  assert.match(route, /operationReason\(payload\.reason/);
});
