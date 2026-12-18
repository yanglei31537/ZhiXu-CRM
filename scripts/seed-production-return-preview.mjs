import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

/** Real workflow postings, synthetic database only; the actual return is left for browser acceptance. */
export async function seedProductionReturnPreview({ db, companyId, actorId, fixtures }) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  if (!/^zhixu_validation_[a-z_]+_[a-f0-9]{32}$/.test(String(database?.name ?? ""))) throw new Error("Production return preview requires a named isolated validation database");
  if (!Number.isSafeInteger(companyId) || companyId < 1 || !Number.isSafeInteger(actorId) || actorId < 1) throw new Error("Valid synthetic company and actor required");
  const actor = await db.prepare(`SELECT u.id,u.display_name FROM users u JOIN company_members m ON m.user_id=u.id JOIN companies c ON c.id=m.company_id
    WHERE u.id=? AND c.id=? AND u.status='active' AND m.status='active' AND c.status='active' AND m.role IN ('owner','admin')`).bind(actorId, companyId).first();
  if (!actor) throw new Error("Production return preview requires an active same-company owner/admin");
  const { mutateProduction, getProductionWorkOrder } = await import("../lib/production-service.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const user = { id: Number(actor.id), displayName: String(actor.display_name) };
  return db.transaction(async tx => {
    let work = await getProductionWorkOrder(tx, companyId, fixtures.readyToIssue.id);
    assert.equal(work.status, "approved"); assert.equal(work.issue, null);
    work = (await mutateProduction(tx, companyId, user, { companyId, action: "issue", requestId: randomUUID(), id: work.id, revision: work.revision,
      businessDate: fixtures.businessDate, lines: work.lines.map(line => ({ workOrderLineId: line.id, batchNumber: fixtures.rawBatchNumber })) })).workOrder;
    assert.equal(work.status, "issued"); assert.equal(work.materialCost, "17.200000000000");
    const purchase = payload => mutatePurchasing(tx, companyId, user, { companyId, requestId: randomUUID(), ...payload });
    let order = (await purchase({ action: "create", supplierId: fixtures.supplierId, warehouseId: fixtures.sourceWarehouseId, orderDate: fixtures.businessDate,
      expectedDate: null, notes: "虚构验收：领料后同批次补货，检查退料沿用原成本而非当前均价。", lines: [
        { productId: fixtures.productIds.rawA, quantity: "4", unitPrice: "3.5", taxRate: "0.13" },
        { productId: fixtures.productIds.rawB, quantity: "6", unitPrice: "2.2", taxRate: "0.13" },
      ] })).order;
    order = (await purchase({ action: "approve", id: order.id, revision: order.revision })).order;
    const received = await purchase({ action: "receive", id: order.id, revision: order.revision, businessDate: fixtures.businessDate,
      notes: "虚构验收：实际采购流程改变同批次均价", lines: order.lines.map(line => ({ purchaseOrderLineId: line.id, quantity: line.quantity, batchNumber: fixtures.rawBatchNumber })) });
    const stock = (await tx.prepare("SELECT product_id,quantity_on_hand::text AS quantity,average_cost::text AS cost FROM inventory_balances WHERE company_id=? AND warehouse_id=? AND batch_number=? ORDER BY product_id").bind(companyId, fixtures.sourceWarehouseId, fixtures.rawBatchNumber).all()).results;
    assert.deepEqual(stock.map(line => [line.quantity, line.cost]), [["100.000000", "2.540000"], ["100.000000", "1.260000"]]);
    return { id: work.id, workOrderNumber: work.workOrderNumber, revision: work.revision, status: work.status,
      businessDate: fixtures.businessDate, issue: work.issue, materialCost: work.materialCost, currentStock: stock,
      laterPurchase: { id: received.order.id, inventoryDocumentId: received.receipt.inventoryDocumentId },
      expectedAfterReturn: [{ productId: fixtures.productIds.rawA, quantity: "104.000000", averageCost: "2.538462", roundingDifference: "-0.000048000000" },
        { productId: fixtures.productIds.rawB, quantity: "106.000000", averageCost: "1.256604", roundingDifference: "-0.000024000000" }], expectedTotalRoundingDifference: "-0.000072000000" };
  });
}
