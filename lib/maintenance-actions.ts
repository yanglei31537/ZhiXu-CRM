import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { link, lstat, open, readFile, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { ensureDatabase } from "../db/runtime";
import type { MaintenanceOverview } from "./maintenance-agent";

export { oneClickMaintenanceAction } from "./maintenance-one-click-policy";

export const MAINTENANCE_ACTIONS = [
  "diagnostics.export",
  "dns.flush",
  "stack.start",
  "stack.restart",
] as const;

export type MaintenanceAction = typeof MAINTENANCE_ACTIONS[number];
export type MaintenancePlanStatus = "prepared" | "queued" | "dispatch_failed" | "completed" | "failed" | "expired";

export const MAINTENANCE_ACTION_POLICY_VERSION = "host-maintenance-actions-v1" as const;

const PLAN_TTL_MS = 5 * 60_000;
const RESTART_COOLDOWN_MS = 15 * 60_000;
const HOST_ACTION_COOLDOWN_MS = 2 * 60_000;
const BROKER_REQUEST_LIMIT = 8 * 1024;
const BROKER_RESPONSE_LIMIT = 16 * 1024;
const BROKER_HEARTBEAT_FILE = "broker-heartbeat.json";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ACTION_CONFIRMATIONS: Record<MaintenanceAction, string> = {
  "diagnostics.export": "导出脱敏诊断",
  "dns.flush": "刷新DNS缓存",
  "stack.start": "启动系统服务",
  "stack.restart": "重启系统服务",
};

const ACTION_LABELS: Record<MaintenanceAction, string> = {
  "diagnostics.export": "导出脱敏诊断包",
  "dns.flush": "刷新服务器 DNS 缓存",
  "stack.start": "启动智序系统服务",
  "stack.restart": "重启智序系统服务",
};

export class MaintenanceActionError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "maintenance_action_invalid") {
    super(message);
    this.name = "MaintenanceActionError";
    this.status = status;
    this.code = code;
  }
}

export type MaintenanceBrokerStatus = {
  available: boolean;
  code: "ready" | "not_configured" | "invalid_configuration" | "queue_unavailable" | "heartbeat_missing" | "heartbeat_invalid" | "heartbeat_expired";
  message: string;
  policyVersion: typeof MAINTENANCE_ACTION_POLICY_VERSION;
  lastHeartbeatAt: string | null;
};

export type PublicMaintenancePlan = {
  id: string;
  action: MaintenanceAction;
  actionLabel: string;
  status: MaintenancePlanStatus;
  confirmationPhrase: string;
  expiresAt: string;
  idempotencyKey: string;
  snapshotHash: string;
  brokerJobId: string | null;
  resultCode: string;
  createdAt: string;
  updatedAt: string;
  queuedAt: string | null;
  completedAt: string | null;
  isMine: boolean;
};

type PlanRow = Record<string, unknown>;

type BrokerConfiguration = {
  root: string;
  inbox: string;
  responses: string;
  key: Buffer;
};

type BrokerHeartbeat = {
  version: 1;
  brokerId: "zhixu-maintenance-broker";
  generatedAt: string;
  expiresAt: string;
  hmacSha256: string;
};

type BrokerRequest = {
  version: 1;
  requestId: string;
  action: MaintenanceAction;
  issuedAt: string;
  expiresAt: string;
  hmacSha256: string;
};

type BrokerResult = {
  version: 1;
  requestId: string;
  action: MaintenanceAction;
  status: "succeeded" | "manual_required" | "rejected";
  code: string;
  completedAt: string;
  hmacSha256: string;
};

export function isMaintenanceAction(value: unknown): value is MaintenanceAction {
  return typeof value === "string" && (MAINTENANCE_ACTIONS as readonly string[]).includes(value);
}

export function maintenanceConfirmationPhrase(action: MaintenanceAction) {
  return ACTION_CONFIRMATIONS[action];
}

