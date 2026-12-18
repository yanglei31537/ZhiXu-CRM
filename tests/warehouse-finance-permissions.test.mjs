import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import crypto from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
const { financeWorkspaceView } = await import("../lib/finance-workspace-navigation.ts");
const security = await import("../lib/enterprise-api-security.ts");
const { readBoundedJsonRequest } = await import("../lib/bounded-json-request.ts");
const employeeAccess = await import("../lib/employee-access-policy.ts");
const accountIdentifier = await import("../lib/account-identifier.ts");
const { warehouseStock, warehouseMovement, warehouseTask } = await import("../lib/warehouse-workbench-model.ts");

const source = p => readFile(new URL(`../${p}`, import.meta.url), "utf8");
function load(text, deps) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports, Buffer, URL, URLSearchParams, Request, Response, Date, TextDecoder, require: name => { assert.ok(name in deps, name); return deps[name]; } });
  return exports;
}
const authSource = await source("lib/auth.ts"), routeSource = await source("app/api/warehouse-workbench/route.ts");
function setup(role = "warehouse") {
  const state = { role, active: true, companyId: 7, userId: 9 }, calls = [];
  const db = { prepare(sql) { let values; return { bind(...args) { values = args; return this; }, async first() {
    if (sql.includes("FROM sessions")) return { id: state.userId, username: "warehouse", display_name: "仓库", status: "active", global_role: "user", must_change_password: 0, token_hash: "hash", expires_at: new Date(Date.now() + 3600000).toISOString(), last_seen_at: new Date().toISOString() };
    if (sql.includes("FROM company_members")) return state.active && values[0] === state.companyId && values[1] === state.userId ? { id: 1, company_id: state.companyId, user_id: state.userId, role: state.role, status: "active" } : null;
    throw new Error(sql);
  }, async run() {} }; } };
  const runtime = { ensureDatabase: async () => db, getRuntimeEnv: () => ({}), jsonError: error => Response.json({ code: error.code || "internal_error", error: error.message }, { status: error.status || 500 }) };
  const auth = load(authSource, { "node:crypto": crypto, "../db/runtime": runtime, "./local-desktop-mode": { isLocalDesktopRuntime: () => false }, "./passwords": {}, "./secrets": {}, "./employee-access-policy": employeeAccess, "./account-identifier": accountIdentifier });
  const routes = load(routeSource, { "../../../db/runtime": runtime, "../../../lib/auth": auth, "../../../lib/enterprise-api-security": security, "../../../lib/bounded-json-request": { readBoundedJsonRequest }, "../../../lib/warehouse-workbench-service": {
    getWarehouseWorkbench: async (_db, companyId) => { calls.push(["read", companyId]); return { rows: [] }; },
    mutateWarehouseWorkbench: async (_db, companyId, user, payload) => { calls.push(["write", companyId, user.id, payload.action]); return { ok: true }; },
  } });
  const request = (path = "", body, origin = "http://localhost") => new Request(`http://localhost/api/warehouse-workbench?companyId=7${path}`, { ...(body !== undefined ? { method: "POST", body: JSON.stringify(body) } : {}), headers: { cookie: `zhixu_session=${"a".repeat(43)}`, origin, "content-type": "application/json" } });
  return { auth, routes, state, calls, request };
}

test("warehouse can use its workbench but cannot read or mutate finance, invoices, prices or account management", async () => {
  const h = setup(), request = h.request();
  for (const permission of ["warehouse.read", "warehouse.write"]) await h.auth.requireCompanyPermission(request, 7, permission);
  for (const permission of ["finance.read", "finance.correct", "payments.write", "invoices.read", "reports.read", "reports.export", "orders.read", "suppliers.read", "products.read", "inventory.read", "members.manage", "audit.read", "migrations.read"]) {
    await assert.rejects(h.auth.requireCompanyPermission(request, 7, permission), error => error.status === 403 && error.code === "permission_denied");
  }
  assert.equal((await h.routes.GET(request)).status, 200);
  assert.equal((await h.routes.POST(h.request("", { companyId: 7, action: "ship" }))).status, 200);
  assert.deepEqual(h.calls, [["read", 7], ["write", 7, 9, "ship"]]);
});

