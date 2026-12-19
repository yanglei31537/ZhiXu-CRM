import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
import * as icons from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
const navigation = await import("../lib/inventory-source-navigation.ts");
const helpers = await import("../lib/inventory-transfer-ui.ts");
const quantities = await import("../lib/production-ui.ts");
const dates = await import("../lib/business-date.ts");
const source = await readFile(new URL("../app/components/InventoryTransfersPage.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("InventoryTransfersPage.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = name => ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name).getText(ast);
const makeLine = patch => ({ key: "a", productId: 1, quantity: "0.1", sourceBatchNumber: "B1", targetBatchNumber: "D1", availableQuantity: "0.3", ...patch });

test("exact aggregate availability covers same source batch split into destination batches", () => {
  assert.equal(Object.keys(helpers.transferLineErrors([makeLine({}), makeLine({ key: "b", quantity: "0.2", targetBatchNumber: "D2" })], true)).length, 0);
  const over = helpers.transferLineErrors([makeLine({}), makeLine({ key: "b", quantity: "0.200001", targetBatchNumber: "D2" })], true);
  assert.match(over["a.quantity"], /合计数量/); assert.match(over["b.quantity"], /合计数量/);
  assert.ok(helpers.transferLineErrors([makeLine({}), makeLine({ key: "b" })], true)["b.quantity"]);
  assert.ok(helpers.transferLineErrors([makeLine({ quantity: "1e3" })], true)["a.quantity"]);
  assert.ok(helpers.transferLineErrors([makeLine({ quantity: "0.0000001" })], true)["a.quantity"]);
});
test("batch, maximum line count and actual business dates are checked before posting", () => {
  assert.ok(helpers.transferLineErrors([], true).lines);
  assert.ok(helpers.transferLineErrors(Array.from({ length: 101 }, (_, i) => makeLine({ key: String(i), productId: i })), true).lines);
  assert.ok(helpers.transferLineErrors([makeLine({ targetBatchNumber: "" })], true)["a.batch"]);
  assert.ok(helpers.transferLineErrors([makeLine({})], false)["a.batch"]);
  assert.equal(Object.keys(helpers.transferLineErrors([makeLine({ targetBatchNumber: "" })], false)).length, 0);
  assert.equal(helpers.transferDateError(dates.businessToday(), "2020-01-01"), "");
  for (const day of ["2026-02-30", "2099-01-01", "2019-01-01"]) assert.ok(helpers.transferDateError(day, "2020-01-01"));
});
test("unchanged network retries reuse request ID, edits change it, and in-flight double-click sends once", async () => {
  const calls = [], saved = [], pending = [];
  const context = { useState: value => [value, () => {}], useRef: value => ({ current: value }), transferRequest: helpers.transferRequest,
    crypto: webcrypto, Error, ApiError: class ApiError extends Error {}, api: (_url, init) => { calls.push(JSON.parse(init.body)); return new Promise((resolve, reject) => pending.push({ resolve, reject })); } };
  vm.createContext(context); vm.runInContext(ts.transpileModule(declaration("useMutation"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  const mutation = context.useMutation(7, result => saved.push(result));
  const one = mutation.submit({ action: "approve", id: 1, revision: 1 });
  await mutation.submit({ action: "approve", id: 1, revision: 1 }); assert.equal(calls.length, 1);
  pending[0].reject(new Error("network timeout")); await one;
  const retry = mutation.submit({ action: "approve", id: 1, revision: 1 }); assert.equal(calls.length, 2); assert.equal(calls[1].requestId, calls[0].requestId);
  pending[1].resolve({ transfer: { id: 1 }, replayed: true }); await retry; assert.equal(saved.length, 1);
  const changed = mutation.submit({ action: "approve", id: 1, revision: 2 }); assert.notEqual(calls[2].requestId, calls[1].requestId); pending[2].resolve({ transfer: { id: 1 } }); await changed;
});
const dependencies = { react: React, "react/jsx-runtime": jsx, "lucide-react": icons, "../../lib/business-date": dates, "../../lib/production-ui": quantities, "../../lib/inventory-transfer-ui": helpers, "../../lib/inventory-source-navigation": navigation,
  "./BusinessFields": { BusinessFields: ({ companyId, entityType }) => React.createElement("span", { "data-entity": `${companyId}/${entityType}` }), BusinessValues: () => null, businessFieldPayload: form => form?.payload ?? {} },
    "./ConfigurableDataTable": { default: ({ empty }) => React.createElement("div", null, empty) },
  "./ModalLayer": { default: ({ children, ...props }) => React.createElement("div", props, children) },
  "./useDialogDismissGuard": { useDialogDismissGuard: ({ onClose }) => ({ requestClose: onClose, captureProps: {} }) },
  "./InventoryTransfersPage.module.css": { default: new Proxy({}, { get: (_, key) => String(key) }) } };
const exports = {};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText + "\nexports.internal={CreateForm,ActionForm,LinesTable};", {
  exports, crypto: webcrypto, document: { body: {} }, require: name => { assert.ok(name in dependencies, `unexpected dependency ${name}`); return dependencies[name]; },
});
const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));
test("new transfer mounts custom fields scoped to its company and transfer type", () => {
  const html = render(exports.internal.CreateForm, { companyId: 7, options: { warehouses: [] }, onClose() {}, onSaved() {} });
  assert.match(html, /data-entity="7\/transfer"/);
});
const transfer = { id: 1, documentId: 2, transferNumber: "TR-01", sourceWarehouseName: "源仓", targetWarehouseName: "目标仓", businessDate: "2026-01-02", status: "posted", revision: 2, reason: "仓库补货调拨", createdBy: "审核人", approvedBy: "审核人", lines: [{ id: 1, productId: 1, productCode: "P1", productName: "商品", unit: "个", quantity: "1.000000", sourceBatchNumber: "B1", targetBatchNumber: "D1", unitCost: "2.000000", stockCostAmount: "2.000000000000", valuationRoundingDifference: "0.000001000000" }] };
test("page and reversal render genuine permission controls, not fake stock or finance actions", () => {
  assert.match(render(exports.default, { companyId: 1, permissions: [] }), /没有查看仓库调拨/);
  const reader = render(exports.default, { companyId: 1, permissions: ["inventory.read"] }); assert.doesNotMatch(reader, /新增调拨/);
  const writer = render(exports.default, { companyId: 1, permissions: ["inventory.read", "inventory.write"] }); assert.match(writer, /新增调拨/);
  const reversal = render(exports.internal.ActionForm, { companyId: 1, initial: transfer, action: "reverse", onClose() {}, onSaved() {} });
  assert.match(reversal, /后续流水时不能冲销/); assert.match(reversal, /冲销业务日期/); assert.match(reversal, /冲销原因/); assert.match(reversal, /0\.000001/);
  assert.match(source, /canReverse = canApprove && permissions.includes\("records.correct"\)/);
  assert.match(source, /detail.status === "draft" && canApprove/);
  assert.match(source, /detail.status === "posted" && canReverse/);
});
test("modal, live stock query and form failures retain safe independent window behavior", () => {
  assert.match(source, /<ModalLayer/); assert.match(source, /useDialogDismissGuard\(\{ busy, onClose \}\)/);
  assert.match(source, /data-dialog-dismiss/); assert.match(source, /data-dirty-action/);
  assert.match(source, /stockTruncated/); assert.match(source, /超过 500 个库存批次/);
  assert.match(source, /controller\.abort\(\)/); assert.match(source, /if \(controller.signal.aborted\) return/);
  assert.match(source, /刷新单据版本（保留输入）/); assert.match(source, /错误|mutation.error/);
  assert.match(source, /inputMode="decimal"/); assert.match(source, /估值舍入差额/);
});
