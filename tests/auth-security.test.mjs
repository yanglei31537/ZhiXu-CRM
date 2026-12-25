import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { hashPassword, validatePasswordStrength, verifyPassword } from "../lib/passwords.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function source(relativePath) {
  return readFile(path.join(root, relativePath), "utf8");
}

async function routeFiles(directory = path.join(root, "app", "api")) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(entry => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? routeFiles(target) : entry.name === "route.ts" ? [target] : [];
  }));
  return nested.flat();
}

test("passwords use salted memory-hard hashes and reject weak values", async () => {
  const password = "Strong!Password-2026";
  const first = await hashPassword(password);
  const second = await hashPassword(password);

  assert.match(first, /^scrypt-v1\$N=32768,r=8,p=3\$/);
  assert.notEqual(first, second, "a unique random salt must produce different hashes");
  assert.equal(first.includes(password), false, "the encoded hash must not contain plaintext");
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword("Wrong!Password-2026", first), false);
  assert.equal(validatePasswordStrength("password", "admin").valid, false);
  assert.equal(validatePasswordStrength("Admin!Secure-Password9", "admin").valid, false);
});

test("session and tenant authorization are fail-closed", async () => {
  const [auth, schema, runtime, migration, usernameMigration] = await Promise.all([
    source("lib/auth.ts"),
    source("db/schema.ts"),
    source("db/runtime.ts"),
    source("drizzle-postgres/0002_perpetual_hellion.sql"),
    source("drizzle-postgres/0003_faulty_human_robot.sql"),
  ]);

  assert.match(auth, /randomBytes\(32\)/);
  assert.match(auth, /createHash\("sha256"\)/);
  assert.match(auth, /HttpOnly/);
  assert.match(auth, /SameSite=Lax/);
  assert.match(auth, /__Host-zhixu-session/);
  assert.match(auth, /failed_login_attempts\+1>=5/);
  assert.match(auth, /m\.company_id=\? AND m\.user_id=\? AND m\.status='active'/);
  assert.match(auth, /if \(user\.mustChangePassword\) return \{ user: userPayload, companies: \[\], roles \}/,
    "temporary-password sessions must not receive tenant invoice or banking data");

  const companyGuard = auth.slice(auth.indexOf("export async function requireCompanyPermission"), auth.indexOf("export async function requirePlatformAdmin"));
  assert.doesNotMatch(companyGuard, /globalRole\s*===\s*["']platform_admin["']/,
    "platform administrators must not bypass company membership");
  assert.match(schema, /company_members_role_check/);
  assert.match(schema, /sessions/);
  assert.match(runtime, /INITIAL_ADMIN_PASSWORD/);
  assert.match(migration, /CREATE TABLE "sessions"/);
  assert.match(migration, /password_hash/);
  assert.match(usernameMigration, /lower\("username"\)/);
});

test("every private API is authenticated and every mutation checks its origin", async () => {
  const files = await routeFiles();
  const publicReceipt = path.join("app", "api", "growth", "receipts", "respond", "route.ts");
  const publicRoutes = new Set([
    publicReceipt,
    path.join("app", "api", "health", "route.ts"),
    path.join("app", "api", "ready", "route.ts"),
  ]);
  const authenticationMarkers = /requireUser|requireCompanyPermission|requirePlatformAdmin|authenticateCredentials|revokeCurrentSession|change-password\/route/;
  const migrationMutations = new Map([
    [path.join("app", "api", "migrations", "projects", "[id]", "records", "route.ts"), "edit"],
    [path.join("app", "api", "migrations", "projects", "[id]", "mapping", "route.ts"), "mapping"],
    [path.join("app", "api", "migrations", "projects", "[id]", "validate", "route.ts"), "validate"],
    [path.join("app", "api", "migrations", "projects", "[id]", "commit", "route.ts"), "commit"],
  ]);
  const migrationGuard = await source("lib/migration-workspace-http.ts");
  const assistantGuard = await source("lib/ai-audit.ts");
  assert.match(assistantGuard, /const auth = await requireCompanyPermission\(request, companyId, "company.read"\)/);
  assert.match(assistantGuard, /const current = await requireCompanyPermission\(request, companyId, permission\)/);
  assert.match(assistantGuard, /current\.user\.id !== auth\.user\.id/);
  assert.match(assistantGuard, /auth\.permissions\.some\(grant => !current\.permissions\.includes\(grant\)\)/);
  assert.match(assistantGuard, /actor_user_id[\s\S]+scope\.companyId[\s\S]+scope\.userId/);
  assert.match(migrationGuard, /requireMutationOrigin\(request\)/);
  assert.match(migrationGuard, /requireCompanyPermission\(request, companyId, action === "commit" \? "migrations.commit" : "migrations.analyze"\)/);
  assert.ok(migrationGuard.indexOf("requireMutationOrigin(request)") < migrationGuard.indexOf("request.text()"));
  assert.ok(migrationGuard.indexOf("await requireCompanyPermission(") < migrationGuard.indexOf("await actions[action]("));
  const historicalRoutes = new Map([
    [path.join("app", "api", "migrations", "projects", "[id]", "orders", "route.ts"), "historicalOrderMigrationGet"],
    [path.join("app", "api", "migrations", "projects", "[id]", "orders", "commit", "route.ts"), "historicalOrderMigrationCommit"],
  ]);
  const historicalGuard = await source("lib/historical-order-migration-http.ts");
  assert.match(historicalGuard, /requireCompanyPermission\(request, companyId, "migrations.read"\)/);
  assert.match(historicalGuard, /requireCompanyPermission\(request, companyId, "migrations.commit"\)/);
  assert.match(historicalGuard, /"orders.read", "orders.write", "records.correct"/);
  const commitGuard = historicalGuard.slice(historicalGuard.indexOf("export async function historicalOrderMigrationCommit"));
  assert.ok(commitGuard.indexOf("requireMutationOrigin(request)") < commitGuard.indexOf("await readHistoricalOrderRequest(request)"));
  assert.ok(commitGuard.indexOf("await requireCompanyPermission(") < commitGuard.indexOf("await commitHistoricalOrderMigration("));
  const productionGuard = await source("lib/production-api.ts");
  const receiptGuard = await source("lib/purchase-receipts-http.ts");
  const cashAccountsGuard = await source("lib/cash-accounts-http.ts");
  const settlementBillsGuard = await source("lib/settlement-bills-http.ts");
  const salesReservationsGuard = await source("lib/sales-reservations-http.ts");
  assert.match(salesReservationsGuard, /requireCompanyPermission\(request, query.companyId, "orders.read"\)/);
  assert.match(salesReservationsGuard, /auth.permissions.includes\("inventory.read"\)/);
  assert.ok(salesReservationsGuard.indexOf("await requireCompanyPermission(") < salesReservationsGuard.indexOf("await getSalesReservations("));
  assert.match(settlementBillsGuard, /requireCompanyPermission\(request, input.companyId, "finance.read"\)/);
  assert.ok(settlementBillsGuard.indexOf("await requireCompanyPermission(") < settlementBillsGuard.indexOf("await getSettlementBills("));
  assert.match(cashAccountsGuard, /requireCompanyPermission\(request, query.companyId, "finance.read"\)/);
  assert.ok(cashAccountsGuard.indexOf("await requireCompanyPermission(") < cashAccountsGuard.indexOf("await getCashAccounts("));
  assert.match(receiptGuard, /requireCompanyPermission\(request, query.companyId, "suppliers.read"\)/);
  assert.match(receiptGuard, /requireCompanyPermission\(request, query.companyId, "inventory.read"\)/);
  assert.match(receiptGuard, /query.section === "bills"\) await requireCompanyPermission\(request, query.companyId, "finance.read"\)/);
  assert.ok(receiptGuard.indexOf("await requireCompanyPermission(") < receiptGuard.indexOf("await getPurchaseReceipts("));
  const recoveryGuard = await source("lib/operation-recovery-http.ts");
  const recoveryService = await source("lib/operation-recovery-service.ts");
  const recoveryPost = recoveryGuard.slice(recoveryGuard.indexOf("export async function operationRecoveryPost"));
  assert.ok(recoveryPost.indexOf("requireMutationOrigin(request)") < recoveryPost.indexOf("await readOperationRecoveryRequest(request)"));
  assert.ok(recoveryPost.indexOf("await requireUser(request)") < recoveryPost.indexOf("await stopOperationRequest("));
  assert.match(recoveryService, /m\.company_id=\? AND m\.user_id=\? AND m\.status='active' AND c\.status='active' AND u\.status='active'/);
  assert.match(recoveryService, /company_id=\? AND actor_user_id=\? AND request_id=\?/);
  const productionRead = productionGuard.slice(productionGuard.indexOf("export async function GET"), productionGuard.indexOf("export async function POST"));
  const productionWrite = productionGuard.slice(productionGuard.indexOf("export async function POST"));
  for (const handler of [productionRead, productionWrite]) {
    assert.match(handler, /requireCompanyPermission\(request, companyId, "inventory.read"\)/);
    assert.match(handler, /requireCompanyPermission\(request, companyId, "products.read"\)/);
  }
  assert.ok(productionWrite.indexOf("requireMutationOrigin(request)") < productionWrite.indexOf("await request.json()"));
  const lastGuard = productionWrite.lastIndexOf("await requireCompanyPermission(");
  assert.ok(lastGuard >= 0 && lastGuard < productionWrite.indexOf("await mutateWithFields("));
  assert.match(productionWrite, /await mutateWithFields\(await ensureDatabase\(\), companyId, entity, payload,[^\n]+\s*\(tx, base\) => mutateProduction\(tx, companyId, auth\.user, base\)/);
  assert.match(productionWrite, /"create_bom", "revise_bom", "copy_bom", "archive_bom"[\s\S]*"products.write"/);
  assert.match(productionWrite, /else await requireCompanyPermission\(request, companyId, "inventory.write"\)/);
  assert.match(productionWrite, /\["approve", "issue", "complete", "return_all_and_close"\]\.includes\(action\)[\s\S]*"inventory.approve"/);
  assert.match(productionWrite, /\["cancel", "return_all_and_close"\]\.includes\(action\)[\s\S]*"records.correct"/);

  for (const absolute of files) {
    const relative = path.relative(root, absolute);
    const content = await readFile(absolute, "utf8");
    let guardedContent = content;
    if (["", "business", "email", "paper"].some(part => relative === path.join("app","api","assistant",part,"route.ts"))) {
      assert.match(content, /import \{[^}]*\baiScopeFor\b[^}]*\} from ".+\/lib\/ai-audit"/);
      for (const handler of content.split("export async function ").slice(1)) {
        assert.match(handler, /await aiScopeFor\(request,\s*/);
        if (handler.startsWith("POST")) assert.ok(handler.indexOf("requireMutationOrigin(request)") >= 0 && handler.indexOf("requireMutationOrigin(request)") < handler.indexOf("await aiScopeFor("));
      }
      guardedContent += assistantGuard;
    }
    if (relative === path.join("app", "api", "purchasing", "receipts", "route.ts")) {
      assert.match(content.trim(), /^export \{ purchaseReceiptsGet as GET \} from "\.\.\/\.\.\/\.\.\/\.\.\/lib\/purchase-receipts-http";$/);
      guardedContent += receiptGuard;
    }
    if (relative === path.join("app", "api", "cash-accounts", "route.ts")) {
      assert.match(content.trim(), /^export \{ cashAccountsGet as GET \} from "\.\.\/\.\.\/\.\.\/lib\/cash-accounts-http";$/);
      guardedContent += cashAccountsGuard;
    }
    if (relative === path.join("app", "api", "settlement-bills", "route.ts")) {
      assert.match(content.trim(), /^export \{ settlementBillsGet as GET \} from "\.\.\/\.\.\/\.\.\/lib\/settlement-bills-http";$/);
      guardedContent += settlementBillsGuard;
    }
    if (relative === path.join("app", "api", "sales-reservations", "route.ts")) {
      assert.match(content.trim(), /^export \{ salesReservationsGet as GET \} from "\.\.\/\.\.\/\.\.\/lib\/sales-reservations-http";$/);
      guardedContent += salesReservationsGuard;
    }
    if (relative === path.join("app", "api", "operation-recovery", "route.ts")) {
      assert.match(content, /import \{ operationRecoveryPost \} from "\.\.\/\.\.\/\.\.\/lib\/operation-recovery-http"/);
      assert.match(content, /return operationRecoveryPost\(request\)/);
      guardedContent += recoveryGuard;
    }
    if (relative === path.join("app", "api", "products", "filter", "route.ts")) {
      assert.equal(content.replace(/^\/\/.*$/gm, "").trim(), 'export { GET as POST } from "../route";');
      const catalog = await source("app/api/products/route.ts");
      const get = catalog.slice(catalog.indexOf("export async function GET"), catalog.indexOf("export async function POST"));
      assert.match(get, /requireCompanyPermission\(request, companyId, entity === "suppliers" \? "suppliers.read" : "products.read"\)/);
      assert.match(get, /const filtering = request\.method === "POST";\s*if \(filtering\) \{\s*requireMutationOrigin\(request\);\s*if \(entity === "all"\) throw/);
      const guards = ["await requireCompanyPermission(", "requireMutationOrigin(request)", "engine.readFilterRequest(request)", "engine.selectCatalog(db,{...source,companyId}"];
      const offsets = guards.map(marker => get.indexOf(marker));
      assert.ok(offsets.every((offset, i) => offset >= 0 && (!i || offset > offsets[i - 1])));
      guardedContent += get;
    }
    if (relative === path.join("app", "api", "production", "route.ts")) {
      assert.match(content.trim(), /^export \{ GET, POST \} from "\.\.\/\.\.\/\.\.\/lib\/production-api";$/);
      guardedContent += productionGuard;
    }
    if (relative === path.join("app", "api", "intake", "route.ts")) {
      assert.match(content, /import \{ processIntake \} from "\.\.\/\.\.\/\.\.\/lib\/intake-service"/);
      assert.match(content, /return processIntake\(request\)/);
      const intakeGuard = await source("lib/intake-service.ts");
      assert.match(intakeGuard, /requireCompanyPermission\(request, companyId, "intake.create"\)/);
      assert.ok(intakeGuard.indexOf("await requireUser(request)") < intakeGuard.indexOf("await readBoundedFormRequest(request)"));
      guardedContent += intakeGuard;
    }
    if (migrationMutations.has(relative)) {
      assert.match(content, /import \{[^}]*migrationWorkspaceMutation[^}]*\} from "\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/lib\/migration-workspace-http"/);
      assert.ok(content.includes(`return migrationWorkspaceMutation(request, context, "${migrationMutations.get(relative)}")`));
      guardedContent += migrationGuard;
    }
    if (historicalRoutes.has(relative)) {
      const handler = historicalRoutes.get(relative);
      assert.match(content, new RegExp(`import \\{ ${handler} \\} from ".+lib/historical-order-migration-http"`));
      assert.ok(content.includes(`return ${handler}(request, context)`));
      guardedContent += historicalGuard;
    }
    if (relative === publicReceipt) {
      // Customers only hold the single-version receipt link. They have no employee session.
      assert.deepEqual([...content.matchAll(/export async function (\w+)/g)].map(m => m[1]), ["POST"]);
      const guards = ["requireMutationOrigin(request)", 'request.headers.has("origin")', "readBoundedJsonRequest(request, 8 * 1024)", "externalReceipt(await ensureDatabase(), body)"];
      for (const [i, guard] of guards.entries()) {
        assert.ok(content.indexOf(guard) >= 0 && (i === 0 || content.indexOf(guard) > content.indexOf(guards[i - 1])));
      }
      assert.match(content, /return noStore\(Response\.json\(await externalReceipt/);
      const service = (await source("lib/quotation-receipt-service.ts")).split("export async function externalReceipt(")[1];
      assert.match(service, /assertOnlyKeys\(body,/);
      assert.match(service, /token_hash=\?.+bind\(digest\(token\)\)/);
      assert.match(service, /await lockCurrent\(tx, ref\)/);
      assert.match(service, /Number\(row\.last_id\) !== Number\(link\.id\)/);
      assert.match(service, /state\(row, businessToday\(\)\) !== "issued"/);
      assert.match(service, /checkedPublicSnapshot\(link\.snapshot_json, ref\.id, ref\.revision\)/);
    }
    if (!publicRoutes.has(relative)) {
      assert.match(guardedContent, authenticationMarkers, `${relative} must authenticate the request`);
    }
    if (/export async function (?:POST|PUT|PATCH|DELETE)/.test(content)) {
      assert.match(guardedContent, /requireMutationOrigin/, `${relative} must reject cross-origin mutations`);
    }
    if (/INSERT INTO audit_logs/.test(content)) {
      assert.match(content, /actor_user_id/, `${relative} audit writes must retain an immutable user id`);
    }
  }
});

test("the client exposes login, forced password change and permission-aware member management", async () => {
  const [page, nextConfig] = await Promise.all([source("app/page.tsx"), source("next.config.ts")]);
  assert.match(page, /使用管理员分配的用户名或邮箱登录/);
  assert.match(page, /className="login-story"/);
  assert.match(page, /className="login-capabilities"/);
  assert.match(page, /欢迎回来/);
  assert.doesNotMatch(page, /login-page login-page-simple/,
    "the desktop login must retain the richer split layout");
  assert.match(page, /首次登录安全设置/);
  assert.match(page, /公司成员/);
  assert.match(page, /members\.manage/);
  assert.match(page, /memberFieldError/);
  assert.match(page, /field-error/);
  assert.match(page, /AUTH_EXPIRED_EVENT/);
  assert.match(nextConfig, /X-Frame-Options/);
  assert.match(nextConfig, /X-Content-Type-Options/);
  assert.match(nextConfig, /Strict-Transport-Security/);
});

test("member administration can link an existing identity without taking over its global credentials", async () => {
  const [members, memberById, database] = await Promise.all([
    source("app/api/members/route.ts"),
    source("app/api/members/[id]/route.ts"),
    source("db/postgres-compat.ts"),
  ]);

  assert.match(members, /existing_account_requires_link/);
  assert.match(members, /existing_account_global_fields_forbidden/);
  assert.match(members, /globalProfileChanged: false/);
  assert.doesNotMatch(members, /UPDATE users SET/,
    "adding an existing account must never modify its global profile or password");
  assert.match(memberById, /cross_company_password_reset_denied/);
  assert.match(memberById, /platform_admin_protected/);
  assert.match(memberById, /SELECT id FROM companies WHERE id=\? FOR UPDATE/,
    "member mutations must serialize on the company row");
  const deleteHandler = memberById.slice(memberById.indexOf("export async function DELETE"));
  assert.doesNotMatch(deleteHandler, /UPDATE sessions SET revoked_at/,
    "removing one company membership must not revoke sessions belonging to other tenants");
  assert.match(database, /async transaction<T>/);
});

test("bootstrap and password changes cannot mint stale privileged sessions", async () => {
  const [runtime, auth, passwordRoute, companies] = await Promise.all([
    source("db/runtime.ts"),
    source("lib/auth.ts"),
    source("app/api/auth/change-password/route.ts"),
    source("app/api/companies/route.ts"),
  ]);

  assert.match(runtime, /SELECT id FROM users WHERE global_role='platform_admin'/);
  const bootstrap = runtime.slice(runtime.indexOf("async function ensureCoreRecords"), runtime.indexOf("async function migrateLegacyBankAccounts"));
  assert.match(bootstrap, /SELECT id FROM users WHERE lower\(username\)=lower\(\?\)[\s\S]*?if \(candidate\) \{\s*throw new Error/,
    "reject every existing account, including accounts without an established password");
  assert.doesNotMatch(bootstrap, /UPDATE\s+users\b/i, "bootstrap must never promote an existing account");
  assert.match(runtime, /system-management-core-bootstrap-v2/);
  assert.match(auth, /String\(current\.password_hash \?\? ""\) !== verifiedHash/,
    "login must recheck the exact password hash while holding the user lock");
  assert.match(auth, /FROM users WHERE id=\? FOR UPDATE/);
  assert.match(auth, /reserveLoginAttempt\(request\)/);
  assert.doesNotMatch(auth, /__systemManagementLoginRates\?\.delete/,
    "a successful login must not reset the whole per-IP work budget");
  const originPolicy = auth.slice(auth.indexOf("function trustedOrigins"), auth.indexOf("function cookieSecure"));
  assert.doesNotMatch(originPolicy, /x-forwarded-host|x-forwarded-proto/i,
    "forwarded host headers must not become trusted CSRF origins");
  assert.match(passwordRoute, /UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=\? AND revoked_at IS NULL/);
  assert.match(passwordRoute, /createSession\(transaction/);
  assert.match(passwordRoute, /Set-Cookie/);
  assert.match(companies, /password_change_required/);
});

test("order and review mutations cannot bypass invoice RBAC or persist arbitrary fields", async () => {
  const [orderRoute, reviewApproval, customerRoute, reviewRoute, invoiceRoute, settlementRoute, settlementService, settlementLedger] = await Promise.all([
    source("app/api/orders/[id]/route.ts"),
    source("app/api/reviews/[id]/approve/route.ts"),
    source("app/api/customers/[id]/route.ts"),
    source("app/api/reviews/[id]/route.ts"),
    source("app/api/invoices/[id]/route.ts"),
    source("app/api/settlements/route.ts"),
    source("lib/settlement-service.ts"),
    source("lib/settlement-return-service.ts"),
  ]);

  assert.match(orderRoute, /Object\.hasOwn\(payload, "invoiceStatus"\)/,
    "general order editing must reject invoice-state changes");
  assert.match(orderRoute, /if \(paymentStatus !== String\(existing\.payment_status\)\)[^\n]+code: "payment_status_derived"[^\n]+status: 409/,
    "general order editing must reject manual payment-state changes, even for finance users");
  assert.match(settlementRoute, /requireCompanyPermission\(request, companyId, "payments\.write"\)/,
    "actual receipts and payments require the dedicated company finance permission");
  assert.match(settlementRoute, /"pay", "reverse_payment", "refund", "reverse_refund"/,
    "settlement routes must expose real ledger events rather than a payment-status setter");
  const postSettlement = settlementRoute.slice(settlementRoute.indexOf("export async function POST"));
  const financeGuard = postSettlement.lastIndexOf("await requireCompanyPermission(");
  assert.ok(financeGuard >= 0 && financeGuard < postSettlement.indexOf("await mutateWithFields("));
  assert.match(postSettlement, /await mutateWithFields\(await ensureDatabase\(\), companyId, fields, payload, key,\s*\(tx, base\) => mutateSettlements\(tx, companyId, auth\.user, base\)/,
    "authorized finance events must execute through the company-scoped settlement service");
  assert.match(settlementService, /if \(bill\.order_id\) await syncOrderPaymentStatus\(tx, companyId, Number\(bill\.order_id\)\)/,
    "receipt posting must synchronize order status inside the same ledger transaction");
  assert.match(settlementLedger, /SUM\(\$\{settlementSignedSql\}\) FROM settlement_payments p JOIN settlement_bills b/,
    "derived payment status must use actual signed ledger events including reversals and refunds");
  assert.match(settlementLedger, /WHERE b\.company_id=\? AND b\.order_id=\? AND b\.status='open'/,
    "the derived amount must be scoped to this company's source order");
  assert.match(orderRoute, /SELECT status,payment_status FROM orders WHERE id=\? AND company_id=\? FOR UPDATE/,
    "order status and payment updates must serialize with cancellation");
  assert.match(orderRoute, /locked\.status === "cancelled"/,
    "cancelled orders must never be revived by a concurrent update");
  const statusUpdate = orderRoute.match(/UPDATE orders SET[^\n]+/)?.[0] ?? "";
  assert.doesNotMatch(statusUpdate, /invoice_status/,
    "invoice status must only be changed by the dedicated invoice workflow");
  assert.match(reviewApproval, /allowedCorrectionFields/);
  assert.match(reviewApproval, /审核修正包含不允许的字段/);
  assert.doesNotMatch(reviewApproval, /\.\.\.original,\s*\.\.\.corrections/,
    "review corrections must be rebuilt from an explicit field allow-list");
  assert.match(customerRoute, /Object\.hasOwn\(payload, "status"\)/,
    "customer editing must not bypass the archive workflow");
  assert.match(reviewRoute, /payload\.status !== "rejected"/);
  assert.match(reviewRoute, /locked\.status !== "pending"/,
    "only pending reviews may transition to rejected");
  assert.match(invoiceRoute, /确认已开票时必须填写真实发票号码/,
    "issued invoices must carry a real externally supplied invoice number");
  assert.match(invoiceRoute, /FOR UPDATE OF ir,o/,
    "invoice decisions must serialize so only one finance operator can finalize a request");
  assert.match(invoiceRoute, /updatedInvoice\.meta\.changes !== 1/);
  assert.doesNotMatch(invoiceRoute, /createId\("FP"\)/);
});

test("company audit records retain immutable actor and tenant identifiers", async () => {
  const [schema, auth, orderRoute, invoiceRoute, auditMigration, orderHistory] = await Promise.all([
    source("db/schema.ts"),
    source("lib/auth.ts"),
    source("app/api/orders/[id]/route.ts"),
    source("app/api/invoices/[id]/route.ts"),
    source("drizzle-postgres/0006_chemical_shiver_man.sql"),
    source("lib/order-item-history.ts"),
  ]);
  assert.match(schema, /actorUserId: integer\("actor_user_id"\)/);
  assert.match(schema, /companyId: integer\("company_id"\)/);
  assert.match(auth, /actor_user_id/);
  assert.match(orderRoute, /loadOrderAuditSummaries\(db, Number\(order\.company_id\), id, beforeAuditId\)/);
  assert.match(orderRoute, /auth\.permissions\.includes\("audit\.read"\)/);
  assert.match(orderHistory, /WHERE company_id=\? AND entity_type='order' AND entity_id=\?/);
  assert.match(orderHistory, /\[companyId, String\(orderId\)\]/);
  assert.match(orderHistory, /WHERE id=\? AND company_id=\? AND entity_type='order' AND entity_id=\?/);
  assert.match(orderHistory, /\.bind\(Number\(row\.id\), companyId, String\(orderId\)\)/);
  assert.match(invoiceRoute, /WHERE company_id=\? AND entity_type='invoice_request'/);
  assert.match(auditMigration, /actor_user_id/);
  assert.match(auditMigration, /audit_company_created_idx/);
});

test("company profile edits validate fields and use optimistic revisions", async () => {
  const [companyRoute, companyMigration, page] = await Promise.all([
    source("app/api/companies/[id]/route.ts"),
    source("drizzle-postgres/0007_brief_bedlam.sql"),
    source("app/page.tsx"),
  ]);
  assert.match(companyRoute, /公司税号格式不正确/);
  assert.match(companyRoute, /revision=revision\+1/);
  assert.match(companyRoute, /AND revision=\? RETURNING revision/);
  assert.match(companyRoute, /payload\.clearBankAccount === true/);
  assert.match(companyMigration, /ADD COLUMN "revision"/);
  assert.match(page, /body\.revision = String\(companyFormRevision\)/);
  assert.match(page, /companyFormStale/);
  assert.match(page, /key=\{company\.id\}/);
});
