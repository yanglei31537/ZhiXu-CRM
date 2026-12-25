import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { maySimulate, type DayFlow, type ScenarioKind } from "./growth-simulator";
import { settlementSignedSql } from "./settlement-return-service";

type Option = { id: number; name: string };
type CashSource = {
  kind: "cash"; customers: (Option & { amount: string })[]; chosen: number | null; bill: number | null;
  days: DayFlow[]; undated: Omit<DayFlow, "day">; pastDue: number; later: number; billCount: number;
};
type Material = { name: string; amount: string | null; date: string | null };
type ProductSource = {
  kind: "order" | "cost"; products: (Option & { unit: string })[]; chosen: number | null;
  stock: { available: string | null; reserved: string | null; cost: string | null };
  sale: { date: string; orderId: number; price: string; vat: string; qty: string | null } | null;
  receipt: { price: string; vat: string; date: string } | null;
  materials: Material[]; version: number | null;
};
export type SimulationSource = (CashSource | ProductSource) & { companyId: number; today: string };
type Query = { companyId: number; kind: ScenarioKind; q: string; targetId: number | null };
const notFound = () => new AuthError("当前公司没有该记录，请重新选择", 404, "simulator_source_not_found");
export function checkSimulatorAccess(permissions: readonly string[], kind: ScenarioKind) {
  if (!maySimulate(permissions, kind)) throw new AuthError("当前角色没有该情景所需的业务权限", 403, "permission_denied");
}

export async function simulatorSource(db: PostgresDatabase, permissions: readonly string[], query: Query): Promise<SimulationSource> {
  checkSimulatorAccess(permissions, query.kind);
  const today = businessToday();
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='15s'").run();
    const source = query.kind === "cash" ? await cashSource(tx, query, today) : await productSource(tx, query, today);
    return { ...source, companyId: query.companyId, today };
  });
}

