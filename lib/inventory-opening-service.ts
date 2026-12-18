import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { assertOnlyKeys, enumValue, optionalText, plainObject, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";
import { purchaseRequestFingerprint } from "./purchasing-input";
import { OPENING_ACTIONS, OPENING_STATUSES, openingDay, openingDecimal, openingFault, openingField, parseOpeningLines, type OpeningLineInput } from "./inventory-opening-input";
import { prepare, provider } from "./migration-workspace-model";
import { encryptSecret } from "./secrets";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
const text = (v: unknown) => String(v ?? "").trim();
const headerQuery = `SELECT o.*,u.display_name AS created_by,a.display_name AS approved_by,
 (SELECT count(*)::integer FROM inventory_opening_lines l WHERE l.opening_id=o.id AND l.company_id=o.company_id) AS line_count,
 (SELECT COALESCE(sum(source_amount),0)::text FROM inventory_opening_lines l WHERE l.opening_id=o.id AND l.company_id=o.company_id) AS source_amount,
 (SELECT COALESCE(sum(quantity*unit_cost),0)::text FROM inventory_opening_lines l WHERE l.opening_id=o.id AND l.company_id=o.company_id) AS inventory_cost_amount,
 (SELECT COALESCE(sum(source_amount-quantity*unit_cost),0)::text FROM inventory_opening_lines l WHERE l.opening_id=o.id AND l.company_id=o.company_id) AS rounding_difference
 FROM inventory_openings o JOIN users u ON u.id=o.created_by_user_id LEFT JOIN users a ON a.id=o.approved_by_user_id`;
function mapHeader(r: Row) { return {
  id: Number(r.id), openingNumber: text(r.opening_number), warehouseId: Number(r.warehouse_id), warehouseCode: text(r.warehouse_code), warehouseName: text(r.warehouse_name), batchManaged: Number(r.batch_managed) === 1,
  cutoffDate: text(r.cutoff_date), costBasis: "book_cost" as const, status: text(r.status), revision: Number(r.revision), reason: text(r.reason),
  sourceProjectId: r.source_project_id ? text(r.source_project_id) : null, sourceProjectRevision: r.source_project_revision ? Number(r.source_project_revision) : null,
  correctsOpeningId: r.corrects_opening_id ? Number(r.corrects_opening_id) : null, documentId: r.document_id ? Number(r.document_id) : null, reversalDocumentId: r.reversal_document_id ? Number(r.reversal_document_id) : null,
  createdBy: text(r.created_by), createdAt: text(r.created_at), approvedBy: r.approved_by ? text(r.approved_by) : null, approvedAt: r.approved_at ? text(r.approved_at) : null,
  cancelReason: r.cancel_reason ? text(r.cancel_reason) : null, reverseReason: r.reverse_reason ? text(r.reverse_reason) : null,
  lineCount: Number(r.line_count), sourceAmount: text(r.source_amount), inventoryCostAmount: text(r.inventory_cost_amount), roundingDifference: text(r.rounding_difference),
}; }
async function openingRows(db: Db, companyId: number, id: number) {
  return (await db.prepare(`SELECT *,quantity::text AS quantity,unit_cost::text AS unit_cost,source_amount::text AS source_amount,
   (quantity*unit_cost)::text AS inventory_cost_amount,(source_amount-quantity*unit_cost)::text AS rounding_difference
   FROM inventory_opening_lines WHERE company_id=? AND opening_id=? ORDER BY line_number,id`).bind(companyId, id).all<Row>()).results;
}
export async function getInventoryOpening(db: Db, companyId: number, id: number) {
  const r = await db.prepare(`${headerQuery} WHERE o.company_id=? AND o.id=?`).bind(companyId, id).first<Row>();
  if (!r) openingFault("id", "期初单不存在或不属于当前公司", "opening_not_found", 404);
  const rows = await openingRows(db, companyId, id);
  const corrections = (await db.prepare("SELECT id,opening_number,status FROM inventory_openings WHERE company_id=? AND corrects_opening_id=? ORDER BY id").bind(companyId, id).all<Row>()).results;
  return { ...mapHeader(r), lines: rows.map(l => ({ id: Number(l.id), lineNumber: Number(l.line_number), productId: Number(l.product_id), productCode: text(l.product_code), productName: text(l.product_name), unit: text(l.unit),
    batchNumber: text(l.batch_number), quantity: text(l.quantity), unitCost: text(l.unit_cost), sourceAmount: text(l.source_amount), inventoryCostAmount: text(l.inventory_cost_amount), roundingDifference: text(l.rounding_difference), zeroCostReason: text(l.zero_cost_reason),
    sourceRecordId: l.source_record_id ? Number(l.source_record_id) : null, sourceRecordRevision: l.source_record_revision ? Number(l.source_record_revision) : null, documentLineId: l.document_line_id ? Number(l.document_line_id) : null })),
    corrections: corrections.map(c => ({ id: Number(c.id), openingNumber: text(c.opening_number), status: text(c.status) })) };
}
function pageValue(value: string | null, fallback: number, max: number) { const n = value ? Number(value) : fallback; if (!Number.isSafeInteger(n) || n < 1 || n > max) openingFault("page", "分页参数无效"); return n; }
export async function getInventoryOpenings(db: Db, companyId: number, params: URLSearchParams, access: { canReadMigration?: boolean } = {}) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    if (params.get("id")) return { opening: await getInventoryOpening(tx, companyId, positiveInteger(params.get("id"), "期初单")) };
    const productQuery = optionalText(params.get("productQuery"), "商品关键词", 120), warehouseQuery = optionalText(params.get("warehouseQuery"), "仓库关键词", 120), projectQuery = optionalText(params.get("projectQuery"), "项目关键词", 120);
    const warehouseRows = (await tx.prepare(`SELECT w.id,w.code,w.name,w.batch_managed,
     EXISTS(SELECT 1 FROM inventory_balances b WHERE b.company_id=w.company_id AND b.warehouse_id=w.id) OR EXISTS(SELECT 1 FROM inventory_movements m WHERE m.company_id=w.company_id AND m.warehouse_id=w.id) AS used,
     (SELECT o.id FROM inventory_openings o WHERE o.company_id=w.company_id AND o.warehouse_id=w.id AND o.status='approved') AS active_opening_id,
     (SELECT max(o.cutoff_date)::text FROM inventory_openings o WHERE o.company_id=w.company_id AND o.warehouse_id=w.id AND o.status IN('approved','reversed')) AS cutoff
     FROM warehouses w WHERE w.company_id=? AND w.status='active' AND (?='' OR w.code ILIKE ? OR w.name ILIKE ?) ORDER BY w.code,w.id LIMIT 500`)
      .bind(companyId, warehouseQuery, `%${warehouseQuery}%`, `%${warehouseQuery}%`).all<Row>()).results;
    const products = productQuery ? (await tx.prepare("SELECT id,code,name,unit FROM products WHERE company_id=? AND status='active' AND (code ILIKE ? OR name ILIKE ?) ORDER BY CASE WHEN UPPER(code)=UPPER(?) THEN 0 ELSE 1 END,code,id LIMIT 100").bind(companyId, `%${productQuery}%`, `%${productQuery}%`, productQuery).all<Row>()).results : [];
    const projects = access.canReadMigration ? (await tx.prepare(`SELECT p.id,p.name,p.source_provider,p.revision,count(r.id)::integer AS pending_rows FROM migration_projects p JOIN migration_records r ON r.project_id=p.id AND r.company_id=p.company_id AND r.entity_type='inventory_opening'
     WHERE p.company_id=? AND p.status NOT IN('analyzing','committing','committed','cancelled') AND NOT EXISTS(SELECT 1 FROM migration_results mr WHERE mr.company_id=r.company_id AND mr.record_id=r.id)
     AND (?='' OR p.name ILIKE ? OR p.source_provider ILIKE ?) GROUP BY p.id ORDER BY p.created_at DESC,p.id LIMIT 100`).bind(companyId, projectQuery, `%${projectQuery}%`, `%${projectQuery}%`).all<Row>()).results : [];
    const options = { warehouses: warehouseRows.map(w => ({ id: Number(w.id), code: text(w.code), name: text(w.name), batchManaged: Number(w.batch_managed) === 1, eligible: !w.used && !w.cutoff,
      blockReason: w.cutoff ? "已承接过期初；更正须关联原单" : w.used ? "已有库存记录，不能承接期初" : "", activeOpeningId: w.active_opening_id ? Number(w.active_opening_id) : null, cutoffDate: w.cutoff ? text(w.cutoff) : null })),
      products: products.map(p => ({ id: Number(p.id), code: text(p.code), name: text(p.name), unit: text(p.unit) })), projects: projects.map(p => ({ id: text(p.id), name: text(p.name), sourceProvider: text(p.source_provider), revision: Number(p.revision), pendingRows: Number(p.pending_rows) })) };
    if (params.get("optionsOnly") === "1") return { options };
    const page = pageValue(params.get("page"), 1, 1000000), pageSize = pageValue(params.get("pageSize"), 20, 100), q = optionalText(params.get("q"), "关键词", 120);
    const status = params.get("status") ? enumValue(params.get("status"), OPENING_STATUSES, "状态") : "", warehouseId = params.get("warehouseId") ? positiveInteger(params.get("warehouseId"), "仓库") : 0;
    const where = "o.company_id=? AND (?='' OR o.status=?) AND (?=0 OR o.warehouse_id=?) AND (?='' OR o.opening_number ILIKE ? OR o.warehouse_name ILIKE ? OR o.reason ILIKE ?)";
    const values = [companyId, status, status, warehouseId, warehouseId, q, `%${q}%`, `%${q}%`, `%${q}%`];
    const count = await tx.prepare(`SELECT count(*)::integer AS total FROM inventory_openings o WHERE ${where}`).bind(...values).first<{ total: number }>();
    const rows = (await tx.prepare(`${headerQuery} WHERE ${where} ORDER BY o.cutoff_date DESC,o.id DESC LIMIT ? OFFSET ?`).bind(...values, pageSize, (page - 1) * pageSize).all<Row>()).results;
    return { openings: rows.map(mapHeader), total: count?.total ?? 0, page, pageSize, options };
  });
}

