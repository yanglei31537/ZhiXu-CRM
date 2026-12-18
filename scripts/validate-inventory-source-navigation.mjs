import "./validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { seedProductionPreview } from "./seed-production-preview.mjs";

if (!process.argv.includes("--confirm-isolated-inventory-source-validation")) throw new Error("Explicit isolated validation flag required");
const original = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost"].includes(original.hostname) || original.port !== "55432") throw new Error("Only local PostgreSQL 55432 is accepted");
const name = `zhixu_validation_source_nav_${randomUUID().replaceAll("-", "")}`;
assert.match(name, /^zhixu_validation_source_nav_[a-f0-9]{32}$/);
const admin = new pg.Pool({ connectionString: original.href, max: 1 }); let pool, created = false, checks = 0;
const pass = label => { checks++; console.log(`PASS ${label}`); };
try {
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  const target = new URL(original.href); target.pathname = `/${name}`; process.env.DATABASE_URL = target.href;
  process.env.APP_ENV = "development"; process.env.DEMO_MODE = "false"; process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  pool = new pg.Pool({ connectionString: target.href, max: 5 });
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL("../drizzle-postgres", import.meta.url)) });
  const { PostgresDatabase } = await import("../db/postgres-compat.ts"); const db = new PostgresDatabase(pool);
  globalThis.__systemManagementPool = pool; globalThis.__systemManagementDatabase = db;
  const { getInventoryDocument, getInventoryDocuments, resolveInventoryDocumentSources } = await import("../lib/inventory-documents-service.ts");
  const { getProductionWorkOrder, mutateProduction } = await import("../lib/production-service.ts");
  const { getSalesFulfillmentOrder, mutateSalesFulfillment } = await import("../lib/sales-fulfillment-service.ts");
  const { mutateInventoryTransfer } = await import("../lib/inventory-transfer-service.ts");
  const { mutateInventoryOpening } = await import("../lib/inventory-opening-service.ts");
  const { getInventoryReturns, postInventoryReturn } = await import("../lib/inventory-returns-service.ts");
  const { applyReturnCredit } = await import("../lib/settlement-return-service.ts");
  const insert = async (sql, values = []) => Number((await pool.query(`${sql} RETURNING id`, values)).rows[0].id);
  const companyId = await insert("INSERT INTO companies(name,tax_number) VALUES ('来源导航验证','TESTCOMPANY0000001')");
  const foreign = await insert("INSERT INTO companies(name,tax_number) VALUES ('其他公司','TESTCOMPANY0000002')");
  const actor = { id: await insert("INSERT INTO users(username,display_name,must_change_password) VALUES ('source-nav-admin','来源管理员',0)"), displayName: "来源管理员" };
  await pool.query("INSERT INTO company_members(company_id,user_id,role,status) VALUES ($1,$2,'owner','active')", [companyId, actor.id]);
  // Different sequences prove the destination cannot be guessed by reusing inventory document IDs.
  await pool.query("SELECT setval(pg_get_serial_sequence('inventory_documents','id'),1000)");
  await pool.query("SELECT setval(pg_get_serial_sequence('orders','id'),200)");
  const fixture = await seedProductionPreview({ db, companyId, actorId: actor.id }), day = fixture.businessDate;
  const all = ["inventory.read", "products.read", "orders.read", "suppliers.read"];
  const link = async (documentId, module, expectedId, permissions = all) => {
    const detail = await getInventoryDocument(db, companyId, documentId, permissions);
    assert.equal(detail.sourceLinks.length, module === "purchasing" || module === "purchase-receipts" ? 2 : 1);
    const source = detail.sourceLinks.find(item => item.module === module);
    assert.ok(source); assert.equal(source.id, expectedId);
    assert.notEqual(documentId, expectedId); return detail;
  };
  const purchase = await link(fixture.purchase.inventoryDocumentId, "purchasing", fixture.purchase.id);
  assert.equal(purchase.sourceLinks.find(item => item.module === "purchasing").number, fixture.purchase.orderNumber);
  const actualReceipt = (await pool.query("SELECT r.id,d.document_number FROM purchase_receipts r JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id WHERE r.company_id=$1 AND r.inventory_document_id=$2", [companyId, fixture.purchase.inventoryDocumentId])).rows[0];
  const receiptLink = purchase.sourceLinks.find(item => item.module === "purchase-receipts");
  assert.equal(receiptLink.id, Number(actualReceipt.id)); assert.equal(receiptLink.number, actualReceipt.document_number);
  assert.deepEqual((await getInventoryDocument(db, companyId, purchase.id, ["inventory.read"])).sourceLinks, []);
  pass("inventory receipt resolves to genuine purchase-order and receipt ids with supplier permission projection");

  let work = await getProductionWorkOrder(db, companyId, fixture.readyToIssue.id);
  const production = body => mutateProduction(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  work = (await production({ action: "issue", id: work.id, revision: work.revision, businessDate: day, lines: work.lines.map(l => ({ workOrderLineId: l.id, batchNumber: fixture.rawBatchNumber })) })).workOrder;
  work = (await production({ action: "complete", id: work.id, revision: work.revision, businessDate: day, batchNumber: fixture.suggestedFinishedBatch })).workOrder;
  await link(work.issue.inventoryDocumentId, "production", work.id); await link(work.completion.inventoryDocumentId, "production", work.id);
  assert.deepEqual(await resolveInventoryDocumentSources(db, companyId, work.issue.inventoryDocumentId, ["inventory.read"]), []);
  pass("material issue and finished-goods receipt both resolve to the actual production work order");

  const groupId = await insert("INSERT INTO customer_groups(company_id,code,name) VALUES ($1,'G','来源集团')", [companyId]);
  const customerId = await insert("INSERT INTO customers(company_id,customer_group_id,code,name) VALUES ($1,$2,'C','来源客户')", [companyId, groupId]);
  const orderId = await insert("INSERT INTO orders(company_id,order_number,customer_group_id,customer_id,order_date,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,payment_status) VALUES ($1,'SOURCE-SALE',$2,$3,$4,10,0,10,0,'stored','unpaid')", [companyId, groupId, customerId, day]);
  await insert("INSERT INTO order_items(company_id,order_id,product_id,line_number,product_code,product_name,quantity,unit,unit_price,amount_excluding_tax,tax_amount,amount_including_tax,tax_rate) VALUES ($1,$2,$3,1,'OLD-RM','历史原料',1,'个',10,10,0,10,0)", [companyId, orderId, fixture.productIds.rawA]);
  const sale = await getSalesFulfillmentOrder(db, companyId, orderId);
  const shipped = await mutateSalesFulfillment(db, companyId, actor, { companyId, requestId: randomUUID(), action: "ship", id: sale.id, revision: sale.revision, businessDate: day, warehouseId: fixture.sourceWarehouseId, lines: [{ orderItemId: sale.lines[0].id, quantity: "1", batchNumber: fixture.rawBatchNumber }] });
  assert.notEqual(shipped.shipment.id, orderId); await link(shipped.shipment.inventoryDocumentId, "sales-fulfillment", orderId);
  pass("sales shipment resolves to source ORDER ID, never its shipment ID or stock document ID");

  for (const [sourceType, sourceId, kind, allowed] of [["sales_shipment", shipped.shipment.id, "sales_return", "orders.read"], ["purchase_receipt", fixture.purchase.receiptId, "purchase_return", "suppliers.read"]]) {
    const source = (await getInventoryReturns(db, companyId, new URLSearchParams({ sourceType, sourceId: String(sourceId) }))).source;
    const result = await postInventoryReturn(db, companyId, actor, { companyId, requestId: randomUUID(), action: "post", sourceType, sourceId, reason: "原单核对后实际退货", businessDate: day, lines: [{ sourceLineId: source.lines[0].id, quantity: "1" }] }, applyReturnCredit);
    const detail = await link(result.returnDocument.inventoryDocument.id, "returns", result.returnDocument.id, ["inventory.read", allowed]);
    assert.equal(detail.sourceLinks[0].kind, kind);
    assert.deepEqual(await resolveInventoryDocumentSources(db, companyId, detail.id, ["inventory.read", allowed === "orders.read" ? "suppliers.read" : "orders.read"]), []);
  }
  pass("sales and purchase returns retain their actual return ID and separate source permissions");

  const warehouse = async code => insert("INSERT INTO warehouses(company_id,code,name,batch_managed) VALUES ($1,$2,$2,1)", [companyId, code]);
  const dest = await warehouse("TRANSFER-TARGET");
  const transfer = body => mutateInventoryTransfer(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  let t = (await transfer({ action: "create", sourceWarehouseId: fixture.sourceWarehouseId, targetWarehouseId: dest, businessDate: day, reason: "原料跨仓调拨验证", lines: [{ productId: fixture.productIds.rawA, quantity: "1", sourceBatchNumber: fixture.rawBatchNumber, targetBatchNumber: "T1" }] })).transfer;
  t = (await transfer({ action: "approve", id: t.id, revision: t.revision })).transfer;
  t = (await transfer({ action: "reverse", id: t.id, revision: t.revision, businessDate: day, reason: "撤销错误目标仓库" })).transfer;
  await link(t.documentId, "inventory-transfers", t.id); await link(t.reversal.documentId, "inventory-transfers", t.id);
  pass("original and reversal inventory documents both navigate to the same genuine transfer");

  const opening = body => mutateInventoryOpening(db, companyId, actor, { companyId, requestId: randomUUID(), ...body });
  let o = (await opening({ action: "create", warehouseId: await warehouse("OPENING"), cutoffDate: "2020-01-01", costBasis: "book_cost", reason: "历史库存来源验证", lines: [{ productId: fixture.productIds.rawB, unit: "个", quantity: "2", unitCost: "3", sourceAmount: "6.00", batchNumber: "OPEN" }] })).opening;
  o = (await opening({ action: "approve", id: o.id, revision: o.revision, reason: "已核对全仓期初来源" })).opening;
  o = (await opening({ action: "reverse", id: o.id, revision: o.revision, businessDate: "2020-01-02", reason: "核对来源后冲销期初" })).opening;
  await link(o.documentId, "inventory-opening", o.id); await link(o.reversalDocumentId, "inventory-opening", o.id);
  pass("opening and its reversal keep the existing real opening source navigation");

  await assert.rejects(insert("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reason,reference_entity_type,reference_entity_id,created_by_user_id) VALUES ($1,'SPOOF','adjustment',$2,$3,'draft','仅伪装引用','purchase_order',$4,$5)", [companyId, day, fixture.sourceWarehouseId, String(fixture.purchase.id), actor.id]), error => error.code === "23514");
  const spoof = await insert("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reason,reference_entity_type,reference_entity_id,created_by_user_id) VALUES ($1,'TEXT-ONLY','adjustment',$2,$3,'draft','仅普通文字引用','external_reference',$4,$5)", [companyId, day, fixture.sourceWarehouseId, String(fixture.purchase.id), actor.id]);
  assert.deepEqual(await resolveInventoryDocumentSources(db, companyId, spoof, all), []);
  assert.deepEqual(await resolveInventoryDocumentSources(db, foreign, purchase.id, all), []);
  await assert.rejects(getInventoryDocument(db, foreign, purchase.id, all), e => e.code === "inventory_document_not_found");
  const listing = await getInventoryDocuments(db, companyId, new URLSearchParams({ id: String(purchase.id) }), all);
  assert.equal(listing.document.sourceLinks.find(item => item.module === "purchasing").id, fixture.purchase.id);
  pass("forged purchase stock identity is rejected; ordinary free-text IDs create no links; cross-company lookups resolve no source");

  const hasReturns = (await pool.query("SELECT to_regclass('public.production_material_returns') IS NOT NULL AS present")).rows[0].present;
  if (hasReturns || process.argv.includes("--with-production-material-return-candidate")) {
    // Apply only inside this exact disposable database, after real legacy production postings exist.
    const productionFingerprint = async () => (await pool.query(`SELECT md5(jsonb_build_object(
      'issues',(SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM production_issues i WHERE i.company_id=$1),
      'issueLines',(SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM production_issue_lines l WHERE l.company_id=$1),
      'completions',(SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM production_completions c WHERE c.company_id=$1))::text) AS hash`, [companyId])).rows[0].hash;
    const before = await productionFingerprint();
    if (!hasReturns) {
      const sql = await readFile(new URL("../drizzle-postgres/0057_production_material_returns.sql", import.meta.url), "utf8");
      const client = await pool.connect();
      try { await client.query("BEGIN"); for (const statement of sql.split("--> statement-breakpoint")) if (statement.trim()) await client.query(statement); await client.query("COMMIT"); }
      catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    }
    assert.equal(await productionFingerprint(), before);
    await link(work.issue.inventoryDocumentId, "production", work.id); await link(work.completion.inventoryDocumentId, "production", work.id);
    pass("production return migration preserves pre-existing completed production and source navigation");
    let returned = (await production({ action: "copy_work_order", sourceOrderId: work.id, sourceRevision: work.revision, reason: "完整退料来源导航隔离验收",
      bomId: work.bomId, quantity: work.quantity, sourceWarehouseId: work.sourceWarehouseId, targetWarehouseId: work.targetWarehouseId, plannedDate: day, notes: "真实来源与原料退回导航" })).workOrder;
    returned = (await production({ action: "approve", id: returned.id, revision: returned.revision })).workOrder;
    returned = (await production({ action: "issue", id: returned.id, revision: returned.revision, businessDate: day, lines: returned.lines.map(l => ({ workOrderLineId: l.id, batchNumber: fixture.rawBatchNumber })) })).workOrder;
    returned = (await production({ action: "return_all_and_close", id: returned.id, revision: returned.revision, businessDate: day, reason: "全部材料未使用并实物退回原仓库", confirmAllUnused: true })).workOrder;
    const returnDocument = await link(returned.materialReturn.inventoryDocumentId, "production", returned.id);
    assert.equal(returnDocument.documentType, "production_material_return");
    assert.deepEqual(returnDocument.lines.map(l => [l.quantity, l.unitCost]), [["4.000000", "2.500000"], ["6.000000", "1.200000"]]);
    assert.ok(returnDocument.lines.every(l => l.identitySource === "business_snapshot"));
    assert.ok(returnDocument.movements.every(m => m.movementType === "production_material_return" && m.reversalOf === null));
    assert.ok(returnDocument.relatedDocuments.some(d => d.id === returned.issue.inventoryDocumentId && d.relation === "production_issue"));
    const issueDocument = await link(returned.issue.inventoryDocumentId, "production", returned.id);
    assert.ok(issueDocument.relatedDocuments.some(d => d.id === returnDocument.id && d.relation === "production_material_return"));
    assert.deepEqual(await resolveInventoryDocumentSources(db, companyId, returnDocument.id, ["inventory.read"]), []);
    assert.deepEqual(await resolveInventoryDocumentSources(db, foreign, returnDocument.id, all), []);
    // Renaming current master data must not rewrite the original material identity shown on the return.
    await pool.query("UPDATE products SET name='当前名称已变更' WHERE id=$1 AND company_id=$2", [fixture.productIds.rawA, companyId]);
    const later = await getInventoryDocument(db, companyId, returnDocument.id, all);
    assert.equal(later.lines[0].productName, returnDocument.lines[0].productName);
    assert.notEqual(later.lines[0].productName, "当前名称已变更");
    pass("material return retains exact source identity, signed stock movement and bidirectional genuine issue/work-order navigation");
  }

  const token = randomBytes(32).toString("base64url");
  await insert("INSERT INTO users(username,display_name,global_role,must_change_password) VALUES ('source-bootstrap','启动占位','platform_admin',0)");
  await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES ($1,$2,NOW()+interval '1 day')", [actor.id, createHash("sha256").update(token).digest("hex")]);
  const { GET } = await import("../app/api/inventory-documents/route.ts");
  const response = await GET(new Request(`http://127.0.0.1:3001/api/inventory-documents?companyId=${companyId}&id=${purchase.id}`, { headers: { Cookie: `zhixu_session=${token}` } }));
  assert.equal(response.status, 200); assert.equal((await response.json()).document.sourceLinks.find(item => item.module === "purchasing").id, fixture.purchase.id);
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  const denied = await GET(new Request(`http://127.0.0.1:3001/api/inventory-documents?companyId=${foreign}&id=${purchase.id}`, { headers: { Cookie: `zhixu_session=${token}` } }));
  assert.equal(denied.status, 403);
  pass("real authenticated read-only API returns allowed source targets and denies foreign company access");
  console.log(JSON.stringify({ status: "PASS", checks, isolatedDatabase: name, userBusinessDataTouched: false }));
} catch (error) { console.error(`${error.code ?? error.name}: ${error.message}\n${error.stack ?? ""}`); process.exitCode = 1; }
finally { if (pool) await pool.end(); if (created) { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); console.log("Removed exact isolated source navigation database"); } await admin.end(); }
