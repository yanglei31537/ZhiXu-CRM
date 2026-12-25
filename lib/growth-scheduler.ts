import { runDecisionTick } from "./decision-watch";
import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { runAutomationTick } from "./growth-automation";
import { runPoolMaintenance } from "./lead-pool";
import { escalateOverdueCases } from "./cases";

const runners = {
  decisions: async (db:PostgresDatabase) => {
    const stats=await runDecisionTick(db);
    if(stats.failed) throw new Error("部分推演跟进未完成");
  },
  pool: async (db: PostgresDatabase) => { await runPoolMaintenance(db); },
  cases: async (db: PostgresDatabase) => { await escalateOverdueCases(db); },
  rules: async (db: PostgresDatabase) => {
    const stats = await runAutomationTick(db);
    if (stats.failed) throw new Error("部分经营规则未执行成功");
  },
};

type Job = keyof typeof runners;
// The lease throttles polling across multiple replicas. The business handlers also
// lock/recheck each record, so retry after restart cannot create duplicate tasks.
export async function runGrowthJob(db: PostgresDatabase, job: Job, handler = runners[job]) {
  const token = randomUUID();
  const lease = await db.prepare(`INSERT INTO growth_worker_leases(worker,run_id,lease_until)
    VALUES (?,?::uuid,clock_timestamp()+interval '10 minutes')
    ON CONFLICT (worker) DO UPDATE SET run_id=EXCLUDED.run_id,started_at=clock_timestamp(),lease_until=EXCLUDED.lease_until
    WHERE growth_worker_leases.lease_until<=clock_timestamp() RETURNING worker`).bind(job, token).first();
  if (!lease) return "busy";
  let ok = false;
  try {
    await handler(db);
    ok = true;
  } finally {
    await db.prepare(`UPDATE growth_worker_leases SET last_finished_at=clock_timestamp(),
      last_success_at=CASE WHEN ? THEN clock_timestamp() ELSE last_success_at END,
      lease_until=clock_timestamp() + CASE WHEN ? THEN interval '4 minutes' ELSE interval '1 minute' END
      WHERE worker=? AND run_id=?::uuid`).bind(ok,ok,job,token).run();
  }
  return "done";
}

const state = globalThis as typeof globalThis & { zhixuGrowthTimer?: NodeJS.Timeout };
export function startGrowthScheduling() {
  if (state.zhixuGrowthTimer || !process.env.DATABASE_URL || process.env.ZHIXU_GROWTH_WORKER === "off") return;
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const { ensureDatabase } = await import("../db/runtime");
      const db = await ensureDatabase();
      for (const key of Object.keys(runners) as Job[]) {
        try { await runGrowthJob(db, key); }
        catch { console.warn("[经营中心] 后台检查未完成，将自动重试", key); }
      }
    } catch {
      console.warn("[经营中心] 服务尚未就绪，将自动重试");
    } finally { running = false; }
  }
  state.zhixuGrowthTimer = setInterval(() => void tick(), 60_000);
  state.zhixuGrowthTimer.unref();
  setTimeout(() => void tick(), 10_000).unref();
}
