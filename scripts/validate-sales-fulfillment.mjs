import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-sales-validation")) throw new Error("Requires --confirm-isolated-sales-validation");
const source = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(source.hostname) || source.port !== "55432") throw new Error("Validation only accepts local development PostgreSQL 55432");
const name = `zhixu_validation_sales_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_sales_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: source.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks += 1; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(source.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  globalThis.__systemManagementPool = pool;
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  if (process.argv.includes("--candidate-0060") && !(await pool.query("SELECT to_regclass('sales_stock_reservations') IS NOT NULL AS ready")).rows[0].ready) {
    await pool.query(await readFile(new URL("../drizzle-postgres/0060_sales_stock_reservations.sql", import.meta.url), "utf8"));
  }
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSalesFulfillment, getSalesFulfillmentOrder, getSalesFulfillment } = await import("../lib/sales-fulfillment-service.ts");
  const db = new PostgresDatabase(pool);
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('销售验证公司','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('隔离销售公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name) VALUES ('sales-test-admin','销售审核人')"), displayName: "销售审核人" };
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active')", [companyId, actor.id]);
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'SUP','供应商')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'WH','仓库',1)", [companyId]);
  const foreignWarehouse = await insert("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'WH2','隔离仓库')", [foreignCompany]);
  const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'NEW-SKU','标准库存商品','个',0.13)", [companyId]);
  const boxProduct = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'BOX','箱单位商品','箱')", [companyId]);
  const foreignProduct = await insert("INSERT INTO products(company_id,code,name,unit) VALUES ($1,'OTHER','其他公司商品','个')", [foreignCompany]);
  const customerGroupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'CG','验证集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CU','采购主体')", [companyId, customerGroupId]);
  let po = (await mutatePurchasing(db, companyId, actor, { companyId, action: "create", requestId: randomUUID(), supplierId, warehouseId, orderDate: "2026-01-01", lines: [{ productId, quantity: "20", unitPrice: "2.5", taxRate: "0.13" }] })).order;
  po = (await mutatePurchasing(db, companyId, actor, { companyId, action: "approve", requestId: randomUUID(), id: po.id, revision: po.revision })).order;
  await mutatePurchasing(db, companyId, actor, { companyId, action: "receive", requestId: randomUUID(), id: po.id, revision: po.revision, businessDate: "2026-01-02", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "20", batchNumber: "B1" }] });
  pass("purchase receipt creates real source stock for sales workflow");
  const makeOrder = async (quantity = "5", status = "stored", linked = null, lines = 1) => {
    const orderId = await insert(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status)
      VALUES ($1,$2,$3,$4,'2026-01-01',50,0,50,0,$5)`, [companyId, `TEST-${randomUUID()}`, customerGroupId, customerId, status]);
    for (let index = 1; index <= lines; index += 1) await insert(`INSERT INTO order_items(company_id,order_id,product_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
      VALUES ($1,$2,$3,$4,'OLD-SKU','历史成交名称',$5,'个',10,50,0,50,0)`, [companyId, orderId, linked, index, quantity]);
    return getSalesFulfillmentOrder(db, companyId, orderId);
  };
  const mutate = payload => mutateSalesFulfillment(db, companyId, actor, payload);
  const base = (action, order, extra = {}) => ({ companyId, action, requestId: randomUUID(), id: order.id, revision: order.revision, ...extra });
  const bind = (order, product = productId) => base("bind_product", order, { orderItemId: order.lines[0].id, productId: product, reason: "核实历史商品归属" });
  const ship = (order, quantity, extra = {}) => base("ship", order, { warehouseId, businessDate: "2026-01-03", lines: [{ orderItemId: order.lines[0].id, quantity, batchNumber: "B1" }], ...extra });
  const reject = (promise, code) => assert.rejects(promise, error => error.code === code);
  const stock = async () => (await pool.query("SELECT quantity_on_hand::text AS q,quantity_reserved::text AS r,average_cost::text AS cost FROM inventory_balances WHERE company_id=$1 AND product_id=$2", [companyId, productId])).rows[0];
  let order = await makeOrder();
  await reject(mutate(ship(order, "1")), "sales_product_unmatched");
  await reject(mutate(bind(order, boxProduct)), "sales_unit_mismatch");
  await reject(mutate(bind(order, foreignProduct)), "sales_product_invalid");
  const binding = bind(order); order = (await mutate(binding)).order;
  assert.equal((await mutate(binding)).replayed, true);
  assert.equal(order.lines[0].productCode, "OLD-SKU"); assert.equal(order.lines[0].productName, "历史成交名称"); assert.equal(order.lines[0].linkedProductCode, "NEW-SKU");
  await reject(mutate(bind(order)), "sales_product_already_bound");
  pass("explicit SKU mapping retains sale snapshot validates unit and cannot silently rebind");
  await reject(getSalesFulfillmentOrder(db, foreignCompany, order.id), "sales_order_not_found");
  await reject(mutate(ship(order, "1", { warehouseId: foreignWarehouse })), "sales_warehouse_invalid");
  await reject(mutate(ship(order, "1", { businessDate: "2025-12-31" })), "shipment_before_order");
  await reject(mutate(ship(order, "1", { businessDate: "2099-01-01" })), "invalid_shipment_date");
  await reject(mutate(ship(order, "1", { businessDate: "2026-01-01" })), "shipment_backdate_conflict");
  const pending = await makeOrder("1", "pending_review", productId);
  await reject(mutate(ship(pending, "1")), "sales_not_shippable");
  pass("company status future date and chronological stock guards reject unsafe shipment");
  const first = ship(order, "2"); const response = await mutate(first); order = response.order;
  assert.equal(order.fulfillmentStatus, "partial_shipped"); assert.equal(order.shippedQuantity, "2.000000"); assert.equal((await stock()).q, "18.000000");
  assert.equal((await mutate(first)).replayed, true); assert.equal((await stock()).q, "18.000000");
  const movement = (await pool.query("SELECT quantity_delta::text AS q,unit_cost::text AS c FROM inventory_movements WHERE document_id=$1", [response.shipment.inventoryDocumentId])).rows[0];
  assert.equal(movement.q, "-2.000000"); assert.equal(movement.c, "2.500000");
  pass("partial shipment writes signed stock ledger and cost snapshot once");
  await reject(mutate(ship(order, "4")), "sales_over_shipment");
  await reject(mutate({ ...ship(order, "1"), revision: 1 }), "revision_conflict");
  const reservationReady = (await pool.query("SELECT to_regclass('sales_stock_reservations') IS NOT NULL AS ready")).rows[0].ready;
  let reservationResult;
  if (reservationReady) {
    const protectedOrder = await makeOrder("17", "stored", productId);
    reservationResult = await mutate(base("reserve_stock", protectedOrder, { warehouseId, reason: "另一客户确认预留库存", lines: [{ orderItemId: protectedOrder.lines[0].id, quantity: "17", batchNumber: "B1" }] }));
  } else await pool.query("UPDATE inventory_balances SET quantity_reserved=17 WHERE company_id=$1 AND product_id=$2", [companyId, productId]);
  await reject(mutate(ship(order, "2")), "insufficient_available_stock"); assert.equal((await stock()).q, "18.000000");
  if (reservationResult) await mutate(base("release_stock", reservationResult.order, { reason: "验证完成释放另一单库存", lines: [{ reservationId: reservationResult.reservations[0].id, quantity: "17" }] }));
  else await pool.query("UPDATE inventory_balances SET quantity_reserved=0 WHERE company_id=$1 AND product_id=$2", [companyId, productId]);
  pass("over-shipment stale revision and reserved stock cannot bypass available quantities");
  let multi = await makeOrder("2", "stored", productId, 2);
  await reject(mutate(ship(multi, "1", { lines: [{ orderItemId: multi.lines[0].id, quantity: "1", batchNumber: "B1" }, { orderItemId: multi.lines[1].id, quantity: "3", batchNumber: "B1" }] })), "sales_over_shipment");
  assert.equal((await stock()).q, "18.000000"); assert.equal((await getSalesFulfillmentOrder(db, companyId, multi.id)).shippedQuantity, "0");
  pass("second line error rolls back first line balance deduction");
  const raceOrder = await makeOrder("4", "stored", productId);
  const races = await Promise.allSettled([mutate(ship(raceOrder, "2")), mutate(ship(raceOrder, "2"))]);
  assert.equal(races.filter(item => item.status === "fulfilled").length, 1); assert.equal((await stock()).q, "16.000000");
  pass("parallel shipments serialize and only one stale revision succeeds");
  order = (await mutate(ship(order, "3"))).order;
  assert.equal(order.fulfillmentStatus, "shipped"); assert.equal(order.remainingQuantity, "0.000000"); assert.equal((await stock()).q, "13.000000");
  await reject(mutate(ship(order, "1")), "sales_over_shipment");
  pass("final shipment closes derived fulfillment without changing historical business status");
  const detail = await getSalesFulfillment(db, companyId, new URLSearchParams({ id: String(order.id) })); assert.equal(detail.stock[0].availableQuantity, "13.000000");
  const listing = await getSalesFulfillment(db, companyId, new URLSearchParams({ page: "1", pageSize: "2" })); assert.equal(listing.orders.length, 2); assert.ok(listing.total >= 4);
  await assert.rejects(pool.query("UPDATE order_items SET product_id=$1 WHERE id=$2", [boxProduct, order.lines[0].id]), error => error.code === "23503");
  pass("stock options pagination and source foreign keys preserve posted history");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated sales validation database"); }
  await admin.end();
}
