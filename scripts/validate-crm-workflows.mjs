import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { createPreviewSnapshot, removePreviewSnapshot, validationProcessEnvironment } from "./validation-source-snapshot.mjs";

// A fresh database and a separate loopback server: never seed or clean user data.
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
process.loadEnvFile(resolve(repoRoot, ".env.local"));
const source = new URL(process.env.DATABASE_URL);
assert.ok(["localhost", "127.0.0.1", "::1"].includes(source.hostname), "validation only accepts a loopback PostgreSQL server");
assert.equal(source.port, "55432", "validation only accepts development PostgreSQL port 55432");
const runId = randomUUID().replaceAll("-", ""), databaseName = `zhixu_validation_http_${runId}`;
assert.match(databaseName, /^zhixu_validation_http_[a-f0-9]{32}$/);
const validation = new URL(source); validation.pathname = `/${databaseName}`;
const admin = new pg.Pool({ connectionString: source.toString() });
let testPool, child, childError, snapshot, createdDatabase = false;
const portOption = process.argv.find(value => value.startsWith("--port="));
const port = portOption ? Number(portOption.slice(7)) : 3003;
assert.ok(Number.isInteger(port) && port >= 3003 && port <= 3999, "validation port must be 3003-3999; 3001 and 3002 are reserved for developer/browser preview");
const base = `http://127.0.0.1:${port}`;
function temporaryPassword() {
  // Random hex with separators between every three random digits avoids the
  // password policy's four-identical-characters rule in generated test data.
  return "Qa!7-" + randomBytes(24).toString("hex").match(/.{3}/g).join("-");
}
const initialPassword = temporaryPassword();
const changedPassword = temporaryPassword();
let cookie = "", companyId = 0, passed = 0;
let output = "";
function checked(message) { passed++; console.log(`PASS ${message}`); }
async function api(path, payload, expected = 200, token = cookie, method = payload === undefined ? "GET" : "POST") {
  if (path === "/api/crm" && payload) payload = { requestId: randomUUID(), ...payload };
  const response = await fetch(`${base}${path}`, { method,
    headers: { Origin: base, Cookie: token, ...(payload === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), signal: AbortSignal.timeout(45000) });
  const data = await response.json();
  assert.equal(response.status, expected, `${path}: ${JSON.stringify(data)}`);
  return { response, data };
}
async function purchase(action, fields, expected = 200, token = cookie) {
  return (await api("/api/purchasing", { companyId, action, requestId: randomUUID(), ...fields }, expected, token)).data;
}
try {
  await new Promise((done, reject) => { const probe = createServer(); probe.once("error", reject); probe.listen(port, "127.0.0.1", () => probe.close(done)); });
  snapshot = await createPreviewSnapshot(repoRoot, runId);
  const originalTypes = await readFile(resolve(repoRoot, "next-env.d.ts"), "utf8");
  await admin.query(`CREATE DATABASE "${databaseName}"`); createdDatabase = true;
  child = spawn(process.execPath, [resolve(snapshot.snapshotRoot, "node_modules/next/dist/bin/next"), "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: snapshot.snapshotRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: validationProcessEnvironment({ DATABASE_URL: validation.toString(), ZHIXU_VALIDATION_MODE: "1", APP_ENV: "development",
      DEMO_MODE: "false", INITIAL_ADMIN_USERNAME: "workflow_admin", INITIAL_ADMIN_PASSWORD: initialPassword,
      AUTH_SECRET: randomBytes(32).toString("hex"), DATA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      LOCAL_STORAGE_PATH: resolve(snapshot.runRoot, "storage"), MIGRATIONS_PATH: resolve(snapshot.snapshotRoot, "drizzle-postgres"), DB_SSL_MODE: "disable",
      AUTH_TRUSTED_ORIGINS: `${base},http://localhost:${port}`, AUTH_COOKIE_SECURE: "false",
      NEXT_TELEMETRY_DISABLED: "1" }),
  });
  child.once("error", error => { childError = error; });
  child.stdout.on("data", data => { output = (output + data).slice(-12000); });
  child.stderr.on("data", data => { output = (output + data).slice(-12000); });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (childError) throw childError;
    if (child.exitCode != null) throw new Error(`Validation server exited ${child.exitCode}`);
    try { const response = await fetch(`${base}/api/ready`, { signal: AbortSignal.timeout(4000) }); if (response.ok) { ready = true; break; } } catch { /* compiling */ }
    await delay(500);
  }
  assert.ok(ready, "isolated server must become ready");
  testPool = new pg.Pool({ connectionString: validation.toString() });
  const login = await api("/api/auth/login", { username: "workflow_admin", password: initialPassword });
  cookie = login.response.headers.get("set-cookie").split(";")[0];
  const userId = login.data.user.id;
  assert.equal(login.data.user.mustChangePassword, true);
  const changed = await api("/api/auth/change-password", { currentPassword: initialPassword, newPassword: changedPassword });
  cookie = changed.response.headers.get("set-cookie").split(";")[0];
  assert.equal(changed.data.user.mustChangePassword, false);
  assert.deepEqual(changed.data.companies, []);
  const created = await api("/api/companies", { name: "业务流程虚构测试公司", taxNumber: "TEST00000000000701" }, 201);
  companyId = created.data.company.id;
  const membership = (await testPool.query("SELECT role FROM company_members WHERE company_id=$1 AND user_id=$2", [companyId, userId])).rows;
  assert.deepEqual(membership, [{ role: "owner" }]);
  checked("fresh administrator changes password and creates the first company with owner permissions");
  const supplier = (await testPool.query("INSERT INTO suppliers(company_id,code,name) VALUES($1,'VALID-SUP','验证供应商') RETURNING id", [companyId])).rows[0].id;
  const warehouse = (await testPool.query("INSERT INTO warehouses(company_id,code,name) VALUES($1,'VALID-WH','验证仓库') RETURNING id", [companyId])).rows[0].id;
  const product = (await testPool.query("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES($1,'VALID-SKU','验证零件','个',0.13) RETURNING id", [companyId])).rows[0].id;
  const foreignCompany = (await testPool.query("INSERT INTO companies(name,tax_number) VALUES('隔离验证公司','TESTPUBLIC00000014') RETURNING id")).rows[0].id;
  const foreignProduct = (await testPool.query("INSERT INTO products(company_id,code,name,unit) VALUES($1,'FOREIGN','另一公司商品','个') RETURNING id", [foreignCompany])).rows[0].id;
  const orderDate = "2026-01-15";
  const createFields = { supplierId: supplier, warehouseId: warehouse, orderDate, lines: [{ productId: product, quantity: "10", unitPrice: "10.25", taxRate: "0.13" }] };
  const createRequest = { companyId, action: "create", requestId: randomUUID(), ...createFields };
  const po = (await api("/api/purchasing", createRequest, 201)).data.order;
  assert.equal(po.status, "draft"); assert.equal(Number(po.amountIncludingTax), 115.83);
  const replay = (await api("/api/purchasing", createRequest)).data;
  assert.equal(replay.replayed, true); assert.equal(replay.order.id, po.id);
  checked("purchase creation snapshots products and retries never duplicate the order");
  await purchase("create", { ...createFields, lines: [{ productId: foreignProduct, quantity: "1", unitPrice: "1" }] }, 409);
  assert.equal((await testPool.query("SELECT COUNT(*)::integer AS n FROM purchase_orders WHERE company_id=$1", [companyId])).rows[0].n, 1);
  checked("cross-company product is rejected and the failed transaction leaves no draft");
  await purchase("receive", { id: po.id, revision: po.revision, businessDate: orderDate, lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "1" }] }, 409);
  const approved = (await purchase("approve", { id: po.id, revision: po.revision })).order;
  const receiptRequest = { companyId, action: "receive", requestId: randomUUID(), id: po.id, revision: approved.revision, businessDate: orderDate, lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "4" }] };
  const partial = (await api("/api/purchasing", receiptRequest)).data.order;
  assert.equal(partial.status, "partial_received"); assert.equal(Number(partial.receivedQuantity), 4);
  assert.equal((await api("/api/purchasing", receiptRequest)).data.replayed, true);
  const balance = async () => Number((await testPool.query("SELECT quantity_on_hand FROM inventory_balances WHERE company_id=$1 AND product_id=$2", [companyId, product])).rows[0]?.quantity_on_hand ?? 0);
  assert.equal(await balance(), 4);
  checked("approval is required; partial receipt posts stock once despite duplicate request");
  await purchase("receive", { id: po.id, revision: partial.revision, businessDate: orderDate, lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "7" }] }, 409);
  assert.equal(await balance(), 4);
  const complete = (await purchase("receive", { id: po.id, revision: partial.revision, businessDate: orderDate, lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "6" }] })).order;
  assert.equal(complete.status, "received"); assert.equal(await balance(), 10);
  assert.equal(complete.receipts.length, 2);
  await purchase("cancel", { id: po.id, revision: complete.revision, reason: "不允许取消入库单据" }, 409);
  checked("over-receipt rolls back; remaining receipt completes; posted stock cannot be cancelled");
  const viewer = (await testPool.query("INSERT INTO users(username,display_name,password_hash,must_change_password,role) SELECT 'workflow_viewer','验证只读',password_hash,0,'viewer' FROM users WHERE id=$1 RETURNING id", [userId])).rows[0].id;
  await testPool.query("INSERT INTO company_members(company_id,user_id,role) VALUES($1,$2,'viewer')", [companyId, viewer]);
  const viewerLogin = await api("/api/auth/login", { username: "workflow_viewer", password: changedPassword });
  const viewerCookie = viewerLogin.response.headers.get("set-cookie").split(";")[0];
  await api(`/api/purchasing?companyId=${companyId}` , undefined, 200, viewerCookie);
  await purchase("create", createFields, 403, viewerCookie);
  await api(`/api/purchasing?companyId=${foreignCompany}`, undefined, 403);
  checked("read-only user cannot create; even platform admin cannot read an unjoined company");
  const group = (await testPool.query("INSERT INTO customer_groups(company_id,code,name) VALUES($1,'VALID-CG','验证客户组') RETURNING id", [companyId])).rows[0].id;
  const customer = (await testPool.query("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES($1,$2,'VALID-C','验证客户') RETURNING id", [companyId, group])).rows[0].id;
  const salesBody = { companyId, customerId: customer, orderDate, taxRate: 0.13, items: [{ productId: product, productName: "验证零件", quantity: "2", unitPrice: "113" }] };
  const sales = (await api("/api/orders", salesBody, 201)).data.order;
  assert.equal(sales.amountIncludingTax, 226); assert.equal(sales.taxAmount, 26); assert.equal(sales.items[0].productId, product);
  const detail = (await api(`/api/orders/${sales.id}`)).data.order;
  assert.equal(detail.items[0].productId, product); assert.equal(detail.items[0].productCode, "VALID-SKU");
  await api("/api/orders", { ...salesBody, items: [{ ...salesBody.items[0], productId: foreignProduct }] }, 409);
  await api("/api/orders", { ...salesBody, items: [{ ...salesBody.items[0], amountIncludingTax: 1 }] }, 400);
  assert.equal(await balance(), 10, "an order is not a shipment");
  checked("sales product lines preserve SKU; exact totals, cross-company and amount-tampering checks pass; order does not change stock");
  const fulfillment = (await api(`/api/sales-fulfillment?companyId=${companyId}&id=${sales.id}`)).data.order;
  const shipmentRequest = { companyId, action: "ship", requestId: randomUUID(), id: sales.id, revision: fulfillment.revision,
    warehouseId: warehouse, businessDate: orderDate, lines: [{ orderItemId: detail.items[0].id, quantity: "1" }] };
  const firstShipment = (await api("/api/sales-fulfillment", shipmentRequest)).data;
  assert.equal(firstShipment.order.fulfillmentStatus, "partial_shipped"); assert.equal(await balance(), 9);
  assert.equal((await api("/api/sales-fulfillment", shipmentRequest)).data.replayed, true);
  assert.equal(await balance(), 9);
  await api("/api/sales-fulfillment", { ...shipmentRequest, requestId: randomUUID(), revision: firstShipment.order.revision,
    lines: [{ orderItemId: detail.items[0].id, quantity: "2" }] }, 409);
  assert.equal(await balance(), 9);
  checked("actual sales issue deducts stock; retries do not deduct twice; overshipment rolls back");
  const postedCorrection = await api(`/api/orders/${sales.id}`, { revision: firstShipment.order.revision,
    reason: "验证已出库不能改订单", customerOrderNumber: "INVALID-POSTED-EDIT" }, 409, cookie, "PUT");
  assert.equal(postedCorrection.data.code, "shipment_posted");
  const postedCancellation = await api(`/api/orders/${sales.id}`, { revision: firstShipment.order.revision,
    reason: "验证已出库不能取消" }, 409, cookie, "DELETE");
  assert.equal(postedCancellation.data.code, "shipment_posted");
  const fullyShipped = (await api("/api/sales-fulfillment", { ...shipmentRequest, requestId: randomUUID(), revision: firstShipment.order.revision })).data.order;
  assert.equal(fullyShipped.fulfillmentStatus, "shipped"); assert.equal(await balance(), 8);
  assert.equal(fullyShipped.shipments.length, 2);
  await api(`/api/sales-fulfillment?companyId=${foreignCompany}`, undefined, 403);
  await api("/api/sales-fulfillment", { ...shipmentRequest, requestId: randomUUID(), revision: fullyShipped.revision }, 403, viewerCookie);
  checked("posted orders cannot be silently edited/cancelled; remaining issue completes with tenant and role checks");
  const oldSales = (await api("/api/orders", { ...salesBody, orderDate: "2016-01-15", items: [{ ...salesBody.items[0], quantity: "1", unitPrice: "11.30" }] }, 201)).data.order;
  await api("/api/orders", { ...salesBody, orderDate: "2021-03-20", items: [{ ...salesBody.items[0], quantity: "1", unitPrice: "22.60" }] }, 201);
  const pending = (await api("/api/orders", { ...salesBody, orderDate: "2022-03-20" }, 201)).data.order;
  await testPool.query("UPDATE orders SET status='pending_review' WHERE id=$1", [pending.id]);
  const report = (await api(`/api/reports?companyId=${companyId}&dateFrom=2016-01-01&dateTo=2026-12-31&granularity=year`)).data;
  assert.equal(report.totals.orderCount, 3); assert.equal(report.totals.sales, 259.9);
  assert.deepEqual(report.buckets.map(row => row.period), ["2016", "2021", "2026"]);
  assert.equal(report.products[0].unit, "个");
  await api(`/api/reports?companyId=${companyId}&granularity=constructor`, undefined, 400);
  const csv = await fetch(`${base}/api/reports/export`, { method: "POST", headers: { Origin: base, Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ companyId, type: "orders", dateFrom: "2016-01-01", dateTo: "2016-12-31" }) });
  assert.equal(csv.status, 200);
  const csvBytes = new Uint8Array(await csv.arrayBuffer());
  assert.deepEqual(Array.from(csvBytes.slice(0, 3)), [239, 187, 191]);
  const csvText = new TextDecoder().decode(csvBytes);
  assert.ok(csvText.includes("验证客户") && csvText.includes(oldSales.orderNumber));
  assert.ok(!csvText.includes(sales.orderNumber));
  checked("ten-year history groups by business year, excludes unapproved orders, preserves units and exports scoped UTF-8 CSV");
  const settle = async (action, fields, expected = 200, token = cookie) => (await api("/api/settlements", { companyId, action, requestId: randomUUID(), ...fields }, expected, token)).data;
  const account = (await settle("create_account", { code: "TEST-CASH", name: "验证资金账户", accountType: "cash" })).account;
  let receivable = (await settle("create_bill", { sourceType: "sales_order", sourceId: sales.id, businessDate: orderDate, amount: "226.00" })).bill;
  assert.equal(receivable.sourceInventoryDocumentId, null);
  await settle("create_bill", { sourceType: "sales_order", sourceId: sales.id, businessDate: orderDate, amount: "0.01" }, 409);
  const payRequest = { companyId, action: "pay", requestId: randomUUID(), billId: receivable.id, revision: receivable.revision, accountId: account.id, businessDate: orderDate, amount: "100.00" };
  const paymentOne = (await api("/api/settlements", payRequest)).data;
  receivable = paymentOne.bill;
  assert.equal(receivable.status, "partial"); assert.equal(Number(receivable.remainingAmount), 126);
  assert.equal((await api("/api/settlements", payRequest)).data.replayed, true);
  await settle("pay", { billId: receivable.id, revision: receivable.revision, accountId: account.id, businessDate: orderDate, amount: "126.01" }, 409);
  const paymentTwo = await settle("pay", { billId: receivable.id, revision: receivable.revision, accountId: account.id, businessDate: orderDate, amount: "126.00" });
  receivable = paymentTwo.bill;
  assert.equal(receivable.status, "settled");
  assert.equal((await api(`/api/orders/${sales.id}`)).data.order.paymentStatus, "paid");
  checked("confirmed receivable cannot exceed source; partial payments, retry and exact remaining settlement update order payment status");
  await settle("cancel_bill", { billId: receivable.id, revision: receivable.revision, reason: "不可直接撤销已收款" }, 409);
  receivable = (await settle("reverse_payment", { billId: receivable.id, revision: receivable.revision, paymentId: paymentOne.payment.id, businessDate: orderDate, reason: "录入金额核对更正" })).bill;
  assert.equal(receivable.status, "partial"); assert.equal(Number(receivable.paidAmount), 126);
  await settle("reverse_payment", { billId: receivable.id, revision: receivable.revision, paymentId: paymentOne.payment.id, businessDate: orderDate, reason: "验证不允许重复冲销" }, 409);
  receivable = (await settle("reverse_payment", { billId: receivable.id, revision: receivable.revision, paymentId: paymentTwo.payment.id, businessDate: orderDate, reason: "核实原收款未发生" })).bill;
  assert.equal(receivable.payments.length, 4); assert.equal(Number(receivable.paidAmount), 0);
  receivable = (await settle("cancel_bill", { billId: receivable.id, revision: receivable.revision, reason: "原确认有误冲销后撤销" })).bill;
  assert.equal(receivable.status, "cancelled"); assert.equal(Number(receivable.remainingAmount), 0);
  assert.equal((await api(`/api/orders/${sales.id}`)).data.order.paymentStatus, "unpaid");
  const oldBill = (await settle("create_bill", { sourceType: "sales_order", sourceId: oldSales.id, businessDate: orderDate, amount: "11.30" })).bill;
  const oldDetail = (await api(`/api/orders/${oldSales.id}`)).data.order;
  assert.ok(oldDetail.correctionBlockedReason);
  assert.equal((await api(`/api/orders/${oldSales.id}`, { revision: oldDetail.revision, customerOrderNumber: "INVALID-BILLED-EDIT", reason: "验证账款来源锁定" }, 409, cookie, "PUT")).data.code, "settlement_posted");
  await settle("pay", { billId: oldBill.id, revision: oldBill.revision, accountId: account.id, businessDate: orderDate, amount: "1.00" }, 403, viewerCookie);
  checked("payment reversal is append-only and once-only; cancellation requires zero net cash; billed source cannot be rewritten");
  const sources = (await api(`/api/settlements?companyId=${companyId}`)).data.sources;
  const payableSource = sources.find(row => row.sourceType === "purchase_receipt");
  assert.ok(payableSource);
  let payable = (await settle("create_bill", { sourceType: "purchase_receipt", sourceId: payableSource.id, businessDate: orderDate, amount: payableSource.availableAmount })).bill;
  const payableReceiptDocument = (await testPool.query("SELECT inventory_document_id FROM purchase_receipts WHERE company_id=$1 AND id=$2", [companyId, payableSource.id])).rows[0].inventory_document_id;
  assert.equal(payable.sourceInventoryDocumentId, Number(payableReceiptDocument));
  payable = (await settle("pay", { billId: payable.id, revision: payable.revision, accountId: account.id, businessDate: orderDate, amount: payable.amount })).bill;
  assert.equal(payable.direction, "payable"); assert.equal(payable.status, "settled");
  const actualAccount = (await api(`/api/settlements?companyId=${companyId}`)).data.accounts[0];
  assert.equal(Number(actualAccount.recordedInflow), 0); assert.equal(Number(actualAccount.recordedOutflow), Number(payable.amount));
  assert.equal(Number(actualAccount.recordedNetMovement), -Number(payable.amount));
  checked("real purchase receipt creates payable; payment reconciles recorded account cash movements without bank calls");
  const contactRequest = { companyId, entity: "contact", action: "create", requestId: randomUUID(), customerId: customer, name: "验证联系人", phone: "", email: "" };
  const contact = (await api("/api/crm", contactRequest, 201)).data.record;
  let opportunity = (await api("/api/crm", { companyId, entity: "opportunity", action: "create", customerId: customer, contactId: contact.id,
    title: "验证销售商机", expectedAmount: "1000.00", expectedCloseDate: "2026-12-31", nextFollowUpDate: orderDate }, 201)).data.record;
  const task = (await api("/api/crm", { companyId, entity: "activity", action: "create", opportunityId: opportunity.id, kind: "task", subject: "确认客户需求",
    occurredDate: orderDate, dueDate: "2026-01-16" }, 201)).data.record;
  const completeTaskRequest = { companyId, entity: "activity", action: "complete", requestId: randomUUID(), id: task.id, revision: task.revision,
    completionNote: "电话沟通并确认需求", reason: "已完成客户需求跟进" };
  const completedTask = (await api("/api/crm", completeTaskRequest, 200, cookie, "PATCH")).data.record;
  assert.equal(completedTask.taskStatus, "done");
  const crmCounts = async () => (await testPool.query(`SELECT (SELECT count(*)::int FROM crm_contacts WHERE company_id=$1) AS contacts,
    (SELECT count(*)::int FROM crm_record_versions WHERE company_id=$1) AS versions,
    (SELECT count(*)::int FROM audit_logs WHERE company_id=$1) AS audits,
    (SELECT count(*)::int FROM crm_mutation_requests WHERE company_id=$1) AS receipts`, [companyId])).rows[0];
  const beforeCrmRetry = await crmCounts();
  const contactRetry = (await api("/api/crm", contactRequest)).data;
  assert.equal(contactRetry.replayed, true); assert.equal(contactRetry.record.id, contact.id);
  const taskRetry = (await api("/api/crm", completeTaskRequest, 200, cookie, "PATCH")).data;
  assert.equal(taskRetry.replayed, true); assert.equal(taskRetry.record.revision, completedTask.revision);
  const changedRetry = (await api("/api/crm", { ...contactRequest, name: "同请求编号不同联系人" }, 409)).data;
  assert.equal(changedRetry.code, "crm_request_conflict"); assert.deepEqual(await crmCounts(), beforeCrmRetry);
  checked("real HTTP CRM creation and completion replay committed responses without duplicate rows, versions or audit entries");
  for (const stage of ["contacted", "qualified", "proposal", "won"]) {
    opportunity = (await api("/api/crm", { companyId, entity: "opportunity", action: "progress", id: opportunity.id, revision: opportunity.revision,
      stage, reason: "验证商机实际推进" }, 200, cookie, "PATCH")).data.record;
  }
  assert.equal(opportunity.stage, "won");
  const history = (await api(`/api/crm?companyId=${companyId}&entity=opportunity&id=${opportunity.id}`)).data;
  assert.equal(history.versions.length, 5); assert.equal(history.activities.length, 1);
  assert.equal((await api(`/api/reports?companyId=${companyId}`)).data.totals.sales, 259.9, "winning an opportunity must not fabricate sales revenue");
  await api("/api/crm", { companyId, entity: "contact", action: "create", customerId: customer, name: "只读越权" }, 403, viewerCookie);
  await api(`/api/crm?companyId=${foreignCompany}`, undefined, 403);
  checked("CRM contact, opportunity, follow-up completion and stage versions are connected; winning alone creates no order or revenue");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const quoteAction = async (action, fields, expected = 200, token = cookie) => (await api("/api/quotations", { companyId, action, requestId: randomUUID(), ...(action === "create" ? {} : { reason: "验证报价流程操作" }), ...fields }, expected, token)).data;
  let quote = (await quoteAction("create", { customerId: customer, opportunityId: opportunity.id, quoteDate: today, validUntil: today, taxRate: "0.13",
    lines: [{ productId: product, unit: "个", quantity: "2", unitPrice: "56.50" }] }, 201)).quotation;
  await quoteAction("convert", { id: quote.id, revision: quote.revision, orderDate: today }, 409);
  quote = (await quoteAction("submit", { id: quote.id, revision: quote.revision })).quotation;
  quote = (await quoteAction("approve", { id: quote.id, revision: quote.revision })).quotation;
  const convertRequest = { companyId, action: "convert", requestId: randomUUID(), id: quote.id, revision: quote.revision, orderDate: today, reason: "客户确认报价转单" };
  quote = (await api("/api/quotations", convertRequest)).data.quotation;
  assert.equal(quote.status, "converted"); assert.equal((await api("/api/quotations", convertRequest)).data.replayed, true);
  const quotedOrder = (await api(`/api/orders/${quote.convertedOrderId}`)).data.order;
  assert.equal(quotedOrder.amountIncludingTax, 113); assert.equal(quotedOrder.items[0].productId, product);
  assert.equal(await balance(), 8, "quotation conversion must not ship inventory");
  await api(`/api/quotations?companyId=${foreignCompany}`, undefined, 403);
  checked("customer opportunity -> quotation -> submit -> approve -> one real order is connected without inventing inventory or cash");
  let returnBill = (await settle("create_bill", { sourceType: "sales_order", sourceId: sales.id, businessDate: orderDate, amount: "226.00" })).bill;
  const paidReturnBill = await settle("pay", { billId: returnBill.id, revision: returnBill.revision, accountId: account.id, businessDate: "2026-01-16", amount: "226.00" });
  returnBill = paidReturnBill.bill;
  const shipmentSource = (await api(`/api/returns?companyId=${companyId}&sourceType=sales_shipment&sourceId=${firstShipment.shipment.id}`)).data.source;
  const returnRequest = { companyId, action: "post", requestId: randomUUID(), sourceType: "sales_shipment", sourceId: firstShipment.shipment.id,
    businessDate: "2026-01-15", reason: "客户退回原单商品", lines: [{ sourceLineId: shipmentSource.lines[0].id, quantity: "1" }] };
  const backdatedReturn = await api("/api/returns", returnRequest, 409);
  assert.equal(backdatedReturn.data.code, "return_before_settlement"); assert.equal(await balance(), 8);
  assert.equal((await testPool.query("SELECT COUNT(*)::integer n FROM inventory_returns")).rows[0].n, 0);
  returnRequest.requestId = randomUUID(); returnRequest.businessDate = "2026-01-16";
  const salesReturn = (await api("/api/returns", returnRequest)).data.returnDocument;
  assert.equal(salesReturn.financialStatus, "credited"); assert.equal(Number(salesReturn.financial.amount), 113);
  assert.equal(await balance(), 9); assert.equal((await api("/api/returns", returnRequest)).data.replayed, true); assert.equal(await balance(), 9);
  await api("/api/returns", { ...returnRequest, requestId: randomUUID() }, 409);
  returnBill = (await api(`/api/settlements?companyId=${companyId}&id=${returnBill.id}`)).data.bill;
  assert.equal(returnBill.status, "refund_due"); assert.equal(Number(returnBill.creditAmount), 113); assert.equal(Number(returnBill.refundDueAmount), 113);
  assert.equal((await api(`/api/sales-fulfillment?companyId=${companyId}&id=${sales.id}`)).data.order.fulfillmentStatus, "shipped");
  checked("return posts original stock and immutable credit atomically; financial date failure rolls back stock; retries/overreturns cannot double-credit or reopen shipment quota");
  const refundRequest = { companyId, action: "refund", requestId: randomUUID(), billId: returnBill.id, revision: returnBill.revision, accountId: account.id,
    businessDate: "2026-01-16", amount: "60.00", reason: "客户退货分次退款" };
  const partialRefund = (await api("/api/settlements", refundRequest)).data;
  returnBill = partialRefund.bill; assert.equal(Number(returnBill.refundDueAmount), 53);
  assert.equal((await api("/api/settlements", refundRequest)).data.replayed, true);
  await settle("refund", { ...refundRequest, requestId: randomUUID(), revision: returnBill.revision, amount: "53.01" }, 409);
  returnBill = (await settle("reverse_refund", { billId: returnBill.id, revision: returnBill.revision, paymentId: partialRefund.payment.id,
    businessDate: "2026-01-16", reason: "退款录入有误重记" })).bill;
  assert.equal(Number(returnBill.refundDueAmount), 113);
  const finalRefund = await settle("refund", { ...refundRequest, requestId: randomUUID(), revision: returnBill.revision, amount: "113.00" });
  returnBill = finalRefund.bill;
  assert.equal(returnBill.status, "settled"); assert.equal(Number(returnBill.netAmount), 113); assert.equal(Number(returnBill.paidAmount), 113);
  await settle("reverse_payment", { billId: returnBill.id, revision: returnBill.revision, paymentId: paidReturnBill.payment.id,
    businessDate: "2026-01-16", reason: "不可冲销造成负数" }, 409);
  await settle("cancel_bill", { billId: returnBill.id, revision: returnBill.revision, reason: "不可撤销真实贷项" }, 409);
  await settle("refund", { ...refundRequest, requestId: randomUUID(), revision: returnBill.revision, amount: "1.00" }, 403, viewerCookie);
  await assert.rejects(testPool.query("UPDATE settlement_return_credits SET amount=0 WHERE return_id=$1", [salesReturn.id]), error => error.code === "55000");
  await assert.rejects(testPool.query("DELETE FROM settlement_payments WHERE id=$1", [finalRefund.payment.id]), error => error.code === "55000");
  checked("partial refund, refund reversal and retry preserve real cash history; over-refund/negative reversal/credited cancellation are blocked by service and immutable database guards");
  const purchaseReturnSource = (await api(`/api/returns?companyId=${companyId}&sourceType=purchase_receipt&sourceId=${payableSource.id}`)).data.source;
  const purchaseReturn = (await api("/api/returns", { companyId, action: "post", requestId: randomUUID(), sourceType: "purchase_receipt", sourceId: payableSource.id,
    businessDate: "2026-01-16", reason: "供应商接收退回商品", lines: [{ sourceLineId: purchaseReturnSource.lines[0].id, quantity: "1" }] })).data.returnDocument;
  assert.equal(await balance(), 8); assert.equal(purchaseReturn.financialStatus, "credited");
  payable = (await api(`/api/settlements?companyId=${companyId}&id=${payable.id}`)).data.bill;
  assert.equal(payable.status, "refund_due"); assert.equal(payable.refundDueAmount, purchaseReturn.amountIncludingTax);
  payable = (await settle("refund", { billId: payable.id, revision: payable.revision, accountId: account.id, businessDate: "2026-01-16",
    amount: payable.refundDueAmount, reason: "收到供应商退货退款" })).bill;
  assert.equal(payable.status, "settled");
  const finalAccount = (await api(`/api/settlements?companyId=${companyId}`)).data.accounts[0];
  assert.equal(Number(finalAccount.recordedInflow), 226 + Number(purchaseReturn.amountIncludingTax));
  assert.equal(Number(finalAccount.recordedOutflow), Number(payable.amount) + 113);
  checked("purchase return reduces original stock/payable and supplier refund becomes cash inflow, not a sales receipt");
  const audit = await testPool.query("SELECT COUNT(*)::integer AS n FROM audit_logs WHERE company_id=$1 AND entity_type='purchase_order'", [companyId]);
  assert.equal(audit.rows[0].n, 4);
  checked("create, approve and two receipts each have one audit record; rejected/replayed commands add none");
  assert.equal(await readFile(resolve(repoRoot, "next-env.d.ts"), "utf8"), originalTypes, "workflow validation must not rewrite original next-env.d.ts");
  const isolatedTypes = await readFile(resolve(snapshot.snapshotRoot, "next-env.d.ts"), "utf8");
  assert.ok(isolatedTypes.includes(".next-preview"));
  checked("workflow Next cache and generated types stay inside isolated snapshot; original dev types are unchanged");
  console.log(`SUCCESS: ${passed} workflow checks passed; user database was not changed.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  console.error(output.split("\n").slice(-40).join("\n").replaceAll(initialPassword, "[redacted]").replaceAll(changedPassword, "[redacted]").replaceAll(validation.toString(), "[test database]"));
  process.exitCode = 1;
} finally {
  if (child?.pid && child.exitCode == null) {
    // Only this script's child process tree is stopped, never the user's dev server.
    const stop = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    const stopped = await new Promise((done, reject) => { stop.once("error", reject); stop.once("exit", done); });
    if (stopped !== 0 && child.exitCode == null) throw new Error("Validation child did not stop; exact snapshot/database retained for safe recovery");
    for (let attempt = 0; attempt < 30 && child.exitCode == null; attempt++) await delay(100);
    if (child.exitCode == null) throw new Error("Validation child exit unconfirmed; cleanup will not remove a running instance");
  }
  if (testPool) await testPool.end();
  if (createdDatabase) {
    await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
    console.log("Removed exact isolated workflow database.");
  }
  await admin.end();
  if (snapshot) { await removePreviewSnapshot(snapshot); console.log("Removed exact workflow source snapshot; shared dependencies untouched."); }
}
