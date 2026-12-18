import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, isCompanyRole, permissionsForMembership } from "./auth";
import { assertOnlyKeys, enumValue, plainObject, positiveInteger, requiredText, safeAuditJson } from "./enterprise-api-security";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
type Actor = { id: number; displayName: string };
export const RECOVERY_MODULES = ["sales_fulfillment", "settlements", "warehouse_locations"] as const;
export type RecoveryModule = typeof RECOVERY_MODULES[number];
export type RecoveryIdentity = { companyId: number; module: RecoveryModule; requestId: string };
type RecoveryTarget = { kind: "order" | "settlement_bill" | "cash_account" | "warehouse_location"; id: number; revision?: number };
export type RecoveryResult = RecoveryIdentity & { state: "committed" | "stopped" | "unresolved"; operationAction?: string; target?: RecoveryTarget; canReadTarget: boolean };

export function parseOperationRecoveryInput(value: unknown): RecoveryIdentity & { action: "lookup" | "stop" } {
  const body = plainObject(value);
  assertOnlyKeys(body, ["companyId", "module", "requestId", "action"]);
  const companyId = positiveInteger(body.companyId, "公司"), moduleName = enumValue(body.module, RECOVERY_MODULES, "业务模块");
  const requestId = requiredText(body.requestId, "原请求标识", 100);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new AuthError("原请求标识格式无效", 400, "invalid_request_id");
  const action = enumValue(body.action, ["lookup", "stop"] as const, "核对操作");
  return { companyId, module: moduleName, requestId, action };
}

async function recoveryAvailable(db: Db, module?: RecoveryModule) {
  if (module === "warehouse_locations") {
    const row = await db.prepare("SELECT to_regclass('public.operation_request_fences') IS NOT NULL AND to_regclass('public.warehouse_location_requests') IS NOT NULL AND to_regclass('public.warehouse_locations') IS NOT NULL AS available").first<{ available: boolean }>();
    return row?.available === true;
  }
  const row = await db.prepare("SELECT to_regclass('public.operation_request_fences') IS NOT NULL AS available").first<{ available: boolean }>();
  return row?.available === true;
}

/** Called under the exact same lock used for the business transaction. Legacy schemas keep working until 0058 is installed. */
export async function assertOperationNotStopped(db: Db, companyId: number, actorId: number, module: RecoveryModule, requestId: string) {
  if (!await recoveryAvailable(db)) return;
  const stopped = await db.prepare("SELECT id FROM operation_request_fences WHERE company_id=? AND module=? AND actor_user_id=? AND request_id=?")
    .bind(companyId, module, actorId, requestId).first();
  if (stopped) throw new AuthError("此原请求已安全终止，未执行的内容不会再登记；请重新核对业务后另行操作", 409, "operation_request_stopped");
}

async function memberPermissions(db: Db, companyId: number, actorId: number, lock = false) {
  const row = await db.prepare(`SELECT m.role,m.access_policy FROM company_members m JOIN companies c ON c.id=m.company_id JOIN users u ON u.id=m.user_id
    WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND c.status='active' AND u.status='active' AND u.must_change_password=0
    ${lock ? "FOR SHARE OF m,c,u" : ""}`).bind(companyId, actorId).first<{ role: string; access_policy: unknown }>();
  if (!row || !isCompanyRole(row.role)) throw new AuthError("需要当前公司的有效成员账号才能核对本人的请求", 403, "company_access_denied");
  return permissionsForMembership(row.role, row.access_policy);
}

async function ownReceipt(db: Db, input: RecoveryIdentity, actorId: number) {
  // Only bounded scalar metadata is projected, never the stored business response/body.
  if (input.module === "warehouse_locations") {
    return db.prepare(`SELECT action,location_id::text AS target_id,'warehouse_location' AS target_kind,
        left(response_json->'location'->>'revision',32) AS target_revision
        FROM warehouse_location_requests WHERE company_id=? AND actor_user_id=? AND request_id=?`)
      .bind(input.companyId, actorId, input.requestId).first<Row>();
  }
  return input.module === "sales_fulfillment"
    ? db.prepare(`SELECT action,order_id::text AS target_id,'order' AS target_kind,
        CASE WHEN jsonb_typeof(response_json->'order'->'revision') IN ('number','string') THEN left(response_json->'order'->>'revision',32) END AS target_revision
        FROM sales_fulfillment_requests WHERE company_id=? AND actor_user_id=? AND request_id=?`)
      .bind(input.companyId, actorId, input.requestId).first<Row>()
    : db.prepare(`SELECT action,CASE WHEN action='create_account' THEN 'cash_account' ELSE 'settlement_bill' END AS target_kind,
        CASE WHEN action='create_account' THEN left(response_json->'account'->>'id',32) ELSE left(response_json->'bill'->>'id',32) END AS target_id,
        CASE WHEN action<>'create_account' THEN left(response_json->'bill'->>'revision',32) END AS target_revision
        FROM settlement_requests WHERE company_id=? AND actor_user_id=? AND request_id=?`)
      .bind(input.companyId, actorId, input.requestId).first<Row>();
}

