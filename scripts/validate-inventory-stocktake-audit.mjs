import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-stocktake-audit")) throw new Error("Requires --confirm-isolated-stocktake-audit");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["localhost", "127.0.0.1"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local validation PostgreSQL is accepted");
const name = `zhixu_validation_stocktake_audit_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_stocktake_audit_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const findings = [];
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const table = await pool.query("SELECT to_regclass('public.inventory_stocktakes') AS name");
  if (!table.rows[0].name) await pool.query(await readFile(new URL("../drizzle-postgres/0055_inventory_stocktakes.sql", import.meta.url), "utf8"));
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutateInventoryStocktake, getStocktake } = await import("../lib/inventory-stocktake-service.ts");
  const { postInventoryAdjustment } = await import("../lib/inventory-adjustment-service.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const insert = async (sql, args = []) => Number((await pool.query(`${sql} RETURNING id`, args)).rows[0].id);
  const company = await insert("INSERT INTO companies(name,tax_number) VALUES ('盘点独立安全验收','TESTCOMPANY0000001')");
  const actor = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('stocktake-audit-owner','盘点独立审核',0)");
  const warehouse = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'AUDIT-WH','独立验证仓库',0)", [company]);
  const product = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'AUDIT-P','独立验证商品','个')", [company]);
  await pool.query("INSERT INTO custom_field_definitions(company_id,entity_type,field_key,label,data_type) VALUES ($1,'inventory_document_line','note','独立验证备注','text')", [company]);
  const actorInfo = { id: actor, displayName: "盘点独立审核" };
  const today = businessToday();
  const call = (payload, sourceDb = db, companyId = company, user = actorInfo) => mutateInventoryStocktake(sourceDb, companyId, user, { companyId, requestId: randomUUID(), ...payload });
  // Simulate a buggy internal writer inside the same real transaction, never bypass DB triggers.
  function hooked(source, transform, before) {
    return new Proxy(source, { get(target, key) {
      if (key === "transaction") return callback => target.transaction(tx => callback(hooked(tx, transform, before)));
      if (key !== "prepare") return Reflect.get(target, key);
      return sql => ({ bind(...values) {
        const changed = transform ? transform(sql, values) : values, statement = target.prepare(sql).bind(...changed);
        return new Proxy(statement, { get(st, method) {
          if (!["run", "first", "all"].includes(method)) return Reflect.get(st, method);
          return async (...args) => { await before?.(sql, changed, target); return st[method](...args); };
        } });
      } });
    } });
  }
  async function seedDraft({ malformedVersion = false, malformedRequest = false, quantity = "0", cost = null } = {}) {
    const source = malformedVersion || malformedRequest ? hooked(db, (sql, args) => {
      const changed = [...args];
      if (malformedVersion && sql.startsWith("INSERT INTO inventory_stocktake_versions")) { const snapshot = JSON.parse(changed.at(-1)); delete snapshot.id; delete snapshot.revision; changed[changed.length - 1] = JSON.stringify(snapshot); }
      if (malformedRequest && sql.startsWith("INSERT INTO inventory_stocktake_requests")) changed[changed.length - 1] = "{}";
      return changed;
    }) : db;
    let result = await call({ action: "create", warehouseId: warehouse, reason: "独立验证初始盘点" }, source);
    const allLines = result.stocktake.lines.map(l => ({ id: l.id, countedQuantity: l.bookQuantity, reason: "" }));
    if (!result.stocktake.lines.some(l => l.productId === product)) allLines.push({ productId: product, countedQuantity: quantity, unitCost: cost, reason: quantity === "0" ? "" : "独立盘点差异依据", customValues: quantity === "0" ? { note: "original" } : {} });
    result = await call({ action: "save", id: result.stocktake.id, revision: result.stocktake.revision, reason: "独立验证完整实盘", lines: allLines }, source);
    return { id: result.stocktake.id, lineId: result.stocktake.lines.find(l => l.productId === product).id, snapshot: result.stocktake };
  }
  async function mustReject(label, operation) {
    try { await operation(); findings.push(label); console.log(`FINDING ${label}`); }
    catch (error) { if (!['23514', 'P0055', '55000'].includes(error.code)) throw error; pass(label); }
  }
  async function probeSql(sql, args) {
    const client = await pool.connect();
    try { await client.query("BEGIN"); await client.query(sql, args); await client.query("SET CONSTRAINTS ALL IMMEDIATE"); }
    finally { await client.query("ROLLBACK"); client.release(); }
  }
  const draft = await seedDraft(); pass("independent baseline draft and version fixture commits");
  await mustReject("draft custom values cannot mutate outside a new immutable revision", () => pool.query("UPDATE inventory_stocktake_lines SET custom_values='{\"note\":\"tampered\"}' WHERE id=$1", [draft.lineId]));
  await mustReject("version snapshot requires explicit identity and revision rather than NULL CHECK bypass", () => seedDraft({ malformedVersion: true }));
  await mustReject("idempotency response requires actual stocktake identity rather than empty object", () => seedDraft({ malformedRequest: true }));
  await mustReject("line business quantity cannot change without new immutable version", () => pool.query("UPDATE inventory_stocktake_lines SET counted_quantity=1 WHERE id=$1", [draft.lineId]));
  const corruptVersion = hooked(db, (sql, args) => {
    if (!sql.startsWith("INSERT INTO inventory_stocktake_versions")) return args;
    const changed = [...args], snapshot = JSON.parse(changed.at(-1)); snapshot.lines[0].countedQuantity = "999";
    changed[changed.length - 1] = JSON.stringify(snapshot); return changed;
  });
  await mustReject("a status-only revision must still validate every unchanged line snapshot", () => call({ action: "cancel", id: draft.id, revision: draft.snapshot.revision, reason: "只改状态不能伪造明细" }, corruptVersion));
  const corruptReplay = hooked(db, (sql, args) => {
    if (!sql.startsWith("INSERT INTO inventory_stocktake_requests")) return args;
    const changed = [...args], response = JSON.parse(changed.at(-1)); response.stocktake.revision = 999;
    changed[changed.length - 1] = JSON.stringify(response); return changed;
  });
  await mustReject("cached response revision must correspond to the immutable revision actually saved", () => call({ action: "create", warehouseId: warehouse, reason: "幂等回执不能伪造版本" }, corruptReplay));
  const different = await seedDraft({ quantity: "1", cost: "2" });
  let injected = false;
  const duplicateMovement = hooked(db, undefined, async (sql, args, tx) => {
    if (!injected && sql.startsWith("UPDATE inventory_stocktakes SET status='approved'")) {
      injected = true;
      await tx.prepare(`INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id)
        SELECT company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id
        FROM inventory_movements WHERE document_id=? ORDER BY id LIMIT 1`).bind(args[1]).run();
    }
  });
  await mustReject("one approved difference must never admit duplicate movements", () => call({ action: "approve", id: different.id, revision: different.snapshot.revision, businessDate: businessToday(), reason: "独立核对重复流水" }, duplicateMovement));
  assert.equal(injected, true);
  const approved = (await call({ action: "approve", id: different.id, revision: different.snapshot.revision, businessDate: businessToday(), reason: "独立核对正常审批" })).stocktake;
  await mustReject("posted stocktake movement quantity is immutable", () => probeSql("UPDATE inventory_movements SET quantity_delta=quantity_delta+1 WHERE document_id=$1", [approved.documentId]));
  await mustReject("posted stocktake document-line cost is immutable", () => probeSql("UPDATE inventory_document_lines SET unit_cost=unit_cost+1 WHERE document_id=$1", [approved.documentId]));
  await mustReject("posted stocktake movements cannot be deleted", () => probeSql("DELETE FROM inventory_movements WHERE document_id=$1", [approved.documentId]));
  await mustReject("posted stocktake document lines cannot be deleted", () => probeSql("DELETE FROM inventory_document_lines WHERE document_id=$1", [approved.documentId]));
  await mustReject("inventory source cannot detach its approved stocktake reference", () => probeSql("UPDATE inventory_documents SET reference_entity_type=NULL,reference_entity_id=NULL WHERE id=$1", [approved.documentId]));
  await mustReject("inventory movement truncate cannot remove approved stocktake history", () => probeSql("TRUNCATE inventory_movements CASCADE", []));
  const missingBaselineRevision = hooked(db, (sql, args) => {
    if (!sql.startsWith("INSERT INTO inventory_stocktake_lines") || !sql.includes("baseline_revision")) return args;
    const changed = [...args]; changed[9] = null; return changed;
  });
  await mustReject("a baseline-linked line must require its explicit non-null balance revision", () => call({ action: "create", warehouseId: warehouse, reason: "快照版本不得为空值" }, missingBaselineRevision));
  const forgedDate = hooked(db, (sql, args) => {
    if (!sql.startsWith("UPDATE inventory_stocktakes SET status='approved'")) return args;
    const changed = [...args]; changed[0] = "2099-01-01"; return changed;
  });

  const newWarehouse = () => insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,$2,'独立边界仓库',0)", [company, randomUUID()]);
  const newProduct = () => insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,$2,'独立边界商品','个')", [company, randomUUID()]);
  const adjust = (warehouseId, productId, quantityDelta, unitCost = "2", source = db) => postInventoryAdjustment(source, company, actorInfo, { companyId: company, action: "adjust", requestId: randomUUID(), warehouseId, productId, quantityDelta, unitCost, businessDate: today, reason: "独立测试库存变动" });
  async function countDraft(warehouseId, changes = []) {
    let result = await call({ action: "create", warehouseId, reason: "独立整仓快照依据" });
    const lines = result.stocktake.lines.map(l => ({ id: l.id, countedQuantity: l.bookQuantity, reason: "独立盘点差异依据", ...changes.find(c => c.productId === l.productId && (c.batchNumber ?? "") === l.batchNumber) }));
    for (const c of changes) if (!result.stocktake.lines.some(l => l.productId === c.productId && l.batchNumber === (c.batchNumber ?? ""))) lines.push(c);
    result = await call({ action: "save", id: result.stocktake.id, revision: result.stocktake.revision, reason: "独立全量实盘录入", lines });
    return result.stocktake;
  }
  const approvePayload = s => ({ action: "approve", id: s.id, revision: s.revision, businessDate: today, reason: "独立审核实际差异" });
  const zeroWarehouse = await newWarehouse(), zeroProduct = await newProduct();
  const zero = await countDraft(zeroWarehouse, [{ productId: zeroProduct, countedQuantity: "0" }]);
  const missingApprovalDate = hooked(db, (sql, args) => {
    if (!sql.startsWith("UPDATE inventory_stocktakes SET status='approved'")) return args;
    const changed = [...args]; changed[0] = null; return changed;
  });
  const zeroDateDraft = await countDraft(zeroWarehouse, [{ productId: zeroProduct, countedQuantity: "0" }]);
  await mustReject("a zero-difference approved stocktake must require a non-null business date", () => call({ action: "approve", id: zeroDateDraft.id, revision: zeroDateDraft.revision, businessDate: today, reason: "全零审批不得缺日期" }, missingApprovalDate));
  await mustReject("zero-difference approval cannot bypass business-date validation inside a buggy writer", () => call({ action: "approve", id: zero.id, revision: zero.revision, businessDate: today, reason: "全零日期仍需核对" }, forgedDate));
  const zeroBefore = (await pool.query("SELECT count(*)::integer AS n FROM inventory_documents")).rows[0].n;
  const zeroResult = (await call(approvePayload(zero))).stocktake;
  assert.equal(zeroResult.status, "approved"); assert.equal(zeroResult.documentId, null);
  assert.equal((await pool.query("SELECT count(*)::integer AS n FROM inventory_documents")).rows[0].n, zeroBefore);
  assert.equal((await pool.query("SELECT count(*)::integer AS n FROM inventory_balances WHERE warehouse_id=$1", [zeroWarehouse])).rows[0].n, 0);
  pass("explicit zero discovered count approves without manufacturing a balance, movement or document");

  const preciseWarehouse = await newWarehouse(), preciseProduct = await newProduct();
  const precise = await countDraft(preciseWarehouse, [{ productId: preciseProduct, countedQuantity: "0.000001", unitCost: "0.000001", reason: "微量盘盈成本精度" }]);
  const precisePayload = { ...approvePayload(precise), requestId: randomUUID() };
  const repeated = await Promise.all([call(precisePayload), call(precisePayload)]);
  assert.deepEqual(repeated.map(r => r.replayed).sort(), [false, true]);
  assert.equal(repeated[0].stocktake.stockCostDifference, "0.000000000001");
  assert.equal((await pool.query("SELECT count(*)::integer AS n FROM inventory_movements WHERE document_id=$1", [repeated[0].stocktake.documentId])).rows[0].n, 1);
  await assert.rejects(call({ ...precisePayload, reason: "同请求改写内容拒绝" }), e => e.code === "idempotency_conflict");
  const otherActor = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('stocktake-audit-other','其他审核人',0)");
  await assert.rejects(call(precisePayload, db, company, { id: otherActor, displayName: "其他审核人" }), e => e.code === "idempotency_conflict");
  pass("concurrent identical request posts once, rejects payload/actor collisions and retains 12-digit cost multiplication");

  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('独立其他公司','TESTCOMPANY0000002')");
  await assert.rejects(getStocktake(db, foreignCompany, precise.id), e => e.code === "stocktake_not_found");
  await assert.rejects(call(approvePayload(precise), db, foreignCompany), e => e.code === "stocktake_not_found");
  pass("detail and mutation IDs cannot cross company scope");

  const noCostWarehouse = await newWarehouse(), noCostProduct = await newProduct();
  const noCost = await countDraft(noCostWarehouse, [{ productId: noCostProduct, countedQuantity: "1", reason: "发现库存必须有成本" }]);
  await assert.rejects(call(approvePayload(noCost)), e => Boolean(e.fieldErrors?.["lines.0.unitCost"]));
  const notCounted = await call({ action: "create", warehouseId: warehouse, reason: "未盘数量不能默认零" });
  await assert.rejects(call(approvePayload(notCounted.stocktake)), e => Boolean(e.fieldErrors?.["lines.0.countedQuantity"]));
  assert.equal((await getStocktake(db, company, noCost.id)).status, "draft");
  pass("missing explicit gain cost and uncounted null fail atomically rather than becoming zero");

  for (const mode of ["reserved", "cost", "new_zero_row", "roundtrip_movement"]) {
    const wh = await newWarehouse(), p = await newProduct(); await adjust(wh, p, "10");
    const source = await countDraft(wh, [{ productId: p, countedQuantity: "11", reason: "验证变化不覆盖库存" }]);
    if (mode === "reserved") await pool.query("UPDATE inventory_balances SET quantity_reserved=1 WHERE warehouse_id=$1", [wh]);
    if (mode === "cost") await pool.query("UPDATE inventory_balances SET average_cost=3 WHERE warehouse_id=$1", [wh]);
    if (mode === "new_zero_row") await pool.query("INSERT INTO inventory_balances(company_id,warehouse_id,product_id,quantity_on_hand) VALUES($1,$2,$3,0)", [company, wh, await newProduct()]);
    if (mode === "roundtrip_movement") { await adjust(wh, p, "1"); await adjust(wh, p, "-1"); }
    const before = (await pool.query("SELECT count(*)::integer AS n FROM inventory_documents")).rows[0].n;
    await assert.rejects(call(approvePayload(source)), e => e.code === "stocktake_baseline_changed");
    assert.equal((await getStocktake(db, company, source.id)).status, "draft");
    assert.equal((await pool.query("SELECT count(*)::integer AS n FROM inventory_documents")).rows[0].n, before);
    pass(`entire snapshot rejects ${mode} without partial document or status writes`);
  }

  const safeWarehouse = await newWarehouse(), safeProduct = await newProduct(); await adjust(safeWarehouse, safeProduct, "5");
  const unrelated = (await pool.query("SELECT id FROM inventory_documents WHERE warehouse_id=$1 ORDER BY id DESC LIMIT 1", [safeWarehouse])).rows[0].id;
  await mustReject("OLD source prevents moving a stocktake movement onto an unrelated document", () => probeSql("UPDATE inventory_movements SET document_id=$1 WHERE document_id=$2", [unrelated, approved.documentId]));
  await mustReject("NEW source prevents reparenting an unrelated movement onto a posted stocktake", () => probeSql("UPDATE inventory_movements SET document_id=$1 WHERE document_id=$2", [approved.documentId, unrelated]));
  await mustReject("OLD source prevents moving a stocktake document line onto an unrelated document", () => probeSql("UPDATE inventory_document_lines SET document_id=$1 WHERE document_id=$2", [unrelated, approved.documentId]));
  await mustReject("NEW source prevents reparenting an unrelated document line onto a posted stocktake", () => probeSql("UPDATE inventory_document_lines SET document_id=$1 WHERE document_id=$2", [approved.documentId, unrelated]));
  const safe = await countDraft(safeWarehouse, [{ productId: safeProduct, countedQuantity: "4", reason: "不影响本仓盘点差异" }]);
  await adjust(await newWarehouse(), await newProduct(), "2");
  const two = await Promise.allSettled([call(approvePayload(safe)), call(approvePayload(safe))]);
  assert.equal(two.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(two.find(r => r.status === "rejected").reason.code, "stocktake_revision_conflict");
  pass("another warehouse does not stale this snapshot, while distinct concurrent approvals serialize to one post");

  async function awaitAdvisoryWait() {
    for (let i = 0; i < 80; i++) {
      const result = await pool.query("SELECT count(*)::integer AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock%'");
      if (result.rows[0].n > 0) return;
      await pause(25);
    }
    throw new Error("Expected concurrent inventory advisory wait was not observed");
  }
  const lockWarehouse = await newWarehouse(), lockProduct = await newProduct(); await adjust(lockWarehouse, lockProduct, "10");
  const lockDraft = await countDraft(lockWarehouse, [{ productId: lockProduct, countedQuantity: "11", reason: "审批与收发互斥验证" }]);
  let enter, release; const entered = new Promise(resolve => { enter = resolve; }), held = new Promise(resolve => { release = resolve; });
  let blocked = false;
  const holdDb = hooked(db, undefined, async sql => { if (!blocked && sql.startsWith("UPDATE inventory_stocktakes SET status='approved'")) { blocked = true; enter(); await held; } });
  const approvePromise = call(approvePayload(lockDraft), holdDb);
  await entered; const adjustPromise = adjust(lockWarehouse, lockProduct, "2");
  try { await awaitAdvisoryWait(); } finally { release(); }
  await Promise.all([approvePromise, adjustPromise]);
  assert.equal((await pool.query("SELECT quantity_on_hand::text AS quantity FROM inventory_balances WHERE warehouse_id=$1", [lockWarehouse])).rows[0].quantity, "13.000000");
  pass("approval holds the shared company inventory lock until commit; later adjustment applies after counted stock");

  const earlierDraft = await countDraft(lockWarehouse, [{ productId: lockProduct, countedQuantity: "14", reason: "收发在先盘点应失效" }]);
  let enterEarlier, releaseEarlier; const earlierEntered = new Promise(resolve => { enterEarlier = resolve; }), earlierHeld = new Promise(resolve => { releaseEarlier = resolve; });
  let earlierBlocked = false;
  const earlierDb = hooked(db, undefined, async sql => { if (!earlierBlocked && sql.startsWith("INSERT INTO inventory_documents")) { earlierBlocked = true; enterEarlier(); await earlierHeld; } });
  const firstAdjustment = adjust(lockWarehouse, lockProduct, "1", "2", earlierDb);
  await earlierEntered; const lateApproval = call(approvePayload(earlierDraft));
  const expectedReject = assert.rejects(lateApproval, e => e.code === "stocktake_baseline_changed");
  try { await awaitAdvisoryWait(); } finally { releaseEarlier(); }
  await Promise.all([firstAdjustment, expectedReject]);
  assert.equal((await getStocktake(db, company, earlierDraft.id)).status, "draft");
  pass("earlier inventory transaction commits first and blocked approval detects its new entire-warehouse baseline");

  for (const tableName of ["settlement_bills", "settlement_payments", "invoice_requests"]) assert.equal((await pool.query(`SELECT count(*)::integer AS n FROM ${tableName}`)).rows[0].n, 0);
  pass("stocktake, adjustments and rejected races generate no cash, billing or tax invoice events");
  console.log(JSON.stringify({ checks, findings }));
  if (findings.length) process.exitCode = 1;
} catch (error) {
  console.error(`Stocktake audit failed: ${error?.code ?? error?.name ?? 'unknown'} ${String(error?.message ?? '').slice(0, 300)}`); process.exitCode = 1;
} finally {
  if (pool) await pool.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
  console.log("Removed only the exact isolated stocktake audit database.");
}
