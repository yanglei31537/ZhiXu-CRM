import type { PostgresBindValue, PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday, BUSINESS_TIME_ZONE, isStrictCalendarDate } from "./business-date";
import { CRM_STAGES, type CrmStage, type LossCategory } from "./crm-input";
import { FORECAST_PAGE_SIZE, isOpenStage, sumMoney, summarizeOpen, weightStage, type Forecast, type ForecastCard } from "./forecast";
import { settlementPaidSql } from "./settlement-return-service";

function id(raw: string | null, label: string, max = 2147483647) {
  if (!raw || !/^[1-9]\d{0,9}$/.test(raw) || Number(raw) > max) throw new AuthError(label + "无效", 400, "forecast_filter_invalid");
  return Number(raw);
}

export function parseForecastQuery(params: URLSearchParams) {
  const allowed = new Set(["companyId", "owner", "month", "opportunityId", ...CRM_STAGES]);
  for (const key of params.keys()) {
    if (!allowed.delete(key)) throw new AuthError("不支持或重复的看板筛选条件", 400, "forecast_filter_invalid");
  }
  const month = params.get("month");
  if (month !== null && month !== "unknown" && (month < "1900-01" || !isStrictCalendarDate(month + "-01"))) {
    throw new AuthError("预计成交月份无效", 400, "forecast_month_invalid");
  }
  const owner = params.get("owner");
  return {
    companyId: id(params.get("companyId"), "公司"),
    opportunityId: params.has("opportunityId") ? id(params.get("opportunityId"), "商机") : null,
    owner: owner === null || owner === "unclaimed" ? owner : id(owner, "负责人"), month,
    pages: Object.fromEntries(CRM_STAGES.map(stage => [stage, id(params.get(stage) ?? "1", "页码", 1000000)])) as Record<CrmStage, number>,
  };
}

type Filter = ReturnType<typeof parseForecastQuery>;
const ownerSql = "CASE WHEN p.id IS NOT NULL THEN p.owner_user_id ELSE o.owner_user_id END";
const poolJoin = "LEFT JOIN crm_pool_entries p ON p.company_id=o.company_id AND p.opportunity_id=o.id AND p.retired_at IS NULL";

function scope(input: Filter) {
  const args: PostgresBindValue[] = [input.companyId];
  let where = "o.company_id=? AND o.status='active'";
  if (input.opportunityId) { where += " AND o.id=?"; args.push(input.opportunityId); }
  if (input.owner === "unclaimed") where += " AND p.id IS NOT NULL AND p.owner_user_id IS NULL";
  else if (input.owner) { where += ` AND (${ownerSql})=?`; args.push(input.owner); }
  if (input.month === "unknown") where += " AND o.expected_close_date IS NULL";
  else if (input.month) {
    where += " AND o.expected_close_date>=?::date AND o.expected_close_date<?::date+interval '1 month'";
    args.push(input.month + "-01", input.month + "-01");
  }
  return { where, args };
}

type Totals = {
  stage: CrmStage; category: LossCategory | null; n: number; amount: string; open_count: number; open_amount: string;
  order_count: number; order_amount: string; net_paid: string;
};

// One quote can convert only once, and the database makes each converted order
// unique within its company. Aggregate bills per order and orders per opportunity
// before combining them with CRM totals, including for split orders.
function ordersCte(source: "filtered" | "chosen", finance: boolean) {
  return `, conversions AS (
    SELECT q.opportunity_id, COUNT(*) AS n, MIN(s.id) AS first_id, SUM(s.amount_including_tax) AS amount
      ${finance ? `, SUM(COALESCE((SELECT SUM(${settlementPaidSql}) FROM settlement_bills b
        WHERE b.company_id=s.company_id AND b.order_id=s.id AND b.direction='receivable' AND b.status='open'),0)) AS paid` : ""}
    FROM ${source} f
    JOIN sales_quotations q ON q.company_id=f.company_id AND q.opportunity_id=f.id
      AND q.status='converted' AND q.opportunity_id IS NOT NULL
    JOIN orders s ON s.company_id=q.company_id AND s.id=q.converted_order_id AND s.status IN ('stored','completed')
    GROUP BY q.opportunity_id
  )`;
}
const orderJoin = "LEFT JOIN conversions x ON x.opportunity_id=f.id";

