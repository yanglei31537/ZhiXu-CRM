import assert from "node:assert/strict";
import pg from "pg";

assert.equal(process.argv.length, 3);
const name = process.argv[2].replace(/^--database=/, "");
assert.match(name, /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && url.port === "55432");
url.pathname = `/${name}`;
const pool = new pg.Pool({ connectionString: url.href, max: 1 }), client = await pool.connect();
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const query = async (sql, values = []) => (await client.query(sql, values)).rows;
  const companies = await query("SELECT id FROM companies WHERE name='仅生产隔离验收·虚构企业'");
  assert.equal(companies.length, 1); const companyId = companies[0].id;
  const orders = await query("SELECT id,revision,payment_status,amount_including_tax::text FROM orders WHERE company_id=$1 AND order_number LIKE 'SHIP-PAY-%'", [companyId]);
  assert.equal(orders.length, 1); const order = orders[0];
  assert.equal(order.revision, 3); assert.equal(order.payment_status, "unpaid"); assert.equal(order.amount_including_tax, "100.00");
  const lines = await query("SELECT product_id,product_name,quantity::text FROM order_items WHERE company_id=$1 AND order_id=$2", [companyId, order.id]);
  assert.equal(lines.length, 1); assert.equal(lines[0].product_name, "发货收款验收·成交历史名称（虚构）"); assert.equal(lines[0].quantity, "10.0000");
  const shipments = await query("SELECT s.id,l.quantity::text,l.batch_number FROM sales_shipments s JOIN sales_shipment_lines l ON l.shipment_id=s.id AND l.company_id=s.company_id WHERE s.company_id=$1 AND s.order_id=$2", [companyId, order.id]);
  assert.equal(shipments.length, 1); assert.equal(shipments[0].quantity, "4.000000"); assert.equal(shipments[0].batch_number, "PROD-RAW-1");
  const stock = await query("SELECT quantity_on_hand::text,average_cost::text FROM inventory_balances WHERE company_id=$1 AND product_id=$2 AND batch_number='PROD-RAW-1'", [companyId, lines[0].product_id]);
  assert.deepEqual(stock, [{ quantity_on_hand: "96.000000", average_cost: "2.500000" }]);
  const accounts = await query("SELECT id FROM cash_accounts WHERE company_id=$1", [companyId]); assert.equal(accounts.length, 1);
  const bills = await query("SELECT id,revision,status,amount::text FROM settlement_bills WHERE company_id=$1 AND order_id=$2", [companyId, order.id]);
  assert.equal(bills.length, 1); assert.equal(bills[0].revision, 1); assert.equal(bills[0].status, "open"); assert.equal(bills[0].amount, "100.00");
  const fences = await query("SELECT module,actor_user_id,request_id FROM operation_request_fences WHERE company_id=$1 ORDER BY id", [companyId]);
  assert.equal(fences.length, 2); assert.deepEqual(fences.map(row => row.module), ["sales_fulfillment", "settlements"]);
  for (const fence of fences) {
    const table = fence.module === "sales_fulfillment" ? "sales_fulfillment_requests" : "settlement_requests";
    assert.equal((await query(`SELECT id FROM ${table} WHERE company_id=$1 AND actor_user_id=$2 AND request_id=$3`, [companyId, fence.actor_user_id, fence.request_id])).length, 0);
    assert.equal((await query("SELECT id FROM audit_logs WHERE company_id=$1 AND actor_user_id=$2 AND action='stop_operation_request' AND entity_id=$3", [companyId, fence.actor_user_id, fence.request_id])).length, 1);
  }
  assert.deepEqual((await query("SELECT action FROM sales_fulfillment_requests WHERE company_id=$1 ORDER BY id", [companyId])).map(row => row.action), ["bind_product", "ship"]);
  assert.deepEqual((await query("SELECT action FROM settlement_requests WHERE company_id=$1 ORDER BY id", [companyId])).map(row => row.action), ["create_account", "create_bill"]);
  const counts = {};
  for (const table of ["inventory_documents", "inventory_movements", "settlement_payments", "invoice_requests", "production_issues", "inventory_returns"]) counts[table] = (await query(`SELECT count(*)::integer n FROM ${table} WHERE company_id=$1`, [companyId]))[0].n;
  assert.deepEqual(counts, { inventory_documents: 2, inventory_movements: 3, settlement_payments: 0, invoice_requests: 0, production_issues: 0, inventory_returns: 0 });
  console.log(JSON.stringify({ status: "PASS", readOnly: true, faultsBeforeProcessingSafelyStopped: fences.length, committedShipmentCount: shipments.length, committedAccountCount: accounts.length, newBillAfterStop: bills[0], stock, counts, actualBankOperation: false, customerDatabaseTouched: false }, null, 2));
} finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); await pool.end(); }
