import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");

test("migration V2 UI mounts the real workspace with tenant and complete permissions", async () => {
  const page = await source("app/page.tsx");
  assert.match(page, /"migrations\.read" \| "migrations\.create" \| "migrations\.analyze" \| "migrations\.commit"/);
  assert.match(page, /<MigrationWorkspace companyId=\{company\.id\} permissions=\{company\.permissions\} onOpenInventoryOpening=/);
  const component = await source("app/components/MigrationWorkspace.tsx");
  for (const permission of ["migrations.read", "migrations.create", "migrations.analyze", "migrations.commit"]) assert.ok(component.includes(`permissions.includes("${permission}")`));
});

test("project selection loads V2 detail, files, issues and capabilities", async () => {
  const migrations = await source("app/components/MigrationWorkspace.tsx");
  assert.match(migrations, /effectiveProjectId/);
  assert.match(migrations, /`\/api\/migrations\/projects\/\$\{encodeURIComponent\(effectiveProjectId\)\}\?companyId=\$\{companyId\}`/);
  assert.match(migrations, /detail\.data\?\.capabilities\.directUploadMaxBytes/);
  assert.match(migrations, /files\.map/);
  assert.match(migrations, /detail\.data\?\.issues\.map/);
  for (const label of ["文件与分析", "记录与修正", "校验问题", "入库结果"]) assert.ok(migrations.includes(label));
  assert.match(migrations, /if \(!analysisActive \|\| dialog\) return/);
  assert.match(migrations, /window\.setInterval\(refresh, 3000\)/);
});

test("create and direct upload UI enforce module, size and parser boundaries", async () => {
  const migrations = await source("app/components/MigrationWorkspace.tsx");
  assert.match(migrations, /form\.getAll\("moduleTypes"\)/);
  assert.match(migrations, /name="moduleTypes" value=\{module\}/);
  assert.match(migrations, /name="module" required/);
  assert.match(migrations, /type="file" name="file" required accept="\.csv,\.xlsx,\.json/);
  assert.match(migrations, /\/files`, form\)/);
  assert.match(migrations, /20 \* 1024 \* 1024/);
  assert.match(migrations, /file\.size > maximum/);
  assert.match(migrations, /总计最多 5,000 行/);
  assert.match(migrations, /单个工作表最多 2,000 行|单表 2,000 行/);
  assert.match(migrations, /100 列/);
  assert.match(migrations, /不支持 10GB、分片上传或断点续传/);
  assert.doesNotMatch(migrations, /10GB\s*已支持/);
});

test("analysis is permission gated, retryable and explicitly non-persistent", async () => {
  const migrations = await source("app/components/MigrationWorkspace.tsx");
  assert.match(migrations, /canAnalyze/);
  assert.match(migrations, /\["uploaded", "failed"\]\.includes\(file\.status\)/);
  assert.match(migrations, /\/analyze`, \{ companyId, fileIds: allowed \}/);
  assert.match(migrations, /分析是进程内任务/);
  assert.match(migrations, /分析只生成暂存记录，不会自动入库/);
  assert.match(migrations, /修改账号角色/);
  assert.match(migrations, /canCommitRecord/);
  assert.match(migrations, /明确选中/);
});

test("migration workspace has responsive modern styling", async () => {
  const css = await source("app/components/MigrationWorkspace.module.css");
  for (const selector of [".layout", ".projectList", ".boundaries", ".state", ".modulePicker", ".pagination", ".mappingTable"]) assert.ok(css.includes(selector), `${selector} is missing`);
  assert.match(css, /@media \(max-width: 1050px\)[\s\S]+\.layout/);
});

test("inline settings expose import aliases while hiding the inactive search-index option", async () => {
  const form = await source("app/components/InlineFieldSettings.tsx");
  assert.match(form, /AI 导入别名<input name="aiAliases"/);
  assert.doesNotMatch(form, /name="searchable"|预留搜索索引|可搜索|允许搜索/);
});

test("the required-field checkbox and its accessible label stay together at a compact size", async () => {
  const form = await source("app/components/InlineFieldSettings.tsx");
  const style = await source("app/components/InlineFieldSettings.module.css");
  assert.match(form, /<label className=\{styles\.required\}>\s*<input type="checkbox" name="required"\s*\/>\s*必填字段\s*<\/label>/);
  assert.match(style, /\.required\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*flex-direction:\s*row;/);
  assert.match(style, /\.required input\s*\{[^}]*width:\s*15px;[^}]*height:\s*15px;[^}]*min-height:\s*0;/);
});