async function warehouse(db: Db, companyId: number, id: number) {
  const w = await db.prepare("SELECT * FROM warehouses WHERE company_id=? AND id=? AND status='active' FOR UPDATE").bind(companyId, id).first<Row>();
  if (!w) openingFault("warehouseId", "仓库不存在、已归档或不属于当前公司", "opening_warehouse_invalid", 409); return w;
}
async function assertPristine(db: Db, companyId: number, warehouseId: number, cutoff: string, correctsId: number | null, excludeDraft = 0) {
  const active = await db.prepare("SELECT id FROM inventory_openings WHERE company_id=? AND warehouse_id=? AND status='approved'").bind(companyId, warehouseId).first<Row>();
  if (active) openingFault("warehouseId", "该仓库已承接期初，不能重复承接", "opening_already_approved", 409);
  if (!correctsId) {
    const used = await db.prepare(`SELECT EXISTS(SELECT 1 FROM inventory_movements WHERE company_id=? AND warehouse_id=?) OR EXISTS(SELECT 1 FROM inventory_balances WHERE company_id=? AND warehouse_id=?) OR EXISTS(SELECT 1 FROM inventory_openings WHERE company_id=? AND warehouse_id=? AND status IN('approved','reversed')) AS used`).bind(companyId, warehouseId, companyId, warehouseId, companyId, warehouseId).first<{ used: boolean }>();
    if (used?.used) openingFault("warehouseId", "仓库已有库存历史或余额，不允许通过期初覆盖或叠加", "opening_warehouse_not_empty", 409);
    return;
  }
  const original = await db.prepare("SELECT * FROM inventory_openings WHERE company_id=? AND id=? FOR UPDATE").bind(companyId, correctsId).first<Row>();
  if (!original || !["cancelled", "reversed"].includes(text(original.status)) || Number(original.warehouse_id) !== warehouseId || text(original.cutoff_date) !== cutoff) openingFault("correctsOpeningId", "更正必须关联同仓库、同截止日且已取消或已冲销的原单", "opening_correction_invalid", 409);
  const child = await db.prepare("SELECT id FROM inventory_openings WHERE company_id=? AND corrects_opening_id=? AND status<>'cancelled' AND id<>?").bind(companyId, correctsId, excludeDraft).first();
  if (child) openingFault("correctsOpeningId", "原单已有后续更正，请从最新一张更正单继续", "opening_correction_exists", 409);
  const bad = await db.prepare(`WITH RECURSIVE chain AS (
    SELECT id,corrects_opening_id,document_id,reversal_document_id FROM inventory_openings WHERE company_id=? AND id=?
    UNION ALL SELECT o.id,o.corrects_opening_id,o.document_id,o.reversal_document_id FROM inventory_openings o JOIN chain c ON o.id=c.corrects_opening_id WHERE o.company_id=?
   ) SELECT EXISTS(SELECT 1 FROM inventory_movements m WHERE m.company_id=? AND m.warehouse_id=? AND NOT EXISTS(SELECT 1 FROM chain c WHERE m.document_id=c.document_id OR m.document_id=c.reversal_document_id))
    OR EXISTS(SELECT 1 FROM inventory_balances b WHERE b.company_id=? AND b.warehouse_id=? AND (b.quantity_on_hand<>0 OR b.quantity_reserved<>0 OR b.average_cost IS DISTINCT FROM (
      SELECT l.unit_cost FROM inventory_opening_lines l JOIN chain c ON c.id=l.opening_id WHERE l.company_id=b.company_id AND l.product_id=b.product_id AND l.batch_number=b.batch_number AND l.quantity>0 AND c.reversal_document_id IS NOT NULL ORDER BY c.id DESC LIMIT 1
    ))) AS bad`).bind(companyId, correctsId, companyId, companyId, warehouseId, companyId, warehouseId).first<{ bad: boolean }>();
  if (bad?.bad) openingFault("warehouseId", "更正链以外存在库存业务、未知余额或预占，不能重建期初", "opening_correction_stock_changed", 409);
}
async function validateLines(db: Db, companyId: number, w: Row, lines: OpeningLineInput[]) {
  const snapshots: Array<OpeningLineInput & { productCode: string; productName: string }> = [];
  for (const [index, line] of lines.entries()) {
    const p = await db.prepare("SELECT id,code,name,unit FROM products WHERE company_id=? AND id=? AND status='active' FOR SHARE").bind(companyId, line.productId).first<Row>();
    if (!p) openingFault(`lines.${index}.productId`, "商品不存在、已归档或不属于当前公司", "opening_product_invalid", 409);
    if (text(p.unit) !== line.unit) openingFault(`lines.${index}.unit`, "源单位与商品基本单位不一致；不能直接把原数量入库", "opening_unit_mismatch", 409);
    if ((Number(w.batch_managed) === 1) !== Boolean(line.batchNumber)) openingFault(`lines.${index}.batchNumber`, Number(w.batch_managed) === 1 ? "批次管理仓库必须填写批次" : "非批次仓库不能填写批次", "opening_batch_mismatch", 409);
    const valid = await db.prepare("SELECT round(?::numeric*?::numeric,2)=?::numeric AS valid").bind(line.quantity, line.unitCost, line.sourceAmount).first<{ valid: boolean }>();
    if (!valid?.valid) openingFault(`lines.${index}.sourceAmount`, "源账金额与数量×账面单位成本四舍五入到分不一致，请先核对差异", "opening_amount_mismatch", 409);
    snapshots.push({ ...line, productCode: text(p.code), productName: text(p.name) });
  }
  return snapshots;
}
function sourceHash(row: Row) { return purchaseRequestFingerprint({ id: row.id, revision: row.revision, normalized: row.normalized_json, proposal: row.proposed_json, customValues: row.custom_values_json, raw: row.raw_encrypted }); }
function migrationNumber(v: unknown, field: string) {
  if (typeof v !== "number") return v;
  const s = String(v); if (!Number.isFinite(v) || /e/i.test(s) || s.replace(/[.\-]/g, "").replace(/^0+/, "").length > 15) openingFault(field, "源数值超出可靠解析精度，请在来源文件中改为十进制文本再核对");
  return s;
}
async function sourceProject(db: Db, companyId: number, id: string, revision: number) {
  const p = await db.prepare("SELECT * FROM migration_projects WHERE company_id=? AND id=? FOR UPDATE").bind(companyId, id).first<Row>();
  if (!p || ["analyzing", "committing", "committed", "cancelled"].includes(text(p.status))) openingFault("projectId", "迁移项目不可用或不属于当前公司", "opening_source_project_invalid", 409);
  if (Number(p.revision) !== revision) openingFault("projectRevision", "迁移项目已变化，请重新核对并生成新草稿", "opening_source_revision_conflict", 409); return p;
}
async function resolveSourceCode(db: Db, companyId: number, pr: Row, type: "warehouse" | "product", value: unknown, field: string) {
  const code = text(value); if (!code) openingFault(field, "来源编码不能为空");
  const linked = await db.prepare("SELECT local_entity_id FROM migration_entity_links WHERE company_id=? AND lower(btrim(source_provider))=? AND entity_type=? AND upper(btrim(external_key))=upper(?)").bind(companyId, provider(pr), type, code).first<Row>();
  const table = type === "warehouse" ? "warehouses" : "products";
  const rows = (await db.prepare(`SELECT id FROM ${table} WHERE company_id=? AND status='active' AND ${linked ? "id=?" : "upper(btrim(code))=upper(?)"}`).bind(companyId, linked ? Number(linked.local_entity_id) : code).all<Row>()).results;
  if (rows.length !== 1) openingFault(field, "来源编码无法精确匹配唯一的同公司已启用资料；请先完成基础资料迁移", "opening_source_mapping_invalid", 409); return Number(rows[0].id);
}
async function migrationLines(db: Db, companyId: number, pr: Row, warehouseId: number, cutoff: string) {
  const records = (await db.prepare(`SELECT r.* FROM migration_records r WHERE r.company_id=? AND r.project_id=? AND r.entity_type='inventory_opening'
   AND NOT EXISTS(SELECT 1 FROM migration_results x WHERE x.company_id=r.company_id AND x.record_id=r.id) ORDER BY r.id LIMIT 5001 FOR UPDATE`).bind(companyId, text(pr.id)).all<Row>()).results;
  if (records.length > 5000) openingFault("projectId", "项目超过本轮 5000 条核对范围，不能默默截断", "opening_source_too_large", 409);
  const selected: Array<{ row: Row; normalized: Row; productId: number }> = [];
  for (const r of records) {
    const p = await prepare(r), field = `record.${r.id}`;
    const resolvedWarehouse = await resolveSourceCode(db, companyId, pr, "warehouse", p.normalized.warehouseCode, `${field}.warehouseCode`);
    if (resolvedWarehouse !== warehouseId) continue;
    if (p.decision === "skip") openingFault(field, "该仓库有明确跳过的行，不能宣称整仓完整；请核对后解除跳过", "opening_source_incomplete", 409);
    if (text(p.normalized.locationCode)) openingFault(`${field}.locationCode`, "当前库存没有货位维度，非空货位不能直接丢弃或合并", "opening_location_unsupported", 409);
    if (p.normalized.reservedQuantity != null && p.normalized.reservedQuantity !== "" && openingDecimal(migrationNumber(p.normalized.reservedQuantity, field), `${field}.reservedQuantity`) !== "0") openingFault(`${field}.reservedQuantity`, "有预占数量，需独立核对订单分配，不能作为可用期初迁入", "opening_reservation_unsupported", 409);
    if (p.normalized.costBasis !== "book_cost") openingFault(`${field}.costBasis`, "成本口径必须明确为 book_cost（源账存货账面成本）");
    if (text(p.normalized.occurredAt) && text(p.normalized.occurredAt) !== cutoff) openingFault(`${field}.occurredAt`, "源库存日期与本次截止日不一致", "opening_cutoff_mismatch", 409);
    const productId = await resolveSourceCode(db, companyId, pr, "product", p.normalized.productCode, `${field}.productCode`);
    selected.push({ row: r, normalized: p.normalized, productId });
  }
  const lines = parseOpeningLines(selected.map(({ normalized: n, productId }) => ({ productId, unit: n.unit, quantity: migrationNumber(n.quantity, "quantity"), unitCost: migrationNumber(n.unitCost, "unitCost"), sourceAmount: migrationNumber(n.sourceAmount, "sourceAmount"), batchNumber: n.batchNumber, zeroCostReason: n.zeroCostReason })));
  return lines.map((line, i) => ({ ...line, sourceRecordId: Number(selected[i].row.id), sourceRecordRevision: Number(selected[i].row.revision), sourceSnapshotHash: sourceHash(selected[i].row) }));
}