export function eligibleMaintenanceActions(overview: Pick<MaintenanceOverview, "findings">): MaintenanceAction[] {
  const codes = new Set(overview.findings.map(item => item.code));
  const actions = new Set<MaintenanceAction>(["diagnostics.export"]);
  if (codes.has("dns_resolution_failed")) actions.add("dns.flush");
  const databaseServiceUnsafe = [
    "service_stopped_database",
    "service_missing_database",
    "service_unstable_database",
    "database_select_failed",
    "database_port_unreachable",
  ].some(code => codes.has(code));
  const hasMissingService = [...codes].some(code => code.startsWith("service_missing_"));
  const hasStoppedService = [...codes].some(code => code.startsWith("service_stopped_"));
  const hasUnstableService = [...codes].some(code => code.startsWith("service_unstable_"));
  const webServiceStopped = codes.has("service_stopped_application") || codes.has("service_stopped_https_proxy");
  if (webServiceStopped && !databaseServiceUnsafe && !hasMissingService && !hasUnstableService) actions.add("stack.start");
  if (!databaseServiceUnsafe && !hasMissingService && !hasStoppedService && !hasUnstableService && [
    "readiness_failed",
    "app_port_unreachable",
    "https_port_unreachable",
  ].some(code => codes.has(code))) actions.add("stack.restart");
  return MAINTENANCE_ACTIONS.filter(action => actions.has(action));
}

export function maintenanceSnapshotHash(overview: MaintenanceOverview) {
  const stableState = {
    database: overview.database.status,
    platform: overview.host.platform,
    nodeVersion: overview.host.nodeVersion,
    services: overview.host.services.map(item => [item.id, item.state]),
    ports: overview.host.ports.map(item => [item.id, item.reachable]),
    dns: overview.host.dns.map(item => [item.id, item.status]),
    readiness: [overview.host.readiness.status, overview.host.readiness.httpStatus],
    findings: overview.findings.map(item => [item.code, item.severity]).sort((left, right) => left[0].localeCompare(right[0])),
  };
  return createHash("sha256").update(stableJson(stableState), "utf8").digest("hex");
}

export async function prepareMaintenanceAction(input: {
  companyId: number;
  actorUserId: number;
  actor: string;
  action: MaintenanceAction;
  overview: MaintenanceOverview;
}) {
  const eligible = eligibleMaintenanceActions(input.overview);
  if (!eligible.includes(input.action)) {
    throw new MaintenanceActionError("当前主机证据不支持该维护动作，请重新巡检", 409, "maintenance_action_not_eligible");
  }
  if (input.action === "stack.restart") await assertRestartCooldown();

  const now = new Date();
  const planId = randomUUID();
  const idempotencyKey = randomUUID();
  const expiresAt = new Date(now.getTime() + PLAN_TTL_MS).toISOString();
  const snapshotHash = maintenanceSnapshotHash(input.overview);
  const findingCodes = input.overview.findings.map(item => item.code).slice(0, 40);
  const db = await ensureDatabase();
  await db.transaction(async transaction => {
    await assertHostActionPrepareAvailable(transaction);
    await transaction.batch([
      transaction.prepare(`INSERT INTO maintenance_action_plans
        (id,company_id,actor_user_id,action,status,idempotency_key,snapshot_hash,finding_codes_json,expires_at)
        VALUES (?,?,?,?,'prepared',?,?,?,?)`)
        .bind(planId, input.companyId, input.actorUserId, input.action, idempotencyKey, snapshotHash, JSON.stringify(findingCodes), expiresAt),
      auditStatement(transaction, input, "prepare_maintenance_action", planId, {
        success: true,
        action: input.action,
        status: "prepared",
        snapshotHash,
        policyVersion: MAINTENANCE_ACTION_POLICY_VERSION,
      }),
    ]);
  });
  const broker = await getMaintenanceBrokerStatus();
  return {
    plan: publicPlan({
      id: planId,
      action: input.action,
      status: "prepared",
      idempotency_key: idempotencyKey,
      snapshot_hash: snapshotHash,
      expires_at: expiresAt,
      created_at: now.toISOString(),
    }, input.actorUserId),
    broker,
  };
}

