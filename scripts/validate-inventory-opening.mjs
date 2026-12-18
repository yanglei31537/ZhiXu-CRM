import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-inventory-opening-validation")) throw new Error("Explicit isolated validation flag required");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local development PostgreSQL 55432 is allowed");
const name = `zhixu_validation_opening_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_opening_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 }); let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  pool.on("error", error => console.error(`Validation pool error: ${error.code ?? "unknown"}`));
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  // Pre-registration smoke mode lets us validate all SQL before exposing it to dev auto-migration.
  if (!(await pool.query("SELECT to_regclass('inventory_openings') AS t")).rows[0].t) await pool.query(await readFile(new URL("../drizzle-postgres/0048_inventory_opening.sql", import.meta.url), "utf8"));
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutateInventoryOpening, getInventoryOpening, getInventoryOpenings } = await import("../lib/inventory-opening-service.ts");
  const { getInventoryDocument } = await import("../lib/inventory-documents-service.ts");
  const { postInventoryAdjustment } = await import("../lib/inventory-adjustment-service.ts");
  const { encryptSecret } = await import("../lib/secrets.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('期初验证公司','TESTCOMPANY0000001')"), foreign = await insert("INSERT INTO companies(name,tax_number) VALUES ('其他公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('opening-owner','期初管理员',0)"), displayName: "期初管理员" };
  const other = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('opening-other','其他操作人',0)"), displayName: "其他操作人" };
  const warehouse = (batch = 0, company = companyId) => insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,$2,'验证仓库',$3)", [company, randomUUID(), batch]);
  const product = (company = companyId) => insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,$2,'原始商品名称','个')", [company, randomUUID()]);
  const productId = await product(), product2 = await product(), foreignProduct = await product(foreign), warehouseId = await warehouse();
  const line = extra => ({ productId, unit: "个", quantity: "10.123456", unitCost: "2.345678", sourceAmount: "23.75", ...extra });
  const input = extra => ({ companyId, action: "create", requestId: randomUUID(), warehouseId, cutoffDate: "2026-01-01", costBasis: "book_cost", reason: "源账库存已完整核对", lines: [line({})], ...extra });
  const call = body => mutateInventoryOpening(db, companyId, actor, body);
  const create = async extra => (await call(input(extra))).opening;
  const act = async (o, action, extra = {}) => call({ companyId, action, requestId: randomUUID(), id: o.id, revision: o.revision, reason: "隔离验证操作原因", ...extra });
  const approve = async o => (await act(o, "approve")).opening;
  const count = async table => Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
  const stock = async (w = warehouseId, p = productId) => (await pool.query("SELECT quantity_on_hand::text AS quantity,quantity_reserved::text AS reserved,average_cost::text AS cost FROM inventory_balances WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3", [companyId, w, p])).rows[0];
  const rejects = (promise, code) => assert.rejects(promise, e => e.code === code);

  const body = input({}); const draft = (await call(body)).opening;
  assert.equal(draft.status, "draft"); assert.equal(await count("inventory_balances"), 0); assert.equal(await count("inventory_movements"), 0);
  const replay = await Promise.all(Array.from({ length: 5 }, () => call(body))); assert.ok(replay.every(r => r.replayed && r.opening.id === draft.id));
  await rejects(call({ ...body, reason: "不同操作理由重试" }), "idempotency_conflict"); await rejects(mutateInventoryOpening(db, companyId, other, body), "idempotency_conflict");
  const approved = await approve(draft); assert.equal(approved.status, "approved"); assert.deepEqual(await stock(), { quantity: "10.123456", reserved: "0.000000", cost: "2.345678" });
  assert.equal(approved.lines[0].inventoryCostAmount, "23.746368023168"); assert.equal(approved.lines[0].roundingDifference, "0.003631976832");
  await pool.query("UPDATE products SET name='后续改名' WHERE id=$1", [productId]);
  const doc = await getInventoryDocument(db, companyId, approved.documentId); assert.equal(doc.lines[0].productName, "原始商品名称"); assert.equal(doc.lines[0].identitySource, "business_snapshot");
  pass("immutable drafts, actor-bound durable replay, exact costs and source identity snapshots");

  const concurrentWarehouse = await warehouse(); const a = await create({ warehouseId: concurrentWarehouse }), b = await create({ warehouseId: concurrentWarehouse });
  const concurrent = await Promise.allSettled([approve(a), approve(b)]); assert.equal(concurrent.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(Number((await pool.query("SELECT count(*) AS n FROM inventory_openings WHERE company_id=$1 AND warehouse_id=$2 AND status='approved'", [companyId, concurrentWarehouse])).rows[0].n), 1);
  await rejects(create({}), "opening_already_approved");
  pass("different request keys and concurrent drafts cannot initialize the same warehouse twice");

  await rejects(create({ warehouseId: await warehouse(), lines: [line({ productId: foreignProduct })] }), "opening_product_invalid");
  await rejects(create({ warehouseId: await warehouse(0, foreign) }), "opening_warehouse_invalid");
  await rejects(create({ warehouseId: await warehouse(), lines: [line({ unit: "箱" })] }), "opening_unit_mismatch");
  await rejects(create({ warehouseId: await warehouse(), lines: [line({ sourceAmount: "999" })] }), "opening_amount_mismatch");
  await rejects(create({ warehouseId: await warehouse(1) }), "opening_batch_mismatch");
  await rejects(create({ warehouseId: await warehouse(), lines: [line({ unitCost: "0", sourceAmount: "0" })] }), "invalid_inventory_opening");
  await rejects(create({ warehouseId: await warehouse(), lines: [line({ quantity: "-1" })] }), "invalid_inventory_opening");
  await rejects(create({ warehouseId: await warehouse(), lines: [line({ quantity: "1.0000001" })] }), "invalid_inventory_opening");
  pass("tenant, units, batches, negative quantities, missing zero-cost grounds and money mismatches fail before posting");

  const rolledWarehouse = await warehouse(), rollDraft = await create({ warehouseId: rolledWarehouse, lines: [line({}), line({ productId: product2, quantity: "1", unitCost: "777", sourceAmount: "777" })] });
  const countsBefore = await Promise.all(["inventory_documents", "inventory_movements", "inventory_balances", "audit_logs", "inventory_opening_requests"].map(count));
  await pool.query("ALTER TABLE inventory_movements ADD CONSTRAINT test_injected_opening CHECK(unit_cost<>777)");
  await assert.rejects(approve(rollDraft), e => e.code === "23514"); await pool.query("ALTER TABLE inventory_movements DROP CONSTRAINT test_injected_opening");
  assert.deepEqual(await Promise.all(["inventory_documents", "inventory_movements", "inventory_balances", "audit_logs", "inventory_opening_requests"].map(count)), countsBefore); assert.equal((await getInventoryOpening(db, companyId, rollDraft.id)).status, "draft");
  pass("a late-line database failure rolls back the entire approval, stock, audit and receipt");

  const reversed = (await act(approved, "reverse", { businessDate: "2026-01-02" })).opening;
  assert.equal(reversed.status, "reversed"); assert.equal((await stock()).quantity, "0.000000"); assert.equal((await stock()).cost, "2.345678");
  assert.equal((await getInventoryDocument(db, companyId, reversed.reversalDocumentId)).lines[0].productName, "原始商品名称");
  const zeroCorrection = await approve(await create({ correctsOpeningId: reversed.id, lines: [line({ quantity: "0", unitCost: "0", sourceAmount: "0" })] }));
  assert.equal(zeroCorrection.lines[0].documentLineId, null);
  const zeroReversed = (await act(zeroCorrection, "reverse", { businessDate: "2026-01-02" })).opening; assert.equal(zeroReversed.status, "reversed");
  const corrected = await approve(await create({ correctsOpeningId: zeroReversed.id, lines: [line({ quantity: "2", unitCost: "3", sourceAmount: "6" })] }));
  assert.equal((await stock()).quantity, "2.000000"); assert.equal((await stock()).cost, "3.000000");
  await rejects(create({ correctsOpeningId: reversed.id }), "opening_already_approved");
  await pool.query("UPDATE inventory_balances SET quantity_reserved=1 WHERE company_id=$1 AND warehouse_id=$2", [companyId, warehouseId]);
  await rejects(act(corrected, "reverse", { businessDate: "2026-01-02" }), "opening_stock_changed");
  await pool.query("UPDATE inventory_balances SET quantity_reserved=0 WHERE company_id=$1 AND warehouse_id=$2", [companyId, warehouseId]);
  await postInventoryAdjustment(db, companyId, actor, { requestId: randomUUID(), warehouseId, productId: product2, quantityDelta: "1", unitCost: "1", businessDate: "2026-01-02", reason: "后续正常库存业务" });
  await rejects(act(corrected, "reverse", { businessDate: "2026-01-03" }), "opening_has_later_movements");
  pass("reversal preserves costs and source chain; all-zero corrections reverse safely; reserved or later stock blocks rewinding");

  const zeroWarehouse = await warehouse(), zero = await approve(await create({ warehouseId: zeroWarehouse, lines: [line({ quantity: "0", unitCost: "0", sourceAmount: "0" })] }));
  assert.equal(await stock(zeroWarehouse), undefined);
  await rejects(postInventoryAdjustment(db, companyId, actor, { requestId: randomUUID(), warehouseId: zeroWarehouse, productId: product2, quantityDelta: "1", unitCost: "1", businessDate: "2026-01-01", reason: "截止日不能重播库存" }), "P0048");
  await assert.rejects(pool.query("UPDATE inventory_opening_lines SET quantity=1 WHERE opening_id=$1", [zero.id]), e => e.code === "23514");
  await assert.rejects(pool.query("DELETE FROM inventory_opening_requests WHERE opening_id=$1", [zero.id]), e => e.code === "23514");
  pass("zero-stock evidence still establishes warehouse cutoff; database protects immutable snapshots");

  const projectId = `MIG-${randomUUID()}`, sourceWarehouse = await warehouse(), sourceWarehouseCode = (await pool.query("SELECT code FROM warehouses WHERE id=$1", [sourceWarehouse])).rows[0].code;
  const productCode = (await pool.query("SELECT code FROM products WHERE id=$1", [productId])).rows[0].code;
  await pool.query("INSERT INTO migration_projects(id,company_id,name,source_provider,status,created_by_user_id) VALUES ($1,$2,'期初资料','SOURCE-A','ready',$3)", [projectId, companyId, actor.id]);
  const stage = async (normalized, entity = "inventory_opening") => {
    const file = `F-${randomUUID()}`, source = `D-${randomUUID()}`;
    await pool.query("INSERT INTO source_documents(id,company_id,object_key,original_name,content_type,size) VALUES ($1,$2,'isolated-only','opening.csv','text/csv',100)", [source, companyId]);
    await pool.query("INSERT INTO migration_files(id,company_id,project_id,source_document_id,module,file_format,file_hash,status) VALUES ($1,$2,$3,$4,$5,'csv',$6,'ready')", [file, companyId, projectId, source, entity === "inventory_opening" ? "inventory_opening" : "products", createHash("sha256").update(file).digest("hex")]);
    return insert("INSERT INTO migration_records(company_id,project_id,file_id,source_sheet,source_row_number,entity_type,raw_encrypted,normalized_json,proposed_json,status) VALUES ($1,$2,$3,'Sheet1',1,$4,$5,$6,'{}','pending')", [companyId, projectId, file, entity, await encryptSecret(JSON.stringify({ values: normalized })), JSON.stringify(normalized)]);
  };
  const sourceProduct = await stage({ code: "EXTERNAL-P" }, "product");
  await pool.query("INSERT INTO migration_entity_links(company_id,source_provider,entity_type,external_key,local_entity_id,record_id) VALUES ($1,'source-a','product','EXTERNAL-P',$2,$3)", [companyId, productId, sourceProduct]);
  const n = { warehouseCode: sourceWarehouseCode, productCode: "EXTERNAL-P", unit: "个", quantity: 1.25, unitCost: 2.4, sourceAmount: 3, costBasis: "book_cost", occurredAt: "2026-01-01" };
  const rid = await stage(n), zeroRid = await stage({ ...n, productCode: (await pool.query("SELECT code FROM products WHERE id=$1", [product2])).rows[0].code, quantity: 0, unitCost: 0, sourceAmount: 0 });
  const fromMigration = () => call({ companyId, action: "create_from_migration", requestId: randomUUID(), warehouseId: sourceWarehouse, cutoffDate: "2026-01-01", costBasis: "book_cost", reason: "来源整仓库存经过核对", projectId, projectRevision: 1 });
  const sourceDraft = (await fromMigration()).opening; assert.equal(sourceDraft.lines.length, 2); assert.equal(await count("migration_results"), 0);
  await pool.query("UPDATE migration_records SET normalized_json=jsonb_set(normalized_json,'{quantity}','2'::jsonb) WHERE id=$1", [rid]);
  await assert.rejects(approve(sourceDraft)); assert.equal(await stock(sourceWarehouse), undefined);
  await pool.query("UPDATE migration_records SET normalized_json=$1::jsonb WHERE id=$2", [JSON.stringify(n), rid]);
  const cancelled = (await act(sourceDraft, "cancel")).opening; assert.equal(cancelled.status, "cancelled"); assert.equal(await count("migration_results"), 0);
  const sourcePosted = await approve((await fromMigration()).opening);
  assert.equal(sourcePosted.lines[0].productCode, productCode); assert.equal((await stock(sourceWarehouse)).quantity, "1.250000");
  assert.equal((await pool.query("SELECT status FROM migration_records WHERE id=$1", [zeroRid])).rows[0].status, "committed");
  assert.equal(await count("migration_results"), 2); assert.equal(await count("migration_record_versions"), 2);
  assert.equal((await pool.query("SELECT revision FROM migration_projects WHERE id=$1", [projectId])).rows[0].revision, 2);
  pass("migration uses exact scoped source links, accepts safe Excel decimals, keeps all same-warehouse rows, checks source snapshots and commits provenance atomically");

  for (const [changes, code] of [
    [{ locationCode: "A-01" }, "opening_location_unsupported"],
    [{ reservedQuantity: "1" }, "opening_reservation_unsupported"],
    [{ quantity: "-1" }, "invalid_inventory_opening"],
    [{ sourceAmount: "" }, "invalid_inventory_opening"],
    [{ unit: "" }, "invalid_inventory_opening"],
    [{ costBasis: "purchase_gross" }, "invalid_inventory_opening"],
    [{ occurredAt: "2025-12-31" }, "opening_cutoff_mismatch"],
  ]) {
    const wid = await warehouse(), wcode = (await pool.query("SELECT code FROM warehouses WHERE id=$1", [wid])).rows[0].code;
    await stage({ ...n, warehouseCode: wcode, ...changes });
    await rejects(call({ companyId, action: "create_from_migration", requestId: randomUUID(), warehouseId: wid, cutoffDate: "2026-01-01", costBasis: "book_cost", reason: "异常来源不能静默丢弃", projectId, projectRevision: 2 }), code);
    assert.equal(await stock(wid), undefined);
  }
  await rejects(call({ companyId, action: "create_from_migration", requestId: randomUUID(), warehouseId: await warehouse(), cutoffDate: "2026-01-01", costBasis: "book_cost", reason: "旧版本不能直接承接", projectId, projectRevision: 1 }), "opening_source_revision_conflict");
  pass("source locations, reservations, negative stock, missing amounts/units, cost basis and mismatched dates are rejected without losing rows");

  const list = await getInventoryOpenings(db, companyId, new URLSearchParams({ pageSize: "2", page: "2" }), { canReadMigration: false }); assert.equal(list.openings.length, 2); assert.equal(list.options.projects.length, 0);
  await rejects(getInventoryOpening(db, foreign, sourcePosted.id), "opening_not_found");
  for (const table of ["orders", "settlement_bills", "settlement_payments", "cash_accounts", "sales_shipments", "purchase_receipts"]) assert.equal(await count(table), 0, `${table} must not be replayed by opening`);
  pass("paginated tenant-scoped reads and no historical order/finance/logistics replay");

  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('opening-bootstrap','启动占位','platform_admin',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, actor.id, other.id]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '20 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), operatorCookie = await session(other.id);
  const { GET, POST } = await import("../app/api/inventory/opening/route.ts");
  const req = (body, cookie = ownerCookie, origin = "http://127.0.0.1:3001") => new Request("http://127.0.0.1:3001/api/inventory/opening", { method: "POST", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await POST(req({ companyId, action: "approve", id: rollDraft.id, revision: rollDraft.revision, requestId: randomUUID(), reason: "普通员工尝试审批" }, operatorCookie))).status, 403);
  assert.equal((await POST(req(input({}), ownerCookie, "https://bad.example"))).status, 403);
  assert.equal((await GET(new Request(`http://127.0.0.1:3001/api/inventory/opening?companyId=${foreign}`, { headers: { Cookie: ownerCookie } }))).status, 403);
  const apiInput = input({ warehouseId: await warehouse() }); const apiCreate = await POST(req(apiInput)); assert.equal(apiCreate.status, 200, await apiCreate.clone().text()); const apiDraft = (await apiCreate.json()).opening;
  assert.equal((await POST(req(apiInput))).status, 200); const badInput = await POST(req(input({ warehouseId: await warehouse(), lines: [line({ unitCost: "" })] }))); assert.equal(badInput.status, 400); assert.ok((await badInput.json()).fieldErrors["lines.0.unitCost"]);
  const { PATCH } = await import("../app/api/products/route.ts");
  const unitChange = await PATCH(new Request("http://127.0.0.1:3001/api/products", { method: "PATCH", headers: { Cookie: ownerCookie, Origin: "http://127.0.0.1:3001", "Content-Type": "application/json" }, body: JSON.stringify({ companyId, entity: "product", id: productId, revision: 1, unit: "箱", reason: "单位不能绕过期初" }) })); assert.equal(unitChange.status, 409);
  assert.ok(apiDraft.id); pass("real HTTP handlers enforce origin, roles, company scope, field errors and product unit reference protection");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false }));
} catch (error) {
  console.error(`Opening validation failed: ${error.code ?? error.name}: ${error.message}\n${error.stack ?? ""}`);
  process.exitCode = 1;
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated inventory opening validation database"); }
  await admin.end();
}
