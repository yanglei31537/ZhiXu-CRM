import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as runtime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";

async function moduleFrom(file, dependencies = {}) {
  const source = await readFile(new URL(`../${file}`, import.meta.url), "utf8"), exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText, { exports, require: name => { assert.ok(dependencies[name], name); return dependencies[name]; } });
  return { source, exports };
}
const { source, exports: service } = await moduleFrom("lib/order-migration-provenance.ts");
const styles = new Proxy({}, { get: (_t, key) => String(key) });
const componentDependencies = { react: React, "react/jsx-runtime": runtime, "./OrderMigrationTrace.module.css": styles };
const { exports: component } = await moduleFrom("app/components/OrderMigrationTrace.tsx", componentDependencies);
const { exports: expandedComponent } = await moduleFrom("app/components/OrderMigrationTrace.tsx", { ...componentDependencies, react: { ...React, useState: initial => [typeof initial === "boolean" ? true : initial, () => {}] } });

async function interactiveTrace(trace) {
  let activeSlots, cursor; const states = new Map();
  const { exports: ui } = await moduleFrom("app/components/OrderMigrationTrace.tsx", { ...componentDependencies, react: { useState(initial) {
    const slots = activeSlots, index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
    return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
  } } });
  return { draw(nextTrace = trace) { trace = nextTrace; const mounted = new Set();
    function render(node, path) {
      if (Array.isArray(node)) return node.map((child, index) => render(child, `${path}/${index}`));
      if (!React.isValidElement(node)) return node;
      const key = `${path}:${node.key ?? ""}`;
      if (typeof node.type === "function") {
        mounted.add(key); activeSlots = states.get(key) ?? []; states.set(key, activeSlots); cursor = 0;
        return render(node.type(node.props), `${key}/body`);
      }
      return React.cloneElement(node, { key: node.key ?? key, children: render(node.props.children, `${key}/children`) });
    }
    const tree = render(React.createElement(ui.default, { trace }), "root"); for (const key of states.keys()) if (!mounted.has(key)) states.delete(key); return tree;
  } };
}
function nodes(tree, predicate) { if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, predicate)); if (!React.isValidElement(tree)) return []; return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props.children, predicate)]; }
const byLabel = (tree, label) => nodes(tree, node => node.props["aria-label"] === label)[0];
const button = (tree, label) => nodes(tree, node => node.type === "button" && node.props.children === label)[0];
const rowsOf = (tree, label) => nodes(byLabel(tree, label), node => node.type === "tbody").flatMap(body => nodes(body, node => node.type === "tr"));
async function largeTrace(count = 5000) {
  const { db } = database(), trace = await service.getOrderMigrationProvenance(db, 5, 91);
  trace.sourceRows = Array.from({ length: count }, (_, index) => ({ ...trace.sourceRows[0], recordId: 1000 + index, sourceRowNumber: index + 1, externalLineKey: `LINE-${index + 1}` }));
  trace.relatedOrders = Array.from({ length: 35 }, (_, index) => ({ ...trace.relatedOrders[0], id: index + 1, orderNumber: `ARCH-${index + 1}` }));
  return trace;
}
function database(hasTrace = true) {
  const calls = [];
  const db = { prepare(sql) { const call = { sql, binds: [] }; calls.push(call); return { bind(...binds) { call.binds = binds; return this; }, async first() { return hasTrace ? { id: 7, project_id: "MIG-test", source_provider: "旧账套2016", external_order_key: "2016/SO1", source_order_number: "SO1", business_date: "2016-01-01", amount_excluding_tax: "200.00", tax_amount: "26.00", amount_including_tax: "226.00", line_count: 2, output_count: 2, group_fingerprint: "a".repeat(64) } : null; }, async all() {
    return sql.includes("FROM migration_order_sources") ? { results: [{ record_id: 15, record_revision: 3, file_id: "FILE-test", file_name: "测试历史.xlsx", source_document_id: "DOC-test", source_sheet: "华东部门", source_row_number: 28, external_line_key: "LINE-A", entity_type: "order_item", source_hash: "b".repeat(64) }] } : { results: [{ id: 91, order_number: "ARCH-1", customer_name: "当前客户", org_unit_name: "当前部门", amount_including_tax: "120.00", migration_mode: "archive_only" }, { id: 92, order_number: "ARCH-2", customer_name: "另一主体", org_unit_name: "采购部", amount_including_tax: "113.00", migration_mode: "opening_outstanding" }] };
  } }; } };
  return { db, calls };
}

test("legacy/manual orders without dedicated migration traces return null without extra joins", async () => {
  const { db, calls } = database(false); assert.equal(await service.getOrderMigrationProvenance(db, 5, 91), null); assert.equal(calls.length, 1); assert.deepEqual(calls[0].binds, [5, 91]);
});

