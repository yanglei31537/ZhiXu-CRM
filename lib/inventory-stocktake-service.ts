import { randomUUID } from "node:crypto";
import type { ensureDatabase } from "../db/runtime";
import { businessToday } from "./business-date";
import { jsonRecordForResponse, optionalText, positiveInteger, protectDefinedCustomValues, protectJsonRecord, safeAuditJson } from "./enterprise-api-security";
import { postInventoryAdjustment } from "./inventory-adjustment-service";
import { purchaseRequestFingerprint } from "./purchasing-input";
import { parseStocktake, stocktakeDecimal, stocktakeFault, stocktakeScaled, stocktakeText } from "./inventory-stocktake-input";
import type { Stocktake, StocktakeLine, StocktakeMutationResult, StocktakeSummary, StocktakeStatus } from "./inventory-stocktake-types";
type Db = Awaited<ReturnType<typeof ensureDatabase>>;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
type Baseline = { balanceId: number; productId: number; productCode: string; productName: string; unit: string; batchNumber: string; revision: number; quantity: string; reserved: string; cost: string };
const num = (v: unknown) => Number(v), txt = (v: unknown) => String(v ?? ""), nullableNumber = (v: unknown) => v == null ? null : num(v);
const baseline = (value: unknown): Baseline[] => typeof value === "string" ? JSON.parse(value) as Baseline[] : value as Baseline[];
const lock = (db: Db, companyId: number) => db.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
const literalLike = (value: string) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;
async function activeCustomKeys(db: Db, companyId: number, entityType: string) {
  const rows = (await db.prepare("SELECT field_key FROM custom_field_definitions WHERE company_id=? AND entity_type=? AND status='active' FOR SHARE").bind(companyId, entityType).all<{ field_key: string }>()).results;
  return new Set(rows.map(r => r.field_key));
}
function activeValues(values: Row, keys: Set<string>) { return Object.fromEntries(Object.entries(values).filter(([key]) => keys.has(key))); }
function checkSubmittedCustom(values: Row, keys: Set<string>, path: string) {
  for (const key of Object.keys(values)) if (!keys.has(key)) stocktakeFault(`${path}.${key}`, "该自定义字段未定义或已归档，不能写入新的值", "unknown_custom_fields");
}
async function validateApprovalCustom(db: Db, companyId: number, entity: string, values: Row, path: string) {
  try { await protectDefinedCustomValues(db, companyId, entity, values); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && String(error.code).includes("custom_field")) {
      const e = error as { message?: string; code: string }; stocktakeFault(path, e.message ?? "自定义字段校验失败", e.code);
    }
    throw error;
  }
}

