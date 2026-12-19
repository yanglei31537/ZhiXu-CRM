import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import vm from "node:vm";

const source = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");
const parsePage = page => ts.createSourceFile("app/page.tsx", page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function descendants(node, predicate) {
  const found = [];
  function visit(current) { if (predicate(current)) found.push(current); ts.forEachChild(current, visit); }
  visit(node); return found;
}
function assertComponentProps(page, componentName, expected) {
  const ast = parsePage(page);
  const components = descendants(ast, node => ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === componentName);
  assert.equal(components.length, 1, `${componentName} must have exactly one integration`);
  const attributes = components[0].attributes.properties;
  for (const [name, expression] of Object.entries(expected)) {
    const matches = attributes.filter(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(ast) === name);
    assert.equal(matches.length, 1, `${componentName}.${name} must be passed once`);
    assert.ok(ts.isJsxExpression(matches[0].initializer), `${componentName}.${name} must be a live expression`);
    assert.equal(matches[0].initializer.expression?.getText(ast), expression, `${componentName}.${name} must preserve its exact scope or capability`);
  }
}
function assertBusinessTargetIdentity(page) {
  const ast = parsePage(page);
  const forwarder = descendants(ast, node => ts.isFunctionDeclaration(node) && node.name?.text === "openBusinessTarget");
  assert.equal(forwarder.length, 1);
  assert.match(forwarder[0].getText(ast), /if \(!isSectionAllowed\(next, can, canAny\)\) return false/);
  assert.match(forwarder[0].getText(ast), /requestBusinessWindow\(\{ \.\.\.target, module: next \}\)/);
  assert.match(forwarder[0].getText(ast), /applyDesktopTarget\(\{ \.\.\.target, module: next \}\)/);
  const owner = descendants(ast, node => ts.isFunctionDeclaration(node) && node.name?.text === "applyDesktopTarget");
  assert.equal(owner.length, 1);
  const updates = descendants(owner[0], node => ts.isCallExpression(node) && node.expression.getText(ast) === "setBusinessTargets");
  assert.equal(updates.length, 1);
  const targets = descendants(updates[0], node => ts.isPropertyAssignment(node) && ts.isComputedPropertyName(node.name) && node.name.expression.getText(ast) === "next");
  assert.equal(targets.length, 1);
  assert.ok(ts.isObjectLiteralExpression(targets[0].initializer));
  const properties = targets[0].initializer.properties;
  assert.ok(properties.every(property => ts.isPropertyAssignment(property)), "target identity cannot be overwritten by a spread");
  const fields = new Map(properties.map(property => [property.name.getText(ast), property.initializer.getText(ast)]));
  assert.equal(fields.size, properties.length, "target identity fields cannot be assigned twice");
  for (const field of ["id", "warehouseId", "customerId", "orderId", "accountId", "paymentId", "entity"]) {
    assert.equal(fields.get(field), `target.${field}`, `${field} must retain its own identifier, not another target ID`);
  }
  assert.equal(fields.get("requestKey"), "detailSequence.current");
}

test("shell exposes permission-filtered domain and module navigation", async () => {
  const [page, css] = await Promise.all([source("app/page.tsx"), source("app/globals.css")]);

  for (const section of ["products", "organization", "inventory", "migrations", "custom-modules"]) {
    assert.match(page, new RegExp(`type Section = [^;]+\\"${section}\\"`), `${section} must be a registered section`);
    assert.match(page, new RegExp(`section === \\"${section}\\"`), `${section} must have a render branch`);
  }

  for (const permission of [
    "products.read",
    "departments.read",
    "employees.read",
    "inventory.read",
    "migrations.read",
    "custom_fields.read",
  ]) {
    assert.ok(page.includes(`"${permission}"`), `${permission} must gate navigation`);
  }

  for (const label of [
    "工作台",
    "销售",
    "采购",
    "仓储",
    "财务",
    "基础资料",
    "数据中心",
    "系统",
  ]) {
    assert.match(page, new RegExp(`label: \\"${label}\\"`), `${label} navigation group is missing`);
  }

  assert.match(page, /const allowedNavGroups = navGroups[\s\S]+isSectionAllowed/);
  assert.match(page, /className="domain-rail" aria-label="一级业务域"/);
  assert.match(page, /className="module-sidebar" aria-label=/);
  assert.match(page, /className="module-nav" aria-label="二级模块导航"/);
  assert.match(page, /className="module-breadcrumb" aria-label="当前位置"/);
  assert.match(css, /\.domain-rail/);
  assert.match(css, /\.module-sidebar/);
  assert.match(css, /\.module-nav/);
  assert.match(css, /\.enterprise-shell\.is-module-collapsed/);
  assert.match(css, /\.enterprise-shell\.is-module-collapsed \.module-sidebar\{[^}]*visibility:hidden;[^}]*pointer-events:none\}/);
  assert.match(css, /@media \(max-width:1366px\)/);
  assert.match(css, /@media \(max-width:900px\)[\s\S]+\.enterprise-shell \.nav-overlay\{position:fixed;inset:0;border:0;background:[^;]+;z-index:25\}/);
  assert.match(css, /\.navigation-shell,\.enterprise-shell\.is-module-collapsed \.navigation-shell\{[^}]*visibility:hidden;[^}]*transform:translateX\(-102%\)/);
  assert.match(css, /@media \(max-width:900px\)[\s\S]+\.navigation-shell,\.enterprise-shell\.is-module-collapsed \.navigation-shell\{[^}]*visibility:hidden/);
  assert.match(css, /\.navigation-shell\.mobile-open\{visibility:visible;transform:translateX\(0\)/);
  assert.match(css, /@media \(max-width:900px\)[\s\S]+\.enterprise-shell\.is-module-collapsed \.module-sidebar\{[^}]*visibility:inherit;[^}]*pointer-events:auto\}/);
});

