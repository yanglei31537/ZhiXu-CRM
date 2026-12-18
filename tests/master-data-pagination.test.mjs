import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");

test("product and supplier reads are tenant-scoped, searchable, and capped", async () => {
  const route = await source("app/api/products/route.ts");

  assert.match(route, /const DEFAULT_PAGE_SIZE = 100/);
  assert.match(route, /const MAX_PAGE_SIZE = 200/);
  assert.match(route, /params\.get\("q"\)/);
  assert.match(route, /params\.get\("page"\)/);
  assert.match(route, /params\.get\("pageSize"\)/);
  assert.match(route, /Math\.min\(positiveInteger\(value,[\s\S]+MAX_PAGE_SIZE\)/);
  assert.match(route, /FROM suppliers WHERE company_id=\?[^`]+LIMIT \? OFFSET \?/);
  assert.match(route, /FROM products p[\s\S]+WHERE p\.company_id=\?[^`]+LIMIT \? OFFSET \?/);
  assert.match(route, /payload\.pagination = pagination\(entity, page, pageSize, total, q\)/);
  assert.match(route, /product_id IN \(\$\{productIds\.map\(\(\) => "\?"\)\.join\(","\)\}\)/);
  assert.doesNotMatch(route, /JOIN products p ON p\.id=e\.product_id[\s\S]+WHERE e\.company_id=\? ORDER BY e\.product_id/);
});

test("products UI loads only the active tab and uses server totals and paging", async () => {
  const page = await source("app/components/EnterpriseModulePages.tsx");
  const start = page.indexOf("export function ProductsPage");
  const end = page.indexOf("export function OrganizationPage", start);
  const products = page.slice(start, end);

  assert.match(products, /new URLSearchParams\(\{ companyId: String\(companyId\), entity: tab \}\)/);
  assert.match(products, /params\.set\("q", query\)/);
  assert.match(products, /params\.set\("page", String\(page\)\)/);
  assert.match(products, /pagination\.total/);
  assert.match(products, />上一页<\/button>/);
  assert.match(products, />下一页<\/button>/);
  assert.match(products, /entity=suppliers&page=1&pageSize=50/);
  assert.doesNotMatch(products, /filteredProducts|data\.products\.filter\(/);
});

test("inventory product candidates require a query and return no more than 100", async () => {
  const route = await source("app/api/inventory/route.ts");
  const page = await source("app/components/EnterpriseModulePages.tsx");
  const start = page.indexOf("export function InventoryPage");
  const end = page.indexOf("export function MigrationsPage", start);
  const inventory = page.slice(start, end);

  assert.match(route, /params\.get\("productQuery"\)/);
  assert.match(route, /params\.get\("productOptionsOnly"\) === "1"/);
  assert.match(route, /if \(!productQuery\) return \[\]/);
  assert.match(route, /WHERE company_id=\? AND status='active'[\s\S]+LIMIT 100/);
  assert.match(route, /requireCompanyPermission\(request, companyId, "inventory\.read"\)/);
  assert.doesNotMatch(route, /SELECT id,code,name,unit FROM products WHERE company_id=\? AND status='active' ORDER BY code,id/);
  assert.match(inventory, /productOptionsOnly: "1", productQuery: q/);
  assert.match(inventory, /productOptions\.map\(/);
  assert.doesNotMatch(inventory, /data\.products\.map\(/);
});
