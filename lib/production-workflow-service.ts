import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, enumValue, optionalText, plainObject, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { purchaseDecimal, purchaseRequestFingerprint } from "./purchasing-input";
import { getProductionMaterialReturn, returnAllProductionMaterials } from "./production-material-return";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
type VersionKind = "bom" | "work_order";
const versionSpec = (kind: VersionKind) => kind === "bom" ? { table: "production_bom_revisions", id: "bom_id" } : { table: "production_work_order_revisions", id: "work_order_id" };
async function history(db: Db, companyId: number, kind: VersionKind, id: number) {
  const spec = versionSpec(kind);
  const rows = await db.prepare(`SELECT v.revision,v.action,v.reason,v.created_at,u.display_name AS actor FROM ${spec.table} v JOIN users u ON u.id=v.actor_user_id WHERE v.${spec.id}=? AND v.company_id=? ORDER BY v.revision DESC`).bind(id, companyId).all<Row>();
  return rows.results.map(r => ({ revision: Number(r.revision), action: String(r.action), reason: String(r.reason), actor: String(r.actor), createdAt: String(r.created_at) }));
}
async function getVersion(db: Db, companyId: number, kind: VersionKind, id: number, revision: number) {
  const spec = versionSpec(kind);
  const row = await db.prepare(`SELECT snapshot_json FROM ${spec.table} WHERE ${spec.id}=? AND company_id=? AND revision=?`).bind(id, companyId, revision).first<Row>();
  if (!row) throw new AuthError("该历史修订不存在或尚未捕获，不会使用当前内容冒充历史版本", 404, "production_revision_not_found");
  return typeof row.snapshot_json === "string" ? JSON.parse(row.snapshot_json) as Row : row.snapshot_json as Row;
}
async function saveVersion(db: Db, companyId: number, kind: VersionKind, id: number, actor: Actor, requestId: string, action: string, reason: string) {
  const spec = versionSpec(kind), detail = kind === "bom" ? await getProductionBom(db, companyId, id) : await getProductionWorkOrder(db, companyId, id);
  if (await db.prepare(`SELECT id FROM ${spec.table} WHERE ${spec.id}=? AND company_id=? AND revision=?`).bind(id, companyId, detail.revision).first()) return;
  await db.prepare(`INSERT INTO ${spec.table}(company_id,${spec.id},revision,action,reason,actor_user_id,request_id,snapshot_json) VALUES (?,?,?,?,?,?,?,?::jsonb) ON CONFLICT(${spec.id},company_id,revision) DO NOTHING`)
    .bind(companyId, id, detail.revision, action, reason, actor.id, requestId, JSON.stringify({ ...detail, history: [] })).run();
}
const STATUSES = ["draft", "approved", "issued", "completed", "cancelled", "returned"] as const;
export const PRODUCTION_ACTIONS = ["create_bom", "revise_bom", "copy_bom", "archive_bom", "create_work_order", "update_work_order_draft", "copy_work_order", "approve", "issue", "complete", "cancel", "return_all_and_close"] as const;
const productView = (r: Row) => ({ productId: Number(r.product_id), productCode: String(r.product_code), productName: String(r.product_name), unit: String(r.unit) });
const orderSelect = `SELECT o.*,o.quantity::text AS quantity,o.bom_output_quantity::text AS bom_output_quantity,
  sw.name AS source_warehouse_name,sw.status AS source_warehouse_status,sw.batch_managed AS source_batch_managed,tw.name AS target_warehouse_name,tw.status AS target_warehouse_status,tw.batch_managed AS target_batch_managed,
  u.display_name AS created_by,a.display_name AS approved_by,COALESCE(i.material_cost,0)::text AS material_cost,
  CASE WHEN o.status='issued' THEN COALESCE(i.material_cost,0) ELSE 0 END::text AS work_in_progress_cost
  FROM production_work_orders o JOIN warehouses sw ON sw.id=o.source_warehouse_id AND sw.company_id=o.company_id
  JOIN warehouses tw ON tw.id=o.target_warehouse_id AND tw.company_id=o.company_id JOIN users u ON u.id=o.created_by_user_id
  LEFT JOIN users a ON a.id=o.approved_by_user_id LEFT JOIN production_issues i ON i.work_order_id=o.id AND i.company_id=o.company_id`;

