import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-opening-rbac-validation")) throw new Error("Requires --confirm-isolated-opening-rbac-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1"].includes(original.hostname) && original.port === "55432", "Only local development PostgreSQL 55432 is accepted");
const name = `zhixu_validation_open_rbac_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_open_rbac_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
const savedFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External HTTP is forbidden by this isolated validation"); };
let pool, created = false, checks = 0;
const pass = message => { checks++; console.log(`PASS ${message}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  assert.ok((await pool.query("SELECT to_regclass('inventory_openings') AS name")).rows[0].name, "Opening migration must be registered before this suite runs");
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { COMPANY_ROLES } = await import("../lib/auth.ts");
  const { encryptSecret } = await import("../lib/secrets.ts");
  const { GET, POST } = await import("../app/api/inventory/opening/route.ts");
  const { POST: inventoryPost } = await import("../app/api/inventory/route.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('期初权限验证公司','TESTCOMPANY0000001')");
  const foreignId = await insert("INSERT INTO companies(name,tax_number) VALUES ('期初权限隔离公司','TESTCOMPANY0000002')");
  const ownerId = await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('opening-rbac-owner','期初权限所有者','platform_admin',0)");
  const operatorId = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('opening-rbac-operator','期初权限操作员',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, ownerId, operatorId]);
  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const owner = await session(ownerId), operator = await session(operatorId);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'OPEN','期初仓')", [companyId]);
  const productId = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'SKU','期初商品','个')", [companyId]);
  const origin = "http://127.0.0.1:3001", url = `${origin}/api/inventory/opening`;
  const req = (body, cookie = owner, path = url) => new Request(path, { method: "POST", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ companyId, requestId: randomUUID(), reason: "隔离权限测试操作依据", ...body }) });
  const count = async table => Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
  const manual = { action: "create", warehouseId, cutoffDate: "2026-01-01", costBasis: "book_cost", lines: [{ productId, unit: "个", quantity: "0", unitCost: "0", sourceAmount: "0" }] };
  assert.equal((await GET(new Request(`${url}?companyId=${companyId}`))).status, 401);
  assert.equal((await POST(req(manual, ""))).status, 401);
  assert.equal((await POST(req({ ...manual, companyId: foreignId }, operator))).status, 403);
  assert.equal(await count("inventory_openings"), 0);
  pass("anonymous and cross-company writes fail without inserting opening records");

  const createdDraft = await POST(req(manual, operator)); assert.equal(createdDraft.status, 200, await createdDraft.clone().text());
  const draft = (await createdDraft.json()).opening;
  const postAction = { action: "approve", id: draft.id, revision: draft.revision };
  assert.equal((await POST(req(postAction, operator))).status, 403);
  assert.equal((await POST(req({ ...postAction, action: "reverse", businessDate: "2026-01-02" }, operator))).status, 403);
  assert.equal(await count("inventory_movements"), 0);
  pass("operator can prepare a draft but cannot approve or reverse it");

  const projectId = `PROJECT-${randomUUID()}`, sourceId = `SOURCE-${randomUUID()}`, fileId = `FILE-${randomUUID()}`;
  const migrationWarehouse = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'MIG','迁移库存仓')", [companyId]);
  await pool.query("INSERT INTO migration_projects(id,company_id,name,source_provider,status,created_by_user_id) VALUES ($1,$2,'期初权限迁移','rbac-source','ready',$3)", [projectId, companyId, ownerId]);
  await pool.query("INSERT INTO source_documents(id,company_id,object_key,original_name,content_type,size) VALUES ($1,$2,'isolated-rbac-only','opening.csv','text/csv',100)", [sourceId, companyId]);
  await pool.query("INSERT INTO migration_files(id,company_id,project_id,source_document_id,module,file_format,file_hash,status) VALUES ($1,$2,$3,$4,'inventory_opening','csv',$5,'ready')", [fileId, companyId, projectId, sourceId, createHash("sha256").update(fileId).digest("hex")]);
  const normalized = { warehouseCode: "MIG", productCode: "SKU", unit: "个", quantity: "1", unitCost: "2", sourceAmount: "2", costBasis: "book_cost", occurredAt: "2026-01-01" };
  await pool.query("INSERT INTO migration_records(company_id,project_id,file_id,source_sheet,source_row_number,entity_type,raw_encrypted,normalized_json,proposed_json,status) VALUES ($1,$2,$3,'Sheet1',1,'inventory_opening',$4,$5,'{}','pending')", [companyId, projectId, fileId, await encryptSecret(JSON.stringify(normalized)), JSON.stringify(normalized)]);
  const migrationPayload = { action: "create_from_migration", projectId, projectRevision: 1, warehouseId: migrationWarehouse, cutoffDate: "2026-01-01", costBasis: "book_cost" };
  assert.equal((await POST(req(migrationPayload, operator))).status, 403);
  const migrationResponse = await POST(req(migrationPayload)); assert.equal(migrationResponse.status, 200, await migrationResponse.clone().text());
  const migrationDraft = (await migrationResponse.json()).opening;
  // The production role matrix currently grants these only together to admins.
  // Removing one permission in this isolated process exercises the additional
  // server-side gate rather than merely failing the earlier inventory gate.
  const ownerRole = COMPANY_ROLES.find(role => role.key === "owner"), permissions = ownerRole.permissions;
  ownerRole.permissions = permissions.filter(permission => permission !== "migrations.commit");
  try {
    const deniedCreate = await POST(req(migrationPayload)); assert.equal(deniedCreate.status, 403);
    const deniedApprove = await POST(req({ action: "approve", id: migrationDraft.id, revision: migrationDraft.revision })); assert.equal(deniedApprove.status, 403);
    assert.equal(await count("migration_results"), 0);
    const manualApproved = await POST(req(postAction)); assert.equal(manualApproved.status, 200, await manualApproved.clone().text());
    assert.equal((await manualApproved.json()).opening.status, "approved");
  } finally { ownerRole.permissions = permissions; }
  pass("migration commit authority is required for source creation and approval; manual inventory approval remains independent");

  const before = await count("inventory_documents");
  const cutoffFailure = await inventoryPost(req({ action: "adjust", warehouseId, productId, businessDate: "2026-01-01", quantityDelta: "1", unitCost: "2" }, owner, `${origin}/api/inventory`));
  assert.equal(cutoffFailure.status, 409, await cutoffFailure.clone().text());
  const failure = await cutoffFailure.json(); assert.equal(failure.code, "inventory_opening_cutoff"); assert.match(failure.error, /截止/); assert.doesNotMatch(failure.error, /SELECT|INSERT|P0048/);
  assert.equal(await count("inventory_documents"), before); assert.equal(await count("inventory_movements"), 0);
  pass("actual stock API maps cutoff conflicts to useful 409 feedback and rolls back the attempted stock document");

  const approvedMigration = await POST(req({ action: "approve", id: migrationDraft.id, revision: migrationDraft.revision })); assert.equal(approvedMigration.status, 200, await approvedMigration.clone().text());
  assert.equal(await count("migration_results"), 1);
  assert.equal((await pool.query("SELECT status FROM migration_files WHERE id=$1", [fileId])).rows[0].status, "committed");
  assert.equal((await pool.query("SELECT status FROM migration_projects WHERE id=$1", [projectId])).rows[0].status, "committed");
  pass("authorized migration approval completes records, file and project status consistently");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false, externalHttpCalls: 0 }));
} finally {
  globalThis.fetch = savedFetch;
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated inventory opening permission validation database"); }
  await admin.end();
}