export async function executeMaintenanceAction(input: {
  companyId: number;
  actorUserId: number;
  actor: string;
  planId: string;
  confirmation: string;
  idempotencyKey: string;
  overview: MaintenanceOverview;
}) {
  if (!UUID_PATTERN.test(input.planId) || !UUID_PATTERN.test(input.idempotencyKey)) {
    throw new MaintenanceActionError("维护计划标识无效", 400, "maintenance_plan_invalid");
  }
  const broker = await getMaintenanceBrokerStatus();
  if (!broker.available) {
    throw new MaintenanceActionError(`本机运维 Broker 不可执行：${broker.message}`, 503, "maintenance_broker_unavailable");
  }
  const db = await ensureDatabase();
  const transactionResult = await db.transaction(async transaction => {
    const row = await transaction.prepare(`SELECT id,company_id,actor_user_id,action,status,idempotency_key,snapshot_hash,
        expires_at,broker_job_id,result_code,created_at,updated_at,queued_at,completed_at
      FROM maintenance_action_plans WHERE id=? AND company_id=? FOR UPDATE`)
      .bind(input.planId, input.companyId).first<PlanRow>();
    if (!row || Number(row.actor_user_id) !== input.actorUserId) {
      throw new MaintenanceActionError("维护计划不存在或不属于当前账号", 404, "maintenance_plan_not_found");
    }
    if (!isMaintenanceAction(row.action)) throw new MaintenanceActionError("维护计划动作无效", 409, "maintenance_plan_corrupt");
    const action = row.action;
    if (String(row.idempotency_key) !== input.idempotencyKey) {
      throw new MaintenanceActionError("幂等键与维护计划不匹配", 409, "maintenance_idempotency_mismatch");
    }
    if (String(row.status) === "queued") {
      const jobId = String(row.broker_job_id ?? "");
      if (!UUID_PATTERN.test(jobId)) throw new MaintenanceActionError("已排队计划缺少有效任务标识", 409, "maintenance_plan_corrupt");
      return { row, action, jobId, idempotent: true };
    }
    if (!["prepared", "dispatch_failed"].includes(String(row.status))) {
      throw new MaintenanceActionError("维护计划已经处理，不能再次执行", 409, "maintenance_plan_already_processed");
    }
    if (Date.parse(String(row.expires_at)) <= Date.now()) {
      await transaction.prepare(`UPDATE maintenance_action_plans SET status='expired',broker_job_id=NULL,queued_at=NULL,
        completed_at=NULL,result_code='',updated_at=CURRENT_TIMESTAMP WHERE id=?`)
        .bind(input.planId).run();
      return { expired: true as const };
    }
    if (input.confirmation.trim() !== maintenanceConfirmationPhrase(action)) {
      throw new MaintenanceActionError("确认词不正确，维护动作未执行", 400, "maintenance_confirmation_mismatch");
    }
    const eligible = eligibleMaintenanceActions(input.overview);
    if (!eligible.includes(action)) {
      throw new MaintenanceActionError("主机状态已经变化，该动作不再适用，请重新巡检", 409, "maintenance_plan_stale");
    }
    if (maintenanceSnapshotHash(input.overview) !== String(row.snapshot_hash)) {
      throw new MaintenanceActionError("主机证据已发生变化，冻结计划已失效，请重新巡检", 409, "maintenance_plan_stale");
    }
    await assertHostActionExecutionAvailable(transaction, input.planId, action);
    if (action === "stack.restart") {
      // Serialize the global restart decision across every tenant and app replica.
      // A plain SELECT would allow two concurrent transactions to both observe
      // an empty cooldown window before either one commits its queued plan.
      await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-maintenance-stack-restart-v1'))").run();
      await assertRestartCooldown(transaction, input.planId);
    }
    // A failed dispatch gets a fresh broker request identity. Reusing the old
    // job id could collide with a partially written or already journaled task.
    const jobId = randomUUID();
    await transaction.batch([
      transaction.prepare(`UPDATE maintenance_action_plans SET status='queued',broker_job_id=?,queued_at=CURRENT_TIMESTAMP,
          result_code='',updated_at=CURRENT_TIMESTAMP WHERE id=?`)
        .bind(jobId, input.planId),
      auditStatement(transaction, input, "queue_maintenance_action", input.planId, {
        success: true,
        action,
        status: "queued",
        jobId,
        snapshotHash: maintenanceSnapshotHash(input.overview),
        policyVersion: MAINTENANCE_ACTION_POLICY_VERSION,
      }),
    ]);
    return { row: { ...row, status: "queued", broker_job_id: jobId, queued_at: new Date().toISOString() }, action, jobId, idempotent: false };
  });

  if ("expired" in transactionResult) {
    throw new MaintenanceActionError("维护计划已超过 5 分钟，请重新巡检并确认", 409, "maintenance_plan_expired");
  }

  const persistedPlan = await planById(input.companyId, input.planId);
  const issuedAt = persistedPlan ? isoOrEmpty(persistedPlan.queued_at) : "";
  if (!persistedPlan || !issuedAt) {
    await markDispatchFailed(input, transactionResult.action, transactionResult.jobId).catch(() => undefined);
    throw new MaintenanceActionError("维护计划排队时间无效，未发送到本机 Broker", 503, "maintenance_broker_dispatch_failed");
  }
  // The signed request is derived from the persisted queue timestamp so that
  // retries with the same plan/job id produce byte-identical queue payloads.
  const requestPayload = createMaintenanceBrokerRequest({
    requestId: transactionResult.jobId,
    action: transactionResult.action,
    issuedAt,
    expiresAt: new Date(Date.parse(issuedAt) + PLAN_TTL_MS).toISOString(),
  });
  try {
    await enqueueBrokerRequest(requestPayload);
  } catch (error) {
    await markDispatchFailed(input, transactionResult.action, transactionResult.jobId).catch(() => undefined);
    if (error instanceof MaintenanceActionError) throw error;
    throw new MaintenanceActionError("维护动作无法写入本机 Broker 队列", 503, "maintenance_broker_dispatch_failed");
  }
  const refreshed = await planById(input.companyId, input.planId);
  return {
    plan: publicPlan(refreshed ?? transactionResult.row, input.actorUserId),
    broker,
    queued: true as const,
    idempotent: transactionResult.idempotent,
  };
}

