import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, isCompanyRole, permissionsForMembership } from "./auth";
import { jsonRecordForResponse, protectDefinedCustomValues, safeAuditJson } from "./enterprise-api-security";
import { purchaseRequestFingerprint } from "./purchasing-input";
import { assertOperationNotStopped } from "./operation-recovery-service";
import { locationFault, parseWarehouseLocationMutation, WarehouseLocationError, type WarehouseLocationAction } from "./warehouse-locations-input";
import { readWarehouseLocation } from "./warehouse-locations-read";
import type { WarehouseLocation } from "./warehouse-locations-types";

type Db = PostgresDatabase;
type Actor = { id: number; displayName: string };
type Row = Record<string, unknown>;
export type WarehouseLocationMutationResult = { companyId: number; action: WarehouseLocationAction; requestId: string; actorUserId: number; location: WarehouseLocation; replayed: boolean };
const storedObject = (value: unknown): Row => typeof value === "string" ? JSON.parse(value) as Row : value as Row;
async function decodeReceipt(value: unknown): Promise<WarehouseLocationMutationResult> {
  const response = storedObject(value) as WarehouseLocationMutationResult;
  return { ...response, location: { ...response.location, customValues: await jsonRecordForResponse(response.location.customValues) }, replayed: true };
}
async function authorize(tx: Db, companyId: number, actorId: number, action: WarehouseLocationAction) {
  const member = await tx.prepare(`SELECT m.role,m.access_policy,u.display_name FROM company_members m JOIN companies c ON c.id=m.company_id JOIN users u ON u.id=m.user_id
    WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND c.status='active' AND u.status='active' AND u.must_change_password=0 FOR SHARE OF m,c,u`)
    .bind(companyId, actorId).first<{ role: string; display_name: string; access_policy: unknown }>();
  if (!member || !isCompanyRole(member.role)) throw new AuthError("需要当前公司的有效成员账号", 403, "company_access_denied");
  const permissions = permissionsForMembership(member.role, member.access_policy);
  const warehouseCreate = action === "create" && permissions.includes("warehouse.read") && permissions.includes("warehouse.write");
  if (!warehouseCreate && (!permissions.includes("inventory.read") || !permissions.includes("inventory.write") || (["archive", "restore"].includes(action) && !permissions.includes("inventory.approve")))) {
    throw new AuthError("没有执行此仓储位置操作的权限", 403, "permission_denied");
  }
  return member.display_name;
}
async function validateParent(tx: Db, companyId: number, warehouseId: number, kind: string, parentId: number | null, mustBeActive: boolean) {
  const warehouse = await tx.prepare("SELECT id,status FROM warehouses WHERE company_id=? AND id=? FOR SHARE").bind(companyId, warehouseId).first<Row>();
  if (!warehouse) locationFault("warehouseId", "仓库不存在或不属于当前公司", 404, "warehouse_location_not_found");
  if (mustBeActive && warehouse.status !== "active") locationFault("warehouseId", "仓库已停用，不能新增、移位或启用位置", 409, "warehouse_location_parent_inactive");
  if ((kind === "zone" && parentId !== null) || (kind === "rack" && parentId === null)) locationFault("parentId", "库区须直属仓库，货架须归属库区");
  if (parentId === null) return;
  const parent = await tx.prepare("SELECT id,parent_id,kind,status FROM warehouse_locations WHERE company_id=? AND warehouse_id=? AND id=? FOR SHARE").bind(companyId, warehouseId, parentId).first<Row>();
  if (!parent) locationFault("parentId", "上级位置不存在或不属于同一公司和仓库", 404, "warehouse_location_not_found");
  if (!((kind === "rack" && parent.kind === "zone") || (kind === "bin" && ["zone", "rack"].includes(String(parent.kind))))) locationFault("parentId", "上级位置类型不符合库区、货架、货位层级");
  const grandparent = parent.parent_id == null ? null : await tx.prepare("SELECT status FROM warehouse_locations WHERE company_id=? AND warehouse_id=? AND id=? FOR SHARE").bind(companyId, warehouseId, Number(parent.parent_id)).first<Row>();
  if (mustBeActive && (parent.status !== "active" || (grandparent && grandparent.status !== "active"))) locationFault("parentId", "上级位置已停用，请先启用上级位置", 409, "warehouse_location_parent_inactive");
}
async function customValues(tx: Db, companyId: number, submitted: unknown, preserved?: unknown) {
  try { return await protectDefinedCustomValues(tx, companyId, "warehouse_location", submitted, preserved); }
  catch (error) {
    if (error instanceof AuthError) throw new WarehouseLocationError(error.message, error.status, error.code, { customValues: error.message });
    throw error;
  }
}

