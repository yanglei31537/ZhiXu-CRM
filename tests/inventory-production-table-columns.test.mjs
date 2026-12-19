import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";

const contracts = [
  { file: "ProductionPage", variable: "workOrderColumns", tableId: "production.workOrders", key: "workOrderNumber", labels: ["生产工单号", "成品 / BOM", "计划日期", "生产数量", "原料仓 → 成品仓", "状态", "实际材料成本", "已退回材料成本", "在制材料成本", "制单人"] },
  { file: "ProductionPage", variable: "bomColumns", tableId: "production.boms", key: "product", labels: ["成品编码 / 名称", "版本", "基准产量", "原料项数", "状态", "创建人", "创建时间（北京时间）"] },
  { file: "InventoryTransfersPage", variable: "columns", tableId: "inventory-transfers.list", key: "transferNumber", labels: ["调拨单号", "业务日期", "源仓库", "目标仓库", "状态", "制单人", "审核人", "操作"] },
  { file: "InventoryDocumentsPage", variable: "columns", tableId: "inventory-documents.list", key: "documentNumber", labels: ["库存单号", "类型", "业务日期", "仓库", "状态", "行数", "库存净成本变化", "制单 / 审核人", "操作"] },
  { file: "InventoryOpeningPage", variable: "columns", tableId: "inventory-opening.list", key: "openingNumber", labels: ["期初单号", "截止日期", "仓库", "状态", "来源", "行数", "源账金额", "库存账面成本", "操作"] },
];
const sources = Object.fromEntries(await Promise.all([...new Set(contracts.map(item => item.file))].map(async file => [file, await readFile(new URL(`../app/components/${file}.tsx`, import.meta.url), "utf8")])));
function inspect(contract, extra = {}) {
  const ast = ts.createSourceFile(`${contract.file}.tsx`, sources[contract.file], ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let definition, table;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === contract.variable) definition = node;
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "ConfigurableDataTable" && node.attributes.properties.some(p => p.name?.getText(ast) === "tableId" && p.initializer?.getText(ast) === `"${contract.tableId}"`)) table = node;
    ts.forEachChild(node, visit);
  }
  visit(ast); assert.ok(definition, `${contract.file} actual columns definition`); assert.ok(table, `${contract.file} shared table integration`);
  const calls = [], exports = {};
  const bindings = { detailLoading: false, styles: { link: "link" }, State: ({ value, status }) => React.createElement("span", null, value ?? status),
    productionMoney: value => `cost:${value}`, productionTime: value => `time:${value}`, typeName: value => `type:${value}`,
    openOrder: id => calls.push(["openOrder", id]), openBom: id => calls.push(["openBom", id]),
    setDialog: value => calls.push(["setDialog", JSON.parse(JSON.stringify(value))]), setHistory: value => calls.push(["setHistory", value]), setSelectedId: id => calls.push(["setSelectedId", id]), ...extra };
  const compiled = ts.transpileModule(`const ${definition.getText(ast)}; export { ${contract.variable} };`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  vm.runInNewContext(compiled, { exports, Date, ...bindings, require: () => runtime });
  return { columns: exports[contract.variable], calls, table, ast };
}
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const text = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : "";
const button = node => { const found = nodes(node).find(n => n.type === "button"); assert.ok(found); return found; };

for (const contract of contracts) test(`${contract.tableId}: original business columns remain configurable, with identity and action protected`, () => {
  const { columns, table, ast } = inspect(contract);
  assert.deepEqual(Array.from(columns, c => c.label), contract.labels);
  assert.equal(new Set(columns.map(c => c.key)).size, columns.length);
  assert.equal(columns.find(c => c.key === contract.key).requiredVisible, true);
  for (const column of columns) { assert.ok(column.defaultWidth >= 60); assert.equal(typeof column.render, "function"); }
  const action = columns.find(c => c.key === "actions");
  if (action) { assert.equal(action.requiredVisible, true); assert.equal(action.allowFreeze, false); }
  const attributes = table.attributes.properties;
  assert.ok(attributes.some(p => p.name?.getText(ast) === "rows"));
  assert.ok(attributes.some(p => p.name?.getText(ast) === "rowKey" && p.initializer?.getText(ast) === '"id"'));
  for (const prop of ["loading", "empty", "tableLabel"]) assert.ok(attributes.some(p => p.name?.getText(ast) === prop), `missing ${prop}`);
});

test("production list identifiers keep detail callbacks, busy disabling and exact material-cost semantics", () => {
  const order = { id: 17, workOrderNumber: "WO17", productCode: "FG17", productName: "成品", bomVersion: 3, quantity: "1.25", unit: "件", status: "draft", materialCost: "0.000000000001" };
  const { columns, calls } = inspect(contracts[0]);
  button(columns.find(c => c.key === "workOrderNumber").render(order)).props.onClick(); assert.deepEqual(calls, [["openOrder", 17]]);
  assert.equal(button(inspect(contracts[0], { detailLoading: true }).columns[0].render(order)).props.disabled, true);
  assert.match(text(columns.find(c => c.key === "product").render(order)), /FG17.*成品.*BOM v3/);
  assert.match(text(columns.find(c => c.key === "quantity").render(order)), /1.25 件/);
  const cost = columns.find(c => c.key === "materialCost"); assert.equal(cost.render(order), "尚未领料"); assert.equal(cost.render({ ...order, status: "issued" }), "cost:0.000000000001");
  const bom = inspect(contracts[1]); button(bom.columns[0].render({ id: 19, productCode: "P19", productName: "版本成品" })).props.onClick(); assert.deepEqual(bom.calls, [["openBom", 19]]);
  assert.equal(bom.columns.find(c => c.key === "lineCount").render({ lines: [{}, {}] }), 2);
});

