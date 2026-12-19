import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import * as icons from "lucide-react";
import { webcrypto } from "node:crypto";

async function load(path, dependencies = {}, extra = "") {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  vm.runInNewContext(compiled + extra, { exports, Date, Intl, console, crypto: webcrypto, document: { body: {} }, require: name => { assert.ok(name in dependencies, `unexpected import ${name}`); return dependencies[name]; } });
  return exports;
}
const dates = await load("lib/business-date.ts");
const navigation = await load("lib/inventory-source-navigation.ts");
const dialogGuard = await load("app/components/useDialogDismissGuard.ts", { react: React });
const quantities = await load("lib/production-ui.ts", { "./business-date": dates });
const { productionQuantityError, scaledProductionQuantity, productionRequirement, productionDateError, productionMoney } = quantities;
const componentSource = await readFile(new URL("../app/components/ProductionPage.tsx", import.meta.url), "utf8");
const modalLayerSource = await readFile(new URL("../app/components/ModalLayer.tsx", import.meta.url), "utf8");
const components = await load("app/components/ProductionPage.tsx", { react: React, "react/jsx-runtime": runtime, "./BusinessFields": { BusinessFields: () => null, BusinessValues: () => null, businessFieldPayload: form => form?.businessFields ? {businessFields:form.businessFields} : {} }, "./ConfigurableDataTable": { default: ({ empty }) => React.createElement("div", null, empty) }, "./ModalLayer": { default: ({ children, ...props }) => React.createElement("div", props, children) }, "./GuardedModalLayer": { notifyWorkspaceFormSaved() {} }, "lucide-react": icons, "../../lib/business-date": dates, "../../lib/production-ui": quantities, "../../lib/inventory-source-navigation": navigation, "./useDialogDismissGuard": dialogGuard, "./ProductionPage.module.css": { default: new Proxy({}, { get: (_target, key) => String(key) }) } }, "\nexports.testComponents={BomForm,WorkOrderForm,WorkAction};");
const render = (Component, props) => renderToStaticMarkup(React.createElement(Component, props));

test("production quantities use exact six-decimal values and reject ambiguous input", () => {
  for (const value of ["1", "0.000001", "999999999999.999999", " 2.5 "]) assert.equal(productionQuantityError(value), "");
  for (const value of ["", "0", "-1", "1e3", "NaN", "0.0000001", "1000000000000", "1,000"]) assert.ok(productionQuantityError(value));
  assert.equal(scaledProductionQuantity("999999999999.999999"), BigInt("999999999999999999"));
  assert.equal(scaledProductionQuantity("-0.5"), -BigInt(500000));
});

test("BOM preview rejects unrepresentable requirements instead of rounding material consumption", () => {
  assert.equal(productionRequirement("0.1", "0.3", "1"), "0.03");
  assert.equal(productionRequirement("20", "2.5", "10"), "5");
  assert.equal(productionRequirement("999999999999.999999", "1", "1"), "999999999999.999999");
  assert.throws(() => productionRequirement("1", "1", "3"), /6 位小数/);
  assert.throws(() => productionRequirement("999999999999", "2", "1"), /超出/);
  assert.throws(() => productionRequirement("1", "1", "0"));
});

test("actual posting dates follow source sequence while planning can be in future", () => {
  assert.equal(productionDateError("2099-01-01"), "");
  assert.ok(productionDateError("2026-02-30"));
  assert.ok(productionDateError("2026-01-01", "2026-01-02"));
  assert.ok(productionDateError("2099-01-01", "2026-01-01"));
  assert.equal(productionDateError(dates.businessToday(), "2020-01-01"), "");
});

test("cost formatting never discards material valuation precision", () => {
  assert.equal(productionMoney("1234.123456000000"), "¥1,234.123456");
  assert.equal(productionMoney("0.000000000001"), "¥0.000000000001");
  assert.equal(productionMoney("-0.000001"), "¥-0.000001");
  assert.equal(productionMoney("2.500000"), "¥2.50");
});

test("production page hides create and posting actions without matching permissions", () => {
  const forbidden = render(components.default, { companyId: 1, permissions: [] }); assert.match(forbidden, /没有查看生产资料/); assert.doesNotMatch(forbidden, /新建工单/);
  const reader = render(components.default, { companyId: 1, permissions: ["inventory.read", "products.read"] }); assert.match(reader, /BOM 版本/); assert.match(reader, /生产工单/); assert.doesNotMatch(reader, /新建工单/);
  const writer = render(components.default, { companyId: 1, permissions: ["inventory.read", "products.read", "inventory.write"] }); assert.match(writer, /新建工单/);
  assert.match(componentSource, /canPost = canWrite && permissions.includes\("inventory.approve"\)/);
  assert.match(componentSource, /canCancel = canWrite && permissions.includes\("records.correct"\)/);
  assert.match(componentSource, /canCancel && \["draft", "approved"\].includes\(work.status\)/);
});

