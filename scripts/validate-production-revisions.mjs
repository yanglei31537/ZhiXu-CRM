import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile, mkdtemp, mkdir, copyFile, writeFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-production-revisions")) throw new Error("Requires --confirm-isolated-production-revisions");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local validation PostgreSQL 55432 is accepted");
const databaseName = `zhixu_validation_production_revision_${randomUUID().replaceAll("-", "")}`;
assert.match(databaseName, /^zhixu_validation_production_revision_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0, fixtureDirectory;
const pass = text => { checks++; console.log(`PASS ${text}`); };
try {
  await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${databaseName}`;
  process.env.DATABASE_URL = target.href; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  let migrationsFolder = fileURLToPath(new URL("../drizzle-postgres", import.meta.url));
  if (process.argv.includes("--legacy-0039")) {
    fixtureDirectory = await mkdtemp(join(tmpdir(), "zhixu-production-legacy-")); await mkdir(join(fixtureDirectory, "meta"));
    const journal = JSON.parse(await readFile(join(migrationsFolder, "meta", "_journal.json"), "utf8"));
    journal.entries = journal.entries.filter(e => e.idx < 53);
    await writeFile(join(fixtureDirectory, "meta", "_journal.json"), JSON.stringify(journal));
    for (const entry of journal.entries) {
      if (entry.idx !== 39) await copyFile(join(migrationsFolder, `${entry.tag}.sql`), join(fixtureDirectory, `${entry.tag}.sql`));
      else {
        const current = await readFile(join(migrationsFolder, `${entry.tag}.sql`), "utf8");
        const prefix = current.replaceAll("\r\n", "\n").split("--> statement-breakpoint\nCREATE FUNCTION zhixu_guard_production_bom")[0];
        assert.equal(createHash("sha256").update(prefix).digest("hex"), "75f0d0b714ae9f95ab3c75f55b974d759a8d2e36f7abe3fdfde366b904dbaf2f", "must reconstruct exact historical 0039, not an approximation");
        await writeFile(join(fixtureDirectory, `${entry.tag}.sql`), prefix);
      }
    }
    migrationsFolder = fixtureDirectory;
    process.env.MIGRATIONS_PATH = migrationsFolder;
  }
  await migrate(drizzle(pool), { migrationsFolder });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool);
  let legacyFixture;
  // A candidate remains unregistered until the parent approves backup/deployment.
  if (!(await pool.query("SELECT to_regclass('public.production_bom_revisions') AS t")).rows[0].t) {
    const legacyCompany = Number((await pool.query("INSERT INTO companies(name,tax_number) VALUES ('旧版本升级验证','TESTCOMPANY0000006') RETURNING id")).rows[0].id);
    const legacyActor = { id: Number((await pool.query("INSERT INTO users(username,display_name) VALUES ('production-legacy','旧版本操作员') RETURNING id")).rows[0].id), displayName: "旧版本操作员" };
    const legacyProducts = (await pool.query("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'LF','旧成品','个'),($1,'LR','旧原料','个') RETURNING id", [legacyCompany])).rows.map(r => Number(r.id));
    const legacyWarehouse = Number((await pool.query("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'LW','旧仓库') RETURNING id", [legacyCompany])).rows[0].id);
    const { legacyBom, legacyWork } = await db.transaction(async tx => {
      const bom = await tx.prepare("INSERT INTO production_boms(company_id,product_id,product_code,product_name,unit,version,output_quantity,created_by_user_id) VALUES (?,?,'LF','旧成品','个',1,1,?) RETURNING id").bind(legacyCompany, legacyProducts[0], legacyActor.id).first();
      const line = await tx.prepare("INSERT INTO production_bom_lines(company_id,bom_id,product_id,line_number,product_code,product_name,unit,quantity) VALUES (?,?,?,1,'LR','旧原料','个',2) RETURNING id").bind(legacyCompany, bom.id, legacyProducts[1]).first();
      const work = await tx.prepare("INSERT INTO production_work_orders(company_id,work_order_number,bom_id,bom_version,product_id,product_code,product_name,unit,quantity,bom_output_quantity,source_warehouse_id,target_warehouse_id,planned_date,created_by_user_id) VALUES (?,'WO-LEGACY',?,1,?,'LF','旧成品','个',3,1,?,?,'2026-01-01',?) RETURNING id").bind(legacyCompany, bom.id, legacyProducts[0], legacyWarehouse, legacyWarehouse, legacyActor.id).first();
      const workLine = await tx.prepare("INSERT INTO production_work_order_lines(company_id,work_order_id,bom_id,bom_line_id,product_id,line_number,product_code,product_name,unit,bom_quantity,required_quantity) VALUES (?,?,?,?,?,1,'LR','旧原料','个',2,6) RETURNING id").bind(legacyCompany, work.id, bom.id, line.id, legacyProducts[1]).first();
      return { legacyBom: { id: Number(bom.id), revision: 1 }, legacyWork: { id: Number(work.id), lines: [{ id: Number(workLine.id) }], sourceWarehouseId: legacyWarehouse, targetWarehouseId: legacyWarehouse, plannedDate: "2026-01-01" } };
    });
    legacyFixture = { companyId: legacyCompany, actor: legacyActor, bom: legacyBom, work: legacyWork };
    const sql = await readFile(new URL("../drizzle-postgres/0053_production_draft_revisions.sql", import.meta.url), "utf8");
    if (!process.argv.includes("--legacy-0039")) {
      await pool.query("DROP TRIGGER production_bom_shape ON production_boms");
      await assert.rejects(pool.query(sql), e => e.code === "23514" && e.message.includes("unknown or partial guard drift"));
      await pool.query("CREATE CONSTRAINT TRIGGER production_bom_shape AFTER INSERT OR UPDATE ON production_boms DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_bom()");
      pass("unknown partially missing production guards fail closed rather than being silently skipped");
    }
    if (process.argv.includes("--legacy-0039")) {
      assert.equal((await pool.query("SELECT count(*)::integer AS n FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal AND c.relname LIKE 'production%'")).rows[0].n, 0);
      await pool.query("UPDATE production_work_order_lines SET required_quantity=7 WHERE work_order_id=$1", [legacyWork.id]);
      await assert.rejects(pool.query(sql), e => e.code === "23514");
      assert.equal((await pool.query("SELECT to_regclass('production_bom_revisions') AS t")).rows[0].t, null);
      assert.equal((await pool.query("SELECT count(*)::integer AS n FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal AND c.relname LIKE 'production%'")).rows[0].n, 0);
      await pool.query("UPDATE production_work_order_lines SET required_quantity=6 WHERE work_order_id=$1", [legacyWork.id]);
      pass("exact old 0039 hash with missing guards refuses inconsistent historic rows and rolls compatibility repair back atomically");
    }
    await pool.query(sql);
    if (process.argv.includes("--legacy-0039")) {
      const guards = (await pool.query("SELECT t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal AND c.relname LIKE 'production%'")).rows.map(r => r.tgname);
      for (const name of ["production_boms_guard", "production_bom_shape", "production_work_order_consistency", "production_issue_consistency", "production_completions_immutable", "production_work_lines_draft_guard", "production_requests_append_only"]) assert.ok(guards.includes(name), name);
      pass("compatible upgrade restores every historical production guard before installing new revisions without altering applied 0039 ledger hash");
    }
  }
  const { mutateProduction, getProductionBom, getProductionWorkOrder, getProduction } = await import("../lib/production-workflow-service.ts");
  if (legacyFixture) {
    const l = legacyFixture;
    assert.equal((await getProductionWorkOrder(db, l.companyId, l.work.id)).history.length, 0);
    await rejectedLegacy();
    async function rejectedLegacy() { await assert.rejects(getProduction(db, l.companyId, new URLSearchParams({ id: String(l.work.id), historyRevision: "1" })), e => e.code === "production_revision_not_found"); }
    const changed = (await mutateProduction(db, l.companyId, l.actor, { companyId: l.companyId, requestId: randomUUID(), action: "update_work_order_draft", id: l.work.id, revision: 1, reason: "旧工单首次捕获更正", bomId: l.bom.id, quantity: "4", sourceWarehouseId: l.work.sourceWarehouseId, targetWarehouseId: l.work.targetWarehouseId, plannedDate: l.work.plannedDate })).workOrder;
    assert.equal(changed.history.find(x => x.revision === 1).action, "baseline");
    const old = (await getProduction(db, l.companyId, new URLSearchParams({ id: String(l.work.id), historyRevision: "1" }))).versionSnapshot;
    assert.equal(old.quantity, "3.000000"); assert.equal(old.lines[0].id, l.work.lines[0].id);
    await mutateProduction(db, l.companyId, l.actor, { companyId: l.companyId, requestId: randomUUID(), action: "archive_bom", id: l.bom.id, revision: 1, reason: "旧配方首次捕获归档" });
    assert.equal((await getProduction(db, l.companyId, new URLSearchParams({ bomId: String(l.bom.id), historyRevision: "1" }))).versionSnapshot.status, "active");
    pass("upgrade retains legacy data and captures labelled baseline only before its first new mutation without inventing older history");
  }
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('生产版本隔离验证','TESTCOMPANY0000001')"), otherCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('生产隔离租户','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('production-owner','生产管理员',0)"), displayName: "生产管理员" };
  const operator = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('production-operator','生产操作员',0)"), displayName: "生产操作员" };
  const wh = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W1','生产仓')", [companyId]);
  const wh2 = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W2','新生产仓')", [companyId]);
  const foreignWarehouse = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W1','他公司仓')", [otherCompany]);
  const product = (label, company = companyId) => insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,$2,$3,'个')", [company, randomUUID(), label]);
  const finished = await product("成品"), finished2 = await product("复制成品"), rawA = await product("原料A"), rawB = await product("原料B"), foreignProduct = await product("外公司商品", otherCompany);
  const call = p => mutateProduction(db, companyId, actor, { companyId, requestId: randomUUID(), ...p });
  const rejected = (p, code) => assert.rejects(p, e => e.code === code);
  const bomInput = (productId = finished) => ({ action: "create_bom", productId, expectedActive: null, outputQuantity: "1", notes: "验证配方", lines: [{ productId: rawA, quantity: "1.123456" }, { productId: rawB, quantity: "2.654321" }] });
  const versionInput = (bom, extra = {}) => ({ ...bomInput(bom.productId), lines: bom.lines.map(l => ({ productId: l.productId, quantity: l.quantity })), action: "revise_bom", sourceBomId: bom.id, sourceRevision: bom.revision, expectedActive: { id: bom.id, revision: bom.revision }, reason: "明确修订配方用量", ...extra });
  const workInput = (bom, extra = {}) => ({ action: "create_work_order", bomId: bom.id, quantity: "2", sourceWarehouseId: wh, targetWarehouseId: wh, plannedDate: "2026-01-02", notes: "计划验证", ...extra });
  const edit = (w, extra = {}) => ({ ...workInput({ id: w.bomId }), action: "update_work_order_draft", id: w.id, revision: w.revision, reason: "计划数量明确更正", ...extra });
  const copy = (w, extra = {}) => ({ ...workInput({ id: w.bomId }), action: "copy_work_order", sourceOrderId: w.id, sourceRevision: w.revision, reason: "新任务复制来源工单", ...extra });
  const effects = async () => (await pool.query("SELECT (SELECT count(*) FROM inventory_movements) AS movements,(SELECT count(*) FROM inventory_balances) AS balances,(SELECT count(*) FROM settlement_bills) AS bills,(SELECT count(*) FROM settlement_payments) AS payments")).rows[0];
  const emptyEffects = await effects();
  const initialPayload = { ...bomInput(), requestId: randomUUID() };
  let bom = (await call(initialPayload)).bom;
  assert.equal(bom.history[0].action, "create_bom"); assert.equal((await call(initialPayload)).replayed, true);
  await rejected(mutateProduction(db, companyId, operator, { companyId, ...initialPayload }), "idempotency_conflict");
  await rejected(call({ ...initialPayload, notes: "修改相同请求内容" }), "idempotency_conflict");
  await rejected(call(bomInput()), "production_active_bom_conflict");
  const noExpected = bomInput(finished2); delete noExpected.expectedActive;
  await rejected(call(noExpected), "production_expected_active_required");
  pass("explicit expected active BOM, actor-bound durable replay and mismatched payload reject safely");

  let work = (await call(workInput(bom))).workOrder;
  const firstIds = work.lines.map(l => l.id);
  const oldBom = bom;
  bom = (await call(versionInput(oldBom, { lines: [{ productId: rawA, quantity: "3" }] }))).bom;
  assert.equal(bom.sourceBom.id, oldBom.id); assert.equal(bom.sourceBom.revision, oldBom.revision);
  assert.equal((await getProductionBom(db, companyId, oldBom.id)).status, "archived");
  assert.equal((await getProduction(db, companyId, new URLSearchParams({ bomId: String(oldBom.id), historyRevision: "1" }))).versionSnapshot.status, "active");
  assert.deepEqual((await getProductionWorkOrder(db, companyId, work.id)).lines.map(l => l.id), firstIds);
  await rejected(call(versionInput(oldBom)), "revision_conflict");
  pass("published BOM revisions create new immutable versions and preserve exact work/source snapshots");

  const reviseA = versionInput(bom, { requestId: randomUUID(), notes: "并发修订甲" }), reviseB = versionInput(bom, { requestId: randomUUID(), notes: "并发修订乙" });
  const concurrent = await Promise.allSettled([call(reviseA), call(reviseB)]);
  assert.equal(concurrent.filter(x => x.status === "fulfilled").length, 1); assert.equal(concurrent.filter(x => x.status === "rejected").length, 1);
  bom = concurrent.find(x => x.status === "fulfilled").value.bom;
  pass("concurrent BOM revisions cannot silently supersede the other operator's new active version");

  const copiedBom = (await call(versionInput(bom, { action: "copy_bom", productId: finished2, expectedActive: null }))).bom;
  assert.equal(copiedBom.version, 1); assert.equal(copiedBom.sourceBom.id, bom.id); assert.equal((await getProductionBom(db, companyId, bom.id)).status, "active");
  await rejected(call(versionInput(bom, { productId: finished2, expectedActive: { id: copiedBom.id, revision: copiedBom.revision } })), "production_revision_product_mismatch");
  await rejected(call(versionInput(copiedBom, { sourceBomId: bom.id, sourceRevision: 999 })), "revision_conflict");
  pass("copy BOM retains source version without inheriting target numbering or silently changing finished product in revise");

  work = (await call(edit(work, { quantity: "3", sourceWarehouseId: wh2 }))).workOrder;
  assert.deepEqual(work.lines.map(l => l.id), firstIds);
  assert.deepEqual(work.lines.map(l => l.requiredQuantity), ["3.370368", "7.962963"]);
  assert.equal(work.revision, 2); assert.equal(work.sourceWarehouseId, wh2);
  const revision1 = (await getProduction(db, companyId, new URLSearchParams({ id: String(work.id), historyRevision: "1" }))).versionSnapshot;
  assert.equal(revision1.quantity, "2.000000"); assert.deepEqual(revision1.lines.map(l => l.id), firstIds);
  await rejected(call(edit({ ...work, revision: 1 })), "revision_conflict");
  pass("never-approved draft edits retain archived BOM and stable line ids with exact six-decimal requirements");

  const changeBody = { ...edit(work, { bomId: bom.id, quantity: "4" }), requestId: randomUUID() };
  const changed = await Promise.all([call(changeBody), call(changeBody)]);
  work = changed[0].workOrder; assert.equal(changed.filter(x => x.replayed).length, 1);
  assert.equal(work.lines.length, 1); assert.equal(work.lines[0].requiredQuantity, "12.000000");
  assert.notEqual(work.lines[0].id, firstIds[0]);
  assert.equal((await getProduction(db, companyId, new URLSearchParams({ id: String(work.id), historyRevision: "2" }))).versionSnapshot.lines.length, 2);
  pass("changing BOM rebuilds only draft material rows while full prior rows remain immutable and duplicate edit replays once");

  const beforeReject = await getProductionWorkOrder(db, companyId, work.id);
  await rejected(call(edit(work, { sourceWarehouseId: foreignWarehouse })), "production_warehouse_invalid");
  await rejected(getProductionWorkOrder(db, otherCompany, work.id), "production_order_not_found");
  await rejected(call(bomInput(foreignProduct)), "production_product_invalid");
  await pool.query("UPDATE products SET status='archived' WHERE id=$1", [rawA]);
  assert.equal((await getProductionWorkOrder(db, companyId, work.id)).lines[0].productStatus, "archived");
  await rejected(call(edit(work)), "production_product_invalid");
  await pool.query("UPDATE products SET status='active' WHERE id=$1", [rawA]);
  await pool.query("UPDATE warehouses SET status='archived' WHERE id=$1", [wh2]);
  await rejected(call(edit(work, { targetWarehouseId: wh2 })), "production_warehouse_invalid");
  await pool.query("UPDATE warehouses SET status='active' WHERE id=$1", [wh2]);
  assert.equal((await getProductionWorkOrder(db, companyId, work.id)).revision, beforeReject.revision);
  pass("cross-company inactive references reject atomically and detail status does not depend on first 100 search options");

  let copied = (await call(copy(work))).workOrder;
  assert.equal(copied.sourceWorkOrder.id, work.id); assert.equal(copied.sourceWorkOrder.revision, work.revision);
  assert.notEqual(copied.workOrderNumber, work.workOrderNumber); assert.equal(copied.status, "draft"); assert.equal(copied.approvedBy, null); assert.equal(copied.issue, null); assert.equal(copied.completion, null);
  assert.deepEqual(await effects(), emptyEffects);
  const sourceRevision = work.revision;
  work = (await call(edit(work, { quantity: "5" }))).workOrder;
  assert.equal((await getProductionWorkOrder(db, companyId, copied.id)).sourceWorkOrder.revision, sourceRevision);
  copied = (await call({ action: "approve", id: copied.id, revision: copied.revision })).workOrder;
  await rejected(call(edit(copied)), "production_not_draft");
  const approvedCopy = (await call(copy(copied))).workOrder; assert.equal(approvedCopy.status, "draft"); assert.equal(approvedCopy.approvedBy, null);
  pass("work-order copies retain exact source revision and create no approval materials stock finance or duplicated identity");

  const many = [];
  for (let i = 0; i < 100; i++) many.push({ productId: await product(`原料${i}完整不可截断快照${"长名称".repeat(30)}`), quantity: "1.123456" });
  const largeBom = (await call({ ...bomInput(await product("百行配方成品")), lines: many })).bom;
  const largeWork = (await call(workInput(largeBom))).workOrder;
  const largeSnapshot = (await pool.query("SELECT snapshot_json,octet_length(snapshot_json::text) AS size FROM production_work_order_revisions WHERE work_order_id=$1 AND revision=1", [largeWork.id])).rows[0];
  assert.ok(largeSnapshot.size > 24576); assert.equal(largeSnapshot.snapshot_json.lines.length, 100);
  await call(edit(largeWork, { quantity: "3" }));
  assert.equal((await getProduction(db, companyId, new URLSearchParams({ id: String(largeWork.id), historyRevision: "1" }))).versionSnapshot.lines.length, 100);
  assert.deepEqual(await effects(), emptyEffects);
  pass("100-line revisions exceed audit summary limit without truncating full history and draft operations have zero inventory/cash effects");

  for (const table of ["production_bom_revisions", "production_work_order_revisions", "production_bom_origins", "production_work_order_origins", "production_requests"]) {
    await assert.rejects(pool.query(`UPDATE ${table} SET request_id='tampered'`));
    await assert.rejects(pool.query(`DELETE FROM ${table}`));
    await assert.rejects(pool.query(`TRUNCATE ${table} CASCADE`));
  }
  await assert.rejects(pool.query("UPDATE production_work_order_lines SET required_quantity=required_quantity+1 WHERE work_order_id=$1", [work.id]));
  await assert.rejects(pool.query("DELETE FROM production_work_order_lines WHERE work_order_id=$1", [work.id]));
  await assert.rejects(pool.query("UPDATE production_work_order_lines SET work_order_id=$1 WHERE id=$2", [work.id, copied.lines[0].id]));
  await assert.rejects(pool.query("INSERT INTO production_bom_lines(company_id,bom_id,product_id,line_number,product_code,product_name,unit,quantity) VALUES ($1,$2,$3,99,'bad','bad','个',1)", [companyId, bom.id, rawB]));
  pass("database append-only guards cover requests revisions origins and cannot append to published BOM or bypass complete draft history");

  await assert.rejects(db.transaction(async tx => {
    const target = (await mutateProduction(tx, companyId, actor, { companyId, requestId: randomUUID(), ...workInput(bom) })).workOrder;
    await tx.prepare("INSERT INTO production_work_order_origins(company_id,work_order_id,source_work_order_id,source_revision,reason,actor_user_id,request_id) VALUES (?,?,?,?,?,?,?)")
      .bind(companyId, target.id, work.id, 999, "不存在的来源修订", actor.id, randomUUID()).run();
  }), e => e.code === "23503");
  const foreignBom = (await mutateProduction(db, otherCompany, actor, { companyId: otherCompany, requestId: randomUUID(), ...bomInput(foreignProduct), lines: [{ productId: await product("外公司原料", otherCompany), quantity: "1" }] })).bom;
  await assert.rejects(db.transaction(async tx => {
    const target = (await mutateProduction(tx, companyId, actor, { companyId, requestId: randomUUID(), ...bomInput(await product("来源FK验证成品")) })).bom;
    await tx.prepare("INSERT INTO production_bom_origins(company_id,bom_id,source_bom_id,source_revision,action,reason,actor_user_id,request_id) VALUES (?,?,?,?,'copy_bom',?,?,?)")
      .bind(companyId, target.id, foreignBom.id, foreignBom.revision, "跨公司来源修订阻断", actor.id, randomUUID()).run();
  }), e => e.code === "23503");
  await assert.rejects(pool.query("INSERT INTO production_work_order_origins(company_id,work_order_id,source_work_order_id,source_revision,reason,actor_user_id,request_id) VALUES ($1,$2,$3,$4,'后来伪造复制来源',$5,$6)", [companyId, work.id, copied.id, copied.revision, actor.id, randomUUID()]), e => e.code === "23514");
  pass("source revision composite foreign keys reject missing and cross-company snapshots and provenance cannot be fabricated after target creation");

  const originalUnit = (await pool.query("SELECT unit FROM products WHERE id=$1", [rawA])).rows[0].unit;
  await pool.query("UPDATE products SET unit='箱' WHERE id=$1", [rawA]);
  await rejected(call(edit(work)), "production_unit_mismatch");
  await pool.query("UPDATE products SET unit=$1 WHERE id=$2", [originalUnit, rawA]);
  const competing = await Promise.allSettled([call(edit(work, { notes: "并发编辑甲" })), call(edit(work, { notes: "并发编辑乙" }))]);
  assert.equal(competing.filter(x => x.status === "fulfilled").length, 1); assert.equal(competing.find(x => x.status === "rejected").reason.code, "revision_conflict");
  work = competing.find(x => x.status === "fulfilled").value.workOrder;
  pass("unit changes cannot reuse historic quantities and different concurrent draft edits fail with an exact revision conflict");

  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, actor.id, operator.id]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), operatorCookie = await session(operator.id);
  const { GET, POST } = await import("../lib/production-api.ts");
  const { COMPANY_ROLES } = await import("../lib/auth.ts");
  const url = "http://127.0.0.1:3001/api/production";
  const request = (body, cookie = ownerCookie, origin = "http://127.0.0.1:3001") => new Request(url, { method: "POST", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify({ companyId, requestId: randomUUID(), ...body }) });
  assert.equal((await POST(request("{invalid"))).status, 400);
  assert.equal((await POST(request(copy(work), ownerCookie, "https://evil.invalid"))).status, 403);
  const operatorRole = COMPANY_ROLES.find(r => r.key === "operator"), permissions = operatorRole.permissions;
  try { operatorRole.permissions = permissions.filter(p => p !== "products.write"); assert.equal((await POST(request(versionInput(bom), operatorCookie))).status, 403); }
  finally { operatorRole.permissions = permissions; }
  assert.equal((await GET(new Request(`${url}?companyId=${companyId}&id=${work.id}&historyRevision=1`))).status, 401);
  assert.equal((await GET(new Request(`${url}?companyId=${otherCompany}&id=${work.id}`, { headers: { Cookie: operatorCookie } }))).status, 403);
  pass("candidate actual HTTP handlers enforce origin JSON authentication BOM write permissions and company read isolation");
  const body = { ...copy(work), requestId: randomUUID() };
  const first = await POST(request(body)); assert.equal(first.status, 200, await first.clone().text()); const h = await first.json(); assert.equal(h.replayed, false);
  const replay = await POST(request(body)); assert.equal(replay.status, 200); assert.equal((await replay.json()).replayed, true);
  const hist = await GET(new Request(`${url}?companyId=${companyId}&id=${work.id}&historyRevision=1`, { headers: { Cookie: ownerCookie } }));
  assert.equal(hist.status, 200, await hist.clone().text()); assert.equal((await hist.json()).versionSnapshot.revision, 1);
  pass("HTTP same-key retries return original successful snapshot and full revisions read through repeatable-read projection");
  console.log(JSON.stringify({ status: "PASS", checks, userBusinessDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`); console.log("Removed isolated validation database"); }
  await admin.end();
  if (fixtureDirectory) {
    const path = resolve(fixtureDirectory), prefix = resolve(tmpdir()) + "\\zhixu-production-legacy-";
    if (!path.startsWith(prefix)) throw new Error("Refusing unexpected fixture cleanup path");
    await rm(path, { recursive: true, force: true });
  }
}