export async function listMaintenancePlans(companyId: number, currentUserId: number) {
  const db = await ensureDatabase();
  await db.prepare(`UPDATE maintenance_action_plans SET status='expired',updated_at=CURRENT_TIMESTAMP
    WHERE company_id=? AND status='prepared' AND expires_at<=CURRENT_TIMESTAMP`).bind(companyId).run();
  await reconcileBrokerResults(companyId);
  const result = await db.prepare(`SELECT id,company_id,actor_user_id,action,status,idempotency_key,snapshot_hash,
      expires_at,broker_job_id,result_code,created_at,updated_at,queued_at,completed_at
    FROM maintenance_action_plans WHERE company_id=? ORDER BY created_at DESC,id DESC LIMIT 30`)
    .bind(companyId).all<PlanRow>();
  return result.results.filter(row => isMaintenanceAction(row.action)).map(row => publicPlan(row, currentUserId));
}

export async function getMaintenanceBrokerStatus(): Promise<MaintenanceBrokerStatus> {
  const config = brokerConfiguration();
  if (config instanceof MaintenanceActionError) return brokerUnavailable(
    config.code === "maintenance_broker_not_configured" ? "not_configured" : "invalid_configuration",
    config.message,
  );
  try {
    await assertQueueDirectory(config.root);
    await assertQueueDirectory(config.inbox);
    await assertQueueDirectory(config.responses);
  } catch {
    return brokerUnavailable("queue_unavailable", "Broker 队列目录不存在、不是受信目录或当前服务无权访问");
  }
  const heartbeatPath = path.join(config.root, BROKER_HEARTBEAT_FILE);
  let heartbeat: BrokerHeartbeat;
  try {
    heartbeat = await readBrokerHeartbeat(heartbeatPath, config.key);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code === "ENOENT" ? "heartbeat_missing" : "heartbeat_invalid";
    return brokerUnavailable(code, code === "heartbeat_missing" ? "未检测到 Broker 心跳" : "Broker 心跳签名或格式无效");
  }
  if (Date.parse(heartbeat.expiresAt) <= Date.now() || Date.parse(heartbeat.generatedAt) > Date.now() + 60_000) {
    return brokerUnavailable("heartbeat_expired", "Broker 心跳已过期");
  }
  return {
    available: true,
    code: "ready",
    message: "本机运维 Broker 已连接",
    policyVersion: MAINTENANCE_ACTION_POLICY_VERSION,
    lastHeartbeatAt: heartbeat.generatedAt,
  };
}

