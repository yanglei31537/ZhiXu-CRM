import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { DATA_IMPORT_MAX_BYTES } from "../lib/data-import-limits.js";

const read = path => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const parserLimits = { maxTotalRows: 5_000, maxSheetRows: 2_000, maxColumns: 100 };

test("migration V2 keeps the direct-upload and 10GB capability boundary honest", () => {
  assert.equal(DATA_IMPORT_MAX_BYTES, 20 * 1024 * 1024);
});

test("project list and creation advertise the implemented small-file registration honestly", async () => {
  const source = await read("app/api/migrations/projects/route.ts");
  assert.match(source, /directUpload: true/);
  assert.match(source, /directUploadMaxBytes: DATA_IMPORT_MAX_BYTES/);
  assert.match(source, /resumableUpload: false/);
  assert.match(source, /tenGigabyteUpload: false/);
  assert.match(source, /action: "register_files", available: true/);
  assert.match(source, /endpoint: `\/api\/migrations\/projects\/\$\{id\}\/files`/);
  for (const [key, value] of Object.entries(parserLimits)) {
    assert.match(source, new RegExp(`${key}: DATA_IMPORT_MAX_`));
    assert.ok(value > 0);
  }
});

test("AI suggestions use exact headers and only approved employee fields", async () => {
  const source = await read("lib/migration-v2.ts");
  assert.match(source, /originalPermissionText/);
  assert.match(source, /source\.headers\.includes\(sourceHeader\)/);
  assert.match(source, /AI 返回了未允许的目标字段/);
  assert.doesNotMatch(source, /employee:\s*\[[^\]]*"role"/);
  assert.doesNotMatch(source, /UPDATE\s+(?:users|company_members)\b/i);
});

test("AI catalog allows only tenant-scoped active custom definitions and aliases", async () => {
  const source = await read("lib/migration-v2.ts");
  assert.match(source, /FROM custom_field_definitions WHERE company_id=\? AND status='active'/);
  assert.match(source, /ai_aliases_json/);
  assert.match(source, /targetKey: `customValues\.\$\{fieldKey\}`/);
  assert.match(source, /customFields\.filter\(field => field\.entityType === entityType\)/);
  assert.doesNotMatch(source, /ENTITY_FIELDS[\s\S]{0,2500}"customValues"/);
});

test("AI sample builder redacts secrets and masks contact data", async () => {
  const source = await read("lib/migration-v2.ts");
  assert.match(source, /密码\|口令\|授权码/);
  assert.match(source, /api\[\\s_-\]\*key/);
  assert.match(source, /身份证/);
  assert.match(source, /return "\[已脱敏\]"/);
  assert.match(source, /电话\|手机\|联系电话/);
  assert.match(source, /邮箱\|电子邮件/);
  assert.match(source, /详细地址\|联系地址\|注册地址/);
});

test("file registration is tenant-scoped, hash-deduplicated and traceable", async () => {
  const source = await read("app/api/migrations/projects/[id]/files/route.ts");
  assert.match(source, /requireCompanyPermission\(request, companyId, "migrations\.create"\)/);
  assert.match(source, /createHash\("sha256"\)/);
  assert.match(source, /pg_advisory_xact_lock/);
  assert.match(source, /WHERE company_id=\? AND module=\? AND file_hash=\?/);
  assert.match(source, /INSERT INTO source_documents/);
  assert.match(source, /INSERT INTO migration_files/);
  assert.match(source, /companyId, projectId, documentId/);
  assert.match(source, /projectSummary\.requestedModuleTypes/);
  assert.match(source, /projectSummary\.moduleTypes/);
  assert.match(source, /10GB.*尚未实现/);
  assert.match(source, /rawContentLength = request\.headers\.get\("content-length"\)/);
  assert.match(source, /status: 411/);
  assert.match(source, /\^\[1-9\]\\d\*\$/);
  assert.ok(source.indexOf("request.headers.get(\"content-length\")") < source.indexOf("request.formData()"));
});

