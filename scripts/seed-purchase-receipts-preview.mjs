import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { purchaseReceiptPreviewFingerprint } from "./purchase-receipts-preview-fingerprint.mjs";

export async function seedPurchaseReceiptsPreview({ db, companyId, actorId, purchaseCloseFixture }) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  assert.match(String(database?.name ?? ""), /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
  assert.ok(purchaseCloseFixture?.receiptId);
  const user = await db.prepare("SELECT id,display_name FROM users WHERE id=?").bind(actorId).first();
  assert.ok(user);
  const actor = { id: actorId, displayName: user.display_name };
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { postInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const fixture = await db.transaction(async tx => {
    const purchase = body => mutatePurchasing(tx, companyId, actor, { companyId, requestId: randomUUID(), ...body });
    const close = purchaseCloseFixture;
    await purchase({ action: "close_remaining", id: close.orderId, revision: close.revision, reason: "独立收货窗口验收：剩余四十件终止交付" });
    const returned = await postInventoryReturn(tx, companyId, actor, { companyId, action: "post", sourceType: "purchase_receipt", sourceId: close.receiptId, requestId: randomUUID(), businessDate: close.businessDate,
      reason: "独立收货窗口验收：十件质量不符退回", lines: [{ sourceLineId: close.receiptLineId, quantity: "10" }] }, applyReturnCredit);
    const insert = async (sql, values) => Number((await tx.prepare(`${sql} RETURNING id`).bind(...values).first()).id);
    const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES (?,'RECEIPTS-HISTORY-S','跨年收货供应商（虚构）')", [companyId]);
    const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES (?,'RECEIPTS-HISTORY-W','跨年收货仓库（虚构）',1)", [companyId]);
    const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES (?,'RECEIPTS-ORIGINAL','原合同商品名称','件',0.13)", [companyId]);
    let order = (await purchase({ action: "create", supplierId, warehouseId, orderDate: "2015-01-01", notes: "收货日期跨2016年至2025年，原单为2015年；验证不能按订单日期筛收货", lines: [{ productId, quantity: "25", unitPrice: "0.333333", taxRate: "0.13" }] })).order;
    order = (await purchase({ action: "approve", id: order.id, revision: order.revision })).order;
    const receipts = [];
    for (let index = 0; index < 25; index++) {
      const businessDate = `${index < 10 ? 2016 : index < 20 ? 2020 : 2025}-01-${String(index + 1).padStart(2, "0")}`;
      const result = await purchase({ action: "receive", id: order.id, revision: order.revision, businessDate,
        notes: `合成跨年收货 ${index + 1}/25`, lines: [{ purchaseOrderLineId: order.lines[0].id, quantity: "1", batchNumber: `HIST-${index + 1}` }] });
      order = result.order; receipts.push({ id: result.receipt.id, businessDate, inventoryDocumentId: result.receipt.inventoryDocumentId });
    }
    assert.equal(order.status, "received");
    await tx.prepare("UPDATE products SET name='当前改名商品（已停用）',code='RECEIPTS-CURRENT',status='archived' WHERE company_id=? AND id=?").bind(companyId, productId).run();
    await tx.prepare("UPDATE suppliers SET status='archived' WHERE company_id=? AND id=?").bind(companyId, supplierId).run();
    await tx.prepare("UPDATE warehouses SET status='archived' WHERE company_id=? AND id=?").bind(companyId, warehouseId).run();
    return { historyOrderId: order.id, historyOrderNumber: order.orderNumber, supplierId, warehouseId, productId, receipts,
      returnId: returned.returnDocument.id, closeReceiptId: close.receiptId, billId: close.billId, expectedReceiptCount: 27,
      dateFilter: { dateFrom: "2020-01-01", dateTo: "2020-12-31", count: 10 }, actualBankOperation: false };
  });
  return { ...fixture, businessFingerprint: await purchaseReceiptPreviewFingerprint(db, companyId) };
}