test("real membership guard rejects cross-company requests, inactive membership and revoked permissions", async () => {
  const h = setup();
  assert.equal((await h.routes.GET(h.request("&companyId=8"))).status, 400);
  const cross = new Request("http://localhost/api/warehouse-workbench?companyId=8", { headers: h.request().headers });
  assert.equal((await h.routes.GET(cross)).status, 403);
  const before = h.calls.length;
  h.state.role = "viewer";
  assert.equal((await h.routes.GET(h.request())).status, 403);
  assert.equal((await h.routes.POST(h.request("", { companyId: 7, action: "receive" }))).status, 403);
  h.state.role = "warehouse"; h.state.active = false;
  assert.equal((await h.routes.GET(h.request())).status, 403);
  assert.equal(h.calls.length, before, "no business read or write occurs after revocation");
});

test("finance retains financial duties without stock mutations or member management; operator has no finance module", async () => {
  const h = setup("finance");
  for (const permission of ["finance.read", "finance.correct", "payments.write", "invoices.read", "invoices.issue", "reports.read"]) await h.auth.requireCompanyPermission(h.request(), 7, permission);
  for (const permission of ["warehouse.write", "inventory.write", "members.manage", "employees.read", "records.correct", "crm.read", "quotations.read"]) await assert.rejects(h.auth.requireCompanyPermission(h.request(), 7, permission), e => e.status === 403);
  h.state.role = "operator";
  for (const permission of ["finance.read", "payments.write", "invoices.read", "reports.read"]) await assert.rejects(h.auth.requireCompanyPermission(h.request(), 7, permission), e => e.status === 403);
  h.state.role = "admin";
  for (const permission of h.auth.COMPANY_PERMISSIONS) await h.auth.requireCompanyPermission(h.request(), 7, permission);
});

test("workbench rejects cross-origin and oversized requests before business mutation", async () => {
  const h = setup();
  assert.equal((await h.routes.POST(h.request("", { companyId: 7 }, "http://evil.example"))).status, 403);
  assert.equal((await h.routes.POST(h.request("", { companyId: 7, junk: "x".repeat(131073) }))).status, 413);
  assert.equal(h.calls.length, 0);
});

test("warehouse DTO allowlists drop nested prices, costs, banking, tax, notes and future unknown fields", () => {
  const secret = "TEST_HIDE";
  const sensitive = { unitCost: secret, averageCost: secret, stockCost: secret, costDelta: secret, unitPrice: secret, amountIncludingTax: secret, taxRate: secret, bankAccount: secret, notes: secret, history: [{ financial: secret }], futureFinancialField: secret };
  const row = { id: 11, orderNumber: "PO-1", customerName: "客户", supplierName: "供应商", status: "approved", revision: 2, orderDate: "2026-01-01", warehouseId: 3, warehouseName: "仓库", productId: 5, productCode: "P-1", productName: "商品", unit: "个", batchNumber: "B1", quantityOnHand: "10", quantityReserved: "2", availableQuantity: "8", quantityDelta: "3", remainingQuantity: "5", ...sensitive, lines: [{ id: 21, productId: 5, productCode: "P-1", productName: "商品", unit: "个", remainingQuantity: "5", ...sensitive }] };
  for (const result of [warehouseStock(row), warehouseMovement(row), warehouseTask(row, "shipping"), warehouseTask(row, "receiving")]) assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(warehouseTask(row, "receiving").lines[0].remainingQuantity, "5");
});

test("financial endpoints require finance.read even when a user can view reports", async () => {
  const h = setup("viewer");
  h.auth.COMPANY_ROLES.find(role => role.key === "viewer").permissions.push("reports.read");
  await h.auth.requireCompanyPermission(h.request(), 7, "reports.read");
  for (const file of ["app/api/settlements/route.ts", "app/api/settlement-payments/route.ts", "app/api/settlement-account-ledger/route.ts", "lib/cash-accounts-http.ts", "lib/settlement-bills-http.ts"]) {
    const code = await source(file);
    const deps = {};
    // Load the real route with only downstream business dependencies stubbed.
    for (const match of code.matchAll(/from "([^"]+)"/g)) {
      const name = match[1];
      deps[name] = name.endsWith("/auth") || name === "./auth" ? h.auth
        : name.endsWith("/runtime") ? { ensureDatabase: async () => { throw new Error("unauthorized database access"); }, jsonError: e => Response.json({ error: e.message }, { status: e.status || 500 }) }
        : name.endsWith("enterprise-api-security") ? security
        : name.includes("input") || name.endsWith("settlement-account-ledger") ? new Proxy({}, { get: (_target, key) => String(key).startsWith("parse") ? () => ({ companyId: 7 }) : () => { throw new Error("unauthorized service access"); } })
        : {};
    }
    const reader = load(code, deps);
    const handler = reader.GET || reader.cashAccountsGet || reader.settlementBillsGet;
    const response = await handler(h.request());
    assert.equal(response.status, 403, file);
    assert.ok(code.includes('"finance.read"'), `${file} must use financial permission`);
  }
});

