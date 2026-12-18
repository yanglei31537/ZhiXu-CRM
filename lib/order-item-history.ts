import type { PostgresDatabase } from "../db/postgres-compat";

type Row = Record<string, unknown>;
type Db = Pick<PostgresDatabase, "prepare">;
export type OrderItemHistorySnapshot = Record<string, string | number | null>;
export type OrderItemHistoryChange = { key: string; lineNumber: number | null; sourceRowNumber: number | null; sourceDocumentId: string; kind: "changed" | "added" | "removed"; before: OrderItemHistorySnapshot | null; after: OrderItemHistorySnapshot | null; changedFields: string[] };
export class OrderHistoryError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code: string, status = 409) { super(message); this.code = code; this.status = status; }
}
const HEAD_FIELDS = ["customerGroupId", "customerId", "orgUnitId", "customerOrderNumber", "orderDate", "amountExcludingTax", "taxAmount", "amountIncludingTax", "taxRate", "status", "invoiceStatus", "paymentStatus"];
const ITEM_DECIMALS = ["quantity", "unitPrice", "amountExcludingTax", "taxAmount", "amountIncludingTax", "taxRate"];
const ITEM_IDS = ["id", "productId", "lineNumber", "sourceRowNumber"];
const ITEM_TEXT = ["productCode", "productName", "specification", "unit", "sourceDocumentId"];
const ITEM_FIELDS = [...ITEM_IDS, ...ITEM_TEXT, ...ITEM_DECIMALS];
const MAX_ITEMS = 5000;
export const MAX_ORDER_HISTORY_BYTES = 32 * 1024 * 1024;
const isObject = (value: unknown): value is Row => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const unavailable = () => new OrderHistoryError("该条历史没有完整、可读取的前后商品快照，无法显示明细差异", "history_snapshot_unavailable");
const ambiguous = () => new OrderHistoryError("该条历史商品标识重复或不足，不能确定前后行对应关系，请核对原始记录", "history_snapshot_ambiguous");
const tooLarge = () => new OrderHistoryError("该条历史超出单次安全读取范围；原始历史仍完整保留，请联系管理员核对", "history_snapshot_too_large", 413);

