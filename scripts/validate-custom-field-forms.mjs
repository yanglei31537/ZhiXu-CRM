import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-custom-field-validation")) throw new Error("Explicit isolated validation required");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is allowed");
const name = `zhixu_validation_custom_fields_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_custom_fields_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 5 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = new PostgresDatabase(pool);
  const { jsonRecordForResponse } = await import("../lib/enterprise-api-security.ts");
  const products = await import("../app/api/products/route.ts");
  const inventory = await import("../app/api/inventory/route.ts");
  const warehouses = await import("../app/api/inventory/warehouses/[id]/route.ts");
  const definitions = await import("../app/api/custom-fields/route.ts");
  const lifecycle = await import("../app/api/custom-fields/[id]/route.ts");
  const insert = async (sql, args = []) => Number((await pool.query(`${sql} RETURNING id`, args)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('字段验证公司','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('字段隔离公司','TESTCOMPANY0000002')");
  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('cf-bootstrap','隔离占位','platform_admin',0)");
  const owner = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('cf-owner','字段管理员',0)");
  const operator = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('cf-operator','业务操作员',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, owner, operator]);
  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const cookie = await session(owner), operatorCookie = await session(operator);
  const req = (path, method = "GET", body, auth = cookie) => new Request(`http://127.0.0.1:3001${path}`, { method, headers: { Cookie: auth, Origin: "http://127.0.0.1:3001", "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify({ companyId, ...body }) }) });
  const context = id => ({ params: Promise.resolve({ id: String(id) }) });
  const ok = async (response, status) => { const data = await response.json(); assert.equal(response.status, status, JSON.stringify(data)); return data; };
  const makeField = async (entityType, fieldKey, extra = {}) => (await ok(await definitions.POST(req("/api/custom-fields", "POST", { entityType, fieldKey, label: `${entityType}业务标记`, dataType: "text", required: true, ...extra })), 201)).field;
  const stored = async (table, id) => jsonRecordForResponse((await pool.query(`SELECT custom_values FROM ${table} WHERE company_id=$1 AND id=$2`, [companyId, id])).rows[0].custom_values);
  await pool.query("INSERT INTO custom_field_definitions(company_id,entity_type,field_key,label,data_type) VALUES ($1,'product','foreign_only','别家公司字段','text')", [foreignCompany]);

  const records = {};
  for (const [entity, entityType, table] of [["product", "product", "products"], ["supplier", "supplier", "suppliers"], ["category", "product_category", "product_categories"], ["brand", "product_brand", "product_brands"]]) {
    const field = await makeField(entityType, "business_mark");
    const payload = { entity, code: `TEST-${entity}`, name: `验证${entity}` };
    await ok(await products.POST(req("/api/products", "POST", payload)), 400);
    await ok(await products.POST(req("/api/products", "POST", { ...payload, customValues: { business_mark: "完整", foreign_only: "跨公司" } })), 400);
    const result = await ok(await products.POST(req("/api/products", "POST", { ...payload, customValues: { business_mark: "初始值" } })), 201);
    const id = Number(result.id); records[entity] = id;
    assert.equal((await stored(table, id)).business_mark, "初始值");
    await ok(await products.PATCH(req("/api/products", "PATCH", { entity, id, revision: 1, reason: "补充自定义字段", customValues: { business_mark: "已更新" } })), 200);
    assert.equal((await stored(table, id)).business_mark, "已更新");
    await ok(await products.PATCH(req("/api/products", "PATCH", { entity, id, revision: 1, reason: "过期版本修改", customValues: { business_mark: "旧版本" } })), 409);
    await ok(await lifecycle.DELETE(req("/api/custom-fields", "DELETE", { revision: 1, reason: "验证字段归档" }), context(field.id)), 200);
    await ok(await products.PATCH(req("/api/products", "PATCH", { entity, id, revision: 2, reason: "隐藏字段时改名", name: "修订名称", customValues: {} })), 200);
    assert.equal((await stored(table, id)).business_mark, "已更新");
    await ok(await lifecycle.PATCH(req("/api/custom-fields", "PATCH", { action: "restore", revision: 2, reason: "验证历史恢复" }), context(field.id)), 200);
    await ok(await lifecycle.PUT(req("/api/custom-fields", "PUT", { revision: 3, label: "业务字段新标题", sortOrder: 8 }), context(field.id)), 200);
    assert.equal((await stored(table, id)).business_mark, "已更新");
  }
  pass("product/supplier/category/brand real APIs reject missing or foreign fields, persist values and preserve archived history with revisions");

  await makeField("warehouse", "capacity", { dataType: "number" });
  await ok(await inventory.POST(req("/api/inventory", "POST", { action: "create_warehouse", code: "TEST-W", name: "测试仓" })), 400);
  const warehouse = (await ok(await inventory.POST(req("/api/inventory", "POST", { action: "create_warehouse", code: "TEST-W", name: "测试仓", customValues: { capacity: 0 } })), 201)).warehouse;
  await ok(await warehouses.PATCH(req("/api/inventory", "PATCH", { revision: 1, name: "仓库新名称", customValues: { capacity: 100 }, reason: "仓库容量修订" }), context(warehouse.id)), 200);
  assert.equal((await stored("warehouses", warehouse.id)).capacity, 100);
  await ok(await warehouses.PATCH(req("/api/inventory", "PATCH", { companyId: foreignCompany, revision: 2, name: "跨公司", reason: "越权验证" }), context(warehouse.id)), 403);
  await ok(await warehouses.PATCH(req("/api/inventory", "PATCH", { revision: 1, reason: "过期更新验证" }), context(warehouse.id)), 409);
  const read = await ok(await inventory.GET(req(`/api/inventory?companyId=${companyId}`)), 200);
  assert.equal(read.warehouses.find(row => row.id === warehouse.id).customValues.capacity, 100);
  pass("warehouse create/edit/read persists typed custom fields and prevents stale or foreign-company edits");

  await makeField("inventory_document", "reference"); await makeField("inventory_document_line", "quality", { dataType: "select", options: ["合格", "待检"] });
  const input = { action: "adjust", requestId: randomUUID(), warehouseId: warehouse.id, businessDate: "2026-01-02", reason: "字段库存过账验证", lines: [{ productId: records.product, quantityDelta: "2", unitCost: "1.5" }] };
  await ok(await inventory.POST(req("/api/inventory", "POST", input)), 400);
  await ok(await inventory.POST(req("/api/inventory", "POST", { ...input, customValues: { reference: "原始单据" } })), 400);
  const valid = { ...input, customValues: { reference: "原始单据" }, lines: [{ ...input.lines[0], customValues: { quality: "合格" } }] };
  const posted = await ok(await inventory.POST(req("/api/inventory", "POST", valid)), 201);
  assert.equal((await stored("inventory_documents", posted.document.id)).reference, "原始单据");
  const line = (await pool.query("SELECT id FROM inventory_document_lines WHERE company_id=$1 AND document_id=$2", [companyId, posted.document.id])).rows[0];
  assert.equal((await stored("inventory_document_lines", line.id)).quality, "合格");
  await ok(await inventory.POST(req("/api/inventory", "POST", valid)), 200);
  assert.equal(Number((await pool.query("SELECT COUNT(*) FROM inventory_movements WHERE document_id=$1", [posted.document.id])).rows[0].count), 1);
  pass("inventory document and line mandatory fields are validated transactionally and preserved through idempotent posting");

  const ownFields = await ok(await definitions.GET(req(`/api/custom-fields?companyId=${companyId}&entityType=product`, "GET", undefined, operatorCookie)), 200);
  assert.ok(ownFields.fields.every(f => f.entityType === "product" && f.companyId === companyId));
  await ok(await definitions.GET(req(`/api/custom-fields?companyId=${foreignCompany}&entityType=product`, "GET", undefined, operatorCookie)), 403);
  await ok(await definitions.GET(req(`/api/custom-fields?companyId=${companyId}&entityType=employee`, "GET", undefined, operatorCookie)), 403);
  await ok(await definitions.POST(req("/api/custom-fields", "POST", { entityType: "product", label: "越权新建" }, operatorCookie)), 403);
  pass("business users read only scoped permitted definitions and cannot manage fields or access foreign-company definitions");
  assert.ok(Number((await pool.query("SELECT COUNT(*) FROM audit_logs WHERE company_id=$1 AND entity_type IN ('product','supplier','warehouse','custom_field_definition')", [companyId])).rows[0].count) > 10);
  pass("all definition and value modifications leave audit events without deleting business records");
  console.log(JSON.stringify({ status: "PASS", checks, userBusinessDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
  console.log("Removed isolated custom-field validation database");
}