test("warehouse service returns safe DTOs for first mutations and saved response replays and denies unexpected actions", async () => {
  const code = await source("lib/warehouse-workbench-service.ts"), h = setup(), calls = [];
  const unsafe = { id: 19, orderNumber: "PO-19", supplierName: "供应商", customerName: "客户", status: "partial_received", revision: 3, orderDate: "2026-01-01", unitCost: "SECRET", amountIncludingTax: "SECRET", bankAccount: "SECRET", notes: "SECRET", lines: [{ id: 22, productId: 5, productCode: "P-1", productName: "商品", unit: "个", remainingQuantity: "2", unitPrice: "SECRET" }] };
  const projections = await import("../lib/warehouse-workbench-model.ts");
  for (const replayed of [false, true]) {
    const writer = async (_db, companyId, actor, body) => { calls.push({ companyId, actor, body }); return { order: unsafe, receipt: { unitCost: "SECRET" }, replayed }; };
    const service = load(code, { "./auth": h.auth, "./enterprise-api-security": security, "./inventory-ledger-service": {}, "./sales-fulfillment-service": { mutateSalesFulfillment: writer }, "./purchasing-service": { mutatePurchasing: writer }, "./warehouse-workbench-model": projections });
    for (const action of ["receive", "ship"]) {
      const body = { companyId: 7, action, requestId: "same-original-request", id: 19, revision: 2, warehouseId: 3, businessDate: "2026-01-02", lines: [{ [action === "ship" ? "orderItemId" : "purchaseOrderLineId"]: 22, quantity: "1", batchNumber: "B1" }] };
      const response = await service.mutateWarehouseWorkbench({}, 7, { id: 9, displayName: "仓库" }, body);
      assert.equal(response.replayed, replayed); assert.equal(response.task.id, 19);
      assert.equal(JSON.stringify(response).includes("SECRET"), false);
      assert.equal(calls.at(-1).body.requestId, "same-original-request");
      assert.equal(calls.at(-1).body.action, action);
      assert.equal(calls.at(-1).body.notes, "仓库作业台登记");
      if (action === "receive") assert.equal(Object.hasOwn(calls.at(-1).body, "warehouseId"), false);
    }
    for (const patch of [{ action: "approve" }, { unitPrice: "1" }, { amount: "100" }, { notes: "SECRET" }]) {
      const before = calls.length;
      await assert.rejects(service.mutateWarehouseWorkbench({}, 7, { id: 9 }, { companyId: 7, action: "ship", ...patch }));
      assert.equal(calls.length, before);
    }
  }
});

