import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");

test("dashboard exposes the required permission-filtered workbench shortcuts", async () => {
  const page = await source("app/page.tsx");
  const catalogStart = page.indexOf("const workbenchShortcutCatalog");
  const catalogEnd = page.indexOf("type CustomerRow", catalogStart);
  const catalog = page.slice(catalogStart, catalogEnd);
  const expected = [
    ["订单管理", "orders"],
    ["智能采集", "intake"],
    ["客户档案", "customers"],
    ["商品资料", "products"],
    ["部门档案", "hr-departments"],
    ["员工档案", "hr-employees"],
    ["权限待确认", "hr-permissions"],
    ["库存管理", "inventory"],
    ["仓库调拨", "inventory-transfers"],
    ["库存单据与流水", "inventory-documents"],
    ["数据迁移", "migrations"],
    ["经营报表", "reports"],
  ];

  for (const [label, section] of expected) {
    assert.match(page, new RegExp(`id: \\"${section}\\"[^\\n]+label: \\"${label}\\"`), `${label} navigation entry is missing`);
  }
  assert.match(page, /id: "hr", label: "人事"/);
  assert.match(page, /id === "organization" \? \["hr-departments", "hr-employees", "hr-permissions"\] : \[id\]/);
  assert.match(page, /if \(section === "hr-departments"\) return can\("departments\.read"\)/);
  assert.match(page, /if \(section === "hr-employees" \|\| section === "hr-permissions"\) return can\("employees\.read"\)/);
  assert.match(page, /workbenchShortcutCatalog\.filter\(item => isSectionAllowed\(item\.section, can, canAny\)\s*&& \(item\.section !== "custom-modules" \|\| can\("custom_fields\.manage"\) \|\| modules\.length > 0\)\)/);
  assert.match(catalog, /navGroups\.filter\(group => group\.id !== "workspace"\)\.flatMap/);
  assert.match(catalog, /group\.items\.map\(item => \(\{ id: item\.id, section: item\.id, label: item\.label, domain: group\.label/);
  assert.match(page, /const workbenchDomainOrder[^\n]+navGroups\.filter\(group => group\.id !== "workspace"\)\.map\(group => group\.label\)/);
});

test("workbench configuration is scoped to company and user", async () => {
  const page = await source("app/page.tsx");
  const start = page.indexOf("function Dashboard");
  const end = page.indexOf("function Intake", start);
  const dashboard = page.slice(start, end);

  assert.match(dashboard, /`zhixu-workbench-shortcuts:\$\{company\.id\}:\$\{user\.id\}`/);
  assert.match(dashboard, /window\.localStorage\.getItem\(shortcutStorageKey\)/);
  assert.match(dashboard, /window\.localStorage\.setItem\(shortcutStorageKey, JSON\.stringify\(next\)\)/);
  assert.match(dashboard, /配置快捷入口/);
  assert.match(dashboard, /请至少保留一个快捷入口/);
  assert.match(dashboard, /shortcutDraft\.length === 0/);
});

test("dashboard stays compact and hides protected data", async () => {
  const page = await source("app/page.tsx");
  const start = page.indexOf("function Dashboard");
  const end = page.indexOf("function Intake", start);
  const dashboard = page.slice(start, end);

  assert.doesNotMatch(dashboard, /今日订单处理|flow-row/);
  assert.doesNotMatch(dashboard, /新闻|广告|限时|立即购买|品牌故事/);
  assert.match(dashboard, /const warehouseOnly = can\("warehouse\.read"\) && !can\("inventory\.read"\)/);
  assert.match(dashboard, /\{warehouseOnly && <WarehouseDashboard companyId=\{company.id\}/);
  assert.match(dashboard, /\{!warehouseOnly && can\("reports\.read"\) && <div className="metrics-grid workbench-metrics">/);
  assert.match(dashboard, /\{!warehouseOnly && <div className="workbench-lower-grid">/);
  assert.match(dashboard, /\{can\("orders\.read"\) && <article className="panel workbench-recent">/);
  assert.match(dashboard, /can\("audit\.read"\)[\s\S]+最近操作/);
  assert.match(dashboard, /attentionItems\.filter\(item => isSectionAllowed\(item\.section, can, canAny\)\)/);
  assert.match(page, /if \(section === "dashboard"\) return canAny\(/);
  assert.match(page, /section === "dashboard" && isSectionAllowed\("dashboard", can, canAny\)/);
});

test("workbench uses modern responsive card styling", async () => {
  const css = await source("app/globals.css");
  for (const selector of [
    ".workbench-shortcuts",
    ".workbench-domain",
    ".workbench-shortcut-grid",
    ".workbench-shortcut",
    ".workbench-lower-grid",
    ".workbench-settings-modal",
    ".workbench-setting-list",
  ]) assert.ok(css.includes(selector), `${selector} style is missing`);
  assert.match(css, /@media \(max-width:560px\)[\s\S]+\.workbench-shortcut-grid/);
});
