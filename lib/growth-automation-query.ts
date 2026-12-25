import type { PostgresDatabase } from "../db/postgres-compat";
import { businessToday } from "./business-date";
import { settlementCreditSql, settlementPaidSql } from "./settlement-return-service";
import {
  includesAll, triggers, triggerKinds, type AutomationSuggestion, type RuleInput, type TriggerKind,
} from "./growth-automation-types";

// Source statements have one row per document. The fixed ctx fields and target
// kinds are the only dynamic inputs. No stored rule can supply SQL or a filter.
const opportunityAssigned = `NOT EXISTS (SELECT 1 FROM crm_pool_entries pool
  WHERE pool.company_id=o.company_id AND pool.opportunity_id=o.id AND pool.retired_at IS NULL AND pool.owner_user_id IS NULL)`;

const liveOrders = `FROM ctx x JOIN orders o ON o.company_id=x.cid AND o.status IN ('stored','completed')
  AND o.migration_mode='live' AND o.order_date<=x.today-x.days`;
const approved = `FROM ctx x JOIN sales_quotations q ON q.company_id=x.cid
  AND q.status='approved' AND q.quote_date<=x.today AND q.valid_until>=x.today`;
const sql: Record<TriggerKind, string> = {
  quote_expiring: `SELECT q.id,q.customer_id,q.created_by_user_id,NULL::int,q.valid_until,
    q.quote_number,'已批准，' || CASE WHEN q.valid_until=x.today THEN '今天到期'
      ELSE '还有 ' || (q.valid_until-x.today) || ' 天到期' END
    ${approved} WHERE q.valid_until<=x.today+x.days`,
  quote_silent: `SELECT q.id,q.customer_id,q.created_by_user_id,NULL::int,d.approved,
    q.quote_number,'批准已过 ' || (x.today-d.approved) || ' 天，' ||
      CASE WHEN q.opportunity_id IS NULL THEN '此客户' ELSE '关联商机' END || '暂无后续跟进记录'
    ${approved} CROSS JOIN LATERAL (SELECT (q.approved_at AT TIME ZONE 'Asia/Shanghai')::date AS approved) d
    WHERE d.approved<=x.today-x.days AND NOT EXISTS (
      SELECT 1 FROM crm_activities a WHERE a.company_id=x.cid AND a.customer_id=q.customer_id
        AND (q.opportunity_id IS NULL OR a.opportunity_id=q.opportunity_id)
        AND a.status='active' AND a.kind<>'task' AND a.occurred_date BETWEEN d.approved AND x.today
        AND a.created_at>=q.approved_at AND NOT EXISTS (
          SELECT 1 FROM customer_inbox_messages m WHERE m.company_id=x.cid AND m.activity_id=a.id))`,
  converted_open: `SELECT o.id,o.customer_id,o.owner_user_id,o.id,q.converted,
    o.title,'报价 ' || q.quote_number || ' 已转为订单 ' || q.order_number || '，商机尚未结束'
    FROM ctx x JOIN crm_opportunities o ON o.company_id=x.cid
    JOIN LATERAL (SELECT s.quote_number,ord.order_number,(s.updated_at AT TIME ZONE 'Asia/Shanghai')::date AS converted
      FROM sales_quotations s JOIN orders ord ON ord.company_id=s.company_id AND ord.id=s.converted_order_id
      WHERE s.company_id=o.company_id AND s.opportunity_id=o.id AND s.status='converted'
        AND ord.status IN ('stored','completed') ORDER BY s.updated_at,s.id LIMIT 1) q ON true
    WHERE o.status='active' AND o.stage NOT IN ('won','lost') AND q.converted<=x.today-x.days AND ${opportunityAssigned}`,
  followup_late: `SELECT o.id,o.customer_id,o.owner_user_id,o.id,o.next_follow_up_date,
    o.title,'计划跟进日期已过 ' || (x.today-o.next_follow_up_date) || ' 天'
    FROM ctx x JOIN crm_opportunities o ON o.company_id=x.cid
    WHERE o.status='active' AND o.stage NOT IN ('won','lost') AND o.next_follow_up_date<=x.today-x.days
      AND ${opportunityAssigned}`,
  task_late: `SELECT a.id,a.customer_id,a.owner_user_id,a.opportunity_id,a.due_date,
    a.subject,'原待办逾期 ' || (x.today-a.due_date) || ' 天，尚未完成'
    FROM ctx x JOIN crm_activities a ON a.company_id=x.cid
    WHERE a.kind='task' AND a.status='active' AND a.task_status='open' AND a.due_date<=x.today-x.days
      AND NOT EXISTS (SELECT 1 FROM growth_automation_tasks t WHERE t.company_id=x.cid AND t.activity_id=a.id)
      AND (a.opportunity_id IS NULL OR EXISTS (SELECT 1 FROM crm_opportunities o WHERE o.id=a.opportunity_id
        AND o.company_id=x.cid AND o.status='active' AND ${opportunityAssigned}))`,
  bill_late: `SELECT b.id,o.customer_id,b.created_by_user_id,NULL::int,b.due_date,b.bill_number,
    '逾期 ' || (x.today-b.due_date) || ' 天，尚欠 ' || balance.remaining::numeric(38,2)::text || ' 元'
    FROM ctx x JOIN settlement_bills b ON b.company_id=x.cid
    JOIN orders o ON o.id=b.order_id AND o.company_id=x.cid
    CROSS JOIN LATERAL (SELECT b.amount-${settlementCreditSql}-${settlementPaidSql} AS remaining) balance
    WHERE b.direction='receivable' AND b.status='open' AND b.due_date<=x.today-x.days AND balance.remaining>0`,
  order_waiting: `SELECT o.id,o.customer_id,NULL::int,NULL::int,o.order_date,o.order_number,
    '下单 ' || (x.today-o.order_date) || ' 天，仍有商品未发齐'
    ${liveOrders} WHERE EXISTS (SELECT 1 FROM order_items i WHERE i.company_id=o.company_id AND i.order_id=o.id
      AND i.quantity>COALESCE((SELECT SUM(l.quantity) FROM sales_shipment_lines l
        WHERE l.order_item_id=i.id AND l.company_id=i.company_id),0))`,
  stock_short: `WITH pending AS (
    SELECT o.id,o.company_id,o.order_date,o.order_number,o.customer_id,i.product_id,
      sum(i.quantity-COALESCE((SELECT SUM(l.quantity) FROM sales_shipment_lines l
        WHERE l.company_id=i.company_id AND l.order_item_id=i.id),0)) AS need
    ${liveOrders}
    JOIN order_items i ON i.order_id=o.id AND i.company_id=o.company_id
    JOIN products p ON p.id=i.product_id AND p.company_id=i.company_id AND p.unit=i.unit AND p.status='active'
    GROUP BY o.id,i.product_id),
  available AS (
    SELECT b.product_id,sum(b.quantity_on_hand-b.quantity_reserved) AS qty
    FROM ctx x JOIN inventory_balances b ON b.company_id=x.cid
    JOIN warehouses w ON w.company_id=b.company_id AND w.id=b.warehouse_id AND w.status='active'
    GROUP BY b.product_id),
  reserved AS (
    SELECT r.order_id,r.product_id,sum(r.quantity-COALESCE((SELECT SUM(e.quantity)
      FROM sales_stock_reservation_events e WHERE e.company_id=r.company_id AND e.reservation_id=r.id),0)) AS qty
    FROM ctx x JOIN sales_stock_reservations r ON r.company_id=x.cid
    JOIN warehouses w ON w.company_id=r.company_id AND w.id=r.warehouse_id AND w.status='active'
    GROUP BY r.order_id,r.product_id)
  SELECT s.id,s.customer_id,NULL::int,NULL::int,s.order_date,s.order_number,
    count(*) || ' 种商品的未发数量超过可用现货与本单预占之和'
    FROM pending s LEFT JOIN available a ON a.product_id=s.product_id
    LEFT JOIN reserved r ON r.order_id=s.id AND r.product_id=s.product_id
    WHERE s.need>0 AND s.need>COALESCE(a.qty,0)+COALESCE(r.qty,0)
    GROUP BY s.id,s.customer_id,s.order_date,s.order_number`,
  customer_idle: `SELECT c.id,c.id,NULL::int,NULL::int,d.latest,c.name,'已有 ' || (x.today-d.latest) || ' 天未下单'
    FROM ctx x JOIN customers c ON c.company_id=x.cid AND c.status<>'archived'
    JOIN LATERAL (SELECT o.order_date AS latest FROM orders o
      WHERE o.company_id=c.company_id AND o.customer_id=c.id AND o.status IN ('stored','completed')
        AND o.order_date<=x.today ORDER BY o.order_date DESC,o.id DESC LIMIT 1) d ON true
    WHERE d.latest<=x.today-x.days`,
  mail_unread: `SELECT m.activity_id,m.customer_id,ct.owner_user_id,NULL::int,d.received,
    '来信登记 #' || m.activity_id,'已收到 ' || (x.today-d.received) || ' 天，仍未标记已读'
    FROM ctx x JOIN customer_inbox_messages m ON m.company_id=x.cid
    JOIN crm_contacts ct ON ct.company_id=x.cid AND ct.id=m.contact_id AND ct.customer_id=m.customer_id
    JOIN company_members cm ON cm.company_id=x.cid AND cm.user_id=x.uid AND cm.status='active'
    JOIN users u ON u.id=cm.user_id AND u.status='active'
    JOIN crm_activities a ON a.company_id=x.cid AND a.id=m.activity_id AND a.status='active'
    CROSS JOIN LATERAL (SELECT (m.received_at AT TIME ZONE 'Asia/Shanghai')::date AS received) d
    WHERE (cm.role IN ('owner','admin') OR ct.owner_user_id=x.uid) AND m.read_at IS NULL
      AND ct.status='active' AND d.received<=x.today-x.days`,
};

