import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";

const source = await readFile(new URL("../app/components/CustomFieldValuesEditor.tsx", import.meta.url), "utf8");
const exports = {};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
  exports, FormData, fetch, AbortController, require: name => name === "react" ? React : jsx,
});
const field = (dataType, extra = {}) => ({ fieldKey: dataType, label: `${dataType}字段`, dataType, required: true, options: ["A", "B"], validation: {}, ...extra });
const fields = [field("text"), field("number", { validation: { min: 0, max: 10 } }), field("boolean"), field("date"), field("datetime"), field("select"), field("multi_select")];
const render = props => renderToStaticMarkup(React.createElement(exports.default, props));

test("actual dynamic editor renders every supported type, labels, mandatory rules and stored values", () => {
  const html = render({ fields, prefix: "p_", values: { text: "原有值", number: 0, boolean: false, date: "2026-01-02", datetime: "2026-01-02T09:00:00+08:00", select: "B", multi_select: ["A", "B"] } });
  for (const f of fields) { assert.ok(html.includes(`name="p_${f.fieldKey}"`)); assert.ok(html.includes(f.label)); }
  assert.match(html, /min="0" max="10"/); assert.match(html, /multiple=""/);
  assert.match(html, /value="false" selected=""/); assert.match(html, /value="2026-01-02T09:00:00\+08:00"/);
  assert.match(html, /原有值/); assert.equal((html.match(/required=""/g) ?? []).length, 7);
});

test("serializer preserves false, numeric zero, all selected values and timezone text without posting raw controls", () => {
  const form = new FormData(); form.set("code", "P001");
  for (const [k, value] of Object.entries({ text: "内容", number: "0", boolean: "false", date: "2026-01-02", datetime: "2026-01-02T09:00:00+08:00", select: "B" })) form.set(`p_${k}`, value);
  form.append("p_multi_select", "A"); form.append("p_multi_select", "B");
  const result = JSON.parse(JSON.stringify(exports.customValuesFromForm(form, fields, "p_")));
  assert.deepEqual(result, { text: "内容", number: 0, boolean: false, date: "2026-01-02", datetime: "2026-01-02T09:00:00+08:00", select: "B", multi_select: ["A", "B"] });
  assert.deepEqual(JSON.parse(JSON.stringify(exports.withoutCustomInputs(form, "p_"))), { code: "P001" });
  assert.equal(exports.customValuesFromForm(new FormData(), [field("number")], "p_").number, null);
});

test("load errors are inline and expose retry; archived values are not rendered or resubmitted", () => {
  assert.match(render({ fields: [], loading: true }), /正在加载/);
  assert.match(render({ fields: [], error: "没有权限", onRetry: () => {} }), /role="alert".*没有权限/);
  assert.match(render({ fields: [], error: "失败", onRetry: () => {} }), /重试/);
  assert.doesNotMatch(render({ fields: [field("text")], values: { archived: "不应重新提交" } }), /不应重新提交/);
  assert.match(source, /onInvalidCapture/); assert.match(source, /此项为必填项/);
  assert.match(source, /controller.signal.aborted/);
});

test("business and HR forms share controls; all requested entity forms submit scoped custom values", async () => {
  const page = await readFile(new URL("../app/components/EnterpriseModulePages.tsx", import.meta.url), "utf8");
  assert.match(page, /import CustomFieldValuesEditor, \{ customFieldInput, customValuesFromForm/);
  assert.doesNotMatch(page, /function customFieldInput/);
  for (const prefix of ["master_custom_", "warehouse_custom_", "inventory_custom_", "inventory_line_custom_"]) {
    assert.ok(page.includes(`prefix="${prefix}"`)); assert.ok(page.includes(`customValuesFromForm(form${prefix.startsWith("inventory") ? "Data" : ""}, `));
  }
  assert.match(page, /if \(!form.checkValidity\(\)/);
  assert.match(page, /lines: \[\{ productId: body.productId[\s\S]*customValues: customValuesFromForm\(formData, lineFields.fields/);
  assert.match(page, /useDialogDismissGuard\(\{ busy, onClose \}\)/);
  assert.match(page, /data-dialog-dismiss/);
  const inline = await readFile(new URL("../app/components/InlineFieldSettings.tsx",import.meta.url),"utf8");
  assert.match(inline,/name="fieldKey".*留空自动生成/);
  assert.match(inline,/name="sortOrder"/);
  assert.match(inline,/!lifecycle \? "PUT" : change\?\.action==="restore" \? "PATCH":"DELETE"/);
});