async function warehouse(db: Db, companyId: number, id: number) {
  const row = await db.prepare("SELECT id,code,name,batch_managed,status FROM warehouses WHERE id=? AND company_id=? FOR SHARE").bind(id, companyId).first<Row>();
  if (!row || row.status !== "active") stocktakeFault("warehouseId", "仓库不存在、已停用或不属于本公司", "stocktake_warehouse_invalid", 409);
  return row;
}
async function readBaseline(db: Db, companyId: number, warehouseId: number) {
  const rows = (await db.prepare(`SELECT b.id AS balance_id,b.product_id,p.code,p.name,p.unit,b.batch_number,b.revision,b.quantity_on_hand::text AS quantity,b.quantity_reserved::text AS reserved,b.average_cost::text AS cost
    FROM inventory_balances b JOIN products p ON p.id=b.product_id AND p.company_id=b.company_id WHERE b.company_id=? AND b.warehouse_id=? ORDER BY b.id LIMIT 501`).bind(companyId, warehouseId).all<Row>()).results;
  if (rows.length > 500) stocktakeFault("warehouseId", "该仓库超过500条库存余额，必须使用整仓快照，不能截取前500行盘点", "stocktake_warehouse_too_large", 409);
  const items: Baseline[] = rows.map(r => ({ balanceId: num(r.balance_id), productId: num(r.product_id), productCode: txt(r.code), productName: txt(r.name), unit: txt(r.unit), batchNumber: txt(r.batch_number), revision: num(r.revision), quantity: txt(r.quantity), reserved: txt(r.reserved), cost: txt(r.cost) }));
  const movement = await db.prepare("SELECT COALESCE(MAX(id),0) AS id FROM inventory_movements WHERE company_id=? AND warehouse_id=?").bind(companyId, warehouseId).first<{ id: number }>();
  return { items, movementId: num(movement!.id) };
}
async function getOptions(db: Db, companyId: number, productQuery?: string) {
  const warehouses = (await db.prepare("SELECT id,code,name,batch_managed,status FROM warehouses WHERE company_id=? AND status='active' ORDER BY code,id LIMIT 1000").bind(companyId).all<Row>()).results.map(r => ({ id: num(r.id), code: txt(r.code), name: txt(r.name), batchManaged: num(r.batch_managed) === 1, status: txt(r.status) }));
  const products = productQuery ? (await db.prepare("SELECT id,code,name,unit,specification,status FROM products WHERE company_id=? AND status='active' AND (code ILIKE ? OR name ILIKE ? OR COALESCE(specification,'') ILIKE ?) ORDER BY code,id LIMIT 100").bind(companyId, literalLike(productQuery), literalLike(productQuery), literalLike(productQuery)).all<Row>()).results.map(r => ({ id: num(r.id), code: txt(r.code), name: txt(r.name), unit: txt(r.unit), specification: txt(r.specification), status: txt(r.status) })) : [];
  return { warehouses, products };
}
const headerSql = `SELECT s.*,w.status AS warehouse_status,u.display_name AS creator,a.display_name AS approver,d.document_number,
  (SELECT count(*) FROM inventory_stocktake_lines WHERE stocktake_id=s.id) AS line_count,
  (SELECT count(*) FROM inventory_stocktake_lines WHERE stocktake_id=s.id AND counted_quantity IS NOT NULL) AS counted_count,
  (SELECT count(*) FROM inventory_stocktake_lines WHERE stocktake_id=s.id AND counted_quantity<>book_quantity) AS difference_count,
  (SELECT CASE WHEN count(*) FILTER(WHERE counted_quantity IS NULL OR (counted_quantity>book_quantity AND book_quantity<=0 AND unit_cost IS NULL))>0 THEN NULL
   ELSE COALESCE(SUM((counted_quantity-book_quantity)*CASE WHEN counted_quantity>book_quantity AND book_quantity<=0 THEN unit_cost ELSE average_cost END),0)::text END FROM inventory_stocktake_lines WHERE stocktake_id=s.id) AS cost_difference
  FROM inventory_stocktakes s JOIN warehouses w ON w.id=s.warehouse_id AND w.company_id=s.company_id JOIN users u ON u.id=s.created_by_user_id
  LEFT JOIN users a ON a.id=s.approved_by_user_id LEFT JOIN inventory_documents d ON d.id=s.document_id AND d.company_id=s.company_id`;
function mapHeader(r: Row): StocktakeSummary { return { id: num(r.id), number: txt(r.number), warehouseId: num(r.warehouse_id), warehouseCode: txt(r.warehouse_code), warehouseName: txt(r.warehouse_name), warehouseStatus: txt(r.warehouse_status), batchManaged: num(r.batch_managed) === 1,
  status: txt(r.status) as StocktakeStatus, revision: num(r.revision), snapshotAt: txt(r.snapshot_at), snapshotDate: txt(r.snapshot_date), createdAt: txt(r.created_at), createdBy: txt(r.creator), approvedAt: r.approved_at == null ? null : txt(r.approved_at), approvedBy: r.approver == null ? null : txt(r.approver),
  businessDate: r.business_date == null ? null : txt(r.business_date), documentId: nullableNumber(r.document_id), documentNumber: r.document_number == null ? null : txt(r.document_number), reason: txt(r.reason), lineCount: num(r.line_count), countedLineCount: num(r.counted_count), differenceCount: num(r.difference_count), stockCostDifference: r.cost_difference == null ? null : txt(r.cost_difference) }; }
