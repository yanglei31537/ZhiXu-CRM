import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { isStrictCalendarDate } from "./business-date";
import { enumValue, jsonRecordForResponse, optionalText, positiveInteger } from "./enterprise-api-security";
import { INVENTORY_DOCUMENT_TYPES } from "./inventory-document-types";
import { canOpenInventorySource, type InventorySourceLink } from "./inventory-source-navigation";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
// A rolling local upgrade must not break all existing inventory inquiry before 0057 is applied.
async function hasProductionMaterialReturns(db: Db) {
  const schema = await db.prepare("SELECT to_regclass('public.production_material_returns') IS NOT NULL AND to_regclass('public.production_material_return_lines') IS NOT NULL AS ready").first<{ ready: boolean }>();
  return schema?.ready === true;
}
const joins = `FROM inventory_documents d JOIN warehouses w ON w.id=d.warehouse_id AND w.company_id=d.company_id
  LEFT JOIN warehouses tw ON tw.id=d.target_warehouse_id AND tw.company_id=d.company_id JOIN users u ON u.id=d.created_by_user_id LEFT JOIN users a ON a.id=d.approved_by_user_id`;
const header = `SELECT d.*,w.name AS warehouse_name,tw.name AS target_warehouse_name,u.display_name AS created_by,a.display_name AS approved_by,
  (SELECT COUNT(*)::integer FROM inventory_document_lines l WHERE l.document_id=d.id AND l.company_id=d.company_id) AS line_count,
  (SELECT COALESCE(SUM(l.quantity*l.unit_cost),0)::text FROM inventory_document_lines l WHERE l.document_id=d.id AND l.company_id=d.company_id) AS line_cost,
  (SELECT COALESCE(SUM(m.quantity_delta),0)::text FROM inventory_movements m WHERE m.document_id=d.id AND m.company_id=d.company_id) AS net_quantity,
  (SELECT COALESCE(SUM(m.quantity_delta*m.unit_cost),0)::text FROM inventory_movements m WHERE m.document_id=d.id AND m.company_id=d.company_id) AS net_cost ${joins}`;
async function mapDocument(r: Row) { return { id: Number(r.id), customValues: await jsonRecordForResponse(r.custom_values), documentNumber: String(r.document_number), documentType: String(r.document_type), businessDate: String(r.business_date), status: String(r.status),
  warehouseId: Number(r.warehouse_id), warehouseName: String(r.warehouse_name), targetWarehouseId: r.target_warehouse_id ? Number(r.target_warehouse_id) : null, targetWarehouseName: r.target_warehouse_name ? String(r.target_warehouse_name) : null,
  reason: String(r.reason ?? ""), referenceEntityType: r.reference_entity_type ? String(r.reference_entity_type) : null, referenceEntityId: r.reference_entity_id ? String(r.reference_entity_id) : null,
  createdBy: String(r.created_by), createdByUserId: Number(r.created_by_user_id), createdAt: String(r.created_at), approvedBy: r.approved_by ? String(r.approved_by) : null,
  approvedByUserId: r.approved_by_user_id ? Number(r.approved_by_user_id) : null, approvedAt: r.approved_at ? String(r.approved_at) : null, revision: Number(r.revision),
  lineCount: Number(r.line_count), lineCostAmount: String(r.line_cost), netMovementQuantity: String(r.net_quantity), netMovementCost: String(r.net_cost) }; }

