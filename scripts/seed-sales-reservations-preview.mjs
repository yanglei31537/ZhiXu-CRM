import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

/** Synthetic UI fixtures only. All stock and reservation facts use the real business services. */
export async function seedSalesReservationsPreview({ db, companyId, actorId }) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  if (!/^zhixu_validation_[a-z_]+_[a-f0-9]{32}$/.test(String(database?.name ?? ""))) throw new Error("Sales reservation preview requires a named isolated validation database");
  if (![companyId, actorId].every(id => Number.isSafeInteger(id) && id > 0)) throw new Error("Valid synthetic company and actor required");
  const member = await db.prepare(`SELECT u.id,u.display_name FROM users u JOIN company_members m ON m.user_id=u.id
    JOIN companies c ON c.id=m.company_id WHERE u.id=? AND m.company_id=? AND u.status='active' AND m.status='active'
    AND c.status='active' AND m.role IN ('owner','admin')`).bind(actorId, companyId).first();
  if (!member) throw new Error("Active same-company owner/admin required");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSalesFulfillment, getSalesFulfillment } = await import("../lib/sales-fulfillment-service.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const actor = { id: actorId, displayName: member.display_name }, day = businessToday();
  const prefix = `RESERVE-PREVIEW-${randomUUID().slice(0, 8)}`;
  const insert = async (sql, values) => Number((await db.prepare(`${sql} RETURNING id`).bind(...values).first()).id);
  const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES (?,?,?)", [companyId, `${prefix}-SUP`, "预占验收供应商（虚构）"]);
  const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES (?,?,?,1)", [companyId, `${prefix}-WH`, "销售预占验收批次仓（虚构）"]);
  const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES (?,?,?,'件',0)", [companyId, `${prefix}-P`, "同商品多行预占验收（虚构）"]);
  const historyProductId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES (?,?,?,'件',0)", [companyId, `${prefix}-H`, "预占分页历史验收（虚构）"]);
  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES (?,?,?)", [companyId, `${prefix}-G`, "预占验收客户集团（虚构）"]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES (?,?,?,?)", [companyId, groupId, `${prefix}-C`, "预占验收采购主体（虚构）"]);
  const purchase = payload => mutatePurchasing(db, companyId, actor, { companyId, requestId: randomUUID(), ...payload });
  let po = (await purchase({ action: "create", supplierId, warehouseId, orderDate: day, lines: [
    { productId, quantity: "30", unitPrice: "2.345678", taxRate: "0" },
    { productId: historyProductId, quantity: "100", unitPrice: "1", taxRate: "0" },
  ] })).order;
  po = (await purchase({ action: "approve", id: po.id, revision: po.revision })).order;
  const receipt = await purchase({ action: "receive", id: po.id, revision: po.revision, businessDate: day,
    lines: po.lines.map(line => ({ purchaseOrderLineId: line.id, quantity: line.quantity, batchNumber: "RESERVE-B1" })) });
  const makeOrder = async (suffix, product, quantities) => {
    const amount = quantities.reduce((sum, quantity) => sum + Number(quantity) * 10, 0);
    const id = await insert(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,
      amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status) VALUES (?,?,?,?,?,?,0,?,0,'stored')`,
    [companyId, `${prefix}-${suffix}`, groupId, customerId, day, amount, amount]);
    const items = [];
    for (const [index, quantity] of quantities.entries()) items.push(await insert(`INSERT INTO order_items(company_id,order_id,line_number,product_id,
      product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
      VALUES (?,?,?,?,?,?,?,'件',10,?,0,?,0)`, [companyId, id, index + 1, product, `${prefix}-${product}`, `虚构销售明细 ${index + 1}`, quantity, Number(quantity) * 10, Number(quantity) * 10]));
    return { id, items };
  };
  const revision = async id => Number((await db.prepare("SELECT revision FROM orders WHERE company_id=? AND id=?").bind(companyId, id).first()).revision);
  const mutate = payload => mutateSalesFulfillment(db, companyId, actor, { companyId, requestId: randomUUID(), ...payload });
  const reserve = async (order, itemIndex, quantity) => (await mutate({ action: "reserve_stock", id: order.id, revision: await revision(order.id), warehouseId,
    reason: "虚构验收预占库存", lines: [{ orderItemId: order.items[itemIndex], quantity, batchNumber: "RESERVE-B1" }] })).reservations[0];
  const release = async (order, reservation, quantity) => mutate({ action: "release_stock", id: order.id, revision: await revision(order.id),
    reason: "虚构验收释放库存", lines: [{ reservationId: reservation.id, quantity }] });
  const own = await makeOrder("OWN-TWO-LINES", productId, ["10", "10"]);
  const ownReservations = [await reserve(own, 0, "6"), await reserve(own, 1, "3")];
  const other = await makeOrder("OTHER-ORDER", productId, ["10"]), otherReservation = await reserve(other, 0, "8");
  const history = await makeOrder("HISTORY-25-EVENTS", historyProductId, ["50"]), historyReservation = await reserve(history, 0, "30");
  for (let index = 0; index < 25; index++) await release(history, historyReservation, "0.1");
  const padding = [];
  for (let index = 1; index <= 21; index++) {
    const order = await makeOrder(`PAGE-${String(index).padStart(2, "0")}`, historyProductId, ["2"]), reservation = await reserve(order, 0, "1");
    if (index % 2 === 0) await release(order, reservation, "1");
    padding.push({ orderId: order.id, reservationId: reservation.id });
  }
  const detail = await getSalesFulfillment(db, companyId, new URLSearchParams({ id: String(own.id) }));
  const balance = detail.stock.find(row => row.productId === productId && row.warehouseId === warehouseId && row.batchNumber === "RESERVE-B1");
  assert.ok(balance); assert.equal(Number(balance.availableQuantity), 13);
  assert.deepEqual(balance.lineReservations.map(row => [row.orderItemId, row.remainingQuantity]), [[own.items[0], "6.000000"], [own.items[1], "3.000000"]]);
  assert.equal(Number(detail.order.reservedQuantity), 9);
  const historyRemaining = await db.prepare(`SELECT r.quantity-COALESCE((SELECT SUM(e.quantity) FROM sales_stock_reservation_events e
    WHERE e.company_id=r.company_id AND e.reservation_id=r.id),0) AS quantity FROM sales_stock_reservations r WHERE r.id=? AND r.company_id=?`).bind(historyReservation.id, companyId).first();
  assert.equal(Number(historyRemaining.quantity), 27.5);
  return { warehouseId, productId, historyProductId, customerId, businessDate: day, batchNumber: "RESERVE-B1", query: prefix,
    receiptId: receipt.receipt.id, inventoryDocumentId: receipt.receipt.inventoryDocumentId,
    ownOrderId: own.id, ownItemIds: own.items, ownReservationIds: ownReservations.map(row => row.id), otherOrderId: other.id, otherReservationId: otherReservation.id,
    historyOrderId: history.id, historyReservationId: historyReservation.id, padding,
    expected: { reservationRows: 25, historyEvents: 25, historyRemaining: "27.500000", ownReserved: "9.000000", otherReserved: "8.000000", physicalStock: "30.000000", freeStock: "13.000000" } };
}
