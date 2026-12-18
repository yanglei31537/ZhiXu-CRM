import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

test("platform administrators can create an isolated company from the real company gate", async () => {
  const [page, route] = await Promise.all([
    source("app/page.tsx"),
    source("app/api/companies/route.ts"),
  ]);

  assert.match(page, /function CreateCompanyDialog/);
  assert.match(page, /session\.user\.globalRole === "platform_admin"/);
  assert.match(page, /apiFetch\("\/api\/companies", \{ method: "POST"/);
  assert.match(page, /await loadSession\(\)/,
    "the company list and membership permissions must be reloaded after creation");
  assert.match(page, /sessionStorage\.setItem\("zhixu-company-id", String\(companyId\)\)/);

  assert.match(route, /requireMutationOrigin\(request\)/);
  assert.match(route, /requirePlatformAdmin\(request\)/);
  assert.match(route, /db\.transaction\(async transaction/);
  assert.match(route, /INSERT INTO company_members \(company_id,user_id,role,status\) VALUES \(\?,\?,'owner','active'\)/);
  assert.match(route, /INSERT INTO system_settings/);
  assert.match(route, /INSERT INTO audit_logs/);
  assert.match(route, /bankAccount\.length > 128/);
  assert.match(route, /公司资料格式不正确/);
  assert.match(route, /encryptSecret\(bankAccount\)/);
  assert.doesNotMatch(route, /company:\s*\{[^}]*bankAccount/,
    "company creation responses must not disclose the submitted bank account");
});

test("notification reads are tenant and user scoped without changing source records", async () => {
  const [route, schema, migration] = await Promise.all([
    source("app/api/notifications/route.ts"),
    source("db/schema.ts"),
    source("drizzle-postgres/0020_notification_receipts.sql"),
  ]);

  assert.match(route, /requireCompanyPermission\(request, companyId, "company\.read"\)/);
  assert.match(route, /requireMutationOrigin\(request\)/);
  assert.match(route, /auth\.user\.id/);
  assert.doesNotMatch(route, /payload\.userId/);
  assert.match(route, /notificationKeyPattern/);
  assert.match(route, /allowedKeys\.has\(key\)/,
    "a user may only mark currently visible notifications as read");
  assert.match(route, /WHERE company_id=\? AND user_id=\? AND notification_key IN/);
  assert.match(route, /ON CONFLICT \(company_id,user_id,notification_key\) DO UPDATE/);
  assert.match(route, /permissions\.includes\("reviews\.approve"\)/);
  assert.match(route, /permissions\.includes\("records\.correct"\)/);
  assert.match(route, /permissions\.includes\("invoices\.issue"\)/);
  assert.match(route, /ir\.requested_at/);
  assert.match(route, /staleKeys/);
  assert.match(route, /eventVersion/);
  assert.match(route, /Number\(left\.read\) - Number\(right\.read\)/,
    "unread notifications must be returned before already-read overflow items");
  assert.match(route, /const unreadCount = allItems\.filter/);
  assert.match(route, /"Cache-Control": "private, no-store, max-age=0"/);

  assert.match(schema, /notificationReceipts = pgTable\("notification_receipts"/);
  assert.match(schema, /notification_receipts_company_user_key_uidx/);
  assert.match(migration, /CREATE TABLE "notification_receipts"/);
  assert.match(migration, /UNIQUE INDEX "notification_receipts_company_user_key_uidx"/);
  assert.doesNotMatch(route, /DELETE FROM review_tasks|DELETE FROM customers|DELETE FROM orders|DELETE FROM invoice_requests/,
    "reading a notification must not mutate or delete its source business record");
});

test("the bell opens a live notification center with polling and actionable destinations", async () => {
  const [page, styles] = await Promise.all([
    source("app/page.tsx"),
    source("app/globals.css"),
  ]);

  assert.match(page, /function NotificationCenter/);
  assert.match(page, /apiFetch\(`\/api\/notifications\?companyId=\$\{company\.id\}`/);
  assert.match(page, /window\.setInterval\(refreshVisible, 60_000\)/);
  assert.match(page, /document\.addEventListener\("visibilitychange", refreshVisible\)/);
  assert.match(page, /全部已读/);
  assert.match(page, /navigate\(item\.section\)/);
  assert.match(page, /<NotificationCenter navigate=\{navigate\} \/>/);
  assert.match(page, /const hasUnread = unreadCount > 0/);
  assert.doesNotMatch(page, /const hasUnread = hasMore \|\|/);
  assert.match(styles, /\.notification-panel/);
  assert.match(styles, /\.notification-count/);
  assert.match(styles, /\.notification-list/);
});