export async function getForecast(db: PostgresDatabase, input: Filter, permissions: readonly string[]): Promise<Forecast> {
  if (!permissions.includes("customers.read") || !permissions.includes("crm.read")) throw new AuthError("没有查看商机的权限", 403, "permission_denied");
  const sales = permissions.includes("orders.read") && permissions.includes("quotations.read");
  const finance = sales && permissions.includes("finance.read");
  const { companyId } = input;
  const { where, args } = scope(input);
  const today = businessToday();
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    const owners = await tx.prepare(`SELECT DISTINCT u.id,u.display_name AS name
      FROM crm_opportunities o ${poolJoin} JOIN users u ON u.id=(${ownerSql})
      WHERE o.company_id=? AND o.status='active' ORDER BY name,u.id`).bind(companyId).all<{ id: number; name: string }>();

    const totals = (await tx.prepare(`
      WITH filtered AS (
        SELECT o.company_id,o.id,o.stage,o.loss_category,o.expected_amount
        FROM crm_opportunities o ${poolJoin} WHERE ${where}
      ) ${sales ? ordersCte("filtered", finance) : ""}
      SELECT f.stage,f.loss_category AS category,COUNT(*)::int AS n,SUM(f.expected_amount)::text AS amount
        ${sales ? `, COUNT(*) FILTER (WHERE x.n IS NULL)::int AS open_count,
          COALESCE(SUM(f.expected_amount) FILTER (WHERE x.n IS NULL),0)::text AS open_amount,
          COALESCE(SUM(x.n),0)::int AS order_count, COALESCE(SUM(x.amount),0)::text AS order_amount` : ""}
        ${finance ? ", COALESCE(SUM(x.paid),0)::text AS net_paid" : ""}
      FROM filtered f ${sales ? orderJoin : ""}
      GROUP BY f.stage,f.loss_category`).bind(...args).all<Totals>()).results;

    // Use observed transitions only. A direct new -> won transition contributes
    // to new, never to skipped stages. Repeated visits count once per deal.
    const history = (await tx.prepare(`
      SELECT v.snapshot_json->>'stage' AS stage, COUNT(DISTINCT o.id)::int AS total,
        COUNT(DISTINCT o.id) FILTER (WHERE o.stage='won')::int AS won
      FROM crm_record_versions v JOIN crm_opportunities o ON o.company_id=v.company_id AND o.id=v.entity_id
      WHERE v.company_id=? AND v.entity_type='opportunity' AND v.action IN ('create','progress')
        AND o.status='active' AND o.stage IN ('won','lost') AND v.snapshot_json->>'stage' IN ('new','contacted','qualified','proposal')
      GROUP BY v.snapshot_json->>'stage'`).bind(companyId).all<{ stage: CrmStage; total: number; won: number }>()).results;

    const lanes: Forecast["lanes"] = CRM_STAGES.map(stage => {
      const rows = totals.filter(row => row.stage === stage);
      const count = rows.reduce((n, row) => n + row.n, 0);
      const page = Math.min(input.pages[stage], Math.max(1, Math.ceil(count / FORECAST_PAGE_SIZE)));
      const lane = { stage, count, amount: sumMoney(rows.map(row => row.amount)), page, cards: [] };
      if (!isOpenStage(stage)) return lane;
      const { won, total } = history.find(row => row.stage === stage) ?? { won: 0, total: 0 };
      const amount = sales ? sumMoney(rows.map(row => row.open_amount)) : "0.00";
      const { rate, weighted } = weightStage(amount, won, total);
      return { ...lane, history: { won, total, rate },
        ...(sales ? { open: { count: rows.reduce((n, row) => n + row.open_count, 0), amount, weighted } } : {}) };
    });

    // Page each stage independently. Only visible cards need their last continuous
    // stay in the current stage, so no per-row history lookups on the full board.
    const offsets = lanes.flatMap(lane => [lane.stage, (lane.page - 1) * FORECAST_PAGE_SIZE]);
    const selected = await tx.prepare(`
      WITH ranked AS (
        SELECT o.company_id,o.id,o.stage, ${ownerSql} AS responsible_id,
          ROW_NUMBER() OVER (PARTITION BY o.stage ORDER BY o.closed_at DESC,o.next_follow_up_date,o.expected_close_date,o.id DESC) AS rn
        FROM crm_opportunities o ${poolJoin} WHERE ${where}
      ), chosen AS (
        SELECT r.* FROM ranked r JOIN (VALUES ${lanes.map(() => "(?::text,?::int)").join(",")}) AS pages(stage,start_at)
          ON pages.stage=r.stage AND r.rn>pages.start_at AND r.rn<=pages.start_at+?
      ) ${sales ? ordersCte("chosen", false) : ""}
      SELECT o.id,o.title,o.revision,o.stage, o.customer_id AS "customerId", COALESCE(c.name,o.prospect_name) AS "customerName",
        f.responsible_id AS "ownerUserId", COALESCE(u.display_name,'公海待领取') AS "ownerName",
        o.expected_amount::text AS "expectedAmount", o.expected_close_date::text AS "expectedCloseDate",
        o.next_follow_up_date::text AS "nextFollowUpDate", o.stage_reason AS reason, o.loss_category AS "lossCategory",
        CASE WHEN entered.at IS NOT NULL THEN GREATEST(0,?::date-(entered.at AT TIME ZONE ?)::date) END AS "stageDays"
        ${sales ? ", x.n AS order_count,x.first_id, x.amount::text AS order_amount" : ""}
      FROM chosen f JOIN crm_opportunities o ON o.company_id=f.company_id AND o.id=f.id
      LEFT JOIN customers c ON c.company_id=o.company_id AND c.id=o.customer_id
      LEFT JOIN users u ON u.id=f.responsible_id
      ${sales ? orderJoin : ""}
      CROSS JOIN LATERAL (
        SELECT COALESCE(MIN(v.created_at),o.closed_at,CASE WHEN o.stage='new' AND o.revision=1 THEN o.created_at END) AS at
        FROM crm_record_versions v
        WHERE v.company_id=o.company_id AND v.entity_type='opportunity' AND v.entity_id=o.id
          AND v.action IN ('create','progress') AND v.snapshot_json->>'stage'=o.stage
          AND v.revision>COALESCE((SELECT MAX(prev.revision) FROM crm_record_versions prev
            WHERE prev.company_id=o.company_id AND prev.entity_type='opportunity' AND prev.entity_id=o.id
              AND prev.action IN ('create','progress') AND prev.snapshot_json->>'stage'<>o.stage),0)
      ) entered
      ORDER BY f.stage,f.rn`).bind(...args, ...offsets, FORECAST_PAGE_SIZE, today, BUSINESS_TIME_ZONE)
      .all<ForecastCard & { order_count?: number; first_id?: number; order_amount?: string }>();
    for (const { order_count, first_id, order_amount, ...card } of selected.results) {
      if (order_count && first_id && order_amount) card.orders = { count: order_count, amount: order_amount, firstId: first_id };
      lanes.find(lane => lane.stage === card.stage)!.cards.push(card);
    }
    const losses: Forecast["losses"] = totals.filter(row => row.stage === "lost")
      .sort((a, b) => b.n - a.n || String(a.category).localeCompare(String(b.category), "zh-CN"))
      .map(row => ({ category: row.category ?? "未分类", count: row.n, amount: row.amount }));
    return { companyId, today, owners: owners.results, lanes, losses,
      ...(sales ? { sales: { ...summarizeOpen(lanes),
        orderCount: totals.reduce((n, row) => n + row.order_count, 0), orderAmount: sumMoney(totals.map(row => row.order_amount)),
        ...(finance ? { netPaid: sumMoney(totals.map(row => row.net_paid)) } : {}),
      } } : {}),
    };
  });
}
