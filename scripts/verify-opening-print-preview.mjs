import assert from "node:assert/strict";
import pg from "pg";

// Read-only evidence for the dedicated synthetic opening-output browser fixture.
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
  const opening = (await client.query("SELECT status,revision,document_id,approved_at FROM inventory_openings")).rows;
  assert.deepEqual(opening, [{ status: "draft", revision: 1, document_id: null, approved_at: null }]);
  const lines = (await client.query("SELECT quantity::text,unit_cost::text,(quantity*unit_cost)::text AS cost,source_amount::text FROM inventory_opening_lines")).rows;
  assert.deepEqual(lines, [{ quantity: "10.125000", unit_cost: "2.345678", cost: "23.749989750000", source_amount: "23.75" }]);
  const counts = {};
  for (const table of ["inventory_documents", "inventory_movements", "settlement_bills", "settlement_payments", "invoice_requests"]) counts[table] = (await client.query(`SELECT count(*)::integer AS n FROM ${table}`)).rows[0].n;
  assert.deepEqual(counts, { inventory_documents: 1, inventory_movements: 2, settlement_bills: 0, settlement_payments: 0, invoice_requests: 0 });
  const outputs = (await client.query("SELECT detail_json FROM audit_logs WHERE action='export' AND entity_type='inventory_opening'")).rows.map(row => typeof row.detail_json === "string" ? JSON.parse(row.detail_json) : row.detail_json);
  assert.equal(outputs.length, 1); assert.equal(outputs[0].format, "html"); assert.equal(outputs[0].rowCount, 1); assert.equal(outputs[0].actualPrintingConfirmed, false);
  console.log(JSON.stringify({ readOnly: true, compactPrintOutputAudited: true, opening, lines, counts, customerDatabaseTouched: false }, null, 2));
} finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); await pool.end(); }
