import { ensureDatabase, getPostgresPool } from "../../../db/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const startedAt = performance.now();
  try {
    // Readiness means the current release can actually serve traffic. Running
    // initialization here applies pending migrations under the advisory lock
    // before a load balancer or Windows service monitor marks the node ready.
    await ensureDatabase();
    await getPostgresPool().query("SELECT 1");
    return Response.json(
      {
        status: "ready",
        database: "ok",
        latencyMs: Math.round(performance.now() - startedAt),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const requestId = crypto.randomUUID();
    console.error(`[${requestId}] PostgreSQL 就绪检查失败`, error);
    return Response.json(
      { status: "not_ready", database: "unavailable", requestId },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
