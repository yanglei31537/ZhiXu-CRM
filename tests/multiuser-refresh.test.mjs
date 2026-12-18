import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

test("visible workstations refresh shared company data without overlapping requests", async () => {
  const page = await source("app/page.tsx");
  assert.match(page, /createScopedRefresh<BackendData>/);
  assert.match(page, /scope\.activate\(\); void scope\.refresh\(\); return \(\) => scope\.dispose\(\)/);
  assert.match(page, /window\.setInterval\(refreshVisibleData, 60_000\)/);
  assert.match(page, /window\.addEventListener\("focus", refreshVisibleData\)/);
  assert.match(page, /document\.addEventListener\("visibilitychange", refreshVisibleData\)/);
});

test("customer edits use an optimistic version inside the update transaction", async () => {
  const [page, route] = await Promise.all([
    source("app/page.tsx"),
    source("app/api/customers/[id]/route.ts"),
  ]);

  assert.match(page, /version: Number\(customerDetail\.version\)/);
  assert.match(route, /const expectedVersion = Number\(payload\.version\)/);
  assert.match(route, /WHERE customer_id=\? AND version=\? RETURNING version/);
  assert.match(route, /db\.transaction\(async transaction/);
  assert.match(route, /SELECT [^"`]*status[^"`]* FROM customers WHERE id=\? AND company_id=\? FOR UPDATE/,
    "customer edits must serialize with customer archival");
  assert.match(route, /lockedCustomer\.status === "archived"/);
  assert.match(route, /已被其他工作人员修改/);
});