/** Read-only snapshot avoids half-draft/half-posted detail during a concurrent approval. */
export async function getInventoryDocuments(db: Db, companyId: number, params: URLSearchParams, permissions?: readonly string[]) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    if (params.has("id")) return { document: await getInventoryDocument(tx, companyId, positiveInteger(params.get("id"), "库存单据"), permissions) };
    const q = optionalText(params.get("q"), "关键词", 120), productQuery = optionalText(params.get("productQuery"), "商品关键词", 120);
    const type = params.get("type") ? enumValue(params.get("type"), Object.keys(INVENTORY_DOCUMENT_TYPES), "单据类型") : "";
    const status = params.get("status") ? enumValue(params.get("status"), ["draft", "posted", "cancelled"], "状态") : "";
    const warehouseId = params.has("warehouseId") && params.get("warehouseId") ? positiveInteger(params.get("warehouseId"), "仓库") : 0;
    const productId = params.has("productId") && params.get("productId") ? positiveInteger(params.get("productId"), "商品") : 0;
    const dateFrom = filterDate(params.get("dateFrom")), dateTo = filterDate(params.get("dateTo"));
    if (dateFrom && dateTo && dateFrom > dateTo) throw new AuthError("开始日期不能晚于结束日期", 400, "invalid_date_range");
    const page = pageNumber(params.get("page"), 1, 1000000), pageSize = pageNumber(params.get("pageSize"), 20, 100);
    const where = `d.company_id=? AND (?='' OR d.document_type=?) AND (?='' OR d.status=?)
      AND (?='' OR d.business_date>=NULLIF(?,'')::date) AND (?='' OR d.business_date<=NULLIF(?,'')::date)
      AND (?=0 OR d.warehouse_id=? OR d.target_warehouse_id=? OR EXISTS(SELECT 1 FROM inventory_movements m WHERE m.company_id=d.company_id AND m.document_id=d.id AND m.warehouse_id=?))
      AND (?=0 OR EXISTS(SELECT 1 FROM inventory_document_lines l WHERE l.company_id=d.company_id AND l.document_id=d.id AND l.product_id=?))
      AND (?='' OR EXISTS(SELECT 1 FROM inventory_document_lines l JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id
        WHERE l.company_id=d.company_id AND l.document_id=d.id AND (p.code ILIKE ? OR p.name ILIKE ?)))
      AND (?='' OR d.document_number ILIKE ? OR COALESCE(d.reason,'') ILIKE ? OR COALESCE(d.reference_entity_id,'')=?)`;
    const values = [companyId, type, type, status, status, dateFrom, dateFrom, dateTo, dateTo, warehouseId, warehouseId, warehouseId, warehouseId, productId, productId, productQuery, `%${productQuery}%`, `%${productQuery}%`, q, `%${q}%`, `%${q}%`, q];
    const count = await tx.prepare(`SELECT COUNT(*)::integer AS total ${joins} WHERE ${where}`).bind(...values).first<{ total: number }>();
    const rows = await tx.prepare(`${header} WHERE ${where} ORDER BY d.business_date DESC,d.id DESC LIMIT ? OFFSET ?`).bind(...values, pageSize, (page - 1) * pageSize).all<Row>();
    const warehouses = (await tx.prepare("SELECT id,code,name,status FROM warehouses WHERE company_id=? ORDER BY code,id").bind(companyId).all<Row>()).results;
    return { documents: await Promise.all(rows.results.map(mapDocument)), total: Number(count?.total ?? 0), page, pageSize, options: { warehouses } };
  });
}
export async function getInventoryDocument(db: Db, companyId: number, id: number, permissions?: readonly string[]) {
  const r = await db.prepare(`${header} WHERE d.company_id=? AND d.id=?`).bind(companyId, id).first<Row>();
  if (!r) throw new AuthError("库存单据不存在或不属于当前公司", 404, "inventory_document_not_found");
  const sourceLinks = await resolveInventoryDocumentSources(db, companyId, id, permissions);
  const materialReturnsReady = await hasProductionMaterialReturns(db);
  // Prefer immutable business snapshots; reversal lines inherit the original movement's line.
  const lines = (await db.prepare(`SELECT l.id,l.line_number,l.product_id,l.custom_values,l.quantity::text AS quantity,l.unit_cost::text AS unit_cost,
    (l.quantity*l.unit_cost)::text AS cost_amount,COALESCE(l.batch_number,'') AS batch_number,
    COALESCE(${materialReturnsReady ? "mr.product_code," : ""}st.product_code,op.product_code,t.product_code,rl.product_code,pl.product_code,oi.product_code,wl.product_code,wo.product_code,p.code) AS product_code,
    COALESCE(${materialReturnsReady ? "mr.product_name," : ""}st.product_name,op.product_name,t.product_name,rl.product_name,pl.product_name,oi.product_name,wl.product_name,wo.product_name,p.name) AS product_name,
    COALESCE(${materialReturnsReady ? "mr.unit," : ""}st.unit,op.unit,t.unit,rl.unit,pl.unit,oi.unit,wl.unit,wo.unit,p.unit,'') AS unit,
    CASE WHEN COALESCE(${materialReturnsReady ? "mr.id," : ""}st.id,op.id,t.id,rl.id,pl.id,oi.id,wl.id,wo.id) IS NULL THEN 'current_catalog' ELSE 'business_snapshot' END AS identity_source
    FROM inventory_document_lines l JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id
    LEFT JOIN LATERAL (SELECT original.document_line_id AS id FROM inventory_movements m JOIN inventory_movements original ON original.id=m.reversal_of_id AND original.company_id=m.company_id WHERE m.document_line_id=l.id AND m.company_id=l.company_id ORDER BY m.id LIMIT 1) original_line ON TRUE
    LEFT JOIN inventory_transfer_lines t ON t.document_line_id=COALESCE(original_line.id,l.id) AND t.company_id=l.company_id
    LEFT JOIN inventory_opening_lines op ON op.document_line_id=COALESCE(original_line.id,l.id) AND op.company_id=l.company_id
    LEFT JOIN inventory_stocktake_lines st ON st.document_line_id=COALESCE(original_line.id,l.id) AND st.company_id=l.company_id
    ${materialReturnsReady ? "LEFT JOIN production_material_return_lines mr ON mr.inventory_document_line_id=COALESCE(original_line.id,l.id) AND mr.company_id=l.company_id" : ""}
    LEFT JOIN inventory_return_lines rl ON rl.inventory_document_line_id=COALESCE(original_line.id,l.id) AND rl.company_id=l.company_id
    LEFT JOIN purchase_receipt_lines pr ON pr.inventory_document_line_id=COALESCE(original_line.id,l.id) AND pr.company_id=l.company_id
    LEFT JOIN purchase_order_lines pl ON pl.id=pr.purchase_order_line_id AND pl.company_id=l.company_id
    LEFT JOIN sales_shipment_lines sl ON sl.inventory_document_line_id=COALESCE(original_line.id,l.id) AND sl.company_id=l.company_id
    LEFT JOIN order_items oi ON oi.id=sl.order_item_id AND oi.company_id=l.company_id
    LEFT JOIN production_issue_lines pi ON pi.inventory_document_line_id=COALESCE(original_line.id,l.id) AND pi.company_id=l.company_id
    LEFT JOIN production_work_order_lines wl ON wl.id=pi.work_order_line_id AND wl.company_id=l.company_id
    LEFT JOIN production_completions pc ON pc.inventory_document_line_id=COALESCE(original_line.id,l.id) AND pc.company_id=l.company_id
    LEFT JOIN production_work_orders wo ON wo.id=pc.work_order_id AND wo.company_id=l.company_id
    WHERE l.company_id=? AND l.document_id=? ORDER BY l.line_number,l.id`).bind(companyId, id).all<Row>()).results;
  const movements = (await db.prepare(`SELECT m.*,m.quantity_delta::text AS quantity_delta,m.unit_cost::text AS unit_cost,(m.quantity_delta*m.unit_cost)::text AS cost_delta,
    w.name AS warehouse_name,u.display_name AS created_by,original.document_id AS original_document_id,od.document_number AS original_document_number,
    reversed.id AS reversed_by_movement_id,reversed.document_id AS reversal_document_id,rd.document_number AS reversal_document_number
    FROM inventory_movements m JOIN warehouses w ON w.id=m.warehouse_id AND w.company_id=m.company_id JOIN users u ON u.id=m.created_by_user_id
    LEFT JOIN inventory_movements original ON original.id=m.reversal_of_id AND original.company_id=m.company_id
    LEFT JOIN inventory_documents od ON od.id=original.document_id AND od.company_id=m.company_id
    LEFT JOIN inventory_movements reversed ON reversed.reversal_of_id=m.id AND reversed.company_id=m.company_id
    LEFT JOIN inventory_documents rd ON rd.id=reversed.document_id AND rd.company_id=m.company_id
    WHERE m.company_id=? AND m.document_id=? ORDER BY m.id`).bind(companyId, id).all<Row>()).results;
  const related = (await db.prepare(`WITH linked AS (
    SELECT original.document_id AS id,'reversal_source' AS relation FROM inventory_movements m JOIN inventory_movements original ON original.id=m.reversal_of_id AND original.company_id=m.company_id WHERE m.company_id=? AND m.document_id=?
    UNION SELECT rev.document_id,'reversal' FROM inventory_movements m JOIN inventory_movements rev ON rev.reversal_of_id=m.id AND rev.company_id=m.company_id WHERE m.company_id=? AND m.document_id=?
    UNION SELECT COALESCE(s.inventory_document_id,p.inventory_document_id),'return_source' FROM inventory_returns r LEFT JOIN sales_shipments s ON s.id=r.sales_shipment_id AND s.company_id=r.company_id LEFT JOIN purchase_receipts p ON p.id=r.purchase_receipt_id AND p.company_id=r.company_id WHERE r.company_id=? AND r.inventory_document_id=?
    UNION SELECT r.inventory_document_id,'returned' FROM inventory_returns r LEFT JOIN sales_shipments s ON s.id=r.sales_shipment_id AND s.company_id=r.company_id LEFT JOIN purchase_receipts p ON p.id=r.purchase_receipt_id AND p.company_id=r.company_id WHERE r.company_id=? AND COALESCE(s.inventory_document_id,p.inventory_document_id)=?
    UNION SELECT i.inventory_document_id,'production_issue' FROM production_issues i JOIN production_completions c ON c.work_order_id=i.work_order_id AND c.company_id=i.company_id WHERE i.company_id=? AND c.inventory_document_id=?
    UNION SELECT c.inventory_document_id,'production_receipt' FROM production_completions c JOIN production_issues i ON i.work_order_id=c.work_order_id AND i.company_id=c.company_id WHERE c.company_id=? AND i.inventory_document_id=?
    ${materialReturnsReady ? `UNION SELECT i.inventory_document_id,'production_issue' FROM production_issues i JOIN production_material_returns r ON r.source_issue_id=i.id AND r.company_id=i.company_id WHERE r.company_id=? AND r.inventory_document_id=?
    UNION SELECT r.inventory_document_id,'production_material_return' FROM production_material_returns r WHERE r.company_id=? AND r.source_inventory_document_id=?` : ""}
    ) SELECT d.id,d.document_number,d.document_type,d.business_date,d.status,linked.relation FROM linked JOIN inventory_documents d ON d.id=linked.id AND d.company_id=? ORDER BY d.business_date,d.id,linked.relation`)
    .bind(companyId, id, companyId, id, companyId, id, companyId, id, companyId, id, companyId, id, ...(materialReturnsReady ? [companyId, id, companyId, id] : []), companyId).all<Row>()).results;
  return { ...await mapDocument(r), sourceLinks, lines: await Promise.all(lines.map(async l => ({ id: Number(l.id), customValues: await jsonRecordForResponse(l.custom_values), lineNumber: Number(l.line_number), productId: Number(l.product_id), productCode: String(l.product_code), productName: String(l.product_name), unit: String(l.unit), identitySource: String(l.identity_source), quantity: String(l.quantity), unitCost: String(l.unit_cost), costAmount: String(l.cost_amount), batchNumber: String(l.batch_number) }))),
    movements: movements.map(m => ({ id: Number(m.id), documentLineId: Number(m.document_line_id), productId: Number(m.product_id), warehouseId: Number(m.warehouse_id), warehouseName: String(m.warehouse_name), movementType: String(m.movement_type), businessDate: String(m.business_date), quantityDelta: String(m.quantity_delta), unitCost: String(m.unit_cost), costDelta: String(m.cost_delta), batchNumber: String(m.batch_number), createdBy: String(m.created_by), createdByUserId: Number(m.created_by_user_id), createdAt: String(m.created_at),
      reversalOf: m.reversal_of_id ? { movementId: Number(m.reversal_of_id), documentId: Number(m.original_document_id), documentNumber: String(m.original_document_number) } : null,
      reversedBy: m.reversed_by_movement_id ? { movementId: Number(m.reversed_by_movement_id), documentId: Number(m.reversal_document_id), documentNumber: String(m.reversal_document_number) } : null })),
    relatedDocuments: related.map(d => ({ id: Number(d.id), documentNumber: String(d.document_number), documentType: String(d.document_type), businessDate: String(d.business_date), status: String(d.status), relation: String(d.relation) })) };
}
/** Reference labels on legacy documents are descriptive only, never navigation authority. */
export async function resolveInventoryDocumentSources(db: Db, companyId: number, documentId: number, permissions?: readonly string[]) {
  const materialReturnsReady = await hasProductionMaterialReturns(db);
  const rows = (await db.prepare(`WITH scope AS (SELECT id,company_id,document_number FROM inventory_documents WHERE company_id=? AND id=?), sources AS (
    SELECT 'purchasing' AS module,o.id AS target_id,o.order_number AS number,'采购订单' AS label,NULL::text AS kind
      FROM scope d JOIN purchase_receipts r ON r.inventory_document_id=d.id AND r.company_id=d.company_id
      JOIN purchase_orders o ON o.id=r.purchase_order_id AND o.company_id=d.company_id
    UNION SELECT 'purchase-receipts',r.id,d.document_number,'采购收货',NULL::text
      FROM scope d JOIN purchase_receipts r ON r.inventory_document_id=d.id AND r.company_id=d.company_id
    UNION SELECT 'sales-fulfillment',o.id,o.order_number,'销售订单履约',NULL::text
      FROM scope d JOIN sales_shipments s ON s.inventory_document_id=d.id AND s.company_id=d.company_id
      JOIN orders o ON o.id=s.order_id AND o.company_id=d.company_id
    UNION SELECT 'returns',r.id,r.return_number,CASE WHEN r.kind='sales_return' THEN '销售退货' ELSE '采购退货' END,r.kind
      FROM scope d JOIN inventory_returns r ON r.inventory_document_id=d.id AND r.company_id=d.company_id
    UNION SELECT 'production',w.id,w.work_order_number,'生产工单',NULL::text
      FROM scope d JOIN production_issues i ON i.inventory_document_id=d.id AND i.company_id=d.company_id
      JOIN production_work_orders w ON w.id=i.work_order_id AND w.company_id=d.company_id
    UNION SELECT 'production',w.id,w.work_order_number,'生产工单',NULL::text
      FROM scope d JOIN production_completions c ON c.inventory_document_id=d.id AND c.company_id=d.company_id
      JOIN production_work_orders w ON w.id=c.work_order_id AND w.company_id=d.company_id
    ${materialReturnsReady ? `UNION SELECT 'production',w.id,w.work_order_number,'生产工单',NULL::text
      FROM scope d JOIN production_material_returns r ON r.inventory_document_id=d.id AND r.company_id=d.company_id
      JOIN production_work_orders w ON w.id=r.work_order_id AND w.company_id=d.company_id` : ""}
    UNION SELECT 'inventory-transfers',t.id,original.document_number,'仓库调拨',NULL::text
      FROM scope d JOIN inventory_transfers t ON (t.document_id=d.id OR t.reversal_document_id=d.id) AND t.company_id=d.company_id
      JOIN inventory_documents original ON original.id=t.document_id AND original.company_id=d.company_id
    UNION SELECT 'inventory-opening',o.id,o.opening_number,'库存期初',NULL::text
      FROM scope d JOIN inventory_openings o ON (o.document_id=d.id OR o.reversal_document_id=d.id) AND o.company_id=d.company_id
    UNION SELECT 'inventory-stocktakes',s.id,s.number,'仓库盘点',NULL::text
      FROM scope d JOIN inventory_stocktakes s ON s.document_id=d.id AND s.company_id=d.company_id
  ) SELECT module,target_id,number,label,kind FROM sources ORDER BY module,target_id`).bind(companyId, documentId).all<Row>()).results;
  const links: InventorySourceLink[] = rows.map(row => ({ module: String(row.module) as InventorySourceLink["module"], id: Number(row.target_id), number: String(row.number), label: String(row.label),
    ...(row.kind ? { kind: String(row.kind) as NonNullable<InventorySourceLink["kind"]> } : {}) }));
  return permissions ? links.filter(link => canOpenInventorySource(link, permissions)) : links;
}
function filterDate(v: string | null) { if (!v) return ""; if (!isStrictCalendarDate(v)) throw new AuthError("日期格式无效", 400, "invalid_date"); return v; }
function pageNumber(v: string | null, fallback: number, max: number) { const n = v ? Number(v) : fallback; if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new AuthError("分页参数无效", 400, "invalid_pagination"); return n; }
