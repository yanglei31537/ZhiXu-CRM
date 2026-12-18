import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { seedWarehouseLocationsPreview } from "../scripts/seed-warehouse-locations-preview.mjs";

function guardDb(name, member = { id: 1, display_name: "隔离测试" }, ready = true) {
  const statements = [];
  return { statements, prepare(sql) { statements.push(sql); return { bind() { return this; }, async first() {
    if (sql.includes("current_database()")) return { name };
    if (sql.includes("FROM users u JOIN company_members")) return member;
    if (sql.includes("to_regclass")) return { ready };
    throw new Error("Fixture must fail before any insert or mutation");
  } }; } };
}
test("location preview refuses main, other validation families and malformed database names before any write", async () => {
  for (const name of ["zhixu", "system_management", `zhixu_validation_location_read_${"a".repeat(32)}`, "zhixu_validation_ui_production_test", `zhixu_validation_ui_production_${"A".repeat(32)}`]) {
    const db = guardDb(name); await assert.rejects(seedWarehouseLocationsPreview({ db, companyId: 1, actorId: 1 }), /exact randomly named/);
    assert.equal(db.statements.length, 1); assert.ok(db.statements.every(sql => sql.startsWith("SELECT")));
  }
});
test("location preview requires int4 identities and an active same-company owner or admin", async () => {
  for (const [companyId, actorId] of [[0, 1], [1, 2147483648], [1.5, 1]]) {
    const db = guardDb(`zhixu_validation_ui_production_${"a".repeat(32)}`);
    await assert.rejects(seedWarehouseLocationsPreview({ db, companyId, actorId }), /valid synthetic/); assert.equal(db.statements.length, 1);
  }
  const db = guardDb(`zhixu_validation_ui_production_${"b".repeat(32)}`, null);
  await assert.rejects(seedWarehouseLocationsPreview({ db, companyId: 1, actorId: 1 }), /same-company owner/);
  assert.equal(db.statements.length, 2); assert.match(db.statements[1], /must_change_password=0/);
});
test("missing location migration rejects preview before warehouse or field fixtures are created", async () => {
  const db = guardDb(`zhixu_validation_ui_production_${"c".repeat(32)}`, undefined, false);
  await assert.rejects(seedWarehouseLocationsPreview({ db, companyId: 1, actorId: 1 }), /reviewed warehouse-location migration/);
  assert.equal(db.statements.length, 3); assert.ok(db.statements.every(sql => sql.startsWith("SELECT")));
});
test("location preview uses real mutations and never seeds location history, inventory or money by SQL", async () => {
  const source = await readFile(new URL("../scripts/seed-warehouse-locations-preview.mjs", import.meta.url), "utf8");
  assert.match(source, /mutateWarehouseLocations\(db, companyId, actor/);
  assert.doesNotMatch(source, /INSERT INTO (?:warehouse_locations|warehouse_location_versions|warehouse_location_requests|inventory_|settlement_)/);
  assert.doesNotMatch(source, /new (?:Pool|Client)|CREATE DATABASE|DROP DATABASE|fetch\(/);
  assert.match(source, /historyVersions: 26/); assert.match(source, /rootRows: 28/);
});
