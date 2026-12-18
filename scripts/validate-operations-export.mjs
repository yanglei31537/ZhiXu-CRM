import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-export-validation")) throw new Error("Requires --confirm-isolated-export-validation");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only development PostgreSQL 55432 is permitted");
const name = `zhixu_validation_export_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_export_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = text => { checks++; console.log(`PASS ${text}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href; process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  process.env.DATA_ENCRYPTION_KEY = randomBytes(48).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 8 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts");
  const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { exportOperations, parseOperationsExport } = await import("../lib/operations-export.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSalesFulfillment, getSalesFulfillmentOrder, getSalesFulfillment } = await import("../lib/sales-fulfillment-service.ts");
  const { mutateSettlements, getSettlementBill } = await import("../lib/settlement-service.ts");
  const { postInventoryReturn, getInventoryReturns } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('导出验证公司','TESTCOMPANY0000001')");
  const foreignId = await insert("INSERT INTO companies(name,tax_number) VALUES ('另一公司不得导出','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('export-owner','导出操作人',0)"), displayName: "导出操作人" };
  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('isolated-bootstrap','隔离启动占位','platform_admin',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active')", [companyId, actor.id]);
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'SUP','=SUM(1,2)')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'WH','批次仓库',1)", [companyId]);
  const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,'000101','中文商品','个',0)", [companyId]);
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'CG','验证集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CU','导出客户')", [companyId, groupId]);
  const exp = (module, format = "summary", extra = {}) => exportOperations(db, parseOperationsExport({ companyId, module, format, dateFrom: "2026-01-01", dateTo: "2026-01-31", ...extra }), actor);
  const procure = body => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  let po = (await procure({ action: "create", supplierId, warehouseId, orderDate: "2026-01-01", lines: [{ productId, quantity: "10", unitPrice: "10", taxRate: "0" }] })).order;
  po = (await procure({ action: "approve", id: po.id, revision: po.revision })).order;
  await procure({ action: "receive", id: po.id, revision: po.revision, businessDate: "2026-02-01", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "10", batchNumber: "B1" }] });
  const purchase = await exp("purchasing", "summary", { q: "SUM", status: "received" });
  assert.equal(purchase.rowCount, 1); assert.equal(purchase.csv.charCodeAt(0), 0xfeff); assert.ok(purchase.csv.includes('"\'=SUM(1,2)"')); assert.ok(purchase.csv.includes("导出操作人"));
  assert.equal((await exp("purchasing", "summary", { status: "draft" })).rowCount, 0);
  const purchaseDetail = await exp("purchasing", "detail"); assert.equal(purchaseDetail.rowCount, 2); assert.ok(purchaseDetail.csv.includes("2026-02-01")); assert.ok(purchaseDetail.csv.includes("采购收货入库行")); assert.ok(purchaseDetail.csv.includes('"000101"'));
  pass("purchase filtered summary and full receipts history use exact source snapshots and BOM/formula protection");

  const orderId = await insert(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status)
    VALUES ($1,'SALE-EXPORT',$2,$3,'2026-01-01',100,0,100,0,'stored')`, [companyId, groupId, customerId]);
  await insert(`INSERT INTO order_items(company_id,order_id,product_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    VALUES ($1,$2,$3,1,'OLD-0001','历史成交名称',5,'个',20,100,0,100,0)`, [companyId, orderId, productId]);
  let sale = await getSalesFulfillmentOrder(db, companyId, orderId);
  const shipment = await mutateSalesFulfillment(db, companyId, actor, { companyId, action: "ship", requestId: randomUUID(), id: sale.id, revision: sale.revision, warehouseId, businessDate: "2026-02-02", lines: [{ orderItemId: sale.lines[0].id, quantity: "5", batchNumber: "B1" }] });
  const sales = await exp("sales-fulfillment", "detail", { q: "SALE-EXPORT" }); assert.equal(sales.rowCount, 2); assert.ok(sales.csv.includes("OLD-0001")); assert.ok(sales.csv.includes("历史成交名称")); assert.ok(sales.csv.includes("实际销售出库行")); assert.ok(sales.csv.includes("导出操作人"));
  pass("sales export retains original order identity and distinct shipment cost without inventing sales revenue");

  const financial = body => mutateSettlements(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  const account = (await financial({ action: "create_account", code: "CASH", name: "登记现金", accountType: "cash" })).account;
  let bill = (await financial({ action: "create_bill", sourceType: "sales_order", sourceId: orderId, businessDate: "2026-01-02", amount: "100" })).bill;
  bill = (await financial({ action: "pay", billId: bill.id, revision: bill.revision, accountId: account.id, businessDate: "2026-01-03", amount: "100" })).bill;
  const returnSource = (await getInventoryReturns(db, companyId, new URLSearchParams({ sourceType: "sales_shipment", sourceId: String(shipment.shipment.id) }))).source;
  await postInventoryReturn(db, companyId, actor, { companyId, action: "post", requestId: randomUUID(), sourceType: "sales_shipment", sourceId: shipment.shipment.id, businessDate: "2026-02-03", reason: "验证部分退货导出", lines: [{ sourceLineId: returnSource.lines[0].id, quantity: "1" }] }, applyReturnCredit);
  bill = await getSettlementBill(db, companyId, bill.id);
  const due = await exp("settlements", "summary", { direction: "receivable", status: "refund_due" }); assert.equal(due.rowCount, 1); assert.ok(due.csv.includes('"20.00"'));
  let result = await financial({ action: "refund", billId: bill.id, revision: bill.revision, accountId: account.id, businessDate: "2026-02-04", amount: "10", reason: "验证退款登记明细" });
  await financial({ action: "reverse_refund", billId: bill.id, revision: result.bill.revision, paymentId: result.payment.id, businessDate: "2026-02-05", reason: "验证退款冲销导出" });
  const settlements = await exp("settlements", "detail"); assert.equal(settlements.rowCount, 5); for (const label of ["收款登记", "向客户退款登记", "退款冲销", "退货信用抵减(非现金)"]) assert.ok(settlements.csv.includes(label));
  assert.equal((await exp("settlements", "summary", { direction: "payable" })).rowCount, 0);
  const returns = await exp("returns", "detail", { dateTo: "2026-02-28", kind: "sales_return" }); assert.equal(returns.rowCount, 1); assert.ok(returns.csv.includes("销售退货入库行")); assert.ok(returns.csv.includes("验证部分退货导出"));
  assert.equal((await exp("returns", "summary", { kind: "purchase_return" })).rowCount, 0);
  pass("credits cash refunds reversals and return kinds are separate full-history records with real figures");

  const empty = await exp("purchasing", "detail", { q: "does-not-exist" }); assert.equal(empty.rowCount, 0); assert.equal(empty.csv.split("\r\n").length, 2); assert.ok(empty.csv.includes("记录类型"));
  const foreign = await exp("purchasing", "summary", { companyId: foreignId }); assert.equal(foreign.rowCount, 0); assert.ok(!foreign.csv.includes("SUM(1,2)"));
  const audit = (await pool.query("SELECT detail_json FROM audit_logs WHERE entity_type='operations_report' AND company_id=$1 ORDER BY id DESC LIMIT 1", [companyId])).rows[0].detail_json;
  const details = typeof audit === "string" ? JSON.parse(audit) : audit; assert.equal(details.completeMatch, true); assert.equal(details.rowCount, 0); assert.equal(details.filters.q, "does-not-exist");
  pass("empty export retains header, company scoping does not leak and audit stores exact filters/counts");

  await pool.query(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status)
    SELECT $1,'HISTORY-'||n,$2,$3,'2010-01-01',0,0,0,0,'stored' FROM generate_series(1,5001) n`, [companyId, groupId, customerId]);
  assert.equal((await exp("sales-fulfillment", "summary")).rowCount, 1);
  await assert.rejects(exp("sales-fulfillment", "summary", { dateFrom: "2010-01-01" }), error => error.code === "operations_export_document_limit");
  const historical = await exp("sales-fulfillment", "summary", { dateFrom: "2010-01-01", dateTo: "2010-01-01", q: "HISTORY-1" }); assert.ok(historical.rowCount > 100); assert.equal(historical.rowCount, historical.documentCount);
  pass("date filtering occurs before 5000-document cap and matched export is not limited to current UI page");
  const largeId = await insert(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status)
    VALUES ($1,'MANY-DETAILS',$2,$3,'2026-01-01',0,0,0,0,'stored')`, [companyId, groupId, customerId]);
  await pool.query(`INSERT INTO order_items(company_id,order_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    SELECT $1,$2,n,'P','限制校验',1,'个',0,0,0,0,0 FROM generate_series(1,20001) n`, [companyId, largeId]);
  await assert.rejects(exp("sales-fulfillment", "detail", { q: "MANY-DETAILS" }), error => error.code === "operations_export_row_limit");
  pass("detail overflow fails rather than silently truncating 20000 lines");
  const bytesId = await insert(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status)
    VALUES ($1,'LARGE-BYTES',$2,$3,'2026-01-01',0,0,0,0,'stored')`, [companyId, groupId, customerId]);
  await pool.query(`INSERT INTO order_items(company_id,order_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
    SELECT $1,$2,n,'P',repeat('宽',1000),1,'个',0,0,0,0,0 FROM generate_series(1,3500) n`, [companyId, bytesId]);
  await assert.rejects(exp("sales-fulfillment", "detail", { q: "LARGE-BYTES" }), error => error.code === "operations_export_size_limit");
  pass("oversize UTF-8 payload is rejected at 8MiB without returning a partial CSV");

  const session = async userId => { const token = randomBytes(32).toString("base64url"); await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,CURRENT_TIMESTAMP+INTERVAL '10 minutes')", [createHash("sha256").update(token).digest("hex"), userId]); return `zhixu_session=${token}`; };
  const ownerCookie = await session(actor.id);
  const operatorId = await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('export-operator','不能导出操作员',0)");
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'operator','active')", [companyId, operatorId]);
  const operatorCookie = await session(operatorId);
  const { POST, GET } = await import("../app/api/operations/export/route.ts");
  const request = (cookie = ownerCookie, extra = {}, origin = "http://127.0.0.1:3001") => new Request("http://127.0.0.1:3001/api/operations/export", { method: "POST", headers: { cookie, origin, "Content-Type": "application/json" }, body: JSON.stringify({ companyId, module: "purchasing", format: "summary", ...extra }) });
  assert.equal((await POST(request(""))).status, 401); assert.equal((await POST(request(operatorCookie))).status, 403);
  assert.equal((await POST(request(ownerCookie, { companyId: foreignId }))).status, 403);
  assert.equal((await POST(request(ownerCookie, {}, "https://untrusted.example"))).status, 403); assert.equal(GET().status, 405);
  const allowed = await POST(request()); assert.equal(allowed.status, 200); assert.ok(allowed.headers.get("content-disposition").includes("filename*=UTF-8''")); assert.equal(allowed.headers.get("X-Export-Row-Count"), "1"); assert.match(allowed.headers.get("cache-control"), /no-store/);
  pass("real route enforces session role company origin and returns attachment counts with no-store");

  const anotherCustomerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'CU-OTHER','其他采购主体')", [companyId, groupId]);
  const scopeIds = [];
  for (const [index, mode] of ["archive_only", "opening_outstanding", "live", "live"].entries()) {
    const id = await insert(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,migration_mode)
      VALUES ($1,$2,$3,$4,'2026-01-01',75,0,75,0,'stored',$5)`, [companyId, `MIGRATION-SCOPE-${index}`, groupId, index === 3 ? anotherCustomerId : customerId, mode]);
    await insert(`INSERT INTO order_items(company_id,order_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
      VALUES ($1,$2,1,'SOURCE-CODE','来源商品',7.5,'个',10,75,0,75,0)`, [companyId, id]);
    scopeIds.push(id);
  }
  const listed = await getSalesFulfillment(db, companyId, new URLSearchParams({ q: "MIGRATION-SCOPE", customerId: String(customerId) }));
  assert.equal(listed.total, 3);
  const parseCsv = text => {
    const rows = []; let row = [], value = "", quoted = false;
    const csv = text.replace(/^\uFEFF/, "");
    for (let i = 0; i < csv.length; i++) {
      const char = csv[i];
      if (char === '"') { if (quoted && csv[i + 1] === '"') { value += '"'; i++; } else quoted = !quoted; }
      else if (char === "," && !quoted) { row.push(value); value = ""; }
      else if (char === "\n" && !quoted) { row.push(value.replace(/\r$/, "")); rows.push(row); row = []; value = ""; }
      else value += char;
    }
    assert.equal(quoted, false); const headings = rows.shift();
    return rows.map(cells => Object.fromEntries(headings.map((heading, index) => [heading, cells[index]])));
  };
  const exported = await POST(request(ownerCookie, { module: "sales-fulfillment", q: "MIGRATION-SCOPE", customerId, dateFrom: "2026-01-01", dateTo: "2026-01-31" }));
  assert.equal(exported.status, 200); assert.equal(exported.headers.get("X-Export-Document-Count"), "3");
  const summaries = parseCsv(await exported.text()); assert.equal(summaries.length, 3);
  for (const order of listed.orders) {
    const row = summaries.find(value => value["销售订单号"] === order.orderNumber); assert.ok(row);
    assert.equal(row["订单业务模式"], order.migrationMode); assert.equal(row["履约进度代码"], order.fulfillmentStatus);
    assert.equal(row["已发数量"], order.shippedQuantity); assert.equal(row["待发数量"], order.remainingQuantity);
    assert.ok(Number(row["订购数量"]) === 7.5 && Number(row["订单含税金额"]) === 75);
  }
  for (const mode of ["archive_only", "opening_outstanding"]) {
    const historical = summaries.find(row => row["订单业务模式"] === mode);
    assert.equal(historical["履约进度代码"], "historical"); assert.equal(historical["待发数量"], "—"); assert.equal(historical["已发数量"], "—");
  }
  const live = summaries.find(row => row["订单业务模式"] === "live"); assert.equal(Number(live["待发数量"]), 7.5); assert.equal(Number(live["已发数量"]), 0);
  const detailResponse = await POST(request(ownerCookie, { module: "sales-fulfillment", format: "detail", q: "MIGRATION-SCOPE", customerId, dateFrom: "2026-01-01", dateTo: "2026-01-31" }));
  assert.equal(detailResponse.status, 200); const historicalLines = parseCsv(await detailResponse.text()); assert.equal(historicalLines.length, 3);
  for (const row of historicalLines) {
    if (row["订单业务模式"] !== "live") { assert.equal(row["履约进度代码"], "historical"); assert.equal(row["订单行累计已收/发"], "—"); assert.equal(row["订单行待收/发"], "—"); assert.match(row["记录类型(不同类型不可直接合计)"], /仅归档，不参与发货/); }
    else { assert.equal(Number(row["订单行累计已收/发"]), 0); assert.equal(Number(row["订单行待收/发"]), 7.5); }
  }
  assert.equal((await pool.query("SELECT COUNT(*)::integer n FROM sales_shipments WHERE order_id=ANY($1::int[])", [scopeIds])).rows[0].n, 0);
  assert.equal((await pool.query("SELECT COUNT(*)::integer n FROM settlement_bills WHERE order_id=ANY($1::int[])", [scopeIds])).rows[0].n, 0);
  pass("real export handler matches scoped fulfillment list: both historical modes remain archive-only without pending shipments, live rows retain quantities, details preserve source money without replay");
  console.log(JSON.stringify({ status: "PASS", checks, userBusinessDataTouched: false, filesDownloaded: false }));
} finally {
  if (pool) await pool.end();
  if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed isolated export validation database"); }
  await admin.end();
}
