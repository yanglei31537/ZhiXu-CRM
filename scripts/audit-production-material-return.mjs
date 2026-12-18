/** Independent hostile-writer and workflow audit; never writes fixtures into the selected application database. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-production-return-audit")) throw new Error("Requires --confirm-isolated-production-return-audit");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["localhost", "127.0.0.1"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local validation PostgreSQL is accepted");
const name = `zhixu_validation_prod_return_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_prod_return_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const findings = [];
const pass = label => { checks++; console.log(`PASS ${label}`); };
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  const migrations = fileURLToPath(new URL("../drizzle-postgres", import.meta.url));
  await migrate(drizzle(pool), { migrationsFolder: migrations });
  const registered = JSON.parse(await readFile(new URL("../drizzle-postgres/meta/_journal.json", import.meta.url), "utf8")).entries.some(entry => String(entry.tag).startsWith("0057_"));
  let candidate;
  if (!registered) {
    const candidates = (await readdir(migrations)).filter(file => /^0057_[a-z0-9_]+\.sql$/.test(file));
    assert.equal(candidates.length, 1, "One explicit candidate 0057 migration is required");
    candidate = await readFile(new URL(`../drizzle-postgres/${candidates[0]}`, import.meta.url), "utf8");
  }
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutateProduction, getProductionWorkOrder, getProduction } = await import("../lib/production-workflow-service.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('退料独立隔离审核','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('退料隔离公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('material-return-audit-owner','退料审核人',0)"), displayName: "退料审核人" };
  const clerk = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('material-return-audit-clerk','原料操作员',0)"), displayName: "原料操作员" };
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'RETURN-S','隔离原料供应商')", [companyId]);
  const sourceWarehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'RETURN-RAW','隔离原料仓',1)", [companyId]);
  const targetWarehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'RETURN-FG','隔离成品仓',1)", [companyId]);
  const product = label => insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,$2,$3,'个')", [companyId, randomUUID(), label]);
  const action = (kind, work, extra = {}) => ({ companyId, action: kind, id: work.id, revision: work.revision, requestId: randomUUID(), ...extra });
  const run = (payload, targetDb = db, user = actor, company = companyId) => mutateProduction(targetDb, company, user, payload);
  const returnInput = (work, extra = {}) => action("return_all_and_close", work, { businessDate: "2026-01-05", reason: "原料全部未使用并已原批次收回", confirmAllUnused: true, ...extra });
  const completeInput = work => action("complete", work, { businessDate: "2026-01-05", batchNumber: "FG-1" });
  const receive = async (productId, quantity, unitPrice, businessDate = "2026-01-02") => {
    const purchase = p => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...p });
    let order = (await purchase({ action: "create", supplierId, warehouseId: sourceWarehouseId, orderDate: "2026-01-01", lines: [{ productId, quantity, unitPrice, taxRate: "0" }] })).order;
    order = (await purchase({ action: "approve", id: order.id, revision: order.revision })).order;
    return purchase({ action: "receive", id: order.id, revision: order.revision, businessDate, lines: [{ purchaseOrderLineId: order.lines[0].id, quantity, batchNumber: "RAW-1" }] });
  };
  const make = async ({ qty = "2", materialQty = "2", stockQty = "10", cost = "2.123456", issue = true, materials = 1 } = {}) => {
    const raws = [], finished = await product("独立退料验证成品");
    for (let n = 0; n < materials; n++) { const raw = await product(`独立退料原料${n + 1}`); raws.push(raw); await receive(raw, stockQty, cost); }
    const bom = (await run({ companyId, action: "create_bom", requestId: randomUUID(), productId: finished, expectedActive: null, outputQuantity: "1", lines: raws.map(productId => ({ productId, quantity: materialQty })) })).bom;
    let work = (await run({ companyId, action: "create_work_order", requestId: randomUUID(), bomId: bom.id, quantity: qty, sourceWarehouseId, targetWarehouseId, plannedDate: "2026-01-02" })).workOrder;
    const draft = work;
    work = (await run(action("approve", work))).workOrder;
    const approved = work;
    if (issue) work = (await run(action("issue", work, { businessDate: "2026-01-03", lines: work.lines.map(l => ({ workOrderLineId: l.id, batchNumber: "RAW-1" })) }))).workOrder;
    return { work, draft, approved, raws, finished, bom };
  };
  const balance = async productId => (await pool.query("SELECT quantity_on_hand::text AS quantity,quantity_reserved::text AS reserved,average_cost::text AS cost,revision FROM inventory_balances WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3 AND batch_number='RAW-1'", [companyId, sourceWarehouseId, productId])).rows[0];
  const finances = async () => (await pool.query(`SELECT (SELECT count(*)::integer FROM settlement_bills) AS bills,
    (SELECT count(*)::integer FROM settlement_payments) AS payments,(SELECT count(*)::integer FROM settlement_return_credits) AS credits,
    (SELECT count(*)::integer FROM invoice_requests) AS invoices,(SELECT count(*)::integer FROM production_completions) AS completions`)).rows[0];
  const sourceFingerprint = async work => hash((await pool.query(`SELECT
    (SELECT to_jsonb(i) FROM production_issues i WHERE i.work_order_id=$1) AS issue,
    (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM production_issue_lines l WHERE l.work_order_id=$1) AS lines,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM inventory_movements m WHERE m.document_id=$2) AS movements,
    (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.revision) FROM production_work_order_revisions v WHERE v.work_order_id=$1 AND v.revision<=$3) AS versions`, [work.id, work.issue.inventoryDocumentId, work.revision])).rows);
  const reject = (promise, codes) => assert.rejects(promise, error => codes ? (Array.isArray(codes) ? codes : [codes]).includes(error.code) : [400, 404, 409].includes(error.status));
  async function probeSql(sql, values = []) {
    const client = await pool.connect();
    try { await client.query("BEGIN"); await client.query(sql, values); await client.query("SET CONSTRAINTS ALL IMMEDIATE"); }
    finally { await client.query("ROLLBACK"); client.release(); }
  }
  async function mustReject(label, op) {
    try { await op(); findings.push(label); console.log(`FINDING ${label}`); }
    catch (error) { if (!["23514", "23503", "55000", "P0057"].includes(error.code)) throw error; pass(label); }
  }
  function hooked(source, transform = (_sql, values) => values, before = async () => {}) {
    return new Proxy(source, { get(targetDb, key) {
      if (key === "transaction") return callback => targetDb.transaction(tx => callback(hooked(tx, transform, before)));
      if (key === "prepare") return sql => {
        const wrap = values => {
          const changed = transform(sql, values), statement = targetDb.prepare(sql).bind(...changed);
          const result = { bind: (...bound) => wrap(bound) };
          for (const kind of ["first", "all", "run", "raw"]) result[kind] = async (...args) => { await before(sql, changed, targetDb); return statement[kind](...args); };
          return result;
        };
        // Real statements support execution both before and after .bind(), including parameter-free capability checks.
        return wrap([]);
      };
      const value = Reflect.get(targetDb, key); return typeof value === "function" ? value.bind(targetDb) : value;
    } });
  }

  if (candidate) {
    const legacyIssued = await make(), legacyCompleteFixture = await make();
    const legacyCompleted = (await run(completeInput(legacyCompleteFixture.work))).workOrder;
    const legacyFingerprint = hash([await sourceFingerprint(legacyIssued.work), await sourceFingerprint(legacyCompleteFixture.work), legacyCompleted]);
    const sourceMovement = (await pool.query("SELECT id,quantity_delta::text AS quantity FROM inventory_movements WHERE document_id=$1 LIMIT 1", [legacyIssued.work.issue.inventoryDocumentId])).rows[0];
    await pool.query("UPDATE inventory_movements SET quantity_delta=quantity_delta-1 WHERE id=$1", [sourceMovement.id]);
    await assert.rejects(pool.query(candidate), error => error.code === "23514");
    assert.equal((await pool.query("SELECT to_regclass('production_material_returns') AS t")).rows[0].t, null);
    await pool.query("UPDATE inventory_movements SET quantity_delta=$1 WHERE id=$2", [sourceMovement.quantity, sourceMovement.id]);
    pass("candidate rejects inconsistent legacy source movement and rolls schema repair back without rewriting historical money");
    await pool.query(candidate);
    assert.equal(hash([await sourceFingerprint(legacyIssued.work), await sourceFingerprint(legacyCompleteFixture.work), await getProductionWorkOrder(db, companyId, legacyCompleted.id)]), legacyFingerprint);
    assert.equal((await run(returnInput(legacyIssued.work))).workOrder.status, "returned");
    await reject(run(returnInput(legacyCompleted)));
    pass("candidate preserves valid issued and completed history byte-for-byte and allows only the previously issued work to return");
  }

  const fixture = await make({ materials: 2 }), initial = await sourceFingerprint(fixture.work), financeBefore = await finances();
  await pool.query("UPDATE inventory_balances SET quantity_reserved=1 WHERE company_id=$1 AND product_id=ANY($2::int[])", [companyId, fixture.raws]);
  const payload = returnInput(fixture.work), posted = await run(payload), returned = posted.workOrder;
  assert.equal(returned.status, "returned"); assert.equal(returned.completion, null); assert.equal(returned.issue.id, fixture.work.issue.id);
  assert.equal(returned.materialCost, fixture.work.materialCost); assert.equal(returned.returnedMaterialCost, fixture.work.materialCost); assert.equal(Number(returned.workInProgressCost), 0);
  assert.equal(returned.materialReturn.sourceIssueId, fixture.work.issue.id); assert.equal(returned.materialReturn.lines.length, 2);
  for (const id of fixture.raws) { const b = await balance(id); assert.equal(b.quantity, "10.000000"); assert.equal(b.reserved, "1.000000"); assert.equal(b.cost, "2.123456"); }
  assert.equal(await sourceFingerprint(fixture.work), initial); assert.deepEqual(await finances(), financeBefore);
  assert.equal((await pool.query("SELECT count(*)::integer AS n FROM inventory_balances WHERE company_id=$1 AND product_id=$2", [companyId, fixture.finished])).rows[0].n, 0);
  pass("full unused return restores exact original material batches and costs, keeps source snapshots, preserves reservation and creates no finished stock or financial events");
  const matched = (await pool.query(`SELECT count(*)::integer AS n FROM production_material_return_lines r
    JOIN production_issue_lines i ON i.id=r.issue_line_id AND i.company_id=r.company_id
    JOIN inventory_movements m ON m.id=r.movement_id AND m.company_id=r.company_id
    JOIN inventory_movements s ON s.id=r.source_movement_id AND s.company_id=r.company_id
    WHERE r.work_order_id=$1 AND r.quantity=i.quantity AND r.unit_cost=i.unit_cost AND r.batch_number=i.batch_number
      AND m.quantity_delta=r.quantity AND s.quantity_delta=-r.quantity AND m.warehouse_id=s.warehouse_id
      AND m.document_line_id=r.inventory_document_line_id AND s.document_line_id=r.source_inventory_document_line_id`, [returned.id])).rows[0].n;
  assert.equal(matched, 2);
  pass("return lines reference both real original issue movements and real positive return movements without synthetic source IDs");
  const replay = await run(payload); assert.equal(replay.replayed, true); assert.deepEqual(replay.workOrder, returned);
  await reject(run({ ...payload, reason: "同键不同理由不能重放" }), "idempotency_conflict");
  await reject(run(payload, db, clerk), "idempotency_conflict");
  await reject(run({ ...payload, companyId: foreignCompany }, db, actor, foreignCompany), "production_order_not_found");
  await reject(run(returnInput({ ...returned, revision: returned.revision - 1 })), "revision_conflict");
  pass("durable replay binds actor payload and tenant, with stale revisions blocked before further inventory writes");
  await reject(run(completeInput(returned)), "production_not_issued");
  await reject(run(action("cancel", returned, { reason: "已退料不能重复流转" })), "production_cancel_blocked");
  await reject(run(action("issue", returned, { businessDate: "2026-01-05", lines: returned.lines.map(l => ({ workOrderLineId: l.id, batchNumber: "RAW-1" })) })), "production_not_approved");
  await reject(run(returnInput(returned)), "production_return_state_conflict");
  const copied = (await run({ companyId, action: "copy_work_order", requestId: randomUUID(), sourceOrderId: returned.id, sourceRevision: returned.revision,
    reason: "已退料后另建新任务", bomId: fixture.bom.id, quantity: "1", sourceWarehouseId, targetWarehouseId, plannedDate: "2026-01-06" })).workOrder;
  assert.equal(copied.status, "draft"); assert.equal(copied.issue, null); assert.equal(copied.materialReturn, null); assert.equal(copied.sourceWorkOrder.id, returned.id);
  pass("returned work is terminal and copying creates only a separately traceable unapproved draft");

  const validation = await make();
  for (const confirm of [undefined, false, "true", 1]) await reject(run(returnInput(validation.work, { confirmAllUnused: confirm })));
  for (const override of [{ lines: [] }, { quantity: "1" }, { unitCost: "0" }, { batchNumber: "DIFFERENT" }, { warehouseId: targetWarehouseId }]) await reject(run(returnInput(validation.work, override)));
  await reject(run(returnInput(validation.work, { reason: "短" })));
  await reject(run(returnInput(validation.work, { businessDate: "2099-01-01" })));
  await reject(run(returnInput(validation.work, { businessDate: "2026-01-02" })));
  assert.equal((await getProductionWorkOrder(db, companyId, validation.work.id)).status, "issued");
  pass("explicit human unused confirmation is required and clients cannot override original quantities batches costs warehouse or source date");
  await receive(validation.raws[0], "1", "5", "2026-01-06");
  await reject(run(returnInput(validation.work)), "production_backdate_conflict");
  pass("return cannot be backdated across later inventory of the same original product and batch");

  const weighted = await make({ qty: "1", materialQty: "1", stockQty: "1", cost: "1" });
  await receive(weighted.raws[0], "2", "2", "2026-01-04");
  const weightedBefore = await balance(weighted.raws[0]);
  const weightedReturn = (await run(returnInput(weighted.work))).workOrder.materialReturn;
  const weightedAfter = await balance(weighted.raws[0]);
  assert.equal(weightedBefore.quantity, "2.000000"); assert.equal(weightedAfter.quantity, "3.000000"); assert.equal(weightedAfter.cost, "1.666667");
  assert.equal(weightedReturn.lines[0].unitCost, "1.000000"); assert.equal(weightedReturn.materialCost, "1.000000000000");
  assert.equal(Number(weightedReturn.valuationRoundingDifference), -0.000001);
  pass("return carries original cost into current weighted-average inventory with explicit twelve-decimal valuation difference");
  const zero = await make({ qty: "1", materialQty: "1", stockQty: "1", cost: "0" });
  const zeroReturn = (await run(returnInput(zero.work))).workOrder;
  assert.equal((await balance(zero.raws[0])).cost, "0.000000"); assert.equal(Number(zeroReturn.materialReturn.materialCost), 0);
  pass("zero remaining stock and legitimate original zero cost return without invented value");
  const negative = await make();
  await pool.query("UPDATE inventory_balances SET quantity_on_hand=-1 WHERE company_id=$1 AND product_id=$2", [companyId, negative.raws[0]]);
  await reject(run(returnInput(negative.work)));
  assert.equal((await balance(negative.raws[0])).quantity, "-1.000000"); assert.equal((await getProductionWorkOrder(db, companyId, negative.work.id)).status, "issued");
  pass("negative original-batch stock blocks return atomically instead of disguising existing negative balance");

  for (const firstAction of ["return_all_and_close", "complete"]) {
    const concurrent = await make(); let entered, release;
    const enteredPromise = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
    let gated = false;
    const waitingDb = hooked(db, undefined, async sql => {
      if (!gated && /SELECT \*,quantity::text AS quantity FROM production_work_orders/.test(sql) && /FOR UPDATE/.test(sql)) { gated = true; entered(); await gate; }
    });
    const firstBody = firstAction === "complete" ? completeInput(concurrent.work) : returnInput(concurrent.work);
    const secondBody = firstAction === "complete" ? returnInput(concurrent.work) : completeInput(concurrent.work);
    const firstPromise = run(firstBody, waitingDb);
    await Promise.race([enteredPromise, firstPromise.then(() => { throw new Error("Expected production row lock was not intercepted"); })]);
    const secondPromise = run(secondBody); secondPromise.catch(() => {});
    try {
      let blocked = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        blocked = (await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock%') AS blocked")).rows[0].blocked;
        if (blocked) break; await pause(20);
      }
      assert.equal(blocked, true, "second workflow must wait on the shared inventory lock");
    } finally { release(); }
    await firstPromise; await reject(secondPromise, "revision_conflict");
    const finalWork = await getProductionWorkOrder(db, companyId, concurrent.work.id);
    assert.equal(finalWork.status, firstAction === "complete" ? "completed" : "returned");
    assert.equal(Boolean(finalWork.completion) === Boolean(finalWork.materialReturn), false);
    pass(`${firstAction} wins queued concurrent completion versus return, with exactly one terminal stock posting`);
  }

  // Hostile direct writers always run in transactions that roll back even if a guard unexpectedly allows them.
  for (const table of ["production_material_returns", "production_material_return_lines", "production_issues", "production_issue_lines"]) {
    await mustReject(`${table} rejects destructive updates`, () => probeSql(`UPDATE ${table} SET company_id=company_id`));
    await mustReject(`${table} rejects deletion`, () => probeSql(`DELETE FROM ${table}`));
    await mustReject(`${table} rejects TRUNCATE CASCADE`, () => probeSql(`TRUNCATE ${table} CASCADE`));
  }
  await mustReject("returned source work lines cannot reparent into a draft", () => probeSql("UPDATE production_work_order_lines SET work_order_id=$1 WHERE id=$2", [copied.id, returned.lines[0].id]));
  for (const docId of [returned.issue.inventoryDocumentId, returned.materialReturn.inventoryDocumentId]) {
    await mustReject("source or return document cannot be hidden under an unrelated reference", () => probeSql("UPDATE inventory_documents SET reference_entity_type='free_text',reference_entity_id='999' WHERE id=$1", [docId]));
    await mustReject("source or return document lines reject even no-op rewrites", () => probeSql("UPDATE inventory_document_lines SET batch_number=batch_number WHERE document_id=$1", [docId]));
    await mustReject("source or return movements reject quantity tampering", () => probeSql("UPDATE inventory_movements SET quantity_delta=quantity_delta+1 WHERE document_id=$1", [docId]));
    await mustReject("source or return movements cannot escape by reparenting", () => probeSql("UPDATE inventory_movements SET document_id=$1 WHERE document_id=$2", [weightedReturn.inventoryDocumentId, docId]));
  }
  await mustReject("returned work cannot acquire a forged future baseline revision", () => probeSql(`INSERT INTO production_work_order_revisions(company_id,work_order_id,revision,action,reason,snapshot_json,actor_user_id,request_id)
    SELECT company_id,work_order_id,999,'baseline','forged future baseline',jsonb_set(snapshot_json,'{revision}','999'::jsonb),actor_user_id,$2
    FROM production_work_order_revisions WHERE work_order_id=$1 AND revision=$3`, [returned.id, randomUUID(), returned.revision]));
  for (const table of ["inventory_documents", "inventory_document_lines", "inventory_movements"]) {
    await mustReject(`${table} cannot be truncated while immutable production sources exist`, () => probeSql(`TRUNCATE ${table} CASCADE`));
  }
  for (const docId of [returned.issue.inventoryDocumentId, returned.materialReturn.inventoryDocumentId]) {
    await mustReject("cannot append inventory lines to an already posted original or return document", () => probeSql(`INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number)
      SELECT company_id,document_id,product_id,line_number+100,quantity,unit_cost,batch_number FROM inventory_document_lines WHERE document_id=$1 LIMIT 1`, [docId]));
    await mustReject("cannot append another inventory movement to an already posted original or return document", () => probeSql(`INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id)
      SELECT company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id FROM inventory_movements WHERE document_id=$1 LIMIT 1`, [docId]));
  }
  await mustReject("cannot append return lines after the immutable return transaction", () => probeSql(`INSERT INTO production_material_return_lines SELECT (jsonb_populate_record(NULL::production_material_return_lines,
    to_jsonb(r)||jsonb_build_object('id',nextval(pg_get_serial_sequence('production_material_return_lines','id')),'line_number',999))).* FROM production_material_return_lines r WHERE r.return_id=$1 LIMIT 1`, [returned.materialReturn.id]));
  const ordinaryReceipt = await receive(await product("非生产库存行重挂测试"), "1", "1");
  const ordinaryDoc = ordinaryReceipt.receipt.inventoryDocumentId;
  await mustReject("ordinary line cannot be reassigned INTO a posted production return", () => probeSql("UPDATE inventory_document_lines SET document_id=$1 WHERE document_id=$2", [returned.materialReturn.inventoryDocumentId, ordinaryDoc]));
  await mustReject("ordinary movement cannot be reassigned INTO a posted production return", () => probeSql("UPDATE inventory_movements SET document_id=$1 WHERE document_id=$2", [returned.materialReturn.inventoryDocumentId, ordinaryDoc]));
  await mustReject("original production issue cannot be reversed via an unrelated stock document", () => probeSql(`INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id,reversal_of_id)
    SELECT company_id,$1,document_line_id,warehouse_id,product_id,'reversal',business_date,-quantity_delta,unit_cost,batch_number,created_by_user_id,id FROM inventory_movements WHERE document_id=$2 LIMIT 1`, [ordinaryDoc, returned.issue.inventoryDocumentId]));
  await mustReject("new request cannot fabricate a second returned receipt under another request key", () => probeSql(`INSERT INTO production_requests(company_id,request_id,request_hash,actor_user_id,response_json)
    SELECT company_id,$1,request_hash,actor_user_id,response_json FROM production_requests WHERE company_id=$2 AND request_id=$3`, [randomUUID(), companyId, payload.requestId]));
  for (const mode of ["missing_material_return", "null_issue", "wrong_return_cost", "empty_cached_work", "duplicate_cached_history", "wrong_actor"]) {
    const victim = await make();
    const malformed = hooked(db, (sql, values) => {
      const changed = [...values];
      const corrupt = snapshot => {
        if (mode === "missing_material_return") delete snapshot.materialReturn;
        if (mode === "null_issue") snapshot.issue = null;
        if (mode === "wrong_return_cost") snapshot.returnedMaterialCost = "0";
      };
      if (/INSERT INTO production_work_order_revisions/.test(sql)) {
        const index = changed.findIndex(value => typeof value === "string" && value.startsWith('{"') && value.includes('"status":"returned"'));
        if (index >= 0) {
          const snapshot = JSON.parse(changed[index]);
          corrupt(snapshot);
          changed[index] = JSON.stringify(snapshot);
        }
      }
      if (/INSERT INTO production_requests/.test(sql)) {
        if (mode === "wrong_actor") changed[3] = clerk.id;
        const index = changed.findIndex(value => typeof value === "string" && value.startsWith('{"') && value.includes('"workOrder"'));
        if (index >= 0) {
          const response = JSON.parse(changed[index]);
          corrupt(response.workOrder);
          if (mode === "empty_cached_work") response.workOrder = {};
          if (mode === "duplicate_cached_history") response.workOrder.history = response.workOrder.history.map(() => response.workOrder.history[0]);
          changed[index] = JSON.stringify(response);
        }
      }
      return changed;
    });
    await mustReject(`new return evidence rejects ${mode}`, () => run(returnInput(victim.work), malformed));
  }
  const renamed = await make();
  await pool.query("UPDATE users SET display_name='审批前更新的显示名' WHERE id=$1", [actor.id]);
  try { assert.equal((await run(returnInput(renamed.work), db, { ...actor, displayName: "审批前更新的显示名" })).workOrder.status, "returned"); }
  finally { await pool.query("UPDATE users SET display_name=$1 WHERE id=$2", [actor.displayName, actor.id]); }
  pass("mutable operator display names do not invalidate immutable source quantities and costs");
  const frozenAfterReturn = await sourceFingerprint(returned);
  await pool.query("UPDATE users SET display_name='退料后更名的操作员' WHERE id=$1", [actor.id]);
  try {
    const afterRenameCopy = (await run({ companyId, action: "copy_work_order", requestId: randomUUID(), sourceOrderId: returned.id, sourceRevision: returned.revision,
      reason: "退料后人员改名仍允许复制", bomId: fixture.bom.id, quantity: "1", sourceWarehouseId, targetWarehouseId, plannedDate: "2026-01-06" }, db, { ...actor, displayName: "退料后更名的操作员" })).workOrder;
    assert.equal(afterRenameCopy.status, "draft"); assert.equal(afterRenameCopy.sourceWorkOrder.id, returned.id);
    assert.equal(await sourceFingerprint(returned), frozenAfterReturn);
  } finally { await pool.query("UPDATE users SET display_name=$1 WHERE id=$2", [actor.displayName, actor.id]); }
  pass("copying after an operator rename neither revalidates mutable display names nor replaces immutable return history");

  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, actor.id, clerk.id]);
  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '15 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), clerkCookie = await session(clerk.id);
  const { GET, POST } = await import("../app/api/production/route.ts");
  const { COMPANY_ROLES } = await import("../lib/auth.ts");
  const url = "http://127.0.0.1:3001/api/production";
  const request = (body, cookie = ownerCookie, origin = "http://127.0.0.1:3001") => new Request(url, { method: "POST", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const httpFixture = await make(), body = returnInput(httpFixture.work);
  assert.equal((await POST(request(body, clerkCookie))).status, 403); assert.equal((await POST(request(body, ""))).status, 401);
  assert.equal((await POST(request(body, ownerCookie, "https://foreign.invalid"))).status, 403);
  assert.equal((await POST(request({ ...body, companyId: foreignCompany }))).status, 403);
  const ownerRole = COMPANY_ROLES.find(role => role.key === "owner"), permissions = ownerRole.permissions;
  try { for (const permission of ["inventory.read", "products.read", "inventory.write", "inventory.approve", "records.correct"]) { ownerRole.permissions = permissions.filter(value => value !== permission); assert.equal((await POST(request(body))).status, 403, permission); } }
  finally { ownerRole.permissions = permissions; }
  assert.equal((await getProductionWorkOrder(db, companyId, httpFixture.work.id)).status, "issued");
  pass("real handler rejects unauthenticated cross-origin cross-company operator and every missing return permission");
  const firstResponse = await POST(request(body)); assert.equal(firstResponse.status, 200, await firstResponse.clone().text());
  const firstJson = await firstResponse.json(); assert.equal(firstJson.workOrder.status, "returned"); assert.equal(firstJson.replayed, false);
  assert.equal((await (await POST(request(body))).json()).replayed, true);
  const readResponse = await GET(new Request(`${url}?companyId=${companyId}&status=returned&q=${httpFixture.work.workOrderNumber}`, { headers: { Cookie: ownerCookie } }));
  assert.equal(readResponse.status, 200); assert.equal((await readResponse.json()).workOrders[0].status, "returned");
  assert.equal((await getProduction(db, companyId, new URLSearchParams({ id: String(httpFixture.work.id), historyRevision: String(httpFixture.work.revision) }))).versionSnapshot.status, "issued");
  pass("actual HTTP return replay and filtered history retain pre-return issued state and new terminal state separately");

  console.log(JSON.stringify({ checks, findings }));
  if (findings.length) process.exitCode = 1;
} catch (error) {
  console.error(`Production return audit failed: ${error?.code ?? error?.name ?? "unknown"} ${String(error?.message ?? "").slice(0, 350)}`);
  process.exitCode = 1;
} finally {
  if (pool) await pool.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
  console.log("Removed only the exact isolated production-return audit database.");
}