function result(input: RecoveryIdentity, state: RecoveryResult["state"], operationAction?: string): RecoveryResult {
  return { companyId: input.companyId, module: input.module, requestId: input.requestId, state, ...(operationAction ? { operationAction } : {}), canReadTarget: false };
}
async function committedResult(db: Db, input: RecoveryIdentity, receipt: Row, permissions: readonly string[]) {
  const response = result(input, "committed", String(receipt.action));
  const mayRead = input.module === "sales_fulfillment" ? permissions.includes("orders.read") && permissions.includes("inventory.read")
    : input.module === "warehouse_locations" ? permissions.includes("inventory.read") : permissions.includes("finance.read");
  const id = Number(receipt.target_id), revision = Number(receipt.target_revision), kind = receipt.target_kind;
  if (!mayRead || !Number.isSafeInteger(id) || id <= 0 || !["order", "cash_account", "settlement_bill", "warehouse_location"].includes(String(kind))) return response;
  // Do not trust a corrupt legacy response to point at another company's record.
  const table = kind === "order" ? "orders" : kind === "cash_account" ? "cash_accounts" : kind === "warehouse_location" ? "warehouse_locations" : "settlement_bills";
  if (!await db.prepare(`SELECT id FROM ${table} WHERE company_id=? AND id=?`).bind(input.companyId, id).first()) return response;
  response.canReadTarget = true;
  response.target = { kind: kind as RecoveryTarget["kind"], id, ...(Number.isSafeInteger(revision) && revision > 0 ? { revision } : {}) };
  return response;
}

export async function lookupOperationReceipt(db: Db, actor: Actor, input: RecoveryIdentity): Promise<RecoveryResult> {
  const permissions = await memberPermissions(db, input.companyId, actor.id);
  if (!await recoveryAvailable(db, input.module)) throw new AuthError("请先完成请求恢复功能的数据库升级", 409, "operation_recovery_upgrade_required");
  const receipt = await ownReceipt(db, input, actor.id);
  if (receipt) return committedResult(db, input, receipt, permissions);
  const fence = await db.prepare("SELECT id FROM operation_request_fences WHERE company_id=? AND module=? AND actor_user_id=? AND request_id=?")
    .bind(input.companyId, input.module, actor.id, input.requestId).first();
  // Absence is deliberately not proof of failure: the original HTTP request can still arrive later.
  return fence ? result(input, "stopped") : result(input, "unresolved");
}

export async function stopOperationRequest(db: Db, actor: Actor, input: RecoveryIdentity): Promise<RecoveryResult> {
  if (!await recoveryAvailable(db, input.module)) throw new AuthError("请先完成请求恢复功能的数据库升级", 409, "operation_recovery_upgrade_required");
  try {
    return await db.transaction(async tx => {
      await tx.prepare("SET LOCAL lock_timeout='5s'").run();
      const lock = input.module === "settlements" ? "zhixu-settlement-ledger-v1" : "zhixu-inventory-adjust-v1";
      await tx.prepare("SELECT pg_advisory_xact_lock(hashtext(?),?)").bind(lock, input.companyId).run();
      const permissions = await memberPermissions(tx, input.companyId, actor.id, true);
      const receipt = await ownReceipt(tx, input, actor.id);
      if (receipt) return committedResult(tx, input, receipt, permissions);
      const existing = await tx.prepare("SELECT id FROM operation_request_fences WHERE company_id=? AND module=? AND actor_user_id=? AND request_id=?")
        .bind(input.companyId, input.module, actor.id, input.requestId).first();
      if (existing) return result(input, "stopped");
      await tx.prepare("INSERT INTO operation_request_fences(company_id,module,actor_user_id,request_id) VALUES (?,?,?,?)")
        .bind(input.companyId, input.module, actor.id, input.requestId).run();
      await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(input.companyId, actor.id, actor.displayName, "stop_operation_request", "operation_request", input.requestId,
          safeAuditJson({ module: input.module, reason: "本人终止尚未执行的原请求", businessReversed: false })).run();
      return result(input, "stopped");
    });
  } catch (error) {
    if ((error as { code?: string }).code === "55P03") throw new AuthError("原业务正在处理中，尚未终止，请稍后继续核对；不要重新登记", 409, "operation_recovery_busy");
    throw error;
  }
}
