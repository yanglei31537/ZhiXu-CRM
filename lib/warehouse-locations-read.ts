import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { jsonRecordForResponse } from "./enterprise-api-security";
import { WAREHOUSE_LOCATION_KINDS, WAREHOUSE_LOCATION_STATUSES, type WarehouseLocation, type WarehouseLocationKind, type WarehouseLocationPathEntry, type WarehouseLocationStatus, type WarehouseLocationsReadMode, type WarehouseLocationsReadQuery, type WarehouseLocationsResponse, type WarehouseLocationVersion } from "./warehouse-locations-types";

type Row = Record<string, unknown>;
type Value = string | number;
const invalid = (message: string): never => { throw new AuthError(message, 400, "warehouse_locations_query_invalid"); };
const inconsistent = (): never => { throw new AuthError("仓储位置层级或版本快照不完整，请联系管理员核对", 409, "warehouse_location_data_inconsistent"); };
const notFound = (): never => { throw new AuthError("仓储位置或仓库不存在，或不属于当前公司", 404, "warehouse_location_not_found"); };
function identifier(value: string | null, label: string, zero = false) {
  if (zero && value === "0") return 0;
  if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 2_147_483_647) return invalid(`${label}无效`);
  return Number(value);
}
export function parseWarehouseLocationsReadQuery(params: URLSearchParams): WarehouseLocationsReadQuery {
  const common = ["companyId", "mode"], filterKeys = ["q", "status", "kind", "warehouseId", "parentId", "includeDescendants"];
  const allowed = new Set([...common, "id", "page", "pageSize", ...filterKeys]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) invalid("仓储位置查询包含不支持或重复的参数");
  const companyId = identifier(params.get("companyId"), "公司"), mode = (params.get("mode") ?? "list") as WarehouseLocationsReadMode;
  if (!["list", "children", "detail", "history", "warehouses", "parents"].includes(mode)) invalid("仓储位置查询类型无效");
  const modeKeys: Record<WarehouseLocationsReadMode, string[]> = {
    list: ["page", "pageSize", ...filterKeys], children: ["page", "pageSize", "warehouseId", "parentId", "q", "status", "kind"],
    detail: ["id"], history: ["id", "page", "pageSize"], warehouses: ["page", "pageSize", "q", "status"], parents: ["page", "pageSize", "warehouseId", "kind", "q", "status"],
  };
  for (const key of params.keys()) if (![...common, ...modeKeys[mode]].includes(key)) invalid("当前查询类型不能混用其他筛选参数");
  const id = params.has("id") ? identifier(params.get("id"), "仓储位置") : null;
  if (["detail", "history"].includes(mode) && id === null) invalid("详情或历史查询必须指定仓储位置");
  const page = params.has("page") ? identifier(params.get("page"), "页码") : 1, pageSize = params.has("pageSize") ? identifier(params.get("pageSize"), "每页条数") : 20;
  if (page > 1_000_000 || ![20, 50, 100].includes(pageSize)) invalid("页码或每页条数无效");
  const q = params.get("q") ?? "", status = params.get("status") ?? "", kind = params.get("kind") ?? "";
  if (q.length > 120 || /[\u0000-\u001f\u007f]/.test(q)) invalid("搜索内容不能超过120字或包含控制字符");
  if (status !== "" && !WAREHOUSE_LOCATION_STATUSES.includes(status as WarehouseLocationStatus)) invalid("位置状态无效");
  if (kind !== "" && !WAREHOUSE_LOCATION_KINDS.includes(kind as WarehouseLocationKind)) invalid("位置类型无效");
  const warehouseId = params.has("warehouseId") ? identifier(params.get("warehouseId"), "仓库") : null;
  const parentId = params.has("parentId") ? identifier(params.get("parentId"), "父位置", true) : null;
  const descendants = params.get("includeDescendants") ?? "0";
  if (!["0", "1"].includes(descendants)) invalid("是否包含后代只能为0或1");
  if (parentId !== null && warehouseId === null) invalid("父位置筛选必须指定所属仓库");
  if (params.has("includeDescendants") && parentId === null) invalid("后代筛选必须指定父位置，仓库根请使用parentId=0");
  if (mode === "children" && (warehouseId === null || parentId === null)) invalid("子节点查询必须指定仓库与父位置，仓库根请使用parentId=0");
  if (mode === "parents" && (warehouseId === null || kind === "")) invalid("父位置候选必须指定仓库与目标位置类型");
  return { companyId, mode, id, page, pageSize, filters: { q: q.trim(), status: status as "" | WarehouseLocationStatus, kind: kind as "" | WarehouseLocationKind, warehouseId, parentId, includeDescendants: descendants === "1" } };
}
function safeId(value: unknown): number { if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) return inconsistent(); return value; }
function text(value: unknown): string { if (typeof value !== "string") return inconsistent(); return value; }
function kind(value: unknown): WarehouseLocationKind { if (!WAREHOUSE_LOCATION_KINDS.includes(value as WarehouseLocationKind)) return inconsistent(); return value as WarehouseLocationKind; }
function status(value: unknown): WarehouseLocationStatus { if (!WAREHOUSE_LOCATION_STATUSES.includes(value as WarehouseLocationStatus)) return inconsistent(); return value as WarehouseLocationStatus; }
function pathEntry(row: Row, prefix = ""): WarehouseLocationPathEntry { return { id: safeId(row[`${prefix}id`]), code: text(row[`${prefix}code`]), name: text(row[`${prefix}name`]), kind: kind(row[`${prefix}kind`]) }; }
function validatePath(path: WarehouseLocationPathEntry[], leafId: number, leafKind: WarehouseLocationKind, parentId: number | null) {
  if (!path.length || path.length > 3 || path.at(-1)?.id !== leafId || path.at(-1)?.kind !== leafKind || new Set(path.map(p => p.id)).size !== path.length) return inconsistent();
  if (parentId !== (path.length > 1 ? path[path.length - 2].id : null)) return inconsistent();
  for (let i = 0; i < path.length; i++) {
    if (path[i].kind === "zone" && i !== 0) return inconsistent();
    if (path[i].kind === "rack" && (i !== 1 || path[0].kind !== "zone")) return inconsistent();
    if (path[i].kind === "bin" && i !== path.length - 1) return inconsistent();
  }
}
const from = `FROM warehouse_locations n
 JOIN warehouses w ON w.id=n.warehouse_id AND w.company_id=n.company_id
 JOIN users creator ON creator.id=n.created_by_user_id JOIN users editor ON editor.id=n.updated_by_user_id
 LEFT JOIN warehouse_locations p ON p.id=n.parent_id AND p.company_id=n.company_id AND p.warehouse_id=n.warehouse_id
 LEFT JOIN warehouse_locations g ON g.id=p.parent_id AND g.company_id=n.company_id AND g.warehouse_id=n.warehouse_id`;