export async function getStocktake(db: Db, companyId: number, id: number): Promise<Stocktake> {
  const r = await db.prepare(`${headerSql} WHERE s.company_id=? AND s.id=?`).bind(companyId, id).first<Row>();
  if (!r) stocktakeFault("id", "盘点单不存在或不属于本公司", "stocktake_not_found", 404);
  const rows = (await db.prepare(`SELECT l.*,p.status AS product_status,l.book_quantity::text AS book,l.reserved_quantity::text AS reserved,l.average_cost::text AS cost,l.counted_quantity::text AS counted,l.unit_cost::text AS entered_cost,
    (l.counted_quantity-l.book_quantity)::text AS difference,((l.counted_quantity-l.book_quantity)*CASE WHEN l.counted_quantity>l.book_quantity AND l.book_quantity<=0 THEN l.unit_cost ELSE l.average_cost END)::text AS difference_cost
    FROM inventory_stocktake_lines l JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id WHERE l.company_id=? AND l.stocktake_id=? ORDER BY l.line_number,l.id`).bind(companyId, id).all<Row>()).results;
  const lines: StocktakeLine[] = await Promise.all(rows.map(async l => ({ id: num(l.id), lineNumber: num(l.line_number), productId: num(l.product_id), productCode: txt(l.product_code), productName: txt(l.product_name), unit: txt(l.unit), productStatus: txt(l.product_status), batchNumber: txt(l.batch_number), baselineBalanceId: nullableNumber(l.baseline_balance_id), baselineRevision: nullableNumber(l.baseline_revision), bookQuantity: txt(l.book), reservedQuantity: txt(l.reserved), averageCost: txt(l.cost), countedQuantity: l.counted == null ? null : txt(l.counted), differenceQuantity: l.difference == null ? null : txt(l.difference), differenceCost: l.difference_cost == null ? null : txt(l.difference_cost), unitCost: l.entered_cost == null ? null : txt(l.entered_cost), zeroCostReason: txt(l.zero_cost_reason), reason: txt(l.reason), customValues: await jsonRecordForResponse(l.custom_values), documentLineId: nullableNumber(l.document_line_id) })));
  const history = (await db.prepare("SELECT v.revision,v.action,v.reason,v.created_at,u.display_name AS actor FROM inventory_stocktake_versions v JOIN users u ON u.id=v.actor_user_id WHERE v.company_id=? AND v.stocktake_id=? ORDER BY v.revision DESC").bind(companyId, id).all<Row>()).results.map(h => ({ revision: num(h.revision), action: txt(h.action) as "create" | "save" | "approve" | "cancel", reason: txt(h.reason), actor: txt(h.actor), createdAt: txt(h.created_at) }));
  return { ...mapHeader(r), documentCustomValues: await jsonRecordForResponse(r.document_custom_values), lines, history };
}
async function seal(db: Db, companyId: number, value: Stocktake) {
  const header = await db.prepare("SELECT document_custom_values FROM inventory_stocktakes WHERE id=? AND company_id=?").bind(value.id, companyId).first<Row>();
  const rows = (await db.prepare("SELECT id,custom_values FROM inventory_stocktake_lines WHERE stocktake_id=? AND company_id=?").bind(value.id, companyId).all<Row>()).results;
  const values = new Map(rows.map(r => [num(r.id), r.custom_values as Row]));
  return { ...value, documentCustomValues: header!.document_custom_values as Row, lines: value.lines.map(line => ({ ...line, customValues: values.get(line.id)! })) };
}
async function unseal(value: Stocktake): Promise<Stocktake> { return { ...value, documentCustomValues: await jsonRecordForResponse(value.documentCustomValues), lines: await Promise.all(value.lines.map(async l => ({ ...l, customValues: await jsonRecordForResponse(l.customValues) }))) }; }
export async function getInventoryStocktakes(db: Db, companyId: number, params: URLSearchParams, includeDocumentFields = false) {
  const allowed = new Set(["companyId", "page", "pageSize", "q", "status", "warehouseId", "id", "historyRevision", "optionsOnly", "productQuery"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) stocktakeFault(key, "盘点查询参数不支持或重复");
  if (params.get("optionsOnly") === "1") return { options: await getOptions(db, companyId, optionalText(params.get("productQuery"), "商品搜索", 120)) };
  if (params.has("id")) {
    const id = positiveInteger(params.get("id"), "盘点单"), stocktake = await getStocktake(db, companyId, id);
    if (!params.has("historyRevision")) return { stocktake };
    const revision = positiveInteger(params.get("historyRevision"), "历史版本");
    const row = await db.prepare("SELECT v.*,u.display_name AS actor FROM inventory_stocktake_versions v JOIN users u ON u.id=v.actor_user_id WHERE v.company_id=? AND v.stocktake_id=? AND v.revision=?").bind(companyId, id, revision).first<Row>();
    if (!row) stocktakeFault("historyRevision", "指定盘点历史版本不存在", "stocktake_version_missing", 404);
    return { stocktake, versionSnapshot: { revision, action: txt(row.action), reason: txt(row.reason), actor: txt(row.actor), createdAt: txt(row.created_at), snapshot: await unseal(row.snapshot_json as Stocktake) } };
  }
  if (params.has("historyRevision")) stocktakeFault("id", "查询历史版本必须指定盘点单");
  const page = params.has("page") ? positiveInteger(params.get("page"), "页码") : 1, pageSize = params.has("pageSize") ? positiveInteger(params.get("pageSize"), "每页条数") : 20;
  if (pageSize > 100 || page > 1000000) stocktakeFault("pageSize", "每页最多100条，页码超出范围");
  const q = optionalText(params.get("q"), "搜索", 120), status = optionalText(params.get("status"), "状态", 20), warehouseId = params.has("warehouseId") ? positiveInteger(params.get("warehouseId"), "仓库") : 0;
  if (status && !["draft", "approved", "cancelled"].includes(status)) stocktakeFault("status", "盘点状态无效");
  const where = "s.company_id=? AND (?='' OR s.status=?) AND (?=0 OR s.warehouse_id=?) AND (?='' OR s.number ILIKE ? OR s.reason ILIKE ? OR s.warehouse_name ILIKE ?)", args = [companyId, status, status, warehouseId, warehouseId, q, literalLike(q), literalLike(q), literalLike(q)];
  const total = await db.prepare(`SELECT count(*) AS n FROM inventory_stocktakes s WHERE ${where}`).bind(...args).first<{ n: number }>();
  const rows = (await db.prepare(`${headerSql} WHERE ${where} ORDER BY s.created_at DESC,s.id DESC LIMIT ? OFFSET ?`).bind(...args, pageSize, (page - 1) * pageSize).all<Row>()).results;
  const stocktakes = includeDocumentFields
    ? await Promise.all(rows.map(async row => ({ ...mapHeader(row), customValues: await jsonRecordForResponse(row.document_custom_values) })))
    : rows.map(mapHeader);
  return { stocktakes, total: num(total!.n), page, pageSize, options: { warehouses: (await getOptions(db, companyId)).warehouses } };
}

export async function mutateInventoryStocktake(db: Db, companyId: number, actor: Actor, payload: Row, options: { quantitiesOnly?: boolean } = {}): Promise<StocktakeMutationResult> {
  const input = parseStocktake(payload), fingerprint = purchaseRequestFingerprint({ companyId, ...input });
  return db.transaction(async tx => {
    await lock(tx, companyId);
    const prior = await tx.prepare("SELECT request_hash,actor_user_id,response_json FROM inventory_stocktake_requests WHERE company_id=? AND request_id=?").bind(companyId, input.requestId).first<Row>();
    if (prior) {
      if (prior.request_hash !== fingerprint || num(prior.actor_user_id) !== actor.id) stocktakeFault("requestId", "请求编号已成功使用，但内容或操作人不同；请核对原盘点单", "idempotency_conflict", 409);
      return { stocktake: await unseal((prior.response_json as { stocktake: Stocktake }).stocktake), replayed: true };
    }
    let id: number;
    if (input.action === "create") {
      const w = await warehouse(tx, companyId, input.warehouseId), snapshot = await readBaseline(tx, companyId, input.warehouseId);
      if (options.quantitiesOnly && input.documentCustomValues !== undefined) stocktakeFault("documentCustomValues", "仓库岗位不能设置盘点单自定义字段", "permission_denied", 403);
      const custom = input.documentCustomValues !== undefined
        ? await protectDefinedCustomValues(tx, companyId, "inventory_document", input.documentCustomValues)
        : "{}";
      const created = await tx.prepare(`INSERT INTO inventory_stocktakes(company_id,number,warehouse_id,warehouse_code,warehouse_name,batch_managed,snapshot_date,baseline_json,baseline_movement_id,reason,created_by_user_id,document_custom_values)
        VALUES (?,?,?,?,?,?,?,?::jsonb,?,?,?,?::jsonb) RETURNING id`).bind(companyId, `ST-${businessToday().replaceAll("-", "")}-${randomUUID().slice(0, 12).toUpperCase()}`, input.warehouseId, txt(w.code), txt(w.name), num(w.batch_managed), businessToday(), JSON.stringify(snapshot.items), snapshot.movementId, input.reason, actor.id, custom).first<{ id: number }>();
      id = num(created!.id);
      for (const [index, b] of snapshot.items.entries()) await tx.prepare(`INSERT INTO inventory_stocktake_lines(company_id,stocktake_id,line_number,product_id,product_code,product_name,unit,batch_number,baseline_balance_id,baseline_revision,book_quantity,reserved_quantity,average_cost)
        VALUES (?,?,?,?,?,?,?,?,?,?,?::numeric,?::numeric,?::numeric)`).bind(companyId, id, index + 1, b.productId, b.productCode, b.productName, b.unit, b.batchNumber, b.balanceId, b.revision, b.quantity, b.reserved, b.cost).run();
    } else {
      id = input.id;
      const parent = await tx.prepare("SELECT * FROM inventory_stocktakes WHERE id=? AND company_id=? FOR UPDATE").bind(id, companyId).first<Row>();
      if (!parent) stocktakeFault("id", "盘点单不存在或不属于本公司", "stocktake_not_found", 404);
      if (num(parent.revision) !== input.revision) stocktakeFault("revision", "盘点单已被其他人修改，请刷新核对，未覆盖草稿", "stocktake_revision_conflict", 409);
      if (parent.status !== "draft") stocktakeFault("id", "只有草稿盘点单可以修改、审核或取消；已审核更正请新建盘点", "stocktake_not_draft", 409);
      if (input.action === "save") await saveDraft(tx, companyId, parent, input, options.quantitiesOnly);
      else if (input.action === "approve") await approve(tx, companyId, actor, parent, input);
      else await tx.prepare("UPDATE inventory_stocktakes SET status='cancelled',reason=?,revision=revision+1,updated_at=now() WHERE id=? AND company_id=?").bind(input.reason, id, companyId).run();
    }
    let detail = await getStocktake(tx, companyId, id);
    await tx.prepare("INSERT INTO inventory_stocktake_versions(company_id,stocktake_id,revision,action,reason,actor_user_id,request_id,snapshot_json) VALUES (?,?,?,?,?,?,?,?::jsonb)")
      .bind(companyId, id, detail.revision, input.action, input.reason, actor.id, input.requestId, JSON.stringify(await seal(tx, companyId, detail))).run();
    detail = await getStocktake(tx, companyId, id);
    await tx.prepare("INSERT INTO inventory_stocktake_requests(company_id,request_id,request_hash,actor_user_id,stocktake_id,action,response_json) VALUES (?,?,?,?,?,?,?::jsonb)")
      .bind(companyId, input.requestId, fingerprint, actor.id, id, input.action, JSON.stringify({ stocktake: await seal(tx, companyId, detail) })).run();
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?, 'inventory_stocktake',?,?)")
      .bind(companyId, actor.id, actor.displayName, input.action, String(id), safeAuditJson({ number: detail.number, revision: detail.revision, warehouseId: detail.warehouseId, reason: input.reason, lineCount: detail.lineCount, documentId: detail.documentId, differenceCount: detail.differenceCount })).run();
    return { stocktake: detail, replayed: false };
  });
}