export async function cashSource(tx: PostgresDatabase, { companyId, targetId, q }: Query, today: string, withMergedCustomers = false): Promise<CashSource> {
  // Match the current confirmed settlement ledger. Group money events and return
  // credits separately before joining. Refund balances have no reliable due date.
  const result = await tx.prepare(`WITH ctx AS (SELECT ?::int company_id,?::date today,?::int target,?::text query),
    paid AS (SELECT p.bill_id,SUM(${settlementSignedSql}) balance FROM settlement_payments p
      JOIN ctx ON ctx.company_id=p.company_id GROUP BY p.bill_id),
    credits AS (SELECT a.bill_id,SUM(a.amount) balance FROM settlement_credit_allocations a
      JOIN ctx ON ctx.company_id=a.company_id GROUP BY a.bill_id),
    current_bills AS (SELECT b.id,b.direction,b.due_date,${withMergedCustomers ? "COALESCE(cm.master_id,o.customer_id)" : "o.customer_id"} AS customer_id,b.amount-COALESCE(p.balance,0)-COALESCE(a.balance,0) balance
      FROM settlement_bills b JOIN ctx ON b.company_id=ctx.company_id
      LEFT JOIN orders o ON o.id=b.order_id AND o.company_id=b.company_id
      ${withMergedCustomers ? "LEFT JOIN customer_merges cm ON cm.company_id=b.company_id AND cm.source_id=o.customer_id AND cm.undone_at IS NULL" : ""}
      LEFT JOIN paid p ON p.bill_id=b.id LEFT JOIN credits a ON a.bill_id=b.id
      WHERE b.status='open'),
    flows AS MATERIALIZED (SELECT b.id,
      CASE WHEN b.balance>0 AND b.direction='receivable' THEN b.customer_id END customer,
      CASE WHEN b.balance<0 OR b.due_date IS NULL THEN -1 ELSE GREATEST(b.due_date-ctx.today,0) END AS day,
      b.balance>0 AND b.due_date<ctx.today overdue,
      CASE WHEN b.direction='receivable' THEN b.balance ELSE -b.balance END amount
      FROM current_bills b CROSS JOIN ctx WHERE b.balance<>0),
    totals AS (SELECT customer,SUM(amount) amount FROM flows WHERE customer IS NOT NULL AND day<=90 GROUP BY customer),
    options AS (SELECT c.id,LEFT(c.name,120) AS name,COALESCE(t.amount,0) amount FROM customers c
      JOIN ctx ON ctx.company_id=c.company_id LEFT JOIN totals t ON t.customer=c.id
      WHERE c.id=ctx.target OR strpos(lower(c.name),lower(ctx.query))>0
      ORDER BY (c.id=ctx.target) DESC,COALESCE(t.amount,0) DESC,c.id LIMIT 40),
    selected AS (SELECT COALESCE(ctx.target,(SELECT id FROM options ORDER BY amount DESC,id LIMIT 1)) id FROM ctx),
    grouped AS (SELECT f.day,SUM(GREATEST(f.amount,0)) incoming,SUM(GREATEST(-f.amount,0)) outgoing,
      COALESCE(SUM(f.amount) FILTER(WHERE f.customer=s.id),0) chosen
      ${withMergedCustomers ? `,COALESCE(SUM(f.amount) FILTER(WHERE f.overdue AND f.amount>0),0) late_in,
        COALESCE(SUM(f.amount) FILTER(WHERE f.overdue AND f.customer=s.id),0) late_customer` : ""}
      FROM flows f CROSS JOIN selected s WHERE f.day<=90 GROUP BY f.day)
    SELECT (SELECT id FROM selected) chosen,
      (SELECT jsonb_agg(jsonb_build_object('id',id,'name',name,'amount',amount::text) ORDER BY amount DESC,id) FROM options) customers,
      (SELECT jsonb_agg(jsonb_build_object('day',day,'incoming',incoming::text,'outgoing',outgoing::text,'selected',chosen::text
        ${withMergedCustomers ? ",'overdue',late_in::text,'overdueSelected',late_customer::text" : ""}) ORDER BY day) FROM grouped) days,
      (SELECT f.id FROM flows f CROSS JOIN selected s WHERE f.customer=s.id AND f.day<=90 ORDER BY f.amount DESC,f.id LIMIT 1) bill,
      COUNT(*) FILTER(WHERE day>90)::int later,COUNT(*) FILTER(WHERE overdue)::int AS "pastDue",
      COUNT(*) FILTER(WHERE day<=90)::int AS "billCount" FROM flows`)
    .bind(companyId, today, targetId, q).first<Omit<CashSource,"kind"|"undated">>();
  if (!result) throw new Error("账期汇总失败");
  const customers = result.customers ?? [], days = result.days ?? [];
  if (targetId && !customers.some(c => c.id === targetId)) throw notFound();
  const unknown = days.find(d => d.day === -1);
  return { ...result, kind: "cash", customers, days: days.filter(d => d.day >= 0),
    undated: { incoming: unknown?.incoming ?? "0", outgoing: unknown?.outgoing ?? "0", selected: unknown?.selected ?? "0" } };
}