const projection = `n.*,n.created_at::text AS created_at,n.updated_at::text AS updated_at,w.code AS warehouse_code,w.name AS warehouse_name,w.status AS warehouse_status,
 creator.display_name AS created_by,editor.display_name AS updated_by,
 p.id AS parent_id_actual,p.code AS parent_code,p.name AS parent_name,p.kind AS parent_kind,p.status AS parent_status,p.parent_id AS grandparent_id,
 g.id AS grandparent_id_actual,g.code AS grandparent_code,g.name AS grandparent_name,g.kind AS grandparent_kind,g.status AS grandparent_status,g.parent_id AS ancestor_overflow,
 (SELECT COUNT(*)::integer FROM warehouse_locations c WHERE c.company_id=n.company_id AND c.warehouse_id=n.warehouse_id AND c.parent_id=n.id) AS direct_child_count`;
export async function mapWarehouseLocationRow(row: Row): Promise<WarehouseLocation> {
  const id = safeId(row.id), parentId = row.parent_id == null ? null : safeId(row.parent_id), nodeKind = kind(row.kind);
  if ((parentId !== null && row.parent_id_actual !== parentId) || (row.grandparent_id != null && row.grandparent_id_actual !== row.grandparent_id) || row.ancestor_overflow != null) return inconsistent();
  const path = [...(row.grandparent_id_actual != null ? [pathEntry({ ...row, grandparent_id: row.grandparent_id_actual }, "grandparent_")] : []), ...(row.parent_id_actual != null ? [pathEntry({ ...row, parent_id: row.parent_id_actual }, "parent_")] : []), pathEntry(row)];
  validatePath(path, id, nodeKind, parentId);
  const warehouseStatus = status(row.warehouse_status), nodeStatus = status(row.status), count = Number(row.direct_child_count);
  if (!Number.isInteger(count) || count < 0 || !Number.isInteger(row.sort_order) || Number(row.sort_order) < 0 || !Number.isInteger(row.revision) || Number(row.revision) < 1) return inconsistent();
  const parentStatus = row.parent_id_actual == null ? "active" : status(row.parent_status), grandparentStatus = row.grandparent_id_actual == null ? "active" : status(row.grandparent_status);
  return { id, companyId: safeId(row.company_id), warehouseId: safeId(row.warehouse_id), warehouseCode: text(row.warehouse_code), warehouseName: text(row.warehouse_name), warehouseStatus,
    parentId, kind: nodeKind, code: text(row.code), name: text(row.name), status: nodeStatus, notes: text(row.notes), sortOrder: Number(row.sort_order), customValues: await jsonRecordForResponse(row.custom_values), revision: Number(row.revision),
    createdByUserId: safeId(row.created_by_user_id), updatedByUserId: safeId(row.updated_by_user_id), createdBy: text(row.created_by), updatedBy: text(row.updated_by), createdAt: text(row.created_at), updatedAt: text(row.updated_at), path,
    effectiveActive: [warehouseStatus, nodeStatus, parentStatus, grandparentStatus].every(s => s === "active"), directChildCount: count, hasChildren: count > 0 };
}
/** A mutation may call this inside its existing transaction. No nested isolation change or stock access. */
export async function readWarehouseLocation(db: PostgresDatabase, companyId: number, id: number): Promise<WarehouseLocation> {
  const row = await db.prepare(`SELECT ${projection} ${from} WHERE n.company_id=? AND n.id=?`).bind(companyId, id).first<Row>();
  if (!row) return notFound();
  return mapWarehouseLocationRow(row);
}
function assertPage(total: number, query: WarehouseLocationsReadQuery) { if (query.page > Math.max(1, Math.ceil(total / query.pageSize))) throw new AuthError("页码超过当前查询范围，请返回有效页", 400, "warehouse_locations_page_out_of_range"); }
const basis = { basis: "location_master_data_only" as const };
function paging(query: WarehouseLocationsReadQuery, total: number) { return { companyId: query.companyId, ...basis, total, page: query.page, pageSize: query.pageSize, filters: query.filters }; }
async function decodeVersion(row: Row, current: WarehouseLocation): Promise<WarehouseLocationVersion> {
  const { companyId, id: locationId } = current;
  let raw: unknown;
  try { raw = typeof row.snapshot_json === "string" ? JSON.parse(row.snapshot_json) : row.snapshot_json; } catch { return inconsistent(); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return inconsistent();
  const s = raw as Row;
  if (s.id !== locationId || s.companyId !== companyId || s.warehouseId !== current.warehouseId || s.kind !== current.kind || s.revision !== row.revision || s.updatedByUserId !== row.actor_user_id || !Array.isArray(s.path)) return inconsistent();
  const path = s.path.map(entry => { if (!entry || typeof entry !== "object" || Array.isArray(entry)) return inconsistent(); return pathEntry(entry as Row); });
  const parentId = s.parentId == null ? null : safeId(s.parentId), nodeKind = kind(s.kind);
  validatePath(path, locationId, nodeKind, parentId);
  if (!Number.isInteger(s.revision) || Number(s.revision) < 1 || !Number.isInteger(s.sortOrder) || Number(s.sortOrder) < 0 || !Number.isInteger(s.directChildCount) || Number(s.directChildCount) < 0 || typeof s.effectiveActive !== "boolean" || s.hasChildren !== (Number(s.directChildCount) > 0)) return inconsistent();
  if (!["create", "update", "archive", "restore"].includes(String(row.action))) return inconsistent();
  const snapshot: WarehouseLocation = { id: locationId, companyId, warehouseId: safeId(s.warehouseId), warehouseCode: text(s.warehouseCode), warehouseName: text(s.warehouseName), warehouseStatus: status(s.warehouseStatus), parentId,
    kind: nodeKind, code: text(s.code), name: text(s.name), status: status(s.status), notes: text(s.notes), sortOrder: Number(s.sortOrder), customValues: await jsonRecordForResponse(s.customValues), revision: Number(s.revision),
    createdByUserId: safeId(s.createdByUserId), updatedByUserId: safeId(s.updatedByUserId), createdBy: text(s.createdBy), updatedBy: text(s.updatedBy), createdAt: text(s.createdAt), updatedAt: text(s.updatedAt), path, effectiveActive: s.effectiveActive, directChildCount: Number(s.directChildCount), hasChildren: s.hasChildren as boolean };
  return { id: safeId(row.id), locationId, revision: Number(row.revision), action: row.action as WarehouseLocationVersion["action"], reason: text(row.reason), actorUserId: safeId(row.actor_user_id), actorDisplayName: snapshot.updatedBy, requestId: text(row.request_id), createdAt: text(row.created_at), snapshot };
}
export async function getWarehouseLocations(db: PostgresDatabase, query: WarehouseLocationsReadQuery, permissions: readonly string[]): Promise<WarehouseLocationsResponse> {
  if (!permissions.includes("inventory.read") && !permissions.includes("warehouse.read")) throw new AuthError("没有查看仓储位置的权限", 403, "permission_denied");
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='15s'").run();
    const ready = await tx.prepare("SELECT to_regclass('public.warehouse_locations') IS NOT NULL AND to_regclass('public.warehouse_location_versions') IS NOT NULL AND to_regclass('public.warehouse_location_requests') IS NOT NULL AS ready").first<{ ready: boolean }>();
    if (!ready?.ready) throw new AuthError("仓储位置档案需要先完成数据库升级", 409, "warehouse_locations_upgrade_required");
    if (query.mode === "detail") return { companyId: query.companyId, ...basis, mode: "detail", location: await readWarehouseLocation(tx, query.companyId, query.id!) };
    if (query.mode === "history") {
      const current = await readWarehouseLocation(tx, query.companyId, query.id!);
      const total = Number((await tx.prepare("SELECT COUNT(*)::integer AS total FROM warehouse_location_versions WHERE company_id=? AND location_id=?").bind(query.companyId, query.id!).first<{ total: number }>())?.total ?? 0);
      assertPage(total, query);
      const rows = await tx.prepare("SELECT id,revision,action,reason,actor_user_id,request_id,snapshot_json,created_at::text AS created_at FROM warehouse_location_versions WHERE company_id=? AND location_id=? ORDER BY revision DESC,id DESC LIMIT ? OFFSET ?").bind(query.companyId, query.id!, query.pageSize, (query.page - 1) * query.pageSize).all<Row>();
      return { ...paging(query, total), mode: "history", locationId: current.id, currentRevision: current.revision, rows: await Promise.all(rows.results.map(r => decodeVersion(r, current))) };
    }
    const f = query.filters;
    if (query.mode === "warehouses") {
      const where = "company_id=? AND (?='' OR status=?) AND (?='' OR strpos(lower(code),lower(?))>0 OR strpos(lower(name),lower(?))>0)", values: Value[] = [query.companyId, f.status, f.status, f.q, f.q, f.q];
      const total = Number((await tx.prepare(`SELECT COUNT(*)::integer AS total FROM warehouses WHERE ${where}`).bind(...values).first<{ total: number }>())?.total ?? 0); assertPage(total, query);
      const rows = await tx.prepare(`SELECT id,code,name,status FROM warehouses WHERE ${where} ORDER BY code,id LIMIT ? OFFSET ?`).bind(...values, query.pageSize, (query.page - 1) * query.pageSize).all<Row>();
      return { ...paging(query, total), mode: "warehouses", rows: rows.results.map(r => ({ id: safeId(r.id), code: text(r.code), name: text(r.name), status: status(r.status), selectable: r.status === "active" })) };
    }
    let warehouseStatus: WarehouseLocationStatus | null = null;
    if (f.warehouseId !== null) {
      const warehouse = await tx.prepare("SELECT status FROM warehouses WHERE company_id=? AND id=?").bind(query.companyId, f.warehouseId).first<Row>();
      if (!warehouse) return notFound(); warehouseStatus = status(warehouse.status);
    }
    if (f.parentId !== null && f.parentId !== 0) {
      const parent = await tx.prepare("SELECT id FROM warehouse_locations WHERE company_id=? AND warehouse_id=? AND id=?").bind(query.companyId, f.warehouseId!, f.parentId).first<Row>();
      if (!parent) return notFound();
    }
    const where = ["n.company_id=?"], values: Value[] = [query.companyId];
    if (f.warehouseId !== null) { where.push("n.warehouse_id=?"); values.push(f.warehouseId); }
    if (f.status) { where.push("n.status=?"); values.push(f.status); }
    if (f.q) { where.push("(strpos(lower(n.code),lower(?))>0 OR strpos(lower(n.name),lower(?))>0 OR strpos(lower(n.notes),lower(?))>0)"); values.push(f.q, f.q, f.q); }
    if (query.mode === "parents") where.push(f.kind === "zone" ? "false" : f.kind === "rack" ? "n.kind='zone'" : "n.kind IN ('zone','rack')");
    else {
      if (f.kind) { where.push("n.kind=?"); values.push(f.kind); }
      if (f.parentId === 0 && !f.includeDescendants) where.push("n.parent_id IS NULL");
      else if (f.parentId !== null && f.parentId !== 0) {
        where.push(f.includeDescendants ? "(n.parent_id=? OR p.parent_id=?)" : "n.parent_id=?"); values.push(f.parentId); if (f.includeDescendants) values.push(f.parentId);
      }
    }
    const scope = `${from} WHERE ${where.join(" AND ")}`;
    const total = Number((await tx.prepare(`SELECT COUNT(*)::integer AS total ${scope}`).bind(...values).first<{ total: number }>())?.total ?? 0); assertPage(total, query);
    const rows = await tx.prepare(`SELECT ${projection} ${scope} ORDER BY n.sort_order,n.code,n.id LIMIT ? OFFSET ?`).bind(...values, query.pageSize, (query.page - 1) * query.pageSize).all<Row>();
    const locations = await Promise.all(rows.results.map(mapWarehouseLocationRow));
    if (query.mode === "parents") return { ...paging(query, total), mode: "parents", rootAllowed: f.kind !== "rack" && warehouseStatus === "active", rows: locations.map(location => ({ ...location, selectable: location.effectiveActive })) };
    return { ...paging(query, total), mode: query.mode, rows: locations };
  });
}