async function saveDraft(db: Db, companyId: number, parent: Row, input: Extract<ReturnType<typeof parseStocktake>, { action: "save" }>, quantitiesOnly = false) {
  const id = num(parent.id), current = await getStocktake(db, companyId, id), map = new Map(current.lines.map(l => [l.id, l])), supplied = new Set(input.lines.flatMap(l => l.id == null ? [] : [l.id]));
  const headerKeys = await activeCustomKeys(db, companyId, "inventory_document"), lineKeys = await activeCustomKeys(db, companyId, "inventory_document_line");
  checkSubmittedCustom(input.documentCustomValues, headerKeys, "documentCustomValues");
  input.lines.forEach((line, index) => checkSubmittedCustom(line.customValues, lineKeys, `lines.${index}.customValues`));
  if (current.lines.some(l => l.baselineBalanceId != null && !supplied.has(l.id))) stocktakeFault("lines", "必须保留整仓快照的全部原始行，未盘行请保留null，不能删除", "stocktake_incomplete_baseline");
  for (const l of input.lines) if (l.id != null && !map.has(l.id)) stocktakeFault("lines", "明细不属于当前公司盘点单", "stocktake_line_invalid", 409);
  // Preserve requested row order without transient unique line-number collisions.
  await db.prepare("UPDATE inventory_stocktake_lines SET line_number=line_number+1000000 WHERE company_id=? AND stocktake_id=?").bind(companyId, id).run();
  const seen = new Set<string>();
  for (const [index, l] of input.lines.entries()) {
    const existing = l.id == null ? null : map.get(l.id)!, productId = existing?.productId ?? l.productId, batchNumber = existing?.batchNumber ?? l.batchNumber;
    if (!productId) stocktakeFault(`lines.${index}.productId`, "新发现库存必须明确选择商品");
    if (existing && ((l.productId != null && l.productId !== existing.productId) || (l.batchNumber && l.batchNumber !== existing.batchNumber))) stocktakeFault(`lines.${index}.id`, "原行商品、单位及批次不能替换，请新建发现行", "stocktake_line_identity", 409);
    const key = JSON.stringify([productId, batchNumber]); if (seen.has(key)) stocktakeFault("lines", "商品和批次重复，不能重复盘点同一库存"); seen.add(key);
    if (num(parent.batch_managed) === 1 ? !batchNumber : Boolean(batchNumber)) stocktakeFault(`lines.${index}.batchNumber`, "批次号与仓库批次管理设置不一致");
    const cost = quantitiesOnly ? existing?.unitCost ?? null : l.unitCost;
    if (existing) {
      await db.prepare("UPDATE inventory_stocktake_lines SET line_number=?,counted_quantity=?::numeric,unit_cost=?::numeric,reason=?,zero_cost_reason=?,custom_values=?::jsonb WHERE company_id=? AND stocktake_id=? AND id=?")
        .bind(index + 1, l.countedQuantity, cost, l.reason, quantitiesOnly ? existing.zeroCostReason : l.zeroCostReason, await protectJsonRecord({ ...existing.customValues, ...l.customValues }), companyId, id, existing.id).run();
    } else {
      const product = await db.prepare("SELECT id,code,name,unit FROM products WHERE id=? AND company_id=? AND status='active' FOR SHARE").bind(productId, companyId).first<Row>();
      if (!product) stocktakeFault(`lines.${index}.productId`, "新发现商品不存在、已停用或不属于本公司", "stocktake_product_invalid", 409);
      await db.prepare(`INSERT INTO inventory_stocktake_lines(company_id,stocktake_id,line_number,product_id,product_code,product_name,unit,batch_number,book_quantity,reserved_quantity,average_cost,counted_quantity,unit_cost,reason,zero_cost_reason,custom_values)
        VALUES (?,?,?,?,?,?,?,?,0,0,0,?::numeric,?::numeric,?,?,?::jsonb)`).bind(companyId, id, index + 1, productId, txt(product.code), txt(product.name), txt(product.unit), batchNumber, l.countedQuantity, cost, l.reason, l.zeroCostReason, await protectJsonRecord(l.customValues)).run();
    }
  }
  for (const l of current.lines) if (l.baselineBalanceId == null && !supplied.has(l.id)) await db.prepare("DELETE FROM inventory_stocktake_lines WHERE company_id=? AND stocktake_id=? AND id=?").bind(companyId, id, l.id).run();
  await db.prepare("UPDATE inventory_stocktakes SET reason=?,document_custom_values=?::jsonb,revision=revision+1,updated_at=now() WHERE company_id=? AND id=?").bind(input.reason, await protectJsonRecord({ ...current.documentCustomValues, ...input.documentCustomValues }), companyId, id).run();
}

