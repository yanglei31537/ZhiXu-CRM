export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { startInboxPolling } = await import("./lib/customer-inbox-sync");
  startInboxPolling();
  const { startGrowthScheduling } = await import("./lib/growth-scheduler");
  startGrowthScheduling();
}
