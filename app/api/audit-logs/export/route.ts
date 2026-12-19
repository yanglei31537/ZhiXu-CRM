import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { AUDIT_LIMITS, parseAuditExport, readAuditRange } from "../../../../lib/audit-calendar";
import { auditCalendarWorkbook, auditPlainText } from "../../../../lib/audit-calendar-workbook";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { noStore } from "../../../../lib/enterprise-api-security";

export const runtime = "nodejs";
const active = new Set<number>();

async function authorize(request: Request, companyId: number) {
  const { user, permissions } = await requireCompanyPermission(request, companyId, "audit.read");
  if (!permissions.includes("reports.export")) throw new AuthError("当前账号没有下载报表的权限", 403, "export_denied");
  if (request.headers.get("X-Zhixu-Account") !== String(user.id))
    throw new AuthError("当前账号已变化，请重新打开操作日记", 403, "account_changed");
  return user;
}

export async function POST(request: Request) {
  let owner: number | undefined;
  try {
    requireMutationOrigin(request);
    const input = parseAuditExport(await readBoundedJsonRequest(request, 4096));
    const actor = await authorize(request, input.companyId);
    if (active.has(actor.id) || active.size >= 2)
      throw new AuthError("正在生成其他操作日记，请稍后再试", 429, "audit_export_busy");
    owner = actor.id;
    active.add(owner);
    const db = await ensureDatabase();
    const generated = new Date();
    const rows = await readAuditRange(db, input, request.signal);
    request.signal.throwIfAborted();
    const {dateFrom, dateTo, format} = input;
    const period = dateFrom === dateTo ? dateFrom : dateFrom + "_至_" + dateTo;
    const file = format === "txt" ? auditPlainText(input,rows,generated) : await auditCalendarWorkbook(input, rows, generated);
    if (file.byteLength > AUDIT_LIMITS.bytes)
      throw new AuthError("文件超过 8 MB，请按日期、对象或关键词分批下载。未生成不完整的文件。", 413, "audit_file_limit");
    request.signal.throwIfAborted();
    await authorize(request, input.companyId);
    // Record successful generation before returning bytes. Never audit the raw search or the exported contents.
    const audit = await db.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
      .bind(input.companyId, actor.id, actor.displayName, "export", "report", "audit-" + period, JSON.stringify({
        reportType: "操作日记 " + period, dateFrom, dateTo, rowCount: rows.length, format,
        entityFilter: input.entityFilter, keywordFiltered: !!input.query, bytes: file.byteLength,
      })).run();
    if (audit.meta.changes !== 1) throw new Error("audit_export_not_recorded");
    const filename = "操作日记_" + input.companyId + "_" + period + "." + format;
    return noStore(new Response(file, { headers: {
      "Content-Type": format === "txt" ? "text/plain; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(filename),
      "X-Export-Row-Count": String(rows.length),
      "X-Content-Type-Options": "nosniff",
    } }));
  } catch (error) {
    return noStore(jsonError(error, "操作日记生成失败，未提供下载。请稍后重试。"));
  } finally {
    if (owner !== undefined) active.delete(owner);
  }
}