async function productSource(tx: PostgresDatabase, { companyId, targetId, q, kind }: Query, today: string): Promise<ProductSource> {
  const products = (await tx.prepare(`SELECT p.id,LEFT(p.code || ' · ' || p.name,150) AS name,COALESCE(p.unit,'') AS unit
    FROM products p WHERE p.company_id=? AND p.status='active' AND (p.id=? OR strpos(lower(p.name || ' ' || p.code),lower(?))>0)
    ORDER BY (p.id=?) DESC,(? AND EXISTS(SELECT 1 FROM production_boms b WHERE b.company_id=p.company_id AND b.product_id=p.id AND b.status='active')) DESC,
    EXISTS(SELECT 1 FROM inventory_balances i WHERE i.company_id=p.company_id AND i.product_id=p.id) DESC,p.code,p.id LIMIT 40`)
    .bind(companyId, targetId, q, targetId, kind === "cost").all<ProductSource["products"][number]>()).results;
  if (targetId && !products.some(p => p.id === targetId)) throw notFound();
  const product = products.find(p => p.id === targetId) ?? products[0];
  const source: ProductSource = { kind: kind === "cost" ? "cost" : "order", products, chosen: product?.id ?? null,
    stock: { available: null, reserved: null, cost: null }, sale: null, receipt: null, materials: [], version: null };
  if (!product) return source;
  const stock = await tx.prepare(`WITH eligible AS (
      SELECT GREATEST(b.quantity_on_hand-b.quantity_reserved,0) free,b.quantity_reserved reserved,b.average_cost cost
      FROM inventory_balances b JOIN warehouses w ON w.id=b.warehouse_id AND w.company_id=b.company_id
      WHERE b.company_id=? AND b.product_id=? AND w.status='active' AND w.warehouse_type IN ('shipping','general') AND w.shipping_warehouse=1)
    SELECT SUM(free)::text available,SUM(reserved)::text reserved,
      CASE WHEN EVERY(free=0 OR cost>0) THEN ROUND(SUM(free*cost)/NULLIF(SUM(free),0),6)::text END cost FROM eligible`)
    .bind(companyId, product.id).first<ProductSource["stock"]>();
  if (stock) source.stock = stock;
  if (!product.unit.trim()) return source;
  source.sale = await tx.prepare(`SELECT o.id AS "orderId",o.order_date::text AS date,i.unit_price::text AS price,
      ROUND(i.tax_rate*100,4)::text AS vat,SUM(i.quantity) FILTER(WHERE o.order_date>=?::date-89) OVER()::text AS qty
    FROM order_items i JOIN orders o ON o.id=i.order_id AND o.company_id=i.company_id
    WHERE i.company_id=? AND i.product_id=? AND i.unit=? AND o.status IN ('stored','completed')
      AND o.migration_mode='live' AND o.order_date<=?::date
    ORDER BY o.order_date DESC,o.id DESC,i.id DESC LIMIT 1`)
    .bind(today, companyId, product.id, product.unit, today).first<NonNullable<ProductSource["sale"]>>();
  const receiptSql = `SELECT r.business_date::text AS date,l.unit_price AS price,ROUND(l.tax_rate*100,4)::text AS vat
    FROM purchase_receipt_lines l JOIN purchase_receipts r ON r.id=l.receipt_id AND r.company_id=l.company_id
    JOIN purchase_order_lines a ON a.id=l.purchase_order_line_id AND a.company_id=l.company_id AND a.product_id=l.product_id
    WHERE r.business_date<=?::date AND l.company_id=? AND l.product_id=PRODUCT_ID AND a.unit=UNIT_NAME
    ORDER BY r.business_date DESC,r.id DESC,l.id DESC LIMIT 1`;
  source.receipt = await tx.prepare(`SELECT date,price::text,vat FROM (${receiptSql.replace("PRODUCT_ID", "?").replace("UNIT_NAME", "?")}) price_row`)
    .bind(today, companyId, product.id, product.unit).first<NonNullable<ProductSource["receipt"]>>();
  if (kind === "cost") {
    const lines = await tx.prepare(`SELECT b.version,LEFT(m.product_name,120) AS name,
        ROUND(m.quantity*price_row.price/b.output_quantity,6)::text amount,price_row.date
      FROM production_boms b JOIN production_bom_lines m ON m.bom_id=b.id AND m.company_id=b.company_id
      LEFT JOIN LATERAL (${receiptSql.replace("PRODUCT_ID","m.product_id").replace("UNIT_NAME","m.unit")}) price_row ON true
      WHERE b.company_id=? AND b.product_id=? AND b.status='active' AND b.unit=? ORDER BY m.line_number LIMIT 100`)
      .bind(today, companyId, companyId, product.id, product.unit).all<Material & { version: number }>();
    source.version = lines.results[0]?.version ?? null;
    source.materials = lines.results.map(({ name, amount, date }) => ({ name, amount, date }));
  }
  return source;
}
