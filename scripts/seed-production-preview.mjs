import { randomUUID } from "node:crypto";

/** Only synthetic, randomly named validation databases are allowed. No stock is inserted directly. */
export async function seedProductionPreview({ db, companyId, actorId }) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  if (!/^zhixu_validation_[a-z_]+_[a-f0-9]{32}$/.test(String(database?.name ?? ""))) throw new Error("Production preview fixtures require a named isolated validation database");
  if (!Number.isSafeInteger(companyId) || companyId < 1 || !Number.isSafeInteger(actorId) || actorId < 1) throw new Error("A valid synthetic company and actor are required");
  const actor = await db.prepare(`SELECT u.id,u.display_name FROM users u JOIN company_members m ON m.user_id=u.id
    JOIN companies c ON c.id=m.company_id WHERE u.id=? AND c.id=? AND u.status='active' AND m.status='active'
    AND c.status='active' AND m.role IN ('owner','admin')`).bind(actorId, companyId).first();
  if (!actor) throw new Error("The preview actor must be an active owner or admin of the synthetic company");
  const { mutateProduction, getProductionBom } = await import("../lib/production-service.ts");
  const { mutatePurchasing } = await import("../lib/purchasing-service.ts");
  const { businessToday } = await import("../lib/business-date.ts");
  const prefix = `PROD-PREVIEW-${randomUUID().slice(0, 8)}`, businessDate = businessToday();
  const user = { id: Number(actor.id), displayName: String(actor.display_name) };
  return db.transaction(async tx => {
    const insert = async (sql, values) => Number((await tx.prepare(`${sql} RETURNING id`).bind(...values).first()).id);
    const supplierId = await insert("INSERT INTO suppliers(company_id,code,name) VALUES (?,?,?)", [companyId, `${prefix}-SUP`, "生产验收原料供应商（虚构）"]);
    const sourceWarehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES (?,?,?,1)", [companyId, `${prefix}-RAW`, "生产验收原料批次仓（虚构）"]);
    const targetWarehouseId = await insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES (?,?,?,1)", [companyId, `${prefix}-FG`, "生产验收成品批次仓（虚构）"]);
    const productIds = {};
    for (const [key, label, unit] of [
      ["rawA", "精密原料 A", "个"], ["rawB", "辅助原料 B", "个"], ["disabledRaw", "停用原料（验证阻止提交）", "个"],
      ["editableFinished", "可编辑六位精度成品", "套"], ["archivedFinished", "归档 BOM 引用成品", "套"],
      ["disabledFinished", "含停用原料成品", "套"], ["readyFinished", "可真实领料完工成品", "套"],
    ]) productIds[key] = await insert("INSERT INTO products(company_id,code,name,unit,tax_rate) VALUES (?,?,?,?,0.13)", [companyId, `${prefix}-${key}`, `生产验收·${label}`, unit]);
    const production = payload => mutateProduction(tx, companyId, user, { companyId, requestId: randomUUID(), ...payload });
    const bom = (productId, lines, notes) => production({ action: "create_bom", productId, outputQuantity: "1", expectedActive: null, lines, notes });
    const work = (bomId, quantity, notes) => production({ action: "create_work_order", bomId, quantity, sourceWarehouseId, targetWarehouseId, plannedDate: businessDate, notes });
    const approve = result => production({ action: "approve", id: result.workOrder.id, revision: result.workOrder.revision });

    // The only opening stock in this fixture comes from real approved purchasing receipts.
    const purchase = payload => mutatePurchasing(tx, companyId, user, { companyId, requestId: randomUUID(), ...payload });
    let purchaseOrder = (await purchase({ action: "create", supplierId, warehouseId: sourceWarehouseId, orderDate: businessDate,
      expectedDate: null, notes: "虚构原料采购；库存由真实收货流程生成，不直接写余额。", lines: [
        { productId: productIds.rawA, quantity: "100", unitPrice: "2.5", taxRate: "0.13" },
        { productId: productIds.rawB, quantity: "100", unitPrice: "1.2", taxRate: "0.13" },
      ] })).order;
    purchaseOrder = (await purchase({ action: "approve", id: purchaseOrder.id, revision: purchaseOrder.revision })).order;
    const rawBatchNumber = "PROD-RAW-1";
    const received = await purchase({ action: "receive", id: purchaseOrder.id, revision: purchaseOrder.revision, businessDate,
      notes: "真实采购入库供生产领料验收", lines: purchaseOrder.lines.map(line => ({ purchaseOrderLineId: line.id, quantity: line.quantity, batchNumber: rawBatchNumber })) });

    const editableBom = (await bom(productIds.editableFinished, [
      { productId: productIds.rawA, quantity: "1.123456" }, { productId: productIds.rawB, quantity: "2.654321" },
    ], "场景 1：精确六位物料配方；修订时保留完整历史。")).bom;
    const editable = await work(editableBom.id, "2", "场景 1：未审核草稿，可修改数量、日期、仓库并查看版本。");

    const archivedBom = (await bom(productIds.archivedFinished, [{ productId: productIds.rawA, quantity: "2" }], "场景 2：原 BOM 快照。")).bom;
    const archivedDraft = await work(archivedBom.id, "3", "场景 2：该 BOM 已有新版本；本草稿仍允许明确保留原 BOM 快照编辑。");
    const replacementBom = (await production({ action: "revise_bom", sourceBomId: archivedBom.id, sourceRevision: archivedBom.revision,
      reason: "虚构验收创建明确修订版本", expectedActive: { id: archivedBom.id, revision: archivedBom.revision }, productId: productIds.archivedFinished,
      outputQuantity: "1", notes: "场景 2：新版本不改动已存在工单快照。", lines: [{ productId: productIds.rawA, quantity: "2.5" }] })).bom;

    const copySource = await approve(await work(editableBom.id, "5", "场景 3：已审批复制来源，新复制件不继承审批、领料、成本或完工。"));

    const disabledBom = (await bom(productIds.disabledFinished, [{ productId: productIds.disabledRaw, quantity: "1" }], "场景 4：原料后来停用。")).bom;
    const disabledDraft = await work(disabledBom.id, "4", "场景 4：停用引用必须明确处理；不能默默清空或通过审批。");
    await tx.prepare("UPDATE products SET status='archived',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?")
      .bind(productIds.disabledRaw, companyId).run();

    const readyBom = (await bom(productIds.readyFinished, [
      { productId: productIds.rawA, quantity: "2" }, { productId: productIds.rawB, quantity: "3" },
    ], "场景 5：每套实际材料成本 8.60；不含人工、制造费用及总账。")).bom;
    const ready = await approve(await work(readyBom.id, "2", "场景 5：已采购收货，选择 PROD-RAW-1 整单领料后，再整单完工入成品批次。"));
    const workSummary = ({ workOrder: w }) => ({ id: w.id, workOrderNumber: w.workOrderNumber, revision: w.revision, status: w.status, bomId: w.bomId });
    const bomSummary = b => ({ id: b.id, version: b.version, revision: b.revision, status: b.status, productId: b.productId });
    return { businessDate, supplierId, sourceWarehouseId, targetWarehouseId, productIds, rawBatchNumber, suggestedFinishedBatch: "PROD-FG-1",
      purchase: { id: received.order.id, orderNumber: received.order.orderNumber, receiptId: received.receipt.id, inventoryDocumentId: received.receipt.inventoryDocumentId },
      editableDraft: workSummary(editable), archivedBomDraft: { ...workSummary(archivedDraft), originalBom: bomSummary(await getProductionBom(tx, companyId, archivedBom.id)), replacementBom: bomSummary(replacementBom) },
      copySources: { bom: bomSummary(editableBom), workOrder: workSummary(copySource) }, disabledMaterialDraft: workSummary(disabledDraft),
      readyToIssue: { ...workSummary(ready), expectedMaterialCost: "17.200000000000", expectedFinishedUnitCost: "8.600000" } };
  });
}