function positiveId(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  if ((typeof value !== "number" && typeof value !== "string") || !/^\d+$/.test(String(value))) throw ambiguous();
  const number = Number(value); if (!Number.isSafeInteger(number) || number <= 0) throw ambiguous(); return number;
}
/** Canonical exponent form compares decimals without converting text to binary floating point. */
export function historyDecimalKey(value: unknown): string {
  if ((typeof value !== "number" && typeof value !== "string") || typeof value === "number" && !Number.isFinite(value)) throw unavailable();
  const text = String(value).trim();
  if (text.length > 80) throw unavailable();
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d{1,2}))?$/i.exec(text);
  if (!match) throw unavailable();
  let digits = `${match[2]}${match[3] ?? ""}`.replace(/^0+/, "");
  if (!digits) return "0";
  let exponent = Number(match[4] ?? 0) - (match[3]?.length ?? 0);
  while (digits.endsWith("0")) { digits = digits.slice(0, -1); exponent++; }
  return `${match[1] === "-" ? "-" : ""}${digits}e${exponent}`;
}
function safeItem(raw: unknown): OrderItemHistorySnapshot {
  if (!isObject(raw)) throw unavailable();
  const item: OrderItemHistorySnapshot = {};
  for (const field of ITEM_IDS) item[field] = positiveId(raw[field]);
  // Older snapshots used sourceRow in the API but sourceRowNumber in correction audits.
  if (item.sourceRowNumber === null && raw.sourceRow !== undefined) item.sourceRowNumber = positiveId(raw.sourceRow);
  for (const field of ITEM_TEXT) {
    const value = raw[field];
    if (value !== undefined && value !== null && typeof value !== "string" && typeof value !== "number") throw unavailable();
    const text = value == null ? "" : String(value); if (text.length > 4000) throw unavailable(); item[field] = text;
  }
  for (const field of ITEM_DECIMALS) {
    const value = raw[field];
    if (value === undefined || value === null || value === "") { item[field] = null; continue; }
    historyDecimalKey(value); item[field] = String(value).trim();
  }
  if (item.id === null && item.lineNumber === null) throw ambiguous();
  return item;
}
function compared(item: OrderItemHistorySnapshot, field: string): unknown {
  const value = item[field]; return ITEM_DECIMALS.includes(field) && value !== null ? historyDecimalKey(value) : value;
}
export function diffOrderItemSnapshots(beforeRaw: unknown, afterRaw: unknown): OrderItemHistoryChange[] {
  if (!Array.isArray(beforeRaw) || !Array.isArray(afterRaw)) throw unavailable();
  if (beforeRaw.length > MAX_ITEMS || afterRaw.length > MAX_ITEMS) throw tooLarge();
  const before = beforeRaw.map(safeItem), after = afterRaw.map(safeItem);
  const index = (items: OrderItemHistorySnapshot[]) => {
    const ids = new Map<number, number>(), lines = new Map<number, number[]>();
    items.forEach((item, position) => {
      if (item.id !== null) { const id = Number(item.id); if (ids.has(id)) throw ambiguous(); ids.set(id, position); }
      if (item.lineNumber !== null) { const line = Number(item.lineNumber); lines.set(line, [...(lines.get(line) ?? []), position]); }
    }); return { ids, lines };
  };
  const oldIndex = index(before), newIndex = index(after), matched = new Set<number>();
  const changes: OrderItemHistoryChange[] = [];
  const append = (oldItem: OrderItemHistorySnapshot | null, newItem: OrderItemHistorySnapshot | null) => {
    const shown = newItem ?? oldItem!;
    const fields = ITEM_FIELDS.filter(field => field !== "id" && (!oldItem || !newItem || compared(oldItem, field) !== compared(newItem, field)));
    if (oldItem && newItem && !fields.length) return;
    const id = newItem?.id ?? oldItem?.id;
    changes.push({ key: id == null ? `line:${shown.lineNumber}` : `item:${id}`, lineNumber: shown.lineNumber as number | null,
      sourceRowNumber: shown.sourceRowNumber as number | null, sourceDocumentId: String(shown.sourceDocumentId ?? ""),
      kind: !oldItem ? "added" : !newItem ? "removed" : "changed", before: oldItem, after: newItem, changedFields: fields });
  };
  before.forEach(oldItem => {
    let nextPosition = oldItem.id == null ? undefined : newIndex.ids.get(Number(oldItem.id));
    if (nextPosition === undefined && oldItem.lineNumber !== null) {
      const line = Number(oldItem.lineNumber), candidates = newIndex.lines.get(line) ?? [];
      const possible = candidates.filter(position => !matched.has(position) && (oldItem.id === null || after[position].id === null)
        && !(oldItem.id === null && after[position].id !== null && oldIndex.ids.has(Number(after[position].id))));
      if (possible.length) {
        if (possible.length !== 1 || oldIndex.lines.get(line)?.length !== 1 || candidates.length !== 1) throw ambiguous();
        nextPosition = possible[0];
      } else if (oldItem.id === null && (oldIndex.lines.get(line)?.length ?? 0) > 1) throw ambiguous();
    }
    if (nextPosition !== undefined) { if (matched.has(nextPosition)) throw ambiguous(); matched.add(nextPosition); append(oldItem, after[nextPosition]); }
    else append(oldItem, null);
  });
  after.forEach((item, position) => {
    if (matched.has(position)) return;
    if (item.id === null && (newIndex.lines.get(Number(item.lineNumber))?.length ?? 0) > 1) throw ambiguous();
    append(null, item);
  });
  return changes.sort((left, right) => (left.lineNumber ?? Number.MAX_SAFE_INTEGER) - (right.lineNumber ?? Number.MAX_SAFE_INTEGER) || left.key.localeCompare(right.key));
}

function safeHead(value: unknown) {
  if (!isObject(value)) return {};
  return Object.fromEntries(HEAD_FIELDS.filter(key => value[key] === null || ["string", "number", "boolean"].includes(typeof value[key])).map(key => [key, value[key]]));
}
export function compactOrderAuditDetail(value: unknown): Row {
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { value = null; } }
  if (!isObject(value)) return { itemChangesAvailable: false, detailUnavailableReason: "invalid_history_json" };
  const detail: Row = { reason: typeof value.reason === "string" ? value.reason.slice(0, 2000) : "", before: safeHead(value.before), after: safeHead(value.after),
    changedFields: Array.isArray(value.changedFields) ? value.changedFields.filter(field => typeof field === "string" && [...HEAD_FIELDS, "items"].includes(field)).slice(0, 64) : [],
    itemChangesAvailable: value.itemChangesAvailable === true };
  for (const key of ["previousRevision", "nextRevision", "beforeItemCount", "afterItemCount"]) {
    const number = Number(value[key]); detail[key] = value[key] == null || !Number.isSafeInteger(number) || number < 0 ? null : number;
  }
  if (typeof value.requiresInvoiceReconciliation === "boolean") detail.requiresInvoiceReconciliation = value.requiresInvoiceReconciliation;
  if (typeof value.reconciliationTaskId === "string") detail.reconciliationTaskId = value.reconciliationTaskId.slice(0, 100);
  if (value.detailUnavailableReason === "invalid_history_json") detail.detailUnavailableReason = "invalid_history_json";
  return detail;
}

