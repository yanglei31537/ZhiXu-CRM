import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  ONE_CLICK_MAINTENANCE_ACTIONS,
  oneClickMaintenanceAction,
} from "../lib/maintenance-one-click-policy.ts";

const source = relative => readFile(new URL(`../${relative}`, import.meta.url), "utf8");

test("host diagnostics never query business or account tables", async () => {
  const agent = await source("lib/maintenance-agent.ts");
  for (const table of ["review_tasks", "orders", "invoice_requests", "invoice_reconciliations", "customers", "company_members", "sessions", "users", "service_configs"]) {
    assert.doesNotMatch(agent, new RegExp(`\\b(?:FROM|JOIN|UPDATE|INSERT\\s+INTO|DELETE\\s+FROM)\\s+${table}\\b`, "i"));
  }
  assert.match(agent, /SELECT 1 AS ok/);
  assert.doesNotMatch(agent, /pendingReviews|activeMembers|lockedUsers|workload:|security:|integrations:/);
  assert.doesNotMatch(agent, /api_key_encrypted|decryptSecret|service_configs/);
});

test("dependency, service, port and DNS probes use fixed local targets", async () => {
  const agent = await source("lib/maintenance-agent.ts");
  assert.match(agent, /nodeVersionSupported[\s\S]*major > 22 \|\| \(major === 22 && minor >= 13\)/);
  assert.match(agent, /function fixedPowerShellExecutable\(\)[\s\S]*process\.env\.SystemRoot[\s\S]*\/\^C:\\\\Windows\$\/i[\s\S]*System32\\\\WindowsPowerShell\\\\v1\.0\\\\powershell\.exe/);
  assert.match(agent, /function fixedServiceControlExecutable\(\)[\s\S]*process\.env\.SystemRoot[\s\S]*\/\^C:\\\\Windows\$\/i[\s\S]*System32\\\\sc\.exe/);
  assert.match(agent, /statfs\(\/\* turbopackIgnore: true \*\/ "C:\\\\"\)/);
  assert.match(agent, /FIXED_SERVICES[\s\S]*ZhiXuPostgreSQL[\s\S]*ZhiXuApp[\s\S]*ZhiXuCaddy/);
  assert.match(agent, /FIXED_PORTS[\s\S]*port: 3000[\s\S]*port: 5432[\s\S]*port: 443/);
  assert.match(agent, /execFile\(\/\* turbopackIgnore: true \*\/ executable, \["query", serviceName\]/);
  assert.match(agent, /execFile\(\/\* turbopackIgnore: true \*\/ executable, \[/);
  assert.ok((agent.match(/shell: false/g) ?? []).length >= 2);
  assert.match(agent, /timeout: PROBE_TIMEOUT_MS/);
  assert.match(agent, /maxBuffer: COMMAND_OUTPUT_LIMIT/);
  assert.match(agent, /exitCode === 1060 \|\| \/\(\?:FAILED\\s\+1060/);
  assert.match(agent, /import \{ execFile \} from "node:child_process"/);
  assert.doesNotMatch(agent, /import\s*\{[^}]*\bexec\b[^}]*\}\s*from\s*"node:child_process"/);
  assert.doesNotMatch(agent, /\bchildProcess\.(?:exec|spawn)\s*\(|\bspawn\s*\(/);
  assert.match(agent, /managedWindowsInstallation = environment\.toLocaleLowerCase\(\) === "production" && !demoMode/);
  assert.match(agent, /overview\.eligibleActions = managedWindowsInstallation \? eligibleMaintenanceActions\(overview\) : \[\]/);
  assert.match(agent, /overview\.oneClickAction = managedWindowsInstallation \? oneClickMaintenanceAction\(overview\) : null/);
});

test("maintenance scans are local-only and removed interaction fields fail closed", async () => {
  const [route, agent, page] = await Promise.all([
    source("app/api/maintenance/route.ts"),
    source("lib/maintenance-agent.ts"),
    source("app/page.tsx"),
  ]);
  const getHandler = section(route, "export async function GET", "export async function POST");
  assert.match(getHandler, /collectMaintenanceOverview\(companyId\)/);
  assert.match(getHandler, /loadRecentRuns\(companyId\)/);
  assert.doesNotMatch(getHandler, /\bgenerateMaintenanceReport\s*\(|\bcallDashScope\s*\(|\bdecryptSecret\s*\(/);

  const postHandler = section(route, "export async function POST", "async function loadRecentRuns");
  assert.match(route, /const allowedPostFields = new Set\(\["companyId"\]\)/);
  assert.match(postHandler, /if \("mode" in payload \|\| "question" in payload\) \{[\s\S]*code: "maintenance_interaction_removed"[\s\S]*status: 410/);
  assert.match(postHandler, /const overview = await collectMaintenanceOverview\(companyId\)/);
  assert.match(postHandler, /const report = generateLocalMaintenanceReport\(overview\)/);
  assert.match(postHandler, /mode: "one_click_preflight"/);
  assert.match(postHandler, /aiUsed: false/);
  assert.match(postHandler, /provider: "rules"/);
  assert.doesNotMatch(postHandler, /payload\.(?:mode|question)|\bgenerateMaintenanceReport\s*\(|\bcallDashScope\s*\(|chat\/completions|Authorization\s*:/);

  const collection = section(agent, "export async function collectMaintenanceOverview", "export function reserveMaintenanceScan");
  assert.doesNotMatch(collection, /\bgenerateMaintenanceReport\s*\(|\bcallDashScope\s*\(|\bdecryptSecret\s*\(|service_configs/);
  const localReport = section(agent, "export function generateLocalMaintenanceReport", "function limitedHostText");
  assert.match(localReport, /aiUsed:\s*false/);
  assert.match(localReport, /provider:\s*"rules"/);
  assert.match(localReport, /model:\s*"内置主机规则巡检"/);
  for (const forbiddenCall of ["fetch", "callDashScope", "activeAgentConfig", "decryptSecret", "ensureDatabase", "validateResolvedServiceUrlSecurity"]) {
    assert.doesNotMatch(localReport, new RegExp(`\\b${forbiddenCall}\\s*\\(`));
  }
  assert.equal((agent.match(/\bfetch\s*\(/g) ?? []).length, 1);
  assert.match(agent, /fetch\("http:\/\/127\.0\.0\.1:3000\/api\/ready"/);
  assert.doesNotMatch(agent, /callDashScope|activeAgentConfig|decryptSecret|api_key_encrypted|service_configs|chat\/completions|Authorization|Bearer\s/);
  assert.doesNotMatch(route, /generateMaintenanceReport|maintenanceQuestionHash|normalizeMaintenanceQuestion|decryptSecret|service_configs/);

  const maintenancePage = section(page, "function MaintenanceAgentPage()", "function maintenanceState(");
  assert.match(maintenancePage, /本机程序巡检[\s\S]*不调用云端 AI/);
  assert.doesNotMatch(maintenancePage, /runAgent\(|AI 问答|发送 AI|maintenance-cloud-note|maintenance-quick-actions|maintenance-messages|maintenance-composer|mode:\s*"ask"|question/);
});

test("deterministic eligibility never uses PostgreSQL failure as an automatic repair trigger", async () => {
  const actions = await source("lib/maintenance-actions.ts");
  const eligibility = section(actions, "export function eligibleMaintenanceActions", "export function maintenanceSnapshotHash");
  assert.match(eligibility, /databaseServiceUnsafe[\s\S]*service_stopped_database[\s\S]*service_missing_database[\s\S]*database_select_failed[\s\S]*database_port_unreachable/);
  assert.match(eligibility, /webServiceStopped && !databaseServiceUnsafe/);
  assert.match(eligibility, /webServiceStopped && !databaseServiceUnsafe && !hasMissingService && !hasUnstableService/);
  assert.match(eligibility, /!databaseServiceUnsafe && !hasMissingService && !hasStoppedService && !hasUnstableService/);
  const restartList = eligibility.slice(eligibility.indexOf("!databaseServiceUnsafe"));
  assert.match(restartList, /readiness_failed[\s\S]*app_port_unreachable[\s\S]*https_port_unreachable/);
  assert.doesNotMatch(restartList, /database_port_unreachable/);
});

test("one-click handling uses one server selector, prepares one fixed action, and never bypasses confirmation", async () => {
  const [policy, agent, page, prepareOneClick] = await Promise.all([
    source("lib/maintenance-one-click-policy.ts"),
    source("lib/maintenance-agent.ts"),
    source("app/page.tsx"),
    source("app/api/maintenance/actions/one-click/prepare/route.ts"),
  ]);
  assert.match(policy, /ONE_CLICK_MAINTENANCE_ACTIONS[\s\S]*"stack\.start"[\s\S]*"dns\.flush"[\s\S]*"stack\.restart"/);
  assert.doesNotMatch(ONE_CLICK_MAINTENANCE_ACTIONS.join(","), /diagnostics\.export/);
  assert.match(policy, /findingCodes\.every\(code => START_FINDINGS\.has\(code\)\)/);
  assert.match(policy, /findingCodes\.every\(code => RESTART_FINDINGS\.has\(code\)\)/);
  for (const blocker of ["unsupported_host_platform", "node_runtime_outdated", "system_disk_low", "host_memory_low", "database_select_failed", "service_unstable_application"]) {
    assert.doesNotMatch(policy, new RegExp(`["']${blocker}["']`));
  }
  assert.match(agent, /overview\.oneClickAction = managedWindowsInstallation \? oneClickMaintenanceAction\(overview\) : null/);
  assert.match(agent, /recommendedAction: overview\.oneClickAction/);
  assert.doesNotMatch(agent, /maintenanceExplanationMatchesOneClickAction|parseAgentOutput|recommendedAction:\s*parsed/);
  const localScan = section(page, "async function runLocalMaintenanceScan()", "async function prepareMaintenanceAction(");
  assert.match(localScan, /apiFetch\("\/api\/maintenance"/);
  assert.match(localScan, /body: JSON\.stringify\(\{ companyId: company\.id \}\)/);
  assert.doesNotMatch(localScan, /mode|question|ask|\/api\/maintenance\/actions\/execute|executeMaintenanceAction\(/);
  const handler = section(page, "async function handleOneClickMaintenance()", "function closePreparedMaintenancePlan()");
  assert.match(handler, /await runLocalMaintenanceScan\(\)/);
  assert.match(handler, /maintenanceOneClickAction\(result\.overview\)/);
  assert.match(handler, /can\("maintenance\.execute"\)/);
  assert.match(handler, /await prepareOneClickMaintenanceAction\(\)/);
  assert.doesNotMatch(handler, /\/api\/maintenance\/actions\/execute|executeMaintenanceAction\(/);
  assert.match(prepareOneClick, /allowedFields = new Set\(\["companyId"\]\)/);
  assert.match(prepareOneClick, /const overview = await collectMaintenanceOverview\(companyId\)/);
  assert.match(prepareOneClick, /const action = oneClickMaintenanceAction\(overview\)/);
  assert.doesNotMatch(prepareOneClick, /payload\.action/);
  assert.match(page, /一键处理系统问题[\s\S]*服务端确定性匹配单个固定修复[\s\S]*一键处理/);
  assert.match(page, /confirmation\.trim\(\) !== preparedPlan\.confirmationPhrase/);
});

test("one-click selector behavior fails closed for blockers and mixed root causes", () => {
  const overview = (...codes) => ({ findings: codes.map(code => ({ code })) });
  assert.equal(oneClickMaintenanceAction(overview()), null);
  assert.equal(oneClickMaintenanceAction(overview("dns_resolution_failed")), "dns.flush");
  assert.equal(oneClickMaintenanceAction(overview("readiness_failed")), "stack.restart");
  assert.equal(oneClickMaintenanceAction(overview("app_port_unreachable", "https_port_unreachable")), "stack.restart");
  assert.equal(oneClickMaintenanceAction(overview("service_stopped_application")), "stack.start");
  assert.equal(oneClickMaintenanceAction(overview("service_stopped_https_proxy", "https_port_unreachable", "readiness_failed")), "stack.start");

  for (const blocker of [
    "unsupported_host_platform",
    "node_runtime_outdated",
    "powershell_unavailable",
    "system_disk_low",
    "system_disk_unavailable",
    "host_memory_low",
    "database_select_failed",
    "database_port_unreachable",
    "service_missing_application",
    "service_unstable_application",
    "future_unknown_finding",
  ]) {
    assert.equal(oneClickMaintenanceAction(overview(blocker)), null, blocker);
    assert.equal(oneClickMaintenanceAction(overview("readiness_failed", blocker)), null, `restart + ${blocker}`);
  }

  assert.equal(oneClickMaintenanceAction(overview("dns_resolution_failed", "readiness_failed")), null);
  assert.equal(oneClickMaintenanceAction(overview("dns_resolution_failed", "database_select_failed")), null);
  assert.equal(oneClickMaintenanceAction(overview("service_stopped_application", "service_unstable_https_proxy")), null);
  assert.equal(oneClickMaintenanceAction({ findings: [{ code: "unmanaged_windows_services", severity: "info" }, { code: "dns_resolution_failed", severity: "warning" }] }), "dns.flush");
});

test("plans are frozen, user-bound, short-lived, idempotent and globally host-serialized", async () => {
  const actions = await source("lib/maintenance-actions.ts");
  assert.match(actions, /const PLAN_TTL_MS = 5 \* 60_000/);
  assert.match(actions, /const RESTART_COOLDOWN_MS = 15 \* 60_000/);
  assert.match(actions, /const HOST_ACTION_COOLDOWN_MS = 2 \* 60_000/);
  assert.match(actions, /Number\(row\.actor_user_id\) !== input\.actorUserId/);
  assert.match(actions, /String\(row\.idempotency_key\) !== input\.idempotencyKey/);
  assert.match(actions, /maintenanceSnapshotHash\(input\.overview\) !== String\(row\.snapshot_hash\)/);
  assert.match(actions, /FOR UPDATE/);
  assert.match(actions, /INTERVAL '15 minutes'/);
  assert.match(actions, /pg_advisory_xact_lock\(hashtext\('system-management-maintenance-stack-restart-v1'\)\)/);
  assert.match(actions, /pg_advisory_xact_lock\(hashtext\('system-management-maintenance-host-action-v1'\)\)/);
  assert.match(actions, /status='queued' AND id<>\? LIMIT 1/);
  assert.match(actions, /action=\? AND status='completed'[\s\S]*INTERVAL '2 minutes'/);
  assert.doesNotMatch(actions, /WHERE company_id=\? AND action='stack\.restart'/);
  assert.doesNotMatch(actions, /UUID_PATTERN\.test\(String\(row\.broker_job_id[\s\S]{0,120}\? String\(row\.broker_job_id\) : randomUUID\(\)/);
  assert.match(actions, /const jobId = randomUUID\(\);/);
  assert.match(actions, /const issuedAt = persistedPlan \? isoOrEmpty\(persistedPlan\.queued_at\) : ""/);
  assert.match(actions, /status='expired',broker_job_id=NULL,queued_at=NULL,[\s\S]*completed_at=NULL,result_code=''/);
  assert.match(actions, /confirmationPhrase: isMine \? maintenanceConfirmationPhrase\(action\) : ""/);
  assert.match(actions, /idempotencyKey: isMine \? String\(row\.idempotency_key/);
});

test("broker protocol matches the fixed flat inbox/response contract", async () => {
  const actions = await source("lib/maintenance-actions.ts");
  assert.match(actions, /path\.join\(\/\* turbopackIgnore: true \*\/ root, "inbox"\)/);
  assert.match(actions, /path\.join\(\/\* turbopackIgnore: true \*\/ root, "responses"\)/);
  assert.match(actions, /type BrokerRequest = \{[\s\S]*version: 1;[\s\S]*requestId: string;[\s\S]*action: MaintenanceAction;[\s\S]*issuedAt: string;[\s\S]*expiresAt: string;[\s\S]*hmacSha256: string;/);
  assert.match(actions, /type BrokerResult = \{[\s\S]*status: "succeeded" \| "manual_required" \| "rejected";[\s\S]*code: string;[\s\S]*completedAt: string;[\s\S]*hmacSha256: string;/);
  assert.match(actions, /\[value\.version, value\.requestId, value\.action, value\.issuedAt, value\.expiresAt\]\.join\("\\n"\)/);
  assert.match(actions, /\[value\.version, value\.requestId, value\.action, value\.status, value\.code, value\.completedAt\]\.join\("\\n"\)/);
  assert.match(actions, /\[value\.version, value\.brokerId, value\.generatedAt, value\.expiresAt\]\.join\("\\n"\)/);
  assert.match(actions, /Buffer\.from\(encodedKey, "base64"\)/);
  assert.match(actions, /key\.length < 32 \|\| key\.length > 128/);
  assert.match(actions, /assertExactKeys/);
  assert.doesNotMatch(actions, /node:child_process|execFile|\bspawn\s*\(/);
  assert.equal(actions.includes("SignedEnvelope"), false);
  assert.doesNotMatch(actions, /\bdetails\s*:/);
  assert.doesNotMatch(actions, /\bmessage\s*:\s*result\./);
  assert.doesNotMatch(actions, /JSON\.stringify\(\s*\{\s*payload\s*:/);
});

test("maintenance action enum and confirmation phrases are closed", async () => {
  const actions = await source("lib/maintenance-actions.ts");
  const enumSection = section(actions, "export const MAINTENANCE_ACTIONS", "] as const;");
  assert.deepEqual([...enumSection.matchAll(/"([a-z.]+)"/g)].map(match => match[1]), [
    "diagnostics.export",
    "dns.flush",
    "stack.start",
    "stack.restart",
  ]);
  assert.match(actions, /"diagnostics\.export": "导出脱敏诊断"/);
  assert.match(actions, /"dns\.flush": "刷新DNS缓存"/);
  assert.match(actions, /"stack\.start": "启动系统服务"/);
  assert.match(actions, /"stack\.restart": "重启系统服务"/);
});

test("RBAC gives maintainer only three maintenance permissions", async () => {
  const auth = await source("lib/auth.ts");
  const maintainerLine = auth.split("\n").find(line => line.includes('key: "maintainer"')) ?? "";
  assert.match(maintainerLine, /permissions: \["maintenance\.read", "maintenance\.run", "maintenance\.execute"\]/);
  for (const forbidden of ["members.", "customers.", "orders.", "invoices.", "reports.", "settings.", "services.", "company."]) assert.equal(maintainerLine.includes(forbidden), false);
  assert.match(auth, /"maintenance\.read", "maintenance\.run", "maintenance\.execute"/);
});

test("prepare and execute APIs accept only fixed fields and enforce execute permission", async () => {
  const [maintenance, prepare, prepareOneClick, execute, list] = await Promise.all([
    source("app/api/maintenance/route.ts"),
    source("app/api/maintenance/actions/prepare/route.ts"),
    source("app/api/maintenance/actions/one-click/prepare/route.ts"),
    source("app/api/maintenance/actions/execute/route.ts"),
    source("app/api/maintenance/actions/route.ts"),
  ]);
  assert.match(prepare, /allowedFields = new Set\(\["companyId", "action"\]\)/);
  assert.match(prepareOneClick, /allowedFields = new Set\(\["companyId"\]\)/);
  assert.match(execute, /allowedFields = new Set\(\["companyId", "planId", "confirmation", "idempotencyKey"\]\)/);
  assert.match(prepare, /requireCompanyPermission\(request, companyId, "maintenance\.execute"\)/);
  assert.match(prepareOneClick, /requireCompanyPermission\(request, companyId, "maintenance\.execute"\)/);
  assert.match(execute, /requireCompanyPermission\(request, companyId, "maintenance\.execute"\)/);
  assert.match(list, /requireCompanyPermission\(request, companyId, "maintenance\.read"\)/);
  assert.match(maintenance, /allowedPostFields = new Set\(\["companyId"\]\)/);
  assert.match(maintenance, /if \("mode" in payload \|\| "question" in payload\) \{[\s\S]*code: "maintenance_interaction_removed"[\s\S]*status: 410/);
  assert.match(maintenance, /Object\.keys\(payload\)\.some\(key => !allowedPostFields\.has\(key\)\)/);
  assert.doesNotMatch(maintenance, /payload\.(?:mode|question)/);
  assert.match(prepare, /Object\.keys\(payload\)\.some\(key => !fields\.has\(key\)\)/);
  assert.match(execute, /Object\.keys\(payload\)\.some\(key => !fields\.has\(key\)\)/);
  for (const field of ["command", "serviceName", "port", "host", "path", "args", "script"]) {
    assert.doesNotMatch(`${prepare}\n${execute}`, new RegExp(`payload\\.${field}\\b`));
  }
});

test("migration constrains action, status, identity, expiry and state transitions", async () => {
  const [migration, schema, journal] = await Promise.all([
    source("drizzle-postgres/0022_host_maintenance_actions.sql"),
    source("db/schema.ts"),
    source("drizzle-postgres/meta/_journal.json"),
  ]);
  assert.match(migration, /maintenance_action_plans_action_check/);
  assert.match(migration, /maintenance_action_plans_status_check/);
  assert.match(migration, /maintenance_action_plans_state_check/);
  assert.match(migration, /maintenance_action_plans_actor_idempotency_uidx/);
  assert.match(migration, /maintenance_action_plans_global_restart_idx/);
  assert.match(migration, /FOREIGN KEY \("company_id"\)/);
  assert.match(migration, /FOREIGN KEY \("actor_user_id"\)/);
  assert.match(schema, /maintenanceActionPlans = pgTable\("maintenance_action_plans"/);
  assert.match(journal, /0022_host_maintenance_actions/);
});

function section(value, start, end) {
  const from = value.indexOf(start);
  assert.notEqual(from, -1, `missing section start: ${start}`);
  const to = value.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `missing section end: ${end}`);
  return value.slice(from, to + end.length);
}
