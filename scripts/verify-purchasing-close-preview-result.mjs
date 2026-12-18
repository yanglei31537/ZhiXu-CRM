import assert from "node:assert/strict";
import pg from "pg";

// Read-only verification of the browser's close-remaining -> actual return workflow.
const args = process.argv.slice(2), name = args[0]?.slice(11);
assert.ok(args.length === 1 && args[0].startsWith("--database="));
assert.match(name ?? "", /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.port === "55432");
url.pathname = `/${name}`;
const pool = new pg.Pool({ connectionString: url.href, max: 1 }), client = await pool.connect();
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal((await client.query("SELECT count(*)::integer AS n FROM companies WHERE name='仅生产隔离验收·虚构企业'")).rows[0].n, 1);
  const orders = (await client.query(`SELECT o.* FROM purchase_orders o JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id
    WHERE s.name='采购余量结束验收供应商（虚构）'`)).rows;
  assert.equal(orders.length, 1);
  const order = orders[0], id = order.id;
  assert.equal(order.status, "closed"); assert.equal(order.revision, 4);
  assert.ok(order.close_reason.length >= 4 && order.closed_at && order.closed_by_user_id);
  const line = (await client.query(`SELECT id,product_id,quantity::text,received_quantity::text,closed_quantity::text,
    (quantity-received_quantity-closed_quantity)::text AS remaining,unit_price::text,amount_including_tax::text
    FROM purchase_order_lines WHERE purchase_order_id=$1`, [id])).rows;
  assert.equal(line.length, 1);
  assert.deepEqual([line[0].quantity,line[0].received_quantity,line[0].closed_quantity,line[0].remaining,line[0].unit_price,line[0].amount_including_tax],
    ["100.000000","60.000000","40.000000","0.000000","10.000000","1000.00"]);
  const versions = (await client.query("SELECT revision,action,snapshot_json FROM purchase_order_versions WHERE purchase_order_id=$1 ORDER BY revision", [id])).rows;
  assert.deepEqual(versions.map(v => [v.revision,v.action]), [[1,"create"],[2,"approve"],[3,"receive"],[4,"close_remaining"]]);
  const before = versions[2].snapshot_json, after = versions[3].snapshot_json;
  assert.equal(before.status,"partial_received"); assert.equal(after.status,"closed");
  assert.deepEqual([before.lines[0].closedQuantity,before.lines[0].remainingQuantity,after.lines[0].closedQuantity,after.lines[0].remainingQuantity],
    ["0.000000","40.000000","40.000000","0.000000"]);
  assert.deepEqual(after.receipts,before.receipts,"closing must preserve the original receipt snapshot");
  const closures = (await client.query("SELECT source_revision,closed_revision,actor_user_id,reason,snapshot_json FROM purchase_order_closures WHERE purchase_order_id=$1",[id])).rows;
  assert.equal(closures.length,1); assert.equal(closures[0].source_revision,3); assert.equal(closures[0].closed_revision,4);
  assert.equal(closures[0].actor_user_id,order.closed_by_user_id); assert.equal(closures[0].reason,order.close_reason);
  assert.deepEqual(closures[0].snapshot_json,after);
  const receipts = (await client.query(`SELECT r.id,l.quantity::text,l.unit_price::text,l.amount_including_tax::text
    FROM purchase_receipts r JOIN purchase_receipt_lines l ON l.receipt_id=r.id AND l.company_id=r.company_id WHERE r.purchase_order_id=$1`,[id])).rows;
  assert.equal(receipts.length,1); assert.deepEqual([receipts[0].quantity,receipts[0].unit_price,receipts[0].amount_including_tax],["60.000000","10.000000","600.00"]);
  const returns = (await client.query(`SELECT r.id,r.kind,r.purchase_receipt_id,r.amount_including_tax::text,l.quantity::text,l.source_quantity::text,l.returned_quantity_before::text
    FROM inventory_returns r JOIN inventory_return_lines l ON l.return_id=r.id AND l.company_id=r.company_id WHERE r.purchase_order_id=$1`,[id])).rows;
  assert.equal(returns.length,1);
  assert.deepEqual([returns[0].kind,returns[0].purchase_receipt_id,returns[0].amount_including_tax,returns[0].quantity,returns[0].source_quantity,returns[0].returned_quantity_before],
    ["purchase_return",receipts[0].id,"100.00","10.000000","60.000000","0.000000"]);
  const balance = (await client.query("SELECT quantity_on_hand::text,average_cost::text FROM inventory_balances WHERE warehouse_id=$1 AND product_id=$2",[order.warehouse_id,line[0].product_id])).rows;
  assert.deepEqual(balance,[{quantity_on_hand:"50.000000",average_cost:"10.000000"}]);
  const movements = (await client.query("SELECT movement_type,quantity_delta::text,unit_cost::text FROM inventory_movements WHERE warehouse_id=$1 AND product_id=$2 ORDER BY id",[order.warehouse_id,line[0].product_id])).rows;
  assert.deepEqual(movements,[{movement_type:"purchase_in",quantity_delta:"60.000000",unit_cost:"10.000000"},{movement_type:"purchase_return",quantity_delta:"-10.000000",unit_cost:"10.000000"}]);
  const bills = (await client.query(`WITH totals AS (SELECT b.id,b.bill_number,b.amount,
    (SELECT COALESCE(sum(c.amount),0) FROM settlement_credit_allocations c WHERE c.bill_id=b.id AND c.company_id=b.company_id) AS credits,
    (SELECT COALESCE(sum(CASE WHEN p.event_type IN ('payment','refund_reversal') THEN p.amount ELSE -p.amount END),0)
      FROM settlement_payments p WHERE p.bill_id=b.id AND p.company_id=b.company_id) AS paid
    FROM settlement_bills b WHERE b.purchase_receipt_id=$1)
    SELECT id,bill_number,amount::text,credits::text,paid::text,(amount-credits)::text AS net,(amount-credits-paid)::text AS remaining FROM totals`,[receipts[0].id])).rows;
  assert.equal(bills.length,1);
  assert.deepEqual([bills[0].amount,bills[0].credits,bills[0].paid,bills[0].net,bills[0].remaining],["600.00","100.00","200.00","500.00","300.00"]);
  const payments = (await client.query("SELECT event_type,amount::text,reference FROM settlement_payments WHERE bill_id=$1",[bills[0].id])).rows;
  assert.deepEqual(payments,[{event_type:"payment",amount:"200.00",reference:"CLOSE-PREVIEW-PAID-200"}]);
  const counts = {};
  for (const table of ["inventory_documents","inventory_movements","purchase_order_closures","inventory_returns","production_work_orders","production_issues","production_completions","settlement_bills","settlement_payments","invoice_requests"])
    counts[table] = (await client.query(`SELECT count(*)::integer AS n FROM ${table}`)).rows[0].n;
  assert.deepEqual(counts,{inventory_documents:3,inventory_movements:4,purchase_order_closures:1,inventory_returns:1,production_work_orders:5,production_issues:0,production_completions:0,settlement_bills:1,settlement_payments:1,invoice_requests:0});
  console.log(JSON.stringify({readOnly:true,orderNumber:order.order_number,status:order.status,revision:order.revision,originalOrderAndReceiptsPreserved:true,
    line,versions:versions.map(v=>({revision:v.revision,action:v.action})),returns,balance,movements,bills,payments,counts,actualBankOperation:false,customerDatabaseTouched:false},null,2));
} finally { await client.query("ROLLBACK").catch(()=>undefined); client.release(); await pool.end(); }
