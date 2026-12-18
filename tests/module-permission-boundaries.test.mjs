import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");

test("bootstrap keeps report aggregates while gating every raw business collection", async () => {
  const route = await source("app/api/bootstrap/route.ts");

  assert.match(route, /requireCompanyPermission\(request, companyId, "reports\.read"\)/);
  assert.match(route, /const canReadCustomers = auth\.permissions\.includes\("customers\.read"\)/);
  assert.match(route, /const canReadOrders = auth\.permissions\.includes\("orders\.read"\)/);
  assert.match(route, /const canReadReviews = auth\.permissions\.includes\("reviews\.read"\)/);
  assert.match(route, /const customerQuery = canReadCustomers[\s\S]+Promise\.resolve\(\{ results: \[\] as Record<string, unknown>\[\] \}\)/);
  assert.match(route, /const orderQuery = canReadOrders[\s\S]+Promise\.resolve\(\{ results: \[\] as Record<string, unknown>\[\] \}\)/);
  assert.match(route, /const reviewQuery = canReadReviews[\s\S]+Promise\.resolve\(\{ results: \[\] as Record<string, unknown>\[\] \}\)/);
  assert.match(route, /customerQuery,[\s\S]+orderQuery,[\s\S]+reviewQuery,[\s\S]+overviewResult/);
  assert.match(route, /reports: \{ monthly:/, "report readers must still receive aggregate monthly data");
});

test("organization reads and writes are independently authorized", async () => {
  const [route, page] = await Promise.all([
    source("app/api/organization/route.ts"),
    source("app/components/EnterpriseModulePages.tsx"),
  ]);

  assert.match(route, /requireOrganizationRead\(request, companyId\)/);
  assert.match(route, /const canReadDepartments = auth\.permissions\.includes\("departments\.read"\)/);
  assert.match(route, /const departmentResult = canReadDepartments[\s\S]+: \{ results: \[\] as Record<string, unknown>\[\] \}/);
  assert.match(route, /if \(canReadEmployees\) \{[\s\S]+FROM employees/);
  assert.match(route, /error\.code !== "permission_denied"[\s\S]+"employees\.read"/,
    "employees.read must be a valid entry permission when departments.read is absent");
  assert.match(route, /const managerProjection = canReadEmployees[\s\S]+: `'' AS manager_name`/,
    "department-only responses must not disclose employee names through the manager projection");

  assert.match(page, /canReadDepartments: boolean; canWriteDepartments: boolean; canReadEmployees: boolean; canWriteEmployees: boolean/);
  assert.match(page, /canReadDepartments \? \[\{ key: "departments"/);
  assert.match(page, /canReadEmployees \? \[[\s\S]+key: "employees"[\s\S]+key: "permissions"/);
  assert.match(page, /tab === "departments" \? canWriteDepartments : tab === "employees" \? canWriteEmployees : false/);
});

test("product and supplier capabilities remain separate in API data and UI actions", async () => {
  const [route, page] = await Promise.all([
    source("app/api/products/route.ts"),
    source("app/components/EnterpriseModulePages.tsx"),
  ]);

  assert.match(route, /requireProductOrSupplierRead\(request, companyId\)/);
  assert.match(route, /const canReadProducts = auth\.permissions\.includes\("products\.read"\)/);
  assert.match(route, /const canReadSuppliers = auth\.permissions\.includes\("suppliers\.read"\)/);
  assert.match(route, /\(entity === "all" && canReadSuppliers\) \|\| entity === "suppliers"/);
  assert.match(route, /\(entity === "all" && canReadProducts\) \|\| entity === "products"/);
  assert.match(route, /const supplierProjection = canReadSuppliers[\s\S]+NULL AS primary_supplier_id/,
    "product-only reads must not expose supplier identity through joined product fields");
  assert.match(route, /entity === "supplier" \? "suppliers\.write" as const : "products\.write" as const/);

  assert.match(page, /canReadProducts: boolean; canWriteProducts: boolean; canReadSuppliers: boolean; canWriteSuppliers: boolean/);
  assert.match(page, /canReadSuppliers && view !== "products" \? \[\{ key: "suppliers"/);
  assert.match(page, /canReadProducts && view !== "suppliers"/);
  assert.match(page, /tab === "suppliers" \? canWriteSuppliers : canWriteProducts/);
  assert.match(page, /\{canReadSuppliers && <label><span>默认供应商<\/span>/);
});

test("inventory action buttons match the compound server permissions", async () => {
  const [route, page, shell] = await Promise.all([
    source("app/api/inventory/route.ts"),
    source("app/components/EnterpriseModulePages.tsx"),
    source("app/page.tsx"),
  ]);

  assert.match(route, /createWarehouse[\s\S]+"inventory\.write"/);
  assert.match(route, /postAdjustment[\s\S]+"inventory\.adjust"[\s\S]+"inventory\.approve"/);
  assert.match(page, /canCreateWarehouse: boolean; canPostAdjustment: boolean/);
  assert.match(page, /\{canCreateWarehouse && <button[\s\S]+新建仓库/);
  assert.match(page, /\{canPostAdjustment && <button[\s\S]+库存调整/);
  assert.match(shell, /canPostAdjustment=\{can\("inventory\.adjust"\) && can\("inventory\.approve"\)\}/);
});