const headSql = (key: string) => `(SELECT COALESCE(jsonb_object_agg(key,CASE WHEN jsonb_typeof(value)='string' THEN to_jsonb(LEFT(value#>>'{}',4000)) ELSE value END),'{}'::jsonb)
  FROM jsonb_each(CASE WHEN jsonb_typeof(payload->'${key}')='object' THEN payload->'${key}' ELSE '{}'::jsonb END)
  WHERE key IN (${HEAD_FIELDS.map(field => `'${field}'`).join(",")}) AND jsonb_typeof(value) IN ('string','number','boolean','null')
  AND (jsonb_typeof(value)<>'number' OR length(value::text)<=80))`;
const changedFieldsSql = `(SELECT COALESCE(jsonb_agg(field ORDER BY ordinal),'[]'::jsonb) FROM (
  SELECT field,ordinal FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload->'changedFields')='array' THEN payload->'changedFields' ELSE '[]'::jsonb END)
  WITH ORDINALITY AS fields(field,ordinal) WHERE jsonb_typeof(field)='string' AND field#>>'{}' IN (${[...HEAD_FIELDS, "items"].map(field => `'${field}'`).join(",")}) LIMIT 64) allowed_fields)`;
const revisionSql = (key: string) => `CASE WHEN jsonb_typeof(payload->'${key}') IN ('number','string') AND length(payload->>'${key}')<=20 THEN payload->'${key}' ELSE NULL END`;
const DETAIL_PROJECTION = `CASE WHEN jsonb_typeof(payload)='object' THEN jsonb_build_object(
  'reason',LEFT(payload->>'reason',2000),'changedFields',${changedFieldsSql},'before',${headSql("before")},'after',${headSql("after")},
  'previousRevision',${revisionSql("previousRevision")},'nextRevision',${revisionSql("nextRevision")},
  'requiresInvoiceReconciliation',CASE WHEN jsonb_typeof(payload->'requiresInvoiceReconciliation')='boolean' THEN payload->'requiresInvoiceReconciliation' ELSE NULL END,
  'reconciliationTaskId',CASE WHEN jsonb_typeof(payload->'reconciliationTaskId')='string' THEN LEFT(payload->>'reconciliationTaskId',100) ELSE NULL END,
  'itemChangesAvailable',(jsonb_typeof(payload->'beforeItems')='array' AND jsonb_typeof(payload->'afterItems')='array'),
  'beforeItemCount',CASE WHEN jsonb_typeof(payload->'beforeItems')='array' THEN jsonb_array_length(payload->'beforeItems') ELSE NULL END,
  'afterItemCount',CASE WHEN jsonb_typeof(payload->'afterItems')='array' THEN jsonb_array_length(payload->'afterItems') ELSE NULL END)
  ELSE jsonb_build_object('itemChangesAvailable',false,'detailUnavailableReason','invalid_history_json') END AS detail_json`;
