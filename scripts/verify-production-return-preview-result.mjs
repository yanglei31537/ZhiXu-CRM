import assert from "node:assert/strict";
import pg from "pg";

// Read-only cross-check of the browser's all-unused return. Never targets the user's database.
const args = process.argv.slice(2), name = args.find(arg => arg.startsWith("--database="))?.slice(11), withCopy = args.includes("--with-copy");
assert.ok(args.length === (withCopy ? 2 : 1) && args.every(arg => arg.startsWith("--database=") || arg === "--with-copy"));
assert.match(name ?? "", /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && url.port === "55432");
url.pathname = `/${name}`;
const pool = new pg.Pool({ connectionString: url.href, max: 1 }), client = await pool.connect();
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const company = (await client.query("SELECT id FROM companies WHERE name='仅生产隔离验收·虚构企业'")).rows;
  assert.equal(company.length, 1); const companyId = company[0].id;
  const works = (await client.query("SELECT id,work_order_number,status,revision,quantity::text,source_warehouse_id,target_warehouse_id FROM production_work_orders WHERE company_id=$1 ORDER BY id", [companyId])).rows;
  assert.equal(works.length, withCopy ? 6 : 5);
  const returned = works.filter(w => w.status === "returned"); assert.equal(returned.length, 1);
  const work = returned[0]; assert.equal(work.revision, 4); assert.equal(work.quantity, "2.000000");
  const versions = (await client.query("SELECT revision,action,snapshot_json FROM production_work_order_revisions WHERE company_id=$1 AND work_order_id=$2 ORDER BY revision", [companyId, work.id])).rows;
  assert.deepEqual(versions.map(v => [v.revision, v.action]), [[1,"create_work_order"],[2,"approve"],[3,"issue"],[4,"return_all_and_close"]]);
  const issued = versions[2].snapshot_json, closed = versions[3].snapshot_json;
  assert.equal(issued.status, "issued"); assert.equal(closed.status, "returned");
  assert.equal(closed.materialCost, "17.200000000000"); assert.equal(closed.returnedMaterialCost, "17.200000000000");
  assert.match(closed.workInProgressCost, /^0(?:\.0+)?$/); assert.equal(closed.completion, null);
  assert.deepEqual(closed.issue, issued.issue, "original issue and its complete cost snapshot must not change");
  const heads = (await client.query("SELECT *,material_cost::text,valuation_rounding_difference::text FROM production_material_returns WHERE company_id=$1 AND work_order_id=$2", [companyId, work.id])).rows;
  assert.equal(heads.length, 1); const h = heads[0];
  assert.equal(h.source_revision, 3); assert.equal(h.returned_revision, 4); assert.equal(h.confirm_all_unused, true);
  assert.equal(h.source_issue_id, issued.issue.id); assert.equal(h.source_inventory_document_id, issued.issue.inventoryDocumentId);
  assert.equal(h.material_cost, "17.200000000000"); assert.equal(h.valuation_rounding_difference, "-0.000072000000");
  const lines = (await client.query(`SELECT l.id,l.product_id,l.issue_line_id,l.quantity::text,l.unit_cost::text,l.material_cost::text,
    l.source_inventory_document_id,l.source_inventory_document_line_id,l.source_movement_id,l.inventory_document_id,l.inventory_document_line_id,l.movement_id,
    l.batch_number,l.balance_quantity_before::text,l.balance_quantity_after::text,l.average_cost_before::text,l.average_cost_after::text,l.valuation_rounding_difference::text
    FROM production_material_return_lines l WHERE l.company_id=$1 AND l.return_id=$2 ORDER BY l.line_number`, [companyId, h.id])).rows;
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map(l => [l.quantity,l.unit_cost,l.material_cost,l.balance_quantity_before,l.balance_quantity_after,l.average_cost_before,l.average_cost_after,l.valuation_rounding_difference]), [
    ["4.000000","2.500000","10.000000000000","100.000000","104.000000","2.540000","2.538462","-0.000048000000"],
    ["6.000000","1.200000","7.200000000000","100.000000","106.000000","1.260000","1.256604","-0.000024000000"],
  ]);
  for (const line of lines) {
    const source = issued.issue.lines.find(l => l.id === line.issue_line_id); assert.ok(source);
    assert.equal(source.quantity, line.quantity); assert.equal(source.unitCost, line.unit_cost); assert.equal(source.materialCost, line.material_cost);
    assert.equal(source.inventoryDocumentLineId, line.source_inventory_document_line_id); assert.equal(source.movementId, line.source_movement_id);
    assert.equal(line.batch_number, "PROD-RAW-1"); assert.equal(line.inventory_document_id, h.inventory_document_id);
    const movements = (await client.query("SELECT id,document_id,document_line_id,warehouse_id,product_id,movement_type,quantity_delta::text,unit_cost::text,batch_number,reversal_of_id FROM inventory_movements WHERE company_id=$1 AND id=ANY($2::integer[]) ORDER BY id", [companyId,[line.source_movement_id,line.movement_id]])).rows;
    assert.equal(movements.length, 2);
    assert.equal(movements[0].movement_type, "production_out"); assert.equal(movements[0].quantity_delta, `-${line.quantity}`);
    assert.equal(movements[1].movement_type, "production_material_return"); assert.equal(movements[1].quantity_delta, line.quantity);
    assert.equal(movements[1].document_id, h.inventory_document_id); assert.equal(movements[1].document_line_id, line.inventory_document_line_id);
    assert.equal(movements[1].unit_cost, line.unit_cost); assert.equal(movements[1].warehouse_id, work.source_warehouse_id); assert.equal(movements[1].reversal_of_id, null);
  }
  const balances = (await client.query("SELECT product_id,warehouse_id,batch_number,quantity_on_hand::text,average_cost::text FROM inventory_balances WHERE company_id=$1 ORDER BY product_id", [companyId])).rows;
  assert.deepEqual(balances.map(b => [b.product_id,b.warehouse_id,b.batch_number,b.quantity_on_hand,b.average_cost]), lines.map(l => [l.product_id,work.source_warehouse_id,l.batch_number,l.balance_quantity_after,l.average_cost_after]));
  const receipts = (await client.query(`SELECT r.id,l.product_id,l.quantity::text,l.unit_price::text FROM purchase_receipts r JOIN purchase_receipt_lines l ON l.receipt_id=r.id AND l.company_id=r.company_id
    WHERE r.company_id=$1 ORDER BY r.id,l.id`, [companyId])).rows;
  assert.deepEqual(receipts.map(r => [r.quantity,r.unit_price]), [["100.000000","2.500000"],["100.000000","1.200000"],["4.000000","3.500000"],["6.000000","2.200000"]]);
  const requests = (await client.query("SELECT actor_user_id,request_hash,response_json FROM production_requests WHERE company_id=$1 AND request_id=$2", [companyId,h.request_id])).rows;
  assert.equal(requests.length,1); assert.equal(requests[0].actor_user_id,h.actor_user_id); assert.equal(requests[0].request_hash,h.request_hash);
  assert.equal(requests[0].response_json.workOrder.id,work.id); assert.equal(requests[0].response_json.workOrder.status,"returned");
  assert.equal(requests[0].response_json.workOrder.materialReturn.inventoryDocumentId,h.inventory_document_id);
  const audit = (await client.query("SELECT actor_user_id FROM audit_logs WHERE company_id=$1 AND entity_type='production_work_order' AND entity_id=$2 AND action='return_all_and_close'",[companyId,String(work.id)])).rows;
  assert.deepEqual(audit,[{actor_user_id:h.actor_user_id}]);
  if (withCopy) {
    const copies = (await client.query("SELECT work_order_id,source_work_order_id,source_revision FROM production_work_order_origins WHERE company_id=$1", [companyId])).rows;
    assert.equal(copies.length,1); assert.equal(copies[0].source_work_order_id,work.id); assert.equal(copies[0].source_revision,4);
    const copy = works.find(w => w.id === copies[0].work_order_id); assert.ok(copy); assert.equal(copy.status,"draft"); assert.equal(copy.revision,1);
  }
  const counts = {};
  for (const table of ["inventory_documents","inventory_movements","production_issues","production_completions","production_material_returns","production_material_return_lines","settlement_bills","settlement_payments","invoice_requests","orders","inventory_returns"]) {
    counts[table]=(await client.query(`SELECT count(*)::integer AS n FROM ${table} WHERE company_id=$1`,[companyId])).rows[0].n;
  }
  assert.deepEqual(counts,{inventory_documents:4,inventory_movements:8,production_issues:1,production_completions:0,production_material_returns:1,production_material_return_lines:2,settlement_bills:0,settlement_payments:0,invoice_requests:0,orders:0,inventory_returns:0});
  console.log(JSON.stringify({readOnly:true,work,originalIssueSnapshotRetained:true,returnedMaterialCost:h.material_cost,valuationRoundingDifference:h.valuation_rounding_difference,
    noFinishedGoodsPosted:true,withCopy,versions:versions.map(v=>({revision:v.revision,action:v.action})),lines,balances,counts,customerDatabaseTouched:false},null,2));
} finally { await client.query("ROLLBACK").catch(()=>undefined); client.release(); await pool.end(); }
