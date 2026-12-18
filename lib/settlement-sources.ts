import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { settlementCreditSql } from "./settlement-return-service";

export type SettlementSourceType = "sales_order" | "purchase_receipt";
export type SettlementSourceOption = {
  id: number; sourceType: SettlementSourceType; sourceNumber: string; partyName: string; businessDate: string;
  amount: string; creditAmount: string; confirmedAmount: string; availableAmount: string;
  legacyPaymentStatus: string; openingMigrationRequired: boolean; sourceRevision: number | null;
};
export type SettlementSourcesQuery = { companyId: number; sourceType: SettlementSourceType; customerId: number | null; id: number | null; q: string; page: number; pageSize: number };
export type SettlementSourcesResult = { companyId: number; sources: SettlementSourceOption[]; total: number; page: number; pageSize: number; filters: { sourceType: SettlementSourceType; customerId: number | null; q: string } } | { companyId: number; source: SettlementSourceOption };
function invalid(message: string): never { throw new AuthError(message, 400, "settlement_sources_query_invalid"); }
function positive(value: string | null, label: string, max = 2_147_483_647) {
  if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) invalid(`${label}必须是有效的正整数`);
  return Number(value);
}
export function parseSettlementSourcesQuery(params: URLSearchParams): SettlementSourcesQuery {
  const allowed = new Set(["companyId", "sourceType", "customerId", "id", "q", "page", "pageSize"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) invalid("来源查询包含未知或重复参数");
  const companyId = positive(params.get("companyId"), "公司"), sourceType = params.get("sourceType");
  if (sourceType !== "sales_order" && sourceType !== "purchase_receipt") invalid("必须选择销售订单或采购收货来源");
  const customerId = params.has("customerId") ? positive(params.get("customerId"), "客户") : null;
  if (customerId && sourceType !== "sales_order") invalid("客户筛选仅适用于销售订单");
  const id = params.has("id") ? positive(params.get("id"), "来源单据") : null;
  if (id && ["q", "page", "pageSize"].some(key => params.has(key))) invalid("精确来源查询不能混用搜索或分页参数");
  const raw = params.get("q") ?? "";
  if (raw.length > 120 || /[\u0000-\u001f\u007f]/.test(raw)) invalid("搜索词过长或包含无效字符");
  return { companyId, sourceType, customerId, id, q: raw.trim(), page: params.has("page") ? positive(params.get("page"), "页码", 1_000_000) : 1,
    pageSize: params.has("pageSize") ? positive(params.get("pageSize"), "每页条数", 100) : 20 };
}
export function settlementSourceLike(value: string) { return `%${value.replace(/[\\%_]/g, "\\$&")}%`; }
type Row = Record<string, unknown>;
function mapSource(row: Row): SettlementSourceOption {
  return { id: Number(row.id), sourceType: row.source_type as SettlementSourceType, sourceNumber: String(row.source_number), partyName: String(row.party_name),
    businessDate: String(row.business_date), amount: String(row.amount), creditAmount: String(row.credit_amount), confirmedAmount: String(row.confirmed_amount),
    availableAmount: String(row.available_amount), legacyPaymentStatus: String(row.legacy_payment_status), openingMigrationRequired: Boolean(row.opening_migration_required),
    sourceRevision: row.source_revision == null ? null : Number(row.source_revision) };
}

/** Reads the same source/credit facts used by create_bill. Choosing a source never reserves or confirms an amount. */
export async function getSettlementSources(db: PostgresDatabase, query: SettlementSourcesQuery, permissions: readonly string[]): Promise<SettlementSourcesResult> {
  if (!permissions.includes("finance.read")) throw new AuthError("没有查看往来来源的权限", 403, "permission_denied");
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='30s'").run();
    const sales = query.sourceType === "sales_order", ref = sales ? "order_id" : "purchase_receipt_id";
    const source = sales
      ? `SELECT o.id,o.company_id,o.order_number AS source_number,c.name AS party_name,o.order_date::text AS business_date,
          o.amount_including_tax AS amount,o.payment_status AS legacy_payment_status,o.revision AS source_revision
          FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
          WHERE o.company_id=? AND (?=0 OR o.customer_id=?) AND o.migration_mode='live' AND o.status IN ('stored','completed') AND o.amount_including_tax>0`
      : `SELECT r.id,r.company_id,d.document_number AS source_number,s.name AS party_name,r.business_date::text AS business_date,
          NULL::numeric AS amount,'' AS legacy_payment_status,NULL::integer AS source_revision
          FROM purchase_receipts r JOIN purchase_orders o ON o.id=r.purchase_order_id AND o.company_id=r.company_id
          JOIN suppliers s ON s.id=o.supplier_id AND s.company_id=o.company_id
          JOIN inventory_documents d ON d.id=r.inventory_document_id AND d.company_id=r.company_id
          WHERE r.company_id=? AND d.status='posted'
          AND EXISTS(SELECT 1 FROM purchase_receipt_lines l WHERE l.receipt_id=r.id AND l.company_id=r.company_id AND l.amount_including_tax>0)`;
    const values = sales ? [query.companyId, query.customerId ?? 0, query.customerId ?? 0] : [query.companyId];
    const where = `(?=0 OR src.id=?) AND (?='' OR src.source_number ILIKE ? ESCAPE E'\\\\' OR src.party_name ILIKE ? ESCAPE E'\\\\')`;
    const filterValues = [query.id ?? 0, query.id ?? 0, query.q, settlementSourceLike(query.q), settlementSourceLike(query.q)];
    const total = await tx.prepare(`WITH src AS (${source}) SELECT COUNT(*)::integer AS total FROM src WHERE ${where}`).bind(...values, ...filterValues).first<{ total: number }>();
    const net = `(b.amount-${settlementCreditSql})`;
    // Receipt amount checks guarantee nonnegative lines. EXISTS above excludes free receipts
    // without aggregating every historical receipt just to count/select one page.
    const amount = sales ? "selected.amount" : "source_totals.amount";
    const sourceTotals = sales ? "" : `JOIN LATERAL (SELECT SUM(l.amount_including_tax) AS amount
      FROM purchase_receipt_lines l WHERE l.receipt_id=selected.id AND l.company_id=selected.company_id) source_totals ON true`;
    const rows = await tx.prepare(`WITH src AS (${source}), selected AS MATERIALIZED (
      SELECT * FROM src WHERE ${where} ORDER BY business_date DESC,id DESC LIMIT ? OFFSET ?)
      SELECT selected.*,?::text AS source_type,${amount}::text AS amount,credits.amount::text AS credit_amount,
        confirmed.amount::text AS confirmed_amount,(${amount}-credits.amount-confirmed.amount)::text AS available_amount,
        (${sales ? "selected.legacy_payment_status IN ('paid','partial')" : "false"} AND NOT EXISTS(SELECT 1 FROM settlement_bills b WHERE b.company_id=selected.company_id AND b.${ref}=selected.id)) AS opening_migration_required
      FROM selected ${sourceTotals}
      JOIN LATERAL (SELECT COALESCE(SUM(c.amount),0) AS amount FROM settlement_return_credits c WHERE c.company_id=selected.company_id AND c.${ref}=selected.id) credits ON true
      JOIN LATERAL (SELECT COALESCE(SUM(${net}),0) AS amount FROM settlement_bills b WHERE b.company_id=selected.company_id AND b.${ref}=selected.id AND b.status='open') confirmed ON true
      ORDER BY selected.business_date DESC,selected.id DESC`).bind(...values, ...filterValues, query.id ? 1 : query.pageSize, query.id ? 0 : (query.page - 1) * query.pageSize, query.sourceType).all<Row>();
    const sources = rows.results.map(mapSource);
    if (query.id) {
      if (!sources[0]) throw new AuthError("来源单据不存在、不属于当前公司或不能确认账单", 404, "settlement_source_not_found");
      return { companyId: query.companyId, source: sources[0] };
    }
    return { companyId: query.companyId, sources, total: Number(total?.total ?? 0), page: query.page, pageSize: query.pageSize,
      filters: { sourceType: query.sourceType, customerId: query.customerId, q: query.q } };
  });
}