export async function getProduction(db: Db, companyId: number, params: URLSearchParams) {
  if (params.has("bomId")) {
    const id = positiveInteger(params.get("bomId"), "物料清单");
    return { bom: await getProductionBom(db, companyId, id), ...(params.has("historyRevision") ? { versionSnapshot: await getVersion(db, companyId, "bom", id, positiveInteger(params.get("historyRevision"), "历史修订")) } : {}) };
  }
  if (params.has("id")) {
    const workOrder = await getProductionWorkOrder(db, companyId, positiveInteger(params.get("id"), "生产工单"));
    const rows = await db.prepare(`SELECT b.warehouse_id,b.product_id,b.batch_number,b.quantity_on_hand::text AS on_hand,b.quantity_reserved::text AS reserved,
      (b.quantity_on_hand-b.quantity_reserved)::text AS available,b.average_cost::text AS cost FROM inventory_balances b
      WHERE b.company_id=? AND b.warehouse_id=? AND EXISTS(SELECT 1 FROM production_work_order_lines l WHERE l.work_order_id=? AND l.company_id=b.company_id AND l.product_id=b.product_id)
      ORDER BY b.product_id,b.batch_number`).bind(companyId, workOrder.sourceWarehouseId, workOrder.id).all<Row>();
    return { workOrder, stock: rows.results.map(r => ({ warehouseId: Number(r.warehouse_id), productId: Number(r.product_id), batchNumber: String(r.batch_number), quantityOnHand: String(r.on_hand), quantityReserved: String(r.reserved), availableQuantity: String(r.available), averageCost: String(r.cost) })), ...(params.has("historyRevision") ? { versionSnapshot: await getVersion(db, companyId, "work_order", workOrder.id, positiveInteger(params.get("historyRevision"), "历史修订")) } : {}) };
  }
  const query = optionalText(params.get("q"), "关键词", 120), productQuery = optionalText(params.get("productQuery"), "商品关键词", 120);
  const options = await getProductionOptions(db, companyId, productQuery);
  if (params.get("optionsOnly") === "1") return { options };
  const status = params.get("status") ? enumValue(params.get("status"), STATUSES, "工单状态") : "";
  const page = pagination(params.get("page"), 1, 1_000_000), pageSize = pagination(params.get("pageSize"), 20, 100);
  const where = "o.company_id=? AND (?='' OR o.status=?) AND (?='' OR o.work_order_number ILIKE ? OR o.product_code ILIKE ? OR o.product_name ILIKE ?)";
  const values = [companyId, status, status, query, `%${query}%`, `%${query}%`, `%${query}%`];
  const count = await db.prepare(`SELECT COUNT(*)::integer AS total FROM production_work_orders o WHERE ${where}`).bind(...values).first<{ total: number }>();
  const rows = await db.prepare(`${orderSelect} WHERE ${where} ORDER BY o.planned_date DESC,o.id DESC LIMIT ? OFFSET ?`).bind(...values, pageSize, (page - 1) * pageSize).all<Row>();
  const bomRows = await db.prepare("SELECT b.*,b.output_quantity::text AS output_quantity,u.display_name AS created_by FROM production_boms b JOIN users u ON u.id=b.created_by_user_id WHERE b.company_id=? ORDER BY b.product_code,b.version DESC").bind(companyId).all<Row>();
  const bomLines = await db.prepare("SELECT *,quantity::text AS quantity FROM production_bom_lines WHERE company_id=? ORDER BY bom_id,line_number").bind(companyId).all<Row>();
  const groupedLines = new Map<number, Row[]>();
  for (const line of bomLines.results) { const id = Number(line.bom_id); const group = groupedLines.get(id) ?? []; group.push(line); groupedLines.set(id, group); }
  const boms = bomRows.results.map(row => mapBom(row, groupedLines.get(Number(row.id)) ?? []));
  return { workOrders: rows.results.map(mapWorkOrder), total: Number(count?.total ?? 0), page, pageSize, boms, options };
}
async function getProductionOptions(db: Db, companyId: number, productQuery: string) {
  const products = await db.prepare(`SELECT id,code,name,unit,specification FROM products WHERE company_id=? AND status='active'
    AND (?='' OR code ILIKE ? OR name ILIKE ? OR COALESCE(specification,'') ILIKE ?) ORDER BY code,id LIMIT 100`).bind(companyId, productQuery, `%${productQuery}%`, `%${productQuery}%`, `%${productQuery}%`).all<Row>();
  const warehouses = await db.prepare("SELECT id,code,name,batch_managed FROM warehouses WHERE company_id=? AND status='active' ORDER BY code,id").bind(companyId).all<Row>();
  return { products: products.results.map(r => ({ id: Number(r.id), code: String(r.code), name: String(r.name), unit: String(r.unit ?? ""), specification: String(r.specification ?? "") })),
    warehouses: warehouses.results.map(r => ({ id: Number(r.id), code: String(r.code), name: String(r.name), batchManaged: Number(r.batch_managed) === 1 })) };
}
export async function getProductionBom(db: Db, companyId: number, id: number) {
  const row = await db.prepare("SELECT b.*,b.output_quantity::text AS output_quantity,u.display_name AS created_by FROM production_boms b JOIN users u ON u.id=b.created_by_user_id WHERE b.id=? AND b.company_id=?").bind(id, companyId).first<Row>();
  if (!row) throw new AuthError("物料清单不存在或不属于当前公司", 404, "production_bom_not_found");
  const lines = await db.prepare("SELECT l.*,l.quantity::text AS quantity,p.status AS product_status,p.unit AS current_product_unit FROM production_bom_lines l JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id WHERE l.bom_id=? AND l.company_id=? ORDER BY l.line_number").bind(id, companyId).all<Row>();
  const current = await db.prepare("SELECT status,unit FROM products WHERE id=? AND company_id=?").bind(Number(row.product_id), companyId).first<Row>();
  const source = await db.prepare("SELECT o.*,b.version,b.product_code,b.product_name FROM production_bom_origins o JOIN production_boms b ON b.id=o.source_bom_id AND b.company_id=o.company_id WHERE o.bom_id=? AND o.company_id=?").bind(id, companyId).first<Row>();
  return { ...mapBom(row, lines.results), productStatus: String(current?.status ?? "missing"), currentProductUnit: String(current?.unit ?? ""),
    sourceBom: source ? { id: Number(source.source_bom_id), revision: Number(source.source_revision), version: Number(source.version), productCode: String(source.product_code), productName: String(source.product_name), action: String(source.action) } : null,
    history: await history(db, companyId, "bom", id) };
}
function mapBom(row: Row, lines: Row[]) {
  return { id: Number(row.id), ...productView(row), version: Number(row.version), outputQuantity: String(row.output_quantity), notes: String(row.notes), status: String(row.status), revision: Number(row.revision),
    createdBy: String(row.created_by), createdAt: String(row.created_at), archiveReason: String(row.archive_reason ?? ""),
    lines: lines.map(r => ({ id: Number(r.id), ...productView(r), lineNumber: Number(r.line_number), quantity: String(r.quantity), productStatus: r.product_status ? String(r.product_status) : undefined, currentProductUnit: r.current_product_unit ? String(r.current_product_unit) : undefined })) };
}
export async function getProductionWorkOrder(db: Db, companyId: number, id: number) {
  const row = await db.prepare(`${orderSelect} WHERE o.id=? AND o.company_id=?`).bind(id, companyId).first<Row>();
  if (!row) throw new AuthError("生产工单不存在或不属于当前公司", 404, "production_order_not_found");
  const lines = await db.prepare("SELECT l.*,l.bom_quantity::text AS bom_quantity,l.required_quantity::text AS required_quantity,p.status AS product_status,p.unit AS current_product_unit FROM production_work_order_lines l JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id WHERE l.work_order_id=? AND l.company_id=? ORDER BY l.line_number").bind(id, companyId).all<Row>();
  const current = await db.prepare("SELECT status,unit FROM products WHERE id=? AND company_id=?").bind(Number(row.product_id), companyId).first<Row>();
  const source = await db.prepare("SELECT o.*,w.work_order_number FROM production_work_order_origins o JOIN production_work_orders w ON w.id=o.source_work_order_id AND w.company_id=o.company_id WHERE o.work_order_id=? AND o.company_id=?").bind(id, companyId).first<Row>();
  const issue = await db.prepare(`SELECT i.*,i.material_cost::text AS material_cost,d.document_number,u.display_name AS created_by FROM production_issues i
    JOIN inventory_documents d ON d.id=i.inventory_document_id AND d.company_id=i.company_id JOIN users u ON u.id=i.created_by_user_id WHERE i.work_order_id=? AND i.company_id=?`).bind(id, companyId).first<Row>();
  const issueLines = issue ? (await db.prepare(`SELECT l.*,l.quantity::text AS quantity,l.unit_cost::text AS unit_cost,l.material_cost::text AS material_cost,
    (SELECT m.id FROM inventory_movements m WHERE m.document_line_id=l.inventory_document_line_id AND m.company_id=l.company_id ORDER BY m.id LIMIT 1) AS movement_id
    FROM production_issue_lines l WHERE l.issue_id=? AND l.company_id=? ORDER BY l.id`).bind(Number(issue.id), companyId).all<Row>()).results : [];
  const completion = await db.prepare(`SELECT c.*,c.quantity::text AS quantity,c.unit_cost::text AS unit_cost,c.material_cost::text AS material_cost,c.capitalized_cost::text AS capitalized_cost,
    c.rounding_difference::text AS rounding_difference,d.document_number,u.display_name AS created_by FROM production_completions c
    JOIN inventory_documents d ON d.id=c.inventory_document_id AND d.company_id=c.company_id JOIN users u ON u.id=c.created_by_user_id WHERE c.work_order_id=? AND c.company_id=?`).bind(id, companyId).first<Row>();
  const posting = (r: Row) => ({ id: Number(r.id), documentNumber: String(r.document_number), inventoryDocumentId: Number(r.inventory_document_id), businessDate: String(r.business_date), materialCost: String(r.material_cost), createdBy: String(r.created_by) });
  return { ...mapWorkOrder(row), productStatus: String(current?.status ?? "missing"), currentProductUnit: String(current?.unit ?? ""),
    sourceWorkOrder: source ? { id: Number(source.source_work_order_id), revision: Number(source.source_revision), workOrderNumber: String(source.work_order_number) } : null,
    history: await history(db, companyId, "work_order", id),
    lines: lines.results.map(r => ({ id: Number(r.id), bomLineId: Number(r.bom_line_id), ...productView(r), lineNumber: Number(r.line_number), bomQuantity: String(r.bom_quantity), requiredQuantity: String(r.required_quantity), productStatus: String(r.product_status), currentProductUnit: String(r.current_product_unit) })),
    issue: issue ? { ...posting(issue), lines: issueLines.map(r => ({ id: Number(r.id), inventoryDocumentLineId: Number(r.inventory_document_line_id), movementId: r.movement_id == null ? null : Number(r.movement_id), workOrderLineId: Number(r.work_order_line_id), productId: Number(r.product_id), batchNumber: String(r.batch_number), quantity: String(r.quantity), unitCost: String(r.unit_cost), materialCost: String(r.material_cost) })) } : null,
    materialReturn: row.status === "returned" ? await getProductionMaterialReturn(db, companyId, id) : null,
    completion: completion ? { ...posting(completion), batchNumber: String(completion.batch_number), quantity: String(completion.quantity), unitCost: String(completion.unit_cost), capitalizedCost: String(completion.capitalized_cost), roundingDifference: String(completion.rounding_difference) } : null };
}
function mapWorkOrder(r: Row) { return { id: Number(r.id), workOrderNumber: String(r.work_order_number), bomId: Number(r.bom_id), bomVersion: Number(r.bom_version), ...productView(r),
  quantity: String(r.quantity), bomOutputQuantity: String(r.bom_output_quantity), sourceWarehouseId: Number(r.source_warehouse_id), sourceWarehouseName: String(r.source_warehouse_name), sourceBatchManaged: Number(r.source_batch_managed) === 1,
  targetWarehouseId: Number(r.target_warehouse_id), targetWarehouseName: String(r.target_warehouse_name), targetBatchManaged: Number(r.target_batch_managed) === 1,
  sourceWarehouseStatus: String(r.source_warehouse_status), targetWarehouseStatus: String(r.target_warehouse_status),
  plannedDate: String(r.planned_date), notes: String(r.notes), status: String(r.status), revision: Number(r.revision), cancelReason: String(r.cancel_reason ?? ""), createdBy: String(r.created_by), approvedBy: r.approved_by ? String(r.approved_by) : null,
  createdAt: String(r.created_at), materialCost: String(r.material_cost), returnedMaterialCost: r.status === "returned" ? String(r.material_cost) : "0", workInProgressCost: String(r.work_in_progress_cost) }; }