const work = { id: 1, workOrderNumber: "WO-1", productCode: "FG-1", productName: "测试成品", unit: "件", quantity: "2", revision: 3, plannedDate: "2026-01-01", sourceWarehouseId: 1, sourceWarehouseName: "原料仓", targetWarehouseName: "成品仓", targetBatchManaged: true, issue: { businessDate: "2026-01-01", materialCost: "3.456789" }, lines: [{ id: 11, lineNumber: 1, productId: 22, productCode: "RM-1", productName: "原料一", unit: "kg", requiredQuantity: "4.25" }] };
test("whole-order issue renders read-only required quantities and one batch selector per material", () => {
  const html = render(components.testComponents.WorkAction, { companyId: 1, detail: { workOrder: work, stock: [{ warehouseId: 1, productId: 22, batchNumber: "B1", availableQuantity: "10", quantityOnHand: "12", quantityReserved: "2", averageCost: "0.5" }] }, action: "issue", onClose() {}, onSaved() {} });
  assert.match(html, /本次必须领用/); assert.match(html, /4.25/); assert.match(html, /B1 · 可用 10/); assert.match(html, /整张领料单不会过账/);
  assert.doesNotMatch(html, /inputMode="decimal"/);
  assert.match(componentSource, /return \{ workOrderLineId: line.id, batchNumber: stock\?\.batchNumber \?\? "" \}/);
});

test("completion exposes finished batch and real materials-only valuation boundary", () => {
  const html = render(components.testComponents.WorkAction, { companyId: 1, detail: { workOrder: work, stock: [] }, action: "complete", onClose() {}, onSaved() {} });
  assert.match(html, /成品批次/); assert.match(html, /3.456789/); assert.match(html, /不计人工和制造费用/); assert.match(html, /全部完工入库/);
});

test("BOM and work-order forms present reference fields and immutable version behavior", () => {
  const options = { products: [], warehouses: [] };
  const bom = render(components.testComponents.BomForm, { companyId: 1, options, onClose() {}, onSaved() {} });
  assert.match(bom, /基准产量/); assert.match(bom, /增加原料/); assert.match(bom, /原启用版本自动归档/); assert.match(bom, /已有工单继续使用创建时的 BOM 快照/);
  const order = render(components.testComponents.WorkOrderForm, { companyId: 1, options, boms: [], onClose() {}, onSaved() {} });
  assert.match(order, /原料出库仓/); assert.match(order, /成品入库仓/); assert.match(order, /计划日期/); assert.match(order, /保存为待审核工单，不扣库存/);
});

test("MDI-compatible modals, inline errors and retry idempotency are wired to real production API", () => {
  assert.match(componentSource, /import ModalLayer, \{ notifyWorkspaceNavigation \} from "\.\/ModalLayer"/);
  assert.match(componentSource, /<ModalLayer \{\.\.\.dismissal.captureProps\}/);
  assert.match(modalLayerSource, /createPortal\(/); assert.match(modalLayerSource, /document.body/);
  assert.match(componentSource, /role="alert"/); assert.match(componentSource, /aria-invalid=/);
  assert.match(componentSource, /request.current\?\.fingerprint !== fingerprint/);
  assert.match(componentSource, /requestId: pending.id/);
  assert.match(componentSource, /api<Mutation>\("\/api\/production", \{ method: "POST"/);
  for (const action of ["create_bom", "archive_bom", "create_work_order", "revise_bom", "copy_bom", "update_work_order_draft", "copy_work_order"]) assert.match(componentSource, new RegExp(`"${action}"`));
  assert.match(componentSource, /action, id: work.id, revision: work.revision/);
  assert.doesNotMatch(componentSource, /window\.alert\(|window\.confirm\(|TODO|尚未实现/);
});

test("production read-only posting link closes its old dialog before navigating to the inventory document", () => {
  const ast = ts.createSourceFile("ProductionPage.tsx", componentSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let link;
  function visit(node) { if (ts.isFunctionDeclaration(node) && node.name?.text === "inventoryDocument") link = node; ts.forEachChild(node, visit); }
  visit(ast); assert.ok(link, "exercise the actual production detail link handler");
  const compiled = ts.transpileModule(`${link.getText(ast)}\nexport { inventoryDocument };`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {}, calls = []; let dialog = { kind: "order", detail: { workOrder: work } };
  vm.runInNewContext(compiled, { exports, styles: { link: "link" }, notifyWorkspaceNavigation() { calls.push("navigate"); }, setDialog(value) { dialog = value; calls.push("close"); }, onOpenInventoryDocument(id) { assert.equal(dialog, null); calls.push(id); }, require: () => runtime });
  const element = exports.inventoryDocument({ inventoryDocumentId: 55, documentNumber: "OUT-55" });
  assert.equal(element.type, "button"); assert.equal(element.props.children, "OUT-55"); element.props.onClick();
  assert.deepEqual(calls, ["navigate", "close", 55]);
  const noNavigation = {};
  vm.runInNewContext(compiled, { exports: noNavigation, styles: {}, onOpenInventoryDocument: undefined, setDialog() { assert.fail("no callback must not close anything"); }, require: () => runtime });
  assert.equal(noNavigation.inventoryDocument({ inventoryDocumentId: 55, documentNumber: "OUT-55" }).type, "strong");
});