test("module navigation supports safe hash history without bypassing permissions", async () => {
  const page = await source("app/page.tsx");
  const secureStart = page.indexOf("function SecureApplication");
  const secureEnd = page.indexOf("function normalizeSession", secureStart);
  const shell = page.slice(secureStart, secureEnd);

  assert.match(shell, /window\.location\.hash\.replace/);
  assert.match(shell, /isSectionAllowed\(candidate, can, canAny\)/);
  assert.match(shell, /else if \(!standalone\) \{[\s\S]+const fallback = firstAllowedSection\(can, canAny\);[\s\S]+window\.history\.replaceState\(null, "", `#\/\$\{fallback\}`\);/);
  assert.match(shell, /readDesktopWindowTarget\(window.location.search, window.location.hash\)/);
  assert.match(shell, /window\.history\[replace \? "replaceState" : "pushState"\]\(null, "", `\$\{url.pathname\}\$\{url.search\}\$\{url.hash\}`\)/);
  assert.match(shell, /standalone && candidate !== standaloneModule/);
  assert.match(shell, /window\.addEventListener\("popstate"/);
  assert.match(shell, /window\.addEventListener\("hashchange"/);
});

test("account stays in the footer and system settings is not duplicated there", async () => {
  const page = await source("app/page.tsx");
  const secureStart = page.indexOf("function SecureApplication");
  const secureEnd = page.indexOf("function normalizeSession", secureStart);
  const shell = page.slice(secureStart, secureEnd);

  assert.match(shell, /className="sidebar-bottom module-sidebar-bottom"[\s\S]+aria-label="我的账号"/);
  assert.doesNotMatch(shell, /className="sidebar-bottom module-sidebar-bottom"[\s\S]{0,300}navigate\("system"\)/);
  assert.doesNotMatch(page, /badge: "4"/);
});

test("default landing page and backend loading follow the user's actual permissions", async () => {
  const page = await source("app/page.tsx");

  assert.match(page, /function firstAllowedSection/);
  assert.match(page, /useState<Section>\(initialSection\)/);
  assert.match(page, /const initialSection = \(\) => \{[^\n]+isSectionAllowed\(candidate, can, canAny\) \? candidate : firstAllowedSection\(can, canAny\)/);
  assert.match(page, /const canReadBackend = Boolean\(selectedCompany\?\.permissions.some\(permission => \["reports.read", "customers.read", "orders.read", "reviews.read", "invoices.read"\].includes\(permission\)\)\)/);
  assert.match(page, /<BackendProvider[^>]+enabled=\{canReadBackend\}/);
  assert.match(page, /permissions=\{selectedCompany\.permissions\}/);
  assert.match(page, /if \(canReadBootstrap\)[\s\S]+\/api\/orders\?companyId=[\s\S]+\/api\/reviews\?companyId=/);
  assert.doesNotMatch(page, /enabled=\{accessValue\.can\("reports\.read"\)\}/);
});

test("enterprise modules receive company scope and capability flags", async () => {
  const page = await source("app/page.tsx");

  assert.match(page, /<ProductsPage companyId=\{company\.id\} canReadProducts=\{can\("products\.read"\)\} canWriteProducts=\{can\("products\.write"\)\} canReadSuppliers=\{can\("suppliers\.read"\)\} canWriteSuppliers=\{can\("suppliers\.write"\)\}/);
  assertComponentProps(page, "OrganizationPage", {
    companyId: "company.id", view: "organizationView", preferenceOwnerKey: "String(user.id)",
    canReadDepartments: 'can("departments.read")', canWriteDepartments: 'can("departments.write")',
    canReadEmployees: 'can("employees.read")', canWriteEmployees: 'can("employees.write")',
    canManageCustomFields: 'can("custom_fields.manage")',
  });
  assertComponentProps(page, "InventoryPage", {
    companyId: "company.id",
    targetWarehouseId: "businessTargets.inventory?.warehouseId",
    targetRequestKey: "businessTargets.inventory?.requestKey",
    canCreateWarehouse: 'can("inventory.write")',
    canPostAdjustment: 'can("inventory.adjust") && can("inventory.approve")',
    onOpenInventoryDocument: 'id => openBusinessTarget({ module: "inventory-documents", id })',
  });
  assert.match(page, /section === "inventory" && can\("inventory\.read"\) && <InventoryPage/);
  assert.match(page, /section === "migrations" && can\("migrations\.read"\) && <MigrationWorkspace companyId=\{company\.id\} permissions=\{company\.permissions\} onOpenInventoryOpening=/);
  assert.doesNotMatch(page,/id: "custom-fields"|<CustomFieldsPage/);
  assert.match(page,/<FieldScope companyId=\{company\.id\} canManage=\{can\("custom_fields\.manage"\)\}/);
});

test("inventory opening has an independent warehouse window and bidirectional source navigation", async () => {
  const page = await source("app/page.tsx");
  assert.match(page, /\{ id: "inventory-opening", label: "库存期初", icon: ClipboardCheck \}/);
  assert.match(page, /if \(section === "inventory-opening"\) return can\("inventory\.read"\)/);
  assert.match(page, /<InventoryOpeningPage companyId=\{company\.id\} permissions=\{company\.permissions\} targetId=\{businessTargets\["inventory-opening"\]\?\.id\}/);
  assert.match(page, /onOpenOpening=\{id => openBusinessTarget\(\{ module: "inventory-opening", id \}\)\}/);
  assert.match(page, /onOpenInventoryDocument=\{id => openBusinessTarget\(\{ module: "inventory-documents", id \}\)\}/);
});

test("purchase receipts have an independent purchase window with truthful source navigation", async () => {
  const page = await source("app/page.tsx");
  assert.match(page, /\{ id: "purchase-receipts", label: "采购收货", icon: PackageCheck \}/);
  assert.match(page, /section === "purchase-receipts" && can\("suppliers\.read"\) && can\("inventory\.read"\) && <PurchaseReceiptsPage/);
  assert.match(page, /<PurchaseReceiptsPage companyId=\{company\.id\} permissions=\{company\.permissions\} targetId=\{businessTargets\["purchase-receipts"\]\?\.id\}/);
  const component = page.match(/<PurchaseReceiptsPage\b[^\n]+/)?.[0];
  for (const [callback, module] of [["onOpenPurchaseOrder", "purchasing"], ["onOpenInventoryDocument", "inventory-documents"], ["onOpenReturn", "returns"], ["onOpenSettlementBill", "settlement-payables"]]) {
    assert.ok(component?.includes(`${callback}={id => openBusinessTarget({ module: "${module}", id })}`));
  }
  assert.ok(page.includes('onOpenReceipt={id => openBusinessTarget({ module: "purchase-receipts", id })}'));
  assert.match(page, /\{ id: "purchasing", label: "采购订单与收货", icon: FileText \}/, "existing receiving entry must remain available");
});

test("sales reservations have their own sales window and never confuse an order ID with a reservation ID", async () => {
  const page = await source("app/page.tsx");
  assert.match(page, /\{ id: "sales-reservations", label: "销售库存预占", icon: ClipboardCheck \}/);
  const salesGroup = page.slice(page.indexOf('{ id: "sales",'), page.indexOf('{ id: "purchase",'));
  assert.ok(salesGroup.includes('id: "sales-reservations"'));
  assert.match(page, /if \(section === "sales-reservations"\) return can\("orders\.read"\) && can\("inventory\.read"\)/);
  const component = page.match(/<SalesReservationsPage\b[^\n]+/)?.[0];
  assert.ok(component);
  for (const prop of ['companyId={company.id}', 'currentUserId={user.id}', 'permissions={company.permissions}',
    'selectedReservationId={businessTargets["sales-reservations"]?.id}', 'selectedOrderId={businessTargets["sales-reservations"]?.orderId}',
    'targetRequestKey={businessTargets["sales-reservations"]?.requestKey}', 'onChanged={() => refreshRequired()}',
    'onOpenSource={target => openBusinessTarget(target)}']) assert.ok(component.includes(prop), prop);
  assert.match(page, /onOpenReservations=\{\(\{ orderId \}\) => openBusinessTarget\(\{ module: "sales-reservations", orderId \}\)\}/);
  assertBusinessTargetIdentity(page);
});

test("warehouse locations have their own window and source navigation retains warehouse rather than location identity", async () => {
  const page = await source("app/page.tsx");
  assert.match(page, /\{ id: "warehouse-locations", label: "仓储位置档案", icon: Building2 \}/);
  assert.match(page, /if \(section === "warehouse-locations"\) return canAny\("inventory\.read", "warehouse\.read"\)/);
  assert.match(page, /section === "warehouse-locations" && can\("inventory\.read"\) && <WarehouseLocationsPage/);
  assertComponentProps(page, "WarehouseLocationsPage", {
    companyId: "company.id", currentUserId: "user.id", permissions: "company.permissions",
    targetId: 'businessTargets["warehouse-locations"]?.id',
    targetRequestKey: 'businessTargets["warehouse-locations"]?.requestKey',
    onChanged: "() => refreshRequired()",
    onOpenWarehouseInventory: '({ warehouseId }) => openBusinessTarget({ module: "inventory", warehouseId })',
  });
  assertBusinessTargetIdentity(page);
});

test("warehouse navigation and actual render branches agree for every combination of warehouse, inventory, supplier and order access", async () => {
  const ast = parsePage(await source("app/page.tsx"));
  const code = ["isSectionAllowed", "renderBusinessPage"].map(name => {
    const functions = descendants(ast, node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.equal(functions.length, 1, name);
    return functions[0].getText(ast);
  }).join("\n") + "\nexport { isSectionAllowed, renderBusinessPage };";
  const program = ts.transpileModule(code, {
    fileName: "page.tsx",
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const roles = ["warehouse.read", "inventory.read", "suppliers.read", "orders.read"];
  const components = ["TablePreferenceScopeProvider", "PurchaseReceiptsPage", "SalesFulfillmentPage", "WarehouseWorkbench",
    "WarehouseLocationsPage", "InventoryDocumentsPage", "WarehouseOperationsPage"];
  const jsx = (type, props) => ({ type, props });
  for (let bits = 0; bits < 16; bits++) {
    const permissions = roles.filter((_, index) => bits & (1 << index));
    const can = key => permissions.includes(key), canAny = (...keys) => keys.some(can);
    const exports = {};
    vm.runInNewContext(program, {
      exports, can, canAny, FieldScope:"FieldScope", user: { id: 4 }, company: { id: 7, permissions }, businessTargets: {}, financeWorkspaceView: () => undefined,
      ...Object.fromEntries(components.map(component => [component, component])),
      require(name) { assert.equal(name, "react/jsx-runtime"); return { jsx, jsxs: jsx }; },
    });
    for (const [section, fullPage, extra, mode] of [
      ["purchase-receipts", "PurchaseReceiptsPage", "suppliers.read", "receiving"],
      ["sales-fulfillment", "SalesFulfillmentPage", "orders.read", "shipping"],
      ["warehouse-locations", "WarehouseLocationsPage", null, "locations"],
      ["inventory-documents", "InventoryDocumentsPage", null, "documents"],
    ]) {
      const full = can("inventory.read") && (!extra || can(extra));
      const allowed = full || can("warehouse.read");
      const context = section + " with " + permissions.join(",");
      assert.equal(exports.isSectionAllowed(section, can, canAny), allowed, context);
      const scope = exports.renderBusinessPage(section).props.children;
      assert.equal(scope.type,"FieldScope");
      assert.equal(scope.props.companyId,7);
      const visible = scope.props.children.filter(Boolean);
      assert.equal(visible.length, Number(allowed), context);
      if (!allowed) continue;
      const [{ type, props }] = visible;
      assert.equal(type, full ? fullPage : extra ? "WarehouseWorkbench" : "WarehouseOperationsPage", context);
      assert.equal(props.companyId, 7);
      assert.equal(props.permissions, permissions);
      if (!full) {
        assert.equal(props.userId, 4);
        assert.equal(extra ? props.initialMode : props.kind, mode, context);
      }
    }
  }
});

test("integration assertions reject weakened capabilities and cross-kind target identifier substitutions", async () => {
  const page = await source("app/page.tsx");
  const inventoryExpected = { companyId: "company.id", targetWarehouseId: "businessTargets.inventory?.warehouseId", canPostAdjustment: 'can("inventory.adjust") && can("inventory.approve")' };
  assert.throws(() => assertComponentProps(page.replace('canPostAdjustment={can("inventory.adjust") && can("inventory.approve")}', 'canPostAdjustment={can("inventory.adjust")}'), "InventoryPage", inventoryExpected));
  assert.throws(() => assertComponentProps(page.replace('targetWarehouseId={businessTargets.inventory?.warehouseId}', 'targetWarehouseId={businessTargets.inventory?.id}'), "InventoryPage", inventoryExpected));
  for (const field of ["warehouseId", "orderId", "accountId", "paymentId"]) {
    const needle = `${field}: target.${field}`;
    assert.ok(page.includes(needle), `the real ${field} integration must be exercised`);
    assert.throws(() => assertBusinessTargetIdentity(page.replace(needle, `${field}: target.id`)), `${field} must not accept a different kind of target ID`);
  }
});
