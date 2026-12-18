import assert from "node:assert/strict";
import pg from "pg";

// Read-only evidence for the two stocktakes entered through the isolated browser preview.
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
  const stocktakes = (await client.query("SELECT id,status,revision,warehouse_id,document_id,approved_by_user_id FROM inventory_stocktakes ORDER BY id")).rows;
  assert.deepEqual(stocktakes, [
    { id: 1, status: "approved", revision: 3, warehouse_id: 1, document_id: 2, approved_by_user_id: 1 },
    { id: 2, status: "approved", revision: 3, warehouse_id: 1, document_id: null, approved_by_user_id: 1 },
  ]);
  const versions = (await client.query("SELECT stocktake_id,revision,action,snapshot_json FROM inventory_stocktake_versions ORDER BY stocktake_id,revision")).rows;
  assert.deepEqual(versions.map(r => [r.stocktake_id,r.revision,r.action]), [[1,1,"create"],[1,2,"save"],[1,3,"approve"],[2,1,"create"],[2,2,"save"],[2,3,"approve"]]);
  const original = versions[0].snapshot_json;
  assert.equal(original.lines.length, 2);
  assert.ok(original.lines.every(line => line.bookQuantity === "100.000000" && line.countedQuantity === null));
  assert.equal(original.status, "draft");
  assert.equal(original.documentId, null);
  const edited = versions[1].snapshot_json, approved = versions[2].snapshot_json;
  assert.deepEqual(edited.lines.map(line => [line.productId,line.bookQuantity,line.countedQuantity,line.differenceQuantity]), [
    [1,"100.000000","98.750000","-1.250000"], [2,"100.000000","102.500000","2.500000"], [4,"0.000000","1.250000","1.250000"],
  ]);
  assert.equal(edited.stockCostDifference, "4.195986250000");
  assert.equal(approved.documentId, 2);
  assert.equal(approved.lines[2].unitCost, "3.456789");
  assert.equal(versions[5].snapshot_json.stockCostDifference, "0.000000000000");
  const movements = (await client.query("SELECT product_id,quantity_delta::text,unit_cost::text,(quantity_delta*unit_cost)::text AS cost FROM inventory_movements WHERE document_id=2 ORDER BY id")).rows;
  assert.deepEqual(movements.map(r => [r.product_id,r.quantity_delta,r.unit_cost,r.cost]), [
    [1,"-1.250000","2.500000","-3.125000000000"], [2,"2.500000","1.200000","3.000000000000"], [4,"1.250000","3.456789","4.320986250000"],
  ]);
  const balances = (await client.query("SELECT product_id,quantity_on_hand::text,average_cost::text,batch_number FROM inventory_balances WHERE warehouse_id=1 ORDER BY product_id")).rows;
  assert.deepEqual(balances.map(r => [r.product_id,r.quantity_on_hand,r.average_cost,r.batch_number]), [
    [1,"98.750000","2.500000","PROD-RAW-1"], [2,"102.500000","1.200000","PROD-RAW-1"], [4,"1.250000","3.456789","FOUND-1"],
  ]);
  const source = (await client.query("SELECT d.reference_entity_type,d.reference_entity_id,s.id AS linked_stocktake_id FROM inventory_documents d JOIN inventory_stocktakes s ON s.document_id=d.id AND s.company_id=d.company_id WHERE d.id=2")).rows[0];
  assert.deepEqual(source, { reference_entity_type: "inventory_stocktake", reference_entity_id: "1", linked_stocktake_id: 1 });
  const counts = {};
  for (const table of ["inventory_documents","inventory_movements","inventory_stocktake_requests","production_work_orders","production_issues","production_completions","settlement_bills","settlement_payments","invoice_requests"]) counts[table] = (await client.query(`SELECT count(*)::integer AS n FROM ${table}`)).rows[0].n;
  assert.deepEqual(counts, { inventory_documents: 2, inventory_movements: 5, inventory_stocktake_requests: 6, production_work_orders: 5, production_issues: 0, production_completions: 0, settlement_bills: 0, settlement_payments: 0, invoice_requests: 0 });
  console.log(JSON.stringify({ readOnly: true, stocktakes, originalUncountedSnapshotRetained: true, exactDifference: edited.stockCostDifference, zeroDifferenceHasNoDocument: true, movements, balances, source, counts, customerDatabaseTouched: false }, null, 2));
} finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); await pool.end(); }
