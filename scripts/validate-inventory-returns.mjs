import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-returns-validation")) throw new Error("Requires --confirm-isolated-returns-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Validation only accepts local development PostgreSQL 55432");
const name = `zhixu_validation_returns_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_returns_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks += 1; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSalesFulfillment, getSalesFulfillmentOrder, getSalesFulfillment } = await import("../lib/sales-fulfillment-service.ts");
  const { exportOperations, parseOperationsExport } = await import("../lib/operations-export.ts");
  const { mutateSettlements, getSettlementBill, getSettlements } = await import("../lib/settlement-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const { postInventoryReturn, getInventoryReturns, getInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const db = new PostgresDatabase(pool);
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('退货验证公司','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('退货隔离公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name) VALUES ('returns-test-admin','退货审核人')"), displayName: "退货审核人" };
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'SUP','验证供应商')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'WH','批次仓库',1)", [companyId]);
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'CG','验证集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CU','采购主体')", [companyId, groupId]);
  const product = label => insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,$2,$3,'个',0)", [companyId, randomUUID(), label]);
  const financial = body => mutateSettlements(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  const account = (await financial({ action: "create_account", code: "BANK", name: "实际资金登记账户", accountType: "bank" })).account;
  const receive = async (productId, quantity, unitPrice, businessDate = "2026-01-02", taxRate = "0") => {
    let order = (await mutatePurchasing(db, companyId, actor, { companyId, action: "create", requestId: randomUUID(), supplierId, warehouseId, orderDate: "2026-01-01", lines: [{ productId, quantity, unitPrice, taxRate }] })).order;
    order = (await mutatePurchasing(db, companyId, actor, { companyId, action: "approve", requestId: randomUUID(), id: order.id, revision: order.revision })).order;
    return mutatePurchasing(db, companyId, actor, { companyId, action: "receive", requestId: randomUUID(), id: order.id, revision: order.revision, businessDate, lines: [{ purchaseOrderLineId: order.lines[0].id, quantity, batchNumber: "B1" }] });
  };
  const makeSale = async (productId, quantity, net, tax = "0", paymentStatus = "unpaid", saleCustomerId = customerId) => {
    const id = await insert(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,payment_status)
      VALUES ($1,$2,$3,$4,'2026-01-01',$5::numeric,$6::numeric,$5::numeric+$6::numeric,0,'stored',$7)`, [companyId, randomUUID(), groupId, saleCustomerId, net, tax, paymentStatus]);
    await insert(`INSERT INTO order_items(company_id,order_id,product_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
      VALUES ($1,$2,$3,1,'HISTORIC','历史成交快照',$4,'个',$5::numeric/$4::numeric,$5,$6,$5::numeric+$6::numeric,0)`, [companyId, id, productId, quantity, net, tax]);
    return getSalesFulfillmentOrder(db, companyId, id);
  };
  const ship = (order, quantity, businessDate = "2026-01-03") => mutateSalesFulfillment(db, companyId, actor, { companyId, action: "ship", requestId: randomUUID(), id: order.id, revision: order.revision, warehouseId, businessDate, lines: [{ orderItemId: order.lines[0].id, quantity, batchNumber: "B1" }] });
  const source = async (sourceType, id) => (await getInventoryReturns(db, companyId, new URLSearchParams({ sourceType, sourceId: String(id) }))).source;
  const request = (sourceRecord, quantity, extra = {}) => ({ companyId, action: "post", requestId: randomUUID(), sourceType: sourceRecord.sourceType, sourceId: sourceRecord.id, businessDate: "2026-01-05", reason: "客户验收确认部分退货", lines: [{ sourceLineId: sourceRecord.lines[0].id, quantity }], ...extra });
  const post = payload => postInventoryReturn(db, companyId, actor, payload, applyReturnCredit);
  const rejected = (promise, code) => assert.rejects(promise, error => error.code === code);
  const stock = async productId => (await pool.query("SELECT quantity_on_hand::text AS quantity,quantity_reserved::text AS reserved,average_cost::text AS cost FROM inventory_balances WHERE company_id=$1 AND product_id=$2 AND batch_number='B1'", [companyId, productId])).rows[0];
  const countReturns = async () => Number((await pool.query("SELECT COUNT(*) AS n FROM inventory_returns WHERE company_id=$1", [companyId])).rows[0].n);
  const bill = (sourceType, sourceId, amount, businessDate = "2026-01-03") => financial({ action: "create_bill", sourceType, sourceId, amount, businessDate });
  const pay = (b, amount, businessDate = "2026-01-03") => financial({ action: "pay", billId: b.id, revision: b.revision, accountId: account.id, businessDate, amount });

  const productId = await product("销售原成本回补商品");
  const firstReceipt = await receive(productId, "20", "2.5");
  let sale = await makeSale(productId, "5", "50");
  const shipment = await ship(sale, "5"); sale = shipment.order;
  const saleSource = await source("sales_shipment", shipment.shipment.id);
  let ar = (await bill("sales_order", sale.id, "50")).bill;
  ar = (await pay(ar, "50")).bill;
  let ap = (await bill("purchase_receipt", firstReceipt.receipt.id, "50")).bill;
  ap = (await pay(ap, "50")).bill;
  await receive(productId, "5", "7.5", "2026-01-04");
  assert.deepEqual(await stock(productId), { quantity: "20.000000", reserved: "0.000000", cost: "3.750000" });
  const returnRequest = request(saleSource, "2");
  const saleReturn = await post(returnRequest);
  assert.equal(saleReturn.returnDocument.financialStatus, "credited");
  assert.equal(saleReturn.returnDocument.financial.amount, "20.00");
  assert.equal(saleReturn.returnDocument.financial.appliedAmount, "20.00");
  assert.equal(saleReturn.returnDocument.financial.refundDueAmount, "20.00");
  assert.equal(saleReturn.returnDocument.lines[0].unitCost, "2.500000");
  assert.deepEqual(await stock(productId), { quantity: "22.000000", reserved: "0.000000", cost: "3.636364" });
  assert.equal((await post(returnRequest)).replayed, true);
  assert.equal((await stock(productId)).quantity, "22.000000");
  assert.equal((await getSalesFulfillmentOrder(db, companyId, sale.id)).remainingQuantity, "0.000000");
  ar = await getSettlementBill(db, companyId, ar.id);
  assert.equal(ar.creditAmount, "20.00"); assert.equal(ar.refundDueAmount, "20.00");
  pass("sales return restores original shipment cost, creates refund credit atomically, and never reopens shipment quantity");

  await rejected(post(request(saleSource, "4")), "return_quantity_exceeded");
  await rejected(getInventoryReturn(db, foreignCompany, saleReturn.returnDocument.id), "return_not_found");
  await rejected(postInventoryReturn(db, foreignCompany, actor, request(saleSource, "1"), applyReturnCredit), "return_source_invalid");
  await rejected(post(request(saleSource, "1", { businessDate: "2026-01-02" })), "return_before_source");
  await rejected(post(request(saleSource, "1", { businessDate: "2026-01-04" })), "return_backdate_conflict");
  await rejected(post(request(saleSource, "1", { businessDate: "2099-01-01" })), "invalid_return_date");
  await rejected(post(request(saleSource, "1", { lines: [{ sourceLineId: saleSource.lines[0].id, quantity: "1" }, { sourceLineId: saleSource.lines[0].id, quantity: "1" }] })), "duplicate_return_line");
  await rejected(post({ ...returnRequest, reason: "同一请求尝试变更原因" }), "idempotency_conflict");
  pass("tenant, chronology, over-return, duplicate line, and idempotency conflicts are blocked");

  const purchaseSource = await source("purchase_receipt", firstReceipt.receipt.id);
  const purchaseReturn = await post(request(purchaseSource, "8", { businessDate: "2026-01-06" }));
  assert.equal(purchaseReturn.returnDocument.amountIncludingTax, "20.00");
  assert.equal(purchaseReturn.returnDocument.stockCostAmount, "29.09");
  assert.equal(purchaseReturn.returnDocument.costDifferenceAmount, "-9.09");
  assert.equal(purchaseReturn.returnDocument.lines[0].originalUnitCost, "2.500000");
  assert.equal(purchaseReturn.returnDocument.lines[0].unitCost, "3.636364");
  assert.equal(purchaseReturn.returnDocument.financial.refundDueAmount, "20.00");
  ap = await getSettlementBill(db, companyId, ap.id);
  assert.equal(ap.creditAmount, "20.00"); assert.equal(ap.refundDueAmount, "20.00");
  assert.equal((await stock(productId)).quantity, "14.000000");
  const originalReceived = (await pool.query("SELECT SUM(quantity)::text AS q FROM purchase_receipt_lines WHERE receipt_id=$1", [firstReceipt.receipt.id])).rows[0].q;
  assert.equal(originalReceived, "20.000000");
  pass("purchase return uses current average cost but original purchase refund amount and keeps received facts unchanged");

  await pool.query("UPDATE inventory_balances SET quantity_reserved=quantity_on_hand WHERE company_id=$1 AND product_id=$2", [companyId, productId]);
  const beforeReserved = await countReturns();
  await rejected(post(request(purchaseSource, "1", { businessDate: "2026-01-06" })), "return_insufficient_stock");
  assert.equal(await countReturns(), beforeReserved);
  await pool.query("UPDATE inventory_balances SET quantity_reserved=0 WHERE company_id=$1 AND product_id=$2", [companyId, productId]);
  await rejected(post(request(saleSource, "1", { businessDate: "2026-01-06", lines: [{ sourceLineId: saleSource.lines[0].id, quantity: "1" }, { sourceLineId: 999999, quantity: "1" }] })), "return_line_source_invalid");
  assert.equal((await stock(productId)).quantity, "14.000000");
  assert.equal(await countReturns(), beforeReserved);
  pass("reserved stock and a bad second line roll back the entire return transaction");

  const zeroProduct = await product("累计分摊舍入商品");
  await receive(zeroProduct, "3", "1");
  const roundedOrder = await makeSale(zeroProduct, "3", "0.01", "0.01");
  const roundedShipment = await ship(roundedOrder, "3");
  const roundedSource = await source("sales_shipment", roundedShipment.shipment.id);
  const rounded = [];
  for (let i = 0; i < 3; i += 1) rounded.push((await post(request(roundedSource, "1"))).returnDocument);
  assert.deepEqual(rounded.map(r => r.amountIncludingTax), ["0.00", "0.02", "0.00"]);
  assert.deepEqual(rounded.map(r => r.financial.amount), ["0.00", "0.02", "0.00"]);
  const summed = (await pool.query("SELECT SUM(amount_excluding_tax)::text AS net,SUM(tax_amount)::text AS tax,SUM(amount_including_tax)::text AS gross FROM inventory_returns WHERE order_id=$1", [roundedOrder.id])).rows[0];
  assert.deepEqual(summed, { net: "0.01", tax: "0.01", gross: "0.02" });
  assert.equal((await source("sales_shipment", roundedShipment.shipment.id)).lines[0].remainingQuantity, "0.000000");
  assert.equal((await stock(zeroProduct)).quantity, "3.000000");
  pass("zero monetary return remains valid and cumulative cent allocation exactly matches original sales totals");

  const splitProduct = await product("分次发货累计分摊"); await receive(splitProduct, "3", "1");
  let splitOrder = await makeSale(splitProduct, "3", "0.01", "0.01");
  const splitSources = [];
  for (let i = 0; i < 3; i += 1) {
    const part = await ship(splitOrder, "1"); splitOrder = part.order;
    splitSources.push(await source("sales_shipment", part.shipment.id));
  }
  const splitAmounts = [];
  for (const part of splitSources) splitAmounts.push((await post(request(part, "1"))).returnDocument.amountIncludingTax);
  assert.deepEqual(splitAmounts, ["0.00", "0.02", "0.00"]);
  assert.equal((await stock(splitProduct)).quantity, "3.000000");
  const purchaseRoundingProduct = await product("采购累计分摊");
  const purchaseRoundingReceipt = await receive(purchaseRoundingProduct, "3", "0.333333", "2026-01-02", "0.13");
  const purchaseRoundingSource = await source("purchase_receipt", purchaseRoundingReceipt.receipt.id);
  const purchaseAmounts = [];
  for (let i = 0; i < 3; i += 1) purchaseAmounts.push((await post(request(purchaseRoundingSource, "1"))).returnDocument.amountIncludingTax);
  assert.deepEqual(purchaseAmounts, ["0.37", "0.39", "0.37"]);
  assert.equal((await stock(purchaseRoundingProduct)).quantity, "0.000000");
  pass("multiple shipment allocation and fractional purchase price both fully reconcile across separate returns");

  const giftProduct = await product("免费赠品"); await receive(giftProduct, "1", "1");
  const giftOrder = await makeSale(giftProduct, "1", "0"); const giftShip = await ship(giftOrder, "1");
  const giftReturn = await post(request(await source("sales_shipment", giftShip.shipment.id), "1"));
  assert.equal(giftReturn.returnDocument.financial.amount, "0.00"); assert.equal((await stock(giftProduct)).quantity, "1.000000");
  pass("free gift return restores physical stock with a real zero credit record");

  const raceProduct = await product("并发退货商品"); const raceReceipt = await receive(raceProduct, "1", "10");
  const raceSource = await source("purchase_receipt", raceReceipt.receipt.id);
  const races = await Promise.allSettled([post(request(raceSource, "1")), post(request(raceSource, "1"))]);
  assert.equal(races.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(races.find(r => r.status === "rejected").reason.code, "return_quantity_exceeded");
  assert.equal((await stock(raceProduct)).quantity, "0.000000");
  const afterRace = (await getSettlements(db, companyId, new URLSearchParams())).sources.find(s => s.id === raceReceipt.receipt.id && s.sourceType === "purchase_receipt");
  assert.equal(afterRace.availableAmount, "0.00");
  pass("parallel returns cannot exceed the original receipt and unbilled credit removes future payable headroom");

  const lateProduct = await product("财务日期阻止倒序商品"); await receive(lateProduct, "2", "2");
  const lateOrder = await makeSale(lateProduct, "2", "20"); const lateShip = await ship(lateOrder, "2");
  const lateSource = await source("sales_shipment", lateShip.shipment.id);
  await bill("sales_order", lateOrder.id, "20", "2026-01-10");
  const beforeFinanceFailure = await countReturns();
  await rejected(post(request(lateSource, "1")), "return_before_settlement");
  assert.equal(await countReturns(), beforeFinanceFailure); assert.equal((await stock(lateProduct)).quantity, "0.000000");
  await assert.rejects(postInventoryReturn(db, companyId, actor, request(lateSource, "1", { businessDate: "2026-01-10" }), async (tx, context) => {
    await applyReturnCredit(tx, context); throw new Error("simulated post-credit failure");
  }), /simulated post-credit failure/);
  assert.equal(await countReturns(), beforeFinanceFailure); assert.equal((await stock(lateProduct)).quantity, "0.000000");
  assert.equal(Number((await pool.query("SELECT COUNT(*) AS n FROM settlement_return_credits WHERE order_id=$1", [lateOrder.id])).rows[0].n), 0);
  pass("financial chronology and even post-credit failure roll back stock, return, credit and allocation together");

  const legacyProduct = await product("旧期初回款商品"); await receive(legacyProduct, "1", "2");
  const legacyOrder = await makeSale(legacyProduct, "1", "10", "0", "paid"); const legacyShip = await ship(legacyOrder, "1");
  await rejected(post(request(await source("sales_shipment", legacyShip.shipment.id), "1")), "legacy_opening_migration_required");
  assert.equal((await stock(legacyProduct)).quantity, "0.000000");
  assert.equal((await pool.query("SELECT payment_status FROM orders WHERE id=$1", [legacyOrder.id])).rows[0].payment_status, "paid");
  pass("legacy paid orders require opening migration without quietly overwriting historical payment status");

  await assert.rejects(pool.query("UPDATE inventory_returns SET reason='篡改原退货理由' WHERE id=$1", [saleReturn.returnDocument.id]), e => e.code === "55000");
  await assert.rejects(pool.query("DELETE FROM inventory_returns WHERE id=$1", [saleReturn.returnDocument.id]), e => e.code === "55000");
  await assert.rejects(pool.query("UPDATE inventory_return_lines SET quantity=100 WHERE return_id=$1", [saleReturn.returnDocument.id]), e => e.code === "55000");
  await assert.rejects(pool.query("DELETE FROM inventory_return_lines WHERE return_id=$1", [saleReturn.returnDocument.id]), e => e.code === "55000");
  const detail = await getInventoryReturn(db, companyId, saleReturn.returnDocument.id);
  assert.equal(detail.lines[0].productCode, "HISTORIC"); assert.equal(detail.financial.creditId, saleReturn.returnDocument.financial.creditId);
  const listing = await getInventoryReturns(db, companyId, new URLSearchParams({ kind: "sales_return", page: "1", pageSize: "2" }));
  assert.equal(listing.returns.length, 2); assert.ok(listing.total >= 4); assert.ok(listing.sources.every(s => s.sourceType === "sales_shipment"));
  pass("posted return facts are immutable while detail finance summary and filtered pagination remain available");

  const otherCustomer = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'OTHER','独立客户筛选验证')", [companyId, groupId]);
  const otherProduct = await product("客户筛选验证商品"); await receive(otherProduct, "2", "2");
  const otherOrder = await makeSale(otherProduct, "2", "20", "0", "unpaid", otherCustomer);
  const otherShipment = await ship(otherOrder, "2");
  const otherBill = (await bill("sales_order", otherOrder.id, "20")).bill;
  const otherReturn = (await post(request(await source("sales_shipment", otherShipment.shipment.id), "1"))).returnDocument;
  const scoped = extra => new URLSearchParams({ customerId: String(otherCustomer), ...extra });
  const salesFiltered = await getSalesFulfillment(db, companyId, scoped({ pageSize: "1" }));
  assert.equal(salesFiltered.total, 1); assert.equal(salesFiltered.orders[0].id, otherOrder.id);
  const returnsFiltered = await getInventoryReturns(db, companyId, scoped({ pageSize: "1" }));
  assert.equal(returnsFiltered.total, 1); assert.equal(returnsFiltered.returns[0].id, otherReturn.id);
  assert.deepEqual(returnsFiltered.sources.map(item => [item.sourceType, item.id]), [["sales_shipment", otherShipment.shipment.id]]);
  const settlementsFiltered = await getSettlements(db, companyId, scoped({ pageSize: "1" }));
  assert.equal(settlementsFiltered.total, 1); assert.equal(settlementsFiltered.bills[0].id, otherBill.id);
  assert.deepEqual(settlementsFiltered.sources.map(item => [item.sourceType, item.id]), [["sales_order", otherOrder.id]]);
  await rejected(getSalesFulfillment(db, companyId, scoped({ id: String(sale.id) })), "sales_order_not_found");
  await rejected(getInventoryReturns(db, companyId, scoped({ id: String(saleReturn.returnDocument.id) })), "return_not_found");
  await rejected(getInventoryReturns(db, companyId, scoped({ sourceType: "sales_shipment", sourceId: String(shipment.shipment.id) })), "return_source_invalid");
  await rejected(getSettlements(db, companyId, scoped({ id: String(ar.id) })), "settlement_bill_not_found");
  await rejected(getInventoryReturns(db, companyId, scoped({ kind: "purchase_return" })), "customer_filter_incompatible");
  await rejected(getSettlements(db, companyId, scoped({ direction: "payable" })), "customer_filter_incompatible");
  assert.equal((await getSalesFulfillment(db, foreignCompany, scoped({}))).total, 0);
  assert.equal((await getInventoryReturns(db, foreignCompany, scoped({}))).total, 0);
  assert.equal((await getSettlements(db, foreignCompany, scoped({}))).total, 0);
  pass("Customer360 filters counts, source candidates and exact details by customer and company without supplier-ID collisions");

  for (const moduleName of ["sales-fulfillment", "returns", "settlements"]) for (const format of ["summary", "detail"]) {
    const exported = await exportOperations(db, parseOperationsExport({ companyId, module: moduleName, format, customerId: otherCustomer }), actor);
    assert.equal(exported.documentCount, 1); assert.ok(exported.rowCount >= 1);
    assert.ok(exported.csv.includes("独立客户筛选验证")); assert.ok(!exported.csv.includes("采购主体"));
    const outside = await exportOperations(db, parseOperationsExport({ companyId: foreignCompany, module: moduleName, format, customerId: otherCustomer }), actor);
    assert.equal(outside.documentCount, 0); assert.equal(outside.rowCount, 0);
  }
  pass("Customer360 exports apply the same customer filter to complete summary and detail snapshots across all three modules");

  const navProduct = await product("退货精确关联验证"); const navReceipt = await receive(navProduct, "10", "2");
  const navOrder = await makeSale(navProduct, "5", "50"), navShipment = await ship(navOrder, "5");
  let navBillA = (await bill("sales_order", navOrder.id, "20")).bill;
  const navBillB = (await bill("sales_order", navOrder.id, "30")).bill;
  navBillA = (await pay(navBillA, "10")).bill;
  navBillA = (await pay(navBillA, "10")).bill;
  const navReturn = (await post(request(await source("sales_shipment", navShipment.shipment.id), "4"))).returnDocument;
  const navDetail = await getInventoryReturn(db, companyId, navReturn.id);
  const sourceDocId = Number((await pool.query("SELECT inventory_document_id FROM sales_shipments WHERE company_id=$1 AND id=$2", [companyId, navShipment.shipment.id])).rows[0].inventory_document_id);
  const returnDocId = Number((await pool.query("SELECT inventory_document_id FROM inventory_returns WHERE company_id=$1 AND id=$2", [companyId, navReturn.id])).rows[0].inventory_document_id);
  assert.notEqual(sourceDocId, navShipment.shipment.id, "fixture must distinguish shipment identity from inventory document identity");
  assert.equal(navDetail.sourceInventoryDocument.id, sourceDocId); assert.equal(navDetail.inventoryDocument.id, returnDocId);
  assert.deepEqual(navDetail.financial.bills.map(b => [b.billId, b.direction, b.allocatedAmount, b.paidAmount, b.creditedAmount, b.outstandingAmount, b.refundDueAmount, b.status]), [
    [navBillA.id, "receivable", "20.00", "20.00", "20.00", "0", "20.00", "refund_due"],
    [navBillB.id, "receivable", "20.00", "0", "20.00", "10.00", "0", "open"],
  ]);
  assert.equal(navDetail.financial.bills.some(b => [ar.id, ap.id, otherBill.id].includes(b.billId)), false);
  const purchaseNavigation = await getInventoryReturn(db, companyId, purchaseReturn.returnDocument.id);
  const receiptDocId = Number((await pool.query("SELECT inventory_document_id FROM purchase_receipts WHERE company_id=$1 AND id=$2", [companyId, firstReceipt.receipt.id])).rows[0].inventory_document_id);
  assert.equal(purchaseNavigation.sourceInventoryDocument.id, receiptDocId);
  assert.deepEqual(purchaseNavigation.financial.bills.map(b => [b.billId, b.direction, b.allocatedAmount]), [[ap.id, "payable", "20.00"]]);
  const unallocated = await getInventoryReturn(db, companyId, giftReturn.returnDocument.id); assert.deepEqual(unallocated.financial.bills, []);
  assert.equal((await getInventoryReturns(db, foreignCompany, new URLSearchParams())).total, 0);
  await rejected(getInventoryReturn(db, foreignCompany, navReturn.id), "return_not_found");
  const navList = await getInventoryReturns(db, companyId, new URLSearchParams({ q: navReturn.returnNumber }));
  assert.equal(navList.total, 1); assert.equal(navList.returns[0].sourceInventoryDocument.id, sourceDocId); assert.equal(navList.returns[0].inventoryDocument.id, returnDocId);
  assert.ok(navReceipt.receipt.id > 0);
  pass("return trace links actual inventory documents and only its allocated bills with exact non-multiplied balances and tenant isolation");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false, bankOperations: 0 }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated returns validation database"); }
  await admin.end();
}
