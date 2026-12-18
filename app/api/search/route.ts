import { ensureDatabase, jsonError } from "../../../db/runtime";
import { requireCompanyPermission } from "../../../lib/auth";

import { rankSearch, searchTerms, selectSearchResults, type SearchLabels } from "../../../lib/search-ranking";

const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" };

type SearchResult = {
  type: "customer_group" | "customer_entity" | "org_unit" | "order";
  id: number;
  customerId?: number;
  customerGroupId?: number;
  orgUnitId?: number;
  title: string;
  subtitle: string;
  status: string;
  date?: string;
  amount?: number;
  invoiceStatus?: string;
};

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const companyId = positiveInteger(url.searchParams.get("companyId"));
    if (!companyId) return Response.json({ error: "公司编号无效" }, { status: 400, headers: noStoreHeaders });
    const query = String(url.searchParams.get("q") ?? "").trim();
    if (query.length > 80) return Response.json({ error: "搜索内容不能超过 80 个字符" }, { status: 400, headers: noStoreHeaders });

    if (query.includes("\0")) return Response.json({ error: "搜索内容无效" }, { status: 400, headers: noStoreHeaders });
    const auth = await requireCompanyPermission(request, companyId, "company.read");
    if (!query) return Response.json({ results: [] }, { headers: noStoreHeaders });
    const db = await ensureDatabase();
    const terms = searchTerms(query);
    type Row = Record<string, unknown>;
    type Candidate = { labels: SearchLabels; result: SearchResult };
    const pending: Promise<Candidate[]>[] = [];
    // Only the static column names below enter SQL. Each user term is a
    // separate literal parameter, so punctuation never becomes a wildcard.
    function matches(...fields: string[]) {
      const term = fields.map(field => `strpos(lower(${field}),lower(?))>0`).join(" OR ");
      return {
        sql: terms.map(() => `(${term})`).join(" AND "),
        values: terms.flatMap(t => fields.map(() => t)),
      };
    }
    // A later relevance pass cannot recover an exact match discarded by LIMIT.
    // Use only fixed column expressions. A whole code outranks a name; the
    // token branch handles a code qualified by a customer or department name.
    function priority(primary: string, secondary: string) {
      const tokenList = terms.map(() => "lower(?)").join(",");
      const hasQualifiers = terms.length > 1 || terms[0] !== query;
      const tokenMatch = hasQualifiers
        ? `WHEN lower(${primary}) IN (${tokenList}) THEN 2 WHEN lower(${secondary}) IN (${tokenList}) THEN 1`
        : "";
      return {
        sql: `CASE WHEN lower(${primary})=lower(?) THEN 4 WHEN lower(${secondary})=lower(?) THEN 3 ${tokenMatch} ELSE 0 END`,
        values: hasQualifiers ? [query, query, ...terms, ...terms] : [query, query],
      };
    }
    function select(sql: string, bindings: (string | number)[], project: (r: Row) => Candidate) {
      pending.push(db.prepare(sql).bind(...bindings).all<Row>().then(batch => batch.results.map(project)));
    }
    function labels(kind: SearchLabels["kind"], title: unknown, code: unknown, ...parents: unknown[]): SearchLabels {
      return { kind, fields: [String(title ?? ""), String(code ?? ""), ...parents.map(p => String(p ?? ""))] };
    }

    if (auth.permissions.includes("customers.read")) {
      const groups = matches("g.name", "g.code");
      const groupPriority = priority("g.code", "g.name");
      // Count purchasing entities only for the six groups we will render.
      select(`SELECT g.*, (SELECT COUNT(*) FROM customers c
          WHERE c.company_id=g.company_id AND c.customer_group_id=g.id) AS entity_count
        FROM (SELECT g.id,g.company_id,g.code,g.name,g.status,g.updated_at,${groupPriority.sql} AS relevance FROM customer_groups g
          WHERE g.company_id=? AND ${groups.sql}
          ORDER BY relevance DESC,g.updated_at DESC,g.id DESC LIMIT 6) g
        ORDER BY g.relevance DESC,g.updated_at DESC,g.id DESC`, [...groupPriority.values, companyId, ...groups.values], row => ({
        labels: labels(0, row.name, row.code),
        result: {
          type: "customer_group",
          id: Number(row.id),
          customerGroupId: Number(row.id),
          title: String(row.name ?? "未命名归属公司"),
          subtitle: `${String(row.code ?? "未编号")} · ${Number(row.entity_count ?? 0)} 个采购主体`,
          status: String(row.status ?? "active"),
        },
      }));

      const entities = matches("c.name", "c.code", "c.tax_number", "c.contact_name", "c.contact_phone", "g.name");
      const entityPriority = priority("c.code", "c.name");
      select(`SELECT c.id,c.customer_group_id,c.code,c.name,c.tax_number,c.status,g.name AS group_name
        FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
        WHERE c.company_id=? AND ${entities.sql}
        ORDER BY ${entityPriority.sql} DESC,CASE c.status WHEN 'active' THEN 0 WHEN 'needs_update' THEN 1 ELSE 2 END,c.updated_at DESC,c.id DESC
        LIMIT 8`, [companyId, ...entities.values, ...entityPriority.values], row => ({
        labels: labels(1, row.name, row.code, row.group_name),
        result: {
          type: "customer_entity",
          id: Number(row.id),
          customerId: Number(row.id),
          customerGroupId: Number(row.customer_group_id),
          title: String(row.name ?? "未命名采购主体"),
          subtitle: `${String(row.group_name ?? "未归属")} · ${String(row.code ?? "未编号")} · ${String(row.tax_number ?? "无税号")}`,
          status: String(row.status ?? "active"),
        },
      }));

      const units = matches("u.name", "u.code", "c.name", "g.name");
      const unitPriority = priority("u.code", "u.name");
      select(`SELECT u.id,u.customer_id,u.customer_group_id,u.code,u.name,u.status,c.name AS customer_name,g.name AS group_name
        FROM customer_org_units u
        JOIN customers c ON c.id=u.customer_id AND c.company_id=u.company_id
        JOIN customer_groups g ON g.id=u.customer_group_id AND g.company_id=u.company_id
        WHERE u.company_id=? AND ${units.sql}
        ORDER BY ${unitPriority.sql} DESC,u.sort_order,u.id LIMIT 8`, [companyId, ...units.values, ...unitPriority.values], row => ({
        labels: labels(2, row.name, row.code, row.customer_name, row.group_name),
        result: {
          type: "org_unit",
          id: Number(row.id),
          customerId: Number(row.customer_id),
          customerGroupId: Number(row.customer_group_id),
          orgUnitId: Number(row.id),
          title: String(row.name ?? "未命名部门"),
          subtitle: `${String(row.group_name ?? "未归属")} · ${String(row.customer_name ?? "未知主体")} · ${String(row.code ?? "未编号")}`,
          status: String(row.status ?? "active"),
        },
      }));
    }

    if (auth.permissions.includes("orders.read")) {
      // A customer can have thousands of orders. Materialize matching parent IDs
      // once per word. The single-word path skips the date-index walk entirely
      // when nothing matched a parent, including most order-number searches.
      const parents = terms.map((_, i) => `
        customers_${i} AS MATERIALIZED (SELECT c.id FROM customers c WHERE c.company_id=? AND (
          strpos(lower(c.name),lower(?))>0 OR strpos(lower(c.code),lower(?))>0 OR strpos(lower(c.tax_number),lower(?))>0)),
        groups_${i} AS MATERIALIZED (SELECT g.id FROM customer_groups g WHERE g.company_id=? AND strpos(lower(g.name),lower(?))>0),
        units_${i} AS MATERIALIZED (SELECT u.id FROM customer_org_units u WHERE u.company_id=? AND strpos(lower(u.name),lower(?))>0)`);
      const parentValues = terms.flatMap(t => [companyId, t, t, t, companyId, t, companyId, t]);
      const byParent = (i: number) => `(o.customer_id IN (SELECT id FROM customers_${i}) OR
        o.customer_group_id IN (SELECT id FROM groups_${i}) OR o.org_unit_id IN (SELECT id FROM units_${i}))`;
      const byNumber = (term: string) => term.toLowerCase() === term.toUpperCase()
        ? "(strpos(o.order_number,?)>0 OR strpos(o.customer_order_number,?)>0)"
        : "(strpos(lower(o.order_number),lower(?))>0 OR strpos(lower(o.customer_order_number),lower(?))>0)";
      const multiple = terms.length > 1;
      const allTerms = terms.map((term, i) => `(${byNumber(term)} OR ${byParent(i)})`).join(" AND ");
      const numberValues = terms.flatMap(t => [t, t]);
      const orderPriority = priority("o.order_number", "o.customer_order_number");
      const exactValues = [...new Set([query, ...terms])];
      function exact(field: string) {
        if (exactValues.every(value => value.toLowerCase() === value.toUpperCase())) {
          return `${field} IN (${exactValues.map(() => "?").join(",")})`;
        }
        return `lower(${field}) IN (${exactValues.map(() => "lower(?)").join(",")})`;
      }
      const recent = multiple ? allTerms : `
        (EXISTS (SELECT 1 FROM customers_0) OR EXISTS (SELECT 1 FROM groups_0) OR EXISTS (SELECT 1 FROM units_0))
        AND ${byParent(0)}`;
      // For multiple terms the recent pass includes split-field matches.
      // Only a full page can be hiding an older exact reference. Recheck all
      // terms against that small set before combining and deduplicating IDs.
      const direct = multiple ? `EXISTS (SELECT 1 FROM recent OFFSET 7)
        AND (${exact("o.order_number")} OR ${exact("o.customer_order_number")})` : byNumber(terms[0]);
      select(`WITH ${parents.join(",")}, recent AS (
          SELECT o.id FROM orders o WHERE o.company_id=? AND ${recent}
          ORDER BY o.order_date DESC,o.id DESC LIMIT 8
        ), direct AS MATERIALIZED (
          SELECT o.id,o.order_number,o.customer_order_number,o.customer_id,o.customer_group_id,o.org_unit_id,o.order_date
          FROM orders o WHERE o.company_id=? AND ${direct}
        ), matched AS (
          SELECT id FROM recent UNION
          (SELECT o.id FROM direct o ${multiple ? "WHERE " + allTerms : ""}
          ORDER BY ${orderPriority.sql} DESC,o.order_date DESC,o.id DESC FETCH FIRST 8 ROWS ONLY)
        )
        SELECT ${orderPriority.sql} AS relevance,o.id,o.customer_id,o.customer_group_id,o.org_unit_id,o.order_number,o.customer_order_number,o.order_date,o.amount_including_tax,
          o.status,o.invoice_status,c.name AS customer_name,g.name AS group_name,u.name AS org_unit_name
        FROM matched
        JOIN orders o ON o.id=matched.id AND o.company_id=?
        JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
        JOIN customer_groups g ON g.id=o.customer_group_id AND g.company_id=o.company_id
        LEFT JOIN customer_org_units u ON u.id=o.org_unit_id AND u.company_id=o.company_id
        ORDER BY relevance DESC,o.order_date DESC,o.id DESC FETCH FIRST 8 ROWS ONLY`, [
          ...parentValues, companyId, ...(multiple ? numberValues : []), companyId,
          ...(multiple ? [...exactValues, ...exactValues, ...numberValues] : numberValues),
          ...orderPriority.values, ...orderPriority.values, companyId,
        ], row => ({
        labels: labels(3, row.order_number, row.customer_order_number, row.customer_name, row.group_name, row.org_unit_name),
        result: {
          type: "order",
          id: Number(row.id),
          customerId: Number(row.customer_id),
          customerGroupId: Number(row.customer_group_id),
          orgUnitId: row.org_unit_id ? Number(row.org_unit_id) : undefined,
          title: String(row.order_number ?? "未编号订单"),
          subtitle: `${row.customer_order_number ? `客户单号 ${String(row.customer_order_number)} · ` : ""}${String(row.group_name ?? "未归属")} · ${String(row.customer_name ?? "未知主体")}${row.org_unit_name ? ` · ${String(row.org_unit_name)}` : ""}`,
          status: String(row.status ?? "stored"),
          date: String(row.order_date ?? ""),
          amount: Number(row.amount_including_tax ?? 0),
          invoiceStatus: String(row.invoice_status ?? "pending"),
        },
      }));
    }

    const candidates = (await Promise.all(pending)).flat();
    const fields = candidates.map(c => c.labels);
    const { order, engine } = await rankSearch(terms, fields);
    const results = selectSearchResults(fields, order).map(i => candidates[i].result);
    return Response.json({ results }, { headers: { ...noStoreHeaders, "X-ZhiXu-Search": engine } });
  } catch (error) {
    return jsonError(error);
  }
}

function positiveInteger(value: unknown) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}
