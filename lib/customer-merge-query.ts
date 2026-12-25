import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { optionalText, positiveInteger } from "./enterprise-api-security";
import { settlementCreditSql, settlementPaidSql } from "./settlement-return-service";
import type { MergeCustomer, MergeHistory, MergeImpact, MergeOption, MergePage } from "./customer-merge";

export function mergeId(value: unknown, name: string) {
  if (!["number", "string"].includes(typeof value) || !/^[1-9]\d{0,9}$/.test(String(value)) || Number(value) > 2147483647)
    throw new AuthError(`${name}无效`, 400, "merge_invalid_id");
  return positiveInteger(value, name);
}

const option = (alias: "a" | "b") => `jsonb_build_object('id',${alias}.id,'code',${alias}.code,
  'name',${alias}.name,'groupName',${alias}.group_name,'hasTax',${alias}.tax_number IS NOT NULL)`;

export async function findMergeCustomer(db: Db, company: number, params: URLSearchParams) {
  const query = optionalText(params.get("q"), "客户检索词", 80);
  const id = params.has("id") ? mergeId(params.get("id"), "客户") : 0;
  const result = await db.prepare(`SELECT c.id,c.name,c.code,g.name AS "groupName",c.tax_number IS NOT NULL AS "hasTax"
    FROM customers c JOIN customer_groups g ON g.company_id=c.company_id AND g.id=c.customer_group_id
    WHERE c.company_id=? AND c.status<>'archived' AND g.status='active'
    AND (?=0 OR c.id=?) AND (?='' OR strpos(lower(c.name || ' ' || c.code || ' ' || coalesce(c.tax_number,'')),lower(?))>0)
    ORDER BY c.id DESC LIMIT 25`).bind(company, id, id, query, query).all<MergeOption>();
  return { options: result.results };
}

const pageSize = 15;
export async function mergePage(db: Db, company: number, params: URLSearchParams): Promise<MergePage> {
  const offset = (key: string) => Math.min(mergeId(params.get(key) ?? 1, "页码") - 1, 100000) * pageSize;
  // Pair adjacent matches only. A shared switchboard with N extensions must not
  // materialize N² pairs. An operator can always compare any two customers.
  const candidates = await db.prepare(`WITH eligible AS (
    SELECT c.id,c.name,c.code,c.tax_number,g.name AS group_name,
      regexp_replace(regexp_replace(lower(c.name),'[[:space:][:punct:]（）·，。]+','','g'),
        '(股份有限公司|有限责任公司|有限公司|公司|limited|ltd|inc)$','') AS stem,
      regexp_replace(c.contact_phone,'[^0-9]','','g') AS phone
    FROM customers c JOIN customer_groups g ON g.company_id=c.company_id AND g.id=c.customer_group_id
    WHERE c.company_id=? AND c.status<>'archived' AND g.status='active'
  ), keys AS (
    SELECT id,stem AS val,'名称相似' AS reason FROM eligible WHERE length(stem)>=2
    UNION ALL SELECT id,phone,'联系电话相同' FROM eligible WHERE length(phone) BETWEEN 7 AND 18
      AND phone<>repeat(left(phone,1),length(phone))
  ), linked AS (
    SELECT id,lead(id) OVER (PARTITION BY reason,val ORDER BY id) AS other,reason FROM keys
  ), pairs AS (
    SELECT id,other,array_agg(reason ORDER BY reason) AS reasons FROM linked WHERE other IS NOT NULL
    GROUP BY id,other ORDER BY count(*) DESC,id DESC,other DESC LIMIT ? OFFSET ?
  )
  SELECT ${option("a")} AS first,${option("b")} AS second,p.reasons FROM pairs p
    JOIN eligible a ON a.id=p.id JOIN eligible b ON b.id=p.other
    ORDER BY cardinality(p.reasons) DESC,p.id DESC,p.other DESC`)
    .bind(company, pageSize + 1, offset("page")).all<MergePage["pairs"][number]>();
  const history = await db.prepare(`SELECT m.id,m.master_id AS "masterId",m.source_id AS "sourceId",
    a.name AS master,b.name AS source,u.display_name AS actor,m.created_at AS "createdAt",m.reason,
    ARRAY(SELECT jsonb_object_keys(m.changes)) AS fields,m.changes,m.impact,
    m.undone_at AS "undoneAt",v.display_name AS "undoneBy",m.undo_reason AS "undoReason"
    FROM customer_merges m JOIN customers a ON a.id=m.master_id AND a.company_id=m.company_id
    JOIN customers b ON b.id=m.source_id AND b.company_id=m.company_id
    JOIN users u ON u.id=m.actor_user_id LEFT JOIN users v ON v.id=m.undone_by
    WHERE m.company_id=? ORDER BY m.id DESC LIMIT ? OFFSET ?`)
    .bind(company, pageSize + 1, offset("historyPage")).all<MergeHistory>();
  return { pairs: candidates.results.slice(0, pageSize), history: history.results.slice(0, pageSize),
    candidatesNext: candidates.results.length > pageSize, historyNext: history.results.length > pageSize };
}

