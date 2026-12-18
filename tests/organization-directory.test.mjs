import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");

test("organization directory exposes tenant-scoped department filtering and server pagination", async () => {
  const route = await source("app/api/organization/route.ts");

  assert.match(route, /const DEFAULT_PAGE_SIZE = 20/);
  assert.match(route, /const MAX_PAGE_SIZE = 100/);
  assert.match(route, /params\.get\("page"\)/);
  assert.match(route, /params\.get\("pageSize"\)/);
  assert.match(route, /params\.get\("departmentId"\)/);
  assert.match(route, /departmentSelection === "unassigned"/);
  assert.match(route, /e\.department_id IS NULL/);
  assert.match(route, /params\.get\("includeDescendants"\) !== "0"/);
  assert.match(route, /WITH RECURSIVE department_tree/);
  assert.match(route, /child\.company_id=\?/);
  assert.match(route, /SELECT COUNT\(\*\) AS total FROM employees e/);
  assert.match(route, /ILIKE \? ESCAPE '!'/);
  assert.match(route, /value\.replace\(\/\[!%_\]\/g/);
  assert.match(route, /WHERE \$\{where\}[\s\S]+LIMIT \? OFFSET \?/);
  assert.match(route, /employeePagination\(requestedPage, pageSize, total\)/);
  assert.match(route, /totalPages, hasPrevious: page > 1, hasNext: page < totalPages/);
  assert.match(route, /departmentId: unassignedDepartment \? "unassigned" : departmentId/);
});

test("employee columns reuse company custom-field definitions and protected row values", async () => {
  const [organization, customFields, security] = await Promise.all([
    source("app/api/organization/route.ts"),
    source("app/api/custom-fields/route.ts"),
    source("lib/enterprise-api-security.ts"),
  ]);

  assert.match(organization, /entity_type='employee' AND status='active'/);
  assert.match(organization, /employeeFields/);
  assert.match(organization, /customValues: await jsonRecordForResponse\(row\.custom_values\)/);
  assert.match(customFields, /generatedFieldKey/);
  assert.match(customFields, /automaticFieldKey\(\)/);
  assert.match(customFields, /randomUUID\(\)\.replaceAll\("-", ""\)/);
  assert.match(customFields, /custom_fields\.manage/);
  assert.match(customFields, /INSERT INTO audit_logs/);
  assert.match(security, /Array\.isArray\(customValue\) && customValue\.length === 0/,
    "required multi-select fields must reject an empty selection");
});

test("employee edits are optimistic, company scoped, custom-field validated and audited", async () => {
  const route = await source("app/api/organization/employees/[id]/route.ts");

  assert.ok(route.indexOf("requireMutationOrigin(request)") < route.indexOf("request.json()"));
  assert.match(route, /requireCompanyPermission\(request, companyId, "employees\.write"\)/);
  assert.match(route, /SELECT \* FROM employees WHERE id=\? AND company_id=\? FOR UPDATE/);
  assert.match(route, /Number\(existing\.revision\) !== expectedRevision/);
  assert.match(route, /protectDefinedCustomValues\(transaction, companyId, "employee"/);
  assert.match(route, /customValuePatch/);
  assert.match(route, /revision=revision\+1/);
  assert.match(route, /WHERE id=\? AND company_id=\? AND revision=\?/);
  assert.match(route, /INSERT INTO audit_logs[\s\S]+actor_user_id[\s\S]+'update','employee'/);
  assert.doesNotMatch(route, /(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?(?:users|company_members)/i);
});

test("create responses include the created row for immediate UI refresh", async () => {
  const route = await source("app/api/organization/route.ts");
  assert.match(route, /department: \{/);
  assert.match(route, /employee: \{/);
  assert.match(route, /return Response\.json\(result, \{ status: 201 \}\)/);
});
