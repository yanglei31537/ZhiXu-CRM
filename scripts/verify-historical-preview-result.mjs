import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import pg from "pg";
import { purchaseRequestFingerprint } from "../lib/purchasing-input.ts";

const databaseName = process.argv.find(arg => arg.startsWith("--database="))?.slice(11);
const purchaseUiAcceptance = process.argv.includes("--purchase-ui");
const openingUiAcceptance = process.argv.includes("--opening-ui");
assert.match(databaseName ?? "", /^zhixu_validation_ui_history_[a-f0-9]{32}$/);
const connection = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(connection.hostname) && connection.port === "55432");
connection.pathname = `/${databaseName}`;
const pool = new pg.Pool({ connectionString: connection.href, max: 1 });
const client = await pool.connect();
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const header = (await client.query("SELECT id,revision,migration_mode,amount_excluding_tax::text,tax_amount::text,amount_including_tax::text FROM orders WHERE id=1")).rows[0];
  assert.equal(header.revision, 2); assert.equal(header.migration_mode, "archive_only"); assert.equal(header.amount_including_tax, "617250.00");
  const items = (await client.query("SELECT count(*)::int AS total,count(*) FILTER(WHERE updated_at<>created_at)::int AS changed,sum(amount_including_tax)::text AS gross FROM order_items WHERE order_id=1")).rows[0];
  assert.equal(items.total, 5000); assert.equal(items.changed, 1); assert.equal(items.gross, "617250.00");
  const changed = (await client.query("SELECT line_number,specification,quantity::text,unit_price::text FROM order_items WHERE order_id=1 AND updated_at<>created_at")).rows;
  assert.equal(changed[0].line_number, 5000); assert.equal(changed[0].quantity, "1.2345");
  const sourceRows = (await client.query(`SELECT s.record_revision,s.source_hash,r.id,r.external_key,r.normalized_json,r.custom_values_json,r.proposed_json,r.raw_encrypted,
    s.xmin::text=g.xmin::text AS same_creation_transaction FROM migration_order_sources s
    JOIN migration_order_groups g ON g.id=s.group_id AND g.company_id=s.company_id
    JOIN migration_records r ON r.id=s.record_id AND r.company_id=s.company_id WHERE s.order_id=1 ORDER BY s.source_row_number`)).rows;
  assert.equal(sourceRows.length, 5000);
  for (const row of sourceRows) {
    assert.equal(row.same_creation_transaction, true);
    assert.equal(row.normalized_json.specification, "仅用于验收");
    const calculated = purchaseRequestFingerprint({ id: row.id, revision: row.record_revision, externalKey: row.external_key,
      normalized: row.normalized_json, custom: row.custom_values_json, proposed: row.proposed_json, raw: row.raw_encrypted, dateSystem: "1900" });
    assert.equal(calculated, row.source_hash, "original source hash must remain intact after business correction");
  }
  const history = (await client.query("SELECT detail_json FROM audit_logs WHERE entity_type='order' AND entity_id='1' AND action='correct'")).rows;
  assert.equal(history.length, 1);
  const detail = typeof history[0].detail_json === "string" ? JSON.parse(history[0].detail_json) : history[0].detail_json;
  assert.equal(detail.beforeItems.length, 5000); assert.equal(detail.afterItems.length, 5000);
  assert.equal(detail.previousRevision, 1); assert.equal(detail.nextRevision, 2);
  const zero = {};
  for (const table of ["inventory_movements", "sales_shipments", "settlement_bills", "settlement_payments", "invoice_requests", "invoice_reconciliations"]) {
    zero[table] = (await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n; assert.equal(zero[table], openingUiAcceptance && table === "inventory_movements" ? 3 : 0);
  }
  const split = purchaseUiAcceptance ? null : (await client.query("SELECT output_count,line_count,amount_including_tax::text FROM migration_order_groups WHERE external_order_key='UI-SPLIT-2016'")).rows[0];
  if (split) { assert.equal(split.output_count, 3); assert.equal(split.line_count, 3); assert.equal(split.amount_including_tax, "332.00"); }
  else assert.ok(purchaseUiAcceptance, "split-order acceptance must be present unless this is the purchase UI fixture run");
  let purchasing = null;
  if (purchaseUiAcceptance) {
    const orders = (await client.query("SELECT id,revision,status,approved_by_user_id FROM purchase_orders ORDER BY id")).rows;
    assert.equal(orders.length, 4);
    assert.equal(orders[0].revision, 2); assert.equal(orders[0].status, "draft");
    assert.equal(orders[1].revision, 2); assert.equal(orders[1].status, "approved");
    assert.equal(orders[2].revision, 1); assert.equal(orders[2].status, "draft");
    assert.equal(orders[3].revision, 1); assert.equal(orders[3].status, "draft"); assert.equal(orders[3].approved_by_user_id, null);
    const quantity = (await client.query("SELECT quantity::text FROM purchase_order_lines WHERE purchase_order_id=1 ORDER BY line_number")).rows[0].quantity;
    assert.equal(quantity, "13.345678");
    const versions = (await client.query("SELECT revision,snapshot_json FROM purchase_order_versions WHERE purchase_order_id=1 ORDER BY revision")).rows;
    assert.deepEqual(versions.map(row => row.revision), [1, 2]);
    assert.equal(versions[0].snapshot_json.lines.length, 3); assert.equal(versions[1].snapshot_json.lines.length, 3);
    assert.equal(versions[0].snapshot_json.lines[0].quantity, "12.345678");
    assert.equal(versions[1].snapshot_json.lines[0].quantity, "13.345678");
    const source = (await client.query("SELECT purchase_order_id,source_order_id,source_revision FROM purchase_order_copies")).rows;
    assert.deepEqual(source, [{ purchase_order_id: 4, source_order_id: 2, source_revision: 2 }]);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM purchase_receipts")).rows[0].n, 0);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM purchase_order_lines WHERE received_quantity<>0")).rows[0].n, 0);
    purchasing = { draftRevision: 2, originalQuantity: versions[0].snapshot_json.lines[0].quantity, currentQuantity: quantity,
      copiedDraft: 4, copySource: source[0], disabledProductDraftUnchanged: true, noReceiptsOrApprovalCarriedOver: true };
  }
  let opening = null;
  if (openingUiAcceptance) {
    const headers = (await client.query("SELECT id,status,revision,corrects_opening_id,document_id,reversal_document_id FROM inventory_openings ORDER BY id")).rows;
    assert.deepEqual(headers.map(r => [r.id,r.status,r.revision,r.corrects_opening_id]), [[1,"reversed",3,null],[2,"approved",2,1]]);
    assert.ok(headers[0].document_id && headers[0].reversal_document_id && headers[1].document_id);
    const lines = (await client.query("SELECT opening_id,quantity::text,unit_cost::text,source_amount::text FROM inventory_opening_lines ORDER BY opening_id,line_number")).rows;
    assert.deepEqual(lines.map(r => [r.opening_id,r.quantity,r.unit_cost,r.source_amount]), [[1,"10.125000","2.345678","23.75"],[2,"11.125000","2.345678","26.10"]]);
    const movements = (await client.query("SELECT document_id,movement_type,quantity_delta::text,unit_cost::text,(quantity_delta*unit_cost)::text AS exact_cost,reversal_of_id FROM inventory_movements ORDER BY id")).rows;
    assert.deepEqual(movements.map(r => [r.document_id,r.quantity_delta]), [[headers[0].document_id,"10.125000"],[headers[0].reversal_document_id,"-10.125000"],[headers[1].document_id,"11.125000"]]);
    assert.ok(movements[1].reversal_of_id);
    const balance = (await client.query("SELECT quantity_on_hand::text,quantity_reserved::text,average_cost::text FROM inventory_balances")).rows;
    assert.equal(balance.length,1); assert.equal(balance[0].quantity_on_hand,"11.125000"); assert.equal(balance[0].quantity_reserved,"0.000000"); assert.equal(balance[0].average_cost,"2.345678");
    const requests = (await client.query("SELECT action,count(*)::int AS count FROM inventory_opening_requests GROUP BY action ORDER BY action")).rows;
    assert.deepEqual(requests,[{action:"approve",count:2},{action:"create",count:2},{action:"reverse",count:1}]);
    opening = { headers, lines, movements, balance, requests, originalSnapshotRetained:true, correctionLinkedToOriginal:true };
  }
  console.log(JSON.stringify({ verifiedReadOnly: true, order: header, items, changed, sourceRowsVerified: sourceRows.length, sourceHashesUnchanged: true,
    immutableSourceCreationTransactionUnchanged: true, correctionHistory: { count: history.length, beforeItemCount: detail.beforeItems.length, afterItemCount: detail.afterItems.length }, split, purchasing, opening, businessEventCounts: zero }, null, 2));
  await client.query("COMMIT");
} finally { await client.query("ROLLBACK").catch(() => {}); client.release(); await pool.end(); }
