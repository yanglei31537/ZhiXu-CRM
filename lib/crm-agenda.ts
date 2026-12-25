import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { enumValue, optionalText, positiveInteger } from "./enterprise-api-security";

const BUCKETS = ["all", "overdue", "today", "week", "later", "unscheduled"] as const;
const PAGE_SIZE = 20;
export type AgendaBucket = typeof BUCKETS[number];
export type AgendaEntry = {
  entity: "opportunity" | "activity";
  id: number;
  title: string;
  customer: string;
  dueDate: string | null;
  bucket: Exclude<AgendaBucket, "all">;
};
export type Agenda = {
  companyId: number;
  ownerUserId: number;
  today: string;
  counts: Record<AgendaBucket, number>;
  rows: AgendaEntry[];
  page: number;
  pageSize: number;
};

export function parseAgendaQuery(params: URLSearchParams) {
  const allowed = new Set(["companyId", "page", "bucket", "q"]);
  for (const key of params.keys()) {
    if (!allowed.delete(key)) throw new AuthError("跟进筛选条件不支持或重复", 400, "invalid_crm_agenda_filter");
  }
  const companyId = positiveInteger(params.get("companyId"), "公司");
  const bucket = enumValue(params.get("bucket") ?? "all", BUCKETS, "跟进时间");
  const page = positiveInteger(params.get("page") ?? 1, "页码");
  const q = optionalText(params.get("q"), "搜索词", 120);
  if (page > 1_000_000 || q.includes("\0")) throw new AuthError("跟进筛选条件无效", 400, "invalid_crm_agenda_filter");
  return { companyId, bucket, page, q };
}

type QueryRow = {
  total: number; overdue: number; today: number; week: number; later: number; unscheduled: number;
  entity: AgendaEntry["entity"]; id: number | null; title: string; customer: string;
  due_date: string | null; bucket: AgendaEntry["bucket"];
};

/** One snapshot for every counter and the selected page. No notes or financial fields leave the server. */
export async function getCrmAgenda(db: PostgresDatabase, ownerUserId: number, input: ReturnType<typeof parseAgendaQuery>): Promise<Agenda> {
  const { companyId, page, bucket, q } = input;
  const today = businessToday();
  const pattern = `%${q.replace(/[!%_]/g, character => `!${character}`)}%`;
  const result = await db.prepare(`
    WITH entries AS (
      SELECT 'opportunity' AS entity, o.id, o.title, COALESCE(c.name, o.prospect_name) AS customer, o.next_follow_up_date AS due_date
      FROM crm_opportunities o
      LEFT JOIN customers c ON c.company_id=o.company_id AND c.id=o.customer_id
      WHERE o.company_id=? AND o.owner_user_id=? AND o.status='active' AND o.stage NOT IN ('won','lost')
        AND NOT EXISTS (SELECT 1 FROM crm_pool_entries p WHERE p.company_id=o.company_id
          AND p.opportunity_id=o.id AND p.retired_at IS NULL AND p.owner_user_id IS NULL)
      UNION ALL
      SELECT 'activity', a.id, a.subject, COALESCE(c.name, linked.prospect_name, ''), a.due_date
      FROM crm_activities a
      LEFT JOIN customers c ON c.company_id=a.company_id AND c.id=a.customer_id
      LEFT JOIN crm_opportunities linked ON linked.company_id=a.company_id AND linked.id=a.opportunity_id
        AND linked.owner_user_id=a.owner_user_id AND linked.status='active'
      WHERE a.company_id=? AND a.owner_user_id=? AND a.status='active' AND a.kind='task' AND a.task_status='open'
    ), filtered AS (
      SELECT entries.*, CASE
        WHEN due_date IS NULL THEN 'unscheduled'
        WHEN due_date < ?::date THEN 'overdue'
        WHEN due_date = ?::date THEN 'today'
        WHEN due_date <= ?::date + 7 THEN 'week'
        ELSE 'later' END AS bucket
      FROM entries
      ${q ? "WHERE title ILIKE ? ESCAPE '!' OR customer ILIKE ? ESCAPE '!'" : ""}
    ), totals AS (
      SELECT COUNT(*) AS total,
        COUNT(*) FILTER (WHERE bucket='overdue') AS overdue,
        COUNT(*) FILTER (WHERE bucket='today') AS today,
        COUNT(*) FILTER (WHERE bucket='week') AS week,
        COUNT(*) FILTER (WHERE bucket='later') AS later,
        COUNT(*) FILTER (WHERE bucket='unscheduled') AS unscheduled
      FROM filtered
    ), chosen AS (
      SELECT * FROM filtered ${bucket === "all" ? "" : "WHERE bucket=?"}
      ORDER BY due_date ASC NULLS LAST, entity, id LIMIT ? OFFSET ?
    )
    SELECT totals.*, chosen.* FROM totals LEFT JOIN chosen ON true
    ORDER BY chosen.due_date ASC NULLS LAST, chosen.entity, chosen.id
  `).bind(companyId, ownerUserId, companyId, ownerUserId, today, today, today,
    ...(q ? [pattern, pattern] : []), ...(bucket === "all" ? [] : [bucket]), PAGE_SIZE, (page - 1) * PAGE_SIZE).all<QueryRow>();
  const { total, overdue, today: dueToday, week, later, unscheduled } = result.results[0];
  return {
    companyId, ownerUserId, today, page, pageSize: PAGE_SIZE,
    counts: { all: Number(total), overdue: Number(overdue), today: Number(dueToday), week: Number(week), later: Number(later), unscheduled: Number(unscheduled) },
    rows: result.results.flatMap(row => row.id == null ? [] : [{
      id: Number(row.id), entity: row.entity, title: row.title, customer: row.customer, dueDate: row.due_date, bucket: row.bucket,
    }]),
  };
}
