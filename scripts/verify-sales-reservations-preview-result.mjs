import assert from "node:assert/strict";
import pg from "pg";

// This verifier only reads an explicit synthetic preview database and never replays a mutation.
const args = process.argv.slice(2), keys = ["--database=", "--order=", "--warehouse=", "--other-reservation=", "--document="];
assert.equal(args.length, keys.length); assert.ok(keys.every(key => args.filter(arg => arg.startsWith(key)).length === 1));
const argument = key => args.find(arg => arg.startsWith(key)).slice(key.length);
const database = argument("--database="), orderId = Number(argument("--order=")), warehouseId = Number(argument("--warehouse="));
const otherReservationId = Number(argument("--other-reservation=")), expectedDocument = argument("--document=");
assert.match(database, /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
assert.ok([orderId, warehouseId, otherReservationId].every(id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647));
assert.match(expectedDocument, /^SOI-\d{8}-[A-F0-9]{12}$/);
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && url.port === "55432"); url.pathname = `/${database}`;
const pool = new pg.Pool({ connectionString: url.href, max: 1 }), client = await pool.connect();
const units = value => {
  assert.match(String(value), /^-?\d+(?:\.\d{1,6})?$/);
  const negative = String(value).startsWith("-"), [whole, fraction = ""] = String(value).replace(/^-/, "").split(".");
  return (negative ? -1n : 1n) * (BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, "0")));
};
try {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal((await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only, "on");
  const query = async (sql, values = []) => (await client.query(sql, values)).rows;
  const companies = await query("SELECT id FROM companies WHERE name='仅生产隔离验收·虚构企业'");
  assert.equal(companies.length, 1); const companyId = companies[0].id;
  const orders = await query("SELECT id,order_number,revision,status,payment_status,amount_including_tax::text FROM orders WHERE company_id=$1 AND id=$2", [companyId, orderId]);
  assert.equal(orders.length, 1); const order = orders[0];
  assert.match(order.order_number, /^RESERVE-PREVIEW-[a-f0-9]{8}-OWN-TWO-LINES$/);
  assert.equal(order.revision, 6); assert.equal(order.amount_including_tax, "200.00"); assert.equal(order.status, "stored"); assert.equal(order.payment_status, "unpaid");
  const items = await query("SELECT id,line_number,product_id,quantity::text,unit,amount_including_tax::text FROM order_items WHERE company_id=$1 AND order_id=$2 ORDER BY line_number", [companyId, orderId]);
  assert.equal(items.length, 2); assert.equal(items[0].product_id, items[1].product_id);
  assert.deepEqual(items.map(row => [row.quantity, row.unit, row.amount_including_tax]), [["10.0000", "件", "100.00"], ["10.0000", "件", "100.00"]]);
  const productId = items[0].product_id, batchNumber = "RESERVE-B1";
  const reservations = await query(`SELECT r.id,r.order_id,r.order_item_id,r.balance_id,r.warehouse_id,r.product_id,r.quantity::text,r.batch_number,r.reason,r.actor_user_id,r.request_id,
    (r.quantity-COALESCE((SELECT SUM(e.quantity) FROM sales_stock_reservation_events e WHERE e.company_id=r.company_id AND e.reservation_id=r.id),0))::text AS remaining
    FROM sales_stock_reservations r WHERE r.company_id=$1 AND (r.order_id=$2 OR r.id=$3) ORDER BY r.id`, [companyId, orderId, otherReservationId]);
  const own = reservations.filter(row => row.order_id === orderId), other = reservations.find(row => row.id === otherReservationId);
  assert.equal(own.length, 3); assert.ok(other); assert.notEqual(other.order_id, orderId);
  assert.deepEqual(own.map(row => [row.order_item_id, row.quantity]), [[items[0].id, "6.000000"], [items[1].id, "3.000000"], [items[0].id, "1.250000"]]);
  assert.ok(own.every(row => units(row.remaining) === 0n)); assert.equal(other.quantity, "8.000000"); assert.equal(other.remaining, "8.000000");
  assert.equal(own[2].reason, "浏览器验收重新预占现货");
  assert.ok(reservations.every(row => row.warehouse_id === warehouseId && row.product_id === productId && row.batch_number === batchNumber && row.balance_id === own[0].balance_id));
  const events = await query(`SELECT e.id,e.reservation_id,e.event_type,e.quantity::text,e.shipment_line_id,e.reason,e.actor_user_id,e.request_id
    FROM sales_stock_reservation_events e JOIN sales_stock_reservations r ON r.id=e.reservation_id AND r.company_id=e.company_id
    WHERE e.company_id=$1 AND (r.order_id=$2 OR r.id=$3) ORDER BY e.id`, [companyId, orderId, otherReservationId]);
  assert.equal(events.length, 4); assert.ok(events.every(row => row.reservation_id !== otherReservationId));
  const release = events.filter(row => row.event_type === "release"), consumes = events.filter(row => row.event_type === "consume");
  assert.equal(release.length, 1); assert.equal(consumes.length, 3);
  assert.equal(release[0].reservation_id, own[0].id); assert.equal(release[0].quantity, "1.250000"); assert.equal(release[0].shipment_line_id, null);
  assert.equal(release[0].reason, "浏览器验收部分释放不产生出库");
  assert.deepEqual(consumes.map(row => [row.reservation_id, row.quantity]), [[own[0].id, "4.750000"], [own[2].id, "1.250000"], [own[1].id, "3.000000"]]);
  assert.equal(consumes.reduce((sum, row) => sum + units(row.quantity), 0n), units("9"));
  const shipments = await query(`SELECT s.id,s.order_id,s.inventory_document_id,s.warehouse_id,s.business_date::text,s.notes,s.created_by_user_id,
    d.document_number,d.document_type,d.status,d.reference_entity_type,d.reference_entity_id,d.reason,d.business_date::text AS document_date
    FROM sales_shipments s JOIN inventory_documents d ON d.id=s.inventory_document_id AND d.company_id=s.company_id WHERE s.company_id=$1 AND s.order_id=$2`, [companyId, orderId]);
  assert.equal(shipments.length, 1); const shipment = shipments[0];
  assert.equal(shipment.document_number, expectedDocument); assert.equal(shipment.warehouse_id, warehouseId);
  assert.equal(shipment.document_type, "sales_issue"); assert.equal(shipment.status, "posted"); assert.equal(shipment.reference_entity_type, "order"); assert.equal(shipment.reference_entity_id, String(orderId));
  assert.equal(shipment.notes, "浏览器验收同商品两行发货并消耗各自预占"); assert.equal(shipment.reason, shipment.notes); assert.equal(shipment.business_date, shipment.document_date);
  const lines = await query(`SELECT l.id,l.order_item_id,l.inventory_document_id,l.inventory_document_line_id,l.product_id,l.quantity::text,l.unit_cost::text,l.batch_number,
    d.line_number,d.quantity::text AS document_quantity,d.unit_cost::text AS document_unit_cost,d.product_id AS document_product_id,d.batch_number AS document_batch,
    m.id AS movement_id,m.document_id AS movement_document_id,m.document_line_id AS movement_line_id,m.warehouse_id,m.product_id AS movement_product_id,m.quantity_delta::text,m.unit_cost::text AS movement_unit_cost,m.batch_number AS movement_batch,m.business_date::text,m.movement_type,m.created_by_user_id,m.reversal_of_id,
    (l.quantity*l.unit_cost)::numeric(30,12)::text AS exact_stock_cost
    FROM sales_shipment_lines l JOIN inventory_document_lines d ON d.id=l.inventory_document_line_id AND d.company_id=l.company_id
    JOIN inventory_movements m ON m.document_line_id=d.id AND m.document_id=d.document_id AND m.company_id=d.company_id
    WHERE l.company_id=$1 AND l.shipment_id=$2 ORDER BY d.line_number`, [companyId, shipment.id]);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map(row => [row.order_item_id, row.quantity, row.quantity_delta, row.exact_stock_cost]), [[items[0].id, "8.000000", "-8.000000", "18.765424000000"], [items[1].id, "4.000000", "-4.000000", "9.382712000000"]]);
  for (const line of lines) {
    assert.equal(line.inventory_document_id, shipment.inventory_document_id); assert.equal(line.movement_document_id, shipment.inventory_document_id); assert.equal(line.movement_line_id, line.inventory_document_line_id);
    assert.equal(line.document_quantity, line.quantity); assert.equal(line.unit_cost, "2.345678"); assert.equal(line.document_unit_cost, line.unit_cost); assert.equal(line.movement_unit_cost, line.unit_cost);
    assert.equal(line.product_id, productId); assert.equal(line.document_product_id, productId); assert.equal(line.movement_product_id, productId); assert.equal(line.warehouse_id, warehouseId);
    assert.equal(line.batch_number, batchNumber); assert.equal(line.document_batch, batchNumber); assert.equal(line.movement_batch, batchNumber);
    assert.equal(line.movement_type, "sales_out"); assert.equal(line.reversal_of_id, null); assert.equal(line.business_date, shipment.business_date); assert.equal(line.created_by_user_id, shipment.created_by_user_id);
  }
  for (const event of consumes) {
    const reservation = own.find(row => row.id === event.reservation_id), line = lines.find(row => row.id === event.shipment_line_id);
    assert.ok(reservation); assert.ok(line); assert.equal(line.order_item_id, reservation.order_item_id); assert.equal(event.actor_user_id, shipment.created_by_user_id);
  }
  const stock = (await query(`SELECT id,quantity_on_hand::text,quantity_reserved::text,average_cost::text,(quantity_on_hand-quantity_reserved)::text AS available,
    (SELECT SUM(m.quantity_delta)::text FROM inventory_movements m WHERE m.company_id=b.company_id AND m.warehouse_id=b.warehouse_id AND m.product_id=b.product_id AND m.batch_number=b.batch_number) AS ledger_quantity,
    (SELECT COALESCE(SUM(r.quantity-COALESCE((SELECT SUM(e.quantity) FROM sales_stock_reservation_events e WHERE e.company_id=r.company_id AND e.reservation_id=r.id),0)),0)::text FROM sales_stock_reservations r WHERE r.company_id=b.company_id AND r.balance_id=b.id) AS active_reservations
    FROM inventory_balances b WHERE company_id=$1 AND warehouse_id=$2 AND product_id=$3 AND batch_number=$4`, [companyId, warehouseId, productId, batchNumber]))[0];
  assert.equal(stock.id, own[0].balance_id); assert.equal(stock.quantity_on_hand, "18.000000"); assert.equal(stock.quantity_reserved, "8.000000"); assert.equal(stock.available, "10.000000"); assert.equal(stock.average_cost, "2.345678");
  assert.equal(units(stock.ledger_quantity), units(stock.quantity_on_hand)); assert.equal(units(stock.active_reservations), units(stock.quantity_reserved));
  const requests = await query("SELECT action,actor_user_id,request_id,response_json FROM sales_fulfillment_requests WHERE company_id=$1 AND order_id=$2 ORDER BY id", [companyId, orderId]);
  assert.deepEqual(requests.map(row => row.action), ["reserve_stock", "reserve_stock", "release_stock", "reserve_stock", "ship"]);
  assert.equal(new Set(requests.map(row => row.request_id)).size, 5);
  assert.deepEqual(requests.map(row => row.response_json.order.revision), [2, 3, 4, 5, 6]);
  assert.ok(requests.every(row => row.actor_user_id === shipment.created_by_user_id && row.response_json.order.id === orderId && row.response_json.replayed === false));
  const shipReceipt = requests[4]; assert.equal(shipReceipt.response_json.shipment.id, shipment.id); assert.equal(shipReceipt.response_json.shipment.inventoryDocumentId, shipment.inventory_document_id);
  assert.equal(shipReceipt.response_json.shipment.documentNumber, expectedDocument);
  assert.equal(units(shipReceipt.response_json.order.shippedQuantity), units("12")); assert.equal(units(shipReceipt.response_json.order.remainingQuantity), units("8")); assert.equal(units(shipReceipt.response_json.order.reservedQuantity), 0n);
  assert.equal(shipReceipt.response_json.reservationEvents.length, 3);
  for (const event of consumes) {
    assert.equal(event.request_id, shipReceipt.request_id);
    const cached = shipReceipt.response_json.reservationEvents.find(row => row.id === event.id); assert.ok(cached);
    assert.equal(cached.reservationId, event.reservation_id); assert.equal(cached.eventType, "consume"); assert.equal(cached.shipmentLineId, event.shipment_line_id); assert.equal(cached.quantity, event.quantity); assert.equal(cached.actorUserId, event.actor_user_id);
  }
  assert.equal(requests[2].request_id, release[0].request_id); assert.equal(requests[2].response_json.reservationEvents[0].id, release[0].id);
  assert.equal(requests[3].request_id, own[2].request_id); assert.equal(requests[3].response_json.reservations[0].id, own[2].id);
  const audits = await query("SELECT action,actor_user_id FROM audit_logs WHERE company_id=$1 AND entity_type='order' AND entity_id=$2 AND action IN('ship','reserve_stock','release_stock') ORDER BY id", [companyId, String(orderId)]);
  assert.deepEqual(audits.map(row => row.action), requests.map(row => row.action)); assert.ok(audits.every(row => row.actor_user_id === shipment.created_by_user_id));
  const financial = (await query(`SELECT (SELECT COUNT(*)::integer FROM settlement_bills WHERE company_id=$1 AND order_id=$2) AS bills,
    (SELECT COUNT(*)::integer FROM settlement_payments p JOIN settlement_bills b ON b.id=p.bill_id AND b.company_id=p.company_id WHERE b.company_id=$1 AND b.order_id=$2) AS payments,
    (SELECT COUNT(*)::integer FROM invoice_requests WHERE company_id=$1 AND order_id=$2) AS invoice_requests`, [companyId, orderId]))[0];
  assert.deepEqual(financial, { bills: 0, payments: 0, invoice_requests: 0 });
  console.log(JSON.stringify({ verifiedAt: new Date().toISOString(), readOnly: true, transaction: "repeatable_read_read_only", companyId, order,
    fixture: { warehouseId, productId, balanceId: stock.id, batchNumber }, shipment: { id: shipment.id, inventoryDocumentId: shipment.inventory_document_id, documentNumber: expectedDocument, businessDate: shipment.business_date, notes: shipment.notes },
    lines: lines.map(row => ({ orderItemId: row.order_item_id, shipmentLineId: row.id, inventoryDocumentLineId: row.inventory_document_line_id, movementId: row.movement_id, quantity: row.quantity, quantityDelta: row.quantity_delta, unitCost: row.unit_cost, exactStockCost: row.exact_stock_cost })),
    originalQuantity: "20.000000", shippedQuantity: "12.000000", remainingToShip: "8.000000", consumedOwnReservations: "9.000000", unreservedQuantityUsed: "3.000000",
    ownReservations: own.map(row => ({ id: row.id, orderItemId: row.order_item_id, originallyReserved: row.quantity, remaining: row.remaining })),
    events: events.map(row => ({ id: row.id, reservationId: row.reservation_id, eventType: row.event_type, quantity: row.quantity, shipmentLineId: row.shipment_line_id, reason: row.reason, actorUserId: row.actor_user_id })),
    otherOrderReservation: { id: other.id, orderId: other.order_id, quantity: other.quantity, remaining: other.remaining, eventCount: 0 },
    stock, ledgerAndReservationCacheReconciled: true, singleShipment: true, successReceiptCount: requests.length, auditCount: audits.length, exactShipmentReceiptAndEventsMatched: true,
    financial, notes: "Shipment consumes only its own order-line reservations and unreserved stock. It does not automatically confirm an accounting bill, register cash, or issue an invoice. No mutation or idempotency replay was invoked by this read-only verifier.",
    customerDatabaseTouched: false, databaseWrites: false, databaseDeleted: false }, null, 2));
} finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); await pool.end(); }