test("all trace reads are company-scoped and exact original totals remain distinct from corrected current amounts", async () => {
  const { db, calls } = database(), result = await service.getOrderMigrationProvenance(db, 5, 91);
  assert.equal(result.originalAmountIncludingTax, "226.00"); assert.equal(result.relatedOrders[0].amountIncludingTax, "120.00");
  assert.equal(result.relatedOrders[1].migrationMode, "opening_outstanding");
  assert.equal(result.sourceRows[0].sourceRowNumber, 28); assert.equal(result.sourceRows[0].sourceSheet, "华东部门"); assert.equal(result.sourceRows[0].recordRevision, 3);
  assert.deepEqual(calls.map(c => c.binds), [[5, 91], [5, 7, 91], [5, 7]]);
  for (const call of calls) assert.match(call.sql, /company_id=\?/);
  assert.doesNotMatch(source, /SELECT \*|source_snapshot_encrypted|raw_encrypted|decryptSecret/);
  assert.match(calls[1].sql, /s\.order_id=\? OR s\.entity_type='order'/, "only this output's item sources and its shared source header are exposed");
});

test("trace UI shows immutable-vs-current distinction and actual sheet/row without an editable field", async () => {
  const { db } = database(), trace = await service.getOrderMigrationProvenance(db, 5, 91);
  const html = renderToStaticMarkup(React.createElement(expandedComponent.default, { trace }));
  for (const text of ["原单含税总额（归档时）", "¥226.00", "¥120.00", "当前含税金额", "华东部门", "第 28 行", "v3", "测试历史.xlsx", "不会覆盖这里的来源记录"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /<form|<textarea| name=|raw_encrypted/);
  assert.match(html, /data-workspace-filter/);
  assert.ok((html.match(/<button /g) ?? []).length === (html.match(/<button type="button"/g) ?? []).length, "pagination never submits the enclosing correction form");
  assert.equal(renderToStaticMarkup(React.createElement(component.default, { trace: null })), "");
});

test("source filenames, source keys and customer names are treated as data, not markup", async () => {
  const { db } = database(), trace = await service.getOrderMigrationProvenance(db, 5, 91);
  trace.sourceProvider = '<script>alert("x")</script>'; trace.sourceRows[0].fileName = '<img onerror="alert(1)">';
  const html = renderToStaticMarkup(React.createElement(expandedComponent.default, { trace }));
  assert.ok(html.includes("&lt;script&gt;")); assert.ok(html.includes("&lt;img")); assert.doesNotMatch(html, /<script|<img/);
});

test("collapsed 5000-row provenance renders no source/sibling rows and expands only one bounded page", async () => {
  const trace = await largeTrace(), h = await interactiveTrace(trace); let tree = h.draw();
  assert.equal(nodes(tree, node => node.type === "tr").length, 0);
  assert.equal(nodes(tree, node => node.type === "input").length, 0);
  byLabel(tree, "本子单来源记录").props.onToggle({ currentTarget: { open: true } }); tree = h.draw();
  assert.equal(rowsOf(tree, "本子单来源记录").length, 20);
  assert.equal(rowsOf(tree, "同一原单子单").length, 0);
  assert.ok(renderToStaticMarkup(tree).includes("5000 条"));
  assert.ok(!renderToStaticMarkup(tree).includes("LINE-5000"));
});

test("source pagination jumps to any page, changes 20/50/100 sizes, and collapse does not build hidden rows", async () => {
  const h = await interactiveTrace(await largeTrace()); let tree = h.draw();
  byLabel(tree, "本子单来源记录").props.onToggle({ currentTarget: { open: true } }); tree = h.draw();
  byLabel(tree, "本子单来源记录跳转页码").props.onChange({ target: { value: "250" } }); tree = h.draw();
  button(byLabel(tree, "本子单来源记录分页"), "跳转").props.onClick(); tree = h.draw();
  assert.equal(rowsOf(tree, "本子单来源记录").length, 20); assert.ok(renderToStaticMarkup(tree).includes("LINE-5000"));
  assert.equal(button(byLabel(tree, "本子单来源记录分页"), "下一页").props.disabled, true);
  byLabel(tree, "本子单来源记录").props.onToggle({ currentTarget: { open: false } }); tree = h.draw(); assert.equal(nodes(tree, node => node.type === "tr").length, 0);
  byLabel(tree, "本子单来源记录").props.onToggle({ currentTarget: { open: true } }); tree = h.draw(); assert.ok(renderToStaticMarkup(tree).includes("LINE-5000"));
  for (const size of [50, 100, 20]) { byLabel(tree, "本子单来源记录每页条数").props.onChange({ target: { value: String(size) } }); tree = h.draw(); assert.equal(rowsOf(tree, "本子单来源记录").length, size); assert.equal(byLabel(tree, "本子单来源记录跳转页码").props.value, "1"); }
});

test("sibling pages are independent, clamp by real count and keep current amounts separate from archived totals", async () => {
  const h = await interactiveTrace(await largeTrace()); let tree = h.draw();
  for (const label of ["本子单来源记录", "同一原单子单"]) { byLabel(tree, label).props.onToggle({ currentTarget: { open: true } }); tree = h.draw(); }
  button(byLabel(tree, "同一原单子单分页"), "下一页").props.onClick(); tree = h.draw();
  assert.equal(rowsOf(tree, "同一原单子单").length, 15); assert.equal(rowsOf(tree, "本子单来源记录").length, 20);
  assert.equal(byLabel(tree, "同一原单子单跳转页码").props.value, "2"); assert.equal(byLabel(tree, "本子单来源记录跳转页码").props.value, "1");
  const html = renderToStaticMarkup(tree); for (const text of ["原单含税总额（归档时）", "¥226.00", "当前含税金额", "¥120.00", "ARCH-35"]) assert.ok(html.includes(text), text);
  button(byLabel(tree, "同一原单子单分页"), "首页").props.onClick(); tree = h.draw(); assert.equal(rowsOf(tree, "同一原单子单").length, 20);
});

test("page jump validates range and Enter cannot submit the enclosing correction form", async () => {
  const h = await interactiveTrace(await largeTrace()); let tree = h.draw(); byLabel(tree, "本子单来源记录").props.onToggle({ currentTarget: { open: true } }); tree = h.draw();
  for (const value of ["", "0", "251", "1.5", "text", "1e2", "9999999999999999999"]) {
    byLabel(tree, "本子单来源记录跳转页码").props.onChange({ target: { value } }); tree = h.draw();
    assert.equal(button(byLabel(tree, "本子单来源记录分页"), "跳转").props.disabled, true, value); button(byLabel(tree, "本子单来源记录分页"), "跳转").props.onClick(); tree = h.draw();
    assert.ok(renderToStaticMarkup(tree).includes("第 1 / 250 页"));
  }
  byLabel(tree, "本子单来源记录跳转页码").props.onChange({ target: { value: "137" } }); tree = h.draw(); let prevented = false, stopped = false;
  byLabel(tree, "本子单来源记录跳转页码").props.onKeyDown({ key: "Enter", preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } }); tree = h.draw();
  assert.ok(prevented && stopped); assert.ok(renderToStaticMarkup(tree).includes("第 137 / 250 页"));
  assert.equal(nodes(tree, node => node.type === "form").length, 0);
  assert.ok(nodes(tree, node => node.type === "button").every(node => node.props.type === "button"));
  assert.ok(nodes(tree, node => node.type === "input" || node.type === "select").every(node => !node.props.name));
});

