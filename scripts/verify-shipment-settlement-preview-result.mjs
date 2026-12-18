import assert from "node:assert/strict";
import pg from "pg";

const args = process.argv.slice(2);
assert.equal(args.length, 1);
assert.ok(args[0].startsWith("--database="));
const name = args[0].slice(11);
assert.match(name, /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && url.port === "55432");
url.pathname = `/${name}`;
const pool = new pg.Pool({ connectionString: url.href, max: 1 }), client = await pool.connect();
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const companies = (await client.query("SELECT id FROM companies WHERE name='仅生产隔离验收·虚构企业'")).rows;
  assert.equal(companies.length, 1); const companyId = companies[0].id;
  const orders = (await client.query("SELECT id,order_number,revision,payment_status,amount_including_tax::text FROM orders WHERE company_id=$1 AND order_number LIKE 'SHIP-PAY-%'", [companyId])).rows;
  assert.equal(orders.length, 1); const order = orders[0];
  // Binding and shipment each advance the order once; payment, its reversal,
  // and bill cancellation each synchronize the linked order once as well.
  assert.equal(order.revision, 6); assert.equal(order.amount_including_tax, "100.00"); assert.equal(order.payment_status, "unpaid");
  const items = (await client.query("SELECT id,product_id,product_code,product_name,quantity::text FROM order_items WHERE company_id=$1 AND order_id=$2", [companyId, order.id])).rows;
  assert.equal(items.length, 1); const item = items[0];
  assert.ok(Number.isSafeInteger(item.product_id)); assert.equal(item.quantity, "10.0000");
  assert.equal(item.product_code, `${order.order_number}-OLD`); assert.equal(item.product_name, "发货收款验收·成交历史名称（虚构）");
  const shipments = (await client.query("SELECT * FROM sales_shipments WHERE company_id=$1 AND order_id=$2", [companyId, order.id])).rows;
  assert.equal(shipments.length, 1); const shipment = shipments[0];
  const lines = (await client.query("SELECT order_item_id,quantity::text,batch_number,inventory_document_line_id FROM sales_shipment_lines WHERE company_id=$1 AND shipment_id=$2", [companyId, shipment.id])).rows;
  assert.equal(lines.length, 1); assert.equal(lines[0].order_item_id, item.id); assert.equal(lines[0].quantity, "4.000000"); assert.equal(lines[0].batch_number, "PROD-RAW-1");
  const movement = (await client.query("SELECT product_id,warehouse_id,document_line_id,movement_type,quantity_delta::text,unit_cost::text FROM inventory_movements WHERE company_id=$1 AND document_id=$2", [companyId, shipment.inventory_document_id])).rows;
  assert.deepEqual(movement, [{ product_id: item.product_id, warehouse_id: shipment.warehouse_id, document_line_id: lines[0].inventory_document_line_id, movement_type: "sales_out", quantity_delta: "-4.000000", unit_cost: "2.500000" }]);
  const stock = (await client.query("SELECT quantity_on_hand::text,average_cost::text FROM inventory_balances WHERE company_id=$1 AND product_id=$2 AND warehouse_id=$3 AND batch_number='PROD-RAW-1'", [companyId, item.product_id, shipment.warehouse_id])).rows;
  assert.deepEqual(stock, [{ quantity_on_hand: "96.000000", average_cost: "2.500000" }]);
  const bills = (await client.query("SELECT id,bill_number,status,revision,amount::text,cancel_reason FROM settlement_bills WHERE company_id=$1 AND order_id=$2", [companyId, order.id])).rows;
  assert.equal(bills.length, 1); const bill = bills[0];
  assert.equal(bill.status, "cancelled"); assert.equal(bill.revision, 4); assert.equal(bill.amount, "100.00"); assert.ok(bill.cancel_reason.length >= 4);
  const payments = (await client.query("SELECT id,bill_id,account_id,event_type,amount::text,reversal_of_id FROM settlement_payments WHERE company_id=$1 AND bill_id=$2 ORDER BY id", [companyId, bill.id])).rows;
  assert.equal(payments.length, 2); assert.deepEqual(payments.map(p => [p.event_type, p.amount]), [["payment", "40.00"], ["reversal", "40.00"]]);
  assert.equal(payments[1].reversal_of_id, payments[0].id); assert.equal(payments[1].account_id, payments[0].account_id);
  const requests = {};
  for (const table of ["sales_fulfillment_requests", "settlement_requests"]) requests[table] = (await client.query(`SELECT action,request_id,response_json FROM ${table} WHERE company_id=$1 ORDER BY id`, [companyId])).rows;
  assert.deepEqual(requests.sales_fulfillment_requests.map(r => r.action), ["bind_product", "ship"]);
  assert.deepEqual(requests.settlement_requests.map(r => r.action), ["create_account", "create_bill", "pay", "reverse_payment", "cancel_bill"]);
  for (const list of Object.values(requests)) { assert.equal(new Set(list.map(r => r.request_id)).size, list.length); assert.ok(list.every(r => r.response_json.replayed === false)); }
  const counts = {};
  for (const table of ["orders", "sales_shipments", "inventory_documents", "inventory_movements", "cash_accounts", "settlement_bills", "settlement_payments", "inventory_returns", "production_issues", "production_material_returns", "invoice_requests"]) {
    counts[table] = (await client.query(`SELECT COUNT(*)::integer AS total FROM ${table} WHERE company_id=$1`, [companyId])).rows[0].total;
  }
  assert.deepEqual(counts, { orders: 1, sales_shipments: 1, inventory_documents: 2, inventory_movements: 3, cash_accounts: 1, settlement_bills: 1, settlement_payments: 2, inventory_returns: 0, production_issues: 0, production_material_returns: 0, invoice_requests: 0 });
  console.log(JSON.stringify({ readOnly: true, order, historicalIdentityRetained: true, shipmentId: shipment.id, inventoryDocumentId: shipment.inventory_document_id, stock, bill,
    paymentAndReversal: payments, registeredNetCash: "0.00", actualBankOperation: false, counts, customerDatabaseTouched: false }, null, 2));
} finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); await pool.end(); }
