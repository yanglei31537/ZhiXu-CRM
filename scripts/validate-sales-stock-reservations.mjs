/** Candidate 0060: exact disposable local database only; never migrate the source database. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-sales-stock-reservations")) throw new Error("Requires --confirm-isolated-sales-stock-reservations");
const original = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1"].includes(original.hostname) && original.port === "55432", "Only local development PostgreSQL is allowed");
const name = `zhixu_validation_reserve_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_reserve_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
const sql = await readFile(new URL("../drizzle-postgres/0060_sales_stock_reservations.sql", import.meta.url), "utf8");
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex"); process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false";
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  pool.on("error", error => { if (error.code !== "57P01") console.error(`Validation pool error: ${error.code ?? "unknown"}`); });
  globalThis.__systemManagementPool = pool;
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSalesFulfillment, getSalesFulfillment } = await import("../lib/sales-fulfillment-service.ts");
  const { postInventoryAdjustment } = await import("../lib/inventory-adjustment-service.ts");
  const insert = async (query, values = [], client = pool) => Number((await client.query(`${query} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('库存预占验证','TESTCOMPANY0000007')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('异公司预占验证','TESTCOMPANY0000008')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('reserve-owner','预占验证管理员',0)"), displayName: "预占验证管理员" };
  const secondActor = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('reserve-other','另一操作人',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active'),($1,$3,'admin','active')", [companyId, actor.id, secondActor]);
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S','供应商')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'W','现货仓',1)", [companyId]);
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'G','客户集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C','采购主体')", [companyId, groupId]);
  const day = (await pool.query("SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS d")).rows[0].d;
  const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'SKU','原料产品','件',0)", [companyId]);
  let po = (await mutatePurchasing(db, companyId, actor, { companyId, action: "create", requestId: randomUUID(), supplierId, warehouseId, orderDate: "2026-01-01", lines: [{ productId, quantity: "1000", unitPrice: "2.345678", taxRate: "0" }] })).order;
  po = (await mutatePurchasing(db, companyId, actor, { companyId, action: "approve", requestId: randomUUID(), id: po.id, revision: po.revision })).order;
  await mutatePurchasing(db, companyId, actor, { companyId, action: "receive", requestId: randomUUID(), id: po.id, revision: po.revision, businessDate: "2026-01-02", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "1000", batchNumber: "B-1" }] });
  const balanceId = Number((await pool.query("SELECT id FROM inventory_balances WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3 AND batch_number='B-1'", [companyId, warehouseId, productId])).rows[0].id);
  const makeOrder = async (qty = "100", company = companyId) => {
    const id = await insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status) VALUES ($1,$2,$3,$4,'2026-01-01',1000,0,1000,0,'stored')", [company, randomUUID(), groupId, customerId]);
    const itemId = await insert("INSERT INTO order_items(company_id,order_id,product_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,$3,1,'OLD-SKU','原始成交产品',$4,'件',10,1000,0,1000,0)", [company, id, productId, qty]);
    return { id, itemId };
  };
  const transaction = async callback => {
    const c = await pool.connect();
    try { await c.query("BEGIN"); const result = await callback(c); await c.query("COMMIT"); return result; }
    catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
  };
  const lock = async c => { await c.query("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),$1)", [companyId]); };
  const request = async (c, key, action, order, options = {}) => {
    const rev = (await c.query("SELECT revision FROM orders WHERE id=$1 AND company_id=$2", [order.id, companyId])).rows[0].revision;
    const response = { order: { id: order.id, revision: rev }, ...options.response };
    return insert("INSERT INTO sales_fulfillment_requests(company_id,request_id,request_hash,action,actor_user_id,order_id,response_json) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)", [companyId, key, "a".repeat(64), action, options.actorId ?? actor.id, order.id, JSON.stringify(response)], c);
  };
  const reserveInside = async (c, order, qty = "10", options = {}) => {
    await lock(c); await c.query("SELECT id FROM orders WHERE company_id=$1 AND id=$2 FOR UPDATE", [companyId, order.id]);
    const key = options.key ?? randomUUID();
    const update = () => c.query("UPDATE inventory_balances SET quantity_reserved=quantity_reserved+$1::numeric,revision=revision+1 WHERE id=$2", [qty, balanceId]);
    if (options.cacheFirst) await update();
    const id = await insert(`INSERT INTO sales_stock_reservations(company_id,order_id,order_item_id,balance_id,warehouse_id,product_id,batch_number,quantity,unit,product_code,product_name,reason,actor_user_id,request_id)
      VALUES ($1,$2,$3,$4,$5,$6,'B-1',$7,'件','SKU','原料产品','人工核对预占',$8,$9)`, [companyId, order.id, options.itemId ?? order.itemId, balanceId, warehouseId, productId, qty, options.actorId ?? actor.id, key], c);
    if (!options.cacheFirst && !options.noCache) await update();
    await c.query("UPDATE orders SET revision=revision+1 WHERE id=$1", [order.id]);
    if (!options.noReceipt) await request(c, key, "reserve_stock", order, options.receipt ?? {});
    return { id, key, order, quantity: qty };
  };
  const reserve = (o, qty, opts) => transaction(c => reserveInside(c, o, qty, opts));
  const releaseInside = async (c, r, qty = r.quantity, options = {}) => {
    await lock(c); const key = options.key ?? randomUUID();
    await c.query("UPDATE inventory_balances SET quantity_reserved=quantity_reserved-$1::numeric,revision=revision+1 WHERE id=$2", [qty, balanceId]);
    const id = await insert("INSERT INTO sales_stock_reservation_events(company_id,reservation_id,event_type,quantity,reason,actor_user_id,request_id) VALUES ($1,$2,'release',$3,'人工核对释放',$4,$5)", [companyId, r.id, qty, options.actorId ?? actor.id, key], c);
    await c.query("UPDATE orders SET revision=revision+1 WHERE id=$1", [r.order.id]);
    await request(c, key, "release_stock", r.order, options.receipt ?? {});
    return { id, key };
  };
  const release = (r, qty, opts) => transaction(c => releaseInside(c, r, qty, opts));
  const shipInside = async (c, r, qty = "4", options = {}) => {
    await lock(c); const key = randomUUID(), amount = options.consume ?? qty;
    await c.query("UPDATE inventory_balances SET quantity_on_hand=quantity_on_hand-$1::numeric,quantity_reserved=quantity_reserved-$2::numeric,revision=revision+1 WHERE id=$3", [qty, amount, balanceId]);
    const docId = await insert("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reference_entity_type,reference_entity_id,reason,created_by_user_id,approved_by_user_id,approved_at) VALUES ($1,$2,'sales_issue',$3,$4,'posted','order',$5,'真实销售出库',$6,$6,now())", [companyId, randomUUID(), day, warehouseId, String(r.order.id), actor.id], c);
    const shipmentId = await insert("INSERT INTO sales_shipments(company_id,order_id,inventory_document_id,warehouse_id,business_date,created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6)", [companyId, r.order.id, docId, warehouseId, day, actor.id], c);
    const docLineId = await insert("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES ($1,$2,$3,1,$4,$5,'B-1')", [companyId, docId, productId, qty, options.documentCost ?? "2.345678"], c);
    const lineId = await insert("INSERT INTO sales_shipment_lines(company_id,shipment_id,order_id,order_item_id,inventory_document_id,inventory_document_line_id,product_id,quantity,unit_cost,batch_number) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,2.345678,'B-1')", [companyId, shipmentId, r.order.id, r.order.itemId, docId, docLineId, productId, qty], c);
    const movementId = await insert("INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id) VALUES ($1,$2,$3,$4,$5,'sales_out',$6,-$7::numeric,$9,'B-1',$8)", [companyId, docId, docLineId, warehouseId, productId, day, qty, actor.id, options.movementCost ?? "2.345678"], c);
    if (options.beforeEvent) await options.beforeEvent(c, { docId, docLineId, movementId });
    const eventId = await insert("INSERT INTO sales_stock_reservation_events(company_id,reservation_id,event_type,quantity,shipment_line_id,reason,actor_user_id,request_id) VALUES ($1,$2,'consume',$3,$4,'真实发货消耗预占',$5,$6)", [companyId, r.id, amount, options.lineId ?? lineId, actor.id, key], c);
    await c.query("UPDATE orders SET revision=revision+1 WHERE id=$1", [r.order.id]);
    await request(c, key, "ship", r.order, { response: { shipment: { id: shipmentId, inventoryDocumentId: docId } } });
    if (options.after) await options.after(c, { docId, docLineId, movementId });
    return { docId, docLineId, movementId, shipmentId, lineId, eventId, key };
  };
  const ship = (r, qty, opts) => transaction(c => shipInside(c, r, qty, opts));
  const rejected = async (label, callback, codes = ["23514", "23503", "23505", "55000", "P0060"]) => {
    await assert.rejects(callback, error => codes.includes(error.code)); pass(label);
  };
  const rejectSql = (label, query, values = []) => rejected(label, () => transaction(async c => { await c.query(query, values); await c.query("SET CONSTRAINTS ALL IMMEDIATE"); }));
  const stock = async () => (await pool.query("SELECT quantity_on_hand::text AS qty,quantity_reserved::text AS reserved,average_cost::text AS cost,revision FROM inventory_balances WHERE id=$1", [balanceId])).rows[0];

  // The candidate must reject legacy quantities and busy tables without leaving even a partial schema.
  const installed = (await pool.query("SELECT to_regclass('sales_stock_reservations') IS NOT NULL AS yes")).rows[0].yes;
  if (!installed) {
    const preUpgrade = await makeOrder("1");
    await rejected("new reservation action fails with readable upgrade message on old schema", () => mutateSalesFulfillment(db, companyId, actor, { companyId, action: "reserve_stock", requestId: randomUUID(), id: preUpgrade.id, revision: 1, warehouseId, reason: "尚未应用升级验证", lines: [{ orderItemId: preUpgrade.itemId, quantity: "1", batchNumber: "B-1" }] }), ["migration_not_ready"]);
    await pool.query("UPDATE inventory_balances SET quantity_reserved=1 WHERE id=$1", [balanceId]);
    await rejected("legacy nonzero reserved is not silently assigned or cleared", () => pool.query(sql), ["P0060"]);
    assert.equal((await pool.query("SELECT to_regclass('sales_stock_reservations') IS NULL AS clean")).rows[0].clean, true);
    assert.equal((await stock()).reserved, "1.000000");
    await pool.query("UPDATE inventory_balances SET quantity_reserved=0 WHERE id=$1", [balanceId]);
    const busy = await pool.connect();
    try {
      await busy.query("BEGIN"); await busy.query("LOCK TABLE inventory_balances IN ROW EXCLUSIVE MODE");
      await rejected("busy schema upgrade fails atomically without waiting on a writer", () => pool.query(sql), ["P0060"]);
    } finally { await busy.query("ROLLBACK"); busy.release(); }
    const baseline = await stock(); await pool.query(sql); assert.deepEqual(await stock(), baseline);
    pass("candidate preserves existing physical stock quantities costs and revision");
  }
  const order = await makeOrder(); const r = await reserve(order, "10.125000");
  assert.equal((await stock()).reserved, "10.125000");
  const r2 = await reserve(order, "0.000001", { cacheFirst: true });
  assert.equal((await stock()).reserved, "10.125001");
  pass("reservation accepts facts-first and cache-first transaction sequences at six decimals");
  await release(r2); await release(r, "1.125000");
  assert.equal((await stock()).reserved, "9.000000");
  pass("partial release retains facts and updates the exact cache without changing physical stock or cost");
  await rejected("missing cache write rolls back reservation and request", () => reserve(order, "1", { noCache: true }));
  await rejected("missing durable receipt rolls back all reservation changes", () => reserve(order, "1", { noReceipt: true }));
  await rejected("receipt actor cannot impersonate original allocation actor", () => reserve(order, "1", { receipt: { actorId: secondActor } }));
  await rejected("receipt cannot omit its order identity", () => reserve(order, "1", { receipt: { response: { order: {} } } }));
  await rejected("receipt cannot invent a future source revision", () => reserve(order, "1", { receipt: { response: { order: { id: order.id, revision: 999 } } } }));
  await rejected("same request key cannot create another reservation", () => reserve(order, "1", { key: r.key }));
  await rejected("original order remaining quantity caps all warehouse reservations", () => reserve(order, "95"));
  const large = await makeOrder("2000"); await rejected("physical on-hand caps reservation despite source order capacity", () => reserve(large, "1001"));
  await rejected("over-release is blocked even if another order has reserved stock", () => release(r, "10"));
  await rejectSql("raw cached reserved modification without source facts is rejected", "UPDATE inventory_balances SET quantity_reserved=quantity_reserved+1,revision=revision+1 WHERE id=$1", [balanceId]);
  await rejectSql("cache mutation must advance its balance revision", "UPDATE inventory_balances SET quantity_reserved=quantity_reserved+1 WHERE id=$1", [balanceId]);
  await rejectSql("negative physical stock cannot consume active reservations", "UPDATE inventory_balances SET quantity_on_hand=-1,revision=revision+1 WHERE id=$1", [balanceId]);
  await rejectSql("source order cannot be cancelled while reserved", "UPDATE orders SET status='cancelled',revision=revision+1 WHERE id=$1", [order.id]);
  await rejectSql("source order item quantity cannot be silently corrected while reserved", "UPDATE order_items SET quantity=101 WHERE id=$1", [order.itemId]);
  await rejectSql("source order item cannot be deleted and replaced", "DELETE FROM order_items WHERE id=$1", [order.itemId]);
  await rejectSql("source product unit is permanently traceable", "UPDATE products SET unit='箱' WHERE id=$1", [productId]);
  await rejectSql("warehouse batch identity remains traceable", "UPDATE warehouses SET batch_managed=0 WHERE id=$1", [warehouseId]);
  await rejectSql("reservation source cannot be moved across company", "UPDATE sales_stock_reservations SET company_id=$1 WHERE id=$2", [foreignCompany, r.id]);
  await rejectSql("reservation original facts cannot be deleted", "DELETE FROM sales_stock_reservations WHERE id=$1", [r.id]);
  await rejectSql("release events cannot be edited", "UPDATE sales_stock_reservation_events SET quantity=0.5 WHERE reservation_id=$1", [r2.id]);
  await rejectSql("release events cannot be truncated", "TRUNCATE sales_stock_reservation_events");
  await rejected("consume quantity cannot exceed the real shipment quantity", () => ship(r, "1", { consume: "2" }));
  await rejected("consumed shipment document cost must equal its real shipment cost", () => ship(r, "1", { documentCost: "9" }));
  await rejected("consumed shipment movement cost must equal its real shipment cost", () => ship(r, "1", { movementCost: "9" }));
  await rejected("a generic reversal inserted before consumption cannot masquerade as genuine delivery", () => ship(r, "1", { beforeEvent: async (c, x) => {
    const did = await insert("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reason,created_by_user_id) VALUES ($1,$2,'adjustment',$3,$4,'posted','来源反向绕过验证',$5)", [companyId, randomUUID(), day, warehouseId, actor.id], c);
    const lid = await insert("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES ($1,$2,$3,1,1,2.345678,'B-1')", [companyId, did, productId], c);
    await c.query("INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id,reversal_of_id) VALUES ($1,$2,$3,$4,$5,'reversal',$6,1,2.345678,'B-1',$7,$8)", [companyId, did, lid, warehouseId, productId, day, actor.id, x.movementId]);
  } }));
  const posted = await ship(r, "4");
  assert.equal((await stock()).qty, "996.000000"); assert.equal((await stock()).reserved, "5.000000"); assert.equal((await stock()).cost, "2.345678");
  pass("real shipment consumes own reservation while retaining actual original-cost stock movement");
  for (const [label, table, id] of [["shipment header", "sales_shipments", posted.shipmentId], ["shipment line", "sales_shipment_lines", posted.lineId], ["stock header", "inventory_documents", posted.docId], ["stock line", "inventory_document_lines", posted.docLineId], ["stock movement", "inventory_movements", posted.movementId]]) {
    await rejectSql(`consumed ${label} cannot be deleted`, `DELETE FROM ${table} WHERE id=$1`, [id]);
  }
  await rejectSql("consumed stock quantity cannot be altered", "UPDATE inventory_movements SET quantity_delta=-5 WHERE id=$1", [posted.movementId]);
  await rejectSql("cannot append to a previously consumed shipment", "INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES ($1,$2,$3,2,1,2.345678,'B-1')", [companyId, posted.docId, productId]);
  await rejected("SET CONSTRAINTS IMMEDIATE cannot permit a later duplicate movement", () => ship(r, "1", { after: async (c, x) => {
    await c.query("SET CONSTRAINTS ALL IMMEDIATE");
    await c.query("INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id) SELECT company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id FROM inventory_movements WHERE id=$1", [x.movementId]);
  } }));
  await rejected("old shipment line cannot be reused by a new consume request", () => ship(r, "1", { lineId: posted.lineId }));
  await release(r, "5");
  assert.equal((await stock()).reserved, "0.000000");
  await pool.query("UPDATE order_items SET quantity=101 WHERE id=$1", [order.itemId]);
  pass("fully consumed or released reservations retain original history while allowing quantity correction");
  await rejectSql("even released source line cannot be reassigned to another order", "UPDATE order_items SET order_id=$1 WHERE id=$2", [large.id, order.itemId]);
  const cancelled = await makeOrder("2"), rc = await reserve(cancelled, "2");
  await transaction(async c => { await releaseInside(c, rc); await c.query("UPDATE orders SET status='cancelled',revision=revision+1 WHERE id=$1", [cancelled.id]); });
  pass("explicit complete release then cancellation is possible within one atomic transaction");
  const negProduct = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'NEG','允许负数的原商品','件',0)", [companyId]);
  const negId = await insert("INSERT INTO inventory_balances(company_id,warehouse_id,product_id,batch_number,quantity_on_hand,quantity_reserved,average_cost) VALUES ($1,$2,$3,'NEG',-2,0,0)", [companyId, warehouseId, negProduct]);
  await pool.query("UPDATE inventory_balances SET quantity_on_hand=-3,revision=revision+1 WHERE id=$1", [negId]);
  pass("existing legitimate negative-stock balance remains possible when unreserved");
  // Existing services retain ordinary behavior and cannot spend another order's reservation.
  const protectedOrder = await makeOrder("995"), protectedReservation = await reserve(protectedOrder, "995");
  const otherOrder = await makeOrder("2");
  await rejected("old sales shipment still cannot steal another order's reserved stock", () => mutateSalesFulfillment(db, companyId, actor, { companyId, action: "ship", id: otherOrder.id, revision: 1, requestId: randomUUID(), warehouseId, businessDate: day, lines: [{ orderItemId: otherOrder.itemId, quantity: "2", batchNumber: "B-1" }] }), ["insufficient_available_stock"]);
  await rejected("manual stock loss cannot reduce on-hand below valid reservations", () => postInventoryAdjustment(db, companyId, actor, { companyId, action: "adjust", requestId: randomUUID(), warehouseId, businessDate: day, reason: "验证预占库存不被盘亏", lines: [{ productId, batchNumber: "B-1", quantityDelta: "-2", unitCost: "0" }] }), ["inventory_reserved_stock"]);
  await release(protectedReservation);
  const actual = await mutateSalesFulfillment(db, companyId, actor, { companyId, action: "ship", id: otherOrder.id, revision: 1, requestId: randomUUID(), warehouseId, businessDate: day, lines: [{ orderItemId: otherOrder.itemId, quantity: "2", batchNumber: "B-1" }] });
  assert.ok(actual.shipment.id > 0); pass("ordinary no-reservation sales posting remains compatible with the candidate");
  // Real advisory lock serialization: second reservation cannot observe a stale free balance.
  const raceA = await makeOrder("994"), raceB = await makeOrder("994"), writer = await pool.connect();
  try {
    await writer.query("BEGIN"); const first = await reserveInside(writer, raceA, "994");
    let settled = false; const waiting = reserve(raceB, "1").finally(() => { settled = true; });
    await pause(100); assert.equal(settled, false); await writer.query("COMMIT");
    await rejected("concurrent competitor waits then rejects over-reservation without partial state", () => waiting);
    await release(first);
  } finally { await writer.query("ROLLBACK"); writer.release(); }
  // Exercise actual business services, not only the database contract above.
  const real = await makeOrder("20"), realBefore = await stock();
  const reservePayload = { companyId, action: "reserve_stock", requestId: randomUUID(), id: real.id, revision: 1, warehouseId, reason: "客户已确认预留现货", lines: [{ orderItemId: real.itemId, quantity: "10.125000", batchNumber: "B-1" }] };
  const reservedResult = await mutateSalesFulfillment(db, companyId, actor, reservePayload);
  assert.equal(reservedResult.order.revision, 2); assert.equal(reservedResult.order.reservedQuantity, "10.125");
  assert.equal(reservedResult.reservations[0].quantity, "10.125000");
  assert.equal((await stock()).qty, realBefore.qty); assert.equal((await stock()).cost, realBefore.cost);
  const readDetail = await getSalesFulfillment(db, companyId, new URLSearchParams({ id: String(real.id) }));
  assert.deepEqual(readDetail.stock.find(s => s.batchNumber === "B-1").lineReservations, [{ orderItemId: real.itemId, remainingQuantity: "10.125000" }]);
  pass("actual reserve service creates exact order-owned allocation without physical or cost mutation");
  assert.equal((await mutateSalesFulfillment(db, companyId, actor, reservePayload)).replayed, true);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM sales_stock_reservations WHERE request_id=$1", [reservePayload.requestId])).rows[0].n, 1);
  pass("lost successful reserve response safely replays the original receipt before stale revision checks");
  await rejected("actual reserve same key different body conflicts", () => mutateSalesFulfillment(db, companyId, actor, { ...reservePayload, reason: "不同的预占请求内容" }), ["idempotency_conflict"]);
  await rejected("actual reserve same key different actor conflicts", () => mutateSalesFulfillment(db, companyId, { id: secondActor, displayName: "另一操作人" }, reservePayload), ["idempotency_conflict"]);
  await rejected("actual reserve stale revision cannot claim more stock", () => mutateSalesFulfillment(db, companyId, actor, { ...reservePayload, requestId: randomUUID() }), ["revision_conflict"]);
  await rejected("actual reserve cannot exceed unshipped unreserved order quantity", () => mutateSalesFulfillment(db, companyId, actor, { ...reservePayload, requestId: randomUUID(), revision: 2, lines: [{ orderItemId: real.itemId, quantity: "10", batchNumber: "B-1" }] }), ["reservation_exceeds_order"]);
  const secondReserve = await mutateSalesFulfillment(db, companyId, actor, { ...reservePayload, requestId: randomUUID(), revision: 2, lines: [{ orderItemId: real.itemId, quantity: "2.000001", batchNumber: "B-1" }] });
  const shipPayload = { companyId, action: "ship", requestId: randomUUID(), id: real.id, revision: 3, warehouseId, businessDate: day, lines: [{ orderItemId: real.itemId, quantity: "11.000001", batchNumber: "B-1" }] };
  const realShipment = await mutateSalesFulfillment(db, companyId, actor, shipPayload);
  assert.deepEqual(realShipment.reservationEvents.map(e => [e.reservationId, e.quantity]), [[reservedResult.reservations[0].id, "10.125000"], [secondReserve.reservations[0].id, "0.875001"]]);
  assert.equal(realShipment.order.reservedQuantity, "1.125"); assert.equal(realShipment.order.revision, 4);
  assert.equal((await stock()).cost, realBefore.cost);
  pass("actual ship consumes earliest own same-batch reservations across original facts at current stock cost");
  assert.equal((await mutateSalesFulfillment(db, companyId, actor, shipPayload)).replayed, true);
  pass("ship replay never repeats physical movement or reservation consumption");
  await rejected("already consumed reservation cannot be released", () => mutateSalesFulfillment(db, companyId, actor, { companyId, action: "release_stock", requestId: randomUUID(), id: real.id, revision: 4, reason: "尝试释放已消费部分", lines: [{ reservationId: reservedResult.reservations[0].id, quantity: "1" }] }), ["reservation_over_release"]);
  const releasePayload = { companyId, action: "release_stock", requestId: randomUUID(), id: real.id, revision: 4, reason: "需求减少释放剩余现货", lines: [{ reservationId: secondReserve.reservations[0].id, quantity: "1.125" }] };
  const released = await mutateSalesFulfillment(db, companyId, actor, releasePayload);
  assert.equal(released.order.reservedQuantity, "0"); assert.equal(released.reservationEvents[0].eventType, "release");
  assert.equal((await mutateSalesFulfillment(db, companyId, actor, releasePayload)).replayed, true);
  pass("actual release retains event and replays safely without changing physical shipment history");
  const otherBatch = await makeOrder("10");
  const batchOrder = await mutateSalesFulfillment(db, companyId, actor, { ...reservePayload, id: otherBatch.id, revision: 1, requestId: randomUUID(), lines: [{ orderItemId: otherBatch.itemId, quantity: "10", batchNumber: "B-1" }] });
  await rejected("own quantity reserved in another batch cannot be silently used for a different batch", () => mutateSalesFulfillment(db, companyId, actor, { ...shipPayload, id: otherBatch.id, revision: 2, requestId: randomUUID(), lines: [{ orderItemId: otherBatch.itemId, quantity: "1", batchNumber: "B-2" }] }), ["shipment_reserved_elsewhere"]);
  await rejected("own reserved stock cannot be shipped with a backdated date before reservation", () => mutateSalesFulfillment(db, companyId, actor, { ...shipPayload, id: otherBatch.id, revision: 2, businessDate: "2026-02-01", requestId: randomUUID(), lines: [{ orderItemId: otherBatch.itemId, quantity: "1", batchNumber: "B-1" }] }), ["shipment_before_reservation", "shipment_backdate_conflict"]);
  await pool.query("UPDATE products SET status='archived' WHERE id=$1", [productId]);
  await mutateSalesFulfillment(db, companyId, actor, { companyId, action: "release_stock", requestId: randomUUID(), id: otherBatch.id, revision: 2, reason: "停用商品仍可正常释放", lines: [{ reservationId: batchOrder.reservations[0].id, quantity: "10" }] });
  await pool.query("UPDATE products SET status='active' WHERE id=$1", [productId]);
  pass("disabled product can release outstanding allocation instead of trapping stock forever");
  await rejected("foreign company cannot mutate a source order", () => mutateSalesFulfillment(db, foreignCompany, actor, { ...reservePayload, requestId: randomUUID() }), ["sales_order_not_found"]);
  const multi = await makeOrder("5"), stockBeforeFailure = await stock();
  await rejected("multi-line validation failure rolls back prior successful reservation lines", () => mutateSalesFulfillment(db, companyId, actor, { ...reservePayload, id: multi.id, revision: 1, requestId: randomUUID(), lines: [{ orderItemId: multi.itemId, quantity: "1", batchNumber: "B-1" }, { orderItemId: 2147483647, quantity: "1", batchNumber: "B-1" }] }), ["sales_source_invalid"]);
  assert.deepEqual(await stock(), stockBeforeFailure);
  const concurrentPayload = { ...reservePayload, id: multi.id, revision: 1, requestId: randomUUID(), lines: [{ orderItemId: multi.itemId, quantity: "1", batchNumber: "B-1" }] };
  const repeated = await Promise.all([mutateSalesFulfillment(db, companyId, actor, concurrentPayload), mutateSalesFulfillment(db, companyId, actor, concurrentPayload)]);
  assert.deepEqual(repeated.map(x => x.replayed).sort(), [false, true]);
  pass("concurrent same-key service submissions post once and replay once");
  const hundred = await makeOrder("1");
  await pool.query(`INSERT INTO order_items(company_id,order_id,product_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    SELECT $1,$2,$3,n,'OLD-SKU','100行预占验证',1,'件',10,10,0,10,0 FROM generate_series(2,100) n`, [companyId, hundred.id, productId]);
  const hundredLines = (await pool.query("SELECT id FROM order_items WHERE order_id=$1 ORDER BY line_number", [hundred.id])).rows;
  const started = performance.now();
  const hundredReserved = await mutateSalesFulfillment(db, companyId, actor, { ...reservePayload, id: hundred.id, revision: 1, requestId: randomUUID(), lines: hundredLines.map(line => ({ orderItemId: line.id, quantity: "1", batchNumber: "B-1" })) });
  assert.equal(hundredReserved.reservations.length, 100); assert.equal(hundredReserved.order.reservedQuantity, "100");
  const hundredReleased = await mutateSalesFulfillment(db, companyId, actor, { companyId, action: "release_stock", id: hundred.id, revision: 2, requestId: randomUUID(), reason: "完整释放100行预占验证", lines: hundredReserved.reservations.map(r => ({ reservationId: r.id, quantity: "1" })) });
  assert.equal(hundredReleased.reservationEvents.length, 100); assert.equal(hundredReleased.order.reservedQuantity, "0");
  pass(`100-line real reserve and release retain complete facts and receipt (${Math.round(performance.now() - started)}ms)`);
  const readRaceOrder = await makeOrder("3");
  const readRaceQuery = new URLSearchParams({ id: String(readRaceOrder.id) });
  const beforeReadRace = await getSalesFulfillment(db, companyId, readRaceQuery);
  let changedBetweenQueries = false;
  const interleavedDatabase = { transaction: work => db.transaction(tx => work(new Proxy(tx, { get(target, property) {
    if (property !== "prepare") { const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value; }
    return sql => {
      const statement = target.prepare(sql);
      if (!sql.includes("SELECT b.id AS balance_id")) return statement;
      const wrap = current => new Proxy(current, { get(prepared, method) {
        if (method === "bind") return (...values) => wrap(prepared.bind(...values));
        if (method === "all") return async (...args) => {
          if (!changedBetweenQueries) {
            changedBetweenQueries = true;
            await mutateSalesFulfillment(db, companyId, actor, { ...reservePayload, id: readRaceOrder.id, revision: 1, requestId: randomUUID(),
              lines: [{ orderItemId: readRaceOrder.itemId, quantity: "1", batchNumber: "B-1" }] });
          }
          return prepared.all(...args);
        };
        const value = Reflect.get(prepared, method); return typeof value === "function" ? value.bind(prepared) : value;
      } });
      return wrap(statement);
    };
  } }))) };
  const coherentRead = await getSalesFulfillment(interleavedDatabase, companyId, readRaceQuery);
  assert.equal(changedBetweenQueries, true); assert.deepEqual(coherentRead, beforeReadRace);
  const afterReadRace = await getSalesFulfillment(db, companyId, readRaceQuery);
  assert.equal(afterReadRace.order.reservedQuantity, "1"); assert.equal(afterReadRace.order.revision, 2);
  assert.deepEqual(afterReadRace.stock.find(s => s.balanceId === balanceId).lineReservations, [{ orderItemId: readRaceOrder.itemId, remainingQuantity: "1.000000" }]);
  pass("fulfillment order, per-line reservation and stock capacity share a repeatable-read snapshot across concurrent reserve commit");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM settlement_payments")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM invoice_requests")).rows[0].n, 0);
  pass("reservation and release never create cash or tax-invoice activity");
  console.log(JSON.stringify({ status: "passed", checks, database: name, candidate: "0060", mainDatabaseModified: false }));
} catch (error) {
  console.error(JSON.stringify({ message: error.message, code: error.code, detail: error.detail, position: error.position, where: error.where, internalPosition: error.internalPosition })); process.exitCode = 1;
} finally {
  if (pool) await pool.end();
  if (created) {
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [name]);
    await admin.query(`DROP DATABASE "${name}"`);
  }
  await admin.end();
}
