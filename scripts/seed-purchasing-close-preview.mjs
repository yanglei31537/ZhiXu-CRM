import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

/** The browser can close the unreceived 40 units, then return 10 actually received units. */
export async function seedPurchasingClosePreview({ db, companyId, actorId }) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  assert.match(String(database?.name ?? ""), /^zhixu_validation_ui_production_[a-f0-9]{32}$/);
  assert.ok(Number.isSafeInteger(companyId) && companyId > 0 && Number.isSafeInteger(actorId) && actorId > 0);
  const user = await db.prepare(`SELECT u.id,u.display_name FROM users u JOIN company_members m ON m.user_id=u.id
    JOIN companies c ON c.id=m.company_id WHERE u.id=? AND c.id=? AND u.status='active' AND m.status='active'
    AND c.status='active' AND m.role IN ('owner','admin')`).bind(actorId, companyId).first();
  assert.ok(user, "An active synthetic company owner/admin is required");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSettlements } = await import("../lib/settlement-service.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const businessDate = businessToday(), actor = { id: Number(user.id), displayName: String(user.display_name) };
  const previous = new Date(`${businessDate}T00:00:00Z`); previous.setUTCDate(previous.getUTCDate() - 1);
  const expectedDate = previous.toISOString().slice(0, 10); previous.setUTCDate(previous.getUTCDate() - 6);
  const orderDate = previous.toISOString().slice(0, 10), prefix = `CLOSE-${randomUUID().slice(0, 8).toUpperCase()}`;
  return db.transaction(async tx => {
    const insert = async (sql, values) => Number((await tx.prepare(`${sql} RETURNING id`).bind(...values).first()).id);
    const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES (?,?,?)", [companyId,`${prefix}-S`,"采购余量结束验收供应商（虚构）"]);
    const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name) VALUES (?,?,?)", [companyId,`${prefix}-W`,"采购余量结束验收仓库（虚构）"]);
    const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES (?,?,?,'个',0)", [companyId,`${prefix}-P`,"采购余量结束验收商品（虚构）"]);
    const purchase = payload => mutatePurchasing(tx, companyId, actor, { companyId,requestId: randomUUID(),...payload });
    const settle = payload => mutateSettlements(tx, companyId, actor, { companyId,requestId: randomUUID(),...payload });
    let order = (await purchase({ action:"create",supplierId,warehouseId,orderDate,expectedDate,notes:"隔离验收：订100收60，余量40待人工确认结束。",lines:[{productId,quantity:"100",unitPrice:"10",taxRate:"0"}] })).order;
    order = (await purchase({action:"approve",id:order.id,revision:order.revision})).order;
    const received = await purchase({action:"receive",id:order.id,revision:order.revision,businessDate,notes:"隔离验收实收60件",lines:[{purchaseOrderLineId:order.lines[0].id,quantity:"60"}]});
    order = received.order;
    assert.equal(order.status,"partial_received");
    assert.equal(order.lines[0].receivedQuantity,"60.000000");
    const account = (await settle({action:"create_account",code:`${prefix}-BANK`,name:"采购余量结束验收登记账户（虚构）",accountType:"bank"})).account;
    let bill = (await settle({action:"create_bill",sourceType:"purchase_receipt",sourceId:received.receipt.id,businessDate,amount:"600.00"})).bill;
    const paid = await settle({action:"pay",billId:bill.id,revision:bill.revision,accountId:account.id,businessDate,amount:"200.00",reference:"CLOSE-PREVIEW-PAID-200"}); bill = paid.bill;
    assert.equal(bill.amount,"600.00");
    const balance = await tx.prepare("SELECT quantity_on_hand::text AS quantity FROM inventory_balances WHERE company_id=? AND warehouse_id=? AND product_id=?").bind(companyId,warehouseId,productId).first();
    assert.equal(balance.quantity,"60.000000");
    return { orderId:order.id,orderNumber:order.orderNumber,revision:order.revision,supplierId,warehouseId,productId,
      receiptId:received.receipt.id,receiptLineId:order.receipts[0].lines[0].id,inventoryDocumentId:received.receipt.inventoryDocumentId,
      billId:bill.id,billNumber:bill.billNumber,paymentId:paid.payment.id,accountId:account.id,businessDate,
      expected:{ordered:"100.000000",received:"60.000000",remaining:"40.000000",billAmount:"600.00",paid:"200.00",afterReturnQuantity:"50.000000",afterReturnNetBill:"500.00",afterReturnOutstanding:"300.00",actualBankOperation:false} };
  });
}
