import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
import * as icons from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
const read = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const source = await read("app/components/InventoryDocumentsPage.tsx");
const navigation = await import("../lib/inventory-source-navigation.ts");
const types = await import("../lib/inventory-document-types.ts"), dates = await import("../lib/business-date.ts"), quantities = await import("../lib/production-ui.ts");
const dependencies = { react: React, "react/jsx-runtime": jsx, "lucide-react": icons, "../../lib/business-date": dates, "../../lib/production-ui": quantities, "../../lib/inventory-document-types": types, "../../lib/inventory-source-navigation": navigation,
  "./CustomFieldValuesEditor": { useCustomFieldDefinitions(_id, entity) { return { fields: entity === "inventory_document" ? [{fieldKey:"received",label:"已签收"}] : [{fieldKey:"racks",label:"货架编号"}] }; } },
  "./ConfigurableDataTable": { default: ({ empty }) => React.createElement("div", null, empty) },
  "./ModalLayer": { notifyWorkspaceNavigation() {}, default: ({ children, ...props }) => React.createElement("div", props, children) }, "./useDialogDismissGuard": { useDialogDismissGuard: ({ onClose }) => ({ requestClose: onClose, captureProps: {} }) },
  "./InventoryDocumentsPage.module.css": { default: new Proxy({}, { get: (_, key) => String(key) }) } };
const exports = {};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText + "\nexports.DetailBody=DetailBody;", { exports, Date, Intl, URLSearchParams, document: { body: {} }, require: name => { assert.ok(name in dependencies, name); return dependencies[name]; } });
const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));

test("history API is GET-only and runs company-gated repeatable-read queries rather than a recent 300 cap", async () => {
  const route = await read("app/api/inventory-documents/route.ts"), service = await read("lib/inventory-documents-service.ts");
  assert.match(route, /"inventory.read"/); assert.doesNotMatch(route, /export async function (POST|PUT|DELETE)/);
  assert.match(service, /ISOLATION LEVEL REPEATABLE READ READ ONLY/); assert.doesNotMatch(service, /LIMIT 300/);
  assert.match(service, /ORDER BY d.business_date DESC,d.id DESC LIMIT \? OFFSET \?/);
  for (const field of ["dateFrom", "dateTo", "warehouseId", "productId", "productQuery", "type", "status"]) assert.ok(service.includes(`"${field}"`));
  assert.match(service, /inventory_document_not_found/); assert.match(service, /NULLIF\(\?,''\)::date/);
});
test("query is snapshot-aware and reports decimal cost and lineage without financial payment information", async () => {
  const service = await read("lib/inventory-documents-service.ts");
  for (const table of ["inventory_transfer_lines", "inventory_return_lines", "purchase_order_lines", "order_items", "production_work_order_lines", "production_work_orders"]) assert.ok(service.includes(table));
  assert.match(service, /quantity_delta\*m.unit_cost\)::text/); assert.match(service, /reversalOf:/); assert.match(service, /reversedBy:/);
  assert.match(service, /return_source/); assert.match(service, /production_receipt/);
  assert.doesNotMatch(service, /settlement_payments|bank_account|invoice_requests|password/);
});

