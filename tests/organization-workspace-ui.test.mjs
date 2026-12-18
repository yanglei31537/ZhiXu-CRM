import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");

test("organization workbench filters paged employees from a live department tree", async () => {
  const page = await source("app/components/EnterpriseModulePages.tsx");

  assert.match(page, /className="organization-workspace"/);
  assert.match(page, /className="organization-tree-panel"/);
  assert.match(page, />全部员工</);
  assert.match(page, />未分配部门</);
  assert.match(page, /flattenedDepartments\(data\.departments\)/);
  assert.match(page, /params\.set\("departmentId", String\(selectedDepartment\)\)/);
  assert.match(page, /setSelectedDepartment\(department\.id\)/);
  assert.match(page, /部门已新增，左侧组织树已同步/);
});

test("employee register provides persistent columns and operational custom fields", async () => {
  const page = await source("app/components/EnterpriseModulePages.tsx");

  assert.match(page, /aria-label="列设置"/);
  assert.match(page, /title="员工表格列设置"/);
  assert.match(page, /zhixu:organization-columns:/);
  assert.match(page, /preferenceScope = `\$\{companyId\}:\$\{preferenceOwnerKey\}`/);
  assert.match(page, /window\.localStorage\.setItem/);
  assert.match(page, /order: columnOrder, widths: columnWidths, frozen: frozenColumns/);
  assert.match(page, /moveDraftColumn\(column\.key, -1\)/);
  assert.match(page, /moveDraftColumn\(column\.key, 1\)/);
  assert.match(page, /aria-label=\{`\$\{column\.label\}列宽`\}/);
  assert.match(page, /normalizedColumnWidth\(column\.key, columnWidths\)/);
  assert.match(page, /className="organization-column-frozen"/);
  assert.match(page, /frozenColumns\.includes\(column\.key\)/);
  assert.match(page, /entityType: "employee"/);
  assert.match(page, /自定义列“\$\{result\.field\.label\}”已添加到末尾/);
  assert.match(page, /\/api\/organization\/employees\/\$\{editingEmployee\.id\}/);
  assert.match(page, /customValues: customValuesFromForm/);
  assert.match(page, /已保存 \$\{editingEmployee\.name\} 的自定义字段/);
  assert.match(page, /\/api\/custom-fields\/\$\{deletingField\.id\}/);
  assert.match(page, /method: "DELETE"/);
  assert.match(page, /reason: "管理员从员工列设置归档"/);
  assert.match(page, /aria-label=\{`归档自定义列\$\{column\.label\}`\}/);
  assert.match(page, /历史数据和操作记录不会删除/);
  assert.match(page, /method: "PUT"/);
  assert.match(page, /title="修改自定义列标题"/);
  assert.match(page, /自定义列已改名为“\$\{result\.field\.label\}”/);
});

test("employee pagination defaults to 20 and supports size, buttons and arbitrary jump", async () => {
  const page = await source("app/components/EnterpriseModulePages.tsx");

  assert.match(page, /useState\(20\)/);
  assert.match(page, /pageSize: String\(pageSize\)/);
  assert.match(page, /<option value="20">20 条\/页<\/option>/);
  assert.match(page, /pageNumbers\(data\.pagination\.page, data\.pagination\.totalPages\)/);
  assert.match(page, /aria-label="上一页"/);
  assert.match(page, /aria-label="下一页"/);
  assert.match(page, /aria-label="跳转页码"/);
  assert.match(page, /onSubmit=\{submitJumpPage\}/);
});

test("organization workbench stays usable on narrow screens", async () => {
  const css = await source("app/globals.css");

  assert.match(css, /\.organization-workspace\{[^}]*grid-template-columns:238px minmax\(0,1fr\)/);
  assert.match(css, /\.organization-table-scroll\{[^}]*overflow:auto/);
  assert.match(css, /@media \(max-width:700px\)[\s\S]+\.organization-workspace\{display:block/);
  assert.match(css, /\.organization-column-manager/);
  assert.match(css, /\.organization-data-table th\.is-frozen/);
  assert.match(css, /\.modal-large\{width:min\(1040px,calc\(100vw - 24px\)\);height:min\(760px,calc\(100vh - 24px\)\)/);
  assert.match(css, /\.organization-data-table td\.is-frozen\{background:#fff\}/);
  assert.match(css, /\.organization-column-manager-scroll\{[^}]*overflow-y:auto;overflow-x:hidden/);
  assert.match(css, /@media \(max-width:700px\)[\s\S]+\.organization-column-manager-row\{[^}]*grid-template-areas:/);
  assert.match(css, /\.organization-pagination/);
});

test("column settings use a cancellable draft and validate widths only on blur or confirm", async () => {
  const page = await source("app/components/EnterpriseModulePages.tsx");
  const open = page.slice(page.indexOf("function openColumnSettings"), page.indexOf("function goToPage"));

  assert.match(open, /setColumnDraft\(\{/);
  assert.match(open, /function cancelColumnSettings\(\) \{ setColumnDraft\(null\)/);
  assert.match(open, /function resetColumnLayoutDraft\(\) \{[\s\S]+setColumnDraft\(\{/);
  assert.match(open, /function commitColumnLayout\(\)[\s\S]+setHiddenColumns\(hidden\); setColumnOrder\(completeOrder\); setColumnWidths\(widths\); setFrozenColumns\(frozen\)/);
  assert.match(page, /onBlur=\{\(\) => validateDraftColumnWidth\(column\.key\)\}/);
  assert.match(page, /value=\{columnDraft\.widths\[column\.key\] \?\? ""\}/);
  assert.match(page, /宽度必须为 70-360 像素/);
  assert.match(page, /onClose=\{cancelColumnSettings\}/);
  assert.match(page, />取消<\/button><button type="button" className="primary-btn" onClick=\{commitColumnLayout\}>确定/);
});

test("column identity, archive lifecycle and per-column freezing stay explicit", async () => {
  const page = await source("app/components/EnterpriseModulePages.tsx");

  assert.match(page, /disabled=\{column\.key === "name"\}/);
  assert.match(page, /column\.key === "name" \? "固定显示"/);
  assert.match(page, /MAX_FROZEN_COLUMNS_WIDTH = 420/);
  assert.match(page, /frozen: current\.frozen\.filter\(item => item !== key\)/);
  assert.match(page, /includeArchived=1/);
  assert.match(page, /action: "restore"/);
  assert.match(page, /自定义列“\$\{result\.field\.label\}”已恢复/);
  assert.match(page, /onClick=\{returnToColumnSettings\}>取消/);
});

test("organization column preferences are isolated by company and signed-in user", async () => {
  const [component, shell] = await Promise.all([
    source("app/components/EnterpriseModulePages.tsx"),
    source("app/page.tsx"),
  ]);

  assert.match(component, /preferenceOwnerKey: string/);
  assert.match(component, /preferencesScopeKey !== preferenceScope/);
  assert.match(shell, /preferenceOwnerKey=\{String\(user\.id\)\}/);
  assert.match(shell, /key=\{`\$\{company\.id\}:\$\{user\.id\}:\$\{section\}`\}/);
});