export function maintenanceBrokerHmac(canonical: string, key: Buffer) {
  if (key.length < 32 || key.length > 128) throw new Error("broker_key_length_invalid");
  return createHmac("sha256", key).update(canonical, "utf8").digest("hex");
}

export function maintenanceBrokerRequestCanonical(value: Pick<BrokerRequest, "version" | "requestId" | "action" | "issuedAt" | "expiresAt">) {
  return [value.version, value.requestId, value.action, value.issuedAt, value.expiresAt].join("\n");
}

export function maintenanceBrokerResponseCanonical(value: Pick<BrokerResult, "version" | "requestId" | "action" | "status" | "code" | "completedAt">) {
  return [value.version, value.requestId, value.action, value.status, value.code, value.completedAt].join("\n");
}

export function maintenanceBrokerHeartbeatCanonical(value: Pick<BrokerHeartbeat, "version" | "brokerId" | "generatedAt" | "expiresAt">) {
  return [value.version, value.brokerId, value.generatedAt, value.expiresAt].join("\n");
}

function createMaintenanceBrokerRequest(input: Omit<BrokerRequest, "version" | "hmacSha256">): BrokerRequest {
  const config = brokerConfiguration();
  if (config instanceof MaintenanceActionError) throw config;
  const unsigned = { version: 1 as const, ...input };
  return { ...unsigned, hmacSha256: maintenanceBrokerHmac(maintenanceBrokerRequestCanonical(unsigned), config.key) };
}

async function assertRestartCooldown(database?: Awaited<ReturnType<typeof ensureDatabase>>, excludePlanId = "") {
  const resolvedDatabase = database ?? await ensureDatabase();
  const row = await resolvedDatabase.prepare(`SELECT id FROM maintenance_action_plans
    WHERE action='stack.restart' AND status IN ('queued','completed')
      AND queued_at>CURRENT_TIMESTAMP-INTERVAL '15 minutes' AND id<>? ORDER BY queued_at DESC LIMIT 1`)
    .bind(excludePlanId).first();
  if (row) {
    const error = new MaintenanceActionError("系统重启处于 15 分钟冷却期，请稍后再试", 429, "maintenance_restart_cooldown");
    (error as MaintenanceActionError & { retryAfter: number }).retryAfter = Math.ceil(RESTART_COOLDOWN_MS / 1000);
    throw error;
  }
}

async function assertHostActionPrepareAvailable(database: Awaited<ReturnType<typeof ensureDatabase>>) {
  await database.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-maintenance-host-action-v1'))").run();
  const active = await database.prepare("SELECT id FROM maintenance_action_plans WHERE status='queued' LIMIT 1").first();
  if (active) throw new MaintenanceActionError("本机已有维护动作正在处理，请等待完成后重新巡检", 409, "maintenance_action_in_progress");
}

async function assertHostActionExecutionAvailable(
  database: Awaited<ReturnType<typeof ensureDatabase>>,
  excludePlanId: string,
  action: MaintenanceAction,
) {
  await database.prepare("SELECT pg_advisory_xact_lock(hashtext('system-management-maintenance-host-action-v1'))").run();
  const active = await database.prepare("SELECT id FROM maintenance_action_plans WHERE status='queued' AND id<>? LIMIT 1")
    .bind(excludePlanId).first();
  if (active) throw new MaintenanceActionError("本机已有维护动作正在处理，请等待完成后重新巡检", 409, "maintenance_action_in_progress");
  const duplicate = await database.prepare(`SELECT id FROM maintenance_action_plans
    WHERE action=? AND status='completed' AND id<>?
      AND queued_at>CURRENT_TIMESTAMP-INTERVAL '2 minutes' LIMIT 1`)
    .bind(action, excludePlanId).first();
  if (duplicate) {
    const error = new MaintenanceActionError("同一维护动作刚刚完成，请等待状态稳定后重新巡检", 429, "maintenance_action_cooldown");
    (error as MaintenanceActionError & { retryAfter: number }).retryAfter = Math.ceil(HOST_ACTION_COOLDOWN_MS / 1000);
    throw error;
  }
}