export async function mutateInventoryOpening(db: Db, companyId: number, actor: Actor, payload: Row) {
  const action = enumValue(payload.action, OPENING_ACTIONS, "期初操作"), requestId = openingField("requestId", () => requiredText(payload.requestId, "请求编号", 120));
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/.test(requestId)) openingFault("requestId", "请求编号须为 8-120 位字母、数字或 . _ : -");
  const reason = openingField("reason", () => requiredText(payload.reason, "操作依据", 500)); if (reason.length < 4) openingFault("reason", "操作依据至少 4 个字符");
  const common = ["companyId", "action", "requestId", "reason"];
  assertOnlyKeys(payload, [...common, ...(action === "create" || action === "create_from_migration" ? ["warehouseId", "cutoffDate", "costBasis", "correctsOpeningId", ...(action === "create" ? ["lines"] : ["projectId", "projectRevision"])] : ["id", "revision", ...(action === "reverse" ? ["businessDate"] : [])])]);
  const fingerprint = purchaseRequestFingerprint({ ...payload, companyId });
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
    const prior = await tx.prepare("SELECT request_hash,actor_user_id,response_json FROM inventory_opening_requests WHERE company_id=? AND request_id=?").bind(companyId, requestId).first<Row>();
    if (prior) { if (prior.request_hash !== fingerprint || Number(prior.actor_user_id) !== actor.id) openingFault("requestId", "同一请求编号不能由其他操作人复用或更换内容", "idempotency_conflict", 409); return { ...plainObject(prior.response_json), replayed: true }; }
    // Shared master/migration lock order: inventory -> migration -> company -> project -> stock.
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-migration-workspace-v1'),?)").bind(companyId).run();
    if (!await tx.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first()) openingFault("companyId", "公司不存在或已停用", "company_not_found", 404);
    let id: number;
    if (action === "create" || action === "create_from_migration") {
      const warehouseId = openingField("warehouseId", () => positiveInteger(payload.warehouseId, "仓库")), cutoff = openingDay(payload.cutoffDate, "cutoffDate", true), correctsId = payload.correctsOpeningId == null ? null : positiveInteger(payload.correctsOpeningId, "更正原单");
      if (payload.costBasis !== "book_cost") openingFault("costBasis", "必须明确使用源账存货账面成本 book_cost");
      const w = await warehouse(tx, companyId, warehouseId); await assertPristine(tx, companyId, warehouseId, cutoff, correctsId);
      const projectId = action === "create_from_migration" ? requiredText(payload.projectId, "迁移项目", 100) : null;
      const projectRevision = projectId ? positiveInteger(payload.projectRevision, "迁移项目版本") : null;
      const pr = projectId ? await sourceProject(tx, companyId, projectId, projectRevision!) : null;
      const lines = await validateLines(tx, companyId, w, pr ? await migrationLines(tx, companyId, pr, warehouseId, cutoff) : parseOpeningLines(payload.lines));
      const number = `OPN-${cutoff.replaceAll("-", "")}-${randomUUID().slice(0, 12).toUpperCase()}`;
      const inserted = await tx.prepare(`INSERT INTO inventory_openings(company_id,opening_number,warehouse_id,warehouse_code,warehouse_name,batch_managed,cutoff_date,cost_basis,reason,source_project_id,source_project_revision,corrects_opening_id,created_by_user_id)
       VALUES (?,?,?,?,?,?,?,'book_cost',?,?,?,?,?) RETURNING id`).bind(companyId, number, warehouseId, text(w.code), text(w.name), Number(w.batch_managed), cutoff, reason, projectId, projectRevision, correctsId, actor.id).first<{ id: number }>();
      if (!inserted) throw new Error("期初草稿创建失败"); id = Number(inserted.id);
      for (const [i, l] of lines.entries()) await tx.prepare(`INSERT INTO inventory_opening_lines(company_id,opening_id,line_number,product_id,product_code,product_name,unit,quantity,unit_cost,source_amount,batch_number,zero_cost_reason,source_project_id,source_record_id,source_record_revision,source_snapshot_hash)
       VALUES (?,?,?,?,?,?,?,?::numeric,?::numeric,?::numeric,?,?,?,?,?,?)`).bind(companyId, id, i + 1, l.productId, l.productCode, l.productName, l.unit, l.quantity, l.unitCost, l.sourceAmount, l.batchNumber, l.zeroCostReason, projectId, l.sourceRecordId ?? null, l.sourceRecordRevision ?? null, l.sourceSnapshotHash ?? null).run();
    } else {
      id = positiveInteger(payload.id, "期初单"); const revision = positiveInteger(payload.revision, "版本");
      const h = await tx.prepare("SELECT * FROM inventory_openings WHERE company_id=? AND id=? FOR UPDATE").bind(companyId, id).first<Row>();
      if (!h) openingFault("id", "期初单不存在或不属于当前公司", "opening_not_found", 404);
      if (Number(h.revision) !== revision) openingFault("revision", "单据已变化，请刷新后操作", "opening_revision_conflict", 409);
      if (action === "cancel") {
        if (h.status !== "draft") openingFault("status", "仅草稿可取消，已入库须走冲销", "opening_status_conflict", 409);
        await tx.prepare("UPDATE inventory_openings SET status='cancelled',cancel_reason=?,revision=revision+1,updated_at=now() WHERE company_id=? AND id=?").bind(reason, companyId, id).run();
      } else if (action === "approve") await approveOpening(tx, companyId, actor, h, reason);
      else await reverseOpening(tx, companyId, actor, h, reason, openingDay(payload.businessDate, "businessDate"));
    }
    const opening = await getInventoryOpening(tx, companyId, id);
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,'inventory_opening',?,?)").bind(companyId, actor.id, actor.displayName, action, String(id), safeAuditJson({ openingNumber: opening.openingNumber, warehouseId: opening.warehouseId, cutoffDate: opening.cutoffDate, reason, requestId, correctsOpeningId: opening.correctsOpeningId, sourceProjectId: opening.sourceProjectId, lineCount: opening.lineCount, inventoryCostAmount: opening.inventoryCostAmount })).run();
    const result = { opening }; await tx.prepare("INSERT INTO inventory_opening_requests(company_id,request_id,request_hash,action,opening_id,actor_user_id,response_json) VALUES (?,?,?,?,?,?,?::jsonb)").bind(companyId, requestId, fingerprint, action, id, actor.id, JSON.stringify(result)).run(); return { ...result, replayed: false };
  });
}

