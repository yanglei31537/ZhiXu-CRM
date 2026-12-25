import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission } from "../../../../lib/auth";
import { noStore, positiveInteger } from "../../../../lib/enterprise-api-security";

const jobs = { pool: "公海分配与回收", cases: "售后超时升级", rules: "经营规则检查", decisions: "数字员工跟进" } as const;

export async function GET(request: Request) {
  try {
    const companyId = positiveInteger(new URL(request.url).searchParams.get("companyId"), "公司");
    await requireCompanyPermission(request, companyId, "company.manage");
    const db = await ensureDatabase();
    // Server-level heartbeat only. No tenant records, counts, exceptions or worker identifiers.
    const { results } = await db.prepare(`SELECT worker, last_success_at,
        CASE WHEN started_at < clock_timestamp() - interval '12 minutes' THEN '长时间未检查'
          WHEN last_finished_at IS NULL OR started_at > last_finished_at THEN '正在检查'
          WHEN last_success_at IS NULL OR last_success_at < last_finished_at THEN '等待重试'
          ELSE '正常' END AS status
      FROM growth_worker_leases`).all<{ worker: string; last_success_at: string | null; status: string }>();
    const items = Object.entries(jobs).map(([key, label]) => {
      const row = results.find(item => item.worker === key);
      return { label, status: row?.status ?? "未收到运行记录", lastSuccess: row?.last_success_at ?? null };
    });
    return noStore(Response.json({ items }));
  } catch (error) { return noStore(jsonError(error, "暂时无法读取服务状态")); }
}