/** Master-only mutations: no inventory balance, movement, cost or reservation is read or written. */
export async function mutateWarehouseLocations(db: Db, companyId: number, actor: Actor, payload: unknown): Promise<WarehouseLocationMutationResult> {
  const input = parseWarehouseLocationMutation(payload);
  if (input.companyId !== companyId) throw new AuthError("请求公司与授权公司不一致", 403, "company_access_denied");
  const ready = await db.prepare("SELECT to_regclass('public.warehouse_locations') IS NOT NULL AND to_regclass('public.warehouse_location_versions') IS NOT NULL AND to_regclass('public.warehouse_location_requests') IS NOT NULL AS ready").first<{ ready: boolean }>();
  if (!ready?.ready) throw new AuthError("仓储位置档案需要先完成数据库升级", 409, "warehouse_locations_upgrade_required");
  const hash = purchaseRequestFingerprint(payload as Record<string, unknown>);
  try {
    return await db.transaction(async tx => {
      await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-inventory-adjust-v1'),?)").bind(companyId).run();
      const actorName = await authorize(tx, companyId, actor.id, input.action);
      const prior = await tx.prepare("SELECT actor_user_id,request_hash,response_json FROM warehouse_location_requests WHERE company_id=? AND request_id=?").bind(companyId, input.requestId).first<Row>();
      if (prior) {
        if (Number(prior.actor_user_id) !== actor.id || prior.request_hash !== hash) throw new AuthError("此请求标识已用于其他操作内容或操作人，请核对原请求结果", 409, "warehouse_location_request_conflict");
        return decodeReceipt(prior.response_json);
      }
      await assertOperationNotStopped(tx, companyId, actor.id, "warehouse_locations", input.requestId);
      let id: number;
      if (input.action === "create") {
        await validateParent(tx, companyId, input.warehouseId, input.kind, input.parentId, true);
        const protectedValues = await customValues(tx, companyId, input.customValues);
        const inserted = await tx.prepare(`INSERT INTO warehouse_locations(company_id,warehouse_id,parent_id,kind,code,name,notes,sort_order,custom_values,created_by_user_id,updated_by_user_id)
          VALUES (?,?,?,?,?,?,?,?,?::jsonb,?,?) RETURNING id`).bind(companyId, input.warehouseId, input.parentId, input.kind, input.code, input.name, input.notes, input.sortOrder, protectedValues, actor.id, actor.id).first<{ id: number }>();
        id = inserted!.id;
      } else {
        id = input.id;
        const current = await tx.prepare("SELECT * FROM warehouse_locations WHERE company_id=? AND id=? FOR UPDATE").bind(companyId, id).first<Row>();
        if (!current) locationFault("id", "位置不存在或不属于当前公司", 404, "warehouse_location_not_found");
        if (Number(current.revision) !== input.revision) locationFault("revision", "位置已被其他人员修改，请重新查看最新版本", 409, "warehouse_location_revision_conflict");
        if (input.action === "update") {
          const oldParent = current.parent_id == null ? null : Number(current.parent_id);
          await validateParent(tx, companyId, Number(current.warehouse_id), String(current.kind), input.parentId, input.parentId !== oldParent);
          const protectedValues = await customValues(tx, companyId, input.customValues, await jsonRecordForResponse(current.custom_values));
          await tx.prepare("UPDATE warehouse_locations SET parent_id=?,code=?,name=?,notes=?,sort_order=?,custom_values=?::jsonb,revision=revision+1,updated_by_user_id=?,updated_at=now() WHERE company_id=? AND id=?")
            .bind(input.parentId, input.code, input.name, input.notes, input.sortOrder, protectedValues, actor.id, companyId, id).run();
        } else {
          const next = input.action === "archive" ? "archived" : "active";
          if (current.status === next) locationFault("status", "位置已处于该状态，请核对最新版本", 409, "warehouse_location_status_conflict");
          if (input.action === "archive" && await tx.prepare("SELECT id FROM warehouse_locations WHERE company_id=? AND warehouse_id=? AND parent_id=? AND status='active' LIMIT 1").bind(companyId, Number(current.warehouse_id), id).first()) {
            locationFault("status", "仍有启用的下级位置，请逐项处理后再停用；不会自动隐藏下级", 409, "warehouse_location_active_children");
          }
          await validateParent(tx, companyId, Number(current.warehouse_id), String(current.kind), current.parent_id == null ? null : Number(current.parent_id), input.action === "restore");
          await tx.prepare("UPDATE warehouse_locations SET status=?,revision=revision+1,updated_by_user_id=?,updated_at=now() WHERE company_id=? AND id=?").bind(next, actor.id, companyId, id).run();
        }
      }
      const location = await readWarehouseLocation(tx, companyId, id);
      const stored = await tx.prepare("SELECT custom_values FROM warehouse_locations WHERE company_id=? AND id=?").bind(companyId, id).first<Row>();
      const snapshot = { ...location, customValues: storedObject(stored!.custom_values) };
      await tx.prepare("INSERT INTO warehouse_location_versions(company_id,location_id,revision,action,reason,actor_user_id,request_id,snapshot_json) VALUES (?,?,?,?,?,?,?,?::jsonb)")
        .bind(companyId, id, location.revision, input.action, input.reason, actor.id, input.requestId, JSON.stringify(snapshot)).run();
      const response = { companyId, action: input.action, requestId: input.requestId, actorUserId: actor.id, location, replayed: false };
      await tx.prepare("INSERT INTO warehouse_location_requests(company_id,actor_user_id,request_id,request_hash,action,location_id,revision,response_json) VALUES (?,?,?,?,?,?,?,?::jsonb)")
        .bind(companyId, actor.id, input.requestId, hash, input.action, id, location.revision, JSON.stringify({ ...response, location: snapshot })).run();
      await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)")
        .bind(companyId, actor.id, actorName, input.action, "warehouse_location", String(id), safeAuditJson({ warehouseId: location.warehouseId, code: location.code, name: location.name, kind: location.kind, parentId: location.parentId, status: location.status, revision: location.revision, reason: input.reason })).run();
      return response;
    });
  } catch (error) {
    const pgError = error as { code?: string; constraint?: string; message?: string };
    if (pgError.code === "23505" && pgError.constraint === "warehouse_locations_code_uidx") locationFault("code", "该仓库已有相同编码的位置（包括已停用位置）", 409, "warehouse_location_code_conflict");
    if (pgError.code === "23514" && pgError.message?.startsWith("Location")) throw new WarehouseLocationError("位置层级、状态或版本已变化，请重新核对后重试", 409, "warehouse_location_integrity_conflict");
    throw error;
  }
}
