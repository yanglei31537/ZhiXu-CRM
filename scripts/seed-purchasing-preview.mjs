import { randomUUID } from "node:crypto";

/** Synthetic fixtures only. This helper refuses all ordinary development or customer databases. */
export async function seedPurchasingPreview({ db, companyId, actorId }) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  if (!/^zhixu_validation_[a-z_]+_[a-f0-9]{32}$/.test(String(database?.name ?? ""))) {
    throw new Error("Purchasing preview fixtures require a named isolated validation database");
  }
  if (!Number.isSafeInteger(companyId) || companyId < 1 || !Number.isSafeInteger(actorId) || actorId < 1) throw new Error("A valid synthetic company and actor are required");
  const actor = await db.prepare(`SELECT u.id,u.display_name FROM users u JOIN company_members m ON m.user_id=u.id
    JOIN companies c ON c.id=m.company_id WHERE u.id=? AND c.id=? AND m.status='active' AND c.status='active' AND m.role IN ('owner','admin')`)
    .bind(actorId, companyId).first();
  if (!actor) throw new Error("The preview actor must be an active owner or admin of the synthetic company");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const prefix = `PREVIEW-${randomUUID().slice(0, 8)}`;
  return db.transaction(async tx => {
    const supplier = await tx.prepare("INSERT INTO suppliers(company_id,code,name) VALUES (?,?,?) RETURNING id")
      .bind(companyId, `${prefix}-SUP`, "演示采购供应商（虚构）").first();
    const warehouse = await tx.prepare("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES (?,?,?,0) RETURNING id")
      .bind(companyId, `${prefix}-WH`, "演示采购收货仓（空仓）").first();
    const products = [];
    for (const [suffix, name, specification] of [["A", "演示精密连接器", "精度六位数量/单价"], ["B", "演示控制模块", "草稿可调整采购计划"], ["C", "演示停用旧商品", "用于检查停用品提示"]]) {
      const product = await tx.prepare("INSERT INTO products(company_id,code,name,specification,unit,tax_rate) VALUES (?,?,?,?,?,0.13) RETURNING id")
        .bind(companyId, `${prefix}-${suffix}`, name, specification, "个").first();
      products.push(Number(product.id));
    }
    const user = { id: Number(actor.id), displayName: String(actor.display_name) };
    const create = (notes, lines) => mutatePurchasing(tx, companyId, user, { companyId, action: "create", requestId: randomUUID(), supplierId: Number(supplier.id),
      warehouseId: Number(warehouse.id), orderDate: businessToday(), expectedDate: null, notes, lines });
    const editable = await create("演示：可编辑多行草稿，调整数量、价格、顺序后保存并查看完整版本。", [
      { productId: products[0], quantity: "12.345678", unitPrice: "19.876543", taxRate: "0.13", notes: "保留六位精度" },
      { productId: products[1], quantity: "8", unitPrice: "125.50", taxRate: "0.13", notes: "允许删行，旧行仍保留于历史版本" },
      { productId: products[0], quantity: "1.000001", unitPrice: "0.333333", taxRate: "0.06", notes: "可交换行序" },
    ]);
    let copySource = await create("演示：已审批但未收货，只允许复制成新草稿，不直接编辑。", [
      { productId: products[0], quantity: "20", unitPrice: "18.123456", taxRate: "0.13", notes: "原审批与收货不会复制到新单" },
      { productId: products[1], quantity: "5.123456", unitPrice: "123.456789", taxRate: "0.13", notes: "核对新草稿日期与数量" },
    ]);
    copySource = await mutatePurchasing(tx, companyId, user, { companyId, action: "approve", requestId: randomUUID(), id: copySource.order.id, revision: copySource.order.revision });
    const disabledDraft = await create("演示：原商品后来停用，编辑或复制必须明确更换有效商品，不能默默保存。", [
      { productId: products[2], quantity: "10", unitPrice: "6.543210", taxRate: "0.13", notes: "停用引用校验" },
    ]);
    await tx.prepare("UPDATE products SET status='archived',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?")
      .bind(products[2], companyId).run();
    const summary = ({ order }) => ({ id: order.id, orderNumber: order.orderNumber, revision: order.revision, status: order.status });
    return { supplierId: Number(supplier.id), warehouseId: Number(warehouse.id), productIds: products,
      editableDraft: summary(editable), copySource: summary(copySource), disabledProductDraft: summary(disabledDraft) };
  });
}