test("changing original group or sibling resets both tables even with a shared header, while same-order refresh retains page", async () => {
  const trace = await largeTrace(101); trace.sourceRows.unshift({ ...trace.sourceRows[0], recordId: 4, entityType: "order" });
  const h = await interactiveTrace(trace); let tree = h.draw(); byLabel(tree, "本子单来源记录").props.onToggle({ currentTarget: { open: true } }); tree = h.draw(); button(byLabel(tree, "本子单来源记录分页"), "末页").props.onClick(); tree = h.draw();
  assert.equal(byLabel(tree, "本子单来源记录跳转页码").props.value, "6");
  tree = h.draw({ ...trace, relatedOrders: trace.relatedOrders.map(order => ({ ...order, amountIncludingTax: "121.00" })) }); assert.equal(byLabel(tree, "本子单来源记录跳转页码").props.value, "6");
  const sibling = { ...trace, sourceRows: trace.sourceRows.map(row => row.entityType === "order" ? row : { ...row, recordId: row.recordId + 10000 }) };
  tree = h.draw(sibling); assert.equal(nodes(tree, node => node.type === "tr").length, 0);
  byLabel(tree, "本子单来源记录").props.onToggle({ currentTarget: { open: true } }); tree = h.draw(); assert.equal(byLabel(tree, "本子单来源记录跳转页码").props.value, "1");
  button(byLabel(tree, "本子单来源记录分页"), "末页").props.onClick(); tree = h.draw({ ...sibling, sourceGroupId: 999 }); assert.equal(nodes(tree, node => node.type === "tr").length, 0);
  byLabel(tree, "本子单来源记录").props.onToggle({ currentTarget: { open: true } }); tree = h.draw(); assert.equal(byLabel(tree, "本子单来源记录跳转页码").props.value, "1");
});

test("empty source lists have an honest empty state and no enabled out-of-range movement", async () => {
  const trace = await largeTrace(0); trace.relatedOrders = []; const h = await interactiveTrace(trace); let tree = h.draw();
  for (const label of ["本子单来源记录", "同一原单子单"]) { byLabel(tree, label).props.onToggle({ currentTarget: { open: true } }); tree = h.draw(); assert.ok(renderToStaticMarkup(byLabel(tree, label)).includes("暂无记录")); for (const action of ["首页", "上一页", "下一页", "末页"]) assert.equal(button(byLabel(tree, `${label}分页`), action).props.disabled, true); }
});