test("transfer list identifier and action open the original transfer, not its stock document", () => {
  const { columns, calls } = inspect(contracts[2]), row = { id: 21, documentId: 99, transferNumber: "TR21" };
  button(columns[0].render(row)).props.onClick(); button(columns.find(c => c.key === "actions").render(row)).props.onClick();
  assert.deepEqual(calls, [["setDialog", { type: "detail", id: 21 }], ["setDialog", { type: "detail", id: 21 }]]);
});

test("inventory document columns retain type and posted-cost boundaries while both links reset navigation history", () => {
  const { columns, calls } = inspect(contracts[3]), row = { id: 31, documentNumber: "INV31", documentType: "transfer", status: "draft", netMovementCost: "-0.000000000001" };
  button(columns[0].render(row)).props.onClick(); button(columns.find(c => c.key === "actions").render(row)).props.onClick();
  assert.equal(JSON.stringify(calls), JSON.stringify([["setHistory", []], ["setSelectedId", 31], ["setHistory", []], ["setSelectedId", 31]]));
  assert.equal(columns.find(c => c.key === "documentType").render(row), "type:transfer");
  const cost = columns.find(c => c.key === "netMovementCost"); assert.equal(cost.render(row), "未过账"); assert.equal(cost.render({ ...row, status: "posted" }), "cost:-0.000000000001");
});

test("opening table preserves revision, source/correction lineage and both exact accounting amounts", () => {
  const { columns, calls } = inspect(contracts[4]);
  const row = { id: 41, openingNumber: "OP41", revision: 3, sourceProjectId: "MIG41", correctsOpeningId: 40, sourceAmount: "3.70", inventoryCostAmount: "3.703701" };
  assert.match(text(columns[0].render(row)), /OP41V3/); button(columns[0].render(row)).props.onClick(); button(columns.find(c => c.key === "actions").render(row)).props.onClick();
  assert.deepEqual(calls, [["setDialog", { kind: "detail", id: 41 }], ["setDialog", { kind: "detail", id: 41 }]]);
  const source = columns.find(c => c.key === "source"); assert.match(text(source.render(row)), /迁移项目.*更正原单 #40/); assert.equal(text(source.render({ sourceProjectId: null, correctsOpeningId: null })), "手工录入");
  assert.equal(columns.find(c => c.key === "sourceAmount").render(row), "cost:3.70"); assert.equal(columns.find(c => c.key === "inventoryCostAmount").render(row), "cost:3.703701");
});

test("all five column definitions render through the actual shared table with accessible settings and live business values", async () => {
  const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const layout = {}, table = {};
  vm.runInNewContext(compile(await readFile(new URL("../lib/table-column-layout.ts", import.meta.url), "utf8")), { exports: layout });
  const dependencies = { react: React, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/table-column-layout": layout,
    "../../lib/business-field-types": { isExtended: () => false },
    "./BusinessFields": { useBusinessValues: () => ({ values: {} }) },
    "./CustomFieldValuesEditor": { useCustomFieldDefinitions: () => ({ fields: [] }) },
    "./InlineFieldSettings": { FieldSetupButton: () => null },
    "./ModalLayer": { default: ({ children }) => React.createElement("div", null, children) },
    "./useDialogDismissGuard": { useDialogDismissGuard: ({ onClose }) => ({ requestClose: onClose, captureProps: {} }) },
    "./ConfigurableDataTable.module.css": { default: new Proxy({}, { get: (_, key) => String(key) }) } };
  vm.runInNewContext(compile(await readFile(new URL("../app/components/ConfigurableDataTable.tsx", import.meta.url), "utf8")), { exports: table, require: name => { assert.ok(name in dependencies, name); return dependencies[name]; } });
  const row = { id: 1, workOrderNumber: "WO1", productCode: "P1", productName: "测试成品", unit: "件", bomVersion: 2, quantity: "1.25", sourceWarehouseName: "来源仓", targetWarehouseName: "目标仓", status: "completed", materialCost: "1.234567", createdBy: "员工A", createdAt: "2026-01-01T00:00:00Z", lines: [{}], version: 2, outputQuantity: "2.5", transferNumber: "TR1", documentNumber: "INV1", documentType: "purchase_receipt", netMovementCost: "1.234567", openingNumber: "OP1", revision: 2, sourceAmount: "1.23", inventoryCostAmount: "1.234567", sourceProjectId: "MIG1", correctsOpeningId: null };
  for (const contract of contracts) {
    const { columns } = inspect(contract);
    const html = renderToStaticMarkup(React.createElement(table.default, { tableId: contract.tableId, tableLabel: contract.tableId, columns, rows: [row], rowKey: "id", empty: "没有匹配记录" }));
    assert.ok(html.includes(`aria-label="${contract.tableId}列设置"`));
    assert.equal((html.match(/<th /g) ?? []).length, contract.labels.length + 1);
    assert.ok(html.includes(`data-column-key="${contract.key}"`));
    assert.match(html, /<colgroup>/); assert.doesNotMatch(html, /没有匹配记录/);
  }
});
