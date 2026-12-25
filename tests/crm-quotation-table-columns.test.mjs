import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import * as icons from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";

const sources = Object.fromEntries(await Promise.all(["CrmPage", "QuotationsPage"].map(async name => [name, await readFile(new URL(`../app/components/${name}.tsx`, import.meta.url), "utf8")])));
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const parse = name => ts.createSourceFile(`${name}.tsx`, sources[name], ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function declaration(ast, name) {
  let result;
  function visit(node) {
    if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name?.getText(ast) === name) result ??= node;
    ts.forEachChild(node, visit);
  }
  visit(ast); assert.ok(result, `actual ${name} declaration exists`);
  return ts.isVariableDeclaration(result) ? `const ${result.getText(ast)};` : result.getText(ast);
}
const inputAst = ts.createSourceFile("crm-input.ts", await readFile(new URL("../lib/crm-input.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
function crm() {
  const ast = parse("CrmPage"), exports = {}, calls = [];
  assert.match(sources.CrmPage, /STAGE_NAMES as STAGES/);
  vm.runInNewContext(compile(declaration(inputAst, "STAGE_NAMES") + "\nconst STAGES = STAGE_NAMES;\n" + ["KINDS", "money", "nameOf", "taskState", "crmColumns", "crmTableId"].map(name => declaration(ast, name)).join("\n") + `\nfunction actualColumns(entity) { ${declaration(ast, "columns")} return columns; } export { actualColumns, crmTableId };`), {
    exports, businessToday: () => "2026-11-06", openDetail: (type, id) => calls.push([type, id]), styles: { overdue: "overdue" }, require: () => runtime,
  });
  return { ...exports, calls, columns: entity => exports.actualColumns(entity) };
}
function quotations() {
  const ast = parse("QuotationsPage"), exports = {}, calls = [];
  vm.runInNewContext(compile(["STATUS", "money", "columns"].map(name => declaration(ast, name)).join("\n") + "\nexport { columns };"), {
    exports, styles: { link: "link", fieldError: "fieldError" }, open: id => calls.push(id), require: () => runtime,
  });
  return { ...exports, calls };
}
const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const text = node => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : "";
const button = node => { const found = nodes(node).find(n => n.type === "button"); assert.ok(found); return found; };
const byKey = (columns, key) => { const found = columns.find(column => column.key === key); assert.ok(found, key); return found; };
const expected = {
  opportunity: ["线索商机", "客户", "负责人", "阶段", "预计金额", "下次跟进", "预计成交"],
  contact: ["姓名 / 职位", "客户", "负责人", "电话", "邮箱", "状态"],
  activity: ["主题 / 类型", "客户", "负责人", "业务日期", "截止日期", "状态"],
  task: ["主题 / 类型", "客户", "负责人", "业务日期", "截止日期", "状态"],
};

for (const tab of Object.keys(expected)) test(`CRM ${tab} preserves all real columns and an independent persistent table id`, () => {
  const fixture = crm(), entity = tab === "task" ? "activity" : tab, columns = fixture.columns(entity);
  assert.deepEqual(Array.from(columns, item => item.label), expected[tab]);
  assert.equal(fixture.crmTableId(tab), `crm.${tab}.list`);
  assert.equal(new Set(columns.map(item => item.key)).size, columns.length);
  assert.equal(columns[0].requiredVisible, true); assert.equal(columns[0].key, "identity");
  for (const column of columns) { assert.ok(column.defaultWidth >= 80); assert.equal(typeof column.render, "function"); }
  const row = { id: 17, name: "张先生", title: "采购项目", subject: "跟进客户", status: "archived", jobTitle: "采购主管", kind: tab === "task" ? "task" : "call", source: "转介绍" };
  const identity = columns[0].render(row);
  button(identity).props.onClick(); assert.deepEqual(fixture.calls, [[entity, 17]]); assert.match(text(identity), /已归档/);
  assert.match(text(identity), entity === "contact" ? /采购主管/ : entity === "opportunity" ? /转介绍/ : tab === "task" ? /待办任务/ : /电话跟进/);
});

test("CRM contact, opportunity and task columns retain their separate data semantics", () => {
  const fixture = crm(), opportunity = fixture.columns("opportunity"), contact = fixture.columns("contact"), activity = fixture.columns("activity");
  assert.equal(byKey(contact, "phone").render({}), "—"); assert.equal(byKey(contact, "status").render({ status: "active" }), "启用");
  assert.equal(byKey(opportunity, "customer").render({ prospectName: "潜在采购公司" }), "潜在采购公司");
  assert.equal(byKey(opportunity, "expectedAmount").render({ expectedAmount: "123456789012345.67" }), "¥123,456,789,012,345.67");
  assert.equal(byKey(opportunity, "stage").render({ stage: "won" }), "赢单");
  assert.equal(byKey(opportunity, "nextFollowUpDate").cellClassName({ nextFollowUpDate: "2026-11-05" }), "overdue");
  assert.equal(byKey(opportunity, "nextFollowUpDate").cellClassName({ nextFollowUpDate: "2026-11-06" }), "");
  assert.equal(byKey(activity, "dueDate").render({ kind: "note", dueDate: "2026-11-01" }), "—");
  assert.equal(byKey(activity, "status").render({ status: "active", taskStatus: "open", dueDate: "2026-11-01" }), "已逾期");
  assert.equal(byKey(activity, "status").cellClassName({ status: "active", taskStatus: "open", dueDate: "2026-11-01" }), "overdue");
  assert.equal(byKey(activity, "status").render({ status: "active", taskStatus: "done", dueDate: "2026-11-01" }), "已完成");
  assert.equal(byKey(activity, "status").render({ status: "archived", taskStatus: "open", dueDate: "2026-11-01" }), "已归档");
});

test("quotation keeps eight columns, required quote identity and its original exact-detail handler", () => {
  const { columns, calls } = quotations();
  assert.deepEqual(Array.from(columns, item => item.label), ["报价单号", "客户 / 采购部门", "报价日期", "有效期", "含税合计", "状态", "制单人", "关联订单"]);
  assert.equal(columns[0].requiredVisible, true); assert.equal(columns[0].key, "quoteNumber");
  assert.equal(new Set(columns.map(item => item.key)).size, 8);
  button(columns[0].render({ id: 31, quoteNumber: "QT31" })).props.onClick(); assert.deepEqual(calls, [31]);
  assert.equal(text(byKey(columns, "customer").render({ customerName: "公司A", orgUnitName: "采购B部" })), "公司A采购B部");
  assert.equal(byKey(columns, "amountIncludingTax").render({ amountIncludingTax: "123456789.12" }), "¥123,456,789.12");
  assert.equal(byKey(columns, "convertedOrder").render({ convertedOrderNumber: "SO31" }), "SO31");
  assert.equal(byKey(columns, "convertedOrder").render({}), "—");
  assert.match(text(byKey(columns, "validUntil").render({ validUntil: "2026-01-01", expired: true, status: "approved" })), /已过期/);
  for (const status of ["converted", "cancelled"]) assert.doesNotMatch(text(byKey(columns, "validUntil").render({ validUntil: "2026-01-01", expired: true, status })), /已过期/);
});

test("only CRM/quotation main lists use configurable tables and preserve loading, empty, filters and pagination", () => {
  for (const name of ["CrmPage", "QuotationsPage"]) {
    const ast = parse(name), tables = [];
    function visit(node) { if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "ConfigurableDataTable") tables.push(node); ts.forEachChild(node, visit); }
    visit(ast); assert.equal(tables.length, 1);
    const attr = property => tables[0].attributes.properties.find(item => item.name?.getText(ast) === property)?.initializer?.getText(ast);
    assert.equal(attr("rowKey"), '"id"'); assert.equal(attr("loading"), "{loading}"); assert.match(attr("rows"), /loading \? \[\] : data\?\./);
    assert.ok(attr("tableLabel")); assert.ok(attr("empty"));
    assert.equal(attr("tableId"), name === "CrmPage" ? "{crmTableId(tab)}" : '"quotations.list"');
    assert.match(sources[name], /aria-label="跳转页码"/); assert.match(sources[name], /aria-label="上一页"/); assert.match(sources[name], /aria-label="下一页"/);
    assert.match(sources[name], /<form data-workspace-filter className="search-box"/);
  }
  assert.match(sources.QuotationsPage, /function QuoteLines[\s\S]*?<table/); assert.match(sources.QuotationsPage, /styles.editTable[\s\S]*?<table/);
});

test("all four CRM layouts and quotation columns render in the real shared table with accessible settings", async () => {
  const layout = {}, table = {};
  vm.runInNewContext(compile(await readFile(new URL("../lib/table-column-layout.ts", import.meta.url), "utf8")), { exports: layout });
  const dependencies = { react: React, "react/jsx-runtime": runtime, "lucide-react": icons, "../../lib/table-column-layout": layout,
    "./CustomFieldValuesEditor": {useCustomFieldDefinitions:()=>({fields:[],ready:true})},
    "./InlineFieldSettings": {FieldSetupButton:()=>null},
    "./BusinessFields": {useBusinessValues:()=>({values:{},loading:false,error:""})},
    "../../lib/business-field-types": {isExtended:()=>false},
    "./ModalLayer": { default: ({ children }) => React.createElement("div", null, children) },
    "./ConfigurableDataTable.module.css": { default: new Proxy({}, { get: (_, key) => String(key) }) } };
  vm.runInNewContext(compile(await readFile(new URL("../app/components/ConfigurableDataTable.tsx", import.meta.url), "utf8")), { exports: table, require: name => { assert.ok(name in dependencies, name); return dependencies[name]; } });
  const fixture = crm(), row = { id: 1, title: "真实业务记录", name: "客户联系人", subject: "待办主题", customerName: "客户公司", ownerName: "负责人A", status: "active", stage: "proposal", expectedAmount: "1234.50", occurredDate: "2026-11-01", kind: "task", dueDate: "2026-11-07", taskStatus: "open", quoteNumber: "QT1", orgUnitName: "部门A", quoteDate: "2026-11-01", validUntil: "2026-11-10", amountIncludingTax: "1130.00", createdBy: "制单A" };
  const tables = [...Object.keys(expected).map(tab => ({ id: fixture.crmTableId(tab), columns: fixture.columns(tab === "task" ? "activity" : tab), required: "identity" })), { id: "quotations.list", columns: quotations().columns, required: "quoteNumber" }];
  for (const item of tables) {
    const html = renderToStaticMarkup(React.createElement(table.default, { tableId: item.id, tableLabel: item.id, columns: item.columns, rows: [row], rowKey: "id", empty: "暂无记录" }));
    assert.ok(html.includes(`aria-label="${item.id}列设置"`)); assert.ok(html.includes(`data-column-key="${item.required}"`));
    assert.equal((html.match(/<th /g) ?? []).length, item.columns.length + 1); assert.match(html, /<colgroup>/); assert.match(html, /客户公司/); assert.doesNotMatch(html, /暂无记录/);
  }
});

test("CRM and shared quotation workspace allow local horizontal scrolling instead of widening MDI windows", async () => {
  for (const name of ["CrmPage", "PurchasingPage"]) {
    const css = await readFile(new URL(`../app/components/${name}.module.css`, import.meta.url), "utf8");
    assert.match(css, /\.workspace\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%/);
    assert.match(css, /\.workspace > :global\(\.panel\)\s*\{[^}]*min-width:\s*0/);
    assert.match(css, /\.toolbar > form button\s*\{[^}]*white-space:\s*nowrap/);
  }
});
