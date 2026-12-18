import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-stocktake-validation")) throw new Error("Explicit isolated stocktake validation flag required");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["localhost", "127.0.0.1"].includes(original.hostname) || original.port !== "55432") throw new Error("Only isolated local PostgreSQL 55432 validation allowed");
const name = `zhixu_validation_stocktake_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_stocktake_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 }); let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  pool.on("error", error => console.error("Validation pool error:", error.code));
  globalThis.__systemManagementPool = pool;
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  if (!(await pool.query("SELECT to_regclass('public.inventory_stocktakes') AS table_name")).rows[0].table_name) await pool.query(await readFile(new URL("../drizzle-postgres/0055_inventory_stocktakes.sql", import.meta.url), "utf8"));
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool); globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutateInventoryStocktake, getStocktake, getInventoryStocktakes } = await import("../lib/inventory-stocktake-service.ts");
  const { postInventoryAdjustment, parseInventoryAdjustment } = await import("../lib/inventory-adjustment-service.ts");
  const { businessToday } = await import("../lib/business-date.ts"); const day = businessToday();
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('盘点验证公司','TESTCOMPANY0000001')"), otherCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('隔离公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name) VALUES ('stocktake-owner','盘点验证员')"), displayName: "盘点验证员" }, otherActor = { id: await insert("INSERT INTO users(username,display_name) VALUES ('stocktake-other','其他验证员')"), displayName: "其他验证员" };
  await pool.query("INSERT INTO custom_field_definitions(company_id,entity_type,field_key,label,data_type) VALUES ($1,'inventory_document','note','盘点备注','text')", [companyId]);
  const warehouse = (tenant = companyId, batch = 0) => insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,$2,'盘点仓',$3)", [tenant, randomUUID(), batch]);
  const product = (tenant = companyId) => insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,$2,'验证商品','件')", [tenant, randomUUID()]);
  const w = await warehouse(), p = await product(), p2 = await product(), foreignWarehouse = await warehouse(otherCompany), foreignProduct = await product(otherCompany);
  const adjust = (warehouseId, productId, quantityDelta, unitCost = "2.5") => postInventoryAdjustment(db, companyId, actor, { companyId, action: "adjust", requestId: randomUUID(), warehouseId, productId, quantityDelta, unitCost, businessDate: day, reason: "隔离测试初始库存" });
  const call = (payload, who = actor) => mutateInventoryStocktake(db, companyId, who, { companyId, requestId: randomUUID(), reason: "隔离测试盘点核对", ...payload });
  const count = async table => Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
  const stock = async (warehouseId, productId) => (await pool.query("SELECT quantity_on_hand::text AS quantity,quantity_reserved::text AS reserved,average_cost::text AS cost,revision FROM inventory_balances WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3", [companyId, warehouseId, productId])).rows[0];
  const save = (s, values = {}) => call({ action: "save", id: s.id, revision: s.revision, documentCustomValues: { note: "完整草稿记录" }, lines: s.lines.map(l => ({ id: l.id, countedQuantity: l.bookQuantity, reason: "实盘数量核对说明", unitCost: null, zeroCostReason: "", customValues: {}, ...values[l.productId] })) });
  const approve = s => call({ action: "approve", id: s.id, revision: s.revision, businessDate: day });
  const rejected = (promise, code) => assert.rejects(promise, error => error.code === code);
  await adjust(w, p, "10"); await adjust(w, p2, "1", "0"); await adjust(w, p2, "-1");
  const createInput = { companyId, action: "create", warehouseId: w, requestId: randomUUID(), reason: "首次整仓盘点快照" };
  const first = await mutateInventoryStocktake(db, companyId, actor, createInput); assert.equal(first.stocktake.lines.length, 2); assert.equal(first.stocktake.lines[1].bookQuantity, "0.000000");
  const repeated = await Promise.all(Array.from({ length: 5 }, () => mutateInventoryStocktake(db, companyId, actor, createInput)));
  assert.ok(repeated.every(r => r.replayed && r.stocktake.id === first.stocktake.id)); assert.equal(await count("inventory_stocktakes"), 1);
  await rejected(mutateInventoryStocktake(db, companyId, otherActor, createInput), "idempotency_conflict"); await rejected(mutateInventoryStocktake(db, companyId, actor, { ...createInput, reason: "更改的请求原因" }), "idempotency_conflict");
  pass("full snapshot includes zero balances; durable actor-bound creation replay and concurrent dedupe");

  await rejected(approve(first.stocktake), "invalid_stocktake");
  const entered = await save(first.stocktake, { [p]: { countedQuantity: "12.000001" }, [p2]: { countedQuantity: "1.25", unitCost: "4" } });
  const result = await approve(entered.stocktake); assert.equal(result.stocktake.status, "approved"); assert.ok(result.stocktake.documentId);
  assert.equal((await stock(w, p)).quantity, "12.000001"); assert.equal((await stock(w, p)).cost, "2.500000"); assert.equal((await stock(w, p2)).quantity, "1.250000"); assert.equal((await stock(w, p2)).cost, "4.000000");
  const doc = (await pool.query("SELECT reference_entity_type,reference_entity_id FROM inventory_documents WHERE id=$1", [result.stocktake.documentId])).rows[0];
  assert.deepEqual(doc, { reference_entity_type: "inventory_stocktake", reference_entity_id: String(result.stocktake.id) }); assert.equal(result.stocktake.history.length, 3);
  await rejected(save(result.stocktake), "stocktake_not_draft");
  const version = await getInventoryStocktakes(db, companyId, new URLSearchParams({ id: String(first.stocktake.id), historyRevision: "1" })); assert.equal(version.versionSnapshot.snapshot.lines[0].countedQuantity, null);
  pass("explicit full counts post exact differences, preserve moving average and immutable full versions with genuine document source");

  const unchanged = await call({ action: "create", warehouseId: w }), filled = await save(unchanged.stocktake), beforeDoc = await count("inventory_documents"), beforeMove = await count("inventory_movements");
  const zero = await approve(filled.stocktake); assert.equal(zero.stocktake.documentId, null); assert.equal(await count("inventory_documents"), beforeDoc); assert.equal(await count("inventory_movements"), beforeMove);
  pass("zero-difference approval records approval and history without a fake inventory document or movement");

  for (const change of ["quantity-restored", "reserved", "new-zero-balance", "cost"]) {
    const place = await warehouse(); await adjust(place, p, "10"); const createdDraft = await call({ action: "create", warehouseId: place }), ready = await save(createdDraft.stocktake);
    if (change === "quantity-restored") { await adjust(place, p, "1"); await adjust(place, p, "-1"); }
    if (change === "reserved") await pool.query("UPDATE inventory_balances SET quantity_reserved=1 WHERE warehouse_id=$1", [place]);
    if (change === "cost") await pool.query("UPDATE inventory_balances SET average_cost=3 WHERE warehouse_id=$1", [place]);
    if (change === "new-zero-balance") await pool.query("INSERT INTO inventory_balances(company_id,warehouse_id,product_id) VALUES ($1,$2,$3)", [companyId, place, p2]);
    const requests = await count("inventory_stocktake_requests"); await rejected(approve(ready.stocktake), "stocktake_baseline_changed"); assert.equal((await getStocktake(db, companyId, ready.stocktake.id)).status, "draft"); assert.equal(await count("inventory_stocktake_requests"), requests);
  }
  pass("restored quantities, reservations, costs and newly added zero balances invalidate the whole baseline without discarding drafts");

  const reservedW = await warehouse(); await adjust(reservedW, p, "5"); await pool.query("UPDATE inventory_balances SET quantity_reserved=4 WHERE warehouse_id=$1", [reservedW]);
  const reservedDraft = await call({ action: "create", warehouseId: reservedW }), reservedReady = await save(reservedDraft.stocktake, { [p]: { countedQuantity: "3" } });
  await rejected(approve(reservedReady.stocktake), "stocktake_reserved_stock"); assert.equal((await stock(reservedW, p)).quantity, "5.000000");
  pass("physical count cannot consume reserved stock");

  const emptyW = await warehouse(), empty = await call({ action: "create", warehouseId: emptyW });
  const foundInput = { action: "save", id: empty.stocktake.id, revision: 1, documentCustomValues: {}, lines: [{ productId: p, batchNumber: "", countedQuantity: "3.125001", reason: "实盘发现未登记库存", unitCost: null }] };
  const found = await call(foundInput); await rejected(approve(found.stocktake), "invalid_stocktake");
  const costEntered = await call({ ...foundInput, revision: found.stocktake.revision, lines: [{ id: found.stocktake.lines[0].id, countedQuantity: "3.125001", reason: "实盘发现未登记库存", unitCost: "0", zeroCostReason: "已确认赠品零成本" }] });
  await approve(costEntered.stocktake); assert.equal((await stock(emptyW, p)).quantity, "3.125001");
  pass("newly discovered inventory requires explicit cost; zero cost is accepted only with evidence");

  const own = await call({ action: "create", warehouseId: w });
  await rejected(call({ action: "save", id: own.stocktake.id, revision: 1, lines: [] }), "stocktake_incomplete_baseline");
  await rejected(call({ action: "create", warehouseId: foreignWarehouse }), "stocktake_warehouse_invalid");
  await rejected(getStocktake(db, otherCompany, own.stocktake.id), "stocktake_not_found");
  await rejected(call({ action: "save", id: empty.stocktake.id, revision: 1, lines: [{ productId: foreignProduct, countedQuantity: "1" }] }), "stocktake_revision_conflict");
  const foreignDraft = await call({ action: "create", warehouseId: await warehouse() });
  await rejected(call({ action: "save", id: foreignDraft.stocktake.id, revision: 1, lines: [{ productId: foreignProduct, countedQuantity: "1" }] }), "stocktake_product_invalid");
  assert.throws(() => parseInventoryAdjustment({ companyId, action: "adjust", requestId: `stocktake:${own.stocktake.id}:revision:1`, warehouseId: w, productId: p, quantityDelta: "1", unitCost: "1", reason: "普通接口不可冒充盘点", businessDate: day }), e => e.code === "reserved_request_namespace");
  pass("baseline omission, cross-company reads and sources, stale revisions and forged normal adjustment request namespace are rejected");

  const latest = await save(own.stocktake); await assert.rejects(pool.query("UPDATE products SET unit='箱' WHERE id=$1", [p]), e => e.code === "P0055");
  await assert.rejects(pool.query("UPDATE inventory_stocktake_lines SET counted_quantity=counted_quantity+1 WHERE stocktake_id=$1", [latest.stocktake.id]), e => e.code === "23514");
  await assert.rejects(pool.query("UPDATE inventory_stocktake_lines SET custom_values='{\"tampered\":true}' WHERE stocktake_id=$1", [latest.stocktake.id]), e => e.code === "23514");
  for (const table of ["inventory_stocktake_versions", "inventory_stocktake_requests"]) { await assert.rejects(pool.query(`UPDATE ${table} SET request_id='tamper'`), e => e.code === "55000"); await assert.rejects(pool.query(`TRUNCATE ${table}`)); }
  pass("SQL-level unit protection, draft full-version auditing, immutable receipts and anti-truncate guards resist direct mutation");

  const manyW = await warehouse(); await pool.query("INSERT INTO products(company_id,code,name,unit) SELECT $1,'MANY-'||g,'批量验证','件' FROM generate_series(1,501) g", [companyId]);
  await pool.query("INSERT INTO inventory_balances(company_id,warehouse_id,product_id) SELECT $1,$2,id FROM products WHERE company_id=$1 AND code LIKE 'MANY-%'", [companyId, manyW]);
  await rejected(call({ action: "create", warehouseId: manyW }), "stocktake_warehouse_too_large");
  assert.equal(await count("settlement_bills"), 0); assert.equal(await count("settlement_payments"), 0);
  pass("warehouses over 500 balances are rejected whole; no finance or account mutations occur");

  const fiveHundredW = await warehouse();
  await pool.query("INSERT INTO inventory_balances(company_id,warehouse_id,product_id) SELECT $1,$2,id FROM products WHERE company_id=$1 AND code LIKE 'MANY-%' ORDER BY id LIMIT 500", [companyId, fiveHundredW]);
  const started = performance.now(), largeDraft = await call({ action: "create", warehouseId: fiveHundredW }), largeReady = await save(largeDraft.stocktake), largeDone = await approve(largeReady.stocktake);
  assert.equal(largeDone.stocktake.lines.length, 500); assert.equal(largeDone.stocktake.documentId, null);
  const storedVersion = (await pool.query("SELECT snapshot_json::text AS json FROM inventory_stocktake_versions WHERE stocktake_id=$1 AND revision=2", [largeDraft.stocktake.id])).rows[0].json;
  assert.ok(Buffer.byteLength(storedVersion) > 24 * 1024); assert.equal(JSON.parse(storedVersion).lines.length, 500);
  pass(`500-row full create/save/zero approval keeps complete snapshots above audit summary limit (${Math.round(performance.now() - started)} ms)`);

  const bigW = await warehouse(), bigDraft = await call({ action: "create", warehouseId: bigW });
  const bigReady = await call({ action: "save", id: bigDraft.stocktake.id, revision: 1, lines: [{ productId: p, countedQuantity: "99999999999999.000001", unitCost: "0.000001", reason: "核实超大精确库存数量" }] });
  const bigDone = await approve(bigReady.stocktake); assert.equal((await stock(bigW, p)).quantity, "99999999999999.000001"); assert.equal(bigDone.stocktake.stockCostDifference, "99999999.999999000001");
  await rejected(adjust(bigW, p, "1000000000000"), "invalid_adjustment");
  pass("stocktake supports the actual 14-integer balance range without widening the normal adjustment contract or losing 12-decimal costs");

  const freeW = await warehouse(); await adjust(freeW, p, "2", "0"); const freeDraft = await call({ action: "create", warehouseId: freeW });
  const freeReady = await save(freeDraft.stocktake, { [p]: { countedQuantity: "3" } }); await rejected(approve(freeReady.stocktake), "invalid_stocktake");
  const freeExplained = await save(freeReady.stocktake, { [p]: { countedQuantity: "3", zeroCostReason: "确认已有赠品成本为零" } }); await approve(freeExplained.stocktake);
  pass("positive book stock with zero average cost also requires explicit zero-cost evidence for gains");

  const customDraft = await call({ action: "create", warehouseId: w }), customReady = await save(customDraft.stocktake);
  await pool.query("INSERT INTO custom_field_definitions(company_id,entity_type,field_key,label,data_type,required) VALUES ($1,'inventory_document','reviewer','复核人','text',1),($1,'inventory_document_line','counter','实盘人','text',1)", [companyId]);
  const customBefore = { documents: await count("inventory_documents"), receipts: await count("inventory_stocktake_requests") };
  await assert.rejects(approve(customReady.stocktake), e => e.code === "required_custom_field_missing" && Boolean(e.fieldErrors.documentCustomValues));
  const customHeader = await call({ action: "save", id: customReady.stocktake.id, revision: 2, documentCustomValues: { reviewer: "复核甲" }, lines: customReady.stocktake.lines.map(l => ({ id: l.id, countedQuantity: l.bookQuantity })) });
  await assert.rejects(approve(customHeader.stocktake), e => e.code === "required_custom_field_missing" && Boolean(e.fieldErrors["lines.0.customValues"]));
  assert.equal(await count("inventory_documents"), customBefore.documents); assert.equal((await getStocktake(db, companyId, customDraft.stocktake.id)).status, "draft");
  await pool.query("UPDATE custom_field_definitions SET status='archived' WHERE company_id=$1 AND field_key='note'", [companyId]);
  const allCustom = await call({ action: "save", id: customHeader.stocktake.id, revision: 3, documentCustomValues: { reviewer: "复核甲" }, lines: customHeader.stocktake.lines.map(l => ({ id: l.id, countedQuantity: l.bookQuantity, customValues: { counter: "实盘乙" } })) });
  assert.equal(allCustom.stocktake.documentCustomValues.note, "完整草稿记录"); const allCustomDone = await approve(allCustom.stocktake); assert.equal(allCustomDone.stocktake.documentId, null);
  assert.equal(allCustomDone.stocktake.documentCustomValues.note, "完整草稿记录");
  const customNewDraft = await call({ action: "create", warehouseId: w });
  await rejected(call({ action: "save", id: customNewDraft.stocktake.id, revision: 1, documentCustomValues: { invented: "bad" }, lines: customNewDraft.stocktake.lines.map(l => ({ id: l.id, countedQuantity: null })) }), "unknown_custom_fields");
  await pool.query("UPDATE custom_field_definitions SET required=0 WHERE company_id=$1", [companyId]);
  pass("zero-difference approval validates every required custom field; draft values survive failures and archived definitions without accepting invented keys");

  const operator = await insert("INSERT INTO users(username,display_name) VALUES ('stocktake-operator','盘点操作员')");
  await pool.query("UPDATE users SET must_change_password=0 WHERE id=ANY($1::integer[])", [[actor.id, operator]]);
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'operator','active')", [companyId, actor.id, operator]);
  const session = async id => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')", [createHash("sha256").update(token).digest("hex"), id]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id), operatorCookie = await session(operator), { GET, POST } = await import("../app/api/inventory/stocktakes/route.ts");
  const request = (data, cookie = ownerCookie, origin = "http://127.0.0.1:3001") => new Request("http://127.0.0.1:3001/api/inventory/stocktakes", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookie }, body: typeof data === "string" ? data : JSON.stringify(data) });
  const read = (query, cookie = ownerCookie) => GET(new Request(`http://127.0.0.1:3001/api/inventory/stocktakes?${new URLSearchParams({ companyId: String(companyId), ...query })}`, { headers: { Cookie: cookie } }));
  const routeInput = { companyId, action: "create", warehouseId: w, reason: "接口盘点权限检查", requestId: randomUUID() };
  assert.equal((await POST(request(routeInput, ownerCookie, "https://untrusted.example"))).status, 403);
  const invalidJson = await POST(request("{")); assert.equal(invalidJson.status, 400); assert.equal((await invalidJson.json()).code, "invalid_json");
  const posted = await POST(request(routeInput, operatorCookie)); assert.equal(posted.status, 201, await posted.clone().text()); const routeDraft = (await posted.json()).stocktake;
  const replay = await POST(request(routeInput, operatorCookie)); assert.equal(replay.status, 200); assert.equal((await replay.json()).replayed, true);
  assert.equal((await POST(request(routeInput))).status, 409);
  assert.equal((await POST(request({ companyId, action: "approve", id: routeDraft.id, revision: 1, businessDate: day, reason: "未授权的审批尝试", requestId: randomUUID() }, operatorCookie))).status, 403);
  assert.equal((await read({ companyId: String(otherCompany) })).status, 403);
  assert.equal((await POST(request({ ...routeInput, companyId: otherCompany, requestId: randomUUID() }))).status, 403);
  assert.equal((await read({ id: String(routeDraft.id), historyRevision: "1" })).status, 200);
  assert.equal((await read({ pageSize: "101" })).status, 400); assert.equal((await read({ status: "invented" })).status, 400);
  const page1 = await read({ page: "1", pageSize: "2" }), page2 = await read({ page: "2", pageSize: "2" }); const pageA = await page1.json(), pageB = await page2.json();
  assert.equal(pageA.stocktakes.length, 2); assert.equal(pageB.stocktakes.length, 2); assert.ok(!pageA.stocktakes.some(s => pageB.stocktakes.some(t => s.id === t.id))); assert.equal(pageA.total, pageB.total);
  assert.equal((await (await read({ q: "%" })).json()).total, 0); assert.deepEqual((await (await read({ optionsOnly: "1", productQuery: "%" })).json()).options.products, []);
  const cancelledResponse = await POST(request({ companyId, action: "cancel", id: routeDraft.id, revision: 1, reason: "取消未填写的测试盘点", requestId: randomUUID() })); assert.equal(cancelledResponse.status, 200); const cancelled = (await cancelledResponse.json()).stocktake;
  assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.history.length, 2); await rejected(approve(cancelled), "stocktake_not_draft");
  pass("real authenticated API checks origin, malformed JSON, operator create/read but no approval, tenant scope, actor replay, pagination, literal search and cancellation history");
  const { mutateInventoryOpening } = await import("../lib/inventory-opening-service.ts"), openingW = await warehouse();
  const cutoffDay = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const opening = (await mutateInventoryOpening(db, companyId, actor, { companyId, action: "create", warehouseId: openingW, cutoffDate: cutoffDay, costBasis: "book_cost", reason: "已结束期初盘点边界验证", requestId: randomUUID(), lines: [{ productId: p, unit: "件", quantity: "1", unitCost: "2", sourceAmount: "2" }] })).opening;
  await mutateInventoryOpening(db, companyId, actor, { companyId, action: "approve", id: opening.id, revision: opening.revision, reason: "审核当日期初库存来源", requestId: randomUUID() });
  const cutoffDraft = await call({ action: "create", warehouseId: openingW });
  const cutoffReady = await call({ action: "save", id: cutoffDraft.stocktake.id, revision: 1, lines: cutoffDraft.stocktake.lines.map(l => ({ id: l.id, countedQuantity: l.bookQuantity })) });
  const cutoffDocuments = await count("inventory_documents"), cutoffRequests = await count("inventory_stocktake_requests");
  const cutoffResponse = await POST(request({ companyId, action: "approve", id: cutoffReady.stocktake.id, revision: 2, businessDate: cutoffDay, reason: "无差盘点仍核对截止日期", requestId: randomUUID() }));
  assert.equal(cutoffResponse.status, 400); const cutoffError = await cutoffResponse.json(); assert.equal(cutoffError.code, "invalid_stocktake"); assert.ok(cutoffError.fieldErrors.businessDate);
  assert.equal(await count("inventory_documents"), cutoffDocuments); assert.equal(await count("inventory_stocktake_requests"), cutoffRequests); assert.equal((await getStocktake(db, companyId, cutoffReady.stocktake.id)).status, "draft");
  await rejected(call({ action: "approve", id: cutoffReady.stocktake.id, revision: 2, businessDate: "2026-01-01" }), "invalid_stocktake");
  await rejected(call({ action: "approve", id: cutoffReady.stocktake.id, revision: 2, businessDate: "2099-01-01" }), "invalid_stocktake");
  const afterCutoff = await approve(cutoffReady.stocktake); assert.equal(afterCutoff.stocktake.documentId, null); assert.equal(await count("inventory_documents"), cutoffDocuments);
  pass("zero-difference count cannot be backdated onto the real opening cutoff; current-day approval succeeds without any fake posting");
  const { getInventoryDocument, resolveInventoryDocumentSources } = await import("../lib/inventory-documents-service.ts");
  assert.notEqual(result.stocktake.documentId, result.stocktake.id, "inventory document identity must not be guessed from stocktake identity");
  const sourceDocument = await getInventoryDocument(db, companyId, result.stocktake.documentId, ["inventory.read"]);
  assert.equal(sourceDocument.sourceLinks.length, 1); assert.equal(sourceDocument.sourceLinks[0].module, "inventory-stocktakes"); assert.equal(sourceDocument.sourceLinks[0].id, result.stocktake.id); assert.equal(sourceDocument.sourceLinks[0].number, result.stocktake.number);
  assert.deepEqual(await resolveInventoryDocumentSources(db, companyId, result.stocktake.documentId, []), []);
  assert.deepEqual(await resolveInventoryDocumentSources(db, otherCompany, result.stocktake.documentId, ["inventory.read"]), []);
  await assert.rejects(getInventoryDocument(db, otherCompany, result.stocktake.documentId, ["inventory.read"]), e => e.code === "inventory_document_not_found");
  const snapshotProduct = result.stocktake.lines.find(l => l.productId === p);
  await pool.query("UPDATE products SET code='CURRENT-RENAMED',name='现在商品新名称' WHERE id=$1 AND company_id=$2", [p, companyId]);
  const renamedRead = await getInventoryDocument(db, companyId, result.stocktake.documentId, ["inventory.read"]), snapshotLine = renamedRead.lines.find(l => l.productId === p);
  assert.equal(snapshotLine.productCode, snapshotProduct.productCode); assert.equal(snapshotLine.productName, snapshotProduct.productName); assert.equal(snapshotLine.unit, snapshotProduct.unit); assert.equal(snapshotLine.identitySource, "business_snapshot");
  const textOnlyId = await insert("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reason,reference_entity_type,reference_entity_id,created_by_user_id) VALUES ($1,'TEXT-ONLY-STOCKTAKE','adjustment',$2,$3,'draft','不能按文字猜关联','stocktake',$4,$5)", [companyId, day, w, String(result.stocktake.id), actor.id]);
  assert.deepEqual(await resolveInventoryDocumentSources(db, companyId, textOnlyId, ["inventory.read"]), []);
  await assert.rejects(pool.query("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reason,reference_entity_type,reference_entity_id,created_by_user_id) VALUES ($1,'FORGED-STOCKTAKE','adjustment',$2,$3,'posted','拒绝伪造真实来源','inventory_stocktake',$4,$5)", [companyId, day, w, String(result.stocktake.id), actor.id]), e => e.code === "23514");
  pass("posted inventory document navigates via genuine same-company stocktake FK, respects permissions, rejects text-only spoofing and preserves product snapshot after master rename");
  console.log(`Stocktake validation: ${checks} groups passed; isolated database only.`);
} catch (error) {
  console.error("Stocktake validation failed:", error.code, error.message, error.position ?? "", error.stack?.split("\n").slice(1, 5).join("\n")); process.exitCode = 1;
} finally {
  if (pool) await pool.end().catch(() => undefined);
  if (created) { await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [name]); await admin.query(`DROP DATABASE "${name}"`); }
  await admin.end();
}