export async function loadPair(db: Db, company: number, masterId: number, sourceId: number) {
  const rows = await db.prepare(`SELECT c.id,c.code,c.name,c.status,c.customer_group_id AS "groupId",
    c.is_primary=1 AS "isPrimary",g.name AS "groupName",g.revision AS "groupVersion",g.status AS "groupStatus",
    c.tax_number IS NOT NULL AS "hasTax",coalesce(c.tax_number,'') AS "taxNumber",coalesce(p.version,1) AS version,
    coalesce(cp.enabled,false) AS credit, coalesce(cp.revision,0) AS "creditVersion",
    jsonb_build_object('contactName',c.contact_name,'contactPhone',c.contact_phone,
      'invoiceAddress',p.invoice_address,'invoicePhone',p.invoice_phone) AS fields,
    EXISTS(SELECT 1 FROM customers t WHERE t.company_id=c.company_id AND t.customer_group_id=c.customer_group_id
      AND t.id<>c.id AND t.is_primary=1 AND t.status<>'archived') AS "hasOtherPrimary",
    EXISTS(SELECT 1 FROM customers t WHERE t.company_id=c.company_id AND t.customer_group_id=c.customer_group_id
      AND t.id<>c.id AND t.status<>'archived') AS "hasActivePeers",
    EXISTS(SELECT 1 FROM crm_pool_entries e WHERE e.company_id=c.company_id AND e.customer_id=c.id AND e.retired_at IS NULL) AS "inPool"
    FROM customers c JOIN customer_groups g ON g.company_id=c.company_id AND g.id=c.customer_group_id
    LEFT JOIN customer_tax_profiles p ON p.customer_id=c.id
    LEFT JOIN order_credit_policies cp ON cp.company_id=c.company_id AND cp.customer_id=c.id
    WHERE c.company_id=? AND c.id IN (?,?)`).bind(company, masterId, sourceId).all<MergeCustomer>();
  const master = rows.results.find(row => row.id === masterId);
  const source = rows.results.find(row => row.id === sourceId);
  if (!master || !source) throw new AuthError("所选客户不存在或不属于当前公司", 404, "merge_missing_customer");
  return { master, source };
}

// Amounts always come from independent aggregate queries. No multiplication by
// order lines, contacts, bills, payments, or the number of existing links.
export async function mergeImpact(db: Db, company: number, ids: number[]) {
  const result = await db.prepare(`WITH scope AS (
    SELECT id,company_id FROM customers WHERE company_id=? AND id=ANY(?::int[])
  ), sales AS (
    SELECT o.id,o.company_id,o.status,o.amount_including_tax,o.invoice_status,o.migration_mode
    FROM orders o JOIN scope c ON c.id=o.customer_id AND c.company_id=o.company_id
  ), bills AS (
    SELECT b.amount,${settlementPaidSql} AS paid,${settlementCreditSql} AS credit
    FROM settlement_bills b JOIN sales s ON s.id=b.order_id AND s.company_id=b.company_id
    WHERE b.status='open' AND b.direction='receivable'
  ), contacts AS (SELECT r.owner_user_id FROM crm_contacts r JOIN scope c ON c.id=r.customer_id AND c.company_id=r.company_id),
  deals AS (SELECT r.owner_user_id,r.stage,r.status FROM crm_opportunities r JOIN scope c ON c.id=r.customer_id AND c.company_id=r.company_id),
  activities AS (SELECT r.owner_user_id,r.status,r.kind,r.task_status FROM crm_activities r JOIN scope c ON c.id=r.customer_id AND c.company_id=r.company_id),
  quotes AS (SELECT q.status FROM sales_quotations q JOIN scope c ON c.id=q.customer_id AND c.company_id=q.company_id),
  cases AS (SELECT sc.status,sc.owner_user_id FROM service_cases sc JOIN scope c ON c.id=sc.customer_id AND c.company_id=sc.company_id),
  returns AS (SELECT r.amount_including_tax FROM inventory_returns r JOIN sales s ON s.id=r.order_id AND s.company_id=r.company_id WHERE r.kind='sales_return')
  SELECT count(*)::int AS orders,count(*) FILTER(WHERE status IN ('stored','completed'))::int AS confirmed,
    coalesce(sum(amount_including_tax) FILTER(WHERE status IN ('stored','completed')),0)::text AS amount,
    count(*) FILTER(WHERE migration_mode='live' AND (status NOT IN ('completed','cancelled') OR
      (status='completed' AND invoice_status<>'issued')))::int AS "pendingOrders",
    (SELECT count(*)::int FROM bills) AS bills,
    (SELECT coalesce(sum(amount-credit),0)::text FROM bills) AS net,
    (SELECT coalesce(sum(paid),0)::text FROM bills) AS collected,
    (SELECT coalesce(sum(greatest(amount-credit-paid,0)),0)::text FROM bills) AS outstanding,
    (SELECT count(*)::int FROM contacts) AS contacts,
    (SELECT count(*)::int FROM deals) AS opportunities,
    (SELECT count(*)::int FROM deals WHERE status='active' AND stage NOT IN ('won','lost')) AS "openDeals",
    (SELECT count(*)::int FROM activities) AS activities,
    (SELECT count(*)::int FROM activities WHERE status='active' AND kind='task' AND task_status='open') AS tasks,
    (SELECT count(*)::int FROM quotes) AS quotes,
    (SELECT count(*)::int FROM quotes WHERE status NOT IN ('converted','cancelled')) AS "openQuotes",
    (SELECT count(*)::int FROM cases) AS cases,
    (SELECT count(*)::int FROM cases WHERE status<>'closed') AS "openCases",
    (SELECT count(*)::int FROM returns) AS returns,
    (SELECT coalesce(sum(amount_including_tax),0)::text FROM returns) AS refunds,
    (SELECT count(*)::int FROM customer_org_units u JOIN scope c ON c.id=u.customer_id AND c.company_id=u.company_id) AS units,
    coalesce((SELECT string_agg(display_name,'、' ORDER BY id) FROM users WHERE id IN (
      SELECT owner_user_id FROM contacts UNION SELECT owner_user_id FROM deals
      UNION SELECT owner_user_id FROM activities UNION SELECT owner_user_id FROM cases)), '') AS owners
    FROM sales`).bind(company, `{${ids.join(",")}}`).first<MergeImpact>();
  if (!result) throw new Error("无法核对客户关联记录");
  return result;
}