test("analysis queues with migrations.analyze and runs outside the response", async () => {
  const source = await read("app/api/migrations/projects/[id]/analyze/route.ts");
  assert.match(source, /requireMutationOrigin\(request\)/);
  assert.match(source, /requireCompanyPermission\(request, companyId, "migrations\.analyze"\)/);
  assert.match(source, /after\(async \(\) =>/);
  assert.match(source, /processMigrationAnalysisQueue/);
  assert.match(source, /durableExternalWorker: false/);
});

test("stale queued or running analysis can be recovered without duplicating fresh work", async () => {
  const route = await read("app/api/migrations/projects/[id]/analyze/route.ts");
  const worker = await read("lib/migration-v2.ts");
  assert.match(route, /Date\.now\(\) - 15 \* 60_000/);
  assert.match(route, /\["queued", "running"\]/);
  assert.match(route, /recover_migration_analysis/);
  assert.match(route, /runId = randomUUID\(\)/);
  assert.match(route, /LIMIT 10 FOR UPDATE/);
  assert.match(route, /\]\.slice\(0, 10\)/);
  assert.match(worker, /currentAnalysis\.runId/);
  assert.match(worker, /String\(currentAnalysis\.runId \?\? ""\) !== file\.runId/);
});

test("worker verifies provenance and never writes accounts, roles or business entities", async () => {
  const source = await read("lib/migration-v2.ts");
  assert.match(source, /actualHash !== file\.fileHash/);
  assert.match(source, /sourceDocumentId: file\.sourceDocumentId/);
  assert.match(source, /rawEncrypted: await encryptSecret/);
  assert.match(source, /INSERT INTO migration_records/);
  assert.match(source, /INSERT INTO migration_issues/);
  assert.match(source, /businessEntitiesWritten: 0/);
  assert.match(source, /accountOrRoleWrites: 0/);
  assert.doesNotMatch(source, /UPDATE\s+(?:users|company_members)\b/i);
  assert.doesNotMatch(source, /INSERT INTO\s+(?:users|company_members|products|customers|orders)\b/i);
});

test("historical flat-line mappings retain header fields and the source workbook date system", async () => {
  const source = await read("lib/migration-v2.ts");
  const itemFields = source.match(/order_item:\s*\[([^\]]+)\]/)?.[1] || "";
  for (const field of ["externalOrderKey", "externalLineKey", "customerCode", "departmentCode", "orderDate", "currency", "priceBasis", "paymentStatus", "amountIncludingTax"]) {
    assert.ok(itemFields.includes(`"${field}"`), field);
  }
  assert.match(source, /source: \{ sourceDocumentId: file\.sourceDocumentId[^\n]+excelDateSystem: workbook\.excelDateSystem/);
  assert.match(source, /rowCount: protectedRows\.length[^\n]+excelDateSystem: workbook\.excelDateSystem/);
  assert.doesNotMatch(source, /excelDateSystem:\s*workbook\.excelDateSystem\s*\|\|\s*["']1900/);
  assert.match(source, /不得用上传时间、物理行号或猜测的日期代替来源键/);
});

test("project detail requires tenant read permission and exposes no raw row payload", async () => {
  const source = await read("app/api/migrations/projects/[id]/route.ts");
  assert.match(source, /requireCompanyPermission\(request, companyId, "migrations\.read"\)/);
  assert.match(source, /p\.id=\? AND p\.company_id=\?/);
  assert.match(source, /tenGigabyteUpload: false/);
  assert.match(source, /commitImplemented: true/);
  assert.match(source, /commitEntityTypes: MIGRATION_COMMIT_ENTITIES/);
  assert.match(source, /maxCommitRecords: 500/);
  assert.match(source, /historicalOrderCommit: true/);
  assert.match(source, /historicalOrderModes: \["archive_only"\]/);
  assert.match(source, /historicalOrderMaxCommitGroups: 20/);
  assert.match(source, /historicalOrderMaxProjectRecords: 5000/);
  assert.match(source, /inventoryCommit: false/);
  assert.doesNotMatch(source, /raw_encrypted/);
});

test("any failed file keeps the project failed instead of presenting it as ready", async () => {
  const source = await read("lib/migration-v2.ts");
  assert.match(source, /byStatus\.uploaded[\s\S]*byStatus\.failed[\s\S]*\? "failed"/);
  assert.doesNotMatch(source, /byStatus\.failed[\s\S]{0,160}byStatus\.ready/);
  assert.match(source, /byStatus\.blocked[\s\S]{0,80}\? "failed"/);
});