export async function mutateProduction(db: Db, companyId: number, actor: Actor, payload: Row) {
  const action = enumValue(payload.action, PRODUCTION_ACTIONS, "生产操作"), requestId = requiredText(payload.requestId, "请求标识", 100);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new AuthError("请求标识格式无效", 400, "invalid_request_id");
  const hash = purchaseRequestFingerprint(payload);
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-production-v1'),?)").bind(companyId).run();
    const previous = await tx.prepare("SELECT actor_user_id,request_hash,response_json FROM production_requests WHERE company_id=? AND request_id=?").bind(companyId, requestId).first<Row>();
    if (previous) {
      if (Number(previous.actor_user_id) !== actor.id || previous.request_hash !== hash) throw new AuthError("请求标识已用于另一操作", 409, "idempotency_conflict");
      return { ...(typeof previous.response_json === "string" ? JSON.parse(previous.response_json) : previous.response_json) as Row, replayed: true };
    }
    if (!await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR SHARE").bind(companyId).first()) throw new AuthError("公司不存在或已停用", 404, "company_not_found");
    let id: number;
    if (["create_bom", "revise_bom", "copy_bom"].includes(action)) id = await createBom(tx, companyId, actor, payload);
    else if (action === "archive_bom") {
      assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision", "reason"]);
      id = positiveInteger(payload.id, "物料清单");
      const reason = correctionReason(payload.reason);
      const bom = await tx.prepare("SELECT status,revision FROM production_boms WHERE id=? AND company_id=? FOR UPDATE").bind(id, companyId).first<Row>();
      if (!bom) throw new AuthError("物料清单不存在", 404, "production_bom_not_found");
      assertRevision(bom, payload.revision);
      if (bom.status !== "active") throw new AuthError("物料清单已归档", 409, "production_bom_inactive");
      await saveVersion(tx, companyId, "bom", id, actor, requestId, "baseline", "旧物料清单首次捕获完整修订");
      await archiveBom(tx, companyId, id, actor.id, reason);
    } else if (action === "create_work_order") id = await createWorkOrder(tx, companyId, actor, payload);
    else if (action === "copy_work_order") {
      assertOnlyKeys(payload, ["companyId", "action", "requestId", "sourceOrderId", "sourceRevision", "reason", "bomId", "quantity", "sourceWarehouseId", "targetWarehouseId", "plannedDate", "notes"]);
      const sourceId = positiveInteger(payload.sourceOrderId, "来源工单"), reason = correctionReason(payload.reason);
      const source = await tx.prepare("SELECT revision FROM production_work_orders WHERE id=? AND company_id=? FOR UPDATE").bind(sourceId, companyId).first<Row>();
      if (!source) throw new AuthError("来源生产工单不存在", 404, "production_order_not_found");
      assertRevision(source, payload.sourceRevision);
      await saveVersion(tx, companyId, "work_order", sourceId, actor, requestId, "baseline", "复制前捕获完整来源工单");
      id = await createWorkOrder(tx, companyId, actor, workContent(payload));
      await tx.prepare("INSERT INTO production_work_order_origins(company_id,work_order_id,source_work_order_id,source_revision,reason,actor_user_id,request_id) VALUES (?,?,?,?,?,?,?)").bind(companyId, id, sourceId, Number(source.revision), reason, actor.id, requestId).run();
    }
    else {
      id = positiveInteger(payload.id, "生产工单");
      const order = await tx.prepare("SELECT *,quantity::text AS quantity FROM production_work_orders WHERE id=? AND company_id=? FOR UPDATE").bind(id, companyId).first<Row>();
      if (!order) throw new AuthError("生产工单不存在", 404, "production_order_not_found");
      assertRevision(order, payload.revision);
      await saveVersion(tx, companyId, "work_order", id, actor, requestId, "baseline", "变更前捕获完整工单修订");
      if (action === "update_work_order_draft") await updateWorkOrderDraft(tx, companyId, payload, order);
      else if (action === "approve") {
        assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision"]);
        if (order.status !== "draft") throw new AuthError("只有草稿工单可以审核", 409, "production_not_draft");
        await validateWorkUnits(tx, companyId, order);
        await warehouse(tx, companyId, Number(order.source_warehouse_id)); await warehouse(tx, companyId, Number(order.target_warehouse_id));
        await tx.prepare("UPDATE production_work_orders SET status='approved',approved_by_user_id=?,approved_at=CURRENT_TIMESTAMP,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(actor.id, id, companyId).run();
      } else if (action === "issue") await issueMaterials(tx, companyId, actor, payload, order);
      else if (action === "complete") await completeProduction(tx, companyId, actor, payload, order);
      else if (action === "return_all_and_close") await returnAllProductionMaterials(tx, companyId, actor, payload, order, hash);
      else {
        assertOnlyKeys(payload, ["companyId", "action", "requestId", "id", "revision", "reason"]);
        if (!["draft", "approved"].includes(String(order.status))) throw new AuthError("已领料工单不能直接取消；全部物料未耗用且已收回时，请使用全部退料并终止", 409, "production_cancel_blocked");
        await tx.prepare("UPDATE production_work_orders SET status='cancelled',cancel_reason=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(correctionReason(payload.reason), id, companyId).run();
      }
    }
    const isBom = ["create_bom", "revise_bom", "copy_bom", "archive_bom"].includes(action);
    await saveVersion(tx, companyId, isBom ? "bom" : "work_order", id, actor, requestId, action, typeof payload.reason === "string" ? payload.reason.trim() : "");
    const response = isBom ? { bom: await getProductionBom(tx, companyId, id), replayed: false } : { workOrder: await getProductionWorkOrder(tx, companyId, id), replayed: false };
    const changedWork = "workOrder" in response ? response.workOrder : undefined;
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
      .bind(companyId, actor.id, actor.displayName, action, isBom ? "production_bom" : "production_work_order", String(id), safeAuditJson({ ...payload, requestId: undefined, workOrderNumber: changedWork?.workOrderNumber, revision: changedWork?.revision,
        documentNumber: action === "return_all_and_close" ? changedWork?.materialReturn?.documentNumber : undefined, accountingScope: "materials_only", partialProductionSupported: false })).run();
    await tx.prepare("INSERT INTO production_requests(company_id,request_id,request_hash,actor_user_id,response_json) VALUES (?,?,?,?,?::jsonb)").bind(companyId, requestId, hash, actor.id, JSON.stringify(response)).run();
    return response;
  });
}

async function createBom(tx: Db, companyId: number, actor: Actor, p: Row) {
  assertOnlyKeys(p, ["companyId", "action", "requestId", "productId", "outputQuantity", "notes", "lines", "expectedActive", ...(p.action === "create_bom" ? [] : ["sourceBomId", "sourceRevision", "reason"])]);
  const productId = positiveInteger(p.productId, "成品"), outputQuantity = quantity(p.outputQuantity), notes = optionalText(p.notes, "备注", 2000);
  const requestId = String(p.requestId), reason = p.action === "create_bom" ? "" : correctionReason(p.reason);
  let source: Row | null = null;
  if (p.action !== "create_bom") {
    source = await tx.prepare("SELECT * FROM production_boms WHERE id=? AND company_id=? FOR UPDATE").bind(positiveInteger(p.sourceBomId, "来源物料清单"), companyId).first<Row>();
    if (!source) throw new AuthError("来源物料清单不存在", 404, "production_bom_not_found");
    assertRevision(source, p.sourceRevision);
    if (p.action === "revise_bom" && Number(source.product_id) !== productId) throw new AuthError("修订不能更换成品；请使用复制功能", 400, "production_revision_product_mismatch");
  }
  if (!Object.hasOwn(p, "expectedActive")) throw new AuthError("请明确核对当前启用物料清单后再保存", 400, "production_expected_active_required");
  const expected = p.expectedActive === null ? null : plainObject(p.expectedActive);
  if (expected) { assertOnlyKeys(expected, ["id", "revision"]); positiveInteger(expected.id, "预期物料清单"); positiveInteger(expected.revision, "预期修订"); }
  const existing = await tx.prepare("SELECT id,revision FROM production_boms WHERE company_id=? AND product_id=? AND status='active' FOR UPDATE").bind(companyId, productId).first<{ id: number; revision: number }>();
  if ((existing === null) !== (expected === null) || (existing && expected && (existing.id !== Number(expected.id) || existing.revision !== Number(expected.revision)))) throw new AuthError("当前启用物料清单已发生变化，请刷新后重新核对；未覆盖任何版本", 409, "production_active_bom_conflict");
  if (p.action === "create_bom" && (expected || existing)) throw new AuthError("该成品已有启用物料清单，请从明确来源修订或复制", 409, "production_bom_revision_required");
  const finished = await product(tx, companyId, productId);
  if (!Array.isArray(p.lines) || p.lines.length < 1 || p.lines.length > 100) throw new AuthError("物料清单须包含 1-100 项原料", 400, "production_invalid_lines");
  const lines = p.lines.map(value => { const line = plainObject(value); assertOnlyKeys(line, ["productId", "quantity"]); return { productId: positiveInteger(line.productId, "原料"), quantity: quantity(line.quantity) }; });
  if (new Set(lines.map(l => l.productId)).size !== lines.length) throw new AuthError("同一原料不能重复，请合并用量", 400, "production_duplicate_material");
  if (lines.some(l => l.productId === productId)) throw new AuthError("成品不能作为自身原料", 409, "production_bom_cycle");
  const snapshots = [];
  for (const line of lines) {
    const component = await product(tx, companyId, line.productId);
    const cycle = await tx.prepare(`WITH RECURSIVE edges AS (SELECT b.product_id AS finished,l.product_id AS component FROM production_boms b
      JOIN production_bom_lines l ON l.bom_id=b.id AND l.company_id=b.company_id WHERE b.company_id=? AND b.status='active' AND b.product_id<>?),
      reachable(id) AS (SELECT ?::integer UNION SELECT e.component FROM edges e JOIN reachable r ON e.finished=r.id) SELECT EXISTS(SELECT 1 FROM reachable WHERE id=?) AS cyclic`)
      .bind(companyId, productId, line.productId, productId).first<{ cyclic: boolean }>();
    if (cycle?.cyclic) throw new AuthError("该物料清单会形成循环依赖，不能保存", 409, "production_bom_cycle");
    snapshots.push({ ...line, component });
  }
  const version = await tx.prepare("SELECT COALESCE(MAX(version),0)+1 AS version FROM production_boms WHERE company_id=? AND product_id=?").bind(companyId, productId).first<{ version: number }>();
  if (source) await saveVersion(tx, companyId, "bom", Number(source.id), actor, requestId, "baseline", "捕获明确来源物料清单修订");
  if (existing) {
    await saveVersion(tx, companyId, "bom", existing.id, actor, requestId, "baseline", "替代前捕获完整物料清单");
    await archiveBom(tx, companyId, existing.id, actor.id, `已由物料清单第 ${version!.version} 版替代：${reason}`);
    await saveVersion(tx, companyId, "bom", existing.id, actor, requestId, "replaced", reason);
  }
  const header = await tx.prepare("INSERT INTO production_boms(company_id,product_id,product_code,product_name,unit,version,output_quantity,notes,created_by_user_id) VALUES (?,?,?,?,?,?,?::numeric,?,?) RETURNING id")
    .bind(companyId, productId, String(finished.code), String(finished.name), String(finished.unit), version!.version, outputQuantity, notes, actor.id).first<{ id: number }>();
  if (!header) throw new Error("物料清单创建失败");
  for (const [index, line] of snapshots.entries()) await tx.prepare("INSERT INTO production_bom_lines(company_id,bom_id,product_id,line_number,product_code,product_name,unit,quantity) VALUES (?,?,?,?,?,?,?,?::numeric)")
    .bind(companyId, header.id, line.productId, index + 1, String(line.component.code), String(line.component.name), String(line.component.unit), line.quantity).run();
  if (source) await tx.prepare("INSERT INTO production_bom_origins(company_id,bom_id,source_bom_id,source_revision,action,reason,actor_user_id,request_id,replaced_bom_id,replaced_revision) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .bind(companyId, header.id, Number(source.id), Number(source.revision), String(p.action), reason, actor.id, requestId, existing?.id ?? null, existing?.revision ?? null).run();
  return Number(header.id);
}
async function archiveBom(tx: Db, companyId: number, id: number, actorId: number, reason: string) {
  await tx.prepare("UPDATE production_boms SET status='archived',revision=revision+1,archived_by_user_id=?,archived_at=CURRENT_TIMESTAMP,archive_reason=? WHERE id=? AND company_id=?").bind(actorId, reason, id, companyId).run();
}
async function createWorkOrder(tx: Db, companyId: number, actor: Actor, p: Row) {
  assertOnlyKeys(p, ["companyId", "action", "requestId", "bomId", "quantity", "sourceWarehouseId", "targetWarehouseId", "plannedDate", "notes"]);
  const { bomId, qty, sourceWarehouseId, targetWarehouseId, plannedDate, notes, bom, requirements } = await workRequirements(tx, companyId, p);
  const header = await tx.prepare(`INSERT INTO production_work_orders(company_id,work_order_number,bom_id,bom_version,product_id,product_code,product_name,unit,quantity,bom_output_quantity,source_warehouse_id,target_warehouse_id,planned_date,notes,created_by_user_id)
    VALUES (?,?,?,?,?,?,?,?,?::numeric,?::numeric,?,?,?,?,?) RETURNING id`).bind(companyId, number("WO"), bomId, bom.version, bom.productId, bom.productCode, bom.productName, bom.unit, qty, bom.outputQuantity, sourceWarehouseId, targetWarehouseId, plannedDate, notes, actor.id).first<{ id: number }>();
  if (!header) throw new Error("生产工单创建失败");
  await insertWorkLines(tx, companyId, header.id, bomId, requirements);
  return Number(header.id);
}
const workContent = (p: Row): Row => ({ companyId: p.companyId, action: "create_work_order", requestId: p.requestId, bomId: p.bomId, quantity: p.quantity, sourceWarehouseId: p.sourceWarehouseId, targetWarehouseId: p.targetWarehouseId, plannedDate: p.plannedDate, notes: p.notes });
async function workRequirements(tx: Db, companyId: number, p: Row, retainedBomId?: number) {
  const bomId = positiveInteger(p.bomId, "物料清单"), qty = quantity(p.quantity), sourceWarehouseId = positiveInteger(p.sourceWarehouseId, "原料仓"), targetWarehouseId = positiveInteger(p.targetWarehouseId, "成品仓");
  const plannedDate = requiredText(p.plannedDate, "计划日期", 10), notes = optionalText(p.notes, "备注", 2000);
  if (!isStrictCalendarDate(plannedDate)) throw new AuthError("计划日期无效", 400, "production_invalid_date");
  const bom = await getProductionBom(tx, companyId, bomId);
  if (bom.status !== "active" && retainedBomId !== bomId) throw new AuthError("不能使用归档物料清单新建或更换工单配方", 409, "production_bom_inactive");
  await checkUnit(tx, companyId, bom.productId, bom.unit); await warehouse(tx, companyId, sourceWarehouseId); await warehouse(tx, companyId, targetWarehouseId);
  const requirements = [];
  for (const line of bom.lines) {
    await checkUnit(tx, companyId, line.productId, line.unit);
    const r = await tx.prepare(`SELECT ROUND(?::numeric*?::numeric/?::numeric,6)::text AS quantity,
      ROUND(?::numeric*?::numeric/?::numeric,6)*?::numeric=?::numeric*?::numeric AS exact,
      ?::numeric*?::numeric/?::numeric<=999999999999.999999 AS bounded`).bind(qty, line.quantity, bom.outputQuantity, qty, line.quantity, bom.outputQuantity, bom.outputQuantity, qty, line.quantity, qty, line.quantity, bom.outputQuantity).first<{ quantity: string; exact: boolean; bounded: boolean }>();
    if (!r?.exact || !r.bounded || Number(r.quantity) <= 0) throw new AuthError(`原料 ${line.productCode} 用量超过六位小数或数量范围，请调整成品数量或物料清单基数`, 400, "production_quantity_precision");
    requirements.push({ line, quantity: r.quantity });
  }
  return { bomId, qty, sourceWarehouseId, targetWarehouseId, plannedDate, notes, bom, requirements };
}
async function insertWorkLines(tx: Db, companyId: number, id: number, bomId: number, requirements: Awaited<ReturnType<typeof workRequirements>>["requirements"]) {
  for (const r of requirements) await tx.prepare("INSERT INTO production_work_order_lines(company_id,work_order_id,bom_id,bom_line_id,product_id,line_number,product_code,product_name,unit,bom_quantity,required_quantity) VALUES (?,?,?,?,?,?,?,?,?,?::numeric,?::numeric)")
    .bind(companyId, id, bomId, r.line.id, r.line.productId, r.line.lineNumber, r.line.productCode, r.line.productName, r.line.unit, r.line.quantity, r.quantity).run();
}
async function updateWorkOrderDraft(tx: Db, companyId: number, p: Row, order: Row) {
  assertOnlyKeys(p, ["companyId", "action", "requestId", "id", "revision", "reason", "bomId", "quantity", "sourceWarehouseId", "targetWarehouseId", "plannedDate", "notes"]);
  correctionReason(p.reason);
  if (order.status !== "draft" || order.approved_by_user_id || order.approved_at || await tx.prepare("SELECT id FROM production_issues WHERE work_order_id=? AND company_id=? UNION ALL SELECT id FROM production_completions WHERE work_order_id=? AND company_id=?").bind(Number(order.id), companyId, Number(order.id), companyId).first()) throw new AuthError("仅从未审核且未发生任何领料/完工的草稿可编辑", 409, "production_not_draft");
  const { bomId, qty, sourceWarehouseId, targetWarehouseId, plannedDate, notes, bom, requirements } = await workRequirements(tx, companyId, p, Number(order.bom_id));
  const id = Number(order.id), sameBom = Number(order.bom_id) === bomId;
  if (sameBom) {
    for (const r of requirements) await tx.prepare("UPDATE production_work_order_lines SET required_quantity=?::numeric WHERE company_id=? AND work_order_id=? AND bom_line_id=?").bind(r.quantity, companyId, id, r.line.id).run();
  } else await tx.prepare("DELETE FROM production_work_order_lines WHERE company_id=? AND work_order_id=?").bind(companyId, id).run();
  await tx.prepare(`UPDATE production_work_orders SET bom_id=?,bom_version=?,product_id=?,product_code=?,product_name=?,unit=?,quantity=?::numeric,bom_output_quantity=?::numeric,
    source_warehouse_id=?,target_warehouse_id=?,planned_date=?,notes=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`)
    .bind(bomId, bom.version, bom.productId, bom.productCode, bom.productName, bom.unit, qty, bom.outputQuantity, sourceWarehouseId, targetWarehouseId, plannedDate, notes, id, companyId).run();
  if (!sameBom) await insertWorkLines(tx, companyId, id, bomId, requirements);
}
async function issueMaterials(tx: Db, companyId: number, actor: Actor, p: Row, order: Row) {
  assertOnlyKeys(p, ["companyId", "action", "requestId", "id", "revision", "businessDate", "lines"]);
  if (order.status !== "approved") throw new AuthError("只有已审核且未领料工单可以整单领料", 409, "production_not_approved");
  const day = actualDate(p.businessDate, String(order.planned_date)), source = await warehouse(tx, companyId, Number(order.source_warehouse_id));
  await validateWorkUnits(tx, companyId, order);
  const work = await getProductionWorkOrder(tx, companyId, Number(order.id));
  if (!Array.isArray(p.lines) || p.lines.length !== work.lines.length) throw new AuthError("一期须一次领齐全部原料，每行选择一个批次", 400, "production_full_issue_required");
  const entries = p.lines.map(value => { const r = plainObject(value); assertOnlyKeys(r, ["workOrderLineId", "batchNumber"]); return { id: positiveInteger(r.workOrderLineId, "工单原料行"), batchNumber: batch(r.batchNumber, Number(source.batch_managed) === 1) }; });
  if (new Set(entries.map(r => r.id)).size !== entries.length || entries.some(r => !work.lines.some(l => l.id === r.id))) throw new AuthError("领料行与工单快照不一致", 409, "production_issue_line_invalid");
  const consumed = [];
  for (const line of work.lines) {
    const chosen = entries.find(r => r.id === line.id)!;
    await noBackdate(tx, companyId, work.sourceWarehouseId, line.productId, chosen.batchNumber, day);
    const balance = await tx.prepare(`UPDATE inventory_balances SET quantity_on_hand=quantity_on_hand-?::numeric,revision=revision+1,updated_at=CURRENT_TIMESTAMP
      WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=? AND quantity_on_hand-quantity_reserved>=?::numeric RETURNING average_cost::text AS cost`)
      .bind(line.requiredQuantity, companyId, work.sourceWarehouseId, line.productId, chosen.batchNumber, line.requiredQuantity).first<{ cost: string }>();
    if (!balance) throw new AuthError(`原料 ${line.productCode} 所选批次可用库存不足，未执行整单领料`, 409, "production_insufficient_stock");
    const cost = await tx.prepare("SELECT (?::numeric*?::numeric)::text AS cost").bind(line.requiredQuantity, balance.cost).first<{ cost: string }>();
    consumed.push({ line, batchNumber: chosen.batchNumber, unitCost: balance.cost, cost: cost!.cost });
  }
  const totals = await tx.prepare("SELECT SUM(value::numeric)::text AS cost FROM jsonb_array_elements_text(?::jsonb)").bind(JSON.stringify(consumed.map(l => l.cost))).first<{ cost: string }>();
  const documentId = await stockDocument(tx, companyId, actor, work.id, work.sourceWarehouseId, day, "production_issue", "MI", Number(order.approved_by_user_id));
  const issue = await tx.prepare("INSERT INTO production_issues(company_id,work_order_id,inventory_document_id,business_date,material_cost,created_by_user_id) VALUES (?,?,?,?,?::numeric,?) RETURNING id")
    .bind(companyId, work.id, documentId, day, totals!.cost, actor.id).first<{ id: number }>();
  if (!issue) throw new Error("领料记录创建失败");
  for (const item of consumed) {
    const lineId = await stockLine(tx, companyId, actor, documentId, work.sourceWarehouseId, item.line.productId, item.line.lineNumber, item.line.requiredQuantity, item.unitCost, item.batchNumber, day, "production_out");
    await tx.prepare(`INSERT INTO production_issue_lines(company_id,issue_id,work_order_id,work_order_line_id,product_id,inventory_document_id,inventory_document_line_id,batch_number,quantity,unit_cost,material_cost)
      VALUES (?,?,?,?,?,?,?,?,?::numeric,?::numeric,?::numeric)`).bind(companyId, issue.id, work.id, item.line.id, item.line.productId, documentId, lineId, item.batchNumber, item.line.requiredQuantity, item.unitCost, item.cost).run();
  }
  await tx.prepare("UPDATE production_work_orders SET status='issued',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(work.id, companyId).run();
}
async function completeProduction(tx: Db, companyId: number, actor: Actor, p: Row, order: Row) {
  assertOnlyKeys(p, ["companyId", "action", "requestId", "id", "revision", "businessDate", "batchNumber"]);
  if (order.status !== "issued") throw new AuthError("只有整单领料后的工单可以完工入库", 409, "production_not_issued");
  const work = await getProductionWorkOrder(tx, companyId, Number(order.id));
  if (!work.issue) throw new AuthError("缺少实际领料记录，不能虚拟完工", 409, "production_issue_missing");
  const day = actualDate(p.businessDate, work.issue.businessDate), target = await warehouse(tx, companyId, work.targetWarehouseId), batchNumber = batch(p.batchNumber, Number(target.batch_managed) === 1);
  await checkUnit(tx, companyId, work.productId, work.unit); await noBackdate(tx, companyId, work.targetWarehouseId, work.productId, batchNumber, day);
  const cost = await tx.prepare(`SELECT ROUND(total/qty,6)::text AS unit_cost,(qty*ROUND(total/qty,6))::text AS capitalized_cost,
    (total-qty*ROUND(total/qty,6))::text AS difference,ROUND(total/qty,6)<100000000000000 AS bounded FROM (SELECT ?::numeric AS total,?::numeric AS qty) v`)
    .bind(work.issue.materialCost, work.quantity).first<{ unit_cost: string; capitalized_cost: string; difference: string; bounded: boolean }>();
  if (!cost?.bounded) throw new AuthError("成品单位成本超出库存精度范围，不能入库", 409, "production_cost_range");
  await tx.prepare(`INSERT INTO inventory_balances(company_id,warehouse_id,product_id,batch_number,quantity_on_hand,quantity_reserved,average_cost)
    VALUES (?,?,?,?,?::numeric,0,?::numeric) ON CONFLICT(company_id,warehouse_id,product_id,batch_number) DO UPDATE SET
    average_cost=CASE WHEN inventory_balances.quantity_on_hand>0 THEN
    (inventory_balances.quantity_on_hand*inventory_balances.average_cost+EXCLUDED.quantity_on_hand*EXCLUDED.average_cost)/(inventory_balances.quantity_on_hand+EXCLUDED.quantity_on_hand)
    ELSE EXCLUDED.average_cost END,quantity_on_hand=inventory_balances.quantity_on_hand+EXCLUDED.quantity_on_hand,revision=inventory_balances.revision+1,updated_at=CURRENT_TIMESTAMP`)
    .bind(companyId, work.targetWarehouseId, work.productId, batchNumber, work.quantity, cost.unit_cost).run();
  const documentId = await stockDocument(tx, companyId, actor, work.id, work.targetWarehouseId, day, "production_receipt", "MO", Number(order.approved_by_user_id));
  const lineId = await stockLine(tx, companyId, actor, documentId, work.targetWarehouseId, work.productId, 1, work.quantity, cost.unit_cost, batchNumber, day, "production_in");
  await tx.prepare(`INSERT INTO production_completions(company_id,work_order_id,product_id,inventory_document_id,inventory_document_line_id,business_date,batch_number,quantity,unit_cost,material_cost,capitalized_cost,rounding_difference,created_by_user_id)
    VALUES (?,?,?,?,?,?,?,?::numeric,?::numeric,?::numeric,?::numeric,?::numeric,?)`).bind(companyId, work.id, work.productId, documentId, lineId, day, batchNumber, work.quantity, cost.unit_cost, work.issue.materialCost, cost.capitalized_cost, cost.difference, actor.id).run();
  await tx.prepare("UPDATE production_work_orders SET status='completed',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(work.id, companyId).run();
}
async function stockDocument(tx: Db, companyId: number, actor: Actor, workOrderId: number, warehouseId: number, day: string, type: string, prefix: string, approvedBy: number) {
  const r = await tx.prepare(`INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reference_entity_type,reference_entity_id,reason,created_by_user_id,approved_by_user_id,approved_at)
    VALUES (?,?,?,?,?,'posted','production_work_order',?,'整单生产材料流转',?,?,CURRENT_TIMESTAMP) RETURNING id`).bind(companyId, number(prefix), type, day, warehouseId, String(workOrderId), actor.id, approvedBy).first<{ id: number }>();
  if (!r) throw new Error("生产库存单创建失败"); return Number(r.id);
}
async function stockLine(tx: Db, companyId: number, actor: Actor, documentId: number, warehouseId: number, productId: number, line: number, qty: string, cost: string, batchNumber: string, day: string, type: "production_out" | "production_in") {
  const r = await tx.prepare("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES (?,?,?,?,?::numeric,?::numeric,?) RETURNING id").bind(companyId, documentId, productId, line, qty, cost, batchNumber).first<{ id: number }>();
  if (!r) throw new Error("生产库存明细创建失败");
  await tx.prepare(`INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id)
    VALUES (?,?,?,?,?,?,?,?::numeric*?::numeric,?::numeric,?,?)`).bind(companyId, documentId, r.id, warehouseId, productId, type, day, qty, type === "production_out" ? "-1" : "1", cost, batchNumber, actor.id).run();
  return Number(r.id);
}
async function product(tx: Db, companyId: number, id: number) {
  const p = await tx.prepare("SELECT id,code,name,unit FROM products WHERE id=? AND company_id=? AND status='active' FOR SHARE").bind(id, companyId).first<Row>();
  if (!p || !String(p.unit ?? "").trim()) throw new AuthError("请选择当前公司有效且设有库存单位的商品", 409, "production_product_invalid");
  return { id: Number(p.id), code: String(p.code), name: String(p.name), unit: String(p.unit).trim() };
}
async function checkUnit(tx: Db, companyId: number, productId: number, unit: string) {
  const p = await product(tx, companyId, productId);
  if (p.unit !== unit.trim()) throw new AuthError("商品库存单位与生产快照不一致，不能换算后直接过账", 409, "production_unit_mismatch");
}
async function validateWorkUnits(tx: Db, companyId: number, order: Row) {
  await checkUnit(tx, companyId, Number(order.product_id), String(order.unit));
  const lines = await tx.prepare("SELECT product_id,unit FROM production_work_order_lines WHERE work_order_id=? AND company_id=?").bind(Number(order.id), companyId).all<Row>();
  if (!lines.results.length) throw new AuthError("生产工单缺少原料快照", 409, "production_invalid_lines");
  for (const l of lines.results) await checkUnit(tx, companyId, Number(l.product_id), String(l.unit));
}
async function warehouse(tx: Db, companyId: number, id: number) {
  const r = await tx.prepare("SELECT id,batch_managed FROM warehouses WHERE id=? AND company_id=? AND status='active' FOR SHARE").bind(id, companyId).first<Row>();
  if (!r) throw new AuthError("请选择当前公司有效仓库", 409, "production_warehouse_invalid"); return r;
}
async function noBackdate(tx: Db, companyId: number, warehouseId: number, productId: number, batchNumber: string, day: string) {
  const row = await tx.prepare("SELECT MAX(business_date)::text AS day FROM inventory_movements WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=?").bind(companyId, warehouseId, productId, batchNumber).first<{ day: string | null }>();
  if (row?.day && day < row.day) throw new AuthError("该商品批次存在更晚库存记录，不能倒序生产过账", 409, "production_backdate_conflict");
}
function actualDate(value: unknown, earliest: string) { const day = requiredText(value, "业务日期", 10); if (!isStrictCalendarDate(day) || day > businessToday()) throw new AuthError("业务日期无效或晚于今天", 400, "production_invalid_date"); if (day < earliest) throw new AuthError(`业务日期不能早于 ${earliest}`, 400, "production_date_before_source"); return day; }
function batch(value: unknown, managed: boolean) { const b = optionalText(value, "批次", 120); if (managed && !b || !managed && b) throw new AuthError(managed ? "批次仓库必须选择或填写批次" : "普通仓库不使用批次", 400, "production_batch_invalid"); return b; }
function quantity(value: unknown) { try { return purchaseDecimal(value, "生产数量", { positive: true }); } catch (e) { throw new AuthError(e instanceof Error ? e.message : "数量无效", 400, "production_quantity_invalid"); } }
function assertRevision(row: Row, value: unknown) { if (Number(row.revision) !== positiveInteger(value, "版本")) throw new AuthError("单据已更新，请刷新后重试", 409, "revision_conflict"); }
function correctionReason(value: unknown) { const reason = requiredText(value, "原因", 500); if (reason.length < 4) throw new AuthError("原因至少 4 个字符", 400, "reason_too_short"); return reason; }
function number(prefix: string) { return `${prefix}-${businessToday().replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`; }
function pagination(value: string | null, fallback: number, max: number) { if (!value) return fallback; const n = Number(value); if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new AuthError("分页参数无效", 400, "invalid_pagination"); return n; }
