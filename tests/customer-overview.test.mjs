import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const routeSource = await readFile(new URL("app/api/customers/[id]/overview/route.ts", root), "utf8");
const compiled = ts.transpileModule(routeSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
function route({ permissions = ["customers.read"], rejectAuth = false } = {}) {
  const events = [], database = {}, exports = {};
  const dependencies = {
    "../../../../../db/runtime": {
      ensureDatabase: async () => { events.push("database"); return database; },
      jsonError: error => Response.json({ error: error.message }, { status: error.status || 400 }),
    },
    "../../../../../lib/auth": { requireCompanyPermission: async (_request, companyId, permission) => {
      events.push(["auth", companyId, permission]);
      if (rejectAuth) throw Object.assign(new Error("permission denied"), { status: 403 });
      return { permissions };
    } },
    "../../../../../lib/enterprise-api-security": {
      positiveInteger: value => { const number = Number(value); if (!Number.isSafeInteger(number) || number <= 0) throw new Error("invalid id"); return number; },
      noStore: response => { response.headers.set("Cache-Control", "no-store"); return response; },
    },
    "../../../../../lib/customer-overview-service": { getCustomerOverview: async (db, companyId, customerId, actualPermissions, params) => {
      assert.equal(db, database); events.push(["overview", companyId, customerId, actualPermissions, params.get("limit")]); return { ok: true };
    } },
  };
  vm.runInNewContext(compiled, { exports, URL, Response, require: name => { assert.ok(name in dependencies, name); return dependencies[name]; } });
  return { GET: exports.GET, events };
}

test("customer overview authorizes company customers.read before any database access", async () => {
  const denied = route({ rejectAuth: true });
  const response = await denied.GET(new Request("http://localhost/api/customers/12/overview?companyId=8"), { params: Promise.resolve({ id: "12" }) });
  assert.equal(response.status, 403); assert.deepEqual(denied.events, [["auth", 8, "customers.read"]]);
});

test("overview uses server membership permissions, never requested permissions, and disables caching", async () => {
  const reader = route();
  const response = await reader.GET(new Request("http://localhost/api/customers/12/overview?companyId=8&limit=10&permissions=orders.read,finance.read"), { params: Promise.resolve({ id: "12" }) });
  assert.equal(response.status, 200); assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(reader.events, [["auth", 8, "customers.read"], "database", ["overview", 8, 12, ["customers.read"], "10"]]);
});

test("malformed customer and company IDs never reach the database", async () => {
  for (const [id, company] of [["0", "1"], ["1", "-1"], ["nope", "1"], ["1", ""], ["1.5", "1"]]) {
    const reader = route(); const response = await reader.GET(new Request(`http://localhost/api/customers/${id}/overview?companyId=${company}`), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 400); assert.deepEqual(reader.events, []);
  }
});

test("overview is read-only and embedded buttons never submit the customer edit form", async () => {
  assert.doesNotMatch(routeSource, /export async function (?:POST|PATCH|PUT|DELETE)/);
  const service = await readFile(new URL("lib/customer-overview-service.ts", root), "utf8");
  assert.match(service, /REPEATABLE READ READ ONLY/);
  assert.doesNotMatch(service, /(?:INSERT INTO|UPDATE\s+[a-z_]+\s+SET|DELETE FROM)/i);
  const panel = await readFile(new URL("app/components/CustomerOverviewPanel.tsx", root), "utf8");
  assert.doesNotMatch(panel, /<form\b/);
  for (const button of panel.matchAll(/<button\b([^>]+)>/g)) assert.match(button[1], /type="button"/);
});

test("customer business amounts require orders.read and finance requires finance.read too", async () => {
  const service = await readFile(new URL("lib/customer-overview-service.ts", root), "utf8");
  assert.match(service, /finance: permissions.includes\("orders.read"\) && permissions.includes\("finance.read"\)/);
  assert.match(service, /inventory: permissions.includes\("orders.read"\) && permissions.includes\("inventory.read"\)/);
  const detail = await readFile(new URL("app/api/customers/[id]/route.ts", root), "utf8");
  assert.match(detail, /orderCount:\s*canReadOrders \?[^\n]+: null/);
  assert.match(detail, /totalAmount:\s*canReadOrders \?[^\n]+: null/);
});

test("CRM and quotation customer navigation filters real server lists and opens exact details", async () => {
  const crm = await readFile(new URL("app/components/CrmPage.tsx", root), "utf8");
  const quote = await readFile(new URL("app/components/QuotationsPage.tsx", root), "utf8");
  assert.match(crm, /if \(targetId\) void openDetail\(targetEntity \?\? "opportunity", targetId\)/);
  assert.match(quote, /if \(targetId\) void open\(targetId\)/);
  for (const component of [crm, quote]) { assert.match(component, /params.set\("customerId", String\(customerFilter\)\)/); assert.match(component, /targetRequestKey/); }
  const quotes = await readFile(new URL("lib/quotation-service.ts", root), "utf8"); assert.match(quotes, /q.customer_id=\?/);
});