test("warehouse quantity reads and receiving tasks stay tenant scoped and never expose service costs", async () => {
  const h = setup(), code = await source("lib/warehouse-workbench-service.ts"), projections = await import("../lib/warehouse-workbench-model.ts");
  const events = [];
  const database = { prepare(sql) { let args; return { bind(...values) { args = values; return this; }, async all() { events.push({ sql, args }); if (sql.includes("FROM warehouses")) return { results: [{ id: 3, code: "W1", name: "仓库", batch_managed: 1 }] }; throw new Error(sql); } }; } };
  const service = load(code, { "./auth": h.auth, "./enterprise-api-security": security, "./warehouse-workbench-model": projections,
    "./inventory-ledger-service": { getInventoryLedger: async (_db, companyId, params) => { assert.equal(companyId, 7); assert.equal(params.get("q"), "商品"); assert.equal(params.has("unitCost"), false); return { total: 1, page: 1, rows: [{ id: 1, warehouseId: 3, productId: 5, productCode: "P1", productName: "商品", averageCost: "SECRET", stockCost: "SECRET", unitCost: "SECRET", costDelta: "SECRET" }] }; } },
    "./sales-fulfillment-service": {},
    "./purchasing-service": { getPurchaseOrder: async (_db, companyId, id, includeHistory) => { assert.equal(companyId, 7); assert.equal(id, 19); assert.equal(includeHistory, false); return { id, orderNumber: "PO-19", supplierName: "供应商", status: "approved", unitPrice: "SECRET", receipts: [{ amountIncludingTax: "SECRET" }], lines: [{ id: 22, productId: 5, productName: "商品", remainingQuantity: "2", unitPrice: "SECRET" }] }; } },
  });
  for (const mode of ["balances", "movements", "receiving"]) {
    const value = await service.getWarehouseWorkbench(database, 7, new URLSearchParams({ mode, q: "商品", ...(mode === "receiving" ? { id: "19" } : {}) }));
    assert.equal(JSON.stringify(value).includes("SECRET"), false);
    if (mode === "receiving") assert.equal(value.task.lines[0].id, 22);
  }
  for (const event of events) { assert.match(event.sql, /company_id=\?/); assert.equal(event.args[0], 7); }
});