async function markDispatchFailed(
  input: { companyId: number; actorUserId: number; actor: string; planId: string },
  action: MaintenanceAction,
  jobId: string,
) {
  const db = await ensureDatabase();
  await db.transaction(async transaction => {
    await transaction.batch([
      transaction.prepare(`UPDATE maintenance_action_plans SET status='dispatch_failed',result_code='broker_dispatch_failed',
        updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND broker_job_id=? AND status='queued'`)
        .bind(input.planId, input.companyId, jobId),
      auditStatement(transaction, input, "maintenance_action_failed", input.planId, {
        success: false,
        action,
        status: "dispatch_failed",
        resultCode: "broker_dispatch_failed",
        jobId,
        policyVersion: MAINTENANCE_ACTION_POLICY_VERSION,
      }),
    ]);
  });
}

async function enqueueBrokerRequest(payload: BrokerRequest) {
  const config = brokerConfiguration();
  if (config instanceof MaintenanceActionError) throw config;
  const status = await getMaintenanceBrokerStatus();
  if (!status.available) throw new MaintenanceActionError(`本机运维 Broker 不可执行：${status.message}`, 503, "maintenance_broker_unavailable");
  const target = path.join(config.inbox, `${payload.requestId}.json`);
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > BROKER_REQUEST_LIMIT) throw new MaintenanceActionError("Broker 任务超过 8KB 安全大小限制", 500, "maintenance_broker_payload_too_large");
  try {
    await writeFileOnceAtomic(target, serialized);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await readBrokerRequest(target, config.key);
    if (stableJson(existing) !== stableJson(payload)) {
      throw new MaintenanceActionError("Broker 队列存在冲突任务", 409, "maintenance_broker_job_conflict");
    }
  }
}

async function reconcileBrokerResults(companyId: number) {
  const config = brokerConfiguration();
  if (config instanceof MaintenanceActionError) return;
  try {
    await assertQueueDirectory(config.responses);
  } catch {
    return;
  }
  const db = await ensureDatabase();
  const queued = await db.prepare(`SELECT id,company_id,actor_user_id,action,status,idempotency_key,snapshot_hash,
      expires_at,broker_job_id,result_code,created_at,updated_at,queued_at,completed_at
    FROM maintenance_action_plans WHERE company_id=? AND status='queued' ORDER BY queued_at LIMIT 30`)
    .bind(companyId).all<PlanRow>();
  for (const plan of queued.results) {
    const jobId = String(plan.broker_job_id ?? "");
    if (!UUID_PATTERN.test(jobId) || !isMaintenanceAction(plan.action)) continue;
    let result: BrokerResult;
    try {
      result = await readBrokerResult(path.join(config.responses, `${jobId}.json`), config.key);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      continue;
    }
    if (!validBrokerResult(result, plan)) continue;
    const completedStatus = result.status === "succeeded" ? "completed" : "failed";
    await db.transaction(async transaction => {
      const update = await transaction.prepare(`UPDATE maintenance_action_plans SET status=?,result_code=?,completed_at=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND broker_job_id=? AND status='queued'`)
        .bind(completedStatus, result.code, result.completedAt, String(plan.id), companyId, jobId).run();
      if (update.meta.changes !== 1) return;
      await auditStatement(transaction, {
        companyId,
        actorUserId: Number(plan.actor_user_id),
        actor: "系统运维 Broker",
      }, completedStatus === "completed" ? "maintenance_action_completed" : "maintenance_action_failed", String(plan.id), {
        success: completedStatus === "completed",
        action: result.action,
        status: completedStatus,
        resultCode: result.code,
        jobId,
        policyVersion: MAINTENANCE_ACTION_POLICY_VERSION,
      }).run();
    });
  }
}

function validBrokerResult(result: BrokerResult, plan: PlanRow) {
  return result?.version === 1
    && result.requestId === String(plan.broker_job_id)
    && result.action === plan.action
    && (result.status === "succeeded" || result.status === "manual_required" || result.status === "rejected")
    && /^[a-z0-9_]{1,64}$/.test(result.code)
    && validIsoDate(result.completedAt)
    && Date.parse(result.completedAt) <= Date.now() + 60_000;
}

