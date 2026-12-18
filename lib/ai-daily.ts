import type { PostgresDatabase } from "../db/postgres-compat";
import type { AiCard } from "./ai-assistant-types";
import { businessToday } from "./business-date";

const limit = 10;

// Aggregate each source before joining it to customers. Joining activities to
// individual orders would multiply both sales and the number of suggestions.
const dailySql = `
  WITH scope AS (
    SELECT ?::integer AS company_id, ?::integer AS user_id, ?::date AS today
  ), activity AS (
    SELECT a.company_id, a.customer_id,
      MIN(a.due_date) FILTER (WHERE a.kind='task' AND a.task_status='open'
        AND a.owner_user_id=s.user_id AND a.due_date<=s.today) AS my_due,
      BOOL_OR(a.kind='task' AND a.task_status='open') AS has_task,
      BOOL_OR(a.kind='task' AND a.task_status='open'
        AND a.owner_user_id IS DISTINCT FROM s.user_id) AS other_task,
      MAX(a.occurred_date) FILTER (WHERE a.kind<>'task' AND a.occurred_date<=s.today) AS last_follow
    FROM crm_activities a JOIN scope s ON s.company_id=a.company_id
    WHERE a.status='active' AND a.customer_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM customer_inbox_messages im WHERE im.company_id=a.company_id AND im.activity_id=a.id)
    GROUP BY a.company_id, a.customer_id
  ), sales AS (
    SELECT o.company_id, o.customer_id, MAX(o.order_date) AS last_order,
      SUM(o.amount_including_tax) AS gross
    FROM orders o JOIN scope s ON s.company_id=o.company_id
    WHERE o.status IN ('stored','completed') AND o.order_date<=s.today
    GROUP BY o.company_id, o.customer_id
  )
  SELECT c.code, c.name, a.my_due::text AS due_date, s.today-a.my_due AS overdue_days,
    a.last_follow::text AS last_follow_date, s.today-a.last_follow AS follow_days,
    o.last_order::text AS last_order_date, o.gross::text AS total_amount
  FROM customers c JOIN scope s ON s.company_id=c.company_id
  LEFT JOIN activity a ON a.company_id=c.company_id AND a.customer_id=c.id
  LEFT JOIN sales o ON o.company_id=c.company_id AND o.customer_id=c.id
  WHERE c.status<>'archived' AND a.other_task IS NOT TRUE
    AND (a.last_follow IS NULL OR a.last_follow<s.today)
    AND (a.my_due IS NOT NULL OR (a.has_task IS NOT TRUE AND o.last_order IS NOT NULL))
  ORDER BY a.my_due ASC NULLS LAST, a.last_follow ASC NULLS FIRST,
    o.last_order DESC NULLS LAST, c.code, c.id
  LIMIT ?`;

type Candidate = {
  code: string; name: string; due_date: string | null; overdue_days: number | null;
  last_follow_date: string | null; follow_days: number | null;
  last_order_date: string | null; total_amount: string | null;
};

function recommendation(row: Candidate) {
  if (row.due_date) {
    return row.overdue_days === 0
      ? { reason: "我的待办今天到期", suggestion: "查看今天的待办，按约联系并记录结果" }
      : { reason: `我的待办已逾期 ${row.overdue_days} 天`, suggestion: "先核对最早逾期的约定，确认下一步时间" };
  }
  if (!row.last_follow_date) {
    return { reason: "公司订单客户，暂无跟进记录", suggestion: "先确认团队没有联系过，再询问最近一单的履约情况" };
  }
  return {
    reason: `公司订单客户，距上次跟进 ${row.follow_days} 天`,
    suggestion: row.last_order_date && row.last_order_date > row.last_follow_date
      ? "核对上次跟进后新增的订单，询问交付需求"
      : "回看上次沟通，确认未决事项是否还需协助",
  };
}

/** The caller authorizes customers.read, crm.read and orders.read for this actor. */
export async function queryDaily(db: PostgresDatabase, companyId: number, userId: number): Promise<AiCard> {
  if (!Number.isSafeInteger(companyId) || companyId < 1) throw new Error("公司编号无效");
  if (!Number.isSafeInteger(userId) || userId < 1) throw new Error("用户编号无效");
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='10s'").run();
    const observed = new Date();
    const today = businessToday(observed);
    const { results } = await tx.prepare(dailySql).bind(companyId, userId, today, limit + 1).all<Candidate>();
    return {
      title: "今天先联系谁",
      columns: [
        { key: "customer", label: "客户" }, { key: "reason", label: "优先理由" },
        { key: "suggestion", label: "建议" }, { key: "customerCode", label: "客户编码" },
        { key: "dueDate", label: "最早到期日" }, { key: "lastFollowDate", label: "最近跟进" },
        { key: "lastOrderDate", label: "最近下单" }, { key: "totalAmount", label: "累计含税金额（元）" },
      ],
      rows: results.slice(0, limit).map(row => ({
        customer: row.name, ...recommendation(row), customerCode: row.code,
        dueDate: row.due_date ?? "", lastFollowDate: row.last_follow_date ?? "",
        lastOrderDate: row.last_order_date ?? "", totalAmount: row.total_amount ?? "",
      })),
      source: `截至 ${today}（北京时间）· 客户档案、CRM 跟进与待办、已登记及已完成的销售订单。先按我的待办到期日从早到晚，再列全公司无未结待办的订单客户。同档无跟进记录优先，再按跟进日从早到晚、最近下单日从新到旧、客户编码排序。每客一条，排除今天已跟进或同事有未结待办的客户。`,
      observedAt: observed.toISOString(), truncated: results.length > limit,
    };
  });
}
