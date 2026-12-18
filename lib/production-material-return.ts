import { AuthError } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, requiredText } from "./enterprise-api-security";
import type { PostgresDatabase } from "../db/postgres-compat";
import { randomUUID } from "node:crypto";

type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
export function parseProductionMaterialReturn(payload: Row) {
  assertOnlyKeys(payload, ["companyId", "action", "id", "revision", "requestId", "businessDate", "reason", "confirmAllUnused"]);
  const reason = requiredText(payload.reason, "退料并终止原因", 500);
  if (reason.length < 4) throw new AuthError("退料并终止原因至少 4 个字符", 400, "reason_too_short");
  if (payload.confirmAllUnused !== true) throw new AuthError("必须确认全部原料未耗用且已实际收回；系统不能代替实物核实", 400, "production_return_confirmation_required");
  const businessDate = requiredText(payload.businessDate, "退料日期", 10);
  if (!isStrictCalendarDate(businessDate) || businessDate > businessToday()) throw new AuthError("退料日期无效或晚于今天", 400, "production_invalid_date");
  return { reason, businessDate };
}

export async function getProductionMaterialReturn(db: PostgresDatabase, companyId: number, workOrderId: number) {
  const h = await db.prepare(`SELECT r.*,r.material_cost::text AS material_cost,r.valuation_rounding_difference::text AS valuation_rounding_difference,d.document_number
    FROM production_material_returns r JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id WHERE r.work_order_id=? AND r.company_id=?`)
    .bind(workOrderId, companyId).first<Row>();
  if (!h) throw new AuthError("已退料工单缺少真实退料记录", 409, "production_return_missing");
  const rows = await db.prepare(`SELECT *,quantity::text AS quantity,unit_cost::text AS unit_cost,material_cost::text AS material_cost,
    balance_quantity_before::text AS balance_quantity_before,balance_quantity_after::text AS balance_quantity_after,
    average_cost_before::text AS average_cost_before,average_cost_after::text AS average_cost_after,
    valuation_rounding_difference::text AS valuation_rounding_difference FROM production_material_return_lines WHERE return_id=? AND company_id=? ORDER BY line_number,id`)
    .bind(Number(h.id), companyId).all<Row>();
  return { id: Number(h.id), sourceIssueId: Number(h.source_issue_id), inventoryDocumentId: Number(h.inventory_document_id), documentNumber: String(h.document_number),
    businessDate: String(h.business_date), reason: String(h.reason), confirmAllUnused: true as const, materialCost: String(h.material_cost),
    valuationRoundingDifference: String(h.valuation_rounding_difference), createdBy: String(h.actor_name), createdAt: String(h.created_at),
    lines: rows.results.map(l => ({ id: Number(l.id), issueLineId: Number(l.issue_line_id), workOrderLineId: Number(l.work_order_line_id), productId: Number(l.product_id),
      productCode: String(l.product_code), productName: String(l.product_name), unit: String(l.unit), batchNumber: String(l.batch_number), quantity: String(l.quantity), unitCost: String(l.unit_cost), materialCost: String(l.material_cost),
      sourceInventoryDocumentId: Number(l.source_inventory_document_id), sourceInventoryDocumentLineId: Number(l.source_inventory_document_line_id), sourceMovementId: Number(l.source_movement_id),
      inventoryDocumentLineId: Number(l.inventory_document_line_id), movementId: Number(l.movement_id), balanceQuantityBefore: String(l.balance_quantity_before), balanceQuantityAfter: String(l.balance_quantity_after),
      averageCostBefore: String(l.average_cost_before), averageCostAfter: String(l.average_cost_after), valuationRoundingDifference: String(l.valuation_rounding_difference) })) };
}