test("production return inquiry has a distinct type and immutable same-company material source, including pre-migration compatibility", async () => {
  assert.equal(types.INVENTORY_DOCUMENT_TYPES.production_material_return, "生产退料");
  assert.equal(types.INVENTORY_MOVEMENT_TYPES.production_material_return, "生产退料入库");
  assert.equal(types.INVENTORY_RELATIONS.production_material_return, "同工单全部退料");
  const service = await read("lib/inventory-documents-service.ts");
  assert.match(service, /to_regclass\('public\.production_material_returns'\)/);
  assert.match(service, /to_regclass\('public\.production_material_return_lines'\)/);
  assert.match(service, /mr\.inventory_document_line_id=COALESCE\(original_line\.id,l\.id\) AND mr\.company_id=l\.company_id/);
  assert.match(service, /production_material_returns r ON r\.inventory_document_id=d\.id AND r\.company_id=d\.company_id/);
  assert.match(service, /w\.id=r\.work_order_id AND w\.company_id=d\.company_id/);
  assert.match(service, /r\.source_inventory_document_id=\?/);
});
test("inquiry UI gates permission and includes date/type/warehouse search and arbitrary pages", () => {
  assert.match(render(exports.default, { companyId: 1, permissions: [] }), /没有查看库存单据/);
  const html = render(exports.default, { companyId: 1, permissions: ["inventory.read"] });
  for (const text of ["开始日期", "结束日期", "库存单类型", "筛选仓库", "跳转页码", "全部类型"]) assert.ok(html.includes(text));
  assert.doesNotMatch(html, /新增|删除|审核并调拨/);
  assert.match(source, /targetRequestKey/); assert.match(source, /key=\{props.companyId\}/); assert.match(source, /controller.abort\(\)/);
  assert.match(source, /loadedDetail\?\.id === selectedId/); assert.match(source, /<ModalLayer/); assert.match(source, /useDialogDismissGuard/);
});
test("detail shows historical cost, actual signed movements and original/reversal trace links", () => {
  const doc = { id: 1, documentNumber: "TR-1", documentType: "transfer", businessDate: "2026-01-01", status: "posted", warehouseName: "原料仓", targetWarehouseName: "成品仓", reason: "仓库调拨", createdBy: "操作员", createdAt: "2026-01-01T01:00:00Z", approvedBy: "管理员", approvedAt: "2026-01-01T01:00:00Z", lineCostAmount: "0.123456000001", netMovementCost: "0.000000000000",
    lines: [{ id: 10, productId: 2, lineNumber: 1, productCode: "OLD-CODE", productName: "历史商品名称", unit: "个", quantity: "1.000000", unitCost: "0.123456", costAmount: "0.123456000001", batchNumber: "B1", identitySource: "business_snapshot" }],
    movements: [{ id: 20, documentLineId: 10, productId: 2, warehouseName: "原料仓", movementType: "transfer_out", businessDate: "2026-01-01", quantityDelta: "-1.000000", unitCost: "0.123456", costDelta: "-0.123456000001", batchNumber: "B1", createdBy: "管理员", createdAt: "2026-01-01T01:00:00Z", reversalOf: null, reversedBy: { movementId: 30, documentId: 3, documentNumber: "TRR-1" } }],
    relatedDocuments: [{ id: 3, documentNumber: "TRR-1", documentType: "reversal", businessDate: "2026-01-02", status: "posted", relation: "reversal" }] };
  const html = render(exports.DetailBody, { document: doc, onNavigate() {} });
  for (const text of ["OLD-CODE", "历史商品名称", "原业务快照", "0.123456000001", "-1.000000", "TRR-1", "后续冲销单", "净成本变化为 0"]) assert.ok(html.includes(text), text);
  const custom = render(exports.DetailBody, { companyId: 1, document: { ...doc, customValues: {received:false}, lines: [{...doc.lines[0], customValues:{racks:["A","B"]}}] }, onNavigate() {} });
  assert.match(custom, /已签收<\/span><strong>否/);
  assert.match(custom, /货架编号/); assert.match(custom, /A、B/);
  const legacy = render(exports.DetailBody, { document: { ...doc, lines: [{ ...doc.lines[0], identitySource: "current_catalog" }] }, onNavigate() {} });
  assert.match(legacy, /现商品档案/); assert.match(legacy, /没有保存名称快照/);
  const opening = render(exports.DetailBody, { document: { ...doc, referenceEntityType: "inventory_opening", referenceEntityId: "7", sourceLinks: [{ module: "inventory-opening", id: 7, number: "OPEN-7", label: "库存期初" }] }, permissions: ["inventory.read"], onNavigate() {}, onOpenSource() {} });
  assert.match(opening, /库存期初 #7/); assert.match(opening, /查看库存期初来源/);
  const invalidOpening = render(exports.DetailBody, { document: { ...doc, referenceEntityType: "inventory_opening", referenceEntityId: "7" }, permissions: ["inventory.read"], onNavigate() {}, onOpenSource() {} });
  assert.doesNotMatch(invalidOpening, /查看库存期初来源/);
});