async function planById(companyId: number, planId: string) {
  const db = await ensureDatabase();
  return db.prepare(`SELECT id,company_id,actor_user_id,action,status,idempotency_key,snapshot_hash,
      expires_at,broker_job_id,result_code,created_at,updated_at,queued_at,completed_at
    FROM maintenance_action_plans WHERE id=? AND company_id=?`).bind(planId, companyId).first<PlanRow>();
}

function publicPlan(row: PlanRow, currentUserId: number): PublicMaintenancePlan {
  const action = isMaintenanceAction(row.action) ? row.action : "diagnostics.export";
  const status = isMaintenancePlanStatus(row.status) ? row.status : "failed";
  const isMine = Number(row.actor_user_id ?? currentUserId) === currentUserId;
  return {
    id: String(row.id),
    action,
    actionLabel: ACTION_LABELS[action],
    status,
    confirmationPhrase: isMine ? maintenanceConfirmationPhrase(action) : "",
    expiresAt: isoOrEmpty(row.expires_at),
    idempotencyKey: isMine ? String(row.idempotency_key ?? "") : "",
    snapshotHash: String(row.snapshot_hash ?? ""),
    brokerJobId: row.broker_job_id ? String(row.broker_job_id) : null,
    resultCode: /^[a-z0-9_]{1,64}$/.test(String(row.result_code ?? "")) ? String(row.result_code) : "",
    createdAt: isoOrEmpty(row.created_at),
    updatedAt: isoOrEmpty(row.updated_at ?? row.created_at),
    queuedAt: row.queued_at ? isoOrEmpty(row.queued_at) : null,
    completedAt: row.completed_at ? isoOrEmpty(row.completed_at) : null,
    isMine,
  };
}

function isMaintenancePlanStatus(value: unknown): value is MaintenancePlanStatus {
  return typeof value === "string" && ["prepared", "queued", "dispatch_failed", "completed", "failed", "expired"].includes(value);
}

function auditStatement(
  database: Awaited<ReturnType<typeof ensureDatabase>>,
  actor: { companyId: number; actorUserId: number; actor: string },
  action: string,
  entityId: string,
  detail: Record<string, unknown>,
) {
  return database.prepare(`INSERT INTO audit_logs
    (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`)
    .bind(actor.companyId, actor.actorUserId, actor.actor.slice(0, 100), action, "maintenance_action", entityId, JSON.stringify(detail));
}

function brokerConfiguration(): BrokerConfiguration | MaintenanceActionError {
  const rootValue = process.env.MAINTENANCE_BROKER_QUEUE_DIR?.trim() ?? "";
  const encodedKey = process.env.MAINTENANCE_BROKER_QUEUE_KEY?.trim() ?? "";
  if (!rootValue || !encodedKey) return new MaintenanceActionError("未配置 MAINTENANCE_BROKER_QUEUE_DIR/KEY", 503, "maintenance_broker_not_configured");
  if (rootValue.includes("\0") || !path.isAbsolute(rootValue) || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encodedKey)) {
    return new MaintenanceActionError("Broker 队列目录或签名密钥配置无效", 503, "maintenance_broker_invalid_configuration");
  }
  const key = Buffer.from(encodedKey, "base64");
  if (key.length < 32 || key.length > 128 || key.toString("base64") !== encodedKey) {
    return new MaintenanceActionError("Broker HMAC 密钥必须是 32-128 字节的规范 Base64", 503, "maintenance_broker_invalid_configuration");
  }
  const root = path.resolve(/* turbopackIgnore: true */ rootValue);
  return {
    root,
    inbox: path.join(/* turbopackIgnore: true */ root, "inbox"),
    responses: path.join(/* turbopackIgnore: true */ root, "responses"),
    key,
  };
}

async function assertQueueDirectory(directory: string) {
  const [metadata, resolved] = await Promise.all([
    lstat(/* turbopackIgnore: true */ directory),
    realpath(/* turbopackIgnore: true */ directory),
  ]);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || normalizePath(resolved) !== normalizePath(path.resolve(/* turbopackIgnore: true */ directory))) {
    throw new Error("untrusted_queue_directory");
  }
}