test("actual section rules hide finance from warehouse and hide unrelated modules from finance", async () => {
  const page = await source("app/page.tsx");
  const ast = ts.createSourceFile("page.tsx", page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "isSectionAllowed");
  assert.ok(declaration);
  const code = ts.transpileModule(`${declaration.getText(ast)}\nexports.allowed=isSectionAllowed`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const exported = {};
  vm.runInNewContext(code, { exports: exported, financeWorkspaceView });
  const h = setup();
  const allowed = (role, section) => { const p = h.auth.permissionsForRole(role); return exported.allowed(section, x => p.includes(x), (...xs) => xs.some(x => p.includes(x))); };
  for (const section of ["dashboard", "inventory", "warehouse-locations", "inventory-transfers", "inventory-stocktakes", "inventory-documents", "purchase-receipts", "sales-fulfillment"]) assert.equal(allowed("warehouse", section), true, section);
  assert.equal(allowed("warehouse", "account"), true);
  for (const section of ["settlement-receivables", "settlement-payables", "settlement-payments", "cash-accounts", "cash-ledger", "tax", "reports", "orders", "purchasing", "production", "system", "hr-employees", "crm", "quotations"]) assert.equal(allowed("warehouse", section), false, section);
  for (const section of ["settlement-receivables", "settlement-payables", "settlement-payments", "cash-accounts", "cash-ledger", "tax", "reports", "orders", "customers"]) assert.equal(allowed("finance", section), true, section);
  for (const section of ["inventory", "purchasing", "production", "system", "hr-employees", "crm", "quotations", "migrations"]) assert.equal(allowed("finance", section), false, section);
});

test("warehouse renders quantity and movement views, and receiving/shipping forms without financial columns", async () => {
  const text = await source("app/components/WarehouseWorkbench.tsx");
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const dates = await import("../lib/business-date.ts");
  const task = { id: 19, orderNumber: "DOC-19", partnerName: "往来方", status: "approved", revision: 2, warehouseId: 3, warehouseName: "主仓", remainingQuantity: "5", lines: [{ id: 22, productId: 5, productCode: "P-1", productName: "测试商品", unit: "个", remainingQuantity: "5" }] };
  for (const mode of ["balances", "movements", "receiving", "shipping"]) {
    const data = { rows: [{ id: 1, productCode: "P-1", productName: "测试商品", warehouseName: "主仓", batchNumber: "B-1", unit: "个", quantityOnHand: "8", quantityReserved: "3", availableQuantity: "5" }], movements: [{ id: 2, documentNumber: "IN-1", businessDate: "2026-01-01", productCode: "P-1", productName: "测试商品", warehouseName: "主仓", batchNumber: "B-1", quantityDelta: "8", movementType: "purchase_receipt" }], tasks: [task], warehouses: [{ id: 3, code: "W-1", name: "主仓", batchManaged: true }], total: 1, pageSize: 20 };
    const states = [mode, "", "", 1, data, false, 0, "", ["receiving", "shipping"].includes(mode) ? task : null]; let index = 0;
    const hooks = { useState(initial) { const value = index < states.length ? states[index] : typeof initial === "function" ? initial() : initial; index++; return [value, () => {}]; }, useRef(value) { return { current: value }; }, useEffect() {} };
    const exports = {};
    vm.runInNewContext(code, { exports, require: name => ({ react: hooks, "react/jsx-runtime": jsx, "./WarehouseOperationsPage.module.css": { default: {} }, "../../lib/business-date": dates, "./GuardedModalLayer": { default: ({ children }) => React.createElement("div", null, children), notifyWorkspaceFormSaved() {} } })[name] });
    const html = renderToStaticMarkup(exports.default({ companyId: 7, userId: 9, permissions: ["warehouse.read", "warehouse.write"] }));
    assert.match(html, /库存管理/); assert.match(html, /测试商品/);
    assert.doesNotMatch(html, /单位成本|库存成本|含税金额|未税金额|开户行|银行账号|应收账款|应付账款/);
    if (["receiving", "shipping"].includes(mode)) { assert.match(html, /本次数量/); assert.match(html, /批次/); assert.match(html, /业务日期/); }
  }
});


test("warehouse operation projections remove financial fields from lists, details and replay replies", async () => {
  const { warehouseOperationResponse } = await import("../lib/warehouse-operations-model.ts");
  const secret = "TEST_HIDE";
  const row = { id: 1, revision: 2, status: "draft", unitCost: secret, averageCost: secret, notes: secret, reason: secret, customValues: { cost: secret }, history: [secret], stockCostDifference: secret, lines: [{ id: 2, productId: 3, quantity: "5", countedQuantity: "4", unitCost: secret, costAmount: secret, differenceCost: secret, customValues: { cost: secret } }], movements: [{ id: 3, quantityDelta: "1", unitCost: secret, costDelta: secret }] };
  for (const [kind, many, one] of [["transfers", "transfers", "transfer"], ["stocktakes", "stocktakes", "stocktake"], ["documents", "documents", "document"], ["locations", "rows", "location"]]) {
    const value = warehouseOperationResponse({ [many]: [row], [one]: row, replayed: true, stock: [{ productId: 3, availableQuantity: "5", averageCost: secret }], options: { warehouses: [{ id: 7, code: "W", name: "仓库", bankAccount: secret }] } }, kind);
    assert.doesNotMatch(JSON.stringify(value), /SECRET-COST/);
    assert.equal(value.detail.lines[0].quantity, "5");
    assert.equal(value.replayed, true);
  }
});


test("warehouse dashboard renders safe task counts and all warehouse shortcuts", async () => {
  const text = await source("app/components/WarehouseDashboard.tsx");
  const states = [{ stock: { total: 8, warehouses: [{ id: 3 }] }, shipping: { total: 2, tasks: [{ id: 1, orderNumber: "SO-PENDING", partnerName: "客户", remainingQuantity: "3" }] }, receiving: { total: 1, tasks: [] } }, "", 0, false]; let index = 0;
  const hooks = { useState: () => [states[index++], () => {}], useEffect() {} };
  const Icon = () => null;
  const exports = load(ts.transpileModule(text, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX } }).outputText, { react: hooks, "react/jsx-runtime": jsx, "lucide-react": { ArrowRight: Icon, Boxes: Icon, ClipboardList: Icon, PackageCheck: Icon, RefreshCw: Icon, Send: Icon }, "./WarehouseDashboard.module.css": { default: {} } });
  const html = renderToStaticMarkup(exports.default({ companyId: 7, navigate() {} }));
  for (const label of ["启用仓库", "库存记录", "待收货采购单", "待发货销售单", "SO-PENDING", "去处理", "全部任务", "暂无待处理任务"]) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /单位成本|库存成本|销售金额|应收账款|开户行|银行账号/);
  assert.doesNotMatch(text, /\/api\/(reports|orders|settlements|inventory)\?/);
  const page = await source("app/page.tsx");
  assert.match(page, /warehouseOnly && <WarehouseDashboard/);
  assert.match(page, /workbench-shortcuts/);
  assert.match(page, /workbench-configure/);
  assert.match(page, /if \(can\("warehouse.read"\) && !can\("inventory.read"\)\) return "dashboard"/);
});
