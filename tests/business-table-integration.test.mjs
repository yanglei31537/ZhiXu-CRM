import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import { settlementSourceTarget } from "../lib/business-source-navigation.ts";

const files = ["PurchasingPage", "SalesFulfillmentPage", "SettlementsPage", "ReturnsPage"];
const source = Object.fromEntries(await Promise.all(files.map(async name => [name, await readFile(new URL(`../app/components/${name}.tsx`, import.meta.url), "utf8")])));
// Evaluate the real table helpers so a table render cannot silently use a stale test stub.
const purchasingHelperNames = ["scaled", "quantityText", "remainingQuantity", "canEndRemaining", "overdueArrival"];
const purchasingAst = ts.createSourceFile("PurchasingPage.tsx", source.PurchasingPage, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const purchasingFunctions = purchasingAst.statements.filter(node => ts.isFunctionDeclaration(node) && purchasingHelperNames.includes(node.name?.text));
assert.equal(purchasingFunctions.length, purchasingHelperNames.length, "all real purchasing quantity and overdue helpers must be loaded");
const purchasingHelpers = {};
vm.runInNewContext(ts.transpileModule(`${purchasingFunctions.map(node => node.getText(purchasingAst)).join("\n")}\nexport { ${purchasingHelperNames.join(", ")} };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: purchasingHelpers });
const jsx = (type, props) => ({ type, props });
const fixture = { id: 41, orderNumber: "PO-41", returnNumber: "RT-41", billNumber: "AR-41", supplierName: "供应商", customerName: "客户", partyName: "往来方", warehouseName: "仓库",
  orderDate: "2026-01-02", expectedDate: "2026-01-05", businessDate: "2026-01-02", dueDate: "2026-01-05", quantity: "10.000001", receivedQuantity: "2", shippedQuantity: "3",
  amountIncludingTax: "123.45", amount: "123.45", creditAmount: "3.45", netAmount: "120.00", paidAmount: "20.00", remainingAmount: "100.00", refundDueAmount: "0.00",
  status: "partial", fulfillmentStatus: "partial_shipped", financialStatus: "credited", itemCount: 3, unmatchedLineCount: 1,
  sourceType: "purchase_receipt", sourceId: 77, sourceInventoryDocumentId: 98, sourceNumber: "IN-98", code: "BANK1", name: "资金账户", accountType: "bank", currency: "CNY", recordedInflow: "1.00", recordedOutflow: "2.00", recordedNetMovement: "-1.00" };
function tableElements(name) {
  const ast = ts.createSourceFile(`${name}.tsx`, source[name], ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), result = [];
  function visit(node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "ConfigurableDataTable") result.push(node.getText(ast));
    ts.forEachChild(node, visit);
  }
  visit(ast); return result;
}
function evaluate(element, extra = {}) {
  const opened = [], navigated = [], exports = {}, style = new Proxy({}, { get: (_target, key) => String(key) });
  const context = { exports, ConfigurableDataTable: "configurable-table", data: { orders: [fixture], bills: [fixture], returns: [fixture] }, accounts: [fixture], loading: false,
    FieldSetupButton:"fieldSetup", PackageCheck: "icon", Truck: "icon", Wallet: "icon", Undo2: "icon", styles: style, ledger: style, query: "", status: "", canWrite: true,
    kind: "sales_return", tab: "payable", billName: "应付", today: "2026-02-01", permissions: ["inventory.read", "orders.read", "finance.read"],
    openCreate() {}, openDetail: id => { opened.push(id); }, setLedgerAccountId: id => { opened.push(id); }, usable: () => true, busyRef: { current: false }, requestIdentity: { current: null }, hasPendingForm: () => false, money: value => `¥${value}`, cents: value => BigInt(value.split(".").join("")),
    STATUS: { partial: "部分收货" }, ORDER_STATUS: { partial: "待完成" }, FULFILLMENT: { partial_shipped: "部分发货" }, BILL_STATUS: { partial: "部分结清" }, SOURCE_LABEL: { purchase_receipt: "采购收货单" }, financialLabel: () => "已抵减",
    ...purchasingHelpers, settlementSourceTarget, sourceLink: (label, target) => jsx("button", { children: label, onClick: () => navigated.push(target) }),
    require: name => { assert.equal(name, "react/jsx-runtime"); return { jsx, jsxs: jsx, Fragment: "fragment" }; }, ...extra };
  const js = ts.transpileModule(`export const table = (${element});`, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(js, context);
  return { table: exports.table, opened, navigated };
}
function descendants(node) { return !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(descendants) : [node, ...descendants(node.props?.children)]; }

for (const name of files) test(`${name}: configurable main tables preserve row keys, required identity and real detail actions`, () => {
  const elements = tableElements(name);
  assert.equal(elements.length, name === "SettlementsPage" ? 2 : 1);
  for (const element of elements) {
    const { table, opened } = evaluate(element), { columns, rowKey, rows } = table.props;
    assert.equal(rowKey, "id"); assert.equal(rows[0].id, 41);
    assert.equal(new Set(columns.map(column => column.key)).size, columns.length);
    assert.ok(columns[0].requiredVisible);
    assert.ok(columns.every(column => column.defaultWidth >= 70 && !/^\d+$/.test(column.key)));
    for (const column of columns) assert.notEqual(column.render(fixture, 0), undefined, column.key);
    const actions = columns.find(column => column.key === "actions");
    if (actions) { assert.equal(actions.requiredVisible, true); assert.equal(actions.allowFreeze, false); actions.render(fixture, 0).props.onClick(); assert.deepEqual(opened, [41]); }
  }
});

test("purchasing real table renders exact remaining quantities and stops overdue warnings after closing", () => {
  const { table } = evaluate(tableElements("PurchasingPage")[0]);
  const expected = table.props.columns.find(column => column.key === "expectedDate");
  const remaining = table.props.columns.find(column => column.key === "remainingQuantity");
  const pending = { ...fixture, status: "partial_received", quantity: "999999999999.123456", receivedQuantity: "999999999998.123455" };
  assert.equal(remaining.render(pending, 0), "1.000001");
  assert.ok(descendants(expected.render(pending, 0)).some(node => node.props?.children === "到货逾期（仍有待收）"));
  const closed = { ...pending, status: "closed", closedQuantity: "1.000001", remainingQuantity: "0.000000" };
  assert.equal(remaining.render(closed, 0), "0.000000");
  const closedNodes = descendants(expected.render(closed, 0));
  assert.ok(closedNodes.some(node => node.props?.children === "剩余交付已结束"));
  assert.ok(!closedNodes.some(node => node.props?.children === "到货逾期（仍有待收）"));
  for (const status of ["draft", "received", "cancelled"]) {
    assert.ok(!descendants(expected.render({ ...pending, status }, 0)).some(node => node.props?.children === "到货逾期（仍有待收）"));
  }
});

test("receivable/payable and sales/purchase returns keep separate layouts, not row-specific preferences", () => {
  const bills = tableElements("SettlementsPage")[1], returns = tableElements("ReturnsPage")[0];
  assert.equal(evaluate(bills, { tab: "payable" }).table.props.tableId, "settlements.payable");
  assert.equal(evaluate(bills, { tab: "receivable" }).table.props.tableId, "settlements.receivable");
  assert.equal(evaluate(returns, { kind: "sales_return" }).table.props.tableId, "returns.sales");
  assert.equal(evaluate(returns, { kind: "purchase_return" }).table.props.tableId, "returns.purchase");
});

test("configurable financial source column still opens the resolved original document", () => {
  const { table, navigated } = evaluate(tableElements("SettlementsPage")[1]);
  const content = table.props.columns.find(column => column.key === "sourceNumber").render(fixture, 0);
  descendants(content).find(node => node.type === "button").props.onClick();
  assert.deepEqual(navigated, [{ module: "inventory-documents", id: 98 }]);
});

test("actual settlement source handler preserves detail on declined navigation and never bypasses pending forms", () => {
  const ast = ts.createSourceFile("SettlementsPage.tsx", source.SettlementsPage, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let helper;
  function visit(node) { if (ts.isFunctionDeclaration(node) && node.name?.text === "sourceLink") helper = node.getText(ast); ts.forEachChild(node, visit); }
  visit(ast); assert.ok(helper);
  for (const accepted of [false, true, undefined]) for (const blocked of [false, true]) {
    const calls = [], exports = {}, target = { module: "purchase-receipts", id: 77 };
    vm.runInNewContext(ts.transpileModule(`${helper}\nexport { sourceLink };`, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
      exports, busy: false, mode: "detail", styles: { link: "link" }, usable: () => true, busyRef: { current: false }, requestIdentity: { current: null }, hasPendingForm: () => blocked,
      onOpenSource(value) { calls.push(["target", value]); return accepted; }, notifyWorkspaceNavigation() { calls.push(["accepted"]); }, closeModal() { calls.push(["closed"]); },
      require: name => { assert.equal(name, "react/jsx-runtime"); return { jsx, jsxs: jsx }; },
    });
    exports.sourceLink("收货", target).props.onClick();
    assert.deepEqual(calls, blocked ? [] : accepted === false ? [["target", target]] : [["target", target], ["accepted"], ["closed"]]);
  }
});

test("all business windows receive company and signed-in user scope while server filters and exports remain independent", async () => {
  const root = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.match(root, /const next = canonicalFinanceSection\(target\.module/);
  const ast = ts.createSourceFile("page.tsx", root, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let renderer;
  function findRenderer(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "renderBusinessPage") renderer = node;
    ts.forEachChild(node, findRenderer);
  }
  findRenderer(ast);
  assert.ok(renderer);
  assert.match(renderer.getText(ast), /const financeView = financeWorkspaceView\(section\)/);
  const returns = renderer.body.statements.filter(ts.isReturnStatement);
  assert.equal(returns.length, 1);
  const provider = returns[0].expression.openingElement;
  assert.equal(provider.tagName.getText(ast), "TablePreferenceScopeProvider");
  const scope = provider.attributes.properties.find(attribute => attribute.name?.getText(ast) === "scope");
  assert.equal(scope.initializer.expression.getText(ast), "{ companyId: company.id, userId: user.id }");
  for (const name of files) assert.ok(returns[0].expression.getText(ast).includes("<" + name + " "), name + " must be inside the company and user scope");
  for (const name of files) {
    assert.match(source[name], /<OperationsExportButton companyId=\{companyId\}/);
    assert.match(source[name], /aria-label="跳转页码"/);
    assert.doesNotMatch(source[name], /columnOrder.*(?:fetch|api)|hiddenColumns.*(?:fetch|api)/);
  }
});
