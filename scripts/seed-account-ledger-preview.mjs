import { randomUUID } from "node:crypto";

/** Explicit synthetic fixture for the isolated production UI preview; never opens its own connection. */
export async function seedAccountLedgerPreview({ db, companyId, actorId }) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  if (!/^zhixu_validation_ui_production_[a-f0-9]{32}$/.test(String(database?.name ?? ""))) throw new Error("Account ledger preview requires the exact randomly named isolated production UI database");
  if (!Number.isSafeInteger(companyId) || companyId < 1 || !Number.isSafeInteger(actorId) || actorId < 1) throw new Error("A valid synthetic company and actor are required");
  const user = await db.prepare(`SELECT u.id,u.display_name FROM users u JOIN company_members m ON m.user_id=u.id
    JOIN companies c ON c.id=m.company_id WHERE u.id=? AND c.id=? AND u.status='active' AND m.status='active'
    AND c.status='active' AND m.role IN ('owner','admin')`).bind(actorId, companyId).first();
  if (!user) throw new Error("The preview actor must be an active owner or admin of the synthetic company");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { mutateSalesFulfillment } = await import("../lib/sales-fulfillment-service.ts");
  const { mutateSettlements, getSettlementBill } = await import("../lib/settlement-service.ts");
  const { postInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit, settlementSignedSql } = await import("../lib/settlement-return-service.ts");
  const actor = { id: Number(user.id), displayName: String(user.display_name) }, prefix = `LEDGER-${randomUUID().slice(0, 8).toUpperCase()}`;
  return db.transaction(async tx => {
    const insert = async (sql, values) => Number((await tx.prepare(`${sql} RETURNING id`).bind(...values).first()).id);
    const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES (?,?,?)", [companyId, `${prefix}-S`, "资金流水验收·独立供应商（虚构）"]);
    const warehouseId = await insert("INSERT INTO warehouses(company_id,code,name) VALUES (?,?,?)", [companyId, `${prefix}-W`, "资金流水验收·独立仓库（虚构）"]);
    const productId = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES (?,?,?,'个',0)", [companyId, `${prefix}-P`, "资金流水验收·独立商品（虚构）"]);
    const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES (?,?,?)", [companyId, `${prefix}-G`, "资金流水验收·独立集团（虚构）"]);
    const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES (?,?,?,?)", [companyId, groupId, `${prefix}-C`, "资金流水验收·独立客户（虚构）"]);
    // Synthetic source order only. All stock and cash events below go through the real business services.
    const makeOrder = (amount, suffix) => insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status) VALUES (?,?,?,?,'2026-01-01',?,0,?,0,'stored')", [companyId, `${prefix}-${suffix}`, groupId, customerId, amount, amount]);
    const purchase = payload => mutatePurchasing(tx, companyId, actor, { companyId, requestId: randomUUID(), ...payload });
    const settle = async payload => {
      const source = payload.action === "create_bill" && payload.sourceType === "sales_order"
        ? await tx.prepare("SELECT revision FROM orders WHERE company_id=? AND id=?").bind(companyId, payload.sourceId).first() : null;
      return mutateSettlements(tx, companyId, actor, { companyId, requestId: randomUUID(), ...(source ? { expectedSourceRevision: Number(source.revision) } : {}), ...payload });
    };
    const account = (await settle({ action: "create_account", code: `${prefix}-BANK`, name: "资金流水验收·银行登记账户（虚构）", accountType: "bank" })).account;
    let po = (await purchase({ action: "create", supplierId, warehouseId, orderDate: "2026-01-01", notes: "资金流水验收独立采购；不影响生产验收库存。", lines: [{ productId, quantity: "20", unitPrice: "10", taxRate: "0" }] })).order;
    po = (await purchase({ action: "approve", id: po.id, revision: po.revision })).order;
    const received = await purchase({ action: "receive", id: po.id, revision: po.revision, businessDate: "2026-01-01", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: "20" }] });
    const receiptId = received.receipt.id, receiptLineId = received.order.receipts[0].lines[0].id;
    const orderId = await makeOrder("100.00", "SALE");
    const itemId = await insert("INSERT INTO order_items(company_id,order_id,line_number,product_id,product_code,product_name,unit,quantity,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES (?,?,1,?,?,?,'个',10,10,100,0,100,0)", [companyId, orderId, productId, `${prefix}-P`, "资金流水验收·独立商品（虚构）"]);
    const shipped = await mutateSalesFulfillment(tx, companyId, actor, { companyId, action: "ship", requestId: randomUUID(), id: orderId, revision: 1, warehouseId, businessDate: "2026-01-01", lines: [{ orderItemId: itemId, quantity: "10" }] });
    const shipmentLine = await tx.prepare("SELECT id FROM sales_shipment_lines WHERE shipment_id=? AND company_id=?").bind(shipped.shipment.id, companyId).first();
    let ar = (await settle({ action: "create_bill", sourceType: "sales_order", sourceId: orderId, businessDate: "2026-01-01", amount: "100.00" })).bill;
    let ap = (await settle({ action: "create_bill", sourceType: "purchase_receipt", sourceId: receiptId, businessDate: "2026-01-01", amount: "200.00" })).bill;
    const paymentIds = [];
    const paidAr = await settle({ action: "pay", billId: ar.id, revision: ar.revision, accountId: account.id, businessDate: "2026-01-02", amount: "100.00", reference: "LEDGER-AR-100" }); ar = paidAr.bill; paymentIds.push(paidAr.payment.id);
    const paidAp = await settle({ action: "pay", billId: ap.id, revision: ap.revision, accountId: account.id, businessDate: "2026-01-02", amount: "200.00", reference: "LEDGER-AP-200" }); ap = paidAp.bill; paymentIds.push(paidAp.payment.id);
    const salesReturn = await postInventoryReturn(tx, companyId, actor, { companyId, action: "post", requestId: randomUUID(), sourceType: "sales_shipment", sourceId: shipped.shipment.id, businessDate: "2026-01-03", reason: "虚构验收客户退货两件", lines: [{ sourceLineId: Number(shipmentLine.id), quantity: "2" }] }, applyReturnCredit);
    const purchaseReturn = await postInventoryReturn(tx, companyId, actor, { companyId, action: "post", requestId: randomUUID(), sourceType: "purchase_receipt", sourceId: receiptId, businessDate: "2026-01-03", reason: "虚构验收供应商退货两件", lines: [{ sourceLineId: receiptLineId, quantity: "2" }] }, applyReturnCredit);
    ar = await getSettlementBill(tx, companyId, ar.id); ap = await getSettlementBill(tx, companyId, ap.id);
    const refundedAr = await settle({ action: "refund", billId: ar.id, revision: ar.revision, accountId: account.id, businessDate: "2026-01-04", amount: "20.00", reason: "虚构验收登记向客户退款" }); ar = refundedAr.bill; paymentIds.push(refundedAr.payment.id);
    const refundedAp = await settle({ action: "refund", billId: ap.id, revision: ap.revision, accountId: account.id, businessDate: "2026-01-04", amount: "20.00", reason: "虚构验收登记供应商退款" }); ap = refundedAp.bill; paymentIds.push(refundedAp.payment.id);
    for (const [direction, bill, original, date, action, reason] of [
      ["ar", ar, refundedAr.payment, "2026-01-05", "reverse_refund", "虚构验收冲销客户退款"],
      ["ap", ap, refundedAp.payment, "2026-01-05", "reverse_refund", "虚构验收冲销供应商退款"],
    ]) { const result = await settle({ action, billId: bill.id, revision: bill.revision, paymentId: original.id, businessDate: date, reason }); if (direction === "ar") ar = result.bill; else ap = result.bill; paymentIds.push(result.payment.id); }
    for (const [direction, bill, original] of [["ar", ar, paidAr.payment], ["ap", ap, paidAp.payment]]) {
      const result = await settle({ action: "reverse_payment", billId: bill.id, revision: bill.revision, paymentId: original.id, businessDate: "2026-01-06", reason: "虚构验收原收付款登记冲销" }); if (direction === "ar") ar = result.bill; else ap = result.bill; paymentIds.push(result.payment.id);
    }
    const pageOrderId = await makeOrder("25.00", "PAGE");
    let pageBill = (await settle({ action: "create_bill", sourceType: "sales_order", sourceId: pageOrderId, businessDate: "2026-01-01", amount: "25.00" })).bill;
    const smallPaymentIds = [];
    for (let i = 1; i <= 25; i++) {
      const result = await settle({ action: "pay", billId: pageBill.id, revision: pageBill.revision, accountId: account.id, businessDate: "2026-01-07", amount: "1.00", reference: `PAGE-${String(i).padStart(2, "0")}` }); pageBill = result.bill; smallPaymentIds.push(result.payment.id);
    }
    const ledger = await tx.prepare(`SELECT COUNT(*)::integer AS total,SUM(CASE b.direction WHEN 'receivable' THEN ${settlementSignedSql} ELSE -(${settlementSignedSql}) END)::numeric(38,2)::text AS balance
      FROM settlement_payments p JOIN settlement_bills b ON b.id=p.bill_id AND b.company_id=p.company_id WHERE p.company_id=? AND p.account_id=?`).bind(companyId, account.id).first();
    if (ledger.total !== 33 || ledger.balance !== "25.00") throw new Error("Synthetic account ledger fixture failed its balance checks");
    return { companyId, account: { id: account.id, code: account.code, name: account.name, currency: account.currency }, supplierId, warehouseId, productId, customerGroupId: groupId, customerId,
      sales: { orderId, itemId, shipmentId: shipped.shipment.id, inventoryDocumentId: shipped.shipment.inventoryDocumentId, returnId: salesReturn.returnDocument.id, billId: ar.id, billNumber: ar.billNumber },
      purchasing: { orderId: received.order.id, orderNumber: received.order.orderNumber, receiptId, inventoryDocumentId: received.receipt.inventoryDocumentId, returnId: purchaseReturn.returnDocument.id, billId: ap.id, billNumber: ap.billNumber },
      pagination: { orderId: pageOrderId, billId: pageBill.id, billNumber: pageBill.billNumber, businessDate: "2026-01-07", paymentIds: smallPaymentIds }, paymentIds,
      expected: { total: 33, currency: "CNY", allHistory: { openingBalance: "0.00", inflow: "25.00", outflow: "0.00", netMovement: "25.00", closingBalance: "25.00" },
        runningFirstEight: ["100.00", "-100.00", "-120.00", "-100.00", "-80.00", "-100.00", "-200.00", "0.00"],
        januaryFourthToFifth: { dateFrom: "2026-01-04", dateTo: "2026-01-05", total: 4, openingBalance: "-100.00", closingBalance: "-100.00" },
        januarySeventh: { dateFrom: "2026-01-07", dateTo: "2026-01-07", total: 25, openingBalance: "0.00", firstPageLastBalance: "20.00", secondPageFirstBalance: "21.00", closingBalance: "25.00" },
        stockQuantity: "10.000000", actualBankOperation: false } };
  });
}