// Caller holds the shared inventory lock, production lock and exact work-order revision lock.
export async function returnAllProductionMaterials(tx: PostgresDatabase, companyId: number, actor: Actor, payload: Row, order: Row, requestHash: string) {
  const input = parseProductionMaterialReturn(payload), workOrderId = Number(order.id), warehouseId = Number(order.source_warehouse_id);
  const installed = await tx.prepare("SELECT to_regclass('production_material_returns') IS NOT NULL AND to_regclass('production_material_return_lines') IS NOT NULL AS ready").first<{ ready: boolean }>();
  if (!installed?.ready) throw new AuthError("生产退料数据库尚未升级，请完成本地更新后重试", 409, "production_return_upgrade_required");
  if (order.status !== "issued") throw new AuthError("仅已全部领料且未完工的工单可以全部退料并终止", 409, "production_return_state_conflict");
  const issue = await tx.prepare("SELECT *,material_cost::text AS material_cost FROM production_issues WHERE work_order_id=? AND company_id=? FOR SHARE").bind(workOrderId, companyId).first<Row>();
  if (!issue || await tx.prepare("SELECT id FROM production_completions WHERE work_order_id=? AND company_id=? UNION ALL SELECT id FROM production_material_returns WHERE work_order_id=? AND company_id=?")
    .bind(workOrderId, companyId, workOrderId, companyId).first()) throw new AuthError("原领料不存在、已完工或已退料，未执行任何库存动作", 409, "production_return_state_conflict");
  if (input.businessDate < String(issue.business_date)) throw new AuthError("退料日期不能早于原领料日期", 400, "production_date_before_source");
  const warehouse = await tx.prepare("SELECT batch_managed FROM warehouses WHERE id=? AND company_id=? AND status='active' FOR SHARE").bind(warehouseId, companyId).first<Row>();
  if (!warehouse) throw new AuthError("原料仓库已停用，请先恢复原仓库；退料不能改换仓库", 409, "production_warehouse_invalid");
  const source = await tx.prepare(`SELECT l.*,l.quantity::text AS quantity,l.unit_cost::text AS unit_cost,l.material_cost::text AS material_cost,
    w.line_number,w.product_code,w.product_name,w.unit,p.unit AS current_unit,p.status AS product_status,
    (SELECT count(*)::integer FROM inventory_movements m WHERE m.document_id=l.inventory_document_id AND m.document_line_id=l.inventory_document_line_id AND m.company_id=l.company_id) AS movement_count,
    (SELECT m.id FROM inventory_movements m WHERE m.document_id=l.inventory_document_id AND m.document_line_id=l.inventory_document_line_id AND m.company_id=l.company_id ORDER BY m.id LIMIT 1) AS source_movement_id
    FROM production_issue_lines l JOIN production_work_order_lines w ON w.id=l.work_order_line_id AND w.company_id=l.company_id
    JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id WHERE l.issue_id=? AND l.company_id=? ORDER BY w.line_number,l.id FOR SHARE OF p`)
    .bind(Number(issue.id), companyId).all<Row>();
  if (source.results.length < 1 || source.results.length > 100) throw new AuthError("原领料明细不完整，不能退料", 409, "production_return_source_invalid");
  const prepared: Array<{ line: Row; balance: Row; cost: Row }> = [];
  for (const line of source.results) {
    if (line.product_status !== "active") throw new AuthError(`原料 ${line.product_code} 已停用，请先恢复原商品；不能替换物料退库`, 409, "production_product_invalid");
    if (line.unit !== line.current_unit || (Number(warehouse.batch_managed) === 1) !== Boolean(line.batch_number)) throw new AuthError("原料单位或原仓批次属性已变化，不能换算或改批次退库", 409, "production_return_source_invalid");
    if (Number(line.movement_count) !== 1 || !line.source_movement_id) throw new AuthError("原领料库存流水不完整，不能退料", 409, "production_return_source_invalid");
    const latest = await tx.prepare("SELECT MAX(business_date)::text AS day FROM inventory_movements WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=?")
      .bind(companyId, warehouseId, Number(line.product_id), String(line.batch_number)).first<{ day: string | null }>();
    if (latest?.day && input.businessDate < latest.day) throw new AuthError("原料批次存在更晚库存记录，不能倒序退料", 409, "production_backdate_conflict");
    const balance = await tx.prepare("SELECT *,quantity_on_hand::text AS quantity_on_hand,quantity_reserved::text AS quantity_reserved,average_cost::text AS average_cost FROM inventory_balances WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=? FOR UPDATE")
      .bind(companyId, warehouseId, Number(line.product_id), String(line.batch_number)).first<Row>();
    if (!balance) throw new AuthError("原料库存余额记录缺失，请先核查库存，不会自动补造旧账", 409, "production_return_balance_missing");
    const cost = await tx.prepare(`WITH a AS (SELECT ?::numeric AS q,?::numeric AS a,?::numeric AS rq,?::numeric AS rc), b AS
      (SELECT *,q+rq AS nq,CASE WHEN q=0 THEN rc ELSE ROUND((q*a+rq*rc)/(q+rq),6) END AS na FROM a WHERE q>=0)
      SELECT nq::text AS quantity,na::text AS cost,(rq*rc-(nq*na-q*a))::text AS difference,nq<100000000000000 AND na>=0 AND na<100000000000000 AS bounded FROM b`)
      .bind(String(balance.quantity_on_hand), String(balance.average_cost), String(line.quantity), String(line.unit_cost)).first<Row>();
    if (!cost) throw new AuthError("原批次当前为负库存，请先处理负库存后再全部退料", 409, "production_return_negative_stock");
    if (!cost.bounded) throw new AuthError("退料后库存数量或平均成本超出精度范围", 409, "production_cost_range");
    prepared.push({ line, balance, cost });
  }
  const difference = await tx.prepare("SELECT SUM(value::numeric)::text AS total FROM jsonb_array_elements_text(?::jsonb)").bind(JSON.stringify(prepared.map(p => p.cost.difference))).first<{ total: string }>();
  const doc = await tx.prepare(`INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reference_entity_type,reference_entity_id,reason,created_by_user_id,approved_by_user_id,approved_at)
    VALUES (?,?,'production_material_return',?,?,'posted','production_work_order',?,?,?,?,CURRENT_TIMESTAMP) RETURNING id`)
    .bind(companyId, `MR-${businessToday().replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`, input.businessDate, warehouseId, String(workOrderId), input.reason, actor.id, actor.id).first<{ id: number }>();
  if (!doc) throw new Error("退料库存单创建失败");
  const header = await tx.prepare(`INSERT INTO production_material_returns(company_id,work_order_id,source_issue_id,source_inventory_document_id,inventory_document_id,warehouse_id,
    source_revision,returned_revision,business_date,reason,confirm_all_unused,material_cost,valuation_rounding_difference,actor_user_id,actor_name,request_id,request_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,true,?::numeric,?::numeric,?,?,?,?) RETURNING id`)
    .bind(companyId, workOrderId, Number(issue.id), Number(issue.inventory_document_id), doc.id, warehouseId, Number(order.revision), Number(order.revision) + 1,
      input.businessDate, input.reason, String(issue.material_cost), difference?.total ?? "0", actor.id, actor.displayName, String(payload.requestId), requestHash).first<{ id: number }>();
  if (!header) throw new Error("退料记录创建失败");
  for (const { line, balance, cost } of prepared) {
    await tx.prepare("UPDATE inventory_balances SET quantity_on_hand=?::numeric,average_cost=?::numeric,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?")
      .bind(String(cost.quantity), String(cost.cost), Number(balance.id), companyId).run();
    const dl = await tx.prepare("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES (?,?,?,?,?::numeric,?::numeric,?) RETURNING id")
      .bind(companyId, doc.id, Number(line.product_id), Number(line.line_number), String(line.quantity), String(line.unit_cost), String(line.batch_number)).first<{ id: number }>();
    if (!dl) throw new Error("退料库存行创建失败");
    const movement = await tx.prepare(`INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id)
      VALUES (?,?,?,?,?,'production_material_return',?,?::numeric,?::numeric,?,?) RETURNING id`)
      .bind(companyId, doc.id, dl.id, warehouseId, Number(line.product_id), input.businessDate, String(line.quantity), String(line.unit_cost), String(line.batch_number), actor.id).first<{ id: number }>();
    if (!movement) throw new Error("退料库存流水创建失败");
    await tx.prepare(`INSERT INTO production_material_return_lines(company_id,return_id,work_order_id,issue_line_id,work_order_line_id,product_id,line_number,product_code,product_name,unit,batch_number,
      source_inventory_document_id,source_inventory_document_line_id,source_movement_id,inventory_document_id,inventory_document_line_id,movement_id,quantity,unit_cost,material_cost,
      balance_id,balance_revision_before,balance_quantity_before,balance_quantity_after,reserved_quantity,average_cost_before,average_cost_after,valuation_rounding_difference)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?::numeric,?::numeric,?::numeric,?,?,?::numeric,?::numeric,?::numeric,?::numeric,?::numeric,?::numeric)`)
      .bind(companyId, header.id, workOrderId, Number(line.id), Number(line.work_order_line_id), Number(line.product_id), Number(line.line_number), String(line.product_code), String(line.product_name), String(line.unit), String(line.batch_number),
        Number(issue.inventory_document_id), Number(line.inventory_document_line_id), Number(line.source_movement_id), doc.id, dl.id, movement.id, String(line.quantity), String(line.unit_cost), String(line.material_cost),
        Number(balance.id), Number(balance.revision), String(balance.quantity_on_hand), String(cost.quantity), String(balance.quantity_reserved), String(balance.average_cost), String(cost.cost), String(cost.difference)).run();
  }
  await tx.prepare("UPDATE production_work_orders SET status='returned',revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?").bind(workOrderId, companyId).run();
}
