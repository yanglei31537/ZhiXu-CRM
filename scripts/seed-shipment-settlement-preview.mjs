import { randomUUID } from "node:crypto";

/** Synthetic order only; the browser must perform binding, shipment and money-record actions. */
export async function seedShipmentSettlementPreview({ db, companyId, actorId, fixtures }) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  if (!/^zhixu_validation_ui_production_[a-f0-9]{32}$/.test(String(database?.name ?? ""))) throw new Error("Requires the exact randomly named isolated production UI database");
  if (!Number.isSafeInteger(companyId) || companyId < 1 || !Number.isSafeInteger(actorId) || actorId < 1) throw new Error("Invalid synthetic company or actor");
  const actor = await db.prepare(`SELECT u.id FROM users u JOIN company_members m ON m.user_id=u.id JOIN companies c ON c.id=m.company_id
    WHERE u.id=? AND c.id=? AND u.status='active' AND m.status='active' AND c.status='active' AND m.role IN ('owner','admin')`).bind(actorId, companyId).first();
  if (!actor) throw new Error("Requires an active synthetic company owner or admin");
  const productId = fixtures?.productIds?.rawA, warehouseId = fixtures?.sourceWarehouseId;
  if (!Number.isSafeInteger(productId) || !Number.isSafeInteger(warehouseId)) throw new Error("Production raw material fixtures are required");
  const product = await db.prepare("SELECT id,code,name,unit FROM products WHERE id=? AND company_id=? AND status='active'").bind(productId, companyId).first();
  const balance = await db.prepare("SELECT quantity_on_hand::text AS quantity FROM inventory_balances WHERE company_id=? AND product_id=? AND warehouse_id=? AND batch_number=?").bind(companyId, productId, warehouseId, fixtures.rawBatchNumber).first();
  if (!product || product.unit !== "个" || balance?.quantity !== "100.000000") throw new Error("Expected unchanged real purchase receipt stock");
  return db.transaction(async tx => {
    const insert = async (sql, values) => Number((await tx.prepare(`${sql} RETURNING id`).bind(...values).first()).id);
    const prefix = `SHIP-PAY-${randomUUID().slice(0, 8).toUpperCase()}`;
    const customerGroupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES (?,?,?)", [companyId, `${prefix}-G`, "发货收款验收集团（虚构）"]);
    const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES (?,?,?,?)", [companyId, customerGroupId, `${prefix}-C`, "发货收款验收客户（虚构）"]);
    const orderId = await insert(`INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status)
      VALUES (?,?,?,?,?,100,0,100,0,'stored')`, [companyId, prefix, customerGroupId, customerId, fixtures.businessDate]);
    const itemId = await insert(`INSERT INTO order_items(company_id,order_id,line_number,product_code,product_name,unit,quantity,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate)
      VALUES (?,?,1,?,?,'个',10,10,100,0,100,0)`, [companyId, orderId, `${prefix}-OLD`, "发货收款验收·成交历史名称（虚构）"]);
    return { orderId, orderNumber: prefix, itemId, customerId, customerGroupId, productId, productCode: product.code,
      productName: product.name, warehouseId, batchNumber: fixtures.rawBatchNumber, businessDate: fixtures.businessDate,
      accountCode: `${prefix}-BANK`, expected: { orderQuantity: "10.000000", shipmentQuantity: "4.000000", remainingQuantity: "6.000000",
        stockQuantity: "96.000000", sourceAmount: "100.00", paymentAmount: "40.00", finalAccountBalance: "0.00", actualBankOperation: false } };
  });
}
