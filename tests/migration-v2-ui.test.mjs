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

test("custom field UI presents searchable metadata as future index planning", async () => {   const component = await source("app/components/EnterpriseModulePages.tsx");   assert.match(component, /搜索索引规划/);   assert.match(component, /预留搜索索引/);   assert.match(component, /当前用于字段定义，搜索索引功能尚未启用/);   assert.doesNotMatch(component, /<th>可搜索<\/th>|允许搜索/); });
