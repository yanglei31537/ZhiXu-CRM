import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, isCompanyRole, permissionsForMembership } from "./auth";
import { safeAuditJson } from "./enterprise-api-security";
import type { PoolRules } from "./lead-pool-types";

export type Db = PostgresDatabase;
export type Scope = { companyId: number; userId: number };
export type Actor = { id: number; displayName: string; canCorrect: boolean; canWrite: boolean; canMail: boolean };
type Member = { user_id: number; display_name: string; role: string; access_policy: unknown };

export function fail(message: string, status = 409): never {
  throw new AuthError(message, status, "pool_" + status);
}

export function integer(value: unknown, label: string, max = 2147483647, min = 1) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) fail(label + "无效", 400);
  return value;
}

export async function lockCompany(db: Db, companyId: number) {
  if (!await db.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first()) {
    fail("公司不存在或已停用", 404);
  }
}

const memberSql = `SELECT m.user_id,m.role,m.access_policy,u.display_name FROM company_members m
  JOIN users u ON u.id=m.user_id JOIN companies c ON c.id=m.company_id
  WHERE m.company_id=? AND m.status='active' AND u.status='active' AND c.status='active'`;
function actorFor(row: Member | null): Actor | null {
  if (!row || !isCompanyRole(row.role)) return null;
  const grants = permissionsForMembership(row.role, row.access_policy);
  if (!grants.includes("crm.read") || !grants.includes("customers.read")) return null;
  const canWrite = grants.includes("customers.write");
  return {
    id: row.user_id, displayName: row.display_name, canWrite,
    canCorrect: canWrite && grants.includes("records.correct"),
    // Unknown senders have no responsible contact yet. An employee's limited
    // contact inbox grant must never turn into company-wide mailbox access.
    canMail: grants.includes("email.read") && (row.role === "admin" || row.role === "owner"),
  };
}

export async function member(db: Db, companyId: number, userId: number) {
  const row = await db.prepare(memberSql + " AND m.user_id=? FOR SHARE OF m,u,c").bind(companyId, userId).first<Member>();
  return actorFor(row);
}

export async function currentActor(db: Db, scope: Scope, write = false) {
  const actor = await member(db, scope.companyId, scope.userId);
  if (!actor || (write && !actor.canWrite)) fail("没有当前公司的线索操作权限", 403);
  return actor;
}

export async function eligibleMembers(db: Db, companyId: number) {
  const rows = await db.prepare(memberSql + " ORDER BY u.display_name,m.user_id FOR SHARE OF m,u")
    .bind(companyId).all<Member>();
  return rows.results.map(actorFor).filter((a): a is Actor => !!a?.canWrite);
}

export type SavedRules = PoolRules & { cursor: number; updatedBy: number | null };
export async function rulesFor(db: Db, companyId: number): Promise<SavedRules> {
  const r = await db.prepare(`SELECT revision,holding_limit,daily_limit,recycle_days,rotation,cursor_index,updated_by
    FROM crm_pool_rules WHERE company_id=?`).bind(companyId).first<{
      revision: number; holding_limit: number; daily_limit: number; recycle_days: number;
      rotation: number[]; cursor_index: number; updated_by: number;
    }>();
  return {
    revision: r?.revision ?? 0, holdingLimit: r?.holding_limit ?? 50, dailyLimit: r?.daily_limit ?? 20,
    recycleDays: r?.recycle_days ?? 0, rotation: r?.rotation ?? [], cursor: r?.cursor_index ?? 0, updatedBy: r?.updated_by ?? null,
  };
}

export async function audit(db: Db, companyId: number, actor: Actor, action: string, id: number, data: object) {
  const entity = action.startsWith("inbox_") ? "crm_inbox_pending" : action === "pool_rules" ? "crm_pool_rule" : "crm_pool_entry";
  await db.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?,?,?,?::jsonb)`).bind(companyId, actor.id, actor.displayName, action, entity, String(id), safeAuditJson(data)).run();
}