async function approveOpening(db: Db, companyId: number, actor: Actor, h: Row, reason: string) {
  if (h.status !== "draft") openingFault("status", "仅草稿可以审批承接", "opening_status_conflict", 409);
  const id = Number(h.id), warehouseId = Number(h.warehouse_id), w = await warehouse(db, companyId, warehouseId), rows = await openingRows(db, companyId, id);
  if (Number(w.batch_managed) !== Number(h.batch_managed)) openingFault("warehouseId", "仓库批次设置已变化，请取消并重新核对", "opening_warehouse_changed", 409);
  await assertPristine(db, companyId, warehouseId, text(h.cutoff_date), h.corrects_opening_id ? Number(h.corrects_opening_id) : null, id);
  await validateLines(db, companyId, w, rows.map(r => ({ productId: Number(r.product_id), unit: text(r.unit), quantity: text(r.quantity), unitCost: text(r.unit_cost), sourceAmount: text(r.source_amount), batchNumber: text(r.batch_number), zeroCostReason: text(r.zero_cost_reason) })));
  if (h.source_project_id) {
    const pr = await sourceProject(db, companyId, text(h.source_project_id), Number(h.source_project_revision));
    const current = await migrationLines(db, companyId, pr, warehouseId, text(h.cutoff_date));
    if (current.length !== rows.length || rows.some(r => !current.some(l => l.sourceRecordId === Number(r.source_record_id) && l.sourceRecordRevision === Number(r.source_record_revision) && l.sourceSnapshotHash === r.source_snapshot_hash))) openingFault("projectRevision", "草稿来源已经改变或新增，请取消后重新生成整仓快照", "opening_source_changed", 409);
  }
  const documentId = await makeDocument(db, companyId, actor, h, "opening", text(h.cutoff_date), reason);
  await db.prepare("UPDATE inventory_openings SET status='approved',document_id=?,approved_by_user_id=?,approved_at=now(),revision=revision+1,updated_at=now() WHERE id=? AND company_id=?").bind(documentId, actor.id, id, companyId).run();
  for (const row of rows) {
    if (Number(row.quantity) === 0) continue;
    const lineId = await makeDocumentLine(db, companyId, documentId, row);
    await db.prepare("UPDATE inventory_opening_lines SET document_line_id=? WHERE id=? AND company_id=?").bind(lineId, Number(row.id), companyId).run();
    await db.prepare("INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id) VALUES (?,?,?,?,?,'opening',?,?::numeric,?::numeric,?,?)")
      .bind(companyId, documentId, lineId, warehouseId, Number(row.product_id), text(h.cutoff_date), text(row.quantity), text(row.unit_cost), text(row.batch_number), actor.id).run();
    const existing = await db.prepare("SELECT id,quantity_on_hand::text AS quantity,quantity_reserved::text AS reserved,average_cost::text AS cost FROM inventory_balances WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=? FOR UPDATE").bind(companyId, warehouseId, Number(row.product_id), text(row.batch_number)).first<Row>();
    if (existing) {
      if (!h.corrects_opening_id || Number(existing.quantity) !== 0 || Number(existing.reserved) !== 0) openingFault("warehouseId", "发现不符合更正前提的库存余额", "opening_balance_conflict", 409);
      // assertPristine already matched each zero balance to the latest positive ancestor snapshot.
      await db.prepare("UPDATE inventory_balances SET quantity_on_hand=?::numeric,average_cost=?::numeric,revision=revision+1,updated_at=now() WHERE id=? AND quantity_on_hand=0 AND quantity_reserved=0 AND average_cost=?::numeric").bind(text(row.quantity), text(row.unit_cost), Number(existing.id), text(existing.cost)).run();
    } else await db.prepare("INSERT INTO inventory_balances(company_id,warehouse_id,product_id,batch_number,quantity_on_hand,quantity_reserved,average_cost) VALUES (?,?,?,?,?::numeric,0,?::numeric)").bind(companyId, warehouseId, Number(row.product_id), text(row.batch_number), text(row.quantity), text(row.unit_cost)).run();
  }
  if (h.source_project_id) {
    for (const row of rows) {
      const source = await db.prepare("SELECT * FROM migration_records WHERE company_id=? AND project_id=? AND id=? FOR UPDATE").bind(companyId, text(h.source_project_id), Number(row.source_record_id)).first<Row>();
      if (!source || Number(source.revision) !== Number(row.source_record_revision) || sourceHash(source) !== row.source_snapshot_hash) openingFault("projectRevision", "来源记录版本已经变化", "opening_source_changed", 409);
      await db.prepare("INSERT INTO migration_record_versions(company_id,project_id,record_id,revision,snapshot_encrypted,reason,created_by_user_id) VALUES (?,?,?,?,?,?,?) ON CONFLICT(company_id,record_id,revision) DO NOTHING").bind(companyId, text(h.source_project_id), Number(source.id), Number(source.revision), await encryptSecret(JSON.stringify(source)), "审批库存期初并保留源记录", actor.id).run();
      await db.prepare("INSERT INTO migration_results(company_id,project_id,record_id,local_entity_type,local_entity_id,action) VALUES (?,?,?,'inventory_document',?,'create')").bind(companyId, text(h.source_project_id), Number(source.id), String(documentId)).run();
      await db.prepare("UPDATE migration_records SET status='committed',revision=revision+1,updated_at=now() WHERE id=? AND company_id=?").bind(Number(source.id), companyId).run();
      await db.prepare("UPDATE migration_issues SET status='resolved',resolved_by_user_id=?,resolved_at=now(),updated_at=now(),resolution_json=?::jsonb WHERE company_id=? AND record_id=? AND status='open'").bind(actor.id, JSON.stringify({ method: "inventory_opening_approval", openingId: id, inventoryDocumentId: documentId }), companyId, Number(source.id)).run();
    }
    await db.prepare(`UPDATE migration_files f SET status='committed',updated_at=now() WHERE f.company_id=? AND f.project_id=? AND EXISTS(SELECT 1 FROM migration_records r WHERE r.company_id=f.company_id AND r.file_id=f.id)
     AND NOT EXISTS(SELECT 1 FROM migration_records r WHERE r.company_id=f.company_id AND r.file_id=f.id AND NOT EXISTS(SELECT 1 FROM migration_results x WHERE x.company_id=r.company_id AND x.record_id=r.id))`).bind(companyId, text(h.source_project_id)).run();
    const remaining = await db.prepare("SELECT EXISTS(SELECT 1 FROM migration_files WHERE company_id=? AND project_id=? AND status NOT IN('committed','cancelled')) AS remaining").bind(companyId, text(h.source_project_id)).first<{ remaining: boolean }>();
    await db.prepare("UPDATE migration_projects SET revision=revision+1,status=?,committed_at=CASE WHEN ? THEN NULL ELSE now() END,updated_at=now() WHERE company_id=? AND id=?").bind(remaining?.remaining ? "ready" : "committed", Boolean(remaining?.remaining), companyId, text(h.source_project_id)).run();
  }
}
async function reverseOpening(db: Db, companyId: number, actor: Actor, h: Row, reason: string, businessDate: string) {
  if (h.status !== "approved") openingFault("status", "仅已审批且未冲销的期初可冲销", "opening_status_conflict", 409);
  if (businessDate < text(h.cutoff_date)) openingFault("businessDate", "冲销日期不能早于期初截止日");
  const id = Number(h.id), warehouseId = Number(h.warehouse_id), rows = await openingRows(db, companyId, id);
  await warehouse(db, companyId, warehouseId);
  // Warehouse-wide: even another SKU means the warehouse has begun normal operations.
  const changed = await db.prepare(`WITH RECURSIVE chain AS (
   SELECT id,corrects_opening_id,document_id,reversal_document_id FROM inventory_openings WHERE company_id=? AND id=?
   UNION ALL SELECT o.id,o.corrects_opening_id,o.document_id,o.reversal_document_id FROM inventory_openings o JOIN chain c ON o.id=c.corrects_opening_id WHERE o.company_id=?
  ) SELECT EXISTS(SELECT 1 FROM inventory_movements m WHERE m.company_id=? AND m.warehouse_id=? AND NOT EXISTS(SELECT 1 FROM chain c WHERE m.document_id=c.document_id OR m.document_id=c.reversal_document_id)) AS changed`).bind(companyId, id, companyId, companyId, warehouseId).first<{ changed: boolean }>();
  if (changed?.changed) openingFault("status", "仓库已有后续库存流水，不能冲销旧期初；请走当前日期的库存调整", "opening_has_later_movements", 409);
  const unknown = await db.prepare(`SELECT id FROM inventory_balances b WHERE b.company_id=? AND b.warehouse_id=? AND (b.quantity_reserved<>0 OR NOT EXISTS(SELECT 1 FROM inventory_opening_lines l WHERE l.company_id=b.company_id AND l.opening_id=? AND l.product_id=b.product_id AND l.batch_number=b.batch_number AND l.quantity>0 AND b.quantity_on_hand=l.quantity AND b.average_cost=l.unit_cost)) AND (b.quantity_on_hand<>0 OR b.quantity_reserved<>0) LIMIT 1`).bind(companyId, warehouseId, id).first();
  if (unknown) openingFault("status", "库存数量、成本或预占已变化，不能按原期初冲销", "opening_stock_changed", 409);
  for (const r of rows.filter(r => Number(r.quantity) > 0)) {
    if (!await db.prepare("SELECT id FROM inventory_balances WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=? AND quantity_on_hand=?::numeric AND quantity_reserved=0 AND average_cost=?::numeric FOR UPDATE").bind(companyId, warehouseId, Number(r.product_id), text(r.batch_number), text(r.quantity), text(r.unit_cost)).first()) openingFault("status", "库存数量、成本或预占已变化，不能冲销", "opening_stock_changed", 409);
  }
  const documentId = await makeDocument(db, companyId, actor, h, "reversal", businessDate, reason);
  await db.prepare("UPDATE inventory_openings SET status='reversed',reversal_document_id=?,reverse_reason=?,reversed_by_user_id=?,reversed_at=now(),revision=revision+1,updated_at=now() WHERE company_id=? AND id=?").bind(documentId, reason, actor.id, companyId, id).run();
  for (const row of rows) {
    if (Number(row.quantity) === 0) continue;
    const lineId = await makeDocumentLine(db, companyId, documentId, row);
    const original = await db.prepare("SELECT id FROM inventory_movements WHERE company_id=? AND document_id=? AND document_line_id=? AND movement_type='opening'").bind(companyId, Number(h.document_id), Number(row.document_line_id)).first<{ id: number }>();
    if (!original) throw new Error("期初原流水缺失");
    await db.prepare("INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id,reversal_of_id) VALUES (?,?,?,?,?,'reversal',?,-?::numeric,?::numeric,?,?,?)").bind(companyId, documentId, lineId, warehouseId, Number(row.product_id), businessDate, text(row.quantity), text(row.unit_cost), text(row.batch_number), actor.id, original.id).run();
    await db.prepare("UPDATE inventory_balances SET quantity_on_hand=0,revision=revision+1,updated_at=now() WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=?").bind(companyId, warehouseId, Number(row.product_id), text(row.batch_number)).run();
  }
}
async function makeDocument(db: Db, companyId: number, actor: Actor, h: Row, type: "opening" | "reversal", date: string, reason: string) {
  const r = await db.prepare("INSERT INTO inventory_documents(company_id,document_number,document_type,business_date,warehouse_id,status,reference_entity_type,reference_entity_id,reason,created_by_user_id,approved_by_user_id,approved_at) VALUES (?,?,?,?,?,'posted','inventory_opening',?,?,?,?,now()) RETURNING id").bind(companyId, `${type === "opening" ? "OPN" : "OPR"}-${randomUUID().toUpperCase()}`, type, date, Number(h.warehouse_id), String(h.id), reason, actor.id, actor.id).first<{ id: number }>();
  if (!r) throw new Error("期初库存单创建失败"); return Number(r.id);
}
async function makeDocumentLine(db: Db, companyId: number, documentId: number, row: Row) {
  const r = await db.prepare("INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number) VALUES (?,?,?,?,?::numeric,?::numeric,?) RETURNING id").bind(companyId, documentId, Number(row.product_id), Number(row.line_number), text(row.quantity), text(row.unit_cost), text(row.batch_number)).first<{ id: number }>();
  if (!r) throw new Error("期初库存单明细创建失败"); return Number(r.id);
}
