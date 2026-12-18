import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  dashboardGreeting,
  DEFAULT_BUSINESS_TIME_ZONE,
  formatDashboardDate,
} from "../lib/dashboard-time.ts";

test("dashboard date follows the configured China business timezone across midnight", () => {
  assert.equal(DEFAULT_BUSINESS_TIME_ZONE, "Asia/Shanghai");
  assert.equal(
    formatDashboardDate(new Date("2026-07-13T15:59:59.000Z")),
    "2026年7月13日 · 星期一",
  );
  assert.equal(
    formatDashboardDate(new Date("2026-07-13T16:00:00.000Z")),
    "2026年7月14日 · 星期二",
  );
});

test("dashboard greeting follows the same timezone instead of a fixed afternoon label", () => {
  assert.equal(dashboardGreeting(new Date("2026-07-14T00:00:00.000Z")), "早上好");
  assert.equal(dashboardGreeting(new Date("2026-07-14T05:00:00.000Z")), "中午好");
  assert.equal(dashboardGreeting(new Date("2026-07-14T13:00:00.000Z")), "晚上好");
});

test("dashboard clock is live and no longer contains the stale hard-coded date", async () => {
  const page = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /2026年7月11日 · 星期六/);
  assert.doesNotMatch(page, /title=\{`下午好/);
  assert.match(page, /function useDashboardClock\(\)/);
  assert.match(page, /window\.setInterval\(updateWhenVisible, 60_000\)/);
  assert.match(page, /document\.addEventListener\("visibilitychange", updateWhenVisible\)/);
  assert.match(page, /formatDashboardDate\(now, DEFAULT_BUSINESS_TIME_ZONE\)/);
  assert.match(page, /dashboardGreeting\(now, DEFAULT_BUSINESS_TIME_ZONE\)/);
});
