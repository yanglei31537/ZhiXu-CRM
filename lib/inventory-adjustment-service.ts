import { randomUUID } from "node:crypto";
import type { ensureDatabase } from "../db/runtime";
import { AuthError } from "./auth";
import { businessToday, isStrictCalendarDate } from "./business-date";
import { assertOnlyKeys, optionalText, plainObject, positiveInteger, protectDefinedCustomValues, requiredText, safeAuditJson } from "./enterprise-api-security";
import { purchaseDecimal, purchaseRequestFingerprint } from "./purchasing-input";

type Db = Awaited<ReturnType<typeof ensureDatabase>>;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
type Line = { productId: number; quantityDelta: string; unitCost: string; batchNumber: string; customValues?: unknown };
type Balance = { id: number; productId: number; batchNumber: string; quantityOnHand: string; quantityReserved: string; availableQuantity: string; averageCost: string; revision: number };
type AdjustmentResult = {
  document: { id: number; documentNumber: string; documentType: string; businessDate: string; warehouseId: number; status: string; revision: number; createdAt: string };
  balances: Balance[];
  warnings: Array<{ code: string; productId: number; batchNumber: string; quantityOnHand: string; message: string }>;
};

export class InventoryAdjustmentError extends AuthError {
  constructor(message: string, status: number, code: string, public readonly fieldErrors: Record<string, string>) { super(message, status, code); }
}
function invalid(field: string, message: string, code = "invalid_adjustment", status = 400): never {
  throw new InventoryAdjustmentError(message, status, code, { [field]: message });
}
function field<T>(name: string, read: () => T): T {
  try { return read(); } catch (error) {
    if (error instanceof InventoryAdjustmentError) throw error;
    return invalid(name, error instanceof Error ? error.message : "字段无效");
  }
}

type TrustedStocktakeContext = { stocktakeId: number; revision: number };
function adjustmentDecimal(value: unknown, label: string, positive: boolean, stocktakeContext?: TrustedStocktakeContext) {
  if (!stocktakeContext) return purchaseDecimal(value, label, { positive });
  const text = typeof value === "string" ? value.trim() : "";
  if (!/^\d{1,14}(?:\.\d{1,6})?$/.test(text)) throw new Error(`${label}必须是最多14位整数、6位小数的十进制文本`);
  const [i, f = ""] = text.split("."), fraction = f.replace(/0+$/, "");
  if (positive && BigInt(i) === BigInt(0) && !fraction) throw new Error(`${label}必须大于零`);
  return `${BigInt(i)}${fraction ? `.${fraction}` : ""}`;
}
export function parseInventoryAdjustment(payload: Row, stocktakeContext?: TrustedStocktakeContext) {
  assertOnlyKeys(payload, ["companyId", "action", "requestId", "warehouseId", "productId", "quantityDelta", "unitCost", "businessDate", "reason", "batchNumber", "lines", "customValues"]);
  const requestId = field("requestId", () => requiredText(payload.requestId, "请求标识", 120));
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/.test(requestId)) invalid("requestId", "请求标识无效，请重新打开调整表单", "invalid_request_id");
  if (stocktakeContext ? requestId !== `stocktake:${stocktakeContext.stocktakeId}:revision:${stocktakeContext.revision}` : requestId.startsWith("stocktake:")) invalid("requestId", "该请求命名空间仅用于经过审核的盘点差异", "reserved_request_namespace");
  const warehouseId = field("warehouseId", () => positiveInteger(payload.warehouseId, "仓库"));
  const businessDate = field("businessDate", () => requiredText(payload.businessDate, "业务日期", 10));
  if (!isStrictCalendarDate(businessDate) || businessDate > businessToday()) invalid("businessDate", "业务日期无效或晚于北京时间今天", "invalid_business_date");
  const reason = field("reason", () => requiredText(payload.reason, "调整原因", 500));
  if (reason.length < 4) invalid("reason", "调整原因至少 4 个字符", "reason_too_short");
  const source = payload.lines == null ? [{ productId: payload.productId, quantityDelta: payload.quantityDelta, unitCost: payload.unitCost, batchNumber: payload.batchNumber }] : payload.lines;
  if (!Array.isArray(source) || !source.length || source.length > 500) invalid("lines", "库存调整明细必须为 1-500 行", "invalid_adjustment_lines");
  const lineField = (index: number, name: string) => payload.lines == null ? name : `lines.${index}.${name}`;
  const lines: Line[] = source.map((entry, index) => {
    const row = plainObject(entry, `第 ${index + 1} 行调整明细`);
    assertOnlyKeys(row, ["productId", "quantityDelta", "unitCost", "batchNumber", "customValues"]);
    const productId = field(lineField(index, "productId"), () => positiveInteger(row.productId, `第 ${index + 1} 行商品`));
    const raw = typeof row.quantityDelta === "string" ? row.quantityDelta.trim() : String(row.quantityDelta ?? "");
    const negative = raw.startsWith("-");
    const quantity = field(lineField(index, "quantityDelta"), () => adjustmentDecimal(negative ? raw.slice(1) : raw, `第 ${index + 1} 行变动数量`, true, stocktakeContext));
    const unitCost = field(lineField(index, "unitCost"), () => adjustmentDecimal(row.unitCost ?? "0", `第 ${index + 1} 行单位成本`, false, stocktakeContext));
    const batchNumber = field(lineField(index, "batchNumber"), () => optionalText(row.batchNumber, `第 ${index + 1} 行批次号`, 100));
    return { productId, quantityDelta: `${negative ? "-" : ""}${quantity}`, unitCost, batchNumber, customValues: row.customValues };
  });
  if (new Set(lines.map(line => `${line.productId}\u0000${line.batchNumber}`)).size !== lines.length) invalid("lines", "同一商品和批次只能有一行调整，请合并数量", "duplicate_adjustment_line");
  return { requestId, warehouseId, businessDate, reason, lines, customValues: payload.customValues, lineField };
}

