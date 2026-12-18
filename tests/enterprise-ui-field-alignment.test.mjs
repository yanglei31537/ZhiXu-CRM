import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");

test("supplier UI captures aligned fields without exposing bank account values", async () => {
  const page = await source("app/components/EnterpriseModulePages.tsx");
  const productsStart = page.indexOf("export function ProductsPage");
  const productsEnd = page.indexOf("export function OrganizationPage", productsStart);
  const products = page.slice(productsStart, productsEnd);
  const tableStart = products.indexOf('{tab === "suppliers" && <div className="data-table-wrap">');
  const tableEnd = products.indexOf("</table>", tableStart);
  assert.ok(tableStart >= 0 && tableEnd > tableStart, "supplier table must be present");
  const supplierTable = products.slice(tableStart, tableEnd + "</table>".length);

  for (const name of ["shortName", "bankName", "bankAccount", "purchasingDepartment", "purchaserName", "settlementMethod"]) {
    assert.match(products, new RegExp(`name=\\"${name}\\"`), `${name} supplier input is missing`);
  }
  assert.match(products, /name="bankAccount" type="password" autoComplete="new-password"/);
  assert.match(products, /银行账号（敏感）/);
  assert.match(products, /保存后不会在列表或表单中回显原值/);
  assert.match(supplierTable, /item\.shortName/);
  assert.match(supplierTable, /item\.purchaserName/);
  assert.match(supplierTable, /item\.purchasingDepartment/);
  assert.match(supplierTable, /item\.settlementMethod/);
  assert.doesNotMatch(supplierTable, /bankAccount|bank_account|银行账号/);
  const accounts = page.match(/<input\b[^>]*\bname="bankAccount"[^>]*>/g) ?? [];
  assert.equal(accounts.length, 2, "both create and edit must use write-only account inputs");
  for (const input of accounts) {
    assert.match(input, /type="password" autoComplete="new-password"/);
    assert.doesNotMatch(input, /\b(?:defaultValue|value)\s*=|\{\s*\.\.\./, "never prefill an account value");
  }
});

test("warehouse types are rendered with Chinese business labels", async () => {
  const page = await source("app/components/EnterpriseModulePages.tsx");
  assert.match(page, /function warehouseTypeLabel\(value: string\)/);
  for (const [value, label] of [["shipping", "发货仓"], ["returns", "退货仓"], ["defective", "残次仓"], ["reserve", "备货仓"], ["general", "普通仓"]]) {
    assert.match(page, new RegExp(`${value}: \\"${label}\\"`));
  }
  assert.match(page, /<td>\{warehouseTypeLabel\(item\.warehouseType\)\}<\/td>/);
  assert.doesNotMatch(page, /<td>\{item\.warehouseType \|\| "普通仓"\}<\/td>/);
});

test("select custom fields send normalized options only for option types", async () => {
  const page = await source("app/components/EnterpriseModulePages.tsx");
  const start = page.indexOf("export function CustomFieldsPage");
  const end = page.indexOf("function warehouseTypeLabel", start);
  const customFields = page.slice(start, end);

  assert.match(customFields, /useState\("text"\)/);
  assert.match(customFields, /value=\{fieldDataType\} onChange=\{event => setFieldDataType\(event\.target\.value\)\}/);
  assert.match(customFields, /fieldDataType === "select" \|\| fieldDataType === "multi_select"/);
  assert.match(customFields, /name="options" required/);
  assert.ok(customFields.includes('.split(/[，,]/)'));
  assert.match(customFields, /\.\.\.\(supportsOptions \? \{ options \} : \{\}\)/);
  assert.doesNotMatch(customFields, /options:\s*\[\]/);
});

test("user guide does not claim unfinished opening balances can be submitted", async () => {
  const guide = await source("docs/user-guide.md");
  assert.match(guide, /期初库存属于独立迁移批次/);
  assert.match(guide, /库存及财务期初尚未完成专用导入、校验、复核和提交验收/);
  assert.match(guide, /不得在迁移项目中标记为可提交/);
  assert.match(guide, /现阶段不能在迁移项目中录入或提交期初/);
  assert.match(guide, /不能用普通库存调整冒充期初/);
  assert.doesNotMatch(guide, /再由有权限的人员录入期初或库存调整/);
});