async function approve(db: Db, companyId: number, actor: Actor, parent: Row, input: Extract<ReturnType<typeof parseStocktake>, { action: "approve" }>) {
  const id = num(parent.id), warehouseId = num(parent.warehouse_id), w = await warehouse(db, companyId, warehouseId), current = await readBaseline(db, companyId, warehouseId), old = baseline(parent.baseline_json);
  // Names/codes may change without changing stock identity; units and every stock value may not.
  const stockIdentity = (items: Baseline[]) => items.map(({ productCode: _code, productName: _name, ...b }) => { void _code; void _name; return b; });
  if (num(w.batch_managed) !== num(parent.batch_managed) || current.movementId !== num(parent.baseline_movement_id) || purchaseRequestFingerprint({ rows: stockIdentity(current.items) }) !== purchaseRequestFingerprint({ rows: stockIdentity(old) }))
    stocktakeFault("revision", "盘点后库存集合、流水、预占、数量、成本或计量单位已变化；草稿保留，请取消后重新取得整仓快照，不会覆盖新库存", "stocktake_baseline_changed", 409);
  if (input.businessDate < txt(parent.snapshot_date)) stocktakeFault("businessDate", "不能用当前库存快照冒充过去的盘点，业务日期不得早于快照日");
  const opening = await db.prepare("SELECT MAX(cutoff_date)::text AS cutoff FROM inventory_openings WHERE company_id=? AND warehouse_id=? AND status IN ('approved','reversed')").bind(companyId, warehouseId).first<{ cutoff: string | null }>();
  if (opening?.cutoff && input.businessDate <= opening.cutoff) stocktakeFault("businessDate", "该仓库已承接截止日期初库存，盘点业务日期必须晚于截止日", "inventory_opening_cutoff", 409);
  const detail = await getStocktake(db, companyId, id); if (!detail.lines.length) stocktakeFault("lines", "空盘点单不能审核，请录入实际发现的库存或取消草稿");
  const headerKeys = await activeCustomKeys(db, companyId, "inventory_document"), lineKeys = await activeCustomKeys(db, companyId, "inventory_document_line");
  const documentCustomValues = activeValues(detail.documentCustomValues, headerKeys);
  await validateApprovalCustom(db, companyId, "inventory_document", documentCustomValues, "documentCustomValues");
  const lines: Array<{ productId: number; batchNumber: string; quantityDelta: string; unitCost: string; customValues: Row }> = [];
  for (const [index, l] of detail.lines.entries()) {
    const field = (f: string) => `lines.${index}.${f}`;
    const customValues = activeValues(l.customValues, lineKeys);
    await validateApprovalCustom(db, companyId, "inventory_document_line", customValues, field("customValues"));
    if (l.productStatus !== "active") stocktakeFault(field("productId"), "盘点商品已停用，请核对档案后再审核", "stocktake_product_invalid", 409);
    if (l.countedQuantity == null) stocktakeFault(field("countedQuantity"), "请填写每一行实盘数量；未盘不能当作零");
    const quantity = stocktakeScaled(l.countedQuantity), book = stocktakeScaled(l.bookQuantity), difference = quantity - book;
    if (quantity < stocktakeScaled(l.reservedQuantity)) stocktakeFault(field("countedQuantity"), "实盘数量小于已预占数量，不能覆盖预占库存", "stocktake_reserved_stock", 409);
    if (difference === BigInt(0)) continue;
    if (l.reason.trim().length < 4) stocktakeFault(field("reason"), "有盘点差异的行必须填写至少4个字符原因");
    let cost = l.averageCost;
    if (difference > BigInt(0) && book <= BigInt(0)) {
      if (l.unitCost == null) stocktakeFault(field("unitCost"), "零/负账面或新发现库存盘盈必须明确填写成本，不能默认零");
      cost = l.unitCost;
    }
    if (difference > BigInt(0) && stocktakeScaled(cost) === BigInt(0) && l.zeroCostReason.trim().length < 4) stocktakeFault(field("zeroCostReason"), "零成本盘盈必须提供至少4个字符依据");
    const quantityDelta = stocktakeDecimal(stocktakeText(difference), field("countedQuantity"), true);
    lines.push({ productId: l.productId, batchNumber: l.batchNumber, quantityDelta, unitCost: cost, customValues });
  }
  let documentId: number | null = null;
  if (lines.length) {
    const result = await postInventoryAdjustment(db, companyId, actor, { companyId, action: "adjust", requestId: `stocktake:${id}:revision:${input.revision}`, warehouseId, businessDate: input.businessDate, reason: input.reason, customValues: documentCustomValues, lines }, { stocktakeId: id, revision: input.revision });
    documentId = result.document.id;
    await db.prepare(`UPDATE inventory_stocktake_lines l SET document_line_id=dl.id FROM inventory_document_lines dl WHERE l.stocktake_id=? AND l.company_id=? AND dl.document_id=? AND dl.company_id=l.company_id AND dl.product_id=l.product_id AND dl.batch_number=l.batch_number`).bind(id, companyId, documentId).run();
  }
  await db.prepare("UPDATE inventory_stocktakes SET status='approved',business_date=?,document_id=?,approved_by_user_id=?,approved_at=now(),reason=?,revision=revision+1,updated_at=now() WHERE id=? AND company_id=?")
    .bind(input.businessDate, documentId, actor.id, input.reason, id, companyId).run();
}