export type SourceMatch = AutomationSuggestion & {
  opportunityId: number | null;
  escalate: boolean;
  taskOwnerId: number | null;
};
type Query = {
  companyId: number;
  today: string;
  userId?: number;
  kinds: TriggerKind[];
  thresholds: Partial<Record<TriggerKind, number>>;
  limit: number;
  offset?: number;
  rule?: RuleInput;
  sourceId?: number;
  taskId?: number;
};

export function visibleKinds(permissions: readonly string[], userId?: number) {
  return triggerKinds.filter(kind => (kind !== "mail_unread" || !!userId) && includesAll(permissions, triggers[kind].permissions));
}

export async function currentThresholds(db: PostgresDatabase, companyId: number, kinds: TriggerKind[]) {
  const rules = await db.prepare(`SELECT kind,threshold_days FROM growth_automation_rules
    WHERE company_id=? AND enabled`).bind(companyId).all<{ kind: TriggerKind; threshold_days: number }>();
  return Object.fromEntries(kinds.map(kind => [kind, rules.results.find(row => row.kind === kind)?.threshold_days ?? triggers[kind].days]));
}

export async function matchingSources(db: PostgresDatabase, input: Query): Promise<SourceMatch[]> {
  const { companyId, kinds, thresholds, limit, today, userId, rule, offset = 0 } = input;
  if (!kinds.length) return [];
  const args: (string | number)[] = [];
  const branches = kinds.map(kind => {
    const trigger = triggers[kind];
    args.push(companyId, today, userId ?? 0, thresholds[kind] ?? trigger.days, kind, trigger.priority);
    const eligible = rule?.action === "escalate"
      ? ` OR (e.anchor_date=m.dt AND e.rule_revision>0 AND a.status='active' AND a.task_status='open' AND a.due_date<=x.today-?::integer
          AND a.owner_user_id<>? AND NOT EXISTS (SELECT 1 FROM growth_automation_tasks z
            WHERE z.company_id=x.cid AND z.kind=x.kind AND z.source_id=m.id AND z.anchor_date=m.dt AND z.escalation))`
      : "";
    if (input.sourceId) args.push(input.sourceId);
    if (input.taskId) args.push(input.taskId);
    if (rule?.action === "escalate") args.push(rule.escalationDays, rule.supervisorId!);
    args.push(limit + offset);
    return `(WITH ctx AS (SELECT ?::integer cid,?::date today,?::integer uid,?::integer days,?::text kind,?::integer priority),
      matches(id,customer_id,owner_id,opportunity_id,dt,title,reason) AS (${sql[kind]})
      SELECT x.kind,x.priority,m.id,m.customer_id AS "customerId",m.owner_id AS "ownerUserId",
        m.opportunity_id AS "opportunityId",m.dt::text AS date,left(m.title,160) AS title,left(m.reason,240) AS reason,
        a.id AS "taskId",a.owner_user_id AS "taskOwnerId",
        CASE WHEN a.status='archived' THEN 'archived' ELSE a.task_status END AS "taskState"
      FROM matches m CROSS JOIN ctx x
      LEFT JOIN LATERAL (
        SELECT t.activity_id,t.anchor_date,t.rule_revision FROM growth_automation_tasks t
        WHERE t.company_id=x.cid AND t.kind=x.kind AND t.source_id=m.id AND NOT t.escalation
          AND (t.anchor_date=m.dt OR EXISTS (SELECT 1 FROM crm_activities prev
            WHERE prev.company_id=t.company_id AND prev.id=t.activity_id AND prev.status='active' AND prev.task_status='open'))
        ORDER BY (t.anchor_date=m.dt) DESC,t.anchor_date DESC LIMIT 1
      ) e ON true
      LEFT JOIN crm_activities a ON a.id=e.activity_id AND a.company_id=x.cid
      WHERE (m.customer_id IS NULL OR EXISTS (SELECT 1 FROM customers c WHERE c.id=m.customer_id AND c.company_id=x.cid AND c.status<>'archived'))
        ${input.sourceId ? "AND m.id=?" : ""}
        ${input.taskId ? `AND EXISTS (SELECT 1 FROM growth_automation_tasks link WHERE link.company_id=x.cid
          AND link.activity_id=? AND link.kind=x.kind AND link.source_id=m.id AND link.anchor_date=m.dt)` : ""}
        ${rule ? `AND (e.activity_id IS NULL${eligible})` : ""}
      ORDER BY ${rule ? "a.id NULLS LAST," : ""} m.dt,m.id LIMIT ?)`;
  });
  // Round-robin across risks so one long queue cannot hide other kinds.
  const result = await db.prepare(`SELECT * FROM (${branches.join(" UNION ALL ")}) v
    ORDER BY row_number() OVER (PARTITION BY kind ORDER BY ${rule ? '"taskId" NULLS LAST,' : ""} date,id),
      priority,date,kind,id LIMIT ? OFFSET ?`)
    .bind(...args, limit, offset).all<SourceMatch>();
  return result.results.map(row => ({
    ...row, target: triggers[row.kind].target, action: triggers[row.kind].action, escalate: row.taskId != null,
  }));
}

export function publicSuggestion(row: SourceMatch, permissions: readonly string[]): AutomationSuggestion {
  const crm = includesAll(permissions, ["customers.read", "crm.read"]);
  return {
    kind: row.kind, title: row.title, action: row.action, reason: row.reason, target: row.target, id: row.id,
    date: row.date, priority: row.priority, customerId: permissions.includes("customers.read") ? row.customerId : null,
    ownerUserId: crm && permissions.includes("members.read") ? row.ownerUserId : null,
    taskId: crm ? row.taskId : null, taskState: crm ? row.taskState : null,
  };
}

/** For already-authorized callers. Incoming mail additionally checks the user's current contact scope. */
export async function listAutomationSuggestions(db: PostgresDatabase, companyId: number, permissions: readonly string[],
  limit = 30, userId?: number): Promise<AutomationSuggestion[]> {
  const kinds = visibleKinds(permissions, userId);
  if (!kinds.length) return [];
  const thresholds = await currentThresholds(db, companyId, kinds);
  const rows = await matchingSources(db, { companyId, userId, kinds, thresholds, today: businessToday(),
    limit: Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 30 });
  return rows.map(row => publicSuggestion(row, permissions));
}
