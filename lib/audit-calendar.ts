import type { PostgresDatabase } from "../db/postgres-compat";
import { presentAuditLog, type AuditLogItem } from "./audit-log";
import { isStrictCalendarDate } from "./business-date";
import { AuthError } from "./auth";
import { assertOnlyKeys, optionalText, plainObject, positiveInteger } from "./enterprise-api-security";

export const AUDIT_LIMITS = { rows: 10000, scan: 100000, bytes: 8 * 1024 * 1024 } as const;
const pageSize = 500;

export function parseAuditExport(input: unknown) {
  const body = plainObject(input);
  assertOnlyKeys(body, ["companyId", "dateFrom", "dateTo", "month", "format", "query", "entityFilter"]);
  if (typeof body.companyId !== "number") throw new AuthError("请选择当前公司", 400, "invalid_company");
  const companyId = positiveInteger(body.companyId, "公司");
  // Previous desktop clients sent only a month. Never silently ignore explicit dates.
  let {dateFrom, dateTo} = body;
  if (body.month !== undefined) {
    const month = body.month;
    if (dateFrom !== undefined || dateTo !== undefined || typeof month !== "string" || !/^(?:19|20|21)\d\d-(?:0[1-9]|1[0-2])$/.test(month))
      throw new AuthError("请使用起止日期，或单独选择月份",400,"invalid_month");
    dateFrom = month + "-01";
    const [year, index] = month.split("-").map(Number);
    dateTo = new Date(Date.UTC(year,index,0)).toISOString().slice(0,10);
  }
  if (!isStrictCalendarDate(dateFrom) || !isStrictCalendarDate(dateTo) || dateFrom > dateTo)
    throw new AuthError("请选择有效的起止日期，开始日期不能晚于结束日期。",400,"invalid_audit_range");
  const format = body.format === undefined ? "xlsx" : body.format;
  if (format !== "xlsx" && format !== "txt") throw new AuthError("请选择 TXT 或 Excel。",400,"invalid_export_format");
  const query = optionalText(body.query, "搜索关键词", 100);
  const entityFilter = optionalText(body.entityFilter, "对象类型", 64) || "all";
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(entityFilter)) throw new AuthError("请选择有效的对象类型", 400, "invalid_entity");
  return { companyId, dateFrom, dateTo, format, query, entityFilter };
}
export type AuditRange = ReturnType<typeof parseAuditExport>;

// Keyset pages share a snapshot. Filter the projected UI text, not private detail JSON.
// An exclusive next-day boundary keeps fractional seconds on the final day, in Beijing time.
export async function readAuditRange(db: PostgresDatabase, input: AuditRange, signal: AbortSignal) {
  const { companyId, dateFrom, dateTo, entityFilter } = input;
  const search = input.query.toLowerCase();
  const result: AuditLogItem[] = [];
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout = '30s'").run();
    let cursor: [string, number] | undefined;
    let scanned = 0;
    for (;;) {
      signal.throwIfAborted();
      const page = await tx.prepare(`SELECT a.id, a.company_id, a.actor_user_id, a.actor, a.action, a.entity_type,
        a.entity_id, a.detail_json, a.created_at, c.name AS company_name, COALESCE(u.username,'') AS actor_username
        FROM audit_logs a JOIN companies c ON c.id=a.company_id LEFT JOIN users u ON u.id=a.actor_user_id
        WHERE a.company_id=? AND a.created_at >= (?::timestamp AT TIME ZONE 'Asia/Shanghai')
          AND a.created_at < ((?::timestamp + interval '1 day') AT TIME ZONE 'Asia/Shanghai')
          ${entityFilter === "all" ? "" : "AND a.entity_type=?"}
          ${cursor ? "AND (a.created_at,a.id) > (?::timestamptz,?::integer)" : ""}
        ORDER BY a.created_at, a.id LIMIT ?`)
        .bind(companyId, dateFrom, dateTo, ...(entityFilter === "all" ? [] : [entityFilter]), ...(cursor ?? []), pageSize)
        .all<Record<string, unknown>>();
      for (const row of page.results) {
        if (++scanned > AUDIT_LIMITS.scan) throw new AuthError("所选时段待核对记录超过 10 万条，请缩短日期范围或按对象筛选。未生成不完整的文件。", 413, "audit_scan_limit");
        const item = presentAuditLog(row);
        if (item.companyId !== companyId || !item.id || !item.createdAt || (entityFilter !== "all" && item.entityType !== entityFilter))
          throw new Error("audit_scope_mismatch");
        // pg returns the original timestamp string, including sub-millisecond precision.
        cursor = [item.createdAt, item.id];
        if (search && ![item.actor, item.actorUsername, item.summary, item.entityId].join(" ").toLowerCase().includes(search)) continue;
        if (result.length >= AUDIT_LIMITS.rows) throw new AuthError("匹配记录超过 1 万条，请按日期、对象或关键词分批下载。未生成不完整的文件。", 413, "audit_row_limit");
        result.push(item);
      }
      if (page.results.length < pageSize) break;
    }
    if (!result.length) throw new AuthError("所选时段和筛选条件下没有操作记录，请调整日期或筛选。", 422, "empty_audit_range");
    return result;
  });
}