/** One company stock lock, one transaction, one durable response per business request. */
export async function postInventoryAdjustment(db: Db, companyId: number, actor: Actor, payload: Row, stocktakeContext?: TrustedStocktakeContext) {
  const input = parseInventoryAdjustment(payload, stocktakeContext);
  const { requestId, warehouseId, businessDate, reason, lines, customValues, lineField } = input;
  const fingerprint = purchaseRequestFingerprint({ companyId, warehouseId, businessDate, reason, lines, customValues, ...(stocktakeContext ? { stocktakeContext } : {}) });
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
    const prior = await tx.prepare("SELECT request_hash,actor_user_id,response_json FROM inventory_adjustment_requests WHERE company_id=? AND request_id=?")
      .bind(companyId, requestId).first<{ request_hash: string; actor_user_id: number; response_json: AdjustmentResult }>();
    if (prior) {
      if (prior.request_hash !== fingerprint || Number(prior.actor_user_id) !== actor.id) invalid("requestId", "这次请求已经成功过账，但提交内容或操作人发生变化；请刷新库存后新建调整", "idempotency_conflict", 409);
      return { ...prior.response_json, replayed: true };
    }
    if (stocktakeContext) {
      const source = await tx.prepare("SELECT id FROM inventory_stocktakes WHERE id=? AND company_id=? AND warehouse_id=? AND revision=? AND status='draft' AND snapshot_date<=?::date FOR UPDATE")
        .bind(stocktakeContext.stocktakeId, companyId, warehouseId, stocktakeContext.revision, businessDate).first<{ id: number }>();
      if (!source) invalid("requestId", "盘点来源、仓库、版本或日期不匹配", "stocktake_context_invalid", 409);
      const differences = await tx.prepare(`SELECT product_id,batch_number,(counted_quantity-book_quantity)::text AS quantity_delta,
        (CASE WHEN counted_quantity>book_quantity AND book_quantity<=0 THEN unit_cost ELSE average_cost END)::text AS unit_cost
        FROM inventory_stocktake_lines WHERE company_id=? AND stocktake_id=? AND counted_quantity<>book_quantity`).bind(companyId, source.id).all<{ product_id: number; batch_number: string; quantity_delta: string; unit_cost: string | null }>();
      if (differences.results.length !== lines.length) invalid("lines", "必须完整过账本盘点单的实际差异", "stocktake_context_invalid", 409);
      for (const line of lines) {
        const match = differences.results.find(d => d.product_id === line.productId && d.batch_number === line.batchNumber);
        const equal = match && match.unit_cost != null ? await tx.prepare("SELECT ?::numeric=?::numeric AND ?::numeric=?::numeric AS ok").bind(match.quantity_delta, line.quantityDelta, match.unit_cost, line.unitCost).first<{ ok: boolean }>() : null;
        if (!equal?.ok) invalid("lines", "调整数量或成本不等于盘点实际差异", "stocktake_context_invalid", 409);
      }
    }
    const warehouse = await tx.prepare("SELECT id,code,name,batch_managed,allow_negative_stock FROM warehouses WHERE id=? AND company_id=? AND status='active' FOR UPDATE")
      .bind(warehouseId, companyId).first<Row>();
    if (!warehouse) invalid("warehouseId", "仓库不存在、已归档或不属于当前公司", "warehouse_invalid", 409);
    const batchManaged = Number(warehouse.batch_managed) === 1, allowNegative = Number(warehouse.allow_negative_stock) === 1;
    const documentCustomValues = await protectDefinedCustomValues(tx, companyId, "inventory_document", customValues);
    const documentNumber = `ADJ-${businessDate.replaceAll("-", "")}-${randomUUID().slice(0, 12).toUpperCase()}`;
    const document = await tx.prepare(`INSERT INTO inventory_documents
      (company_id,document_number,document_type,business_date,warehouse_id,status,reason,created_by_user_id,approved_by_user_id,approved_at,custom_values,reference_entity_type,reference_entity_id)
      VALUES (?,?,'adjustment',?,?,'posted',?,?,?,CURRENT_TIMESTAMP,?::jsonb,?,?) RETURNING id,revision,created_at`)
      .bind(companyId, documentNumber, businessDate, warehouseId, reason, actor.id, actor.id, documentCustomValues, stocktakeContext ? "inventory_stocktake" : null, stocktakeContext ? String(stocktakeContext.stocktakeId) : null).first<{ id: number; revision: number; created_at: string }>();
    if (!document) throw new Error("库存调整单创建失败");
    const balances: Balance[] = [], warnings: AdjustmentResult["warnings"] = [], auditLines: Row[] = [];
    for (const [index, line] of lines.entries()) {
      if (batchManaged && !line.batchNumber) invalid(lineField(index, "batchNumber"), `第 ${index + 1} 行必须填写批次号`, "batch_required");
      if (!batchManaged && line.batchNumber) invalid(lineField(index, "batchNumber"), `第 ${index + 1} 行仓库未启用批次管理，不能指定批次`, "batch_not_enabled");
      const product = await tx.prepare("SELECT id,code,name FROM products WHERE id=? AND company_id=? AND status='active' FOR SHARE")
        .bind(line.productId, companyId).first<Row>();
      if (!product) invalid(lineField(index, "productId"), `第 ${index + 1} 行商品不存在、已归档或不属于当前公司`, "product_invalid", 409);
      const last = await tx.prepare("SELECT MAX(business_date)::text AS day FROM inventory_movements WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=?")
        .bind(companyId, warehouseId, line.productId, line.batchNumber).first<{ day: string | null }>();
      if (last?.day && businessDate < last.day) invalid("businessDate", `商品 ${String(product.code)} 此批次已有 ${last.day} 的库存流水，不能倒序调整移动平均成本`, "inventory_backdate", 409);
      const existing = await tx.prepare("SELECT id,quantity_on_hand::text AS quantity,quantity_reserved::text AS reserved,average_cost::text AS cost FROM inventory_balances WHERE company_id=? AND warehouse_id=? AND product_id=? AND batch_number=? FOR UPDATE")
        .bind(companyId, warehouseId, line.productId, line.batchNumber).first<{ id: number; quantity: string; reserved: string; cost: string }>();
      const outgoing = line.quantityDelta.startsWith("-");
      if (outgoing && !existing) invalid(lineField(index, "quantityDelta"), "该商品批次没有库存成本记录，不能凭空负数出库；请先核对期初库存", "inventory_cost_basis_missing", 409);
      const cost = outgoing ? existing!.cost : line.unitCost;
      const check = await tx.prepare(`SELECT next_quantity::text AS next_quantity,next_quantity<0 AS negative,
        reserved>0 AND next_quantity<reserved AS reserved_violation,ABS(next_quantity)<100000000000000 AS bounded
        FROM (SELECT ?::numeric+?::numeric AS next_quantity,?::numeric AS reserved) s`)
        .bind(existing?.quantity ?? "0", line.quantityDelta, existing?.reserved ?? "0").first<{ next_quantity: string; negative: boolean; reserved_violation: boolean; bounded: boolean }>();
      if (!check?.bounded) invalid(lineField(index, "quantityDelta"), "调整后库存数量超出数据库精度范围", "inventory_quantity_range", 409);
      if (outgoing && check.reserved_violation) invalid(lineField(index, "quantityDelta"), `商品 ${String(product.code)} 扣减后将占用已预留库存；允许负库存也不能覆盖预占`, "inventory_reserved_stock", 409);
      if (check.negative && !allowNegative) invalid(lineField(index, "quantityDelta"), `商品 ${String(product.code)} 调整后将产生负库存，当前仓库未允许负库存`, "negative_stock_forbidden", 409);
      const lineCustomValues = await protectDefinedCustomValues(tx, companyId, "inventory_document_line", line.customValues);
      const documentLine = await tx.prepare(`INSERT INTO inventory_document_lines(company_id,document_id,product_id,line_number,quantity,unit_cost,batch_number,custom_values)
        VALUES (?,?,?,?,ABS(?::numeric),?::numeric,?,?::jsonb) RETURNING id`)
        .bind(companyId, document.id, line.productId, index + 1, line.quantityDelta, cost, line.batchNumber, lineCustomValues).first<{ id: number }>();
      if (!documentLine) throw new Error("库存调整明细创建失败");
      await tx.prepare(`INSERT INTO inventory_movements(company_id,document_id,document_line_id,warehouse_id,product_id,movement_type,business_date,quantity_delta,unit_cost,batch_number,created_by_user_id)
        VALUES (?,?,?,?,?,'adjustment',?,?::numeric,?::numeric,?,?)`)
        .bind(companyId, document.id, documentLine.id, warehouseId, line.productId, businessDate, line.quantityDelta, cost, line.batchNumber, actor.id).run();
      const balance = await tx.prepare(`INSERT INTO inventory_balances(company_id,warehouse_id,product_id,batch_number,quantity_on_hand,quantity_reserved,average_cost)
        VALUES (?,?,?,?,?::numeric,0,?::numeric) ON CONFLICT(company_id,warehouse_id,product_id,batch_number) DO UPDATE SET
        average_cost=CASE WHEN EXCLUDED.quantity_on_hand>0 THEN CASE WHEN inventory_balances.quantity_on_hand>0 THEN
          (inventory_balances.quantity_on_hand*inventory_balances.average_cost+EXCLUDED.quantity_on_hand*EXCLUDED.average_cost)/(inventory_balances.quantity_on_hand+EXCLUDED.quantity_on_hand)
          ELSE EXCLUDED.average_cost END ELSE inventory_balances.average_cost END,
        quantity_on_hand=inventory_balances.quantity_on_hand+EXCLUDED.quantity_on_hand,revision=inventory_balances.revision+1,updated_at=CURRENT_TIMESTAMP
        RETURNING id,product_id,batch_number,quantity_on_hand::text AS quantity_on_hand,quantity_reserved::text AS quantity_reserved,
          (quantity_on_hand-quantity_reserved)::text AS available_quantity,average_cost::text AS average_cost,revision`)
        .bind(companyId, warehouseId, line.productId, line.batchNumber, line.quantityDelta, cost).first<Row>();
      if (!balance) throw new Error("库存余额更新失败");
      balances.push({ id: Number(balance.id), productId: Number(balance.product_id), batchNumber: String(balance.batch_number), quantityOnHand: String(balance.quantity_on_hand), quantityReserved: String(balance.quantity_reserved), availableQuantity: String(balance.available_quantity), averageCost: String(balance.average_cost), revision: Number(balance.revision) });
      if (check.negative) warnings.push({ code: "negative_stock", productId: line.productId, batchNumber: line.batchNumber, quantityOnHand: String(balance.quantity_on_hand), message: "该仓库明确允许负库存，本次未占用预留数量；请及时核对补录入库，历史出库成本不会自动重算" });
      auditLines.push({ productId: line.productId, batchNumber: line.batchNumber, quantityDelta: line.quantityDelta, unitCost: cost, costSource: outgoing ? "moving_average" : "entered_receipt_cost" });
    }
    const result: AdjustmentResult = { document: { id: Number(document.id), documentNumber, documentType: "adjustment", businessDate, warehouseId, status: "posted", revision: Number(document.revision), createdAt: String(document.created_at) }, balances, warnings };
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,'post','inventory_document',?,?)")
      .bind(companyId, actor.id, actor.displayName, String(document.id), safeAuditJson({ documentNumber, documentType: "adjustment", warehouseId, businessDate, reason, requestId, lines: auditLines, warnings })).run();
    await tx.prepare("INSERT INTO inventory_adjustment_requests(company_id,request_id,request_hash,document_id,actor_user_id,response_json) VALUES (?,?,?,?,?,?::jsonb)")
      .bind(companyId, requestId, fingerprint, document.id, actor.id, JSON.stringify(result)).run();
    return { ...result, replayed: false };
  });
}
