import assert from "node:assert/strict";
import pg from "pg";

// Read-only companion to the optional account-ledger browser fixture. Never accepts the main DB.
const name = process.argv.find(arg => arg.startsWith("--database="))?.slice(11);
const verifyOpeningOutput = process.argv.includes("--opening-output");
assert.ok(process.argv.slice(2).every(arg => arg.startsWith("--database=") || arg === "--opening-output"), "Unknown verification argument");
assert.match(name ?? "", /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.port === "55432");
url.pathname = `/${name}`;
const pool = new pg.Pool({ connectionString: url.href, max: 1 }), client = await pool.connect();
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal((await client.query("SELECT count(*)::integer AS n FROM companies WHERE name='仅生产隔离验收·虚构企业'")).rows[0].n, 1);
  const boms = (await client.query("SELECT id,status,version,revision FROM production_boms WHERE product_id=4 ORDER BY version")).rows;
  assert.deepEqual(boms, [{ id: 1, status: "archived", version: 1, revision: 2 }, { id: 6, status: "active", version: 2, revision: 1 }]);
  const lines = (await client.query("SELECT bom_id,quantity::text FROM production_bom_lines WHERE bom_id IN(1,6) ORDER BY bom_id,line_number")).rows;
  assert.deepEqual(lines.map(r => [r.bom_id,r.quantity]), [[1,"1.123456"],[1,"2.654321"],[6,"1.223456"],[6,"2.654321"]]);
  const origin = (await client.query("SELECT source_bom_id,source_revision,action FROM production_bom_origins WHERE bom_id=6")).rows[0];
  assert.deepEqual(origin, { source_bom_id: 1, source_revision: 1, action: "copy_bom" });
  const work = (await client.query("SELECT status,revision,bom_id,bom_version,quantity::text FROM production_work_orders WHERE id=3")).rows[0];
  assert.deepEqual(work, { status: "approved", revision: 2, bom_id: 1, bom_version: 1, quantity: "5.000000" });
  const workLines = (await client.query("SELECT bom_quantity::text,required_quantity::text FROM production_work_order_lines WHERE work_order_id=3 ORDER BY line_number")).rows;
  assert.deepEqual(workLines.map(r => [r.bom_quantity,r.required_quantity]), [["1.123456","5.617280"],["2.654321","13.271605"]]);
  const counts = {};
  for (const table of ["orders", "purchase_orders", "inventory_returns", "inventory_documents", "inventory_movements", "production_work_orders", "production_issues", "production_completions", "settlement_bills", "settlement_payments", "invoice_requests"]) {
    counts[table] = (await client.query(`SELECT count(*)::integer AS n FROM ${table}`)).rows[0].n;
  }
  assert.deepEqual(counts, { orders: 2, purchase_orders: 2, inventory_returns: 2, inventory_documents: 5, inventory_movements: 6, production_work_orders: 5, production_issues: 0, production_completions: 0, settlement_bills: 3, settlement_payments: 33, invoice_requests: 0 });
  const balances = (await client.query("SELECT warehouse_id,product_id,quantity_on_hand::text,average_cost::text FROM inventory_balances ORDER BY warehouse_id,product_id")).rows;
  assert.deepEqual(balances.map(r => [r.warehouse_id,r.product_id,r.quantity_on_hand,r.average_cost]), [[1,1,"100.000000","2.500000"],[1,2,"100.000000","1.200000"],[3,8,"10.000000","10.000000"]]);
  let openingOutput;
  if (verifyOpeningOutput) {
    const opening = (await client.query("SELECT id,status,revision,warehouse_id,document_id,approved_at FROM inventory_openings ORDER BY id")).rows;
    assert.deepEqual(opening, [{ id: 1, status: "draft", revision: 1, warehouse_id: 2, document_id: null, approved_at: null }]);
    const openingLines = (await client.query("SELECT product_id,quantity::text,unit_cost::text,source_amount::text,batch_number,(quantity*unit_cost)::text AS stock_cost,(source_amount-quantity*unit_cost)::text AS rounding_difference FROM inventory_opening_lines ORDER BY id")).rows;
    assert.deepEqual(openingLines, [{ product_id: 7, quantity: "10.125000", unit_cost: "2.345678", source_amount: "23.75", batch_number: "OUTPUT-PREVIEW-1", stock_cost: "23.749989750000", rounding_difference: "0.000010250000" }]);
    const outputs = (await client.query("SELECT detail_json FROM audit_logs WHERE action='export' AND entity_type IN('inventory_opening','inventory_opening_report') ORDER BY id")).rows.map(row => typeof row.detail_json === "string" ? JSON.parse(row.detail_json) : row.detail_json);
    assert.equal(outputs.length, 3);
    assert.deepEqual(outputs.map(row => [row.event,row.format,row.mode,row.rowCount,row.actualPrintingConfirmed,row.generalLedgerPosted]), [
      ["inventory_opening_output_generated","csv","detail",1,false,false],
      ["inventory_opening_output_generated","html","detail",1,false,false],
      ["inventory_opening_output_generated","csv","list",1,false,false],
    ]);
    assert.equal(outputs[0].snapshotHash, outputs[1].snapshotHash);
    openingOutput = { opening, openingLines, generatedOutputs: outputs.length, detailOutputSnapshotHash: outputs[0].snapshotHash, actualPrintingPerformed: false };
  }
  console.log(JSON.stringify({ verifiedReadOnly: true, bomCopy: { boms, origin, lines }, originalWork: work, originalWorkLines: workLines, businessCounts: counts, balances, openingOutput, sourceDatabaseTouched: false }, null, 2));
} finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); await pool.end(); }