const versions = new WeakMap<object, Promise<number>>();
async function serverVersion(db: Db) {
  let pending = versions.get(db);
  if (!pending) {
    pending = db.prepare("SELECT current_setting('server_version_num')::integer AS version").first<{ version: number }>().then(row => Number(row?.version ?? 0));
    versions.set(db, pending); pending.catch(() => versions.delete(db));
  }
  return pending;
}
export async function loadOrderAuditSummaries(db: Db, companyId: number, orderId: number, beforeAuditId: number | null): Promise<{ results: Row[] }> {
  const cursor = beforeAuditId === null ? "" : " AND id<?";
  const parameters = beforeAuditId === null ? [companyId, String(orderId)] : [companyId, String(orderId), beforeAuditId];
  if (await serverVersion(db) >= 160000) {
    const rows = await db.prepare(`WITH selected AS MATERIALIZED (
      SELECT id,actor_user_id,actor,action,detail_json,created_at FROM audit_logs
      WHERE company_id=? AND entity_type='order' AND entity_id=?${cursor} ORDER BY id DESC LIMIT 51), parsed AS MATERIALIZED (
      SELECT id,actor_user_id,actor,action,created_at,CASE WHEN octet_length(detail_json)<=${MAX_ORDER_HISTORY_BYTES} THEN
        CASE WHEN pg_input_is_valid(detail_json,'jsonb') THEN detail_json::jsonb ELSE NULL END ELSE NULL END AS payload FROM selected)
      SELECT id,actor_user_id,actor,action,created_at,${DETAIL_PROJECTION} FROM parsed ORDER BY id DESC`).bind(...parameters).all<Row>();
    return { results: rows.results.map(row => ({ ...row, detail_json: compactOrderAuditDetail(row.detail_json) })) };
  }
  // PG14/15 have no safe JSON validator. Cast each history row separately so one
  // malformed legacy text cannot abort the other summaries. No shared transaction.
  const { results } = await db.prepare(`SELECT id,actor_user_id,actor,action,created_at FROM audit_logs
    WHERE company_id=? AND entity_type='order' AND entity_id=?${cursor} ORDER BY id DESC LIMIT 51`).bind(...parameters).all<Row>();
  let cursorIndex = 0;
  await Promise.all(Array.from({ length: Math.min(4, results.length) }, async () => {
    while (cursorIndex < Math.min(results.length, 50)) {
      const row = results[cursorIndex++];
      try {
        const summary = await db.prepare(`WITH parsed AS MATERIALIZED (SELECT CASE WHEN octet_length(detail_json)<=${MAX_ORDER_HISTORY_BYTES} THEN detail_json::jsonb ELSE NULL END AS payload FROM audit_logs
          WHERE id=? AND company_id=? AND entity_type='order' AND entity_id=?) SELECT ${DETAIL_PROJECTION} FROM parsed`)
          .bind(Number(row.id), companyId, String(orderId)).first<Row>();
        row.detail_json = compactOrderAuditDetail(summary?.detail_json);
      } catch (error) {
        if ((error as { code?: string }).code !== "22P02") throw error;
        row.detail_json = { itemChangesAvailable: false, detailUnavailableReason: "invalid_history_json" };
      }
    }
  }));
  return { results };
}

export function orderHistoryPage(detail: unknown, params: URLSearchParams) {
  if (typeof detail === "string") { try { detail = JSON.parse(detail); } catch { throw unavailable(); } }
  if (!isObject(detail)) throw unavailable();
  const pageText = params.get("page") ?? "1", sizeText = params.get("pageSize") ?? "20";
  if (!/^[1-9]\d{0,5}$/.test(pageText) || !["20", "50", "100"].includes(sizeText)) throw new OrderHistoryError("历史页码或每页条数无效", "invalid_history_page", 400);
  const page = Number(pageText), pageSize = Number(sizeText), changes = diffOrderItemSnapshots(detail.beforeItems, detail.afterItems);
  if (page > Math.max(1, Math.ceil(changes.length / pageSize))) throw new OrderHistoryError("历史页码超出实际变化行数", "invalid_history_page", 400);
  const revision = (value: unknown) => { const number = Number(value); return Number.isSafeInteger(number) && number > 0 ? number : null; };
  return { previousRevision: revision(detail.previousRevision), nextRevision: revision(detail.nextRevision), total: changes.length, page, pageSize, changes: changes.slice((page - 1) * pageSize, page * pageSize) };
}

export async function loadOrderItemHistory(db: Db, companyId: number, orderId: number, auditId: number, params: URLSearchParams) {
  const row = await db.prepare(`SELECT octet_length(a.detail_json) AS detail_bytes,
    CASE WHEN octet_length(a.detail_json)<=? THEN a.detail_json ELSE NULL END AS detail_json FROM audit_logs a
    JOIN orders o ON o.id=? AND o.company_id=a.company_id
    WHERE a.id=? AND a.company_id=? AND a.entity_type='order' AND a.entity_id=CAST(o.id AS text)`)
    .bind(MAX_ORDER_HISTORY_BYTES, orderId, auditId, companyId).first<Row>();
  if (!row) throw new OrderHistoryError("该订单的修改历史不存在", "order_history_not_found", 404);
  if (Number(row.detail_bytes) > MAX_ORDER_HISTORY_BYTES) throw tooLarge();
  return { auditId, orderId, ...orderHistoryPage(row.detail_json, params) };
}