async function readBrokerJson(file: string, limit: number): Promise<Record<string, unknown>> {
  const metadata = await stat(/* turbopackIgnore: true */ file);
  if (!metadata.isFile() || metadata.size <= 0 || metadata.size > limit) throw new Error("invalid_broker_file");
  const parsed = JSON.parse(await readFile(/* turbopackIgnore: true */ file, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_broker_object");
  return parsed as Record<string, unknown>;
}

async function readBrokerHeartbeat(file: string, key: Buffer): Promise<BrokerHeartbeat> {
  const parsed = await readBrokerJson(file, BROKER_REQUEST_LIMIT);
  assertExactKeys(parsed, ["brokerId", "expiresAt", "generatedAt", "hmacSha256", "version"]);
  const heartbeat = parsed as unknown as BrokerHeartbeat;
  if (heartbeat.version !== 1 || heartbeat.brokerId !== "zhixu-maintenance-broker" || !validIsoDate(heartbeat.generatedAt) || !validIsoDate(heartbeat.expiresAt)) throw new Error("invalid_broker_heartbeat");
  verifyBrokerHmac(maintenanceBrokerHeartbeatCanonical(heartbeat), heartbeat.hmacSha256, key);
  return heartbeat;
}

async function readBrokerRequest(file: string, key: Buffer): Promise<BrokerRequest> {
  const parsed = await readBrokerJson(file, BROKER_REQUEST_LIMIT);
  assertExactKeys(parsed, ["action", "expiresAt", "hmacSha256", "issuedAt", "requestId", "version"]);
  const request = parsed as unknown as BrokerRequest;
  if (request.version !== 1 || !UUID_PATTERN.test(request.requestId) || !isMaintenanceAction(request.action) || !validIsoDate(request.issuedAt) || !validIsoDate(request.expiresAt)) throw new Error("invalid_broker_request");
  verifyBrokerHmac(maintenanceBrokerRequestCanonical(request), request.hmacSha256, key);
  return request;
}

async function readBrokerResult(file: string, key: Buffer): Promise<BrokerResult> {
  const parsed = await readBrokerJson(file, BROKER_RESPONSE_LIMIT);
  assertExactKeys(parsed, ["action", "code", "completedAt", "hmacSha256", "requestId", "status", "version"]);
  const result = parsed as unknown as BrokerResult;
  if (result.version !== 1 || !UUID_PATTERN.test(result.requestId) || !isMaintenanceAction(result.action)
    || !["succeeded", "manual_required", "rejected"].includes(result.status)
    || !/^[a-z0-9_]{1,64}$/.test(result.code) || !validIsoDate(result.completedAt)) throw new Error("invalid_broker_result");
  verifyBrokerHmac(maintenanceBrokerResponseCanonical(result), result.hmacSha256, key);
  return result;
}

function verifyBrokerHmac(canonical: string, signature: unknown, key: Buffer) {
  if (typeof signature !== "string" || !/^[0-9a-f]{64}$/.test(signature)) throw new Error("invalid_broker_hmac");
  const expected = Buffer.from(maintenanceBrokerHmac(canonical, key), "hex");
  const actual = Buffer.from(signature, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("invalid_broker_signature");
}

function assertExactKeys(value: Record<string, unknown>, expected: string[]) {
  const actual = Object.keys(value).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) throw new Error("invalid_broker_schema");
}

async function writeFileOnceAtomic(target: string, content: string) {
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
  const handle = await open(/* turbopackIgnore: true */ temporary, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(/* turbopackIgnore: true */ temporary, target);
  } finally {
    await unlink(/* turbopackIgnore: true */ temporary).catch(() => undefined);
  }
}

function brokerUnavailable(code: Exclude<MaintenanceBrokerStatus["code"], "ready">, message: string): MaintenanceBrokerStatus {
  return { available: false, code, message, policyVersion: MAINTENANCE_ACTION_POLICY_VERSION, lastHeartbeatAt: null };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function normalizePath(value: string) {
  const normalized = path.resolve(/* turbopackIgnore: true */ value).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

function validIsoDate(value: unknown) {
  return typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
}

function isoOrEmpty(value: unknown) {
  if (!validIsoDate(value)) return "";
  return new Date(String(value)).toISOString();
}
