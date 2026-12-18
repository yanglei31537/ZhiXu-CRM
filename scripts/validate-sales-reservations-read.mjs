/** Read-contract validation in one exact disposable database. Never migrates the source DB. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-sales-reservations-read")) throw new Error("Requires --confirm-isolated-sales-reservations-read");
const source = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(source.hostname) && source.port === "55432", "Only local development PostgreSQL 55432 is allowed");
const name = `zhixu_validation_reservation_read_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_reservation_read_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: source.href, max: 1 });
let pool, created = false, checks = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("External HTTP is forbidden during isolated validation"); };
const pass = label => { checks++; console.log(`PASS ${label}`); };

try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(source.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  globalThis.__systemManagementPool = pool;
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementDatabase = db;
  const { parseSalesReservationsQuery: parse } = await import("../lib/sales-reservations-input.ts");
  const { getSalesReservations } = await import("../lib/sales-reservations-service.ts");
  const { GET } = await import("../app/api/sales-reservations/route.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSalesFulfillment, getSalesFulfillmentOrder } = await import("../lib/sales-fulfillment-service.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('预占查询隔离验证','TESTCOMPANY0000001')");
  const foreignId = await insert("INSERT INTO companies(name,tax_number) VALUES ('异公司预占查询','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('reservation-read-owner','预占查询测试人员',0)"), displayName: "预占查询测试人员" };
  const viewerId = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('reservation-read-viewer','只读成员',0)");
  const maintainerId = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('reservation-read-maintainer','运维人员',0)");
  const foreignActor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('reservation-read-foreign','异公司人员',0)"), displayName: "异公司人员" };
  await insert("INSERT INTO users(username,display_name,must_change_password,global_role) VALUES ('reservation-read-bootstrap','隔离初始化',0,'platform_admin')");
  await pool.query("INSERT INTO company_members(company_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'viewer'),($1,$4,'maintainer'),($5,$6,'owner')", [companyId, actor.id, viewerId, maintainerId, foreignId, foreignActor.id]);
  const permissions = ["orders.read", "inventory.read"];
  const input = (params = {}) => parse(new URLSearchParams({ companyId: String(companyId), ...params }));
  const query = (params = {}) => getSalesReservations(db, input(params), permissions);
  const cookie = async id => {
    const token = randomBytes(32).toString("base64url");
    await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '30 minutes')", [createHash("sha256").update(token).digest("hex"), id]);
    return `zhixu_session=${token}`;
  };
  const ownerCookie = await cookie(actor.id), viewerCookie = await cookie(viewerId), maintainerCookie = await cookie(maintainerId);
  const request = (params = {}, session = ownerCookie) => new Request(`http://localhost:3001/api/sales-reservations?${new URLSearchParams({ companyId: String(companyId), ...params })}`, { headers: { cookie: session } });
  const installed = (await pool.query("SELECT to_regclass('public.sales_stock_reservations') IS NOT NULL AS ready")).rows[0].ready;
  if (!installed) {
    await assert.rejects(query(), e => e.code === "sales_reservation_upgrade_required" && e.status === 409);
    assert.ok(process.argv.includes("--candidate-0060"), "Unregistered 0060 requires explicit --candidate-0060 in this disposable database");
    await pool.query(await readFile(new URL("../drizzle-postgres/0060_sales_stock_reservations.sql", import.meta.url), "utf8"));
    pass("old schema fails explicitly; candidate is applied only inside this exact isolated database");
  }
  const today = (await pool.query("SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS d")).rows[0].d;
  async function masters(cid, who) {
    const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'SUP','合成供应商')", [cid]);
    const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'WH','合成批次仓',1)", [cid]);
    const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'SNAP-SKU','预占时商品名','个',0)", [cid]);
    const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'CG','合成客户集团')", [cid]);
    const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CU','合成客户')", [cid, groupId]);
    const mutate = payload => mutatePurchasing(db, cid, who, { companyId: cid, requestId: randomUUID(), ...payload });
    let po = (await mutate({ action: "create", supplierId, warehouseId, orderDate: "2026-01-01", lines: [{ productId, quantity: "10000", unitPrice: "0.25", taxRate: "0" }] })).order;
    po = (await mutate({ action: "approve", id: po.id, revision: po.revision })).order;
    await mutate({ action: "receive", id: po.id, revision: po.revision, businessDate: "2026-01-02", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "10000", batchNumber: "B-READ" }] });
    const balanceId = Number((await pool.query("SELECT id FROM inventory_balances WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3 AND batch_number='B-READ'", [cid, warehouseId, productId])).rows[0].id);
    return { companyId: cid, actor: who, supplierId, warehouseId, productId, groupId, customerId, balanceId };
  }
  const local = await masters(companyId, actor), foreign = await masters(foreignId, foreignActor);
  async function makeOrder(scope, quantity = "100", number = `READ-${randomUUID()}`) {
    const orderId = await insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status) VALUES ($1,$2,$3,$4,'2026-01-01',100,0,100,0,'stored')", [scope.companyId, number, scope.groupId, scope.customerId]);
    const itemId = await insert("INSERT INTO order_items(company_id,order_id,product_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,$3,1,'SALE-SKU','原成交名称',$4,'个',1,100,0,100,0)", [scope.companyId, orderId, scope.productId, quantity]);
    return { scope, id: orderId, itemId };
  }
  async function mutateOrder(order, action, extra) {
    const latest = await getSalesFulfillmentOrder(db, order.scope.companyId, order.id);
    return mutateSalesFulfillment(db, order.scope.companyId, order.scope.actor, { companyId: order.scope.companyId, action, id: order.id, revision: latest.revision, requestId: randomUUID(), ...extra });
  }
  async function reserve(order, quantity, reason = "按客户交期确认预占") {
    const result = await mutateOrder(order, "reserve_stock", { warehouseId: order.scope.warehouseId, reason, lines: [{ orderItemId: order.itemId, quantity, batchNumber: "B-READ" }] });
    assert.equal(result.replayed, false); assert.equal(result.reservations.length, 1);
    return { id: result.reservations[0].id, order, quantity };
  }
  const release = (reservation, quantity) => mutateOrder(reservation.order, "release_stock", { reason: "核对后释放不再需要的预占", lines: [{ reservationId: reservation.id, quantity }] });
  const ship = (reservation, quantity) => mutateOrder(reservation.order, "ship", { warehouseId: reservation.order.scope.warehouseId, businessDate: today, lines: [{ orderItemId: reservation.order.itemId, quantity, batchNumber: "B-READ" }] });
  const header = id => query({ id: String(id) });
  const events = (id, extra = {}) => query({ id: String(id), section: "events", ...extra });
  const active = await reserve(await makeOrder(local), "10", "唯一字面搜索 A%_\\B");
  const partial = await reserve(await makeOrder(local), "10"); await release(partial, "2"); const partialShip = await ship(partial, "3");
  const released = await reserve(await makeOrder(local), "10"); await release(released, "10");
  const consumed = await reserve(await makeOrder(local), "10"); const consumedShip = await ship(consumed, "10");
  const closed = await reserve(await makeOrder(local), "10"); await release(closed, "4"); await ship(closed, "6");
  const paged = await reserve(await makeOrder(local), "30");
  for (let i = 0; i < 25; i++) await release(paged, "1");
  const micro = await reserve(await makeOrder(local), "0.000002"); await release(micro, "0.000001");
  const pageIds = [];
  for (let i = 1; i <= 25; i++) pageIds.push((await reserve(await makeOrder(local, "100", `PAGE-${String(i).padStart(2, "0")}`), "1")).id);
  const foreignReservation = await reserve(await makeOrder(foreign), "1");
  pass("fixtures use actual purchasing, reservation, release and sales shipment services, never forged reservation events");

  const fingerprints = async () => {
    const output = {};
    for (const table of ["orders", "order_items", "sales_stock_reservations", "sales_stock_reservation_events", "sales_fulfillment_requests", "sales_shipments", "sales_shipment_lines", "inventory_balances", "inventory_documents", "inventory_document_lines", "inventory_movements", "purchase_orders", "purchase_order_lines", "purchase_receipts", "purchase_receipt_lines", "purchase_requests", "inventory_returns", "inventory_return_lines", "inventory_return_requests", "settlement_bills", "settlement_payments", "settlement_return_credits", "settlement_credit_allocations", "cash_accounts", "invoice_requests"]) {
      output[table] = (await pool.query(`SELECT md5(COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.id)::text,'[]')) AS fingerprint FROM ${table} t`)).rows[0].fingerprint;
    }
    return output;
  };
  const beforeReads = await fingerprints();
  let result = await query(); assert.equal(result.total, 32); assert.equal(result.rows.length, 20);
  assert.ok(result.rows.every(row => row.id !== foreignReservation.id));
  assert.equal(result.snapshotBasis, "current_reservation_events");
  assert.equal(result.referenceDataBasis, "reservation_product_snapshot_and_current_references");
  pass("company list includes all original reservation facts, not foreign data or current stock balance guesses");
  for (const [reservation, state, remaining] of [[active, "active", "10.000000"], [partial, "partial", "5.000000"], [released, "released", "0.000000"], [consumed, "consumed", "0.000000"], [closed, "closed", "0.000000"]]) {
    const record = (await header(reservation.id)).reservation;
    assert.equal(record.status, state); assert.equal(record.remainingQuantity, remaining);
    const filtered = await query({ status: state, pageSize: "100" });
    assert.ok(filtered.rows.some(row => row.id === reservation.id)); assert.ok(filtered.rows.every(row => row.status === state));
  }
  assert.equal((await query({ status: "active" })).total, 26);
  assert.equal((await query({ status: "partial" })).total, 3);
  pass("five states are mutually exclusive and derived from full released and consumed facts before filtering");
  const p1 = await query({ q: "PAGE-", page: "1" }), p2 = await query({ q: "PAGE-", page: "2" });
  assert.equal(p1.total, 25); assert.equal(p2.rows.length, 5);
  assert.deepEqual([...p1.rows, ...p2.rows].map(row => row.id), pageIds.toReversed());
  await assert.rejects(query({ q: "PAGE-", page: "3" }), e => e.code === "sales_reservations_page_out_of_range");
  assert.equal((await query({ q: "not-present" })).total, 0);
  pass("creation-time and ID descending pagination retains every record without repeats or silent page clamping");
  for (const q of ["%", "_", "\\", "A%_\\B"]) {
    const filtered = await query({ q }); assert.equal(filtered.total, 1); assert.equal(filtered.rows[0].id, active.id);
  }
  for (const filters of [{ orderId: String(active.order.id) }, { orderItemId: String(active.order.itemId) }]) assert.equal((await query(filters)).total, 1);
  assert.equal((await query({ warehouseId: String(local.warehouseId), productId: String(local.productId), status: "released" })).total, 1);
  pass("literal percent underscore slash search and exact order/line/warehouse/product filters match the actual scope");
  const pageOne = await events(paged.id), pageTwo = await events(paged.id, { page: "2" });
  assert.equal(pageOne.total, 25); assert.equal(pageOne.events.length, 20); assert.equal(pageTwo.events.length, 5);
  assert.equal(pageOne.events[19].releasedQuantityAfter, "20.000000");
  assert.equal(pageTwo.events[0].releasedQuantityAfter, "21.000000"); assert.equal(pageTwo.events[0].remainingQuantityAfter, "9.000000");
  assert.equal(pageTwo.events[4].remainingQuantityAfter, "5.000000");
  assert.equal(pageOne.lastEventId, pageTwo.lastEventId); assert.equal(pageTwo.lastEventId, (await header(paged.id)).reservation.lastEventId);
  assert.ok(pageTwo.events.every(event => event.shipmentId === null && event.inventoryDocumentId === null));
  await assert.rejects(events(paged.id, { page: "3" }), e => e.status === 400);
  const noEvents = await events(active.id); assert.deepEqual(noEvents.events, []); assert.equal(noEvents.total, 0); assert.equal(noEvents.lastEventId, null);
  pass("event page two continues full-history running quantities and carries the same lastEventId as its header");
  const sourceEvent = (await events(partial.id)).events.find(event => event.eventType === "consume");
  assert.equal(sourceEvent.quantity, "3.000000"); assert.equal(sourceEvent.shipmentId, partialShip.shipment.id);
  assert.equal(sourceEvent.inventoryDocumentId, partialShip.shipment.inventoryDocumentId);
  const realSource = (await pool.query("SELECT l.id,l.inventory_document_line_id,m.id AS movement_id FROM sales_shipment_lines l JOIN inventory_movements m ON m.company_id=l.company_id AND m.document_id=l.inventory_document_id AND m.document_line_id=l.inventory_document_line_id WHERE l.company_id=$1 AND l.shipment_id=$2", [companyId, partialShip.shipment.id])).rows[0];
  assert.equal(sourceEvent.shipmentLineId, realSource.id); assert.equal(sourceEvent.inventoryDocumentLineId, realSource.inventory_document_line_id); assert.equal(sourceEvent.movementId, realSource.movement_id);
  assert.equal(sourceEvent.shipmentBusinessDate, today); assert.equal(sourceEvent.remainingQuantityAfter, "5.000000");
  assert.equal((await header(micro.id)).reservation.remainingQuantity, "0.000001");
  pass("consumption points to exact same-company shipment line, stock document and movement; micro quantities remain exact strings");
  const restrictedKeys = /^(?:amount|amountIncludingTax|amountExcludingTax|taxAmount|unitCost|averageCost|balance|paymentAmount)$/;
  const noFinancial = value => { if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) { assert.equal(restrictedKeys.test(key), false, `unexpected financial key: ${key}`); noFinancial(item); } };
  noFinancial(await query({ pageSize: "100" })); noFinancial(await header(consumed.id)); noFinancial(await events(consumed.id));
  pass("query exposes no invoice, payment, selling amount or inventory-cost fields");
  for (const filters of [{ id: String(foreignReservation.id) }, { id: String(foreignReservation.id), section: "events" }, { orderId: String(foreignReservation.order.id) }, { orderItemId: String(foreignReservation.order.itemId) }, { warehouseId: String(foreign.warehouseId) }, { productId: String(foreign.productId) }]) {
    assert.equal((await GET(request(filters))).status, 404);
  }
  assert.equal((await GET(request({}, viewerCookie))).status, 200); assert.equal((await GET(request({}, maintainerCookie))).status, 403);
  assert.equal((await GET(request({}, ""))).status, 401); assert.equal((await GET(request({ companyId: String(foreignId) }))).status, 403);
  for (const values of [{ productId: "2147483648" }, { status: "cancelled" }, { section: "events" }, { id: String(active.id), page: "1" }, { unknown: "1" }, { q: "\n" }]) assert.equal((await GET(request(values))).status, 400);
  const response = await GET(request({ id: String(active.id) })); assert.equal(response.status, 200); assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal((await response.json()).reservation.id, active.id);
  await assert.rejects(getSalesReservations(db, input(), ["orders.read"]), e => e.status === 403);
  await assert.rejects(getSalesReservations(db, input(), ["inventory.read"]), e => e.status === 403);
  assert.deepEqual(await fingerprints(), beforeReads);
  pass("real HTTP enforces both read permissions, all tenant/source boundaries and no-store; 25 business-table fingerprints are unchanged");

  await pool.query("UPDATE products SET code='CURRENT-SKU',name='当前改名商品',status='archived' WHERE company_id=$1 AND id=$2", [companyId, local.productId]);
  await pool.query("UPDATE warehouses SET name='当前已停用仓',status='archived' WHERE company_id=$1 AND id=$2", [companyId, local.warehouseId]);
  const renamed = (await header(active.id)).reservation;
  assert.equal(renamed.productCode, "SNAP-SKU"); assert.equal(renamed.productName, "预占时商品名");
  assert.equal(renamed.currentProductName, "当前改名商品"); assert.equal(renamed.currentProductStatus, "archived"); assert.equal(renamed.warehouseStatus, "archived");
  assert.equal((await query({ q: "预占时商品名", pageSize: "100" })).total, 32); assert.equal((await query({ q: "当前改名商品", pageSize: "100" })).total, 32);
  await pool.query("UPDATE products SET status='active' WHERE company_id=$1 AND id=$2", [companyId, local.productId]);
  await pool.query("UPDATE warehouses SET status='active' WHERE company_id=$1 AND id=$2", [companyId, local.warehouseId]);
  pass("stopped or renamed current master records never replace or hide original reservation product snapshots");
  const { postInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const consumedBeforeReturn = await header(consumed.id), consumedEventsBeforeReturn = await events(consumed.id);
  const returnLine = (await pool.query("SELECT id FROM sales_shipment_lines WHERE company_id=$1 AND shipment_id=$2", [companyId, consumedShip.shipment.id])).rows[0].id;
  await postInventoryReturn(db, companyId, actor, { companyId, action: "post", requestId: randomUUID(), sourceType: "sales_shipment", sourceId: consumedShip.shipment.id, businessDate: today, reason: "核对实际退货不重新开放预占", lines: [{ sourceLineId: returnLine, quantity: "1" }] }, applyReturnCredit);
  assert.deepEqual(await header(consumed.id), consumedBeforeReturn); assert.deepEqual(await events(consumed.id), consumedEventsBeforeReturn);
  pass("a real sales return and credit do not reopen or relabel previously consumed reservation facts");

  function interleaveBeforeRows(match, callback) {
    let once = false;
    return { transaction: work => db.transaction(tx => work(new Proxy(tx, { get(target, property) {
      if (property !== "prepare") { const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value; }
      return sql => {
        const statement = target.prepare(sql); if (!match(sql)) return statement;
        const wrap = current => new Proxy(current, { get(prepared, method) {
          if (method === "bind") return (...values) => wrap(prepared.bind(...values));
          if (method === "all") return async (...args) => { if (!once) { once = true; await callback(); } return prepared.all(...args); };
          const value = Reflect.get(prepared, method); return typeof value === "function" ? value.bind(prepared) : value;
        } });
        return wrap(statement);
      };
    } }))) };
  }
  const beforeConcurrent = await query({ status: "active", pageSize: "100" });
  const concurrentOrder = await makeOrder(local);
  let newReservation;
  const simultaneous = interleaveBeforeRows(sql => sql.includes("ORDER BY filtered.created_at DESC"), async () => { newReservation = await reserve(concurrentOrder, "1"); });
  const stableList = await getSalesReservations(simultaneous, input({ status: "active", pageSize: "100" }), permissions);
  assert.deepEqual(stableList, beforeConcurrent); assert.ok(newReservation); assert.equal((await query({ status: "active", pageSize: "100" })).total, beforeConcurrent.total + 1);
  pass("list count and page share one repeatable-read snapshot during a concurrent real reservation commit");
  const beforeEventRace = await events(active.id);
  const eventRace = interleaveBeforeRows(sql => sql.includes("WITH all_events AS MATERIALIZED"), () => release(active, "1"));
  const stableEvents = await getSalesReservations(eventRace, input({ id: String(active.id), section: "events" }), permissions);
  assert.deepEqual(stableEvents, beforeEventRace);
  const afterEventRace = await events(active.id); assert.equal(afterEventRace.total, 1); assert.ok(afterEventRace.lastEventId > (stableEvents.lastEventId ?? 0));
  assert.equal(afterEventRace.lastEventId, (await header(active.id)).reservation.lastEventId);
  pass("header event count, lastEventId and page remain consistent despite a release between header and event reads");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false }));
} finally {
  globalThis.fetch = originalFetch;
  if (pool) await pool.end();
  delete globalThis.__systemManagementPool; delete globalThis.__systemManagementDatabase;
  if (created) {
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [name]);
    await admin.query(`DROP DATABASE "${name}"`);
    console.log("Removed exact isolated sales-reservation read validation database");
  }
  await admin.end();
}
