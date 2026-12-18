import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

/** Synthetic master-data fixture. Never opens a connection or writes outside the exact UI validation DB. */
export async function seedWarehouseLocationsPreview({ db, companyId, actorId }) {
  const database = await db.prepare("SELECT current_database() AS name").first();
  if (!/^zhixu_validation_ui_production_[a-f0-9]{32}$/.test(String(database?.name ?? ""))) throw new Error("Warehouse location preview requires the exact randomly named isolated production UI database");
  if (![companyId, actorId].every(id => Number.isInteger(id) && id > 0 && id <= 2147483647)) throw new Error("A valid synthetic company and actor are required");
  const member = await db.prepare(`SELECT u.id,u.display_name FROM users u JOIN company_members m ON m.user_id=u.id
    JOIN companies c ON c.id=m.company_id WHERE u.id=? AND m.company_id=? AND u.status='active' AND u.must_change_password=0
    AND m.status='active' AND c.status='active' AND m.role IN ('owner','admin')`).bind(actorId, companyId).first();
  if (!member) throw new Error("Active same-company owner/admin required for the synthetic location fixture");
  const ready = await db.prepare("SELECT to_regclass('public.warehouse_locations') IS NOT NULL AND to_regclass('public.warehouse_location_versions') IS NOT NULL AND to_regclass('public.warehouse_location_requests') IS NOT NULL AS ready").first();
  if (!ready?.ready) throw new Error("Apply the reviewed warehouse-location migration to this isolated database before seeding");
  const { mutateWarehouseLocations } = await import("../lib/warehouse-locations-mutations.ts");
  const { getWarehouseLocations, parseWarehouseLocationsReadQuery } = await import("../lib/warehouse-locations-read.ts");
  const actor = { id: actorId, displayName: String(member.display_name) }, suffix = randomUUID().slice(0, 8).toUpperCase();
  const prefix = `LOCATION-${suffix}`, fieldKey = `preview_location_note_${suffix.toLowerCase()}`;
  const insert = async (sql, values) => Number((await db.prepare(`${sql} RETURNING id`).bind(...values).first()).id);
  const warehouse = { id: await insert("INSERT INTO warehouses(company_id,code,name) VALUES (?,?,?)", [companyId, `${prefix}-WH`, "仓储位置验收仓（虚构）"]), code: `${prefix}-WH`, name: "仓储位置验收仓（虚构）" };
  const customField = { id: await insert("INSERT INTO custom_field_definitions(company_id,entity_type,field_key,label,data_type,required) VALUES (?,'warehouse_location',?,?,'text',0)", [companyId, fieldKey, "位置存放提示（预览）"]), fieldKey, label: "位置存放提示（预览）" };
  const mutate = payload => mutateWarehouseLocations(db, companyId, actor, { companyId, requestId: randomUUID(), reason: "虚构预览仓储位置档案操作", ...payload });
  const create = async (kind, parentId, code, name, sortOrder = 0) => (await mutate({ action: "create", warehouseId: warehouse.id, kind, parentId, code: `${prefix}-${code}`, name, sortOrder, notes: "仅隔离验收；不代表货位实存数量", customValues: { [fieldKey]: "虚构位置存放说明" } })).location;
  // Separate real commits are intentional: every location revision retains its own final snapshot.
  const zone = await create("zone", null, "Z1", "A 库区（虚构）"), rack = await create("rack", zone.id, "R1", "A-01 货架（虚构）");
  let bin = await create("bin", rack.id, "B1", "A-01-01 货位（虚构）");
  const directBin = await create("bin", null, "DIRECT", "仓库直属货位（虚构）"), archivedBin = await create("bin", null, "ARCHIVED", "停用货位（虚构）");
  await mutate({ action: "archive", id: archivedBin.id, revision: archivedBin.revision, reason: "虚构预览停用位置保留历史" });
  const paddingIds = [];
  for (let index = 1; index <= 25; index++) paddingIds.push((await create("bin", null, `PAGE-${String(index).padStart(2, "0")}`, `分页货位 ${String(index).padStart(2, "0")}（虚构）`, index)).id);
  for (let index = 1; index <= 25; index++) bin = (await mutate({ action: "update", id: bin.id, revision: bin.revision, parentId: rack.id, code: bin.code, name: bin.name, notes: `历史分页验收第 ${index} 次修改（虚构）`, sortOrder: 0, customValues: { [fieldKey]: `第 ${index} 版存放提示（虚构）` }, reason: `虚构预览位置版本 ${index} 留痕` })).location;
  const read = params => getWarehouseLocations(db, parseWarehouseLocationsReadQuery(new URLSearchParams({ companyId: String(companyId), ...params })), ["inventory.read"]);
  const list = await read({ warehouseId: String(warehouse.id), pageSize: "100" }), roots = await read({ mode: "children", warehouseId: String(warehouse.id), parentId: "0", pageSize: "100" });
  const history = await read({ mode: "history", id: String(bin.id), pageSize: "100" });
  assert.equal(list.total, 30); assert.equal(roots.total, 28); assert.equal(history.total, 26); assert.equal(history.currentRevision, 26);
  assert.equal(list.rows.filter(row => row.status === "active").length, 29); assert.equal(list.rows.filter(row => row.status === "archived").length, 1);
  assert.deepEqual(bin.path.map(row => row.id), [zone.id, rack.id, bin.id]);
  for (const table of ["inventory_balances", "inventory_movements", "inventory_documents", "sales_stock_reservations"]) {
    const result = await db.prepare(`SELECT COUNT(*)::integer AS total FROM ${table} WHERE company_id=? AND warehouse_id=?`).bind(companyId, warehouse.id).first();
    assert.equal(result.total, 0, "A location master fixture must not introduce stock activity");
  }
  return { companyId, warehouse, query: prefix, prefix, zoneId: zone.id, rackId: rack.id, binId: bin.id, directBinId: directBin.id, archivedBinId: archivedBin.id, paddingIds, historyLocationId: bin.id, customField,
    expected: { locationRows: 30, rootRows: 28, zoneChildren: 1, rackChildren: 1, historyVersions: 26, activeRows: 29, archivedRows: 1, stockRows: 0 } };
}
