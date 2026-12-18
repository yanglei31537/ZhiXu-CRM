import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-migration-mapping-validation")) throw new Error("Explicit isolated validation flag required");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PG 55432 allowed");
const name = `zhixu_validation_mapping_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_mapping_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 5 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { encryptSecret, decryptSecret } = await import("../lib/secrets.ts");
  const service = await import("../lib/migration-workspace-service.ts");
  const { migrationSourceToTargetMapping } = await import("../lib/migration-v2.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('独立映射校验公司','TESTCOMPANY0000006')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('mapping-auditor','隔离校验',0)"), displayName: "隔离校验" };
  const stage = async (values, fieldMapping, extras = {}) => {
    const projectId = `MIG-${randomUUID()}`, fileId = `FILE-${randomUUID()}`, sourceId = `SRC-${randomUUID()}`;
    await pool.query("INSERT INTO migration_projects(id,company_id,name,source_provider,status,created_by_user_id) VALUES ($1,$2,'映射隔离项目',$1,'ready',$3)", [projectId, companyId, actor.id]);
    await pool.query("INSERT INTO source_documents(id,company_id,object_key,original_name,content_type,size) VALUES ($1,$2,'isolated-only','fixture.csv','text/csv',100)", [sourceId, companyId]);
    await pool.query("INSERT INTO migration_files(id,company_id,project_id,source_document_id,module,file_format,file_hash,status) VALUES ($1,$2,$3,$4,'products','csv',$5,'ready')", [fileId, companyId, projectId, sourceId, randomBytes(32).toString("hex")]);
    const rawEncrypted = await encryptSecret(JSON.stringify({ values, source: { sourceDocumentId: sourceId, sheetName: "Sheet1", rowNumber: 2 } }));
    const recordId = await insert("INSERT INTO migration_records(company_id,project_id,file_id,source_sheet,source_row_number,entity_type,raw_encrypted,proposed_json,status) VALUES ($1,$2,$3,'Sheet1',2,'product',$4,$5,'pending')", [companyId, projectId, fileId, rawEncrypted, JSON.stringify({ aiOnlySuggestion: true, fieldMapping, ...extras })]);
    return { projectId, fileId, sourceId, recordId, rawEncrypted };
  };
  const listing = (project, canEdit = true) => service.getMigrationWorkspace(db, companyId, project.projectId, new URLSearchParams(), canEdit);
  const validate = async project => service.validateMigrationWorkspace(db, companyId, project.projectId, actor, { companyId, projectRevision: (await listing(project)).projectRevision });
  const commit = async project => {
    const current = await listing(project);
    return service.commitMigrationWorkspace(db, companyId, project.projectId, actor, { companyId, projectRevision: current.projectRevision, requestId: randomUUID(), recordIds: [project.recordId] });
  };
  const sourceValues = { 编码: "P-AI", 名称: "历史AI产品", 单位: "件" };
  const legacyAi = await stage(sourceValues, { code: "编码", name: "名称", unit: "单位", specification: null });
  let preview = await listing(legacyAi);
  assert.equal(preview.records[0].normalized.code, "P-AI"); assert.equal(preview.records[0].normalized.name, "历史AI产品");
  assert.deepEqual(preview.sheets[0].fieldMapping, { 编码: "code", 名称: "name", 单位: "unit" });
  assert.equal((await validate(legacyAi)).ready, 1); await commit(legacyAi);
  assert.equal((await pool.query("SELECT name FROM products WHERE company_id=$1 AND code='P-AI'", [companyId])).rows[0].name, "历史AI产品");
  pass("legacy target-to-header AI suggestion previews the correct fields and commits a real product without remapping");

  const legacyManual = await stage({ ...sourceValues, 编码: "P-MANUAL" }, { 编码: "code", 名称: "name", 单位: "unit" });
  assert.equal((await listing(legacyManual)).records[0].normalized.code, "P-MANUAL");
  assert.equal((await validate(legacyManual)).ready, 1); await commit(legacyManual);
  pass("legacy manual source-to-target mapping remains correct even with the stale aiOnlySuggestion flag");

  const ambiguous = await stage({ code: "P-REVIEW", name: "歧义产品", unit: "件" }, { code: "name", name: "unit", unit: "code" });
  preview = await listing(ambiguous);
  assert.equal(preview.records[0].status, "blocked"); assert.equal(preview.sheets[0].mappingNeedsReview, true);
  assert.ok(preview.records[0].issues.some(i => i.code === "migration_mapping_direction_review"));
  assert.equal((await validate(ambiguous)).blocked, 1);
  await assert.rejects(() => commit(ambiguous));
  assert.equal(Number((await pool.query("SELECT count(*) AS n FROM products WHERE company_id=$1", [companyId])).rows[0].n), 2);
  pass("both-valid cyclic mappings are displayed as blocked and cannot create wrong business values");

  await service.mapMigrationSheet(db, companyId, ambiguous.projectId, actor, { companyId, projectRevision: (await listing(ambiguous)).projectRevision, fileId: ambiguous.fileId, sourceSheet: "Sheet1", entityType: "product", fields: { code: "code", name: "name", unit: "unit" }, reason: "重新核对原始列" });
  preview = await listing(ambiguous); assert.equal(preview.sheets[0].mappingNeedsReview, false); assert.equal(preview.records[0].status, "ready");
  assert.equal(preview.records[0].normalized.code, "P-REVIEW"); await commit(ambiguous);
  const saved = (await pool.query("SELECT raw_encrypted,proposed_json FROM migration_records WHERE company_id=$1 AND id=$2", [companyId, ambiguous.recordId])).rows[0];
  assert.equal(saved.raw_encrypted, ambiguous.rawEncrypted); assert.equal(saved.proposed_json.fieldMappingDirection, "source_to_target");
  assert.equal(JSON.parse(await decryptSecret(saved.raw_encrypted)).values.code, "P-REVIEW");
  assert.ok(Number((await pool.query("SELECT count(*) AS n FROM migration_record_versions WHERE company_id=$1 AND record_id=$2", [companyId, ambiguous.recordId])).rows[0].n) >= 2);
  pass("explicit sheet remap clears ambiguity, preserves encrypted original data and version history, then commits correctly");

  const explicit = await stage({ ...sourceValues, 编码: "P-NEW" }, migrationSourceToTargetMapping({ code: "编码", name: "名称", unit: "单位" }), { fieldMappingDirection: "source_to_target" });
  assert.equal((await listing(explicit)).records[0].normalized.code, "P-NEW");
  assert.equal((await validate(explicit)).ready, 1);
  const readonly = await listing(explicit, false);
  assert.deepEqual(readonly.records[0].rawValues, {}); assert.deepEqual(readonly.records[0].normalized, {}); assert.deepEqual(readonly.sheets, []);
  const invalid = await stage({ ...sourceValues, 编码: "P-INVALID" }, { code: "编码" }, { fieldMappingDirection: "source_to_target" });
  assert.equal((await validate(invalid)).blocked, 1); await assert.rejects(() => commit(invalid));
  pass("new explicit mappings work while wrong markers block; read-only listings reveal no raw or normalized source data");
  console.log(JSON.stringify({ status: "PASS", checks, userBusinessDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated mapping validation database"); }
  await admin.end();
}
