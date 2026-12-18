/** Read-only receipt API validation. All fixtures live in the exact random database below. */
import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.argv.includes("--confirm-isolated-purchase-receipts")) throw new Error("Requires --confirm-isolated-purchase-receipts");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["localhost", "127.0.0.1"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local validation PostgreSQL is accepted");
const name = `zhixu_validation_purchase_receipts_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_purchase_receipts_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 });
let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.DEMO_MODE = "false"; process.env.APP_ENV = "development";
  pool = new pg.Pool({ connectionString: target.href, max: 5 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSettlements, getSettlementBill } = await import("../lib/settlement-service.ts");
  const { postInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const { getPurchaseReceipts } = await import("../lib/purchase-receipts-service.ts");
  const { parsePurchaseReceiptsQuery } = await import("../lib/purchase-receipts-input.ts");
  const { GET } = await import("../app/api/purchasing/receipts/route.ts");
  const { COMPANY_ROLES } = await import("../lib/auth.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('收货工作台验证','TESTCOMPANY0000001')");
  const foreignCompany = await insert("INSERT INTO companies(name,tax_number) VALUES ('收货隔离公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('receipt-owner','收货验证所有者',0)"), displayName: "收货验证所有者" };
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active')", [companyId, actor.id]);
  const token = randomBytes(32).toString("base64url");
  await pool.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [createHash("sha256").update(token).digest("hex"), actor.id]);
  const cookie = `zhixu_session=${token}`;
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S-OLD','历史供应商')", [companyId]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,'W-OLD','历史仓库',1)", [companyId]);
  const product = code => insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES ($1,$2,'原始商品名称','件',0.13)", [companyId, code]);
  const purchase = data => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...data });
  const finance = data => mutateSettlements(db, companyId, actor, { companyId, requestId: randomUUID(), ...data });
  const body = (action, order, extra = {}) => ({ action, id: order.id, revision: order.revision, ...extra });
  const query = values => parsePurchaseReceiptsQuery(new URLSearchParams({ companyId: String(companyId), ...values }));
  const read = (values = {}, permissions = ["suppliers.read", "inventory.read", "reports.read"]) => getPurchaseReceipts(db, query(values), permissions);
  const http = (values = {}, authCookie = cookie) => GET(new Request(`http://localhost:3001/api/purchasing/receipts?${new URLSearchParams({ companyId: String(companyId), ...values })}`, { headers: { Cookie: authCookie } }));
  const received = [];
  const seedStart = performance.now();
  for (let i = 0; i < 100; i++) {
    const productId = await product(`HISTORY-${String(i).padStart(3, "0")}`);
    let order = (await purchase({ action: "create", supplierId, warehouseId, orderDate: "2015-01-01", lines: [{ productId, quantity: "3", unitPrice: "1.234567", taxRate: "0.13" }] })).order;
    order = (await purchase(body("approve", order))).order;
    for (const day of ["2015-01-02", "2020-01-02", "2025-01-02"]) {
      const result = await purchase(body("receive", order, { businessDate: day, lines: [{ purchaseOrderLineId: order.lines[0].id, quantity: "1", batchNumber: "ORIGINAL-BATCH" }] }));
      order = result.order; received.push({ ...result.receipt, productId, orderId: order.id });
    }
    if ((i + 1) % 25 === 0) console.log(`Seeded ${(i + 1) * 3} real service receipts across 2015/2020/2025`);
  }
  pass(`300 original receipt postings seeded through services in ${Math.round(performance.now() - seedStart)} ms`);
  const specialSupplier = await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'ZZ-LITERAL','百分比100%_\\供应商')", [companyId]);
  const specialProduct = await product("LITERAL%_\\SKU");
  let order = (await purchase({ action: "create", supplierId: specialSupplier, warehouseId, orderDate: "2025-01-01", lines: [{ productId: specialProduct, quantity: "100", unitPrice: "10", taxRate: "0" }] })).order;
  order = (await purchase(body("approve", order))).order;
  const received60 = await purchase(body("receive", order, { businessDate: "2025-01-03", lines: [{ purchaseOrderLineId: order.lines[0].id, quantity: "60", batchNumber: "CLOSE-BATCH" }] })); order = received60.order;
  const receiptId = received60.receipt.id, account = (await finance({ action: "create_account", code: "RECEIPT-BANK", name: "测试资金账户", accountType: "bank" })).account;
  let bill = (await finance({ action: "create_bill", sourceType: "purchase_receipt", sourceId: receiptId, businessDate: "2025-01-03", amount: "600.00" })).bill;
  bill = (await finance({ action: "pay", billId: bill.id, revision: bill.revision, accountId: account.id, businessDate: "2025-01-03", amount: "200.00" })).bill;
  order = (await purchase(body("close_remaining", order, { reason: "供应商确认剩余四十件终止" }))).order;
  const receiptLine = (await pool.query("SELECT id FROM purchase_receipt_lines WHERE receipt_id=$1", [receiptId])).rows[0].id;
  await postInventoryReturn(db, companyId, actor, { companyId, action: "post", sourceType: "purchase_receipt", sourceId: receiptId, requestId: randomUUID(), businessDate: "2025-01-04", reason: "已收货十件质量不符办理退货", lines: [{ sourceLineId: receiptLine, quantity: "10" }] }, applyReturnCredit);
  // Exercise genuinely paginated related records and a retained cancelled bill without fake summary totals.
  const relatedReceipt = received[0];
  for (let i = 0; i < 3; i++) await postInventoryReturn(db, companyId, actor, { companyId, action: "post", sourceType: "purchase_receipt", sourceId: relatedReceipt.id, requestId: randomUUID(), businessDate: "2025-01-03", reason: "分次退货核对独立关联分页", lines: [{ sourceLineId: (await pool.query("SELECT id FROM purchase_receipt_lines WHERE receipt_id=$1", [relatedReceipt.id])).rows[0].id, quantity: "0.1" }] }, applyReturnCredit);
  const smallBills = [];
  for (let i = 0; i < 3; i++) smallBills.push((await finance({ action: "create_bill", sourceType: "purchase_receipt", sourceId: relatedReceipt.id, businessDate: "2025-01-03", amount: "0.10" })).bill);
  await finance({ action: "cancel_bill", billId: smallBills[1].id, revision: smallBills[1].revision, reason: "保留撤销账单历史记录" });
  const fullReceipt = received[3], fullLine = (await pool.query("SELECT id FROM purchase_receipt_lines WHERE receipt_id=$1", [fullReceipt.id])).rows[0].id;
  await postInventoryReturn(db, companyId, actor, { companyId, action: "post", sourceType: "purchase_receipt", sourceId: fullReceipt.id, requestId: randomUUID(), businessDate: "2025-01-03", reason: "完整退回原收货批次一件", lines: [{ sourceLineId: fullLine, quantity: "1" }] }, applyReturnCredit);
  const refundReceipt = received[6], refundLine = (await pool.query("SELECT id FROM purchase_receipt_lines WHERE receipt_id=$1", [refundReceipt.id])).rows[0].id;
  let refundBill = (await finance({ action: "create_bill", sourceType: "purchase_receipt", sourceId: refundReceipt.id, businessDate: "2025-01-03", amount: "1.39" })).bill;
  const temporaryPayment = await finance({ action: "pay", billId: refundBill.id, revision: refundBill.revision, accountId: account.id, businessDate: "2025-01-03", amount: "0.50" });
  refundBill = (await finance({ action: "reverse_payment", billId: refundBill.id, revision: temporaryPayment.bill.revision, paymentId: temporaryPayment.payment.id, businessDate: "2025-01-03", reason: "原登记金额错误冲销重录" })).bill;
  refundBill = (await finance({ action: "pay", billId: refundBill.id, revision: refundBill.revision, accountId: account.id, businessDate: "2025-01-03", amount: "1.39" })).bill;
  await postInventoryReturn(db, companyId, actor, { companyId, action: "post", sourceType: "purchase_receipt", sourceId: refundReceipt.id, requestId: randomUUID(), businessDate: "2025-01-03", reason: "全额付款后退回部分原货", lines: [{ sourceLineId: refundLine, quantity: "0.4" }] }, applyReturnCredit);
  refundBill = await getSettlementBill(db, companyId, refundBill.id);
  const temporaryRefund = await finance({ action: "refund", billId: refundBill.id, revision: refundBill.revision, accountId: account.id, businessDate: "2025-01-03", amount: "0.20", reason: "登记实际收到供应商退款" });
  refundBill = (await finance({ action: "reverse_refund", billId: refundBill.id, revision: temporaryRefund.bill.revision, paymentId: temporaryRefund.payment.id, businessDate: "2025-01-03", reason: "原退款登记金额错误冲销" })).bill;
  refundBill = (await finance({ action: "refund", billId: refundBill.id, revision: refundBill.revision, accountId: account.id, businessDate: "2025-01-03", amount: "0.10", reason: "按真实收到款项重新登记" })).bill;
  await pool.query("UPDATE suppliers SET status='archived',name='当前供应商新名称' WHERE id=$1", [supplierId]);
  await pool.query("UPDATE warehouses SET status='archived' WHERE id=$1", [warehouseId]);
  await pool.query("UPDATE products SET status='archived',code='RENAMED',name='当前商品新名称' WHERE id=$1", [received[0].productId]);
  for (let i = 0; i < 105; i++) await insert("INSERT INTO suppliers(company_id,code,name) VALUES ($1,$2,'选项分页供应商')", [companyId, `A-${String(i).padStart(3, "0")}`]);
  const fingerprints = async () => {
    const result = {};
    for (const table of ["purchase_orders", "purchase_order_lines", "purchase_receipts", "purchase_receipt_lines", "purchase_order_versions", "purchase_requests", "inventory_documents", "inventory_document_lines", "inventory_movements", "inventory_balances", "inventory_returns", "inventory_return_lines", "settlement_bills", "settlement_payments", "settlement_return_credits", "settlement_credit_allocations", "invoice_requests", "audit_logs"]) {
      result[table] = (await pool.query(`SELECT COUNT(*)::text AS count,md5(COALESCE(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) AS hash FROM ${table} t`)).rows[0];
    }
    return result;
  };
  const before = await fingerprints();
  const all = [], first = await read({ pageSize: "100" });
  assert.equal(first.total, 301); assert.equal(first.summary.receiptCount, 301);
  for (let page = 1; page <= 4; page++) { const result = await read({ page: String(page), pageSize: "100" }); assert.equal(result.total, 301); all.push(...result.receipts); }
  assert.equal(new Set(all.map(r => r.id)).size, 301);
  const expected = (await pool.query("SELECT id FROM purchase_receipts WHERE company_id=$1 ORDER BY business_date DESC,id DESC", [companyId])).rows.map(r => r.id);
  assert.deepEqual(all.map(r => r.id), expected); assert.equal(all.at(-1).businessDate, "2015-01-02");
  assert.equal((await read({ page: "5", pageSize: "100" })).receipts.length, 0);
  pass("all 301 receipts across ten years page without truncation or duplicates in stable business-day/id order");
  const originalTotals = (await pool.query("SELECT SUM(amount_excluding_tax)::text AS net,SUM(tax_amount)::text AS tax,SUM(amount_including_tax)::text AS gross FROM purchase_receipt_lines WHERE company_id=$1", [companyId])).rows[0];
  assert.equal(first.summary.amountExcludingTax, originalTotals.net); assert.equal(first.summary.taxAmount, originalTotals.tax); assert.equal(first.summary.amountIncludingTax, originalTotals.gross);
  assert.equal((await read({ dateFrom: "2020-01-02", dateTo: "2020-01-02" })).total, 100);
  assert.equal((await read({ purchaseOrderId: String(received[0].orderId) })).total, 3);
  assert.equal((await read({ supplierId: String(supplierId) })).total, 300);
  pass("receipt date rather than PO date filters and frozen cumulative-rounding totals remain exact");
  assert.equal((await read({ q: "%" })).total, 1); assert.equal((await read({ q: "_" })).total, 1); assert.equal((await read({ q: "\\" })).total, 1);
  assert.equal((await read({ q: "HISTORY-000" })).total, 3);
  assert.equal((await read({ q: "' OR 1=1 --" })).total, 0);
  const historical = (await read({ id: String(received[0].id) })).receipt;
  assert.equal(historical.lines[0].productCode, "HISTORY-000"); assert.equal(historical.lines[0].productName, "原始商品名称"); assert.equal(historical.lines[0].unit, "件");
  assert.equal(historical.supplier.status, "archived"); assert.equal(historical.warehouse.status, "archived"); assert.equal(historical.supplier.name, "当前供应商新名称");
  pass("literal keyword searches and protected product snapshots survive current master rename/deactivation");
  const detail = (await read({ id: String(receiptId) })).receipt;
  assert.equal(detail.purchaseOrder.currentStatus, "closed"); assert.equal(detail.purchaseOrder.id, order.id); assert.equal(detail.inventoryDocument.id, received60.receipt.inventoryDocumentId);
  assert.equal(detail.amountIncludingTax, "600.00"); assert.equal(detail.returnState, "partial"); assert.equal(detail.lines[0].quantity, "60.000000"); assert.equal(detail.lines[0].returnedQuantity, "10.000000"); assert.equal(detail.lines[0].netReceivedQuantity, "50.000000"); assert.equal(detail.returnCount, 1); assert.equal(detail.billCount, 1);
  const bills = await read({ id: String(receiptId), section: "bills" }), canonicalBill = await getSettlementBill(db, companyId, bill.id);
  for (const key of ["amount", "creditAmount", "netAmount", "paidAmount", "remainingAmount", "refundDueAmount", "status", "revision"]) assert.equal(bills.bills[0][key], canonicalBill[key], key);
  assert.equal(bills.bills[0].netAmount, "500.00"); assert.equal(bills.bills[0].paidAmount, "200.00"); assert.equal(bills.bills[0].remainingAmount, "300.00");
  pass("closed PO receipt preserves original 60 and 600, exposes return10/net50 and real bill net500/paid200/due300");
  const r1 = await read({ id: String(relatedReceipt.id), section: "returns", pageSize: "2" }), r2 = await read({ id: String(relatedReceipt.id), section: "returns", pageSize: "2", page: "2" });
  assert.equal(r1.total, 3); assert.equal(r2.returns.length, 1); assert.equal(new Set([...r1.returns, ...r2.returns].map(r => r.id)).size, 3);
  const b1 = await read({ id: String(relatedReceipt.id), section: "bills", pageSize: "2" }), b2 = await read({ id: String(relatedReceipt.id), section: "bills", pageSize: "2", page: "2" });
  assert.equal(b1.total, 3); assert.equal(b2.bills.length, 1); const cancelled = [...b1.bills, ...b2.bills].find(b => b.id === smallBills[1].id); assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.remainingAmount, "0");
  assert.equal((await read({ returnState: "full" })).total, 1); assert.equal((await read({ returnState: "partial" })).total, 3); assert.equal((await read({ returnState: "none" })).total, 297);
  pass("return and bill child pages are independent, cancelled history retained, return states not inferred from PO closed status");
  const refundRead = (await read({ id: String(refundReceipt.id), section: "bills" })).bills[0];
  for (const key of ["amount", "creditAmount", "netAmount", "paidAmount", "remainingAmount", "refundDueAmount", "status", "revision"]) assert.equal(refundRead[key], refundBill[key], key);
  // Stored return apportions net and tax separately: 0.49 + 0.06, not ROUND(1.39 * 0.4).
  assert.equal(refundRead.status, "refund_due"); assert.equal(refundRead.creditAmount, "0.55"); assert.equal(refundRead.paidAmount, "1.29"); assert.equal(refundRead.remainingAmount, "0"); assert.equal(refundRead.refundDueAmount, "0.45");
  pass("bill projection matches all four signed payment/reversal/refund/refund-reversal events without invented settlements");
  const opts = await read({ optionsOnly: "1", supplierId: String(specialSupplier) }); assert.equal(opts.options.suppliers.length, 101); assert.equal(opts.optionTotals.suppliers, 107); assert.ok(opts.options.suppliers.some(s => s.id === specialSupplier));
  const searched = await read({ optionsOnly: "1", supplierQuery: "%_\\" }); assert.equal(searched.options.suppliers.length, 1); assert.equal(searched.options.suppliers[0].id, specialSupplier);
  pass("bounded historical option search reports its full count and recovers a selected item beyond first100");
  for (const section of [undefined, "returns", "bills"]) {
    await assert.rejects(read({ companyId: String(foreignCompany), id: String(receiptId), ...(section ? { section } : {}) }), e => e.status === 404);
  }
  assert.equal((await read({ companyId: String(foreignCompany) })).total, 0);
  assert.equal((await read({ supplierId: "2147483647" })).total, 0);
  pass("list/detail/children use genuine company-scoped receipt identities and reject cross-company source access");
  const permissions = ["suppliers.read", "inventory.read"];
  const noFinance = await read({ id: String(receiptId) }, permissions); assert.equal(noFinance.capabilities.canReadFinancial, false); assert.equal(Object.hasOwn(noFinance.receipt, "billCount"), false);
  await assert.rejects(read({ id: String(receiptId), section: "bills" }, permissions), e => e.status === 403);
  const ownerRole = COMPANY_ROLES.find(r => r.key === "owner"), savedPermissions = ownerRole.permissions;
  try {
    ownerRole.permissions = savedPermissions.filter(p => p !== "reports.read");
    const response = await http({ id: String(receiptId) }); assert.equal(response.status, 200); assert.equal(Object.hasOwn((await response.json()).receipt, "billCount"), false);
    assert.equal((await http({ id: String(receiptId), section: "bills" })).status, 403);
    for (const p of ["suppliers.read", "inventory.read"]) { ownerRole.permissions = savedPermissions.filter(x => x !== p); assert.equal((await http()).status, 403); }
  } finally { ownerRole.permissions = savedPermissions; }
  assert.equal((await http({}, "")).status, 401); assert.equal((await http({ companyId: String(foreignCompany) })).status, 403);
  pass("actual authenticated route checks each permission and omits even bill count without reports.read");
  for (const input of [{ pageSize: "101" }, { id: String(receiptId), section: "invalid" }, { dateFrom: "2025-02-29" }, { extra: "bad" }]) { const r = await http(input); assert.equal(r.status, 400); assert.equal((await r.json()).code, "invalid_purchase_receipt_query"); }
  const response = await http({ id: String(receiptId) }); assert.equal(response.status, 200); assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal((await response.json()).receipt.lines[0].unitPrice, "10.000000");
  assert.deepEqual(await fingerprints(), before);
  pass("all successful and rejected GETs preserve exact business/stock/finance/audit fingerprints and use no-store");
  console.log(JSON.stringify({ checks, receipts: 301, database: "isolated-only" }));
} catch (error) {
  console.error("Purchase receipt validation failed:", error.code, error.message, error.stack?.split("\n").slice(1, 5).join("\n")); process.exitCode = 1;
} finally {
  if (pool) await pool.end();
  if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end(); console.log("Removed only the exact isolated receipt-validation database.");
}
