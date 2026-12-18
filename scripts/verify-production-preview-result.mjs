import assert from "node:assert/strict";
import pg from "pg";

// Read-only verification of the five deliberately seeded browser acceptance scenarios.
const name = process.argv.find(arg => arg.startsWith("--database="))?.slice(11);
assert.match(name ?? "", /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.port === "55432");
url.pathname = `/${name}`;
const pool = new pg.Pool({ connectionString: url.href, max: 1 }), client = await pool.connect();
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const works = (await client.query("SELECT id,company_id,status,revision,bom_id,bom_version,quantity::text,approved_by_user_id FROM production_work_orders ORDER BY id")).rows;
  assert.equal(works.length, 6); assert.ok(works.every(row => row.company_id === 1));
  assert.deepEqual(works.map(row => [row.id,row.status,row.revision,row.bom_id,row.bom_version,row.quantity]), [
    [1,"draft",2,1,1,"3.000000"], [2,"draft",2,2,1,"4.000000"], [3,"approved",2,1,1,"5.000000"],
    [4,"draft",1,4,1,"4.000000"], [5,"completed",4,5,1,"2.000000"], [6,"draft",1,1,1,"5.000000"],
  ]);
  assert.equal(works[5].approved_by_user_id, null);
  const workLines = (await client.query("SELECT work_order_id,bom_quantity::text,required_quantity::text FROM production_work_order_lines ORDER BY work_order_id,line_number")).rows;
  assert.deepEqual(workLines.filter(row => row.work_order_id === 1).map(row => [row.bom_quantity,row.required_quantity]), [["1.123456","3.370368"],["2.654321","7.962963"]]);
  assert.deepEqual(workLines.filter(row => row.work_order_id === 2).map(row => [row.bom_quantity,row.required_quantity]), [["2.000000","8.000000"]]);
  const history = (await client.query("SELECT work_order_id,revision,action,snapshot_json FROM production_work_order_revisions ORDER BY work_order_id,revision")).rows;
  const original = history.find(row => row.work_order_id === 1 && row.revision === 1).snapshot_json;
  assert.equal(original.quantity, "2.000000");
  assert.deepEqual(original.lines.map(row => row.requiredQuantity), ["2.246912","5.308642"]);
  assert.deepEqual(history.filter(row => row.work_order_id === 5).map(row => row.action), ["create_work_order","approve","issue","complete"]);
  const copies = (await client.query("SELECT work_order_id,source_work_order_id,source_revision FROM production_work_order_origins")).rows;
  assert.deepEqual(copies, [{work_order_id:6,source_work_order_id:3,source_revision:2}]);
  const boms = (await client.query("SELECT id,status,version,revision FROM production_boms WHERE product_id=4 ORDER BY version")).rows;
  assert.deepEqual(boms, [{id:1,status:"archived",version:1,revision:2},{id:6,status:"active",version:2,revision:1}]);
  const bomLines = (await client.query("SELECT bom_id,quantity::text FROM production_bom_lines WHERE bom_id IN(1,6) ORDER BY bom_id,line_number")).rows;
  assert.deepEqual(bomLines.map(row => [row.bom_id,row.quantity]), [[1,"1.123456"],[1,"2.654321"],[6,"1.223456"],[6,"2.654321"]]);
  const bomOrigin = (await client.query("SELECT source_bom_id,source_revision,action FROM production_bom_origins WHERE bom_id=6")).rows[0];
  assert.deepEqual(bomOrigin,{source_bom_id:1,source_revision:1,action:"revise_bom"});
  const issues = (await client.query("SELECT work_order_id,inventory_document_id,material_cost::text FROM production_issues")).rows;
  assert.deepEqual(issues, [{work_order_id:5,inventory_document_id:2,material_cost:"17.200000000000"}]);
  const completions = (await client.query("SELECT work_order_id,inventory_document_id,quantity::text,unit_cost::text,material_cost::text,capitalized_cost::text,rounding_difference::text FROM production_completions")).rows;
  assert.deepEqual(completions, [{work_order_id:5,inventory_document_id:3,quantity:"2.000000",unit_cost:"8.600000",material_cost:"17.200000000000",capitalized_cost:"17.200000000000",rounding_difference:"0.000000000000"}]);
  const movements = (await client.query("SELECT document_id,product_id,movement_type,quantity_delta::text,unit_cost::text FROM inventory_movements ORDER BY id")).rows;
  assert.deepEqual(movements.map(row => [row.document_id,row.product_id,row.movement_type,row.quantity_delta,row.unit_cost]), [
    [1,1,"purchase_in","100.000000","2.500000"], [1,2,"purchase_in","100.000000","1.200000"],
    [2,1,"production_out","-4.000000","2.500000"], [2,2,"production_out","-6.000000","1.200000"], [3,7,"production_in","2.000000","8.600000"],
  ]);
  const balances = (await client.query("SELECT warehouse_id,product_id,batch_number,quantity_on_hand::text,quantity_reserved::text,average_cost::text FROM inventory_balances ORDER BY warehouse_id,product_id")).rows;
  assert.deepEqual(balances.map(row => [row.warehouse_id,row.product_id,row.batch_number,row.quantity_on_hand,row.quantity_reserved,row.average_cost]), [
    [1,1,"PROD-RAW-1","96.000000","0.000000","2.500000"], [1,2,"PROD-RAW-1","94.000000","0.000000","1.200000"], [2,7,"PROD-FG-1","2.000000","0.000000","8.600000"],
  ]);
  const otherEventCounts = {};
  for (const table of ["orders","sales_shipments","settlement_bills","settlement_payments","invoice_requests","inventory_returns"]) {
    otherEventCounts[table] = (await client.query(`SELECT count(*)::integer AS n FROM ${table}`)).rows[0].n;
    assert.equal(otherEventCounts[table],0);
  }
  console.log(JSON.stringify({verifiedReadOnly:true,works,originalWorkRevisionPreserved:true,archivedBomRetained:true,copy:copies[0],disabledDraftUnchanged:true,bomVersions:boms,bomOrigin,issues,completions,movements,balances,otherEventCounts},null,2));
} finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); await pool.end(); }
